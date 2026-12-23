// Pi Desk native Windows remote desktop addon (Node-API v8).
// Provides DXGI Desktop Duplication capture, Media Foundation H.264 encoding with
// WIC lossless PNG still-frame refinement, hardware cursor & clipboard sync,
// DPI/multi-monitor SendInput injection, and SetThreadExecutionState keep-awake.

#define NAPI_VERSION 8
#define BUILDING_NODE_EXTENSION

#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <mferror.h>
#include <icodecapi.h>
#include <codecapi.h>
#include <wincodec.h>
#include <objidl.h>
#include <combaseapi.h>
#include <delayimp.h>

#include <node_api.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <vector>

using Microsoft::WRL::ComPtr;

#ifdef _MSC_VER
static FARPROC WINAPI pi_desk_delay_load_hook(unsigned int event, DelayLoadInfo* info) {
	if (event != dliNotePreLoadLibrary) return nullptr;
	if (_stricmp(info->szDll, "node.exe") != 0) return nullptr;
	return reinterpret_cast<FARPROC>(GetModuleHandleW(nullptr));
}
extern "C" const PfnDliHook __pfnDliNotifyHook2 = pi_desk_delay_load_hook;
#endif

// Frame types matching pi-desk/src/shared/remote-desktop.ts
constexpr uint8_t RD_H264 = 0x02;
constexpr uint8_t RD_PNG = 0x03;
constexpr uint8_t RD_CURSOR = 0x04;
constexpr uint8_t RD_CLIPBOARD = 0x05;
constexpr uint8_t RD_STATUS = 0x07;

// CodecAPI GUIDs instantiated locally to avoid external strmiids dependency variations.
static const GUID kAVLowLatencyMode = { STATIC_CODECAPI_AVLowLatencyMode };
static const GUID kAVEncCommonRateControlMode = { STATIC_CODECAPI_AVEncCommonRateControlMode };
static const GUID kAVEncCommonQuality = { STATIC_CODECAPI_AVEncCommonQuality };
static const GUID kAVEncMPVGOPSize = { STATIC_CODECAPI_AVEncMPVGOPSize };
static const GUID kAVEncMPVDefaultBPictureCount = { STATIC_CODECAPI_AVEncMPVDefaultBPictureCount };
static const GUID kAVEncVideoForceKeyFrame = { STATIC_CODECAPI_AVEncVideoForceKeyFrame };

static uint64_t now_ms() {
	return static_cast<uint64_t>(
		std::chrono::duration_cast<std::chrono::milliseconds>(
			std::chrono::steady_clock::now().time_since_epoch()).count());
}

static std::string wide_to_utf8(const wchar_t* wstr, int wlen = -1) {
	if (!wstr) return {};
	int needed = WideCharToMultiByte(CP_UTF8, 0, wstr, wlen, nullptr, 0, nullptr, nullptr);
	if (needed <= 0) return {};
	std::string out(static_cast<size_t>(needed), '\0');
	WideCharToMultiByte(CP_UTF8, 0, wstr, wlen, out.data(), needed, nullptr, nullptr);
	if (wlen < 0 && !out.empty() && out.back() == '\0') out.pop_back();
	return out;
}

static std::wstring utf8_to_wide(const std::string& str) {
	if (str.empty()) return {};
	int needed = MultiByteToWideChar(CP_UTF8, 0, str.data(), static_cast<int>(str.size()), nullptr, 0);
	if (needed <= 0) return {};
	std::wstring out(static_cast<size_t>(needed), L'\0');
	MultiByteToWideChar(CP_UTF8, 0, str.data(), static_cast<int>(str.size()), out.data(), needed);
	return out;
}

static void write_u16_le(uint8_t* dst, uint16_t v) {
	dst[0] = static_cast<uint8_t>(v & 0xff);
	dst[1] = static_cast<uint8_t>((v >> 8) & 0xff);
}

static void write_u32_le(uint8_t* dst, uint32_t v) {
	dst[0] = static_cast<uint8_t>(v & 0xff);
	dst[1] = static_cast<uint8_t>((v >> 8) & 0xff);
	dst[2] = static_cast<uint8_t>((v >> 16) & 0xff);
	dst[3] = static_cast<uint8_t>((v >> 24) & 0xff);
}

static void write_i32_le(uint8_t* dst, int32_t v) {
	write_u32_le(dst, static_cast<uint32_t>(v));
}

// Per-thread Per-Monitor-V2 DPI awareness guard so virtual screen and monitor rects use physical pixels.
class ScopedDpiAwareness {
	using SetThreadDpiFn = void*(WINAPI*)(void*);
	SetThreadDpiFn fn_ = nullptr;
	void* prev_ = nullptr;
public:
	ScopedDpiAwareness() {
		HMODULE user32 = GetModuleHandleW(L"user32.dll");
		if (user32) {
			fn_ = reinterpret_cast<SetThreadDpiFn>(GetProcAddress(user32, "SetThreadDpiAwarenessContext"));
			if (fn_) prev_ = fn_(reinterpret_cast<void*>(-4)); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
		}
	}
	~ScopedDpiAwareness() {
		if (fn_ && prev_) fn_(prev_);
	}
};

// ---------------- Monitor enumeration ----------------

struct MonitorDesc {
	int index = 0;
	std::wstring deviceName;
	int x = 0, y = 0, width = 0, height = 0;
	bool primary = false;
	int dpi = 96;
};

static int query_monitor_dpi(HMONITOR hmon) {
	using GetDpiForMonitorFn = HRESULT(WINAPI*)(HMONITOR, int, UINT*, UINT*);
	static GetDpiForMonitorFn fn = []() -> GetDpiForMonitorFn {
		HMODULE mod = LoadLibraryW(L"Shcore.dll");
		return mod ? reinterpret_cast<GetDpiForMonitorFn>(GetProcAddress(mod, "GetDpiForMonitor")) : nullptr;
	}();
	if (!fn) return 96;
	UINT dpiX = 96, dpiY = 96;
	if (SUCCEEDED(fn(hmon, 0 /* MDT_EFFECTIVE_DPI */, &dpiX, &dpiY)) && dpiX > 0) return static_cast<int>(dpiX);
	return 96;
}

static std::vector<MonitorDesc> enumerate_monitors() {
	ScopedDpiAwareness dpiGuard;
	std::vector<MonitorDesc> list;
	EnumDisplayMonitors(nullptr, nullptr, [](HMONITOR hmon, HDC, LPRECT, LPARAM data) -> BOOL {
		auto* out = reinterpret_cast<std::vector<MonitorDesc>*>(data);
		MONITORINFOEXW info{};
		info.cbSize = sizeof(info);
		if (GetMonitorInfoW(hmon, &info)) {
			MonitorDesc m;
			m.deviceName = info.szDevice;
			m.x = info.rcMonitor.left;
			m.y = info.rcMonitor.top;
			m.width = info.rcMonitor.right - info.rcMonitor.left;
			m.height = info.rcMonitor.bottom - info.rcMonitor.top;
			m.primary = (info.dwFlags & MONITORINFOF_PRIMARY) != 0;
			m.dpi = query_monitor_dpi(hmon);
			if (m.width > 0 && m.height > 0) out->push_back(std::move(m));
		}
		return TRUE;
	}, reinterpret_cast<LPARAM>(&list));
	std::sort(list.begin(), list.end(), [](const MonitorDesc& a, const MonitorDesc& b) {
		if (a.primary != b.primary) return a.primary > b.primary;
		if (a.x != b.x) return a.x < b.x;
		return a.y < b.y;
	});
	for (size_t i = 0; i < list.size(); i++) list[i].index = static_cast<int>(i);
	return list;
}

// ---------------- Power policy (Keep Awake + Idle Lock Nudge) ----------------

class PowerController {
	std::mutex mu_;
	std::thread thread_;
	HANDLE wakeEvent_ = nullptr;
	HANDLE powerReq_ = INVALID_HANDLE_VALUE;
	bool reqActive_ = false;
	bool keepAwake_ = false;
	bool preventLock_ = false;
	bool stop_ = false;

