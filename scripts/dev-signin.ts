// Local testing only: signs throwaway wallets in to a Kavalo server on localhost,
// the second through the first one's invite link, and lets the second do one thing.
// Usage: npx tsx scripts/dev-signin.ts [http://localhost:5995]
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { personalMessageHash } from "../src/hosted/siwe.js";

const base = process.argv[2] ?? "http://localhost:5995";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) throw new Error("dev-signin only talks to localhost");

function wallet() {
  const sk = secp256k1.utils.randomSecretKey();
  const pub = secp256k1.getPublicKey(sk, false);
  const address = "0x" + Buffer.from(keccak_256(pub.subarray(1)).subarray(12)).toString("hex");
  const sign = (message: string) => {
    const rec = secp256k1.sign(personalMessageHash(message), sk, { prehash: false, format: "recovered" });
    return "0x" + Buffer.from(rec.subarray(1)).toString("hex") + (27 + rec[0]).toString(16);
  };
  return { address, sign };
}
async function signIn(ref?: string) {
  const w = wallet();
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const { message } = (await (await post("/auth/wallet/nonce", { address: w.address })).json()) as { message: string };
  const r = await post("/auth/wallet/verify", { message, signature: w.sign(message), ref });
  if (!r.ok) throw new Error("verify failed: " + (await r.text()));
  const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
  return { address: w.address, cookie, post: (path: string, body: unknown) => post(path, body, { cookie, "x-kavalo-console": "1" }) };
}

const a = await signIn();
const b = await signIn(a.address);
const did = await b.post("/api/v1/tools/task_quick_add", { line: "Try the invite board in:MOB" });
const moved = did.ok ? await b.post("/api/v1/tools/task_move", { id: ((await did.json()) as any).result.id, status: "done" }) : did;
console.log(JSON.stringify({ inviter: a.address, invited: b.address, action_ok: did.ok, moved_ok: moved.ok, inviter_cookie: a.cookie }));
