import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { KavaloError } from "../engine/util.js";
import { TOOLS, invoke, type Ctx } from "./tools.js";

export const VERSION = "0.1.3";

export const INSTRUCTIONS = `You are connected to Kavalo, a product workspace (projects, tasks, sprints, design canvas, meetings, telemetry) that a team also uses in a live console.
Start with workspace_overview. Task ids look like MOB-12; project keys like MOB.
Find work with task_search (query language: status:review assignee:me priority:>=high due:<7d is:blocked sort:due). Create quickly with task_quick_add ("Fix login @maya !high #auth due:fri 3pts in:MOB").
Every change is on an audit trail that people watch live. You can undo your own last change with undo.
Some actions (deleting tasks, closing sprints, archiving projects, large bulk edits, webhooks) wait for a person: the tool returns pending_approval; poll approval_status until "executed" (result attached) or "rejected".
If a project is held by a person, changes there fail with a "locked" message: wait or work elsewhere. Reads always work.
When you are unsure about something risky, call approval_request and wait for the answer.`;

function ok(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }], structuredContent: value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined };
}

function fail(e: unknown): CallToolResult {
  const err = e as KavaloError;
  const known = e instanceof KavaloError;
  const text = known ? `${err.message}${err.hint ? `\nHint: ${err.hint}` : ""}` : `Unexpected error: ${(e as Error)?.message ?? String(e)}`;
  return { isError: true, content: [{ type: "text", text }] };
}

/** One MCP server per request, bound to the calling token's actor. */
export function buildMcpServer(ctx: Ctx): McpServer {
  const server = new McpServer({ name: "kavalo-mcp", version: VERSION }, { instructions: INSTRUCTIONS });

  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        annotations: { readOnlyHint: !!tool.readOnly, destructiveHint: !!tool.destructive, idempotentHint: !!tool.readOnly, openWorldHint: tool.name.startsWith("webhook") },
      },
      async (args: unknown) => {
        try {
          const value = await invoke(tool.name, args, ctx);
          return ok(value);
        } catch (e) {
          return fail(e);
        }
      },
    );
  }

  // ───────────── resources: read-only context an agent can attach ─────────────
  const json = (uri: URL, value: unknown) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(value, null, 2) }] });

  server.registerResource("overview", "kavalo://overview", { title: "Workspace overview", description: "Dashboard numbers, active sprints, risks", mimeType: "application/json" }, async (uri) =>
    json(uri, ctx.insights.overview(ctx.actor)),
  );
  server.registerResource("guide", "kavalo://guide", { title: "How to use Kavalo", description: "Query language, quick add shortcuts and approval rules", mimeType: "text/markdown" }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "text/markdown", text: GUIDE }],
  }));
  server.registerResource(
    "project",
    new ResourceTemplate("kavalo://projects/{key}", {
      list: async () => ({ resources: ctx.ws.projects(ctx.actor).map((p) => ({ uri: `kavalo://projects/${p.key}`, name: `${p.key} · ${p.name}`, mimeType: "application/json" })) }),
    }),
    { title: "Project board", description: "A project's kanban board", mimeType: "application/json" },
    async (uri, { key }) => json(uri, ctx.ws.board(ctx.actor, String(key))),
  );
  server.registerResource(
    "task",
    new ResourceTemplate("kavalo://tasks/{id}", { list: undefined }),
    { title: "Task", description: "One task with comments, checklist and dependencies", mimeType: "application/json" },
    async (uri, { id }) => json(uri, ctx.ws.getTask(ctx.actor, String(id))),
  );
  server.registerResource(
    "sprint",
    new ResourceTemplate("kavalo://sprints/{key}/current", { list: undefined }),
    { title: "Current sprint report", description: "Burndown and risks of a project's active sprint", mimeType: "application/json" },
    async (uri, { key }) => json(uri, ctx.insights.sprintReport(ctx.actor, { project: String(key) })),
  );

  // ───────────── prompts: ready-made workflows ─────────────
  server.registerPrompt(
    "plan_sprint",
    { title: "Plan the next sprint", description: "Review backlog, capacity and risks, then plan the next sprint", argsSchema: { project: z.string().describe("Project key") } },
    ({ project }) => msg(`Plan the next sprint for ${project} in Kavalo.
1. Call sprint_report (project ${project}) and team_load to see velocity and who has room.
2. Call task_search "project:${project} sprint:none is:open sort:priority,due" for candidates.
3. Call sprint_plan with auto=true and dry_run=true. Explain what was picked and skipped (and why).
4. Fix obvious gaps (estimates, owners) with task_update, then run sprint_plan for real.
5. Summarize the plan, total points vs capacity, and the top risks.`),
  );
  server.registerPrompt(
    "triage_backlog",
    { title: "Triage the backlog", description: "Estimate, prioritize and label untriaged tasks", argsSchema: { project: z.string().describe("Project key") } },
    ({ project }) => msg(`Triage the backlog of ${project}.
Use task_search "project:${project} status:backlog" and look for tasks without estimate, owner or labels.
Propose priority/estimate/labels per task in a short table, then apply them with task_update (or task_bulk_update with dry_run first). Mention anything that should be canceled instead.`),
  );
  server.registerPrompt(
    "write_release_notes",
    { title: "Write release notes", description: "Turn finished work into polished notes", argsSchema: { project: z.string(), version: z.string().optional() } },
    ({ project, version }) => msg(`Call release_notes for ${project}${version ? ` (version ${version})` : ""}. Rewrite the draft for customers: short, benefit-first lines, keep task ids in a hidden footnote list. Ask before posting anywhere.`),
  );
  server.registerPrompt(
    "daily_standup",
    { title: "Daily standup", description: "Standup summary with blockers called out", argsSchema: { project: z.string().optional() } },
    ({ project }) => msg(`Call standup_report${project ? ` for ${project}` : ""} and risk_scan. Write a 6-line standup: wins, in-flight, blockers with an owner and next step for each.`),
  );
  server.registerPrompt(
    "review_design",
    { title: "Review a canvas screen", description: "Check states and accessibility, then draft fixes", argsSchema: { screen: z.string() } },
    ({ screen }) => msg(`Run canvas_check on "${screen}". Explain each issue in plain words. Fix what you safely can with canvas_edit_component (add missing states, labels, alt text), re-check, and create one task for the rest with canvas_check create_task=true.`),
  );

  return server;
}

function msg(text: string) {
  return { messages: [{ role: "user" as const, content: { type: "text" as const, text } }] };
}

export const GUIDE = `# Kavalo for agents

## Query language (task_search, task_bulk_update, saved views)
- status:todo,in_progress · -status:done · is:open | closed | blocked | unassigned | overdue | stale
- assignee:@maya | me | none · project:MOB · label:api · priority:>=high
- due:<7d | overdue | today | none | >2026-02-01 · updated:>-3d · estimate:>3 · sprint:current | none
- "exact phrase" and free words search title/description · sort:due,-priority · limit:20

## Quick add
"Fix login redirect @maya !high #auth due:fri 3pts in:MOB sprint:current after:MOB-4"

## Approvals
task_delete, sprint_close, project_archive, webhooks and bulk edits over the threshold wait for a person.
You get { pending_approval: "apr_..." }; poll approval_status. "executed" carries the result.

## Etiquette
- Read workspace_overview first, then act.
- Leave a task_comment when you change someone else's task.
- Use dry_run on bulk edits and sprint_plan.
- undo reverts your own last change.
`;
