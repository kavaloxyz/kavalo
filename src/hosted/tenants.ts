import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AssistantUsage } from "../agent/assistant.js";
import { Kavalo } from "../app.js";
import type { KavaloEvent } from "../engine/engine.js";
import { KavaloError } from "../engine/util.js";

/**
 * Hosted mode: every wallet gets its own account and its own private workspace.
 *
 * - accounts.db (next to the main workspace) maps wallet → workspace id, keeps browser sessions,
 *   an index of agent tokens (token hash → workspace) so /mcp finds the right workspace,
 *   who else may open a workspace (team access) and a daily ledger of AI usage.
 * - each workspace is a normal Kavalo database in workspaces/<id>/kavalo.db, opened on demand
 *   and closed again when idle, so memory stays flat however many people sign up.
 * - the server's own workspace (the one the admin password opens) is id "main".
 */

export const MAIN = "main";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const day = (d = new Date()) => d.toISOString().slice(0, 10);

export interface Account {
  address: string;
  ws: string;
  created_at: string;
  last_seen_at: string;
  /** The wallet whose invite link this account signed up through, if any. */
  ref?: string | null;
  /** 1 once someone (a person or an agent) changed something in the workspace. */
  active?: number;
}

/** What the public pulse shows about one change: the kind of thing that happened, never its content. */
export interface PulseItem {
  type: string;
  by: "human" | "agent";
  at: string;
}
const PULSE_TYPES = new Set(["task.created", "task.moved", "comment.added", "sprint.started", "sprint.closed", "approval.requested", "approval.decided", "approval.executed"]);

export type Role = "owner" | "member";

