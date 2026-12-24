import { pathToFileURL } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import type { Server } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { kavaloHome, type Kavalo } from "../app.js";
import type { Actor, KavaloEvent, Scope } from "../engine/engine.js";
import { seedDemo } from "../engine/seed.js";
import { KavaloError } from "../engine/util.js";
import { ASSISTANT_MODEL } from "../agent/assistant.js";
import { SiweIssuer, isAddress } from "../hosted/siwe.js";
import { MAIN, shortAddress, type Role, type Tenants } from "../hosted/tenants.js";
import { buildMcpServer, VERSION } from "../mcp/server.js";
import { invoke, toolMeta } from "../mcp/tools.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      actor?: Actor;
      /** The workspace this request acts on (always the one app unless hosted accounts are on). */
      cad?: Kavalo;
      /** Console only: owner of the workspace, or a teammate it was shared with. */
      role?: Role;
      /** Console only: the signed-in wallet (hosted mode). */
      wallet?: string | null;
    }
  }
}

const here = dirname(fileURLToPath(import.meta.url));
/** web/ sits next to src/ and dist/ in both dev and the published package. */
export const WEB_DIR = [resolve(here, "../../web"), resolve(here, "../../../web")].find((p) => existsSync(p)) ?? resolve(here, "../../web");

const STATUS: Record<string, number> = { bad_request: 400, bad_query: 400, unauthorized: 401, forbidden: 403, locked: 423, not_found: 404, conflict: 409, not_undoable: 409, rate_limited: 429, unavailable: 503 };

function sendError(res: Response, e: unknown) {
  if (e instanceof KavaloError) {
    res.status(STATUS[e.code] ?? 400).json({ error: e.code, message: e.message, hint: e.hint ?? null });
    return;
  }
  console.error(e);
  res.status(500).json({ error: "internal", message: (e as Error)?.message ?? String(e) });
}