	void sync_power_request_locked(bool want) {
		if (want && !reqActive_) {
			if (powerReq_ == INVALID_HANDLE_VALUE) {
				REASON_CONTEXT ctx{};
				ctx.Version = POWER_REQUEST_CONTEXT_VERSION;
				ctx.Flags = POWER_REQUEST_CONTEXT_SIMPLE_STRING;
				ctx.Reason.SimpleReasonString = const_cast<LPWSTR>(L"Pi Desk Keep Awake");
				powerReq_ = PowerCreateRequest(&ctx);
			}
			if (powerReq_ != INVALID_HANDLE_VALUE) {
				// Hold both System and ExecutionRequired so Modern Standby (S0ix) laptops stay awake even with display off.
				PowerSetRequest(powerReq_, PowerRequestSystemRequired);
				PowerSetRequest(powerReq_, PowerRequestExecutionRequired);
				reqActive_ = true;
			}
		} else if (!want && reqActive_) {
			if (powerReq_ != INVALID_HANDLE_VALUE) {
				PowerClearRequest(powerReq_, PowerRequestExecutionRequired);
				PowerClearRequest(powerReq_, PowerRequestSystemRequired);
			}
			reqActive_ = false;
		}
	}

	void ensure_thread_locked() {
		if (thread_.joinable()) return;
		stop_ = false;
		if (!wakeEvent_) wakeEvent_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
		thread_ = std::thread([this]() { run(); });
	}

	void run() {
		while (true) {
			bool awake = false, noLock = false, stopping = false;
			{
				std::lock_guard<std::mutex> lock(mu_);
				awake = keepAwake_;
				noLock = preventLock_;
				stopping = stop_;
			}
			if (stopping || (!awake && !noLock)) {
				SetThreadExecutionState(ES_CONTINUOUS);
				break;
			}
			SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED);
			if (noLock) {
				LASTINPUTINFO lii{};
				lii.cbSize = sizeof(lii);
				if (GetLastInputInfo(&lii)) {
					DWORD nowTick = GetTickCount();
					DWORD idleMs = nowTick - lii.dwTime;
					if (idleMs >= 55000) {
						INPUT inp{};
						inp.type = INPUT_MOUSE;
						inp.mi.dwFlags = MOUSEEVENTF_MOVE;
						inp.mi.dx = 0;
						inp.mi.dy = 0;
						SendInput(1, &inp, sizeof(inp));
					}
				}
			}
			WaitForSingleObject(wakeEvent_, 30000);
		}
	}

public:
	void set(bool keepAwake, bool preventLock) {
		std::thread toJoin;
		{
			std::lock_guard<std::mutex> lock(mu_);
			keepAwake_ = keepAwake;
			preventLock_ = preventLock;
			sync_power_request_locked(keepAwake_ || preventLock_);
			if (keepAwake_ || preventLock_) {
				ensure_thread_locked();
				if (wakeEvent_) SetEvent(wakeEvent_);
			} else if (thread_.joinable()) {
				stop_ = true;
				if (wakeEvent_) SetEvent(wakeEvent_);
				toJoin = std::move(thread_);
			}
		}
		if (toJoin.joinable()) toJoin.join();
	}

	void shutdown() {
		set(false, false);
		std::lock_guard<std::mutex> lock(mu_);
		sync_power_request_locked(false);
		if (powerReq_ != INVALID_HANDLE_VALUE) {
			CloseHandle(powerReq_);
			powerReq_ = INVALID_HANDLE_VALUE;
		}
		if (wakeEvent_) {
			CloseHandle(wakeEvent_);
			wakeEvent_ = nullptr;
		}
	}
};

static PowerController g_power;

// ---------------- Input injection ----------------

static std::mutex g_keyMutex;
static std::set<uint32_t> g_pressedKeys;

static void send_key_event(bool down, uint16_t scancode, bool extended, uint16_t vk) {
	INPUT inp{};
	inp.type = INPUT_KEYBOARD;
	if (scancode != 0) {
		inp.ki.wScan = scancode;
		inp.ki.dwFlags = KEYEVENTF_SCANCODE | (extended ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP);
	} else {
		inp.ki.wVk = vk;
		inp.ki.dwFlags = (extended ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP);
	}
	SendInput(1, &inp, sizeof(inp));

	uint32_t keyId = (static_cast<uint32_t>(extended ? 1 : 0) << 24) | (static_cast<uint32_t>(scancode) << 8) | (vk & 0xff);
	std::lock_guard<std::mutex> lock(g_keyMutex);
	if (down) g_pressedKeys.insert(keyId);
	else g_pressedKeys.erase(keyId);
}

static void release_all_keys() {
	std::vector<uint32_t> keys;
	{
		std::lock_guard<std::mutex> lock(g_keyMutex);
		keys.assign(g_pressedKeys.begin(), g_pressedKeys.end());
		g_pressedKeys.clear();
	}
	for (uint32_t keyId : keys) {
		bool extended = ((keyId >> 24) & 1) != 0;
		uint16_t scancode = static_cast<uint16_t>((keyId >> 8) & 0xffff);
		uint16_t vk = static_cast<uint16_t>(keyId & 0xff);
		INPUT inp{};
		inp.type = INPUT_KEYBOARD;
		if (scancode != 0) {
			inp.ki.wScan = scancode;
			inp.ki.dwFlags = KEYEVENTF_SCANCODE | (extended ? KEYEVENTF_EXTENDEDKEY : 0) | KEYEVENTF_KEYUP;
		} else {
			inp.ki.wVk = vk;
			inp.ki.dwFlags = (extended ? KEYEVENTF_EXTENDEDKEY : 0) | KEYEVENTF_KEYUP;
		}
		SendInput(1, &inp, sizeof(inp));
	}
}

static void inject_mouse(int monitorIndex, int kind, int button, uint16_t xNorm, uint16_t yNorm, int16_t wheelX, int16_t wheelY) {
	ScopedDpiAwareness dpiGuard;
	auto monitors = enumerate_monitors();
	if (monitors.empty()) return;
	if (monitorIndex < 0 || monitorIndex >= static_cast<int>(monitors.size())) monitorIndex = 0;
	const auto& mon = monitors[monitorIndex];

	int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
	int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
	int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
	int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
	if (vw <= 1 || vh <= 1) return;

	double px = mon.x + (static_cast<double>(xNorm) / 65535.0) * std::max(1, mon.width - 1);
	double py = mon.y + (static_cast<double>(yNorm) / 65535.0) * std::max(1, mon.height - 1);
	LONG absX = static_cast<LONG>(std::clamp(((px - vx) * 65535.0) / static_cast<double>(vw - 1), 0.0, 65535.0));
	LONG absY = static_cast<LONG>(std::clamp(((py - vy) * 65535.0) / static_cast<double>(vh - 1), 0.0, 65535.0));

	INPUT inp{};
	inp.type = INPUT_MOUSE;
	inp.mi.dx = absX;
	inp.mi.dy = absY;

	if (kind == 0) {
		inp.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
		SendInput(1, &inp, sizeof(inp));
	} else if (kind == 1 || kind == 2) {
		bool down = (kind == 1);
		DWORD flag = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
		if (button == 0) flag |= (down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP);
		else if (button == 1) flag |= (down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP);
		else if (button == 2) flag |= (down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP);
		else if (button == 3) { flag |= (down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP); inp.mi.mouseData = XBUTTON1; }
		else if (button == 4) { flag |= (down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP); inp.mi.mouseData = XBUTTON2; }
		inp.mi.dwFlags = flag;
		SendInput(1, &inp, sizeof(inp));
	} else if (kind == 3) {
		if (wheelY != 0) {
			INPUT wy{};
			wy.type = INPUT_MOUSE;
			wy.mi.dwFlags = MOUSEEVENTF_WHEEL;
			wy.mi.mouseData = static_cast<DWORD>(static_cast<int32_t>(wheelY));
			SendInput(1, &wy, sizeof(wy));
		}
		if (wheelX != 0) {
			INPUT wx{};
			wx.type = INPUT_MOUSE;
			wx.mi.dwFlags = MOUSEEVENTF_HWHEEL;
			wx.mi.mouseData = static_cast<DWORD>(static_cast<int32_t>(wheelX));
			SendInput(1, &wx, sizeof(wx));
		}
	}
}

// ---------------- Clipboard helpers ----------------

static std::atomic<DWORD> g_lastSetClipboardSeq{0};

static bool read_clipboard_utf8(std::string& out) {
	if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) return false;
	for (int attempt = 0; attempt < 5; attempt++) {
		if (OpenClipboard(nullptr)) {
			bool ok = false;
			HANDLE h = GetClipboardData(CF_UNICODETEXT);
			if (h) {
				const wchar_t* ptr = static_cast<const wchar_t*>(GlobalLock(h));
				if (ptr) {
					size_t len = wcsnlen(ptr, 262144);
					out = wide_to_utf8(ptr, static_cast<int>(len));
					GlobalUnlock(h);
					ok = true;
				}
			}
			CloseClipboard();
			return ok;
		}
		Sleep(10);
	}
	return false;
}