/** USD per million tokens; unknown models are priced like the default assistant model. */
const PRICES: Record<string, { input: number; output: number; cache_read: number; cache_write: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  "claude-opus-5": { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  "claude-opus-4-8": { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "claude-sonnet-5": { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
};
export function costUsd(model: string, u: { input: number; output: number; cache_read: number; cache_write: number }): number {
  const p = PRICES[model] ?? PRICES["claude-opus-5-5"];
  return (u.input * p.input + u.output * p.output + u.cache_read * p.cache_read + u.cache_write * p.cache_write) / 1e6;
}

export class Tenants {
  private db: DatabaseSync;
  private open = new Map<string, { app: Kavalo; used: number }>();
  private ids = new WeakMap<Kavalo, string>();
  private timer: NodeJS.Timeout;
  private alertedDay = "";
  private recent: PulseItem[] = [];

  constructor(
    private home: string,
    private main: Kavalo,
    private opts: { maxOpen?: number; idleMs?: number; clock?: () => Date } = {},
  ) {
    mkdirSync(join(home, "workspaces"), { recursive: true });
    this.db = new DatabaseSync(join(home, "accounts.db"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS accounts (address TEXT PRIMARY KEY, ws TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, ws TEXT NOT NULL, address TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS token_index (hash TEXT PRIMARY KEY, ws TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS access (ws TEXT NOT NULL, address TEXT NOT NULL, added_at TEXT NOT NULL, PRIMARY KEY (ws, address));
      CREATE TABLE IF NOT EXISTS usage (day TEXT NOT NULL, ws TEXT NOT NULL, model TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0,
        input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, ws, model));
      CREATE TABLE IF NOT EXISTS pulse (day TEXT PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0, agent_calls INTEGER NOT NULL DEFAULT 0, tasks_done INTEGER NOT NULL DEFAULT 0);
    `);
    const cols = (this.db.prepare("PRAGMA table_info(accounts)").all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes("ref")) this.db.exec("ALTER TABLE accounts ADD COLUMN ref TEXT");
    if (!cols.includes("active")) this.db.exec("ALTER TABLE accounts ADD COLUMN active INTEGER NOT NULL DEFAULT 0");
    this.db.exec("CREATE INDEX IF NOT EXISTS accounts_ref ON accounts(ref)");
    this.ids.set(main, MAIN);
    main.assistant.onUsage = (u) => this.recordUsage(MAIN, u);
    main.engine.events.on("event", (ev: KavaloEvent) => this.onEvent(MAIN, ev));
    this.timer = setInterval(() => this.closeIdle(), 60_000);
    this.timer.unref();
  }

  private now() {
    return (this.opts.clock?.() ?? new Date()).toISOString();
  }

  private attach(ws: string, app: Kavalo) {
    this.ids.set(app, ws);
    app.assistant.onUsage = (u) => this.recordUsage(ws, u);
    app.engine.events.on("event", (ev: KavaloEvent) => this.onEvent(ws, ev));
    this.open.set(ws, { app, used: Date.now() });
    this.evict();
    return app;
  }

  /** The workspace for an id, opening it if needed. */
  get(ws: string): Kavalo {
    if (ws === MAIN) return this.main;
    if (!/^w_[a-z0-9]{12,}$/.test(ws)) throw new Error("bad workspace id");
    const hit = this.open.get(ws);
    if (hit) {
      hit.used = Date.now();
      return hit.app;
    }
    return this.attach(ws, new Kavalo({ home: join(this.home, "workspaces", ws) }));
  }

  idOf(app: Kavalo): string {
    return this.ids.get(app) ?? MAIN;
  }

  account(address: string): Account | undefined {
    return this.db.prepare("SELECT * FROM accounts WHERE address = ?").get(address.toLowerCase()) as unknown as Account | undefined;
  }

  /** The account for a wallet, created (with a fresh workspace and sample data) the first time it signs in. */
  accountFor(address: string, ref?: string): { account: Account; created: boolean } {
    const a = address.toLowerCase();
    const found = this.account(a);
    const now = this.now();
    if (found) {
      this.db.prepare("UPDATE accounts SET last_seen_at = ? WHERE address = ?").run(now, a);
      return { account: { ...found, last_seen_at: now }, created: false };
    }
    // a ceiling on brand-new workspaces per day keeps a flood of throwaway wallets from filling the disk
    const cap = Number(process.env.KAVALO_SIGNUPS_PER_DAY) || 5000;
    if (this.signupsLastDay() >= cap) throw new KavaloError("New sign-ups are paused for a moment. Please try again later.", "rate_limited");
    const ws = "w_" + randomBytes(9).toString("hex");
    const app = new Kavalo({ home: join(this.home, "workspaces", ws), demo: true });
    const owner = app.engine.owner();
    app.engine.db.update("members", owner.id, { name: shortAddress(a), title: "Owner · " + shortAddress(a) });
    this.attach(ws, app);
    // an invite only counts for a wallet that already has an account, and never for yourself
    const by = typeof ref === "string" && /^0x[0-9a-f]{40}$/.test(ref.toLowerCase()) && ref.toLowerCase() !== a && this.account(ref) ? ref.toLowerCase() : null;
    this.db.prepare("INSERT INTO accounts (address, ws, created_at, last_seen_at, ref) VALUES (?, ?, ?, ?, ?)").run(a, ws, now, now, by);
    return { account: { address: a, ws, created_at: now, last_seen_at: now, ref: by, active: 0 }, created: true };
  }

  /** Accounts created in the last 24 hours. */
  signupsLastDay(): number {
    const since = new Date(Date.now() - 86400_000).toISOString();
    return (this.db.prepare("SELECT count(*) n FROM accounts WHERE created_at >= ?").get(since) as { n: number }).n;
  }

  /** Today's estimated assistant spend: for one workspace, and for the whole server. */
  spendToday(ws: string): { ws_usd: number; ws_requests: number; total_usd: number } {
    const rows = this.db.prepare("SELECT * FROM usage WHERE day = ?").all(day()) as any[];
    let ws_usd = 0, ws_requests = 0, total_usd = 0;
    for (const r of rows) {
      const usd = costUsd(r.model, r);
      total_usd += usd;
      if (r.ws === ws) { ws_usd += usd; ws_requests += r.requests; }
    }
    return { ws_usd, ws_requests, total_usd };
  }

  count(): number {
    return (this.db.prepare("SELECT count(*) n FROM accounts").get() as { n: number }).n;
  }

  // ── invites and the public pulse ──
  /** How many wallets joined through this wallet's link, how many of them did something, and its place on the board. */
  invites(address: string): { joined: number; active: number; rank: number | null } {
    const a = address.toLowerCase();
    const r = this.db.prepare("SELECT count(*) joined, coalesce(sum(active), 0) active FROM accounts WHERE ref = ?").get(a) as { joined: number; active: number };
    const i = this.leaderboard(1000, true).findIndex((x) => x.address === a);
    return { joined: r.joined, active: r.active, rank: i < 0 ? null : i + 1 };
  }

  /** Top inviters. Only invited wallets that used their workspace count, so empty sign-ups do not move the board. */
  leaderboard(limit = 10, full = false): { address: string; who: string; invites: number }[] {
    const rows = this.db.prepare("SELECT ref address, count(*) invites FROM accounts WHERE ref IS NOT NULL AND active = 1 GROUP BY ref ORDER BY invites DESC, min(created_at) LIMIT ?").all(limit) as { address: string; invites: number }[];
    return rows.map((r) => ({ address: full ? r.address : "", who: shortAddress(r.address), invites: r.invites }));
  }

  private onEvent(ws: string, ev: KavaloEvent) {
    const kind = ev.actor?.kind;
    if (kind !== "human" && kind !== "agent") return;
    try {
      if (ev.type === "audit") {
        if (ev.data.outcome !== "ok") return;
        this.db.prepare("INSERT INTO pulse (day, calls, agent_calls) VALUES (?, 1, ?) ON CONFLICT (day) DO UPDATE SET calls = calls + 1, agent_calls = agent_calls + excluded.agent_calls").run(day(), kind === "agent" ? 1 : 0);
        return;
      }
      if (!PULSE_TYPES.has(ev.type)) return;
      if (ws !== MAIN) this.db.prepare("UPDATE accounts SET active = 1 WHERE ws = ? AND active = 0").run(ws);
      if (ev.type === "task.moved" && ev.data.to === "done") this.db.prepare("INSERT INTO pulse (day, tasks_done) VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET tasks_done = tasks_done + 1").run(day());
      this.recent.unshift({ type: ev.type === "task.moved" && ev.data.to === "done" ? "task.done" : ev.type, by: kind, at: ev.at });
      if (this.recent.length > 40) this.recent.length = 40;
    } catch {
      /* the pulse is best effort; never let it break a tool call */
    }
  }

  /** Server-wide totals for the public board. No names, titles or addresses of what happened. */
  pulse(): { workspaces: number; joined_24h: number; calls: number; agent_calls: number; calls_today: number; tasks_done: number; recent: PulseItem[] } {
    const t = this.db.prepare("SELECT coalesce(sum(calls), 0) calls, coalesce(sum(agent_calls), 0) agent_calls, coalesce(sum(tasks_done), 0) tasks_done FROM pulse").get() as { calls: number; agent_calls: number; tasks_done: number };
    const today = this.db.prepare("SELECT calls FROM pulse WHERE day = ?").get(day()) as { calls: number } | undefined;
    const since = new Date(Date.now() - 86400_000).toISOString();
    const joined = this.db.prepare("SELECT count(*) n FROM accounts WHERE created_at >= ?").get(since) as { n: number };
    return { workspaces: this.count(), joined_24h: joined.n, calls: t.calls, agent_calls: t.agent_calls, calls_today: today?.calls ?? 0, tasks_done: t.tasks_done, recent: this.recent.slice(0, 20) };
  }

  // ── team access ──
  /** Workspaces a wallet can open: its own first, then the ones shared with it. */
  workspacesFor(address: string): { ws: string; role: Role; owner: string }[] {
    const a = address.toLowerCase();
    const own = this.account(a);
    const shared = this.db.prepare("SELECT x.ws, acc.address owner FROM access x JOIN accounts acc ON acc.ws = x.ws WHERE x.address = ? ORDER BY x.added_at").all(a) as { ws: string; owner: string }[];
    return [...(own ? [{ ws: own.ws, role: "owner" as Role, owner: a }] : []), ...shared.map((s) => ({ ws: s.ws, role: "member" as Role, owner: s.owner }))];
  }

  roleIn(ws: string, address: string): Role | null {
    const a = address.toLowerCase();
    if (this.account(a)?.ws === ws) return "owner";
    return this.db.prepare("SELECT 1 FROM access WHERE ws = ? AND address = ?").get(ws, a) ? "member" : null;
  }

  members(ws: string): { address: string; added_at: string; has_account: boolean }[] {
    return (this.db.prepare("SELECT x.address, x.added_at, acc.address IS NOT NULL has_account FROM access x LEFT JOIN accounts acc ON acc.address = x.address WHERE x.ws = ? ORDER BY x.added_at").all(ws) as any[]).map((r) => ({ address: r.address, added_at: r.added_at, has_account: !!r.has_account }));
  }

  grant(ws: string, address: string) {
    const a = address.toLowerCase();
    if ((this.db.prepare("SELECT count(*) n FROM access WHERE ws = ?").get(ws) as { n: number }).n >= 50) throw new Error("A workspace can have at most 50 members.");
    this.db.prepare("INSERT OR IGNORE INTO access (ws, address, added_at) VALUES (?, ?, ?)").run(ws, a, this.now());
  }

  revoke(ws: string, address: string) {
    const a = address.toLowerCase();
    this.db.prepare("DELETE FROM access WHERE ws = ? AND address = ?").run(ws, a);
    // their open sessions on this workspace fall back to their own workspace on the next request
    this.db.prepare("DELETE FROM sessions WHERE ws = ? AND address = ?").run(ws, a);
  }

  // ── browser sessions ──
  createSession(ws: string, address: string | null): string {
    const s = randomBytes(32).toString("base64url");
    const exp = new Date(Date.now() + 30 * 86400_000).toISOString();
    this.db.prepare("INSERT INTO sessions (hash, ws, address, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").run(sha(s), ws, address, this.now(), exp);
    return s;
  }

  /** The workspace a browser session is on, with the wallet's role there. Access that was taken away no longer counts. */
  session(s: string | undefined): { ws: string; address: string | null; role: Role } | null {
    if (!s) return null;
    const r = this.db.prepare("SELECT ws, address, expires_at FROM sessions WHERE hash = ?").get(sha(s)) as { ws: string; address: string | null; expires_at: string } | undefined;
    if (!r || r.expires_at < new Date().toISOString()) return null;
    if (!r.address) return { ws: r.ws, address: null, role: "owner" };
    const role = this.roleIn(r.ws, r.address);
    if (role) return { ws: r.ws, address: r.address, role };
    const own = this.account(r.address);
    return own ? { ws: own.ws, address: r.address, role: "owner" } : null;
  }

  /** Move a session to another workspace the wallet may open. */
  switchSession(s: string | undefined, ws: string): boolean {
    const cur = this.session(s);
    if (!cur?.address || !this.roleIn(ws, cur.address)) return false;
    this.db.prepare("UPDATE sessions SET ws = ? WHERE hash = ?").run(ws, sha(s!));
    return true;
  }

  endSession(s: string | undefined) {
    if (s) this.db.prepare("DELETE FROM sessions WHERE hash = ?").run(sha(s));
  }

  // ── agent tokens: which workspace a bearer token belongs to ──
  indexToken(token: string, ws: string) {
    this.db.prepare("INSERT OR REPLACE INTO token_index (hash, ws) VALUES (?, ?)").run(sha(token), ws);
  }

  /** The workspace that issued a token; tokens made before hosted mode (or by the CLI) belong to main. */
  wsForToken(token: string): string {
    const r = this.db.prepare("SELECT ws FROM token_index WHERE hash = ?").get(sha(token)) as { ws: string } | undefined;
    return r?.ws ?? MAIN;
  }

  // ── delete an account: its workspace, sessions, tokens and team access go with it ──
  deleteAccount(address: string): boolean {
    const a = address.toLowerCase();
    const acc = this.account(a);
    if (!acc) return false;
    const o = this.open.get(acc.ws);
    if (o) {
      this.open.delete(acc.ws);
      try {
        o.app.close();
      } catch {
        /* already closed */
      }
    }
    this.db.prepare("DELETE FROM sessions WHERE ws = ? OR address = ?").run(acc.ws, a);
    this.db.prepare("DELETE FROM token_index WHERE ws = ?").run(acc.ws);
    this.db.prepare("DELETE FROM access WHERE ws = ? OR address = ?").run(acc.ws, a);
    this.db.prepare("DELETE FROM accounts WHERE address = ?").run(a);
    this.db.prepare("UPDATE accounts SET ref = NULL WHERE ref = ?").run(a);
    rmSync(join(this.home, "workspaces", acc.ws), { recursive: true, force: true });
    return true;
  }

  // ── AI usage ledger ──
  recordUsage(ws: string, u: AssistantUsage) {
    this.db
      .prepare(`INSERT INTO usage (day, ws, model, requests, input, output, cache_read, cache_write) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
        ON CONFLICT (day, ws, model) DO UPDATE SET requests = requests + 1, input = input + excluded.input, output = output + excluded.output,
        cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write`)
      .run(day(), ws, u.model || "unknown", u.input, u.output, u.cache_read, u.cache_write);
    void this.maybeAlert();
  }

  /** Spend per workspace over the last `days` days (today included), most expensive first. */
  usageReport(days = 7): { since: string; today_usd: number; total_usd: number; requests: number; rows: { ws: string; address: string | null; requests: number; input: number; output: number; usd: number; today_usd: number }[] } {
    const since = day(new Date(Date.now() - (days - 1) * 86400_000));
    const today = day();
    const raw = this.db.prepare("SELECT u.*, acc.address FROM usage u LEFT JOIN accounts acc ON acc.ws = u.ws WHERE u.day >= ?").all(since) as any[];
    const by = new Map<string, { ws: string; address: string | null; requests: number; input: number; output: number; usd: number; today_usd: number }>();
    for (const r of raw) {
      const row = by.get(r.ws) ?? { ws: r.ws, address: r.ws === MAIN ? "owner (main)" : (r.address ?? "deleted account"), requests: 0, input: 0, output: 0, usd: 0, today_usd: 0 };
      const usd = costUsd(r.model, r);
      row.requests += r.requests;
      row.input += r.input + r.cache_read + r.cache_write;
      row.output += r.output;
      row.usd += usd;
      if (r.day === today) row.today_usd += usd;
      by.set(r.ws, row);
    }
    const rows = [...by.values()].sort((a, b) => b.usd - a.usd);
    const round = (n: number) => Math.round(n * 100) / 100;
    return {
      since,
      today_usd: round(rows.reduce((s, r) => s + r.today_usd, 0)),
      total_usd: round(rows.reduce((s, r) => s + r.usd, 0)),
      requests: rows.reduce((s, r) => s + r.requests, 0),
      rows: rows.map((r) => ({ ...r, usd: round(r.usd), today_usd: round(r.today_usd) })),
    };
  }

  /** KAVALO_USAGE_ALERT_USD: once a day, when today's estimated spend passes it, log and (optionally) post to KAVALO_ALERT_WEBHOOK. */
  private async maybeAlert() {
    const limit = Number(process.env.KAVALO_USAGE_ALERT_USD);
    if (!(limit > 0) || this.alertedDay === day()) return;
    const r = this.usageReport(1);
    if (r.today_usd < limit) return;
    this.alertedDay = day();
    const top = r.rows.slice(0, 3).map((x) => `${x.address} $${x.today_usd}`).join(", ");
    const text = `Kavalo AI spend today is about $${r.today_usd} (alert at $${limit}). Top: ${top}`;
    console.warn("[usage alert] " + text);
    const hook = process.env.KAVALO_ALERT_WEBHOOK;
    if (hook) {
      try {
        // "text" is read by Slack-style hooks, "content" by Discord
        await fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }), signal: AbortSignal.timeout(8000) });
      } catch (e) {
        console.warn("[usage alert] webhook failed: " + (e as Error).message);
      }
    }
  }

  // ── backups: a consistent copy of every database, one folder per day, the last `keep` days kept ──
  async backup(dir = join(this.home, "backups"), keep = 14): Promise<{ folder: string; files: number }> {
    const folder = join(dir, day());
    mkdirSync(folder, { recursive: true });
    const into = (db: DatabaseSync, name: string) => {
      const target = join(folder, name);
      rmSync(target, { force: true });
      db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    };
    let files = 0;
    into(this.db, "accounts.db");
    files++;
    into(this.main.engine.db.raw, "main.db");
    files++;
    const all = this.db.prepare("SELECT ws FROM accounts").all() as { ws: string }[];
    for (const { ws } of all) {
      if (!existsSync(join(this.home, "workspaces", ws, "kavalo.db"))) continue;
      into(this.get(ws).engine.db.raw, `${ws}.db`);
      files++;
      await new Promise((r) => setImmediate(r));
    }
    const days = readdirSync(dir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    for (const old of days.slice(0, Math.max(0, days.length - keep))) rmSync(join(dir, old), { recursive: true, force: true });
    return { folder, files };
  }

  private evict() {
    const max = this.opts.maxOpen ?? 40;
    if (this.open.size <= max) return;
    const oldest = [...this.open.entries()].filter(([, o]) => Date.now() - o.used > 30_000).sort((a, b) => a[1].used - b[1].used).slice(0, this.open.size - max);
    for (const [ws, o] of oldest) this.release(ws, o.app);
  }

  private closeIdle() {
    const idle = this.opts.idleMs ?? 15 * 60_000;
    for (const [ws, o] of this.open) if (Date.now() - o.used > idle) this.release(ws, o.app);
  }

  private release(ws: string, app: Kavalo) {
    // a workspace with a live event stream or a running assistant turn stays open
    // (one listener is ours: the pulse)
    if (app.engine.events.listenerCount("event") > 1 || app.assistant.busy) return;
    this.open.delete(ws);
    try {
      app.close();
    } catch {
      /* already closed */
    }
  }

  close() {
    clearInterval(this.timer);
    for (const [ws, o] of this.open) {
      this.open.delete(ws);
      try {
        o.app.close();
      } catch {
        /* ignore */
      }
    }
    this.db.close();
  }
}

export function shortAddress(a: string): string {
  return a.slice(0, 6) + "…" + a.slice(-4);
}
