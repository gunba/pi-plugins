import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { PersistenceCreator, DataProtectionScope, type IPersistence } from "@azure/msal-node-extensions";
import { generateKeyPair, exportJWK, importJWK, type JWK } from "jose";
import {
	accountConfiguration, deviceKey, identifier, signatureAlgorithm, workspaceIdentity,
	type AccountConfiguration, type DeviceKey, type MembershipPeer, type MembershipLease,
} from "../shared/account.ts";
import { accountClockLead, accountNow } from "../shared/account-clock.ts";
import { newKeyProof, sendWithProof } from "../shared/account-proof.ts";
import type { PushNotice } from "../account/push.ts";
import { AccountNetwork } from "./account-network.ts";
import { signChannelProof, type ProofPurpose } from "../shared/account-channel.ts";
import { AccountSignInRequired } from "./account-errors.ts";
export interface NativeDeviceIdentity { id: string; key: DeviceKey; thumbprint: string }
/** The protected store's contents. `next`: the key this computer is moving to, until the account service knows it. */
interface SavedIdentity { version: 1; account: string; id: string; privateKey: JWK; next?: JWK }
const publicPart = ({ kty, crv, x, y }: JWK) => deviceKey({ kty, crv, x, y });
const signingKey = async (key: JWK) => await importJWK({ ...key, ext: false }, signatureAlgorithm(key.crv)) as CryptoKey;
export interface EnrolmentApproval { url: string; code: string; expires: number }

/**
 * This computer's device key, in OS-protected persistence (DPAPI on Windows, the Secret Service on Linux). The account
 * service knows it by that key once the owner approves it; every request is signed with it.
 */
export class NativeAccountIdentity {
	readonly config: AccountConfiguration;
	device: NativeDeviceIdentity;
	private key: CryptoKey;
	private network: AccountNetwork;
	private secret: IPersistence;
	/** The file whose lock guards the protected store. */
	private guard: string;
	private certificateValue?: { token: string; expires: number };
	private renewing?: Promise<string>;