static bool write_clipboard_utf8(const std::string& text) {
	std::wstring wide = utf8_to_wide(text);
	size_t bytes = (wide.size() + 1) * sizeof(wchar_t);
	for (int attempt = 0; attempt < 5; attempt++) {
		if (OpenClipboard(nullptr)) {
			EmptyClipboard();
			HGLOBAL mem = GlobalAlloc(GMEM_MOVEABLE, bytes);
			bool ok = false;
			if (mem) {
				void* dst = GlobalLock(mem);
				if (dst) {
					memcpy(dst, wide.c_str(), bytes);
					GlobalUnlock(mem);
					if (SetClipboardData(CF_UNICODETEXT, mem)) {
						ok = true;
						g_lastSetClipboardSeq.store(GetClipboardSequenceNumber());
					} else {
						GlobalFree(mem);
					}
				} else {
					GlobalFree(mem);
				}
			}
			CloseClipboard();
			return ok;
		}
		Sleep(10);
	}
	return false;
}

// ---------------- WIC PNG Encoder ----------------

static bool encode_bgra_png(IWICImagingFactory* wic, const uint8_t* bgra, uint32_t width, uint32_t height, uint32_t stride, bool withAlpha, std::vector<uint8_t>& outPng) {
	if (!wic || !bgra || width == 0 || height == 0) return false;
	ComPtr<IStream> stream;
	if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &stream))) return false;
	ComPtr<IWICBitmapEncoder> encoder;
	if (FAILED(wic->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder))) return false;
	if (FAILED(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache))) return false;
	ComPtr<IWICBitmapFrameEncode> frame;
	ComPtr<IPropertyBag2> props;
	if (FAILED(encoder->CreateNewFrame(&frame, &props))) return false;
	if (FAILED(frame->Initialize(props.Get()))) return false;
	if (FAILED(frame->SetSize(width, height))) return false;

	WICPixelFormatGUID dstFmt = withAlpha ? GUID_WICPixelFormat32bppBGRA : GUID_WICPixelFormat24bppBGR;
	if (FAILED(frame->SetPixelFormat(&dstFmt))) return false;

	if (withAlpha) {
		if (FAILED(frame->WritePixels(height, stride, stride * height, const_cast<BYTE*>(bgra)))) return false;
	} else {
		uint32_t bgrStride = width * 3;
		std::vector<uint8_t> bgr(static_cast<size_t>(bgrStride) * height);
		for (uint32_t y = 0; y < height; y++) {
			const uint8_t* s = bgra + static_cast<size_t>(y) * stride;
			uint8_t* d = bgr.data() + static_cast<size_t>(y) * bgrStride;
			for (uint32_t x = 0; x < width; x++) {
				d[x * 3 + 0] = s[x * 4 + 0];
				d[x * 3 + 1] = s[x * 4 + 1];
				d[x * 3 + 2] = s[x * 4 + 2];
			}
		}
		if (FAILED(frame->WritePixels(height, bgrStride, static_cast<UINT>(bgr.size()), bgr.data()))) return false;
	}

	if (FAILED(frame->Commit())) return false;
	if (FAILED(encoder->Commit())) return false;

	HGLOBAL hmem = nullptr;
	if (FAILED(GetHGlobalFromStream(stream.Get(), &hmem)) || !hmem) return false;
	STATSTG st{};
	if (FAILED(stream->Stat(&st, STATFLAG_NONAME))) return false;
	size_t size = static_cast<size_t>(st.cbSize.QuadPart);
	void* ptr = GlobalLock(hmem);
	if (!ptr) return false;
	outPng.resize(size);
	memcpy(outPng.data(), ptr, size);
	GlobalUnlock(hmem);
	return size > 0;
}

