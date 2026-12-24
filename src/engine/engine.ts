import { EventEmitter } from "node:events";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { Db, type Row } from "./db.js";
import { KavaloError, addDays, id, nowIso, redact } from "./util.js";
import { assertPublicTarget, hostedMode } from "./netguard.js";

export type Scope = "read" | "write" | "admin";

export interface Actor {
  id: string;
  name: string;
  handle: string;
  kind: "human" | "agent" | "automation" | "system";
  via: "console" | "mcp" | "rest" | "cli" | "automation" | "approval" | "assistant";
  scopes: Scope[];
  /** Project ids this actor may touch; null = all. */
  projects: string[] | null;
  tokenId?: string;
}

export interface KavaloEvent {
  type: string;
  at: string;
  actor?: { id: string; name: string; kind: string };
  data: Record<string, unknown>;
}

interface UndoOp {
  op: "delete" | "restore" | "insert";
  table: string;
  id?: string;
  row?: Row;
}

export interface RunResult<T> {
  result: T;
  summary?: string;
  events?: [string, Record<string, unknown>][];
  /** Project ids this call touched; used for lock + project-scope checks. */
  projects?: string[];
}

export interface ApprovalPolicy {
  task_delete: boolean;
  project_archive: boolean;
  sprint_close: boolean;
  webhook_change: boolean;
  /** Bulk updates over this many tasks need approval when an agent asks. 0 = never. */
  bulk_threshold: number;
  /** Pending approvals expire after this many hours. */
  expire_hours: number;
}

export const DEFAULT_POLICY: ApprovalPolicy = {
  task_delete: true,
  project_archive: true,
  sprint_close: true,
  webhook_change: true,
  bulk_threshold: 10,
  expire_hours: 48,
};

export type Executor = (tool: string, args: any, actor: Actor, approved?: string) => Promise<unknown>;