	private constructor(config: AccountConfiguration, device: NativeDeviceIdentity, key: CryptoKey,
		network: AccountNetwork, secret: IPersistence, guard: string) {
		this.config = config; this.device = device; this.key = key; this.network = network; this.secret = secret; this.guard = guard;
	}
	/**
	 * `identityOrigin`: the account service where this identity was created. The protected store is named after it,
	 * so the identity, and its device ID, stay the same when the account service moves.
	 */
	static async open(directory: string, configuration: AccountConfiguration,
		options: { create?: boolean; proxy?: string; replaceRevokedId?: string; identityOrigin?: string } = {}): Promise<NativeAccountIdentity> {
		if (options.replaceRevokedId && !options.create) throw new Error("Identity replacement requires explicit enrolment.");
		if (!["linux", "win32"].includes(process.platform)) throw new Error("Protected account persistence requires Windows or Linux.");
		const config = accountConfiguration(configuration);
		const privateDirectory = join(directory, "account");
		await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
		const path = await realpath(privateDirectory);
		const identity = workspaceIdentity(config);
		const namespace = createHash("sha256").update(JSON.stringify([
			process.platform === "win32" ? path.toLowerCase() : path, options.identityOrigin ?? config.origin, identity,
		])).digest("hex");
		const secret = await PersistenceCreator.createPersistence({
			cachePath: join(path, "device"), dataProtectionScope: DataProtectionScope.CurrentUser,
			serviceName: "Pi Desk", accountName: `${namespace}:device`, usePlaintextFileOnLinux: false,
		});
		// CLI sign-in and a running host may load this identity concurrently.
		const guard = join(path, "identity"), release = await lockfile.lock(guard, { realpath: false, retries: 3 });
		let saved: SavedIdentity | undefined;
		try {
			const contents = await secret.load();
			if (contents) saved = JSON.parse(contents);
			if (options.replaceRevokedId && saved?.id === options.replaceRevokedId) saved = undefined;
			if (!saved) {
				if (!options.create) throw new AccountSignInRequired();
				const pair = await generateKeyPair("ES384", { extractable: true });
				saved = { version: 1, account: identity, id: crypto.randomUUID(),
					privateKey: await exportJWK(pair.privateKey) };
				await secret.save(JSON.stringify(saved));
			}
		} finally { await release(); }
		if (saved.version !== 1 || saved.account !== identity || identifier(saved.id) !== saved.id
			|| typeof saved.privateKey?.d !== "string") {
			throw new Error("Stored account identity does not match this computer.");
		}
		return new NativeAccountIdentity(config, { id: saved.id, ...await publicPart(saved.privateKey) }, await signingKey(saved.privateKey),
			new AccountNetwork(options.proxy), secret, guard);
	}
	/** Moves this computer from a P-256 key to a P-384 one, by which the account service knows it from then on (SECURITY.md "Post-quantum"). */
	async strengthen(): Promise<void> {
		if (this.device.key.crv === "P-384") return;
		const release = await lockfile.lock(this.guard, { realpath: false, retries: 3 });
		try {
			const saved = JSON.parse(await this.secret.load() ?? "null") as SavedIdentity | null;
			if (saved?.id !== this.device.id) throw new Error("Stored account identity does not match this computer.");
			// Unless another process, such as a sign-in from the terminal, has moved it already.
			if (saved.privateKey.crv !== "P-384") {
				if (!saved.next) {
					// Stored before the service learns of it: were the answer lost, only this key would still work.
					saved.next = await exportJWK((await generateKeyPair("ES384", { extractable: true })).privateKey);
					await this.secret.save(JSON.stringify(saved));
				}
				const next = await publicPart(saved.next), key = await signingKey(saved.next);
				try { await this.request(`/devices/${this.device.id}/key`, { key: next.key, proof: await newKeyProof(this.device.id, this.device.thumbprint, key) }); }
				catch (error) {
					const known = await this.request(`/devices/${this.device.id}/credential`, {}, key).then(() => true, () => false);
					if (!known) throw error;
				}
				saved.privateKey = saved.next; delete saved.next;
				await this.secret.save(JSON.stringify(saved));
			}
			this.key = await signingKey(saved.privateKey); this.device = { id: saved.id, ...await publicPart(saved.privateKey) };
			this.certificateValue = undefined;
		} finally { await release(); }
	}
	/**
	 * Join the workspace: the account service gives an approval link, which the owner opens in any browser to sign in
	 * with Google and approve this computer; meanwhile this waits. A computer that is already enrolled returns at once.
	 */
	async signIn(name: string, show: (approval: EnrolmentApproval) => Promise<void>): Promise<void> {
		try { await this.certificate(); return; }
		catch (error) { if (!(error instanceof AccountSignInRequired)) throw error; }
		const result = await this.request<{ enrolled?: boolean; approve?: string; code?: string; expires?: number }>("/enrolments", {
			id: this.device.id, kind: "host", name, key: this.device.key,
		});
		if (!result.enrolled) {
			if (typeof result.approve !== "string" || typeof result.code !== "string" || !Number.isSafeInteger(result.expires)) {
				throw new Error("The account service returned an invalid approval.");
			}
			const approve = new URL(result.approve);
			if (approve.origin !== this.config.origin) throw new Error("The account service returned an invalid approval.");
			await show({ url: approve.href, code: result.code, expires: result.expires! });
			for (;;) {
				if (accountNow() > result.expires!) throw new Error("The approval link expired. Start sign-in again.");
				await delay(2000);
				try { await this.certificate(); return; }
				catch (error) { if (!(error instanceof AccountSignInRequired)) throw error; }
			}
		}
		await this.certificate();
	}
	async request<T>(path: string, input?: Record<string, unknown>, key = this.key): Promise<T> {
		const url = new URL(path, this.config.origin);
		if (url.origin !== this.config.origin || url.search || url.hash || !path.startsWith("/")) throw new Error("Invalid account request.");
		const method = input === undefined ? "GET" : "POST", body = input === undefined ? "" : JSON.stringify(input);
		const lead = accountClockLead();
		const { response } = await sendWithProof({ id: this.device.id, method, url: url.href, body, accessToken: "" }, key, async proof => {
			const response = await this.network.request<T & { error?: string }>(method, url.href, {
				headers: { "X-Pi-Desk-Proof": proof, ...(method === "POST" ? { "Content-Type": "application/json" } : {}) }, body,
			});
			return { response, status: response.status, error: response.body.error, date: response.headers.date };
		});
		// Said once per change, in host.log or the terminal: a wrong clock also breaks things Desk cannot work around.
		if (accountClockLead() !== lead && accountClockLead()) {
			const seconds = Math.round(Math.abs(accountClockLead()) / 1000);
			console.error(`This computer's clock is ${seconds} s ${accountClockLead() > 0 ? "ahead of" : "behind"} the Desk account service's. Desk dates its account requests by the service's clock.`);
		}
		if (response.status < 200 || response.status >= 300) {
			if (response.status === 401 || response.body.error === "device_not_found") throw new AccountSignInRequired();
			const codes = ["device_revoked", "device_identity_changed", "workspace_access_denied", "device_not_found"];
			throw new Error(codes.includes(response.body.error ?? "") ? response.body.error : "Account request failed.");
		}
		return response.body;
	}
	async certificate(): Promise<string> {
		if (this.certificateValue && this.certificateValue.expires > accountNow() / 1000 + 90) return this.certificateValue.token;
		if (this.renewing) return this.renewing;
		this.renewing = this.request<{ token: string; expires: number }>(`/devices/${this.device.id}/credential`, {})
			.then(value => { this.certificateValue = value; return value.token; }).finally(() => { this.renewing = undefined; });
		return this.renewing;
	}
	signProof(payload: Uint8Array<ArrayBuffer>, purpose: ProofPurpose): Promise<string> {
		return signChannelProof(payload, purpose, this.key);
	}
	verifier() { return this.network.verifier(this.config); }
	lease(peers: MembershipPeer[], purpose?: "party"): Promise<MembershipLease> {
		return this.request(`/devices/${this.device.id}/lease`, { peers, ...(purpose ? { purpose } : {}) });
	}
	heartbeat(connected: boolean): Promise<unknown> {
		return this.request(`/devices/${this.device.id}/heartbeat`, { connected });
	}
	/** A notification for the owner's browsers that receive them (account push.ts). */
	notify(notice: PushNotice): Promise<unknown> {
		return this.request(`/devices/${this.device.id}/notify`, notice as unknown as Record<string, unknown>);
	}
	async signOut(): Promise<void> {
		// Revoke before removing the key; offline failure must not pretend remote access was revoked.
		await this.request(`/devices/${this.device.id}/revoke`, {});
		await this.secret.delete();
		this.certificateValue = undefined;
	}
	close(): void { this.network.close(); }
}
