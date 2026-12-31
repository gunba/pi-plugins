import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { compactVerify, CompactSign } from "jose";
import { deviceKey, signatureAlgorithm, signsWith, type DeviceKey } from "./account.ts";
import { accountNow } from "./account-clock.ts";
import { CredentialVerifier, type DeviceCredential } from "./device-credential.ts";
import { API_VERSION } from "./release.ts";
import { base64, CHANNEL_FEATURES, newSecret, PROTOCOL_VERSION, SecureChannel, unbase64, validId, validSecret } from "./secure-channel.ts";

export type ProofPurpose = "pi-desk-client-hello+jws" | "pi-desk-host-hello+jws" | "pi-desk-host-admission+jws"
	| "pi-desk-party-offer+jws" | "pi-desk-party-accept+jws";
export type ChannelPurpose = "control" | "party";
const offerPurpose = (purpose: ChannelPurpose): ProofPurpose => purpose === "party" ? "pi-desk-party-offer+jws" : "pi-desk-client-hello+jws";
const acceptPurpose = (purpose: ChannelPurpose): ProofPurpose => purpose === "party" ? "pi-desk-party-accept+jws" : "pi-desk-host-hello+jws";
export interface ChannelIdentity {
	certificate(): Promise<string>;
	signProof(payload: Uint8Array<ArrayBuffer>, purpose: ProofPurpose): Promise<string>;
}
export interface ChannelWire { type: "offer" | "accept"; credential: string; proof: string }
export interface ChannelHandlers {
	output: (wire: string) => void | Promise<void>;
	input: (message: unknown) => void;
	failed: (error: Error) => void;
}
export interface ChannelSession { channel: SecureChannel; peer: DeviceCredential; own: DeviceCredential }
/**
 * features: channel formats this end can use (secure-channel.ts). kem: ML-KEM-1024, the client's fresh encapsulation key
 * in its offer and the ciphertext made with it in the answer. Both are signed with the rest and ignored by older ends.
 */
interface Hello {
	protocol: number; api: number; host: string; nonce: string; key: DeviceKey; credential: string;
	offer?: string; features?: string[]; kem?: string;
}
export class ChannelVersionError extends Error {
	constructor() { super("Update Pi Desk on the computer and reload the app."); }
}
const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", { fatal: true });
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value));
const digest = async (value: unknown) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes(value)));

export function signChannelProof(payload: Uint8Array<ArrayBuffer>, purpose: ProofPurpose, key: CryptoKey): Promise<string> {
	return new CompactSign(payload).setProtectedHeader({ alg: signsWith(key), typ: purpose }).sign(key);
}
function wire(value: unknown, type: ChannelWire["type"]): ChannelWire {
	if (!value || typeof value !== "object") throw new Error("Invalid channel handshake.");
	const input = value as ChannelWire;
	if (input.type !== type || typeof input.credential !== "string" || input.credential.length > 8000
		|| typeof input.proof !== "string" || input.proof.length > 4000) throw new Error("Invalid channel handshake.");
	return { type, credential: input.credential, proof: input.proof };
}
async function proof(value: string, credential: DeviceCredential, purpose: ProofPurpose): Promise<Record<string, unknown>> {
	if (value.length > 4000) throw new Error("Invalid channel proof.");
	const result = await compactVerify(value, credential.verificationKey, { algorithms: [signatureAlgorithm(credential.key.crv)] });
	if (result.protectedHeader.typ !== purpose) throw new Error("Incorrect proof purpose.");
	const payload = JSON.parse(decoder.decode(result.payload));
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid channel proof.");
	return payload as Record<string, unknown>;
}
async function hello(message: ChannelWire, credential: DeviceCredential, purpose: ProofPurpose, host: string): Promise<Hello> {
	const data = await proof(message.proof, credential, purpose);
	if (data.protocol !== PROTOCOL_VERSION || data.api !== API_VERSION) throw new ChannelVersionError();
	if (data.host !== host || !validSecret(data.nonce)
		|| data.credential !== base64(await digest(message.credential))) throw new Error("Channel context does not match.");
	const key = (await deviceKey(data.key)).key;
	// Both are 1,568 bytes.
	if (key.crv !== "P-256" || data.kem !== undefined && (typeof data.kem !== "string" || !/^[\w-]{2091}$/.test(data.kem))) throw new Error("Invalid channel key.");
	const features = Array.isArray(data.features) ? data.features.filter((item): item is string => typeof item === "string").slice(0, 16) : undefined;
	return { protocol: PROTOCOL_VERSION, api: API_VERSION, host, nonce: data.nonce, key, credential: data.credential as string,
		...(typeof data.offer === "string" ? { offer: data.offer } : {}), ...(features ? { features } : {}), ...(typeof data.kem === "string" ? { kem: data.kem } : {}) };
}
async function ephemeral(): Promise<{ privateKey: CryptoKey; publicKey: DeviceKey }> {
	const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
	return { privateKey: pair.privateKey, publicKey: (await deviceKey(await crypto.subtle.exportKey("jwk", pair.publicKey))).key };
}
/**
 * The channel's keys come from an ECDH P-256 secret and, when both ends sent one, an ML-KEM-1024 secret: whoever would
 * read a recording has to break both.
 */