export const SYSTEM: Actor = { id: "system", name: "Kavalo", handle: "system", kind: "system", via: "cli", scopes: ["read", "write", "admin"], projects: null };

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export class Engine {
  readonly db: Db;
  readonly events = new EventEmitter();
  clock: () => Date;
  private journal: UndoOp[] | null = null;
  private executor: Executor | null = null;
  private rate = new Map<string, { windowStart: number; count: number }>();
  private automationDepth = 0;
  /** Webhook deliveries still in flight (tests await these). */
  readonly pending = new Set<Promise<void>>();

  constructor(opts: { file: string; clock?: () => Date }) {
    this.db = new Db(opts.file);
    this.clock = opts.clock ?? (() => new Date());
    this.events.setMaxListeners(100);
  }

  close() {
    this.db.close();
  }

  now(): string {
    return nowIso(this.clock);
  }

  today(): Date {
    const d = this.clock();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  }

  setExecutor(fn: Executor) {
    this.executor = fn;
  }

  // ───────────────────────── tracked writes (feed the undo journal) ─────────────────────────

  private rawRow(table: string, rowId: string): Row | undefined {
    return this.db.raw.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(rowId) as Row | undefined;
  }

  ins(table: string, row: Row) {
    this.db.insert(table, row);
    this.journal?.push({ op: "delete", table, id: row.id });
  }

  upd(table: string, rowId: string, patch: Row) {
    const before = this.rawRow(table, rowId);
    if (!before) throw new KavaloError(`${table} ${rowId} not found.`, "not_found");
    this.journal?.push({ op: "restore", table, row: { ...before } });
    this.db.update(table, rowId, patch);
  }

  del(table: string, rowId: string) {
    const before = this.rawRow(table, rowId);
    if (!before) return;
    this.journal?.push({ op: "insert", table, row: { ...before } });
    this.db.delete(table, rowId);
  }

  private applyInverse(ops: UndoOp[]) {
    for (const op of [...ops].reverse()) {
      if (op.op === "delete") this.db.delete(op.table, op.id!);
      else {
        const cols = Object.keys(op.row!);
        this.db.run(`INSERT OR REPLACE INTO ${op.table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...cols.map((c) => op.row![c]));
      }
    }
  }

  // ───────────────────────── the one door every action goes through ─────────────────────────

  /**
   * Runs an action: scope + lock checks, one transaction, an audit row with an undo journal,
   * then events, webhooks and automations. Read-only actions are audited without undo.
   */
  run<T>(actor: Actor, tool: string, args: unknown, spec: { mutates: boolean; scope?: Scope }, fn: () => RunResult<T>): T {
    const started = Date.now();
    const need: Scope = spec.scope ?? (spec.mutates ? "write" : "read");
    if (!actor.scopes.includes(need) && !actor.scopes.includes("admin")) {
      this.audit(actor, tool, args, "denied", `missing scope ${need}`, 0);
      throw new KavaloError(`This token lacks the "${need}" scope needed for ${tool}.`, "forbidden", "Create a token with that scope in the console (Connect) or with `kavalo token`.");
    }
    let out: RunResult<T>;
    let journal: UndoOp[] = [];
    try {
      out = this.db.tx(() => {
        const prev = this.journal;
        this.journal = spec.mutates ? [] : null;
        try {
          const r = fn();
          for (const p of r.projects ?? []) this.assertProjectAccess(actor, p, spec.mutates);
          journal = this.journal ?? [];
          return r;
        } finally {
          this.journal = prev;
        }
      });
    } catch (e) {
      const err = e as KavaloError;
      this.audit(actor, tool, args, err.code === "forbidden" || err.code === "locked" ? "denied" : "error", err.message, Date.now() - started);
      throw e;
    }
    // the console's own page loads are not worth a line on the trail; agent reads are
    if (!spec.mutates && actor.kind === "human" && actor.via === "console") return out.result;
    const auditId = this.audit(actor, tool, args, "ok", null, Date.now() - started, out.summary, spec.mutates && journal.length ? journal : null);
    for (const [type, data] of out.events ?? []) this.emit(type, data, actor);
    this.emit("audit", { id: auditId, tool, summary: out.summary ?? null, outcome: "ok" }, actor);
    for (const [type, data] of out.events ?? []) this.runAutomations(type, data);
    return out.result;
  }

  private audit(actor: Actor, tool: string, args: unknown, outcome: string, error: string | null, ms: number, summary?: string, undo?: UndoOp[] | null): string {
    const auditId = id("evt");
    this.db.insert("audit", {
      id: auditId, at: this.now(), actor_id: actor.id, actor_name: actor.name, actor_kind: actor.kind, via: actor.via,
      tool, args: redact(args ?? {}), outcome, error, duration_ms: ms, summary: summary ?? null, undo: undo ?? null,
    });
    if (outcome !== "ok") this.emit("audit", { id: auditId, tool, outcome, error }, actor);
    return auditId;
  }

  emit(type: string, data: Record<string, unknown>, actor?: Actor) {
    const ev: KavaloEvent = { type, at: this.now(), actor: actor ? { id: actor.id, name: actor.name, kind: actor.kind } : undefined, data };
    this.events.emit("event", ev);
    if (type !== "audit") this.deliverWebhooks(ev);
  }

  // ───────────────────────── access: scopes, project scope, human locks ─────────────────────────

  assertProjectAccess(actor: Actor, projectId: string, mutates: boolean) {
    if (actor.projects && !actor.projects.includes(projectId)) {
      const p = this.db.byId("projects", projectId);
      throw new KavaloError(`This token is limited to other projects and cannot touch ${p?.key ?? projectId}.`, "forbidden");
    }
    if (!mutates || actor.kind === "human" || actor.kind === "system") return;
    const p = this.db.byId("projects", projectId);
    if (p?.locked_by) {
      const who = this.db.byId("members", p.locked_by);
      throw new KavaloError(
        `${who?.name ?? "A person"} is holding ${p.key}${p.locked_reason ? ` (${p.locked_reason})` : ""}. Changes by agents are paused there.`,
        "locked",
        "Wait and retry, or work on another project. Reads still work.",
      );
    }
  }

  checkRate(tokenId: string, perMin: number) {
    const now = Date.now();
    const r = this.rate.get(tokenId);
    if (!r || now - r.windowStart > 60_000) {
      this.rate.set(tokenId, { windowStart: now, count: 1 });
      return;
    }
    r.count++;
    if (r.count > perMin) {
      const wait = Math.ceil((60_000 - (now - r.windowStart)) / 1000);
      throw new KavaloError(`Rate limit: ${perMin} calls per minute for this token.`, "rate_limited", `Retry in ${wait}s.`);
    }
  }

  // ───────────────────────── undo ─────────────────────────

  undo(actor: Actor, auditId?: string): { undone: string; tool: string; summary: string | null } {
    const row = auditId
      ? this.db.get("audit", "SELECT * FROM audit WHERE id = ?", auditId)
      : this.db.get("audit", "SELECT * FROM audit WHERE actor_id = ? AND undo IS NOT NULL AND undone = 0 AND tool != 'undo' ORDER BY at DESC, rowid DESC LIMIT 1", actor.id);
    if (!row) throw new KavaloError(auditId ? `No activity ${auditId}.` : "Nothing of yours to undo.", "not_found");
    if (!row.undo) throw new KavaloError(`${row.tool} did not change anything that can be undone.`, "not_undoable");
    if (row.undone) throw new KavaloError(`${row.id} was already undone.`, "not_undoable");
    if (actor.kind !== "human" && row.actor_id !== actor.id) throw new KavaloError("Agents can only undo their own actions.", "forbidden");
    // refuse if a later change touched the same rows (would clobber someone else's work)
    const touched = new Set((row.undo as UndoOp[]).map((o) => `${o.table}:${o.id ?? o.row?.id}`));
    const later = this.db.all("audit", "SELECT * FROM audit WHERE rowid > (SELECT rowid FROM audit WHERE id = ?) AND undo IS NOT NULL AND undone = 0", row.id);
    for (const l of later) {
      if ((l.undo as UndoOp[]).some((o) => touched.has(`${o.table}:${o.id ?? o.row?.id}`)) && l.tool !== "undo") {
        throw new KavaloError(`Cannot undo ${row.tool}: ${l.actor_name} changed the same items later (${l.tool}, ${l.id}).`, "conflict", "Undo the later change first.");
      }
    }
    return this.run(actor, "undo", { activity: row.id }, { mutates: true }, () => {
      this.applyInverse(row.undo as UndoOp[]);
      this.db.update("audit", row.id, { undone: 1 });
      return {
        result: { undone: row.id, tool: row.tool, summary: row.summary },
        summary: `Undid ${row.tool}${row.summary ? `: ${row.summary}` : ""}`,
        events: [["activity.undone", { id: row.id, tool: row.tool }]],
      };
    });
  }

  // ───────────────────────── approvals (human in the loop) ─────────────────────────

  policy(): ApprovalPolicy {
    return { ...DEFAULT_POLICY, ...this.db.getMeta<Partial<ApprovalPolicy>>("approval_policy", {}) };
  }

  setPolicy(actor: Actor, patch: Partial<ApprovalPolicy>): ApprovalPolicy {
    return this.run(actor, "policy_update", patch, { mutates: true, scope: "admin" }, () => {
      const next = { ...this.policy(), ...patch };
      this.db.setMeta("approval_policy", next);
      return { result: next, summary: "Updated approval policy", events: [["policy.updated", { ...next }]] };
    });
  }

  requestApproval(actor: Actor, action: string, payload: unknown, summary: string): Row {
    return this.run(actor, "approval_request", { action, summary }, { mutates: true, scope: "read" }, () => {
      const row = {
        id: id("apr"), action, summary, payload: payload ?? {}, requested_by: actor.id, status: "pending",
        created_at: this.now(), expires_at: addDays(this.clock(), this.policy().expire_hours / 24).toISOString(),
      };
      this.db.insert("approvals", row);
      return { result: this.approval(row.id), summary: `Asked for approval: ${summary}`, events: [["approval.requested", { id: row.id, action, summary, by: actor.name }]] };
    });
  }

  approval(approvalId: string): Row {
    this.expireApprovals();
    const a = this.db.byId("approvals", approvalId);
    if (!a) throw new KavaloError(`No approval ${approvalId}.`, "not_found");
    const who = a.requested_by ? this.db.byId("members", a.requested_by) : undefined;
    return { ...a, requested_by_name: who?.name ?? null };
  }

  approvals(status?: string): Row[] {
    this.expireApprovals();
    const rows = status
      ? this.db.all("approvals", "SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC", status)
      : this.db.all("approvals", "SELECT * FROM approvals ORDER BY created_at DESC LIMIT 100");
    return rows.map((a) => ({ ...a, requested_by_name: a.requested_by ? this.db.byId("members", a.requested_by)?.name ?? null : null }));
  }

  private expireApprovals() {
    const now = this.now();
    const stale = this.db.all("approvals", "SELECT id FROM approvals WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < ?", now);
    for (const s of stale) {
      this.db.update("approvals", s.id, { status: "expired", decided_at: now });
      this.emit("approval.expired", { id: s.id });
    }
  }

  async decideApproval(human: Actor, approvalId: string, approve: boolean, reason?: string): Promise<Row> {
    if (human.kind !== "human") throw new KavaloError("Only a person can approve or reject.", "forbidden", "Agents use approval_status to wait for the decision.");
    const a = this.approval(approvalId);
    if (a.status !== "pending") throw new KavaloError(`Approval ${approvalId} is already ${a.status}.`, "conflict");
    this.run(human, approve ? "approval_approve" : "approval_reject", { id: approvalId, reason }, { mutates: true }, () => {
      this.db.update("approvals", approvalId, { status: approve ? "approved" : "rejected", decided_by: human.id, decided_at: this.now(), reason: reason ?? null });
      return { result: null, summary: `${approve ? "Approved" : "Rejected"}: ${a.summary}`, events: [[approve ? "approval.approved" : "approval.rejected", { id: approvalId, action: a.action, reason: reason ?? null }]] };
    });
    if (approve && a.action !== "ask" && this.executor) {
      const requester = this.db.byId("members", a.requested_by);
      const actor: Actor = {
        id: requester?.id ?? human.id, name: requester?.name ?? human.name, handle: requester?.handle ?? human.handle,
        kind: (requester?.kind as Actor["kind"]) ?? "agent", via: "approval", scopes: ["read", "write", "admin"], projects: null,
      };
      try {
        const result = await this.executor(a.action, { ...(a.payload as object) }, actor, approvalId);
        this.db.update("approvals", approvalId, { status: "executed", result: { ok: true, value: result ?? null } });
        this.emit("approval.executed", { id: approvalId, action: a.action });
      } catch (e) {
        this.db.update("approvals", approvalId, { status: "failed", result: { ok: false, error: (e as Error).message } });
        this.emit("approval.failed", { id: approvalId, error: (e as Error).message });
      }
    }
    return this.approval(approvalId);
  }

  // ───────────────────────── tokens & console sessions ─────────────────────────

  createToken(opts: { name: string; scopes?: Scope[]; projects?: string[] | null; ratePerMin?: number; memberHandle?: string }): { token: string; id: string; member: Row } {
    const scopes = opts.scopes?.length ? opts.scopes : (["read", "write"] as Scope[]);
    const base = (opts.memberHandle ?? opts.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "agent";
    let handle = base;
    let member = this.db.get("members", "SELECT * FROM members WHERE handle = ?", handle);
    if (member && member.kind !== "agent") {
      handle = `${base.slice(0, 26)}-agent`;
      member = this.db.get("members", "SELECT * FROM members WHERE handle = ? AND kind = 'agent'", handle);
    }
    if (!member) {
      member = { id: id("mem"), handle, name: opts.name, kind: "agent", role: "agent", title: "AI agent", color: "#2f5bea", capacity: 20, skills: [], created_at: this.now() };
      this.db.insert("members", member);
    }
    const token = `kav_${randomBytes(24).toString("base64url")}`;
    const tokenId = id("tok");
    this.db.insert("tokens", {
      id: tokenId, name: opts.name, member_id: member.id, hash: hash(token), prefix: token.slice(0, 10),
      scopes, projects: opts.projects ?? null, rate_per_min: opts.ratePerMin ?? 240, created_at: this.now(),
    });
    this.emit("token.created", { id: tokenId, name: opts.name, scopes });
    return { token, id: tokenId, member };
  }

  tokens(): Row[] {
    return this.db.all("tokens", "SELECT id, name, member_id, prefix, scopes, projects, rate_per_min, created_at, last_used_at, revoked_at FROM tokens ORDER BY created_at DESC");
  }

  revokeToken(tokenId: string) {
    const t = this.db.byId("tokens", tokenId);
    if (!t) throw new KavaloError(`No token ${tokenId}.`, "not_found");
    this.db.update("tokens", tokenId, { revoked_at: this.now() });
    this.emit("token.revoked", { id: tokenId, name: t.name });
  }

  actorForToken(token: string, via: Actor["via"]): Actor | null {
    const t = this.db.get("tokens", "SELECT * FROM tokens WHERE hash = ? AND revoked_at IS NULL", hash(token));
    if (!t) return null;
    const m = this.db.byId("members", t.member_id);
    if (!m) return null;
    this.checkRate(t.id, t.rate_per_min);
    this.db.update("tokens", t.id, { last_used_at: this.now() });
    return { id: m.id, name: m.name, handle: m.handle, kind: "agent", via, scopes: t.scopes, projects: t.projects, tokenId: t.id };
  }

  owner(): Row {
    const ownerId = this.db.getMeta<string | null>("owner_id", null);
    let m = ownerId ? this.db.byId("members", ownerId) : undefined;
    if (!m) {
      m = { id: id("mem"), handle: "you", name: "You", kind: "human", role: "owner", title: "Owner", color: "#1f6f4a", capacity: 10, skills: [], created_at: this.now() };
      this.db.insert("members", m);
      this.db.setMeta("owner_id", m.id);
    }
    return m;
  }

  ownerActor(via: Actor["via"] = "console"): Actor {
    const m = this.owner();
    return { id: m.id, name: m.name, handle: m.handle, kind: "human", via, scopes: ["read", "write", "admin"], projects: null };
  }

  /** A teammate signed in to someone else's workspace (hosted mode): a human member with read and write, no admin. */
  personActor(handle: string, name: string, via: Actor["via"] = "console"): Actor {
    let m = this.db.get("members", "SELECT * FROM members WHERE handle = ?", handle);
    if (!m) {
      m = { id: id("mem"), handle, name, kind: "human", role: "member", title: "Teammate", color: "#8a5cf6", capacity: 10, skills: [], created_at: this.now() };
      this.db.insert("members", m);
    }
    return { id: m.id, name: m.name, handle: m.handle, kind: "human", via, scopes: ["read", "write"], projects: null };
  }

  /** The built-in AI assistant: an agent member like any other, so approvals, holds, audit and undo apply to it. */
  assistantActor(): Actor {
    let m = this.db.get("members", "SELECT * FROM members WHERE handle = ?", "kavalo-ai");
    if (!m) {
      m = { id: id("mem"), handle: "kavalo-ai", name: "Kavalo AI", kind: "agent", role: "agent", title: "Built-in assistant", color: "#2f5bea", capacity: 0, skills: [], created_at: this.now() };
      this.db.insert("members", m);
    }
    return { id: m.id, name: m.name, handle: m.handle, kind: "agent", via: "assistant", scopes: ["read", "write"], projects: null };
  }

  /** One-time sign-in key for the console (written to a file only the owner can read). */
  createLoginKey(): string {
    const key = randomBytes(24).toString("base64url");
    this.db.setMeta("login_key", { hash: hash(key), expires: Date.now() + 15 * 60_000 });
    return key;
  }

  redeemLoginKey(key: string): string | null {
    const k = this.db.getMeta<{ hash: string; expires: number } | null>("login_key", null);
    if (!k || k.expires < Date.now() || k.hash !== hash(key)) return null;
    this.db.setMeta("login_key", null);
    return this.createSession();
  }

  /** A 30-day console session. Only the hash is stored. */
  createSession(): string {
    const session = randomBytes(32).toString("base64url");
    this.db.insert("sessions", { hash: hash(session), created_at: this.now(), expires_at: addDays(new Date(), 30).toISOString() });
    return session;
  }

  endSession(session: string | undefined): void {
    if (session) this.db.raw.prepare("DELETE FROM sessions WHERE hash = ?").run(hash(session));
  }

  checkSession(session: string | undefined): boolean {
    if (!session) return false;
    const s = this.db.raw.prepare("SELECT * FROM sessions WHERE hash = ?").get(hash(session)) as Row | undefined;
    return !!s && s.expires_at > new Date().toISOString();
  }

  // ───────────────────────── webhooks ─────────────────────────

  private deliverWebhooks(ev: KavaloEvent) {
    const hooks = this.db.all("webhooks", "SELECT * FROM webhooks WHERE active = 1");
    for (const h of hooks) {
      const want = h.events as string[];
      const match = want.some((p) => p === "*" || p === ev.type || (p.endsWith(".*") && ev.type.startsWith(p.slice(0, -1))));
      if (!match) continue;
      const p = this.sendWebhook(h, ev).finally(() => this.pending.delete(p));
      this.pending.add(p);
    }
  }

  async sendWebhook(h: Row, ev: KavaloEvent, attempts = 3): Promise<void> {
    const body = JSON.stringify(ev);
    const sig = createHmac("sha256", h.secret).update(body).digest("hex");
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let status: number | null = null;
      let error: string | null = null;
      try {
        await assertPublicTarget(h.url);
        const res = await fetch(h.url, {
          method: "POST",
          redirect: hostedMode() ? "manual" : "follow",
          headers: { "content-type": "application/json", "x-kavalo-event": ev.type, "x-kavalo-signature": `sha256=${sig}`, "user-agent": "kavalo-mcp-webhooks" },
          body,
          signal: AbortSignal.timeout(5000),
        });
        status = res.status;
        if (res.ok) {
          this.logDelivery(h.id, ev.type, attempt, status, true, null);
          return;
        }
        error = `HTTP ${status}`;
      } catch (e) {
        error = (e as Error).message;
      }
      try {
        this.logDelivery(h.id, ev.type, attempt, status, false, error);
      } catch {
        return; // database closed (engine shutting down)
      }
      if (attempt < attempts) await new Promise((r) => setTimeout(r, 400 * 4 ** (attempt - 1)));
    }
  }

  private logDelivery(webhookId: string, event: string, attempt: number, status: number | null, ok: boolean, error: string | null) {
    this.db.insert("webhook_deliveries", { id: id("dlv"), webhook_id: webhookId, event, attempt, status_code: status, ok: ok ? 1 : 0, error, at: this.now() });
    this.db.run("DELETE FROM webhook_deliveries WHERE id IN (SELECT id FROM webhook_deliveries WHERE webhook_id = ? ORDER BY at DESC LIMIT -1 OFFSET 200)", webhookId);
    this.events.emit("event", { type: "webhook.delivery", at: this.now(), data: { webhook: webhookId, event, ok, status, error } });
  }

  // ───────────────────────── automations ─────────────────────────

  /** Hook set by the ops layer: applies one automation action to a task. */
  automationRunner: ((automation: Row, data: Record<string, unknown>) => void) | null = null;

  private runAutomations(type: string, data: Record<string, unknown>) {
    if (!this.automationRunner || this.automationDepth > 0) return;
    const rules = this.db.all("automations", "SELECT * FROM automations WHERE active = 1");
    for (const rule of rules) {
      const t = rule.trigger as { event: string; to?: string; project?: string; label?: string; priority?: string };
      if (t.event !== type) continue;
      if (t.to && data.to !== t.to && data.status !== t.to) continue;
      if (t.project && data.project !== t.project) continue;
      if (t.label && !((data.labels as string[]) ?? []).includes(t.label)) continue;
      if (t.priority && data.priority !== t.priority) continue;
      this.automationDepth++;
      try {
        this.automationRunner(rule, data);
        this.db.update("automations", rule.id, { runs: (rule.runs ?? 0) + 1, last_run_at: this.now() });
      } catch (e) {
        this.emit("automation.failed", { id: rule.id, name: rule.name, error: (e as Error).message });
      } finally {
        this.automationDepth--;
      }
    }
  }
}