// Fast BT.601 BGRA -> NV12 conversion (even width and height).
static void bgra_to_nv12(const uint8_t* bgra, uint32_t srcStride, uint32_t width, uint32_t height, uint8_t* nv12) {
	uint8_t* yPlane = nv12;
	uint8_t* uvPlane = nv12 + static_cast<size_t>(width) * height;
	for (uint32_t y = 0; y < height; y += 2) {
		const uint8_t* row0 = bgra + static_cast<size_t>(y) * srcStride;
		const uint8_t* row1 = bgra + static_cast<size_t>(y + 1) * srcStride;
		uint8_t* y0 = yPlane + static_cast<size_t>(y) * width;
		uint8_t* y1 = yPlane + static_cast<size_t>(y + 1) * width;
		uint8_t* uv = uvPlane + static_cast<size_t>(y / 2) * width;
		for (uint32_t x = 0; x < width; x += 2) {
			const uint8_t* p00 = row0 + x * 4;
			const uint8_t* p01 = p00 + 4;
			const uint8_t* p10 = row1 + x * 4;
			const uint8_t* p11 = p10 + 4;

			int b00 = p00[0], g00 = p00[1], r00 = p00[2];
			int b01 = p01[0], g01 = p01[1], r01 = p01[2];
			int b10 = p10[0], g10 = p10[1], r10 = p10[2];
			int b11 = p11[0], g11 = p11[1], r11 = p11[2];

			y0[x]     = static_cast<uint8_t>(((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16);
			y0[x + 1] = static_cast<uint8_t>(((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16);
			y1[x]     = static_cast<uint8_t>(((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16);
			y1[x + 1] = static_cast<uint8_t>(((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16);

			int r = (r00 + r01 + r10 + r11 + 2) >> 2;
			int g = (g00 + g01 + g10 + g11 + 2) >> 2;
			int b = (b00 + b01 + b10 + b11 + 2) >> 2;
			uv[x]     = static_cast<uint8_t>(std::clamp(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128, 16, 240));
			uv[x + 1] = static_cast<uint8_t>(std::clamp(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128, 16, 240));
		}
	}
}

static bool annexb_has_idr(const uint8_t* data, size_t len) {
	for (size_t i = 0; i + 4 < len; i++) {
		size_t start = 0;
		if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) start = i + 3;
		else if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) start = i + 4;
		if (start > 0 && start < len) {
			uint8_t nal = data[start] & 0x1f;
			if (nal == 5) return true;
		}
	}
	return false;
}

// ---------------- Media Foundation H.264 Encoder ----------------

class MfH264Encoder {
	ComPtr<IMFTransform> mft_;
	ComPtr<IMFMediaEventGenerator> events_;
	ComPtr<ICodecAPI> codecApi_;
	bool async_ = false;
	bool hardware_ = false;
	bool providesSamples_ = false;
	int pendingNeedInput_ = 0;
	DWORD outputBufSize_ = 0;
	uint32_t width_ = 0;
	uint32_t height_ = 0;
	uint32_t fps_ = 60;
	int64_t frameIndex_ = 0;
	std::string name_ = "none";

	static void shutdown_mft(ComPtr<IMFTransform>& mft, IMFActivate* act = nullptr) {
		if (mft) {
			mft->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
			mft->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
			ComPtr<IMFShutdown> sd;
			if (SUCCEEDED(mft.As(&sd)) && sd) sd->Shutdown();
			mft.Reset();
		}
		if (act) act->ShutdownObject();
	}

	bool try_activate(IMFActivate* act, uint32_t width, uint32_t height, uint32_t fps, uint32_t bitrateKbps, bool isHardware) {
		ComPtr<IMFTransform> mft;
		if (FAILED(act->ActivateObject(IID_PPV_ARGS(&mft))) || !mft) return false;
		auto fail = [&]() {
			shutdown_mft(mft, act);
			return false;
		};

		ComPtr<IMFAttributes> attrs;
		bool isAsync = false;
		if (SUCCEEDED(mft->GetAttributes(&attrs)) && attrs) {
			UINT32 asyncVal = 0;
			if (SUCCEEDED(attrs->GetUINT32(MF_TRANSFORM_ASYNC, &asyncVal)) && asyncVal) {
				isAsync = true;
				if (FAILED(attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE))) return fail();
			}
		}

		ComPtr<IMFMediaEventGenerator> evGen;
		if (isAsync) {
			if (FAILED(mft.As(&evGen)) || !evGen) return fail();
		}

		ComPtr<ICodecAPI> api;
		if (SUCCEEDED(mft.As(&api)) && api) {
			VARIANT v{};
			v.vt = VT_BOOL; v.boolVal = VARIANT_TRUE;
			api->SetValue(&kAVLowLatencyMode, &v);
			v.vt = VT_UI4; v.ulVal = eAVEncCommonRateControlMode_Quality;
			api->SetValue(&kAVEncCommonRateControlMode, &v);
			v.vt = VT_UI4; v.ulVal = 78;
			api->SetValue(&kAVEncCommonQuality, &v);
			v.vt = VT_UI4; v.ulVal = 120;
			api->SetValue(&kAVEncMPVGOPSize, &v);
			v.vt = VT_UI4; v.ulVal = 0;
			api->SetValue(&kAVEncMPVDefaultBPictureCount, &v);
		}

		ComPtr<IMFMediaType> outType;
		if (FAILED(MFCreateMediaType(&outType))) return fail();
		outType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
		outType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
		outType->SetUINT32(MF_MT_AVG_BITRATE, bitrateKbps * 1000);
		outType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
		MFSetAttributeSize(outType.Get(), MF_MT_FRAME_SIZE, width, height);
		MFSetAttributeRatio(outType.Get(), MF_MT_FRAME_RATE, fps, 1);
		MFSetAttributeRatio(outType.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
		outType->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Main);
		if (FAILED(mft->SetOutputType(0, outType.Get(), 0))) {
			outType->DeleteItem(MF_MT_MPEG2_PROFILE);
			if (FAILED(mft->SetOutputType(0, outType.Get(), 0))) return fail();
		}

		ComPtr<IMFMediaType> inType;
		if (FAILED(MFCreateMediaType(&inType))) return fail();
		inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
		inType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
		inType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
		MFSetAttributeSize(inType.Get(), MF_MT_FRAME_SIZE, width, height);
		MFSetAttributeRatio(inType.Get(), MF_MT_FRAME_RATE, fps, 1);
		MFSetAttributeRatio(inType.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
		if (FAILED(mft->SetInputType(0, inType.Get(), 0))) return fail();

		MFT_OUTPUT_STREAM_INFO info{};
		if (FAILED(mft->GetOutputStreamInfo(0, &info))) return fail();

		mft->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
		mft->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);

		mft_ = mft;
		events_ = evGen;
		codecApi_ = api;
		async_ = isAsync;
		hardware_ = isHardware;
		pendingNeedInput_ = 0;
		providesSamples_ = (info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
		outputBufSize_ = std::max<DWORD>(info.cbSize, std::max<DWORD>(262144, width * height));
		width_ = width;
		height_ = height;
		fps_ = fps;
		frameIndex_ = 0;
		name_ = isHardware ? "mf-hw-h264" : "mf-sw-h264";
		return true;
	}

	bool read_output(std::vector<uint8_t>& outBytes, bool& isKeyframe) {
		MFT_OUTPUT_DATA_BUFFER outBuf{};
		outBuf.dwStreamID = 0;
		ComPtr<IMFSample> allocatedSample;
		if (!providesSamples_) {
			if (FAILED(MFCreateSample(&allocatedSample))) return false;
			ComPtr<IMFMediaBuffer> buf;
			if (FAILED(MFCreateMemoryBuffer(outputBufSize_, &buf))) return false;
			allocatedSample->AddBuffer(buf.Get());
			outBuf.pSample = allocatedSample.Get();
		}
		DWORD status = 0;
		HRESULT hr = mft_->ProcessOutput(0, 1, &outBuf, &status);
		if (outBuf.pEvents) outBuf.pEvents->Release();
		if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
			ComPtr<IMFMediaType> newType;
			if (SUCCEEDED(mft_->GetOutputAvailableType(0, 0, &newType)) && newType) {
				mft_->SetOutputType(0, newType.Get(), 0);
				MFT_OUTPUT_STREAM_INFO info{};
				if (SUCCEEDED(mft_->GetOutputStreamInfo(0, &info))) {
					providesSamples_ = (info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
					outputBufSize_ = std::max<DWORD>(info.cbSize, width_ * height_);
				}
			}
			if (providesSamples_ && outBuf.pSample) outBuf.pSample->Release();
			return false;
		}
		if (FAILED(hr) || !outBuf.pSample) {
			if (providesSamples_ && outBuf.pSample) outBuf.pSample->Release();
			return false;
		}
		ComPtr<IMFSample> sample;
		if (providesSamples_) sample.Attach(outBuf.pSample);
		else sample = allocatedSample;

		UINT32 cleanPoint = 0;
		if (SUCCEEDED(sample->GetUINT32(MFSampleExtension_CleanPoint, &cleanPoint)) && cleanPoint) isKeyframe = true;

		ComPtr<IMFMediaBuffer> contiguous;
		if (SUCCEEDED(sample->ConvertToContiguousBuffer(&contiguous)) && contiguous) {
			BYTE* ptr = nullptr;
			DWORD curLen = 0;
			if (SUCCEEDED(contiguous->Lock(&ptr, nullptr, &curLen)) && ptr && curLen > 0) {
				size_t prev = outBytes.size();
				outBytes.resize(prev + curLen);
				memcpy(outBytes.data() + prev, ptr, curLen);
				if (!isKeyframe && annexb_has_idr(ptr, curLen)) isKeyframe = true;
				contiguous->Unlock();
			}
		}
		return !outBytes.empty();
	}

public:
	bool init(uint32_t width, uint32_t height, uint32_t fps, uint32_t bitrateKbps, bool allowHardware = true) {
		reset();
		MFT_REGISTER_TYPE_INFO inInfo = { MFMediaType_Video, MFVideoFormat_NV12 };
		MFT_REGISTER_TYPE_INFO outInfo = { MFMediaType_Video, MFVideoFormat_H264 };

		const DWORD modes[2] = {
			MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
			MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
		};
		for (int pass = allowHardware ? 0 : 1; pass < 2; pass++) {
			IMFActivate** activates = nullptr;
			UINT32 count = 0;
			if (SUCCEEDED(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, modes[pass], &inInfo, &outInfo, &activates, &count)) && activates) {
				bool ok = false;
				for (UINT32 i = 0; i < count; i++) {
					if (!ok && try_activate(activates[i], width, height, fps, bitrateKbps, pass == 0)) ok = true;
					activates[i]->Release();
				}
				CoTaskMemFree(activates);
				if (ok) return true;
			}
		}
		return false;
	}

	void reset() {
		codecApi_.Reset();
		events_.Reset();
		shutdown_mft(mft_);
		async_ = false;
		hardware_ = false;
		pendingNeedInput_ = 0;
		name_ = "none";
	}

	const std::string& name() const { return name_; }
	bool is_hardware() const { return hardware_; }
	bool ready() const { return mft_ != nullptr; }

	void force_keyframe() {
		if (!codecApi_) return;
		VARIANT v{};
		v.vt = VT_UI4;
		v.ulVal = 1;
		codecApi_->SetValue(&kAVEncVideoForceKeyFrame, &v);
	}

	bool encode_bgra(const uint8_t* bgra, uint32_t stride, bool wantKeyframe, const std::atomic<bool>& stop, std::vector<uint8_t>& outBytes, bool& isKeyframe) {
		if (!mft_) return false;
		outBytes.clear();
		isKeyframe = false;
		if (wantKeyframe) force_keyframe();

		size_t nv12Size = static_cast<size_t>(width_) * height_ * 3 / 2;
		ComPtr<IMFMediaBuffer> inBuf;
		if (FAILED(MFCreateMemoryBuffer(static_cast<DWORD>(nv12Size), &inBuf))) return false;
		BYTE* dst = nullptr;
		if (FAILED(inBuf->Lock(&dst, nullptr, nullptr)) || !dst) return false;
		bgra_to_nv12(bgra, stride, width_, height_, dst);
		inBuf->Unlock();
		inBuf->SetCurrentLength(static_cast<DWORD>(nv12Size));

		ComPtr<IMFSample> sample;
		if (FAILED(MFCreateSample(&sample))) return false;
		sample->AddBuffer(inBuf.Get());
		int64_t duration = 10000000LL / std::max<uint32_t>(1, fps_);
		sample->SetSampleTime(frameIndex_ * duration);
		sample->SetSampleDuration(duration);
		frameIndex_++;

		if (async_) {
			// Non-blocking event pump: never block indefinitely on GetEvent(0), and preserve NeedInput tokens.
			bool fed = false;
			if (pendingNeedInput_ > 0) {
				pendingNeedInput_--;
				if (FAILED(mft_->ProcessInput(0, sample.Get(), 0))) return false;
				fed = true;
			}
			uint64_t deadline = now_ms() + 200;
			while (!stop.load() && now_ms() < deadline) {
				ComPtr<IMFMediaEvent> ev;
				HRESULT hr = events_->GetEvent(MF_EVENT_FLAG_NO_WAIT, &ev);
				if (hr == MF_E_NO_EVENTS_AVAILABLE) {
					if (fed && !outBytes.empty()) return true;
					Sleep(1);
					continue;
				}
				if (FAILED(hr) || !ev) return false;
				MediaEventType type = MEUnknown;
				ev->GetType(&type);
				if (type == METransformNeedInput) {
					if (!fed) {
						if (FAILED(mft_->ProcessInput(0, sample.Get(), 0))) return false;
						fed = true;
					} else {
						pendingNeedInput_++;
						// Encoder asked for another input frame before emitting output; return without losing token.
						return true;
					}
				} else if (type == METransformHaveOutput) {
					std::vector<uint8_t> chunk;
					bool kf = false;
					if (read_output(chunk, kf)) {
						if (kf) isKeyframe = true;
						outBytes.insert(outBytes.end(), chunk.begin(), chunk.end());
					}
					if (fed && !outBytes.empty()) return true;
				}
			}
			return fed && !outBytes.empty();
		} else {
			HRESULT hr = mft_->ProcessInput(0, sample.Get(), 0);
			if (FAILED(hr)) return false;
			for (int guard = 0; guard < 4; guard++) {
				std::vector<uint8_t> chunk;
				bool kf = false;
				if (!read_output(chunk, kf)) break;
				if (kf) isKeyframe = true;
				outBytes.insert(outBytes.end(), chunk.begin(), chunk.end());
			}
			return true;
		}
	}
};

// ---------------- Capture Session ----------------

struct OutPacket {
	std::vector<uint8_t> bytes;
};

static void tsfn_call_js(napi_env env, napi_value js_cb, void*, void* data) {
	auto* pkt = static_cast<OutPacket*>(data);
	if (env && js_cb) {
		napi_value undef = nullptr, buf = nullptr;
		napi_get_undefined(env, &undef);
		void* bufData = nullptr;
		if (napi_create_buffer_copy(env, pkt->bytes.size(), pkt->bytes.data(), &bufData, &buf) == napi_ok) {
			napi_call_function(env, undef, js_cb, 1, &buf, nullptr);
		}
	}
	delete pkt;
}

static void sleep_interruptible(const std::atomic<bool>& stop, uint32_t totalMs) {
	uint32_t remaining = totalMs;
	while (!stop.load() && remaining > 0) {
		uint32_t step = std::min<uint32_t>(remaining, 25);
		Sleep(step);
		remaining -= step;
	}
}

struct SessionState {
	std::mutex mu;
	std::mutex tsfnMu;
	std::mutex doneMu;
	std::condition_variable doneCv;
	bool running = true;
	napi_threadsafe_function tsfn = nullptr;
	std::atomic<bool> stop{false};
	std::atomic<int> monitorIndex{0};
	std::atomic<int> maxFps{60};
	std::atomic<int> bitrateKbps{6000};
	std::atomic<bool> crispStill{true};
	std::atomic<bool> paused{false};
	std::atomic<bool> forceKeyframe{true};
	std::atomic<bool> reinitMonitor{false};
	int encoderMode = 0; // 0 = auto (hw->sw->png), 1 = software (sw->png), 2 = png only
	std::string activeEncoder = "none";
	uint32_t seq = 1;

	void emit(std::vector<uint8_t> bytes) {
		if (stop.load()) return;
		std::lock_guard<std::mutex> lk(tsfnMu);
		if (!tsfn || stop.load()) return;
		auto* pkt = new OutPacket{ std::move(bytes) };
		if (napi_call_threadsafe_function(tsfn, pkt, napi_tsfn_nonblocking) != napi_ok) {
			delete pkt;
		}
	}

	void emit_status(const std::string& json) {
		std::vector<uint8_t> frame(1 + json.size());
		frame[0] = RD_STATUS;
		memcpy(frame.data() + 1, json.data(), json.size());
		emit(std::move(frame));
	}

	void emit_clipboard(const std::string& text) {
		std::vector<uint8_t> frame(1 + text.size());
		frame[0] = RD_CLIPBOARD;
		memcpy(frame.data() + 1, text.data(), text.size());
		emit(std::move(frame));
	}

	void emit_cursor(IWICImagingFactory* wic, bool visible, int32_t x, int32_t y,
		const uint8_t* shapeBuf, UINT shapeBytes, const DXGI_OUTDUPL_POINTER_SHAPE_INFO* shapeInfo) {
		std::vector<uint8_t> png;
		uint16_t w = 0, h = 0, hx = 0, hy = 0;
		bool hasShape = false;
		if (shapeBuf && shapeBytes > 0 && shapeInfo && shapeInfo->Width > 0 && shapeInfo->Height > 0) {
			w = static_cast<uint16_t>(shapeInfo->Width);
			h = static_cast<uint16_t>(shapeInfo->Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME ? shapeInfo->Height / 2 : shapeInfo->Height);
			hx = static_cast<uint16_t>(shapeInfo->HotSpot.x);
			hy = static_cast<uint16_t>(shapeInfo->HotSpot.y);
			if (w > 0 && h > 0 && w <= 256 && h <= 256) {
				std::vector<uint8_t> bgra(static_cast<size_t>(w) * h * 4, 0);
				if (shapeInfo->Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR) {
					for (uint32_t row = 0; row < h; row++) {
						if ((row + 1) * shapeInfo->Pitch <= shapeBytes) {
							memcpy(bgra.data() + row * w * 4, shapeBuf + row * shapeInfo->Pitch, w * 4);
						}
					}
				} else if (shapeInfo->Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR) {
					for (uint32_t row = 0; row < h; row++) {
						if ((row + 1) * shapeInfo->Pitch > shapeBytes) break;
						const uint8_t* s = shapeBuf + row * shapeInfo->Pitch;
						uint8_t* d = bgra.data() + row * w * 4;
						for (uint32_t col = 0; col < w; col++) {
							uint8_t mask = s[col * 4 + 3];
							d[col * 4 + 0] = s[col * 4 + 0];
							d[col * 4 + 1] = s[col * 4 + 1];
							d[col * 4 + 2] = s[col * 4 + 2];
							d[col * 4 + 3] = (mask == 0) ? 255 : ((s[col * 4 + 0] | s[col * 4 + 1] | s[col * 4 + 2]) ? 255 : 0);
						}
					}
				} else if (shapeInfo->Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME) {
					for (uint32_t row = 0; row < h; row++) {
						for (uint32_t col = 0; col < w; col++) {
							size_t andIdx = row * shapeInfo->Pitch + (col / 8);
							size_t xorIdx = (row + h) * shapeInfo->Pitch + (col / 8);
							if (xorIdx >= shapeBytes) continue;
							uint8_t bit = static_cast<uint8_t>(0x80 >> (col & 7));
							bool andBit = (shapeBuf[andIdx] & bit) != 0;
							bool xorBit = (shapeBuf[xorIdx] & bit) != 0;
							uint8_t* d = bgra.data() + (row * w + col) * 4;
							if (!andBit && !xorBit) { d[0] = 0; d[1] = 0; d[2] = 0; d[3] = 255; }
							else if (!andBit && xorBit) { d[0] = 255; d[1] = 255; d[2] = 255; d[3] = 255; }
							else if (andBit && xorBit) { d[0] = 30; d[1] = 30; d[2] = 30; d[3] = 255; }
							else { d[0] = 0; d[1] = 0; d[2] = 0; d[3] = 0; }
						}
					}
				}
				hasShape = encode_bgra_png(wic, bgra.data(), w, h, w * 4, true, png);
			}
		}
		std::vector<uint8_t> frame(hasShape ? (18 + png.size()) : 10);
		frame[0] = RD_CURSOR;
		frame[1] = static_cast<uint8_t>((visible ? 1 : 0) | (hasShape ? 2 : 0));
		write_i32_le(frame.data() + 2, x);
		write_i32_le(frame.data() + 6, y);
		if (hasShape) {
			write_u16_le(frame.data() + 10, w);
			write_u16_le(frame.data() + 12, h);
			write_u16_le(frame.data() + 14, hx);
			write_u16_le(frame.data() + 16, hy);
			memcpy(frame.data() + 18, png.data(), png.size());
		}
		emit(std::move(frame));
	}
};

class CaptureSession {
	std::mutex sessionMu_;
	std::shared_ptr<SessionState> state_;
	std::thread thread_;

	static bool open_duplication(int targetIndex, ComPtr<ID3D11Device>& dev, ComPtr<ID3D11DeviceContext>& ctx,
		ComPtr<IDXGIOutputDuplication>& dup, uint32_t& outW, uint32_t& outH) {
		auto monitors = enumerate_monitors();
		std::wstring targetDevice;
		if (!monitors.empty()) {
			int idx = std::clamp(targetIndex, 0, static_cast<int>(monitors.size()) - 1);
			targetDevice = monitors[idx].deviceName;
		}
		ComPtr<IDXGIFactory1> factory;
		if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return false;
		for (UINT ai = 0; ; ai++) {
			ComPtr<IDXGIAdapter1> adapter;
			if (factory->EnumAdapters1(ai, &adapter) == DXGI_ERROR_NOT_FOUND) break;
			for (UINT oi = 0; ; oi++) {
				ComPtr<IDXGIOutput> output;
				if (adapter->EnumOutputs(oi, &output) == DXGI_ERROR_NOT_FOUND) break;
				DXGI_OUTPUT_DESC desc{};
				output->GetDesc(&desc);
				if (!targetDevice.empty() && targetDevice != desc.DeviceName) continue;
				ComPtr<IDXGIOutput1> output1;
				if (FAILED(output.As(&output1))) continue;
				D3D_FEATURE_LEVEL level{};
				ComPtr<ID3D11Device> d;
				ComPtr<ID3D11DeviceContext> c;
				if (FAILED(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
					D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &d, &level, &c))) continue;
				ComPtr<IDXGIOutputDuplication> dupl;
				if (FAILED(output1->DuplicateOutput(d.Get(), &dupl))) continue;
				DXGI_OUTDUPL_DESC ddesc{};
				dupl->GetDesc(&ddesc);
				dev = d;
				ctx = c;
				dup = dupl;
				outW = ddesc.ModeDesc.Width;
				outH = ddesc.ModeDesc.Height;
				return outW > 0 && outH > 0;
			}
		}
		return false;
	}

	static void run(std::shared_ptr<SessionState> s) {
		ScopedDpiAwareness dpiGuard;
		bool comInit = SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED));
		bool mfInit = SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_LITE));
		ComPtr<IWICImagingFactory> wic;
		CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&wic));

		DWORD lastClipSeq = GetClipboardSequenceNumber();
		uint64_t lastClipCheck = now_ms();
		bool reportedLock = false;

		while (!s->stop.load()) {
			ComPtr<ID3D11Device> dev;
			ComPtr<ID3D11DeviceContext> ctx;
			ComPtr<IDXGIOutputDuplication> dup;
			uint32_t width = 0, height = 0;

			if (!open_duplication(s->monitorIndex.load(), dev, ctx, dup, width, height)) {
				if (!reportedLock) {
					reportedLock = true;
					s->emit_status("{\"desktopLocked\":true,\"warning\":\"Work PC desktop is locked or showing a secure prompt — waiting to resume...\"}");
				}
				sleep_interruptible(s->stop, 500);
				continue;
			}
			if (reportedLock) {
				reportedLock = false;
				s->emit_status("{\"desktopLocked\":false}");
			}
			s->reinitMonitor.store(false);

			// Create CPU-readable staging texture for NV12 & WIC PNG.
			D3D11_TEXTURE2D_DESC td{};
			td.Width = width;
			td.Height = height;
			td.MipLevels = 1;
			td.ArraySize = 1;
			td.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
			td.SampleDesc.Count = 1;
			td.Usage = D3D11_USAGE_STAGING;
			td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
			ComPtr<ID3D11Texture2D> staging;
			if (FAILED(dev->CreateTexture2D(&td, nullptr, &staging))) {
				sleep_interruptible(s->stop, 500);
				continue;
			}

			uint32_t encW = width & ~1u;
			uint32_t encH = height & ~1u;
			MfH264Encoder encoder;
			bool tryH264 = mfInit && s->encoderMode != 2 && (encW >= 64 && encH >= 64);
			bool allowHw = (s->encoderMode == 0);
			bool hasH264 = tryH264 && encoder.init(encW, encH, static_cast<uint32_t>(s->maxFps.load()), static_cast<uint32_t>(s->bitrateKbps.load()), allowHw);
			int h264Stalls = 0;
			{
				std::lock_guard<std::mutex> lock(s->mu);
				s->activeEncoder = hasH264 ? encoder.name() : "wic-png";
			}
			s->emit_status(std::string("{\"encoder\":\"") + (hasH264 ? encoder.name() : "wic-png") + "\",\"width\":" + std::to_string(encW) + ",\"height\":" + std::to_string(encH) + "}");

			std::vector<uint8_t> lastBgra;
			uint32_t lastStride = width * 4;
			bool stillPending = false;
			uint64_t lastVideoMs = 0;
			uint64_t lastEmitMs = 0;
			std::vector<uint8_t> cursorBuf;
			s->forceKeyframe.store(true);

			while (!s->stop.load() && !s->reinitMonitor.load()) {
				uint64_t tNow = now_ms();
				if (tNow - lastClipCheck >= 250) {
					lastClipCheck = tNow;
					DWORD seq = GetClipboardSequenceNumber();
					if (seq != lastClipSeq) {
						lastClipSeq = seq;
						if (seq != g_lastSetClipboardSeq.load()) {
							std::string text;
							if (read_clipboard_utf8(text)) s->emit_clipboard(text);
						}
					}
				}

				if (s->paused.load()) {
					Sleep(25);
					continue;
				}

				DXGI_OUTDUPL_FRAME_INFO fi{};
				ComPtr<IDXGIResource> res;
				uint32_t fps = static_cast<uint32_t>(std::clamp(s->maxFps.load(), 5, 60));
				UINT timeout = std::max<UINT>(16, std::min<UINT>(50, 1000 / fps));
				HRESULT hr = dup->AcquireNextFrame(timeout, &fi, &res);

				if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
					if (hasH264 && s->crispStill.load() && stillPending && !lastBgra.empty() && (now_ms() - lastVideoMs >= 250)) {
						std::vector<uint8_t> png;
						if (encode_bgra_png(wic.Get(), lastBgra.data(), width, height, lastStride, false, png)) {
							std::vector<uint8_t> frame(14 + png.size());
							frame[0] = RD_PNG;
							frame[1] = 1; // fullFrame
							write_u32_le(frame.data() + 2, s->seq++);
							write_u16_le(frame.data() + 6, 0);
							write_u16_le(frame.data() + 8, 0);
							write_u16_le(frame.data() + 10, static_cast<uint16_t>(width));
							write_u16_le(frame.data() + 12, static_cast<uint16_t>(height));
							memcpy(frame.data() + 14, png.data(), png.size());
							s->emit(std::move(frame));
						}
						stillPending = false;
					}
					continue;
				}

				if (hr == DXGI_ERROR_ACCESS_LOST || FAILED(hr)) {
					break; // Re-initialize DXGI duplication on next outer iteration.
				}

				// Pointer updates
				if (fi.LastMouseUpdateTime.QuadPart != 0) {
					DXGI_OUTDUPL_POINTER_SHAPE_INFO shapeInfo{};
					UINT shapeBytes = 0;
					if (fi.PointerShapeBufferSize > 0) {
						cursorBuf.resize(fi.PointerShapeBufferSize);
						if (FAILED(dup->GetFramePointerShape(fi.PointerShapeBufferSize, cursorBuf.data(), &shapeBytes, &shapeInfo))) {
							shapeBytes = 0;
						}
					}
					s->emit_cursor(wic.Get(), fi.PointerPosition.Visible != 0,
						fi.PointerPosition.Position.x, fi.PointerPosition.Position.y,
						shapeBytes ? cursorBuf.data() : nullptr, shapeBytes, shapeBytes ? &shapeInfo : nullptr);
				}

				bool needKeyframe = s->forceKeyframe.exchange(false);
				bool hasPixels = fi.LastPresentTime.QuadPart != 0 || fi.AccumulatedFrames > 0 || needKeyframe || lastBgra.empty();
				uint64_t minInterval = hasH264 ? (1000 / fps) : std::max<uint64_t>(66, 1000 / fps);
				uint64_t now = now_ms();

				if (hasPixels && (needKeyframe || now - lastEmitMs >= minInterval)) {
					ComPtr<ID3D11Texture2D> tex;
					if (SUCCEEDED(res.As(&tex)) && tex) {
						ctx->CopyResource(staging.Get(), tex.Get());
						D3D11_MAPPED_SUBRESOURCE mapped{};
						if (SUCCEEDED(ctx->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped))) {
							const uint8_t* src = static_cast<const uint8_t*>(mapped.pData);
							if (src && mapped.RowPitch >= width * 4) {
								if (hasH264) {
									std::vector<uint8_t> h264;
									bool isKey = false;
									bool encOk = encoder.encode_bgra(src, mapped.RowPitch, needKeyframe, s->stop, h264, isKey);
									if (encOk && !h264.empty()) {
										h264Stalls = 0;
										std::vector<uint8_t> frame(14 + h264.size());
										frame[0] = RD_H264;
										frame[1] = isKey ? 1 : 0;
										write_u32_le(frame.data() + 2, s->seq++);
										write_u32_le(frame.data() + 6, static_cast<uint32_t>(now & 0xffffffffu));
										write_u16_le(frame.data() + 10, static_cast<uint16_t>(encW));
										write_u16_le(frame.data() + 12, static_cast<uint16_t>(encH));
										memcpy(frame.data() + 14, h264.data(), h264.size());
										s->emit(std::move(frame));
										lastEmitMs = now;
										lastVideoMs = now;
										if (s->crispStill.load()) {
											lastBgra.resize(static_cast<size_t>(width) * height * 4);
											for (uint32_t y = 0; y < height; y++) {
												memcpy(lastBgra.data() + static_cast<size_t>(y) * width * 4,
													src + static_cast<size_t>(y) * mapped.RowPitch, width * 4);
											}
											stillPending = true;
										}
									} else if (!encOk || ++h264Stalls >= 4) {
										// Hardware async MFT stalled or failed -> seamlessly fall back to sync SW H.264, then WIC PNG.
										bool wasHw = encoder.is_hardware();
										h264Stalls = 0;
										if (wasHw && encoder.init(encW, encH, static_cast<uint32_t>(s->maxFps.load()), static_cast<uint32_t>(s->bitrateKbps.load()), false)) {
											{ std::lock_guard<std::mutex> lock(s->mu); s->activeEncoder = encoder.name(); }
											s->emit_status(std::string("{\"encoder\":\"") + encoder.name() + "\",\"width\":" + std::to_string(encW) + ",\"height\":" + std::to_string(encH) + "}");
											s->forceKeyframe.store(true);
										} else {
											encoder.reset();
											hasH264 = false;
											{ std::lock_guard<std::mutex> lock(s->mu); s->activeEncoder = "wic-png"; }
											s->emit_status("{\"encoder\":\"wic-png\"}");
										}
									}
								} else {
									std::vector<uint8_t> png;
									if (encode_bgra_png(wic.Get(), src, width, height, mapped.RowPitch, false, png)) {
										std::vector<uint8_t> frame(14 + png.size());
										frame[0] = RD_PNG;
										frame[1] = 1;
										write_u32_le(frame.data() + 2, s->seq++);
										write_u16_le(frame.data() + 6, 0);
										write_u16_le(frame.data() + 8, 0);
										write_u16_le(frame.data() + 10, static_cast<uint16_t>(width));
										write_u16_le(frame.data() + 12, static_cast<uint16_t>(height));
										memcpy(frame.data() + 14, png.data(), png.size());
										s->emit(std::move(frame));
										lastEmitMs = now;
									}
								}
							}
							ctx->Unmap(staging.Get(), 0);
						}
					}
				}
				dup->ReleaseFrame();
			}
			encoder.reset();
		}

		wic.Reset();
		if (mfInit) MFShutdown();
		if (comInit) CoUninitialize();
		{
			std::lock_guard<std::mutex> lk(s->doneMu);
			s->running = false;
		}
		s->doneCv.notify_all();
	}

