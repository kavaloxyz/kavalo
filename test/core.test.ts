import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Kavalo } from "../src/app.js";
import type { Actor } from "../src/engine/engine.js";
import { parseQuery } from "../src/engine/query.js";
import { parseQuickAdd } from "../src/engine/quickadd.js";
import { parseDate } from "../src/engine/util.js";
import { checkComponents } from "../src/engine/workspace.js";
import { verify } from "../src/verify.js";
import { checkWebhookUrl, privateAddress } from "../src/engine/netguard.js";

// Wednesday 2026-12-16, 15:00 UTC
const NOW = new Date("2026-12-16T15:00:00Z");
const TODAY = new Date("2026-12-16T00:00:00Z");

describe("dates", () => {
  it("reads friendly expressions", () => {
    expect(parseDate("today", TODAY)).toBe("2026-12-16");
    expect(parseDate("tomorrow", TODAY)).toBe("2026-12-17");
    expect(parseDate("fri", TODAY)).toBe("2026-12-18");
    expect(parseDate("friday", TODAY)).toBe("2026-12-18");
    expect(parseDate("wed", TODAY)).toBe("2026-12-23");
    expect(parseDate("next fri", TODAY)).toBe("2026-12-25");
    expect(parseDate("+3d", TODAY)).toBe("2026-12-19");
    expect(parseDate("2w", TODAY)).toBe("2026-12-30");
    expect(parseDate("eom", TODAY)).toBe("2026-12-31");
    expect(parseDate("2027-01-05", TODAY)).toBe("2027-01-05");
    expect(parseDate("someday", TODAY)).toBeNull();
  });
});

describe("quick add", () => {
  it("pulls every shortcut out of the line", () => {
    const q = parseQuickAdd("fix login redirect @Maya !high #auth #web due:fri 3pts in:mob sprint:current after:MOB-4", TODAY);
    expect(q).toMatchObject({ title: "Fix login redirect", assignee: "maya", priority: "high", labels: ["auth", "web"], due_date: "2026-12-18", estimate: 3, project: "MOB", sprint: "current", blocked_by: ["MOB-4"] });
  });
  it("supports numeric priority, ~points and 'due next monday'", () => {
    const q = parseQuickAdd('"Write onboarding spec" !2 ~5 +DS due next monday', TODAY);
    expect(q).toMatchObject({ title: "Write onboarding spec", priority: "high", estimate: 5, project: "DS", due_date: "2026-12-28" });
  });
  it("warns instead of failing on junk", () => {
    expect(parseQuickAdd("thing !whenever", TODAY).warnings[0]).toMatch(/priority/);
  });
});

describe("query language", () => {
  it("parses filters, negation, operators, sort and limit", () => {
    const q = parseQuery('status:todo,review -label:wontfix priority:>=high "exact words" sort:due,-priority limit:5');
    expect(q.terms).toEqual([
      { key: "status", op: "=", values: ["todo", "review"], negate: false },
      { key: "label", op: "=", values: ["wontfix"], negate: true },
      { key: "priority", op: ">=", values: ["high"], negate: false },
    ]);
    expect(q.text).toEqual(["exact words"]);
    expect(q.sort).toEqual([{ field: "due", dir: "asc" }, { field: "priority", dir: "desc" }]);
    expect(q.limit).toBe(5);
  });
  it("explains unknown filters", () => {
    expect(() => parseQuery("colour:red")).toThrow(/Unknown filter/);
    expect(() => parseQuery("status:wat")).toThrow(/Unknown status/);
  });
});

describe("canvas check", () => {
  it("flags missing states and accessibility gaps", () => {
    const issues = checkComponents([{ id: "b", type: "button", name: "Go", states: ["default"] }, { id: "i", type: "image", name: "Hero", props: {} }]);
    expect(issues.map((i) => i.rule).sort()).toEqual(["a11y-alt", "a11y-label", "states", "states"]);
  });
});