async function channel(privateKey: CryptoKey, remote: DeviceKey, quantum: Uint8Array | undefined, offer: ChannelWire, accept: ChannelWire,
	client: Hello, host: Hello, device: string, role: "host" | "client", handlers: ChannelHandlers, purpose: ChannelPurpose): Promise<SecureChannel> {
	const publicKey = await crypto.subtle.importKey("jwk", remote, { name: "ECDH", namedCurve: "P-256" }, false, []);
	const agreed = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256));
	const shared = new Uint8Array(agreed.length + (quantum?.length ?? 0));
	shared.set(agreed); if (quantum) shared.set(quantum, agreed.length);
	let material: CryptoKey;
	try { material = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]); }
	finally { agreed.fill(0); shared.fill(0); quantum?.fill(0); }
	const root = new Uint8Array(await crypto.subtle.deriveBits({
		name: "HKDF", hash: "SHA-256", salt: await digest([offer, accept]),
		info: bytes([purpose === "party" ? "pi-desk-party-channel" : "pi-desk-account-channel", PROTOCOL_VERSION, ...(quantum ? ["ml-kem-1024"] : [])]),
	}, material, 256));
	try {
		return await SecureChannel.create({
			secret: base64(root), clientNonce: client.nonce, challenge: host.nonce, host: host.host, device, role,
		}, handlers.output, handlers.input, handlers.failed,
		// Compact frames only when both ends offered them.
		{ compact: !!client.features?.includes("compact") && !!host.features?.includes("compact") });
	} finally { root.fill(0); }
}

/** One fresh ephemeral key per connection; a reply is accepted at most once. */
export class ClientHandshake {
	readonly offer: ChannelWire;
	private privateKey?: CryptoKey;
	private quantumKey?: Uint8Array;
	private own: DeviceCredential;
	private data: Hello;
	private verifier: CredentialVerifier;
	private purpose: ChannelPurpose;
	private constructor(offer: ChannelWire, key: CryptoKey, quantumKey: Uint8Array, own: DeviceCredential, data: Hello, verifier: CredentialVerifier,
		purpose: ChannelPurpose) {
		this.offer = offer; this.privateKey = key; this.quantumKey = quantumKey; this.own = own; this.data = data; this.verifier = verifier; this.purpose = purpose;
	}
	static async create(host: string, identity: ChannelIdentity, verifier: CredentialVerifier, purpose: ChannelPurpose = "control"): Promise<ClientHandshake> {
		if (!validId(host)) throw new Error("Invalid target computer.");
		const credential = await identity.certificate(), own = await verifier.verify(credential, purpose === "party" ? "host" : "browser");
		if (own.id === host) throw new Error("A computer cannot connect to itself.");
		const key = await ephemeral(), quantum = ml_kem1024.keygen();
		const data: Hello = { protocol: PROTOCOL_VERSION, api: API_VERSION, host, nonce: newSecret(),
			key: key.publicKey, credential: base64(await digest(credential)), features: [...CHANNEL_FEATURES], kem: base64(quantum.publicKey) };
		const offer: ChannelWire = { type: "offer", credential,
			proof: await identity.signProof(bytes(data), offerPurpose(purpose)) };
		return new ClientHandshake(offer, key.privateKey, quantum.secretKey, own, data, verifier, purpose);
	}
	async finish(value: unknown, handlers: ChannelHandlers): Promise<ChannelSession> {
		const key = this.privateKey, quantumKey = this.quantumKey; this.close();
		if (!key || !quantumKey) throw new Error("Channel handshake is no longer available.");
		const accept = wire(value, "accept"), peer = await this.verifier.verify(accept.credential, "host", this.data.host);
		const data = await hello(accept, peer, acceptPurpose(this.purpose), this.data.host);
		if (data.offer !== base64(await digest(this.offer)) || Math.min(this.own.expires, peer.expires) <= accountNow() / 1000) {
			throw new Error("Host response does not authorize this handshake.");
		}
		const quantum = data.kem ? ml_kem1024.decapsulate(unbase64(data.kem), quantumKey) : undefined;
		return { channel: await channel(key, data.key, quantum, this.offer, accept, this.data, data, this.own.id, "client", handlers, this.purpose),
			peer, own: this.own };
	}
	close(): void { this.privateKey = undefined; this.quantumKey = undefined; }
}

