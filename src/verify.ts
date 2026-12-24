import { createServer, request as httpRequest } from "node:http";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Kavalo } from "./app.js";
import { serve } from "./http/server.js";
import { TOOLS } from "./mcp/tools.js";

type Log = (line: string) => void;

/**
 * End-to-end self test: a throwaway engine, a real MCP client over HTTP, a real webhook receiver.
 * Keeps nothing. Returns true when every step passed.
 */
export async function verify(log: Log = console.log): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "kavalo-verify-"));
  const app = new Kavalo({ file: join(dir, "verify.db"), demo: true });
  const server = await serve(app, { port: 0 });
  const port = (server.address() as AddressInfo).port;
  // 127.0.0.1, not "localhost": some hosts map localhost to ::1 only, and the engine listens on IPv4.
  const base = `http://127.0.0.1:${port}`;
  const hooks: { body: string; sig: string; type: string }[] = [];
  const receiver = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hooks.push({ body, sig: String(req.headers["x-kavalo-signature"] ?? ""), type: String(req.headers["x-kavalo-event"] ?? "") });
      res.end("ok");
    });
  });
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", () => r()));
  const hookUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;

  let passed = 0;
  let failed = 0;
  const step = async (name: string, fn: () => Promise<string | void>) => {
    try {
      const note = await fn();
      passed++;
      log(`  \x1b[32m✓\x1b[0m ${name}${note ? `\x1b[2m  ${note}\x1b[0m` : ""}`);
    } catch (e) {
      failed++;
      log(`  \x1b[31m✗ ${name}\x1b[0m  ${(e as Error).message}`);
    }
  };
  const assert = (cond: unknown, msg: string) => {
    if (!cond) throw new Error(msg);
  };

  log(`\nkavalo verify — engine on ${base}\n`);
  const { token } = app.engine.createToken({ name: "Verify Agent", scopes: ["read", "write"] });
  const owner = app.engine.ownerActor("console");
  const client = new Client({ name: "kavalo-verify", version: "1.0.0" });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
    const text = r.content?.[0]?.text ?? "";
    if (r.isError) throw new Error(`${name}: ${text}`);
    return JSON.parse(text);
  };
  const callErr = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return r.isError ? r.content[0].text : null;
  };

  try {
    await step("MCP client connects over HTTP with a token and lists the tools", async () => {
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      const { tools } = await client.listTools();
      assert(tools.length === TOOLS.length, `expected ${TOOLS.length} tools, got ${tools.length}`);
      const { prompts } = await client.listPrompts();
      const { resources } = await client.listResources();
      return `${tools.length} tools, ${prompts.length} prompts, ${resources.length} resources`;
    });

    await step("No token, wrong token and foreign Host header are refused", async () => {
      const r1 = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert(r1.status === 401, `no token → ${r1.status}`);
      const r2 = await fetch(`${base}/api/v1/tools/whoami`, { method: "POST", headers: { Authorization: "Bearer kav_nope", "content-type": "application/json" }, body: "{}" });
      assert(r2.status === 401, `bad token → ${r2.status}`);
      const status = await new Promise<number>((ok) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: "/api/v1/meta/info", headers: { host: "evil.example" } }, (res) => ok(res.statusCode ?? 0));
        req.end();
      });
      assert(status === 421, `rebinding host → ${status}`);
    });

    let taskId = "";
    await step("Agent reads the overview and quick-adds a task from one line", async () => {
      const o = await call("workspace_overview");
      assert(o.active_projects >= 4, "demo projects missing");
      const t = await call("task_quick_add", { line: "Verify checkout copy @maya !high #web due:+3d 2pts in:WEB" });
      taskId = t.id;
      assert(t.assignee === "@maya" && t.priority === "high" && t.estimate === 2 && t.labels.includes("web"), "quick add parse");
      return `${t.id} "${t.title}"`;
    });

    await step("Query language finds it; moving to review fires the automation", async () => {
      const s = await call("task_search", { query: `project:WEB assignee:@maya priority:>=high "checkout copy"` });
      assert(s.items.some((i: { id: string }) => i.id === taskId), "search did not find the task");
      await call("task_move", { id: taskId, status: "review", comment: "Ready for a look" });
      const t = await call("task_get", { id: taskId });
      assert(t.labels.includes("needs-review"), "automation did not add needs-review");
      return "label needs-review added by automation";
    });

    await step("A person holds the project: the agent's change is refused, then works after release", async () => {
      app.ws.lockProject(owner, "WEB", true, "final copy pass");
      const err = await callErr("task_update", { id: taskId, priority: "urgent" });
      assert(err && /holding WEB/.test(err), "change was not refused while held");
      const read = await call("task_get", { id: taskId });
      assert(read.id === taskId, "reads should still work");
      app.ws.lockProject(owner, "WEB", false);
      const ok = await call("task_update", { id: taskId, priority: "urgent" });
      assert(ok.priority === "urgent", "update after release");
    });

    await step("Deleting needs approval; the person approves and the result comes back", async () => {
      const p = await call("task_delete", { id: taskId });
      assert(p.pending_approval, "delete was not gated");
      const pending = await call("approval_status", { id: p.pending_approval });
      assert(pending.status === "pending", "should be pending");
      await app.engine.decideApproval(owner, p.pending_approval, true);
      const done = await call("approval_status", { id: p.pending_approval });
      assert(done.status === "executed" && done.result?.ok, `status ${done.status}`);
      const gone = await callErr("task_get", { id: taskId });
      assert(gone && /No task/.test(gone), "task still exists");
      return p.pending_approval;
    });

    await step("Undo reverts the agent's last change", async () => {
      const t = await call("task_create", { project: "DS", title: "Temporary token audit", estimate: 1 });
      const u = await call("undo", {});
      assert(u.tool === "task_create", `undid ${u.tool}`);
      const gone = await callErr("task_get", { id: t.id });
      assert(gone, "task survived undo");
    });

    await step("Webhooks deliver signed events", async () => {
      const w = app.ws.createWebhook(owner, { url: hookUrl, events: ["task.*"] });
      await call("task_quick_add", { line: "Webhook smoke test in:API ~1" });
      await Promise.all([...app.engine.pending]);
      const got = hooks.find((h) => h.type === "task.created");
      assert(got, "no task.created delivery");
      const expect = "sha256=" + createHmac("sha256", w.secret).update(got!.body).digest("hex");
      assert(got!.sig === expect, "signature mismatch");
      return `${hooks.length} delivery(ies), signature ok`;
    });

    await step("Sprint planning, report, risks and release notes work end to end", async () => {
      const plan = await call("sprint_plan", { project: "MOB", auto: true, dry_run: true, default_estimate: 3 });
      assert(Array.isArray(plan.added), "plan");
      const rep = await call("sprint_report", { project: "MOB" });
      assert(rep.burndown.length >= 7, "burndown");
      const risks = await call("risk_scan", {});
      assert(risks.total > 0, "risk scan found nothing in the demo");
      const notes = await call("release_notes", { project: "API" });
      assert(notes.markdown.startsWith("# "), "notes");
      return `${plan.added.length} would be planned, ${risks.total} risks, pace ${rep.pace}`;
    });

    await step("Canvas check flags missing states and drafts a fix task", async () => {
      const r = await call("canvas_check", { screen: "Pricing Card", create_task: true });
      assert(r.issues.length > 0 && r.created_tasks.length === 1, "no issues or no task");
      return `${r.issues.length} issues → ${r.created_tasks[0]}`;
    });

    await step("Everything is on the audit trail", async () => {
      const feed = await call("activity_feed", { limit: 100 });
      const tools = new Set(feed.map((f: { tool: string }) => f.tool));
      for (const t of ["task_quick_add", "task_move", "task_delete", "undo"]) assert(tools.has(t), `missing ${t} in activity`);
      assert(feed.some((f: { outcome: string }) => f.outcome === "denied"), "the refused change should be logged as denied");
      return `${feed.length} entries`;
    });
  } finally {
    await client.close().catch(() => {});
    await Promise.all([...app.engine.pending]);
    await new Promise((r) => server.close(r));
    await new Promise((r) => receiver.close(r));
    app.close();
    rmSync(dir, { recursive: true, force: true });
  }
  log(`\n${failed ? `\x1b[31mFAIL\x1b[0m ${failed} of ${passed + failed}` : `\x1b[32mPASS\x1b[0m ${passed}/${passed} steps`}\n`);
  return failed === 0;
}