public:
	bool start(napi_env env, napi_value callback, int monitorIndex, int maxFps, int bitrateKbps, bool crispStill, int encoderMode) {
		stop();
		auto s = std::make_shared<SessionState>();
		s->monitorIndex.store(monitorIndex);
		s->maxFps.store(std::clamp(maxFps, 5, 60));
		s->bitrateKbps.store(std::clamp(bitrateKbps, 500, 25000));
		s->crispStill.store(crispStill);
		s->encoderMode = encoderMode;

		napi_value name = nullptr;
		napi_create_string_utf8(env, "pi-desk-rd-frame", NAPI_AUTO_LENGTH, &name);
		napi_threadsafe_function created = nullptr;
		if (napi_create_threadsafe_function(env, callback, nullptr, name, 64, 1, nullptr, nullptr, nullptr, tsfn_call_js, &created) != napi_ok) {
			return false;
		}
		s->tsfn = created;
		{
			std::lock_guard<std::mutex> lk(sessionMu_);
			state_ = s;
			thread_ = std::thread([s]() { run(s); });
		}
		return true;
	}

	void update(int monitorIndex, int maxFps, int bitrateKbps, int crispStill, int paused, bool requestKeyframe) {
		std::shared_ptr<SessionState> s;
		{
			std::lock_guard<std::mutex> lk(sessionMu_);
			s = state_;
		}
		if (!s) return;
		if (monitorIndex >= 0 && monitorIndex != s->monitorIndex.load()) {
			s->monitorIndex.store(monitorIndex);
			s->reinitMonitor.store(true);
		}
		if (maxFps > 0) s->maxFps.store(std::clamp(maxFps, 5, 60));
		if (bitrateKbps > 0) s->bitrateKbps.store(std::clamp(bitrateKbps, 500, 25000));
		if (crispStill >= 0) s->crispStill.store(crispStill != 0);
		if (paused >= 0) s->paused.store(paused != 0);
		if (requestKeyframe) s->forceKeyframe.store(true);
	}

	void stop() {
		std::shared_ptr<SessionState> s;
		std::thread t;
		{
			std::lock_guard<std::mutex> lk(sessionMu_);
			s = std::move(state_);
			t = std::move(thread_);
		}
		if (s) {
			s->stop.store(true);
			napi_threadsafe_function oldTsfn = nullptr;
			{
				std::lock_guard<std::mutex> lk(s->tsfnMu);
				oldTsfn = s->tsfn;
				s->tsfn = nullptr;
			}
			if (oldTsfn) napi_release_threadsafe_function(oldTsfn, napi_tsfn_abort);
		}
		if (t.joinable()) {
			if (s) {
				std::unique_lock<std::mutex> lk(s->doneMu);
				bool finished = s->doneCv.wait_for(lk, std::chrono::milliseconds(1500), [&]() { return !s->running; });
				lk.unlock();
				if (finished) t.join();
				else t.detach();
			} else {
				t.join();
			}
		}
		release_all_keys();
	}

	std::string encoder_name() {
		std::shared_ptr<SessionState> s;
		{
			std::lock_guard<std::mutex> lk(sessionMu_);
			s = state_;
		}
		if (!s) return "none";
		std::lock_guard<std::mutex> lock(s->mu);
		return s->activeEncoder;
	}
};