export async function acceptChannelOffer(value: unknown, host: string, identity: ChannelIdentity, verifier: CredentialVerifier,
	authorize: (peer: DeviceCredential) => Promise<void>, handlers: ChannelHandlers,
	purpose: ChannelPurpose = "control"): Promise<ChannelSession & { accept: ChannelWire }> {
	const offer = wire(value, "offer"), peer = await verifier.verify(offer.credential, purpose === "party" ? "host" : "browser");
	if (peer.id === host) throw new Error("A computer cannot connect to itself.");
	const client = await hello(offer, peer, offerPurpose(purpose), host);
	await authorize(peer);
	const credential = await identity.certificate(), own = await verifier.verify(credential, "host", host);
	const key = await ephemeral(), quantum = client.kem ? ml_kem1024.encapsulate(unbase64(client.kem)) : undefined;
	const data: Hello = { protocol: PROTOCOL_VERSION, api: API_VERSION, host, nonce: newSecret(),
		key: key.publicKey, credential: base64(await digest(credential)), offer: base64(await digest(offer)), features: [...CHANNEL_FEATURES],
		...(quantum ? { kem: base64(quantum.cipherText) } : {}) };
	const accept: ChannelWire = { type: "accept", credential,
		proof: await identity.signProof(bytes(data), acceptPurpose(purpose)) };
	if (Math.min(own.expires, peer.expires) <= accountNow() / 1000) throw new Error("Channel authorization expired.");
	return { channel: await channel(key.privateKey, client.key, quantum?.sharedSecret, offer, accept, client, data, peer.id, "host", handlers, purpose),
		peer, own, accept };
}

export async function hostAdmission(identity: ChannelIdentity, origin: string, nonce: string): Promise<{ credential: string; proof: string }> {
	if (!validSecret(nonce)) throw new Error("Invalid broker challenge.");
	const credential = await identity.certificate();
	return { credential, proof: await identity.signProof(bytes({
		protocol: PROTOCOL_VERSION, origin, nonce, credential: base64(await digest(credential)),
	}), "pi-desk-host-admission+jws") };
}
export async function verifyHostAdmission(value: unknown, origin: string, nonce: string, host: string,
	verifier: CredentialVerifier): Promise<DeviceCredential> {
	if (!value || typeof value !== "object" || !validSecret(nonce)) throw new Error("Invalid host admission.");
	const input = value as { credential: string; proof: string };
	if (typeof input.credential !== "string" || typeof input.proof !== "string") throw new Error("Invalid host admission.");
	const peer = await verifier.verify(input.credential, "host", host);
	const data = await proof(input.proof, peer, "pi-desk-host-admission+jws");
	if (data.protocol !== PROTOCOL_VERSION || data.origin !== origin || data.nonce !== nonce
		|| data.credential !== base64(await digest(input.credential))) throw new Error("Invalid host admission proof.");
	return peer;
}