describe("engine", () => {
  let app: Kavalo;
  let owner: Actor;
  let agent: Actor;
  beforeEach(() => {
    app = new Kavalo({ file: ":memory:", clock: () => NOW, demo: true });
    owner = app.engine.ownerActor("console");
    const t = app.engine.createToken({ name: "Test Agent", scopes: ["read", "write"] });
    agent = app.engine.actorForToken(t.token, "mcp")!;
  });
  afterEach(() => app.close());

  it("seeds a realistic demo workspace", async () => {
    const o = (await app.call("workspace_overview", {}, owner)) as any;
    expect(o.active_projects).toBe(4);
    expect(o.active_sprints).toHaveLength(4);
    expect(o.tasks_completed.last_month).toBeGreaterThan(10);
  });

  it("searches with the query language", async () => {
    const r = (await app.call("task_search", { query: "project:MOB is:blocked" }, agent)) as any;
    expect(r.items.map((t: any) => t.title)).toContain("Billing screen in app");
  });

  it("refuses to finish a task while it is blocked", async () => {
    const blocked = ((await app.call("task_search", { query: '"Billing screen in app"' }, agent)) as any).items[0];
    await expect(app.call("task_move", { id: blocked.id, status: "done" }, agent)).rejects.toThrow(/blocked by/);
  });

  it("refuses dependency cycles", async () => {
    const a = (await app.call("task_create", { project: "DS", title: "A" }, agent)) as any;
    const b = (await app.call("task_create", { project: "DS", title: "B", blocked_by: [a.id] }, agent)) as any;
    await expect(app.call("task_link", { id: a.id, blocked_by: b.id }, agent)).rejects.toThrow(/cycle/);
  });

  it("undo restores exactly what was there", async () => {
    const t = (await app.call("task_create", { project: "WEB", title: "Hero copy", priority: "low" }, agent)) as any;
    await app.call("task_update", { id: t.id, priority: "urgent", labels: ["x"] }, agent);
    await app.call("undo", {}, agent);
    const back = (await app.call("task_get", { id: t.id }, agent)) as any;
    expect(back.priority).toBe("low");
    expect(back.labels).toEqual([]);
  });

  it("undo refuses when someone changed the same task later", async () => {
    const t = (await app.call("task_create", { project: "WEB", title: "Pricing FAQ" }, agent)) as any;
    await app.call("task_update", { id: t.id, priority: "high" }, owner);
    await expect(app.call("undo", {}, agent)).rejects.toThrow(/changed the same items/);
  });

  it("gates destructive actions for agents, not for people", async () => {
    const t = (await app.call("task_create", { project: "API", title: "Temp" }, agent)) as any;
    const pending = (await app.call("task_delete", { id: t.id }, agent)) as any;
    expect(pending.pending_approval).toMatch(/^apr_/);
    const rejected = await app.engine.decideApproval(owner, pending.pending_approval, false, "keep it");
    expect(rejected.status).toBe("rejected");
    expect(await app.call("task_get", { id: t.id }, agent)).toBeTruthy();
    const direct = (await app.call("task_delete", { id: t.id }, owner)) as any;
    expect(direct.deleted).toBe(t.id);
  });

  it("an agent cannot skip approval by sending __approved itself", async () => {
    const t = (await app.call("task_create", { project: "API", title: "Keep me" }, agent)) as any;
    const forged = (await app.call("task_delete", { id: t.id, __approved: "apr_forged" }, agent)) as any;
    expect(forged.pending_approval).toMatch(/^apr_/);
    expect(await app.call("task_get", { id: t.id }, agent)).toBeTruthy();
    const done = (await app.engine.decideApproval(owner, forged.pending_approval, true)) as any;
    expect(done.status).toBe("executed");
    await expect(app.call("task_get", { id: t.id }, agent)).rejects.toThrow();
  });

  it("import keeps only known columns", async () => {
    // the forged column name is dropped, so SQLite complains about the missing field, not about syntax
    expect(() => app.ws.importAll(owner, { format: "kavalo-export", tasks: [{ id: "tsk_x1", "title) VALUES (1); --": "x" }] } as any)).toThrow(/NOT NULL/);
    const res = app.ws.importAll(owner, { format: "kavalo-export", tasks: ["junk", null, { title: "no id" }] } as any) as any;
    expect(res.imported.tasks).toBe(0);
    const round = app.ws.importAll(owner, app.ws.exportAll() as any) as any;
    expect(round.imported.tasks).toBe(0);
  });

  it("agents cannot approve their own requests", async () => {
    const a = app.engine.requestApproval(agent, "ask", {}, "Send the invoice?");
    await expect(app.engine.decideApproval(agent, a.id, true)).rejects.toThrow(/Only a person/);
  });

  it("a held project refuses agent writes but allows reads and human writes", async () => {
    app.ws.lockProject(owner, "DS", true, "demo prep");
    await expect(app.call("task_create", { project: "DS", title: "Nope" }, agent)).rejects.toThrow(/holding DS/);
    await expect(app.call("board", { project: "DS" }, agent)).resolves.toBeTruthy();
    await expect(app.call("task_create", { project: "DS", title: "Mine" }, owner)).resolves.toBeTruthy();
  });

  it("project-scoped tokens cannot touch other projects", async () => {
    const t = app.engine.createToken({ name: "Scoped", projects: [app.ws.project("MOB")!.id] });
    const scoped = app.engine.actorForToken(t.token, "mcp")!;
    await expect(app.call("task_create", { project: "MOB", title: "ok" }, scoped)).resolves.toBeTruthy();
    await expect(app.call("task_create", { project: "WEB", title: "no" }, scoped)).rejects.toThrow(/limited to other projects/);
  });

  it("a token never acts as a person, even when named after one", async () => {
    const me = app.engine.owner();
    const t = app.engine.createToken({ name: me.handle });
    const actor = app.engine.actorForToken(t.token, "mcp")!;
    expect(actor.kind).toBe("agent");
    expect(actor.id).not.toBe(me.id);
    const task = (await app.call("task_create", { project: "MOB", title: "Keep me" }, owner)) as any;
    const r = (await app.call("task_delete", { id: task.id }, actor)) as any;
    expect(r.pending_approval).toMatch(/^apr_/);
    expect(app.ws.task(task.id)).toBeTruthy();
  });

  it("a token cannot ask for approval of something it has no right to do", async () => {
    const web = (await app.call("task_create", { project: "WEB", title: "Secret title" }, owner)) as any;
    const reader = app.engine.actorForToken(app.engine.createToken({ name: "Reader two", scopes: ["read"] }).token, "mcp")!;
    await expect(app.call("task_delete", { id: web.id }, reader)).rejects.toThrow(/lacks the "write" scope/);
    const writer = app.engine.actorForToken(app.engine.createToken({ name: "Writer", scopes: ["read", "write"] }).token, "mcp")!;
    await expect(app.call("webhook_create", { url: "https://example.com/h" }, writer)).rejects.toThrow(/lacks the "admin" scope/);
    const scoped = app.engine.actorForToken(app.engine.createToken({ name: "Scoped two", projects: [app.ws.project("MOB")!.id] }).token, "mcp")!;
    await expect(app.call("task_delete", { id: web.id }, scoped)).rejects.toThrow(/limited to other projects/);
    await expect(app.call("project_archive", { project: "WEB" }, scoped)).rejects.toThrow(/limited to other projects/);
    const mine = (await app.call("task_create", { project: "MOB", title: "Mine to ask" }, scoped)) as any;
    expect(((await app.call("task_delete", { id: mine.id }, scoped)) as any).pending_approval).toMatch(/^apr_/);
  });

  it("read-only tokens cannot write", async () => {
    const t = app.engine.createToken({ name: "Reader", scopes: ["read"] });
    const reader = app.engine.actorForToken(t.token, "mcp")!;
    await expect(app.call("task_create", { project: "MOB", title: "x" }, reader)).rejects.toThrow(/lacks the "write" scope/);
  });

  it("automations react to moves", async () => {
    const t = (await app.call("task_create", { project: "MOB", title: "Polish" }, agent)) as any;
    await app.call("task_move", { id: t.id, status: "review" }, agent);
    expect(((await app.call("task_get", { id: t.id }, agent)) as any).labels).toContain("needs-review");
    await app.call("task_move", { id: t.id, status: "done" }, agent);
    expect(((await app.call("task_get", { id: t.id }, agent)) as any).labels).not.toContain("needs-review");
  });

  it("auto-plans a sprint within capacity and explains skips", async () => {
    const r = (await app.call("sprint_plan", { project: "MOB", auto: true, dry_run: true, capacity: 10 }, agent)) as any;
    expect(r.points).toBeLessThanOrEqual(10);
    expect(r.skipped.some((s: any) => /estimate/.test(s.reason))).toBe(true);
  });

  it("closing a sprint carries unfinished work to the next one", async () => {
    const r = (await app.call("sprint_close", { project: "WEB" }, owner)) as any;
    expect(r.carried_to).toBe("Sprint 13");
    const next = (await app.call("sprint_list", { project: "WEB" }, owner)) as any[];
    expect(next.find((s) => s.name === "Sprint 12").status).toBe("closed");
  });

  it("detects meeting conflicts and suggests free slots", async () => {
    await expect(app.call("meeting_schedule", { title: "Clash", at: "2026-12-16 10:30", attendees: ["@maya"] }, agent)).rejects.toThrow(/Conflicts/);
    const ok = (await app.call("meeting_schedule", { title: "Fine", at: "2026-12-16 16:00", attendees: ["@maya"] }, agent)) as any;
    expect(ok.starts_at).toBe("2026-12-16T16:00:00.000Z");
  });

  it("export → import replace round-trips the workspace", async () => {
    const before = app.ws.exportAll();
    await app.call("task_create", { project: "MOB", title: "Extra" }, owner);
    app.ws.importAll(owner, before, "replace");
    expect(app.ws.exportAll().tasks.length).toBe(before.tasks.length);
  });

  it("every call lands on the audit trail, including refusals", async () => {
    await app.call("task_quick_add", { line: "Audit me in:API" }, agent);
    await app.call("task_move", { id: "API-999", status: "done" }, agent).catch(() => {});
    const feed = (await app.call("activity_feed", { limit: 10 }, owner)) as any[];
    expect(feed.some((f) => f.tool === "task_quick_add" && f.outcome === "ok")).toBe(true);
    expect(feed.some((f) => f.tool === "task_move" && f.outcome === "error")).toBe(true);
  });
});