function cookie(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) {
      try {
        return decodeURIComponent(v.join("="));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function bearer(req: Request): string | undefined {
  const m = (req.headers.authorization ?? "").match(/^Bearer\s+(.+)$/i);
  return m?.[1]?.trim();
}

export interface ServeOptions {
  port: number;
  host?: string;
  /** Allow requests whose Host header is not localhost (only for tests / reverse proxies you control). */
  allowAnyHost?: boolean;
  /** Hosted mode: wallet accounts, each with its own workspace. */
  tenants?: Tenants;
}

export function createApp(app: Kavalo, opts: { allowAnyHost?: boolean; tenants?: Tenants } = {}) {
  const tenants = opts.tenants ?? null;
  const siwe = new SiweIssuer();
  const http = express();
  http.disable("x-powered-by");
  http.set("trust proxy", false);

  // DNS-rebinding guard: a web page can point its own domain at 127.0.0.1, so refuse other host names.
  // When deployed behind a proxy, KAVALO_PUBLIC_URL names the one public host that is also allowed.
  const pub = publicConfig();
  http.use((req, res, next) => {
    if (opts.allowAnyHost) return next();
    const host = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return next();
    if (pub.hosts.some((h) => host === h || host === "www." + h)) return next();
    res.status(421).type("text/plain").send("Kavalo only answers on localhost.");
  });
  const secure = pub.https ? "; Secure" : "";
  const setSession = (res: Response, session: string) =>
    res.setHeader("Set-Cookie", `kav_session=${encodeURIComponent(session)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}${secure}`);
  http.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  // ───────────── auth ─────────────
  /** The signed-in browser: a wallet account (hosted mode) or the owner of the main workspace. */
  const consoleOf = (req: Request): { cad: Kavalo; address: string | null; role: Role } | null => {
    const s = cookie(req, "kav_session");
    const t = tenants?.session(s);
    if (t) return { cad: tenants!.get(t.ws), address: t.address, role: t.role };
    return app.engine.checkSession(s) ? { cad: app, address: null, role: "owner" } : null;
  };
  /** Settings that only the workspace owner may change (teammates can still work in it). */
  const ownerOnly = (req: Request, res: Response, next: NextFunction) => {
    if (req.role === "owner") return next();
    sendError(res, new KavaloError("Only the owner of this workspace can do that.", "forbidden"));
  };
  /** The server owner: signed in with the admin password to the main workspace. */
  const serverOwner = (req: Request, res: Response, next: NextFunction) => {
    if (req.cad === app && req.role === "owner" && !req.wallet) return next();
    sendError(res, new KavaloError("Only the server owner can see this.", "forbidden"));
  };
  const isConsole = (req: Request) => !!consoleOf(req);
  /** Which workspace issued a bearer token. */
  const appForToken = (token: string) => (tenants ? tenants.get(tenants.wsForToken(token)) : app);

  function auth(scope: Scope | "console" = "read") {
    return (req: Request, res: Response, next: NextFunction) => {
      try {
        const token = bearer(req);
        if (token) {
          if (scope === "console") throw new KavaloError("This endpoint is for the signed-in console only.", "forbidden");
          const cad = appForToken(token);
          const actor = cad.engine.actorForToken(token, "rest");
          if (!actor) throw new KavaloError("Unknown or revoked token.", "unauthorized", "Create one with `kavalo connect`.");
          req.actor = actor;
          req.cad = cad;
          return next();
        }
        const signed = consoleOf(req);
        if (signed) {
          // cookie auth: require a custom header on writes so other sites cannot forge requests
          if (req.method !== "GET" && req.headers["x-kavalo-console"] !== "1") throw new KavaloError("Missing X-Kavalo-Console header.", "forbidden");
          req.actor = signed.role === "owner" ? signed.cad.engine.ownerActor("console") : signed.cad.engine.personActor("w-" + signed.address!.slice(2, 10), shortAddress(signed.address!));
          req.cad = signed.cad;
          req.role = signed.role;
          req.wallet = signed.address;
          return next();
        }
        res.setHeader("WWW-Authenticate", 'Bearer realm="kavalo-mcp"');
        throw new KavaloError("Sign in: send Authorization: Bearer <token>, or open the console with `kavalo open`.", "unauthorized");
      } catch (e) {
        sendError(res, e);
      }
    };
  }

  http.get("/auth", (req, res) => {
    const session = app.engine.redeemLoginKey(String(req.query.key ?? ""));
    if (!session) {
      res.status(401).type("html").send(page("Sign-in link expired", "This link was already used or is older than 15 minutes. Run <code>kavalo open</code> for a fresh one."));
      return;
    }
    setSession(res, session);
    res.redirect(302, "/app");
  });
  http.post("/auth/logout", (req, res) => {
    app.engine.endSession(cookie(req, "kav_session"));
    tenants?.endSession(cookie(req, "kav_session"));
    res.setHeader("Set-Cookie", `kav_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
    res.json({ ok: true });
  });

  // Password sign-in for deployed servers (KAVALO_ADMIN_PASSWORD). Off unless the variable is set.
  const failures = new Map<string, { n: number; until: number }>();
  http.post("/auth/password", express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
    const ip = String(req.headers["x-real-ip"] ?? req.socket.remoteAddress ?? "?");
    const f = failures.get(ip);
    if (f && f.until > Date.now()) {
      res.status(429).type("html").send(page("Slow down", "Too many wrong passwords. Try again in a few minutes."));
      return;
    }
    if (!pub.password || !passwordMatches(String(req.body?.password ?? ""), pub.password)) {
      const n = (f?.n ?? 0) + 1;
      failures.set(ip, { n, until: n >= 5 ? Date.now() + 10 * 60_000 : 0 });
      if (failures.size > 10_000) failures.clear();
      res.status(401).type("html").send(signInPage(pub.password ? "Wrong password." : "Password sign-in is turned off on this server."));
      return;
    }
    failures.delete(ip);
    setSession(res, app.engine.createSession());
    res.redirect(303, "/app");
  });

  // Owner password form (linked from /signin as "Server owner").
  http.get("/auth/password", (_req, res) => {
    if (!pub.password) {
      res.status(404).type("html").send(page("Not available", "Password sign-in is turned off on this server."));
      return;
    }
    res.type("html").send(signInPage());
  });

  // CA admin panel (/admin): posts the token contract address shown in the landing hero.
  // Off unless KAVALO_CA_PASSWORD is set; 5 wrong passwords lock an IP out for 15 minutes.
  const caFailures = new Map<string, { n: number; until: number }>();
  http.post("/api/admin/token", express.json({ limit: "4kb" }), (req, res) => {
    const secret = process.env.KAVALO_CA_PASSWORD?.trim();
    if (!secret) return void res.status(404).json({ error: "not_available", message: "The CA panel is turned off on this server." });
    const ip = String(req.headers["x-real-ip"] ?? req.socket.remoteAddress ?? "?");
    const f = caFailures.get(ip);
    if (f && f.until > Date.now()) return void res.status(429).json({ error: "too_many", message: "Too many wrong passwords. Try again in 15 minutes." });
    if (!passwordMatches(String(req.body?.password ?? ""), secret)) {
      const n = (f && f.until !== 0 && f.until < Date.now() ? 0 : f?.n ?? 0) + 1;
      caFailures.set(ip, { n, until: n >= 5 ? Date.now() + 15 * 60_000 : 0 });
      if (caFailures.size > 10_000) caFailures.clear();
      return void res.status(401).json({ error: "wrong_password", message: "Wrong password." });
    }
    caFailures.delete(ip);
    if (req.body?.check) return void res.json({ ok: true, token: tokenInfo() });
    const ca = String(req.body?.ca ?? "").trim();
    const chain = String(req.body?.chain ?? "").trim();
    if (ca && !/^[A-Za-z0-9:_.-]{20,120}$/.test(ca)) return void res.status(400).json({ error: "bad_ca", message: "That does not look like a contract address." });
    if (chain.length > 30 || /[<>"]/.test(chain)) return void res.status(400).json({ error: "bad_chain", message: "Chain name is too long." });
    const buy = String(req.body?.buy ?? "").trim();
    if (buy && !/^https:\/\/[^\s<>"]{4,300}$/.test(buy)) return void res.status(400).json({ error: "bad_buy", message: "The buy link must be a full https:// URL." });
    saveToken(ca ? { ca, chain: chain || null, buy: buy || null } : null);
    res.json({ ok: true, token: tokenInfo() });
  });

  // ───────────── wallet sign-in (hosted mode): Sign-In with Ethereum, one workspace per wallet ─────────────
  const walletTries = new Map<string, { n: number; reset: number }>();
  const newAccounts = new Map<string, { n: number; reset: number }>();
  const newAccountsPerIp = Number(process.env.KAVALO_NEW_ACCOUNTS_PER_IP) || 40;
  const tooMany = (req: Request) => {
    const ip = String(req.headers["x-real-ip"] ?? req.socket.remoteAddress ?? "?");
    const now = Date.now();
    const w = walletTries.get(ip);
    if (!w || w.reset < now) {
      walletTries.set(ip, { n: 1, reset: now + 10 * 60_000 });
      if (walletTries.size > 50_000) walletTries.clear();
      return false;
    }
    return ++w.n > 40;
  };
  http.post("/auth/wallet/nonce", express.json({ limit: "4kb" }), (req, res) => {
    try {
      if (!tenants) throw new KavaloError("Wallet sign-in is not turned on on this server.", "not_found");
      if (tooMany(req)) throw new KavaloError("Too many sign-in attempts. Wait a few minutes.", "rate_limited");
      const address = req.body?.address;
      if (!isAddress(address)) throw new KavaloError("Send the wallet address (0x… 40 hex characters).", "bad_request");
      const host = (req.headers.host ?? "localhost").toLowerCase();
      const proto = pub.https ? "https" : "http";
      const { message } = siwe.issue({ domain: host, uri: `${proto}://${host}`, address, chainId: Number(req.body?.chainId) || 1 });
      res.json({ message });
    } catch (e) {
      sendError(res, e);
    }
  });
  http.post("/auth/wallet/verify", express.json({ limit: "16kb" }), (req, res) => {
    try {
      if (!tenants) throw new KavaloError("Wallet sign-in is not turned on on this server.", "not_found");
      if (tooMany(req)) throw new KavaloError("Too many sign-in attempts. Wait a few minutes.", "rate_limited");
      const message = String(req.body?.message ?? "");
      const signature = String(req.body?.signature ?? "");
      if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new KavaloError("The wallet returned an unexpected signature format.", "bad_request");
      // the message must be for this host: a signature collected by another site cannot sign in here
      const host = (req.headers.host ?? "").toLowerCase();
      if (!message.startsWith(host + " wants you to sign in")) throw new KavaloError("This sign-in message is for a different site.", "forbidden");
      let address: string;
      try {
        address = siwe.verify(message, signature);
      } catch (e) {
        throw new KavaloError((e as Error).message, "unauthorized");
      }
      const ip = String(req.headers["x-real-ip"] ?? req.socket.remoteAddress ?? "?");
      const now = Date.now();
      const isNew = !tenants.account(address);
      const w = newAccounts.get(ip);
      if (isNew && w && w.reset >= now && w.n >= newAccountsPerIp) throw new KavaloError("Too many new workspaces from this network today. Try again tomorrow.", "rate_limited");
      const { account, created } = tenants.accountFor(address, typeof req.body?.ref === "string" ? req.body.ref.slice(0, 42) : undefined);
      if (created) {
        if (!w || w.reset < now) newAccounts.set(ip, { n: 1, reset: now + 86400_000 });
        else w.n++;
        if (newAccounts.size > 50_000) for (const [k, v] of newAccounts) if (v.reset < now) newAccounts.delete(k);
      }
      setSession(res, tenants.createSession(account.ws, account.address));
      res.json({ ok: true, address: account.address, created });
    } catch (e) {
      sendError(res, e);
    }
  });

  // ───────────── MCP (stateless streamable HTTP, one server per request) ─────────────
  http.post("/mcp", express.json({ limit: "2mb" }), async (req, res) => {
    const token = bearer(req);
    let actor: Actor | null = null;
    const cad = token ? appForToken(token) : app;
    try {
      actor = token ? cad.engine.actorForToken(token, "mcp") : null;
    } catch (e) {
      sendError(res, e);
      return;
    }
    if (!actor) {
      res.status(401).setHeader("WWW-Authenticate", 'Bearer realm="kavalo-mcp"').json({ error: "unauthorized", message: "Send Authorization: Bearer <token>. Run `npx kavalo-mcp connect` to make one." });
      return;
    }
    const server = buildMcpServer(cad.ctx(actor));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      if (!res.headersSent) sendError(res, e);
    }
  });
  http.all("/mcp", (_req, res) => {
    res.status(405).setHeader("Allow", "POST").json({ error: "method_not_allowed", message: "This MCP endpoint is stateless: POST JSON-RPC to /mcp." });
  });

  // ───────────── REST ─────────────
  const api = express.Router();
  const jsonSmall = express.json({ limit: "512kb" });
  const jsonLarge = express.json({ limit: "5mb" });
  api.use((req, res, next) => (req.path === "/import" ? jsonLarge : jsonSmall)(req, res, next));

  api.get("/meta/tools", (_req, res) => res.json(toolMeta()));
  api.get("/meta/info", (_req, res) =>
    res.json({
      name: "kavalo-mcp",
      version: VERSION,
      mcp: "/mcp",
      tools: toolMeta().length,
      // token contract address shown in the landing hero (KAVALO_TOKEN_CA, optional KAVALO_TOKEN_CHAIN)
      token: tokenInfo(),
    }),
  );
  api.get("/meta/session", (req, res) => {
    const c = consoleOf(req);
    res.json({ console: !!c, account: c?.address ?? null, role: c?.role ?? null, accounts: !!tenants, password: !!pub.password, walletconnect: tenants ? process.env.KAVALO_WALLETCONNECT_PROJECT_ID || null : null });
  });

  // public pulse for the landing page and /board: totals, the invite board and kinds of recent changes (no content)
  let pulseCache: { at: number; body: unknown } | null = null;
  api.get("/meta/pulse", (_req, res) => {
    if (!tenants) return void res.json({ hosted: false });
    if (!pulseCache || Date.now() - pulseCache.at > 4000) pulseCache = { at: Date.now(), body: { hosted: true, ...tenants.pulse(), leaderboard: tenants.leaderboard(20).map(({ who, invites }) => ({ who, invites })) } };
    res.setHeader("Cache-Control", "no-store");
    res.json(pulseCache.body);
  });

  api.post("/tools/:name", auth("read"), async (req, res) => {
    try {
      res.json({ ok: true, result: await invoke(String(req.params.name), req.body ?? {}, req.cad!.ctx(req.actor!)) });
    } catch (e) {
      sendError(res, e);
    }
  });

  api.get("/events", auth("read"), (req, res) => {
    const engine = req.cad!.engine;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive" });
    res.write(`event: hello\ndata: ${JSON.stringify({ at: engine.now(), as: req.actor!.name })}\n\n`);
    const onEvent = (ev: KavaloEvent) => res.write(`event: kavalo\ndata: ${JSON.stringify(ev)}\n\n`);
    engine.events.on("event", onEvent);
    const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.on("close", () => {
      clearInterval(ping);
      engine.events.off("event", onEvent);
    });
  });

  // console-only administration
  api.get("/tokens", auth("console"), (req, res) => res.json(req.cad!.engine.tokens()));
  api.post("/tokens", auth("console"), ownerOnly, (req, res) => {
    try {
      const b = req.body ?? {};
      const scopes = (Array.isArray(b.scopes) ? b.scopes : ["read", "write"]).filter((s: string) => ["read", "write", "admin"].includes(s));
      const cad = req.cad!;
      const projects = Array.isArray(b.projects) && b.projects.length ? b.projects.map((k: string) => cad.ws.mustProject(k).id) : null;
      const name = String(b.name ?? "Agent").slice(0, 60) || "Agent";
      const t = cad.engine.createToken({ name, scopes, projects, ratePerMin: Number(b.rate_per_min) || undefined });
      tenants?.indexToken(t.token, tenants.idOf(cad));
      res.json({ token: t.token, id: t.id, member: "@" + t.member.handle });
    } catch (e) {
      sendError(res, e);
    }
  });
  api.delete("/tokens/:id", auth("console"), ownerOnly, (req, res) => {
    try {
      req.cad!.engine.revokeToken(String(req.params.id));
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e);
    }
  });
  api.get("/approvals", auth("console"), (req, res) => res.json(req.cad!.engine.approvals(req.query.status ? String(req.query.status) : undefined)));
  api.post("/approvals/:id/decide", auth("console"), async (req, res) => {
    try {
      res.json(await req.cad!.engine.decideApproval(req.actor!, String(req.params.id), !!req.body?.approve, req.body?.reason));
    } catch (e) {
      sendError(res, e);
    }
  });
  api.get("/policy", auth("console"), (req, res) => res.json(req.cad!.engine.policy()));
  api.put("/policy", auth("console"), ownerOnly, (req, res) => {
    try {
      const b = req.body ?? {};
      const patch: Record<string, unknown> = {};
      for (const k of ["task_delete", "project_archive", "sprint_close", "webhook_change"]) if (typeof b[k] === "boolean") patch[k] = b[k];
      for (const k of ["bulk_threshold", "expire_hours"]) if (Number.isFinite(b[k])) patch[k] = Math.max(0, Math.floor(b[k]));
      res.json(req.cad!.engine.setPolicy(req.actor!, patch));
    } catch (e) {
      sendError(res, e);
    }
  });
  api.post("/projects/:key/hold", auth("console"), (req, res) => {
    try {
      res.json(req.cad!.ws.lockProject(req.actor!, String(req.params.key), req.body?.hold !== false, req.body?.reason));
    } catch (e) {
      sendError(res, e);
    }
  });
  api.post("/undo/:id", auth("console"), (req, res) => {
    try {
      res.json(req.cad!.engine.undo(req.actor!, String(req.params.id)));
    } catch (e) {
      sendError(res, e);
    }
  });
  api.get("/export", auth("console"), ownerOnly, (req, res) => {
    res.setHeader("content-disposition", `attachment; filename="kavalo-export-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json(req.cad!.ws.exportAll());
  });
  api.post("/import", auth("console"), ownerOnly, (req, res) => {
    try {
      res.json(req.cad!.ws.importAll(req.actor!, req.body?.data, req.body?.mode === "replace" ? "replace" : "merge"));
    } catch (e) {
      sendError(res, e);
    }
  });
  // ───────────── built-in assistant (console only; the API key stays on the server) ─────────────
  api.get("/assistant", auth("console"), (req, res) => {
    res.json({ configured: req.cad!.assistant.configured, model: ASSISTANT_MODEL, actor: req.cad!.engine.assistantActor().name });
  });
  api.post("/assistant/reset", auth("console"), (req, res) => {
    req.cad!.assistant.reset(String(req.body?.conversation ?? ""));
    res.json({ ok: true });
  });
  api.post("/assistant/chat", auth("console"), async (req, res) => {
    const text = String(req.body?.message ?? "").trim();
    if (!text || text.length > 8000) {
      sendError(res, new KavaloError("Send a message between 1 and 8000 characters.", "bad_request"));
      return;
    }
    if (!req.cad!.assistant.configured) {
      sendError(res, new KavaloError("The assistant is not set up on this server.", "unavailable", "Set ANTHROPIC_API_KEY in the server environment and restart."));
      return;
    }
    // hosted service: each wallet workspace gets a daily allowance, and the whole server has a ceiling.
    // The check runs again before every model call, and a workspace runs one turn at a time, so parallel requests cannot outrun it.
    let guard: (() => void) | undefined;
    if (tenants && req.wallet) {
      const perWs = Number(process.env.KAVALO_ASSISTANT_DAILY_USD) || 0.5;
      const perWsCalls = Number(process.env.KAVALO_ASSISTANT_DAILY_CALLS) || 150;
      const total = Number(process.env.KAVALO_ASSISTANT_TOTAL_DAILY_USD) || 25;
      const wsId = tenants.idOf(req.cad!);
      const t = tenants;
      guard = () => {
        const s = t.spendToday(wsId);
        if (s.ws_usd >= perWs || s.ws_requests >= perWsCalls) throw new KavaloError("This workspace has used today's assistant allowance. It resets at midnight UTC.", "rate_limited");
        if (s.total_usd >= total) throw new KavaloError("The assistant is resting for today. Your agents over MCP keep working.", "rate_limited");
      };
      try {
        if (req.cad!.assistant.busy) throw new KavaloError("The assistant is still working on the last message in this workspace.", "conflict");
        guard();
      } catch (e) {
        sendError(res, e);
        return;
      }
    }
    // newline-delimited JSON, flushed per event (nginx: X-Accel-Buffering off)
    res.status(200).setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("X-Accel-Buffering", "no");
    const abort = new AbortController();
    res.on("close", () => { if (!res.writableEnded) abort.abort(); });
    try {
      await req.cad!.assistant.chat(req.body?.conversation ? String(req.body.conversation) : undefined, text, (ev) => res.write(JSON.stringify(ev) + "\n"), abort.signal, guard);
    } catch (e) {
      res.write(JSON.stringify({ type: "error", message: (e as Error).message }) + "\n");
    }
    res.end();
  });
  api.post("/demo", auth("console"), ownerOnly, (req, res) => {
    const engine = req.cad!.engine;
    const r = seedDemo(engine);
    engine.emit("workspace.seeded", r);
    res.json(r);
  });
  // ───────────── hosted accounts: who am I, teammates, switching workspaces, deleting ─────────────
  const walletOnly = (req: Request, res: Response, next: NextFunction) => {
    if (tenants && req.wallet) return next();
    sendError(res, new KavaloError("This is for wallet accounts.", "not_found"));
  };
  api.get("/account", auth("console"), (req, res) => {
    if (!tenants || !req.wallet) {
      res.json({ address: null, role: req.role, workspaces: [], members: [] });
      return;
    }
    const current = tenants.idOf(req.cad!);
    const own = tenants.account(req.wallet);
    res.json({
      address: req.wallet,
      role: req.role,
      workspace: current,
      own_workspace: own?.ws ?? null,
      workspaces: tenants.workspacesFor(req.wallet).map((w) => ({ ...w, current: w.ws === current, label: w.role === "owner" ? "My workspace" : "Shared by " + shortAddress(w.owner) })),
      members: req.role === "owner" ? tenants.members(current) : [],
      invite: { link: `${pub.url ?? `http://${req.headers.host ?? "localhost"}`}/?ref=${req.wallet}`, ...tenants.invites(req.wallet) },
    });
  });
  api.post("/account/switch", auth("console"), walletOnly, (req, res) => {
    if (!tenants!.switchSession(cookie(req, "kav_session"), String(req.body?.ws ?? ""))) {
      sendError(res, new KavaloError("You do not have access to that workspace.", "forbidden"));
      return;
    }
    res.json({ ok: true });
  });
  api.post("/account/members", auth("console"), walletOnly, ownerOnly, (req, res) => {
    try {
      const address = String(req.body?.address ?? "").trim();
      if (!isAddress(address)) throw new KavaloError("Enter a wallet address: 0x followed by 40 hex characters.", "bad_request");
      if (address.toLowerCase() === req.wallet) throw new KavaloError("That is your own wallet.", "bad_request");
      tenants!.grant(tenants!.idOf(req.cad!), address);
      res.json({ ok: true, members: tenants!.members(tenants!.idOf(req.cad!)) });
    } catch (e) {
      sendError(res, e instanceof KavaloError ? e : new KavaloError((e as Error).message, "bad_request"));
    }
  });
  api.delete("/account/members/:address", auth("console"), walletOnly, ownerOnly, (req, res) => {
    tenants!.revoke(tenants!.idOf(req.cad!), String(req.params.address));
    res.json({ ok: true, members: tenants!.members(tenants!.idOf(req.cad!)) });
  });
  api.delete("/account", auth("console"), walletOnly, (req, res) => {
    // must type the wallet address to confirm; deletes the wallet's own workspace, not ones shared with it
    if (String(req.body?.confirm ?? "").toLowerCase() !== req.wallet) {
      sendError(res, new KavaloError("To delete, send your wallet address as confirm.", "bad_request"));
      return;
    }
    try {
      tenants!.deleteAccount(req.wallet!);
    } catch (e) {
      sendError(res, e);
      return;
    }
    res.setHeader("Set-Cookie", `kav_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
    res.json({ ok: true });
  });
  // the server owner (admin password) sees what the AI costs, per wallet
  api.get("/admin/usage", auth("console"), serverOwner, (req, res) => {
    if (!tenants) {
      res.json({ hosted: false });
      return;
    }
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
    res.json({ hosted: true, accounts: tenants.count(), alert_usd: Number(process.env.KAVALO_USAGE_ALERT_USD) || null, ...tenants.usageReport(days) });
  });
  api.post("/admin/backup", auth("console"), serverOwner, async (_req, res) => {
    try {
      res.json(tenants ? await tenants.backup() : { skipped: "single workspace: copy the data folder" });
    } catch (e) {
      sendError(res, e);
    }
  });

  api.use((_req, res) => res.status(404).json({ error: "not_found", message: "No such API route. See /docs." }));
  http.use("/api/v1", api);

  // liveness for uptime monitors: the process answers and the main database reads
  http.get("/healthz", (_req, res) => {
    try {
      app.engine.db.raw.prepare("SELECT 1").get();
      res.type("text/plain").setHeader("Cache-Control", "no-store").send("ok");
    } catch {
      res.status(503).type("text/plain").send("database unavailable");
    }
  });

  // ───────────── web: landing, docs, console ─────────────
  http.get("/docs", (_req, res) => res.sendFile(join(WEB_DIR, "landing", "docs.html")));
  const CONSOLE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
  http.use("/app", (_req, res, next) => {
    res.setHeader("Content-Security-Policy", CONSOLE_CSP);
    next();
  });
  http.get(["/app", "/app/"], (req, res) => {
    if (!isConsole(req)) {
      if (tenants) {
        res.redirect(302, "/signin");
        return;
      }
      if (pub.password) res.status(401).type("html").send(signInPage());
      else res.status(401).type("html").send(page("Open the console from your terminal", "For safety the console only opens from a one-time link. Run <code>npx kavalo-mcp open</code> (or <code>kavalo open</code>) on this computer."));
      return;
    }
    res.sendFile(join(WEB_DIR, "console", "index.html"));
  });
  // Owner studio (/studio): contract address, countdown, buyback and burn tools. Lives outside the npm package,
  // in studio/ next to web/, and is mounted only on a server that sets KAVALO_CA_PASSWORD.
  const studioEntry = join(WEB_DIR, "..", "studio", "index.mjs");
  if (process.env.KAVALO_CA_PASSWORD?.trim() && existsSync(studioEntry)) {
    const studio = express.Router();
    http.use(studio);
    (import(pathToFileURL(studioEntry).href) as Promise<{ mount: (r: unknown, e: unknown, o: unknown) => Promise<unknown> }>)
      .then((m) => m.mount(studio, express, { home: kavaloHome(), password: process.env.KAVALO_CA_PASSWORD!.trim(), tokenInfo, saveToken, stats: () => (tenants ? tenants.pulse() : null) }))
      .catch((e) => console.error("studio failed to load:", (e as Error).message));
  }

  // pages are always revalidated; pictures, fonts and scripts may be kept by the browser for a while
  const cacheFor = (res: Response, file: string) => {
    if (/\.(png|jpe?g|webp|svg|ico|woff2?)$/i.test(file)) res.setHeader("Cache-Control", "public, max-age=86400");
    else if (/\.(css|js|mjs)$/i.test(file)) res.setHeader("Cache-Control", "public, max-age=600");
    else res.setHeader("Cache-Control", "no-cache");
  };
  http.use("/app", express.static(join(WEB_DIR, "console"), { index: false, setHeaders: cacheFor }));
  http.use("/", express.static(join(WEB_DIR, "landing"), { extensions: ["html"], setHeaders: cacheFor }));
  http.use((_req, res) => res.status(404).type("html").send(page("Not found", 'Nothing here. Go to <a href="/">the homepage</a> or <a href="/app">the console</a>.')));
  return http;
}

export function serve(app: Kavalo, opts: ServeOptions): Promise<Server> {
  const http = createApp(app, { allowAnyHost: opts.allowAnyHost, tenants: opts.tenants });
  return new Promise((ok, fail) => {
    const s = http.listen(opts.port, opts.host ?? "127.0.0.1", () => ok(s));
    s.on("error", fail);
  });
}

/** Deployment settings from the environment: the public origin and the optional console password. */
/** KAVALO_PUBLIC_URL may list several origins, comma-separated; the first is the one links point to. */
export function publicConfig(): { url: string | null; host: string | null; hosts: string[]; https: boolean; password: string | null } {
  const raw = (process.env.KAVALO_PUBLIC_URL ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const password = process.env.KAVALO_ADMIN_PASSWORD?.trim() || null;
  if (!raw.length) return { url: null, host: null, hosts: [], https: false, password };
  const urls = raw.map((r) => new URL(r));
  const hosts = urls.map((u) => u.hostname.toLowerCase().replace(/^www\./, ""));
  return { url: urls[0].origin, host: hosts[0], hosts, https: urls.every((u) => u.protocol === "https:"), password };
}

// token CA: set from /admin (stored in the data folder), else KAVALO_TOKEN_CA / KAVALO_TOKEN_CHAIN / KAVALO_TOKEN_BUY_URL
type TokenInfo = { ca: string; chain: string | null; buy?: string | null } | null;
const tokenFile = () => join(kavaloHome(), "token.json");
function tokenInfo(): TokenInfo {
  try {
    if (existsSync(tokenFile())) return (JSON.parse(readFileSync(tokenFile(), "utf8")).token ?? null) as TokenInfo;
  } catch {}
  return process.env.KAVALO_TOKEN_CA ? { ca: process.env.KAVALO_TOKEN_CA.trim(), chain: process.env.KAVALO_TOKEN_CHAIN?.trim() || null, buy: process.env.KAVALO_TOKEN_BUY_URL?.trim() || null } : null;
}
function saveToken(token: TokenInfo): void {
  mkdirSync(kavaloHome(), { recursive: true });
  writeFileSync(tokenFile(), JSON.stringify({ token, updated_at: new Date().toISOString() }, null, 2));
}

function passwordMatches(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function signInPage(error = ""): string {
  return page(
    "Sign in to the console",
    `${error ? `<span style="color:#ff8a7a">${error}</span><br>` : ""}<form method="post" action="/auth/password" style="display:grid;gap:10px;margin-top:10px">
<input type="password" name="password" placeholder="Console password" autofocus required autocomplete="current-password" style="font:inherit;padding:10px 12px;border:1px solid #3d3729;border-radius:10px;background:#17150f;color:#f4eedc">
<button style="font:inherit;font-weight:600;padding:10px;border:0;border-radius:99px;background:linear-gradient(180deg,#ffd96b,#f2b10b);color:#1a1300;cursor:pointer">Sign in</button></form>`,
  );
}

function page(title: string, body: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Kavalo</title>
<link rel="icon" href="/img/logo-64.png"><style>body{font:16px/1.5 Outfit,Inter,system-ui,sans-serif;background:#090908;color:#f4eedc;display:grid;place-items:center;min-height:100vh;margin:0;background-image:conic-gradient(rgba(255,255,255,.02) 25%,transparent 0 50%,rgba(255,255,255,.02) 0 75%,transparent 0);background-size:88px 88px}
main{background:#11100c;border:1px solid rgba(242,177,11,.26);border-radius:18px;padding:36px 40px;max-width:520px;box-shadow:0 20px 50px rgba(0,0,0,.6)}h1{font:500 32px/1.1 "Playfair Display",Georgia,serif;margin:0 0 12px}code{background:#1f1c14;color:#ffd45e;padding:2px 6px;border-radius:6px}a{color:#ffd45e}</style>
<main><h1>${title}</h1><p>${body}</p></main>`;
}
