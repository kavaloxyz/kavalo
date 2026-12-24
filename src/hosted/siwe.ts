import { randomBytes } from "node:crypto";
import { KavaloError } from "../engine/util.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

/**
 * Sign-In with Ethereum (EIP-4361), server side.
 *
 * The server writes the whole message (domain, address, nonce, times), remembers it, and later only
 * accepts a signature over exactly that text. So there is no message parsing to get wrong: the
 * signature must recover to the address the message names, and the message must be one we issued,
 * unused and fresh. Works with any EOA wallet (MetaMask, Rabby, Coinbase Wallet, Brave, OKX…).
 */

const enc = new TextEncoder();
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

export function isAddress(a: unknown): a is string {
  return typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
}

/** EIP-55 mixed-case checksum address. */
export function checksumAddress(address: string): string {
  const lower = address.toLowerCase().replace(/^0x/, "");
  const h = hex(keccak_256(enc.encode(lower)));
  let out = "0x";
  for (let i = 0; i < 40; i++) out += parseInt(h[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  return out;
}

/** keccak256("\x19Ethereum Signed Message:\n" + len + message), as personal_sign / EIP-191 does. */
export function personalMessageHash(message: string): Uint8Array {
  const body = enc.encode(message);
  const prefix = enc.encode(`\x19Ethereum Signed Message:\n${body.length}`);
  const all = new Uint8Array(prefix.length + body.length);
  all.set(prefix);
  all.set(body, prefix.length);
  return keccak_256(all);
}

/** The address that produced a 65-byte personal_sign signature (r ‖ s ‖ v), lower-case. Throws on a malformed signature. */
export function recoverAddress(message: string, signature: string): string {
  const sig = Buffer.from(signature.replace(/^0x/, ""), "hex");
  if (sig.length !== 65) throw new Error("signature must be 65 bytes");
  let v = sig[64];
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) throw new Error("bad recovery byte");
  // noble's "recovered" layout is recovery ‖ r ‖ s
  const rec = new Uint8Array(65);
  rec[0] = v;
  rec.set(sig.subarray(0, 64), 1);
  const pub = secp256k1.recoverPublicKey(rec, personalMessageHash(message), { prehash: false });
  const uncompressed = secp256k1.Point.fromBytes(pub).toBytes(false);
  return "0x" + hex(keccak_256(uncompressed.subarray(1)).subarray(12));
}

interface Pending {
  message: string;
  address: string;
  expires: number;
}

/** Issues sign-in messages and checks the signed ones. One instance per server process. */
export class SiweIssuer {
  private pending = new Map<string, Pending>();

  constructor(private ttlMs = 10 * 60_000) {}

  /** The exact EIP-4361 text the wallet will show and sign. */
  issue(opts: { domain: string; uri: string; address: string; chainId: number; statement?: string }): { message: string; nonce: string } {
    this.sweep();
    if (this.pending.size > 20_000) throw new KavaloError("Too many sign-ins in progress. Try again in a few minutes.", "rate_limited");
    const nonce = randomBytes(12).toString("hex");
    const now = new Date();
    const exp = new Date(now.getTime() + this.ttlMs);
    const message = [
      `${opts.domain} wants you to sign in with your Ethereum account:`,
      checksumAddress(opts.address),
      "",
      opts.statement ?? "Sign in to Kavalo. This only proves you own this wallet: it does not send a transaction or cost any gas.",
      "",
      `URI: ${opts.uri}`,
      "Version: 1",
      `Chain ID: ${Math.max(1, Math.floor(opts.chainId) || 1)}`,
      `Nonce: ${nonce}`,
      `Issued At: ${now.toISOString()}`,
      `Expiration Time: ${exp.toISOString()}`,
    ].join("\n");
    this.pending.set(nonce, { message, address: opts.address.toLowerCase(), expires: exp.getTime() });
    return { message, nonce };
  }

  /** Returns the signer's lower-case address, or throws with a reason a person can act on. Each message works once. */
  verify(message: string, signature: string): string {
    const nonce = /\nNonce: ([0-9a-f]+)\n/.exec(String(message))?.[1];
    const p = nonce ? this.pending.get(nonce) : undefined;
    if (!nonce || !p || p.message !== message) throw new Error("This sign-in request is unknown or was already used. Start again.");
    this.pending.delete(nonce);
    if (p.expires < Date.now()) throw new Error("This sign-in request expired. Start again.");
    let signer: string;
    try {
      signer = recoverAddress(message, signature);
    } catch {
      throw new Error("The wallet returned a signature we could not read.");
    }
    if (signer !== p.address) throw new Error("The signature is not from the wallet that asked to sign in.");
    return signer;
  }

  private sweep() {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expires < now) this.pending.delete(k);
  }
}
