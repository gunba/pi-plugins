import { savedOrNetwork } from "./bootstrap.ts";
import {
	accountConfiguration, accountOrigin, deviceKey, identifier, workspaceIdentity,
	type AccountConfiguration, type DeviceKey, type WorkspaceDevice, type MembershipPeer, type MembershipLease,
} from "../shared/account.ts";
import { accountNow } from "../shared/account-clock.ts";
import { newKeyProof, sendWithProof } from "../shared/account-proof.ts";
import { signChannelProof, type ProofPurpose } from "../shared/account-channel.ts";
import { CredentialVerifier } from "../shared/device-credential.ts";

interface BrowserKey { key: CryptoKey; publicKey: DeviceKey }
/** `next`: the key this browser is moving to, until the account service knows it. */
interface BrowserDevice extends BrowserKey { id: string; next?: BrowserKey }
export interface AccountDirectory { account: string; revision: number; devices: Array<WorkspaceDevice & { online: boolean }> }
export class BrowserSignInRequired extends Error {
	constructor() { super("Sign in to your Pi Desk account."); }
}

function keyDatabase(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open("pi-desk-account", 1);
		request.onupgradeneeded = () => request.result.createObjectStore("identities");
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(new Error("Browser device storage is unavailable."));
	});
}
async function newKey(): Promise<BrowserKey> {
	const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, false, ["sign", "verify"]);
	return { key: pair.privateKey, publicKey: (await deviceKey(await crypto.subtle.exportKey("jwk", pair.publicKey))).key };
}
/** Reads this browser's identity and stores what `change` makes of it, in one transaction, so all its tabs agree on one. */
async function changeDevice(namespace: string, change: (saved: BrowserDevice | undefined) => BrowserDevice): Promise<BrowserDevice> {
	const db = await keyDatabase();
	try {
		const device = await new Promise<BrowserDevice>((resolve, reject) => {
			const transaction = db.transaction("identities", "readwrite"), store = transaction.objectStore("identities");
			const request = store.get(namespace);
			let value: BrowserDevice;
			request.onsuccess = () => { value = change(request.result); if (value !== request.result) store.put(value, namespace); };
			transaction.oncomplete = () => resolve(value);
			transaction.onerror = transaction.onabort = () => reject(new Error("Cannot load this browser's account identity."));
		});
		identifier(device.id);
		if (!(device.key instanceof CryptoKey) || device.key.type !== "private" || device.key.extractable
			|| device.key.algorithm.name !== "ECDSA") throw new Error("Invalid browser account identity.");
		await deviceKey(device.publicKey);
		return device;
	} finally { db.close(); }
}
async function storedDevice(namespace: string): Promise<BrowserDevice> {
	// Made outside the transaction, which would end while waiting for it.
	const candidate = { id: crypto.randomUUID(), ...await newKey() };
	return changeDevice(namespace, saved => saved ?? candidate);
}
async function forgetDevice(namespace: string, expected: string): Promise<void> {
	const db = await keyDatabase();
	try {
		await new Promise<void>((resolve, reject) => {
			const transaction = db.transaction("identities", "readwrite");
			const store = transaction.objectStore("identities"), request = store.get(namespace);
			request.onsuccess = () => { if (request.result?.id === expected) store.delete(namespace); };
			transaction.oncomplete = () => resolve();
			transaction.onerror = transaction.onabort = () => reject(new Error("Cannot remove the browser identity."));
		});
	} finally { db.close(); }
}