describe("end to end", () => {
  it("passes `kavalo verify` with a real MCP client", async () => {
    const lines: string[] = [];
    const ok = await verify((l) => lines.push(l));
    expect(lines.join("\n")).not.toMatch(/✗/);
    expect(ok).toBe(true);
  }, 60_000);
});

describe("deployed mode", () => {
  it("accepts the public host, signs in with the password, keeps the key off the browser", async () => {
    process.env.KAVALO_PUBLIC_URL = "https://kavalo.example";
    process.env.KAVALO_ADMIN_PASSWORD = "correct horse battery";
    const saved = { key: process.env.ANTHROPIC_API_KEY, tok: process.env.ANTHROPIC_AUTH_TOKEN };
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    const { serve } = await import("../src/http/server.js");
    const app = new Kavalo({ file: ":memory:", demo: true });
    const server = await serve(app, { port: 0 });
    const port = (server.address() as import("node:net").AddressInfo).port;
    const get = (path: string, host: string, init: RequestInit = {}) =>
      new Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; body: string }>((ok, fail) => {
        const req = (require("node:http") as typeof import("node:http")).request(
          { host: "127.0.0.1", port, path, method: init.method ?? "GET", headers: { host, ...(init.headers as Record<string, string>) } },
          (res) => {
            let body = "";
            res.on("data", (c) => (body += c));
            res.on("end", () => ok({ status: res.statusCode ?? 0, headers: res.headers, body }));
          },
        );
        req.on("error", fail);
        if (init.body) req.write(init.body);
        req.end();
      });
    try {
      expect((await get("/", "kavalo.example")).status).toBe(200);
      expect((await get("/", "www.kavalo.example")).status).toBe(200);
      expect((await get("/", "evil.example")).status).toBe(421);
      const form = { "content-type": "application/x-www-form-urlencoded" };
      expect((await get("/auth/password", "kavalo.example", { method: "POST", headers: form, body: "password=nope" })).status).toBe(401);
      const ok = await get("/auth/password", "kavalo.example", { method: "POST", headers: form, body: "password=correct+horse+battery" });
      expect(ok.status).toBe(303);
      const cookie = String(ok.headers["set-cookie"]);
      expect(cookie).toMatch(/HttpOnly; SameSite=Strict.*Secure/);
      const session = cookie.split(";")[0];
      expect((await get("/app", "kavalo.example", { headers: { cookie: session } })).status).toBe(200);
      const info = JSON.parse((await get("/api/v1/assistant", "kavalo.example", { headers: { cookie: session } })).body);
      expect(info.configured).toBe(false);
      const chat = await get("/api/v1/assistant/chat", "kavalo.example", { method: "POST", headers: { cookie: session, "content-type": "application/json", "x-kavalo-console": "1" }, body: '{"message":"hi"}' });
      expect(chat.status).toBe(503);
      expect((await get("/api/v1/assistant", "kavalo.example")).status).toBe(401);
    } finally {
      await new Promise((r) => server.close(r));
      app.close();
      delete process.env.KAVALO_PUBLIC_URL;
      delete process.env.KAVALO_ADMIN_PASSWORD;
      if (saved.key) process.env.ANTHROPIC_API_KEY = saved.key;
      if (saved.tok) process.env.ANTHROPIC_AUTH_TOKEN = saved.tok;
    }
  });
});