static CaptureSession g_session;

// ---------------- N-API Bindings ----------------

static bool get_opt_int(napi_env env, napi_value obj, const char* key, int& out) {
	bool has = false;
	if (napi_has_named_property(env, obj, key, &has) != napi_ok || !has) return false;
	napi_value v = nullptr;
	if (napi_get_named_property(env, obj, key, &v) != napi_ok) return false;
	napi_valuetype t = napi_undefined;
	if (napi_typeof(env, v, &t) != napi_ok || t != napi_number) return false;
	int32_t iv = 0;
	if (napi_get_value_int32(env, v, &iv) != napi_ok) return false;
	out = iv;
	return true;
}

static bool get_opt_bool(napi_env env, napi_value obj, const char* key, bool& out) {
	bool has = false;
	if (napi_has_named_property(env, obj, key, &has) != napi_ok || !has) return false;
	napi_value v = nullptr;
	if (napi_get_named_property(env, obj, key, &v) != napi_ok) return false;
	napi_valuetype t = napi_undefined;
	if (napi_typeof(env, v, &t) != napi_ok || t != napi_boolean) return false;
	return napi_get_value_bool(env, v, &out) == napi_ok;
}

static bool get_opt_string(napi_env env, napi_value obj, const char* key, std::string& out) {
	bool has = false;
	if (napi_has_named_property(env, obj, key, &has) != napi_ok || !has) return false;
	napi_value v = nullptr;
	if (napi_get_named_property(env, obj, key, &v) != napi_ok) return false;
	napi_valuetype t = napi_undefined;
	if (napi_typeof(env, v, &t) != napi_ok || t != napi_string) return false;
	size_t len = 0;
	if (napi_get_value_string_utf8(env, v, nullptr, 0, &len) != napi_ok) return false;
	out.assign(len, '\0');
	if (len > 0 && napi_get_value_string_utf8(env, v, out.data(), len + 1, &len) != napi_ok) return false;
	return true;
}

