import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { KavaloError } from "./util.js";

/** On the hosted service a workspace owner is a stranger, so webhooks must not reach the server's own network. */
export const hostedMode = () => process.env.KAVALO_ACCOUNTS === "1";

function privateV4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0) || a >= 224;
}

export function privateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return privateV4(ip);
  if (v !== 6) return true;
  const s = ip.toLowerCase();
  const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return privateV4(mapped[1]);
  if (/^::[0-9a-f]{1,4}(:[0-9a-f]{1,4})?$/.test(s) || /^::\d+\.\d+\.\d+\.\d+$/.test(s) || s.startsWith("64:ff9b:")) return true;
  return s === "::" || s === "::1" || s.startsWith("fc") || s.startsWith("fd") || s.startsWith("fe8") || s.startsWith("fe9") || s.startsWith("fea") || s.startsWith("feb") || s.startsWith("::ffff:");
}

/** Cheap check at creation time: scheme and literal hosts. */
export function checkWebhookUrl(u: URL): void {
  if (!hostedMode()) return;
  if (u.protocol !== "https:") throw new KavaloError("Webhooks on the hosted service must use https.", "bad_request");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || (isIP(host) && privateAddress(host)))
    throw new KavaloError("Webhooks must point to a public address.", "bad_request");
}

/** Full check right before a delivery: every address the name resolves to must be public. */
export async function assertPublicTarget(url: string): Promise<void> {
  if (!hostedMode()) return;
  const u = new URL(url);
  checkWebhookUrl(u);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return;
  const addrs = await lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => privateAddress(a.address))) throw new Error("webhook target is not a public address");
}
