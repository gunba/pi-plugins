// Compiles the Windows remote-desktop Node-API addon using MSVC (cl.exe + lib.exe) when building on Windows x64.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const deskRoot = resolve(here, "../..");

function findVsDevCmd() {
	const vswhere = join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
		"Microsoft Visual Studio", "Installer", "vswhere.exe");
	if (!existsSync(vswhere)) return undefined;
	try {
		const install = execFileSync(vswhere, [
			"-latest", "-products", "*",
			"-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
			"-property", "installationPath",
		], { encoding: "utf8" }).trim();
		if (!install) return undefined;
		const vcvars = join(install, "VC", "Auxiliary", "Build", "vcvars64.bat");
		return existsSync(vcvars) ? vcvars : undefined;
	} catch { return undefined; }
}

export function buildRemoteDesktopNative() {
	if (process.platform !== "win32" || process.arch !== "x64") return;
	const outDir = join(deskRoot, "dist", "host");
	mkdirSync(outDir, { recursive: true });
	const output = join(outDir, "remote-desktop-win32-x64.node");
	const src = join(here, "remote_desktop_win.cpp");
	const inc = join(here, "include");
	const def = join(here, "node_api.def");
	const work = mkdtempSync(join(tmpdir(), "pi-desk-rd-build-"));
	const lib = join(work, "node_api.lib");
	const obj = join(work, "remote_desktop_win.obj");
	const libs = [
		lib, "delayimp.lib", "d3d11.lib", "dxgi.lib", "mfplat.lib", "mf.lib", "mfuuid.lib",
		"user32.lib", "gdi32.lib", "kernel32.lib", "windowscodecs.lib", "ole32.lib",
	];
	try {
		const vcvars = findVsDevCmd();
		const batLines = [
			"@echo off",
			...(vcvars ? [`call "${vcvars}" >nul || exit /b 1`] : []),
			`lib.exe /nologo /def:"${def}" /out:"${lib}" /machine:x64 || exit /b 1`,
			`cl.exe /nologo /O2 /LD /std:c++20 /EHsc /DUNICODE /D_UNICODE /DWIN32_LEAN_AND_MEAN /DNOMINMAX /I"${inc}" /Fo"${obj}" "${src}" /Fe:"${output}" /link /DELAYLOAD:node.exe ${libs.map(l => `"${l}"`).join(" ")} || exit /b 1`,
		];
		const bat = join(work, "build.bat");
		writeFileSync(bat, batLines.join("\r\n") + "\r\n");
		execFileSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", bat], {
			cwd: work,
			stdio: "inherit",
		});
		if (!existsSync(output)) throw new Error(`Expected native addon at ${output}`);
	} catch (error) {
		if (process.env.CI) throw error;
		console.warn("Skipping Windows remote desktop native addon (MSVC build failed):", error instanceof Error ? error.message : String(error));
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	buildRemoteDesktopNative();
}