static napi_value js_list_monitors(napi_env env, napi_callback_info) {
	auto list = enumerate_monitors();
	napi_value arr = nullptr;
	napi_create_array_with_length(env, list.size(), &arr);
	for (size_t i = 0; i < list.size(); i++) {
		const auto& m = list[i];
		napi_value obj = nullptr;
		napi_create_object(env, &obj);
		auto set_i32 = [&](const char* k, int v) {
			napi_value nv = nullptr; napi_create_int32(env, v, &nv); napi_set_named_property(env, obj, k, nv);
		};
		set_i32("index", m.index);
		set_i32("x", m.x);
		set_i32("y", m.y);
		set_i32("width", m.width);
		set_i32("height", m.height);
		set_i32("dpi", m.dpi);
		napi_value prim = nullptr; napi_get_boolean(env, m.primary, &prim); napi_set_named_property(env, obj, "primary", prim);
		std::string name = wide_to_utf8(m.deviceName.c_str());
		napi_value nstr = nullptr; napi_create_string_utf8(env, name.c_str(), name.size(), &nstr); napi_set_named_property(env, obj, "name", nstr);
		napi_set_element(env, arr, static_cast<uint32_t>(i), obj);
	}
	return arr;
}

static napi_value js_set_power_policy(napi_env env, napi_callback_info info) {
	size_t argc = 2;
	napi_value argv[2]{};
	napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
	bool keepAwake = false, preventLock = false;
	if (argc >= 1) napi_get_value_bool(env, argv[0], &keepAwake);
	if (argc >= 2) napi_get_value_bool(env, argv[1], &preventLock);
	g_power.set(keepAwake, preventLock);
	napi_value undef = nullptr; napi_get_undefined(env, &undef); return undef;
}