export class BrowserAccount {
	readonly config: AccountConfiguration;
	private device?: BrowserDevice;
	private namespace: string;
	private logoutKey: string;
	private credential?: { token: string; expires: number };
	private pending?: Promise<{ token: string; expires: number }>;
	private listeners = new Set<() => void>();
	private revoked = false;
	private needsSignIn = false;
	private closed = false;
	private epoch = 0;
	private credentials: CredentialVerifier;
	private storageChanged = (event: StorageEvent) => {
		if ((!event.key || event.key === this.logoutKey) && this.markedOut()) {
			this.needsSignIn = true; this.epoch++; this.credential = undefined; this.device = undefined; this.pending = undefined; this.changed();
		}
	};
	private constructor(config: AccountConfiguration) {
		this.config = config;
		this.credentials = new CredentialVerifier(config);
		this.namespace = `${config.origin}|${workspaceIdentity(config)}`;
		this.logoutKey = `pi-desk:signed-out:${this.namespace}`;
		this.needsSignIn = this.markedOut();
		addEventListener("storage", this.storageChanged);
	}
	static async open(origin: string): Promise<BrowserAccount> {
		origin = accountOrigin(origin);
		// Saved like the workspace's configuration (bootstrap.ts).
		const key = `pi-desk:account-configuration:${origin}`, saved = localStorage.getItem(key);
		const read = (value: unknown) => {
			const config = accountConfiguration(value);
			if (config.origin !== origin || !config.appOrigins.includes(location.origin)) throw new Error("This app is not authorized for the account service.");
			return config;
		};
		const network = (async () => {
			const response = await fetch(`${origin}/config`, {
				cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(120_000),
			});
			if (!response.ok) throw new Error("Pi Desk account service is unavailable.");
			const value = await response.json(), config = read(value);
			localStorage.setItem(key, JSON.stringify(value));
			return config;
		})();
		const known = () => { try { return saved ? read(JSON.parse(saved)) : undefined; } catch { return undefined; } };
		return new BrowserAccount(await savedOrNetwork(network, known()));
	}
	private markedOut(): boolean { return localStorage.getItem(this.logoutKey) === "1"; }
	/** Whether this browser may be enrolled; the account service has the final word on each request. */
	signedIn(): boolean { return !this.closed && !this.markedOut() && !this.needsSignIn && !this.revoked; }
	watch(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
	private changed(): void { for (const listener of this.listeners) listener(); }
	/**
	 * Ask to enrol this browser: the account service returns an approval page, where the owner signs in with Google
	 * and approves it, then comes back here.
	 */
	async signIn(): Promise<void> {
		if (this.revoked) {
			if (this.device) await forgetDevice(this.namespace, this.device.id);
			this.device = undefined; this.credential = undefined; this.revoked = false;
		}
		this.needsSignIn = false;
		localStorage.removeItem(this.logoutKey);
		const device = await this.identity();
		const result = await this.request<{ enrolled?: boolean; approve?: string }>("/enrolments", {
			id: device.id, kind: "browser", key: device.publicKey, name: navigator.platform || "Browser", returnTo: location.origin,
		});
		if (result.enrolled) { this.changed(); return; }
		const approve = new URL(String(result.approve));
		if (approve.origin !== this.config.origin) throw new Error("The account service returned an invalid approval link.");
		location.assign(approve.href);
	}
	private async identity(): Promise<BrowserDevice> {
		if (this.closed || this.markedOut()) throw new BrowserSignInRequired();
		if (this.device) return this.device;
		const epoch = this.epoch, device = await storedDevice(this.namespace);
		if (this.closed || epoch !== this.epoch) throw new BrowserSignInRequired();
		return this.device = device;
	}
	/** Registers where this browser's notifications go (null: none); `test` sends one now (account push.ts). */
	async push(subscription: PushSubscriptionJSON | null, test = false): Promise<{ subscribed: boolean; sent: number }> {
		return this.request(`/devices/${(await this.identity()).id}/push`, { subscription, test });
	}
	/** The workspace's push key, which a subscription is bound to. */
	async pushKey(): Promise<string> { return (await this.request<{ key: string }>("/push")).key; }
	/** Another tab may have moved this browser to a stronger key, which the service then knows it by. */
	private async rekeyed(device: BrowserDevice): Promise<boolean> {
		const epoch = this.epoch, saved = await storedDevice(this.namespace);
		if (epoch !== this.epoch || saved.id !== device.id || saved.publicKey.x === device.publicKey.x) return false;
		this.device = saved; this.credential = undefined;
		return true;
	}
	/** Moves this browser from a P-256 key to a P-384 one, by which the account service knows it from then on (SECURITY.md "Post-quantum"). */
	private async strengthen(): Promise<void> {
		const device = await this.identity();
		if (device.publicKey.crv === "P-384") return;
		const epoch = this.epoch, candidate = await newKey();
		// Stored before the service learns of it: were the answer lost, only this key would still work.
		const saved = await changeDevice(this.namespace, saved => !saved || saved.id !== device.id || saved.next || saved.publicKey.crv === "P-384" ? saved ?? device : { ...saved, next: candidate });
		if (epoch !== this.epoch || saved.id !== device.id) return;
		const { next } = saved;
		if (next) {
			const { thumbprint } = await deviceKey(device.publicKey), moved = { id: device.id, ...next };
			try { await this.request(`/devices/${device.id}/key`, { key: next.publicKey, proof: await newKeyProof(device.id, thumbprint, next.key) }, device); }
			catch (error) {
				const known = await this.request(`/devices/${device.id}/credential`, {}, moved).then(() => true, () => false);
				if (!known) throw error;
			}
			await changeDevice(this.namespace, saved => saved?.id === device.id && saved.publicKey.crv !== "P-384" ? moved : saved ?? moved);
		}
		if (epoch === this.epoch) { this.device = undefined; this.credential = undefined; }
	}
	/** Every request is signed with this browser's device key; `signer` is another key of its own. */
	async request<T>(path: string, input?: Record<string, unknown>, signer?: BrowserDevice): Promise<T> {
		if (this.closed || this.markedOut()) throw new BrowserSignInRequired();
		const epoch = this.epoch;
		const url = new URL(path, this.config.origin);
		if (!path.startsWith("/") || url.origin !== this.config.origin || url.search || url.hash) throw new Error("Invalid account request.");
		const method = input === undefined ? "GET" : "POST", body = input === undefined ? "" : JSON.stringify(input);
		const device = signer ?? await this.identity();
		const { response, value } = await sendWithProof({ id: device.id, method, url: url.href, body, accessToken: "" }, device.key, async proof => {
			if (this.closed || this.markedOut() || epoch !== this.epoch) throw new BrowserSignInRequired();
			const response = await fetch(url, {
				method, credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60_000),
				headers: { "X-Pi-Desk-Proof": proof, ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
				...(input === undefined ? {} : { body }),
			});
			if (this.closed || epoch !== this.epoch) throw new BrowserSignInRequired();
			const value = await response.json().catch(() => ({}));
			if (this.closed || epoch !== this.epoch) throw new BrowserSignInRequired();
			return { response, value, status: response.status, error: typeof value?.error === "string" ? value.error : undefined, date: response.headers.get("Date") };
		});
		if (!response.ok) {
			if (response.status === 401 || value?.error === "device_not_found") {
				this.needsSignIn = true; this.credential = undefined; this.changed(); throw new BrowserSignInRequired();
			}
			if (value?.error === "invalid_device_proof" && !signer && await this.rekeyed(device)) return this.request<T>(path, input);
			if (value?.error === "device_revoked") { this.revoked = true; this.credential = undefined; this.changed(); }
			throw new Error(typeof value?.error === "string" ? value.error : "Account request failed.");
		}
		return value as T;
	}
	async enrol(): Promise<{ token: string; expires: number }> {
		if (this.credential && this.credential.expires > accountNow() / 1000 + 90) return this.credential;
		if (this.pending) return this.pending;
		const epoch = this.epoch;
		const job = (async () => {
			// Without it the browser still connects, with the key it has, and tries again with its next credential.
			await this.strengthen().catch(error => console.warn("This browser's account key could not be replaced:", error));
			const device = await this.identity();
			const value = await this.request<{ token: string; expires: number }>(`/devices/${device.id}/credential`, {});
			if (typeof value.token !== "string" || !Number.isSafeInteger(value.expires)) throw new Error("Invalid account credential.");
			if (this.closed || epoch !== this.epoch) throw new BrowserSignInRequired();
			this.credential = value; return value;
		})().finally(() => { if (this.pending === job) this.pending = undefined; });
		this.pending = job; return job;
	}
	async directory(): Promise<AccountDirectory> {
		const value = await this.request<AccountDirectory>("/workspace");
		if (value.account !== workspaceIdentity(this.config) || !Array.isArray(value.devices)) throw new Error("Invalid account directory.");
		const device = await this.identity();
		if (!value.devices.some(item => item.id === device.id && item.kind === "browser" && item.revoked === undefined)) {
			this.revoked = true; this.credential = undefined; this.changed();
			throw new BrowserSignInRequired();
		}
		return value;
	}
	async deviceId(): Promise<string> { return (await this.identity()).id; }
	verifier(): CredentialVerifier { return this.credentials; }
	async certificate(): Promise<string> { return (await this.enrol()).token; }
	async signProof(payload: Uint8Array<ArrayBuffer>, purpose: ProofPurpose): Promise<string> {
		return signChannelProof(payload, purpose, (await this.identity()).key);
	}
	async lease(peers: MembershipPeer[]): Promise<MembershipLease> {
		return this.request(`/devices/${(await this.identity()).id}/lease`, { peers });
	}
	async signOut(): Promise<void> {
		const device = await this.identity();
		if (!this.revoked) await this.request(`/devices/${device.id}/revoke`, {});
		localStorage.setItem(this.logoutKey, "1");
		this.epoch++; this.needsSignIn = true; this.credential = undefined; this.changed();
		await forgetDevice(this.namespace, device.id);
		this.device = undefined; this.credential = undefined; this.changed();
	}
	close(): void {
		this.closed = true; this.epoch++;
		removeEventListener("storage", this.storageChanged);
		this.listeners.clear(); this.credential = undefined;
	}
}