describe("hosted accounts (wallet sign-in)", () => {
  it("gives each wallet its own workspace, refuses forged or replayed signatures, routes tokens", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { secp256k1 } = await import("@noble/curves/secp256k1.js");
    const { keccak_256 } = await import("@noble/hashes/sha3.js");
    const { personalMessageHash } = await import("../src/hosted/siwe.js");
    const { Tenants } = await import("../src/hosted/tenants.js");
    const { serve } = await import("../src/http/server.js");

    process.env.KAVALO_PUBLIC_URL = "https://kavalo.example";
    const home = mkdtempSync(join(tmpdir(), "kavalo-hosted-"));
    const main = new Kavalo({ home, demo: true });
    const tenants = new Tenants(home, main);
    const server = await serve(main, { port: 0, tenants });
    const port = (server.address() as import("node:net").AddressInfo).port;
    const call = (path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) =>
      new Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; json: any }>((ok, fail) => {
        const body = init.body === undefined ? undefined : JSON.stringify(init.body);
        const req = (require("node:http") as typeof import("node:http")).request(
          { host: "127.0.0.1", port, path, method: init.method ?? (body ? "POST" : "GET"), headers: { host: "kavalo.example", ...(body ? { "content-type": "application/json" } : {}), ...init.headers } },
          (res) => {
            let t = "";
            res.on("data", (c) => (t += c));
            res.on("end", () => { let json: any = t; try { json = JSON.parse(t); } catch { /* html */ } ok({ status: res.statusCode ?? 0, headers: res.headers, json }); });
          },
        );
        req.on("error", fail);
        if (body) req.write(body);
        req.end();
      });
    const wallet = () => {
      const sk = secp256k1.utils.randomSecretKey();
      const pub = secp256k1.getPublicKey(sk, false);
      const address = "0x" + Buffer.from(keccak_256(pub.subarray(1)).subarray(12)).toString("hex");
      const sign = (message: string) => {
        const rec = secp256k1.sign(personalMessageHash(message), sk, { prehash: false, format: "recovered" });
        return "0x" + Buffer.from(rec.subarray(1)).toString("hex") + (27 + rec[0]).toString(16);
      };
      return { address, sign };
    };
    const signIn = async (w: ReturnType<typeof wallet>, signer = w) => {
      const n = await call("/auth/wallet/nonce", { body: { address: w.address, chainId: 1 } });
      expect(n.status).toBe(200);
      const v = await call("/auth/wallet/verify", { body: { message: n.json.message, signature: signer.sign(n.json.message) } });
      return { ...v, message: n.json.message, cookie: String(v.headers["set-cookie"] ?? "").split(";")[0] };
    };
    const as = (cookie: string) => ({ cookie, "x-kavalo-console": "1" });
    try {
      expect((await call("/app")).status).toBe(302);
      expect((await call("/auth/wallet/nonce", { body: { address: "0x123" } })).status).toBe(400);

      const alice = wallet(), bob = wallet(), mallory = wallet();
      // a signature from another key is refused
      expect((await signIn(alice, mallory)).status).toBe(401);

      const a = await signIn(alice);
      expect(a.status).toBe(200);
      expect(a.json.created).toBe(true);
      expect(a.message).toMatch(/^kavalo\.example wants you to sign in/);
      expect(String(a.headers["set-cookie"])).toMatch(/HttpOnly; SameSite=Strict.*Secure/);
      // the same signed message cannot be used twice
      expect((await call("/auth/wallet/verify", { body: { message: a.message, signature: alice.sign(a.message) } })).status).toBe(401);
      expect((await call("/app", { headers: { cookie: a.cookie } })).status).toBe(200);
      expect((await call("/api/v1/meta/session", { headers: { cookie: a.cookie } })).json.account).toBe(alice.address);

      // alice's workspace is private: bob cannot see her task
      const made = await call("/api/v1/tools/task_quick_add", { headers: as(a.cookie), body: { line: "Alice secret plan in:WEB" } });
      expect(made.status).toBe(200);
      const taskId = made.json.result.id;
      const b = await signIn(bob);
      expect(b.json.created).toBe(true);
      expect((await call("/api/v1/tools/task_get", { headers: as(b.cookie), body: { id: taskId } })).json.result?.title).not.toBe("Alice secret plan");
      expect((await call("/api/v1/tools/task_get", { headers: as(a.cookie), body: { id: taskId } })).json.result.title).toBe("Alice secret plan");

      // signing in again opens the same workspace
      const again = await signIn(alice);
      expect(again.json.created).toBe(false);
      expect((await call("/api/v1/tools/task_get", { headers: as(again.cookie), body: { id: taskId } })).json.result.title).toBe("Alice secret plan");

      // an agent token made by alice works on alice's workspace only
      const tok = await call("/api/v1/tokens", { headers: as(a.cookie), body: { name: "Alice agent" } });
      expect(tok.status).toBe(200);
      const viaToken = await call("/api/v1/tools/task_get", { headers: { authorization: "Bearer " + tok.json.token }, body: { id: taskId } });
      expect(viaToken.json.result.title).toBe("Alice secret plan");
      expect(tenants.count()).toBe(2);

      // sign out ends only that session
      await call("/auth/logout", { method: "POST", headers: { cookie: a.cookie } });
      expect((await call("/app", { headers: { cookie: a.cookie } })).status).toBe(302);
      expect((await call("/app", { headers: { cookie: again.cookie } })).status).toBe(200);
    } finally {
      await new Promise((r) => server.close(r));
      tenants.close();
      main.close();
      delete process.env.KAVALO_PUBLIC_URL;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("hosted accounts: teams, deletion, usage ledger, backups", () => {
  it("shares a workspace with a teammate, keeps owner settings owner-only, deletes cleanly", async () => {
    const { mkdtempSync, rmSync, existsSync, readdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { secp256k1 } = await import("@noble/curves/secp256k1.js");
    const { keccak_256 } = await import("@noble/hashes/sha3.js");
    const { personalMessageHash } = await import("../src/hosted/siwe.js");
    const { Tenants, costUsd } = await import("../src/hosted/tenants.js");
    const { serve } = await import("../src/http/server.js");

    process.env.KAVALO_PUBLIC_URL = "https://kavalo.example";
    process.env.KAVALO_ADMIN_PASSWORD = "owner pass";
    const home = mkdtempSync(join(tmpdir(), "kavalo-team-"));
    const main = new Kavalo({ home, demo: true });
    const tenants = new Tenants(home, main);
    const server = await serve(main, { port: 0, tenants });
    const port = (server.address() as import("node:net").AddressInfo).port;
    const call = (path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown; form?: string } = {}) =>
      new Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; json: any }>((ok, fail) => {
        const body = init.form ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
        const ctype = init.form ? "application/x-www-form-urlencoded" : "application/json";
        const req = (require("node:http") as typeof import("node:http")).request(
          { host: "127.0.0.1", port, path, method: init.method ?? (body ? "POST" : "GET"), headers: { host: "kavalo.example", ...(body ? { "content-type": ctype, "content-length": String(Buffer.byteLength(body)) } : {}), ...init.headers } },
          (res) => {
            let t = "";
            res.on("data", (c) => (t += c));
            res.on("end", () => { let json: any = t; try { json = JSON.parse(t); } catch { /* text */ } ok({ status: res.statusCode ?? 0, headers: res.headers, json }); });
          },
        );
        req.on("error", fail);
        if (body) req.write(body);
        req.end();
      });
    const wallet = () => {
      const sk = secp256k1.utils.randomSecretKey();
      const address = "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(sk, false).subarray(1)).subarray(12)).toString("hex");
      return { address, sign: (m: string) => { const r = secp256k1.sign(personalMessageHash(m), sk, { prehash: false, format: "recovered" }); return "0x" + Buffer.from(r.subarray(1)).toString("hex") + (27 + r[0]).toString(16); } };
    };
    const signIn = async (w: ReturnType<typeof wallet>) => {
      const n = await call("/auth/wallet/nonce", { body: { address: w.address } });
      const v = await call("/auth/wallet/verify", { body: { message: n.json.message, signature: w.sign(n.json.message) } });
      return String(v.headers["set-cookie"]).split(";")[0];
    };
    const as = (cookie: string) => ({ cookie, "x-kavalo-console": "1" });
    try {
      expect((await call("/healthz")).json).toBe("ok");
      const owner = wallet(), mate = wallet();
      const oc = await signIn(owner);
      const mc = await signIn(mate);
      const task = (await call("/api/v1/tools/task_quick_add", { headers: as(oc), body: { line: "Shared roadmap in:WEB" } })).json.result.id;

      // owner invites the teammate by address
      expect((await call("/api/v1/account/members", { headers: as(oc), body: { address: "nope" } })).status).toBe(400);
      expect((await call("/api/v1/account/members", { headers: as(oc), body: { address: mate.address } })).status).toBe(200);
      const acc = (await call("/api/v1/account", { headers: { cookie: mc } })).json;
      expect(acc.workspaces.map((w: any) => w.role)).toEqual(["owner", "member"]);
      const shared = acc.workspaces.find((w: any) => w.role === "member").ws;

      // teammate switches in, works on tasks, but cannot change owner settings or invite people
      expect((await call("/api/v1/account/switch", { headers: as(mc), body: { ws: shared } })).status).toBe(200);
      expect((await call("/api/v1/tools/task_get", { headers: as(mc), body: { id: task } })).json.result.title).toBe("Shared roadmap");
      const moved = await call("/api/v1/tools/task_move", { headers: as(mc), body: { id: task, status: "in_progress" } });
      expect(moved.status).toBe(200);
      expect((await call("/api/v1/policy", { method: "PUT", headers: as(mc), body: { task_delete: false } })).status).toBe(403);
      expect((await call("/api/v1/export", { headers: { cookie: mc } })).status).toBe(403);
      expect((await call("/api/v1/account/members", { headers: as(mc), body: { address: wallet().address } })).status).toBe(403);
      const feed = (await call("/api/v1/tools/activity_feed", { headers: as(oc), body: { limit: 5 } })).json.result;
      expect(JSON.stringify(feed)).toContain(mate.address.slice(0, 6));
      // a stranger cannot switch into it
      const sc = await signIn(wallet());
      expect((await call("/api/v1/account/switch", { headers: as(sc), body: { ws: shared } })).status).toBe(403);

      // removing the teammate takes effect on their next request
      expect((await call("/api/v1/account/members/" + mate.address, { method: "DELETE", headers: as(oc) })).status).toBe(200);
      expect((await call("/api/v1/tools/task_get", { headers: as(mc), body: { id: task } })).json.result?.title).not.toBe("Shared roadmap");

      // usage ledger and the owner-only report
      tenants.recordUsage(tenants.account(owner.address)!.ws, { model: "claude-opus-5-5", input: 1_000_000, output: 100_000, cache_read: 0, cache_write: 0 });
      expect(costUsd("claude-opus-5-5", { input: 1_000_000, output: 100_000, cache_read: 0, cache_write: 0 })).toBeCloseTo(6, 5);
      expect((await call("/api/v1/admin/usage", { headers: { cookie: oc } })).status).toBe(403);
      const pw = await call("/auth/password", { form: "password=owner+pass" });
      const admin = String(pw.headers["set-cookie"]).split(";")[0];
      const usage = (await call("/api/v1/admin/usage", { headers: { cookie: admin } })).json;
      expect(usage.today_usd).toBeCloseTo(6, 2);
      expect(usage.rows[0].address).toBe(owner.address);

      // backups copy every database
      const b = (await call("/api/v1/admin/backup", { method: "POST", headers: as(admin) })).json;
      expect(b.files).toBe(5);
      expect(readdirSync(b.folder).sort()).toContain("accounts.db");

      // deleting needs the address typed back, then removes the workspace
      const ws = tenants.account(owner.address)!.ws;
      expect((await call("/api/v1/account", { method: "DELETE", headers: as(oc), body: { confirm: "yes" } })).status).toBe(400);
      expect((await call("/api/v1/account", { method: "DELETE", headers: as(oc), body: { confirm: owner.address } })).status).toBe(200);
      expect(existsSync(join(home, "workspaces", ws))).toBe(false);
      expect((await call("/app", { headers: { cookie: oc } })).status).toBe(302);
      expect(tenants.count()).toBe(2);
    } finally {
      await new Promise((r) => server.close(r));
      tenants.close();
      main.close();
      delete process.env.KAVALO_PUBLIC_URL;
      delete process.env.KAVALO_ADMIN_PASSWORD;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("webhook targets on the hosted service", () => {
  afterEach(() => { delete process.env.KAVALO_ACCOUNTS; });
  it("refuses local and private addresses", () => {
    process.env.KAVALO_ACCOUNTS = "1";
    for (const u of ["http://example.com/h", "https://127.0.0.1/h", "https://localhost/h", "https://10.0.0.5/h", "https://169.254.169.254/latest", "https://[::1]/h", "https://192.168.1.2/h"])
      expect(() => checkWebhookUrl(new URL(u)), u).toThrow();
    expect(() => checkWebhookUrl(new URL("https://example.com/hooks"))).not.toThrow();
    expect(privateAddress("::ffff:127.0.0.1")).toBe(true);
    expect(privateAddress("8.8.8.8")).toBe(false);
  });
  it("leaves self-hosted installs alone", () => {
    expect(() => checkWebhookUrl(new URL("http://localhost:3000/hook"))).not.toThrow();
  });
});

describe("hosted limits", () => {
  it("counts today's assistant spend per workspace and caps new sign-ups", async () => {
    const { Tenants } = await import("../src/hosted/tenants.js");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "kav-lim-"));
    const main = new Kavalo({ file: ":memory:" });
    const tenants = new Tenants(dir, main);
    try {
      const a = tenants.accountFor("0x" + "a".repeat(40)).account;
      tenants.recordUsage(a.ws, { model: "claude-sonnet-5-6", input: 1_000_000, output: 100_000, cache_read: 0, cache_write: 0 } as any);
      const s = tenants.spendToday(a.ws);
      expect(s.ws_requests).toBe(1);
      expect(s.ws_usd).toBeGreaterThan(0);
      expect(tenants.spendToday("w_other").ws_usd).toBe(0);
      expect(s.total_usd).toBeCloseTo(s.ws_usd, 6);
      process.env.KAVALO_SIGNUPS_PER_DAY = "1";
      expect(() => tenants.accountFor("0x" + "b".repeat(40))).toThrow(/paused/);
      expect(tenants.accountFor("0x" + "a".repeat(40)).created).toBe(false);
    } finally {
      delete process.env.KAVALO_SIGNUPS_PER_DAY;
      (tenants as any).close?.();
      main.close();
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  });
});