static napi_value js_start_session(napi_env env, napi_callback_info info) {
	size_t argc = 2;
	napi_value argv[2]{};
	napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
	if (argc < 2) { napi_throw_error(env, nullptr, "startSession(options, onFrame) requires 2 arguments"); return nullptr; }
	int monitor = 0, maxFps = 60, bitrateKbps = 6000;
	bool crispStill = true;
	std::string modeStr;
	get_opt_int(env, argv[0], "monitor", monitor);
	get_opt_int(env, argv[0], "maxFps", maxFps);
	get_opt_int(env, argv[0], "bitrateKbps", bitrateKbps);
	get_opt_bool(env, argv[0], "crispStill", crispStill);
	get_opt_string(env, argv[0], "encoderMode", modeStr);
	int encoderMode = (modeStr == "software") ? 1 : (modeStr == "png" ? 2 : 0);
	bool ok = g_session.start(env, argv[1], monitor, maxFps, bitrateKbps, crispStill, encoderMode);
	napi_value res = nullptr; napi_get_boolean(env, ok, &res); return res;
}

static napi_value js_update_session(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value argv[1]{};
	napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
	if (argc >= 1) {
		int monitor = -1, maxFps = -1, bitrateKbps = -1;
		bool bCrisp = true, bPaused = false, keyframe = false;
		int crispStill = get_opt_bool(env, argv[0], "crispStill", bCrisp) ? (bCrisp ? 1 : 0) : -1;
		int paused = get_opt_bool(env, argv[0], "paused", bPaused) ? (bPaused ? 1 : 0) : -1;
		get_opt_int(env, argv[0], "monitor", monitor);
		get_opt_int(env, argv[0], "maxFps", maxFps);
		get_opt_int(env, argv[0], "bitrateKbps", bitrateKbps);
		get_opt_bool(env, argv[0], "requestKeyframe", keyframe);
		g_session.update(monitor, maxFps, bitrateKbps, crispStill, paused, keyframe);
	}
	napi_value undef = nullptr; napi_get_undefined(env, &undef); return undef;
}

static napi_value js_stop_session(napi_env env, napi_callback_info) {
	g_session.stop();
	napi_value undef = nullptr; napi_get_undefined(env, &undef); return undef;
}

static napi_value js_inject_mouse(napi_env env, napi_callback_info info) {
	size_t argc = 7;
	napi_value argv[7]{};
	napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
	if (argc < 7) return nullptr;
	int32_t mon = 0, kind = 0, btn = 0, wx = 0, wy = 0;
	uint32_t x = 0, y = 0;
	napi_get_value_int32(env, argv[0], &mon);
	napi_get_value_int32(env, argv[1], &kind);
	napi_get_value_int32(env, argv[2], &btn);
	napi_get_value_uint32(env, argv[3], &x);
	napi_get_value_uint32(env, argv[4], &y);
	napi_get_value_int32(env, argv[5], &wx);
	napi_get_value_int32(env, argv[6], &wy);
	inject_mouse(mon, kind, btn, static_cast<uint16_t>(x), static_cast<uint16_t>(y), static_cast<int16_t>(wx), static_cast<int16_t>(wy));
	napi_value undef = nullptr; napi_get_undefined(env, &undef); return undef;
}

static napi_value js_inject_key(napi_env env, napi_callback_info info) {
	size_t argc = 4;
	napi_value argv[4]{};
	napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
	if (argc < 4) return nullptr;
	bool down = false, ext = false;
	uint32_t sc = 0, vk = 0;
	napi_get_value_bool(env, argv[0], &down);
	napi_get_value_uint32(env, argv[1], &sc);
	napi_get_value_bool(env, argv[2], &ext);
	napi_get_value_uint32(env, argv[3], &vk);
	send_key_event(down, static_cast<uint16_t>(sc), ext, static_cast<uint16_t>(vk));
	napi_value undef = nullptr; napi_get_undefined(env, &undef); return undef;
}

static napi_value js_release_all_keys(napi_env env, napi_callback_info) {
	release_all_keys();
	napi_value undef = nullptr; napi_get_undefined(env, &undef); return undef;
}

static napi_value js_set_clipboard(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value argv[1]{};
	napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
	if (argc < 1) return nullptr;
	size_t len = 0;
	napi_get_value_string_utf8(env, argv[0], nullptr, 0, &len);
	std::string text(len, '\0');
	if (len > 0) napi_get_value_string_utf8(env, argv[0], text.data(), len + 1, &len);
	bool ok = write_clipboard_utf8(text);
	napi_value res = nullptr; napi_get_boolean(env, ok, &res); return res;
}

static napi_value js_get_clipboard(napi_env env, napi_callback_info) {
	std::string text;
	if (!read_clipboard_utf8(text)) {
		napi_value undef = nullptr; napi_get_undefined(env, &undef); return undef;
	}
	napi_value res = nullptr;
	napi_create_string_utf8(env, text.c_str(), text.size(), &res);
	return res;
}

static napi_value js_get_encoder_name(napi_env env, napi_callback_info) {
	std::string name = g_session.encoder_name();
	napi_value res = nullptr;
	napi_create_string_utf8(env, name.c_str(), name.size(), &res);
	return res;
}

static void on_cleanup(void*) {
	g_session.stop();
	g_power.shutdown();
}

NAPI_MODULE_INIT() {
	napi_add_env_cleanup_hook(env, on_cleanup, nullptr);
	auto reg = [&](const char* name, napi_callback fn) {
		napi_value f = nullptr;
		napi_create_function(env, name, NAPI_AUTO_LENGTH, fn, nullptr, &f);
		napi_set_named_property(env, exports, name, f);
	};
	reg("listMonitors", js_list_monitors);
	reg("setPowerPolicy", js_set_power_policy);
	reg("startSession", js_start_session);
	reg("updateSession", js_update_session);
	reg("stopSession", js_stop_session);
	reg("injectMouse", js_inject_mouse);
	reg("injectKey", js_inject_key);
	reg("releaseAllKeys", js_release_all_keys);
	reg("setClipboard", js_set_clipboard);
	reg("getClipboard", js_get_clipboard);
	reg("setClipboardText", js_set_clipboard);
	reg("getClipboardText", js_get_clipboard);
	reg("getEncoderName", js_get_encoder_name);
	return exports;
}
