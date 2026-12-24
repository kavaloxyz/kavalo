import { z } from "zod";
import type { Actor, Engine } from "../engine/engine.js";
import type { Insights } from "../engine/insights.js";
import { PROJECT_TEMPLATES, type Workspace } from "../engine/workspace.js";
import { KavaloError, PRIORITIES, STATUSES } from "../engine/util.js";

export interface Ctx {
  engine: Engine;
  ws: Workspace;
  insights: Insights;
  actor: Actor;
  /** Set only by the engine when a person approved this exact call. Never read from client input. */
  approved?: string;
}

export interface ToolDef {
  name: string;
  group: string;
  title: string;
  description: string;
  readOnly?: boolean;
  destructive?: boolean;
  input: z.ZodRawShape;
  /** When an agent calls this and it returns a summary, the call waits for a person's approval instead. */
  approval?: (args: any, ctx: Ctx) => string | null;
  run: (args: any, ctx: Ctx) => unknown | Promise<unknown>;
}

const status = z.enum(STATUSES as unknown as [string, ...string[]]);
const priority = z.enum(PRIORITIES as unknown as [string, ...string[]]);
const projectRef = z.string().min(1).max(40).optional().describe("Project key, e.g. MOB. Optional when only one project is open to you.");
const taskId = z.string().min(3).max(20).describe("Task id, e.g. MOB-12");
const dateExpr = z.string().max(40).describe("today, tomorrow, fri, +3d, 2w, eow, eom or YYYY-MM-DD");

const componentSchema: z.ZodType<any> = z.lazy(() =>
  z.object({
    id: z.string().max(40).optional(),
    type: z.string().max(20).describe("frame, stack, grid, card, text, heading, button, link, input, select, checkbox, toggle, image, icon, list, table, nav, tabs, modal, toast, chart, avatar, badge"),
    name: z.string().max(80).optional(),
    props: z.record(z.string(), z.any()).optional(),
    states: z.array(z.string().max(20)).max(12).optional().describe("e.g. default, hover, focus, disabled, loading, error, empty"),
    children: z.array(componentSchema).max(60).optional(),
  }),
);

const taskPatch = {
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(20000).optional().describe("Markdown"),
  status: status.optional(),
  priority: priority.optional(),
  assignee: z.string().max(40).nullable().optional().describe("@handle, 'me', or null to unassign"),
  estimate: z.number().int().min(0).max(100).nullable().optional().describe("Story points"),
  due: dateExpr.nullable().optional(),
  sprint: z.string().max(60).nullable().optional().describe("Sprint name, 'current', 'next', or null"),
  labels: z.array(z.string().max(40)).max(20).optional().describe("Replace all labels"),
  add_labels: z.array(z.string().max(40)).max(20).optional(),
  remove_labels: z.array(z.string().max(40)).max(20).optional(),
};

export const TOOLS: ToolDef[] = [
  // ───────────── workspace ─────────────
  {
    name: "workspace_overview", group: "Workspace", title: "Workspace overview", readOnly: true,
    description: "Start here. The dashboard in one call: tasks completed this month vs last, open/overdue/blocked counts, active sprints with progress, projects, upcoming meetings, pending approvals and the top risks.",
    input: {},
    run: (_a, c) => c.insights.overview(c.actor),
  },
  {
    name: "whoami", group: "Workspace", title: "Who am I", readOnly: true,
    description: "Your identity in Kavalo: member handle, kind, scopes, and which projects this token may touch.",
    input: {},
    run: (_a, c) => ({ name: c.actor.name, handle: "@" + c.actor.handle, kind: c.actor.kind, via: c.actor.via, scopes: c.actor.scopes, projects: c.actor.projects ? c.actor.projects.map((p) => c.engine.db.byId("projects", p)?.key) : "all" }),
  },
  {
    name: "member_list", group: "Workspace", title: "List members", readOnly: true,
    description: "People and agents in the workspace with handle, role, capacity (points per sprint) and current open load.",
    input: {},
    run: (_a, c) => c.ws.members(c.actor),
  },
  {
    name: "member_upsert", group: "Workspace", title: "Add or update a member",
    description: "Add a teammate or update their name, title, capacity or skills. Needs the admin scope.",
    input: { handle: z.string().min(2).max(32), name: z.string().max(80).optional(), title: z.string().max(80).optional(), capacity: z.number().int().min(0).max(100).optional(), skills: z.array(z.string().max(30)).max(20).optional() },
    run: (a, c) => c.ws.upsertMember(c.actor, a),
  },

  // ───────────── projects ─────────────
  {
    name: "project_list", group: "Projects", title: "List projects", readOnly: true,
    description: "Projects with key, progress %, task counts by status, active sprint and whether a person is holding it.",
    input: { include_archived: z.boolean().default(false) },
    run: (a, c) => c.ws.projects(c.actor, a.include_archived),
  },
  {
    name: "project_create", group: "Projects", title: "Create project",
    description: `Create a project. Optional template seeds a backlog: ${PROJECT_TEMPLATES.join(", ")}.`,
    input: { key: z.string().min(2).max(10).describe("2–10 letters/digits, e.g. MOB"), name: z.string().min(1).max(80), description: z.string().max(2000).optional(), color: z.string().max(20).optional(), template: z.enum(PROJECT_TEMPLATES as [string, ...string[]]).optional() },
    run: (a, c) => c.ws.createProject(c.actor, a),
  },
  {
    name: "project_update", group: "Projects", title: "Update project",
    description: "Rename a project or change its description or color.",
    input: { project: z.string(), name: z.string().max(80).optional(), description: z.string().max(2000).optional(), color: z.string().max(20).optional() },
    run: (a, c) => c.ws.updateProject(c.actor, a.project, { name: a.name, description: a.description, color: a.color }),
  },
  {
    name: "project_archive", group: "Projects", title: "Archive project", destructive: true,
    description: "Archive a project (hidden from lists, tasks kept). Agents need a person's approval.",
    input: { project: z.string() },
    approval: (a, c) => (c.engine.policy().project_archive ? `Archive project ${a.project.toUpperCase()}` : null),
    run: (a, c) => c.ws.archiveProject(c.actor, a.project),
  },
  {
    name: "board", group: "Projects", title: "Kanban board", readOnly: true,
    description: "A project's board: columns backlog → todo → in_progress → review → blocked → done, each with its tasks in order.",
    input: { project: projectRef },
    run: (a, c) => c.ws.board(c.actor, a.project),
  },

  // ───────────── tasks ─────────────
  {
    name: "task_search", group: "Tasks", title: "Search tasks", readOnly: true,
    description:
      'Find tasks with the Kavalo query language. Filters: status:, assignee:@handle|me|none, project:KEY, label:, priority:>=high, due:<7d|overdue|today|none, is:open|blocked|unassigned|overdue|stale, sprint:current, estimate:>3, updated:>-3d, has:description. Prefix "-" to negate, comma for OR, quotes for phrases. sort:due,-priority limit:20. Example: "is:open assignee:me priority:>=high sort:due".',
    input: { query: z.string().max(500).default("is:open") },
    run: (a, c) => c.ws.search(c.actor, a.query),
  },
  {
    name: "task_get", group: "Tasks", title: "Get task", readOnly: true,
    description: "Everything about one task: description, status history timestamps, what blocks it and what it blocks, checklist, recent comments and linked canvas screens.",
    input: { id: taskId },
    run: (a, c) => c.ws.getTask(c.actor, a.id),
  },
  {
    name: "task_create", group: "Tasks", title: "Create task",
    description: "Create a task with full fields. For a one-liner use task_quick_add instead.",
    input: {
      project: projectRef, title: z.string().min(1).max(200), description: z.string().max(20000).optional(), status: status.optional(), priority: priority.optional(),
      assignee: z.string().max(40).optional(), estimate: z.number().int().min(0).max(100).optional(), due: dateExpr.optional(), sprint: z.string().max(60).optional(),
      labels: z.array(z.string().max(40)).max(20).optional(), blocked_by: z.array(taskId).max(20).optional(), checklist: z.array(z.string().max(200)).max(50).optional(),
    },
    run: (a, c) => c.ws.createTask(c.actor, a),
  },
  {
    name: "task_quick_add", group: "Tasks", title: "Quick add task",
    description: 'Create a task from one natural line. Shortcuts: @handle (assignee), !urgent|!high|!medium|!low or !1–!4, #label, due:fri or "due next monday", 3pts or ~3, in:KEY or +KEY (project), sprint:current, after:MOB-4 (blocked by). Example: "Fix login redirect @maya !high #auth due:fri 3pts in:MOB". Returns what was parsed.',
    input: { line: z.string().min(1).max(500), project: projectRef.describe("Default project when the line has no in:KEY") },
    run: (a, c) => c.ws.quickAdd(c.actor, a.line, { project: a.project }),
  },
  {
    name: "task_update", group: "Tasks", title: "Update task",
    description: "Change any task fields. Returns the task and a before → after diff of what changed.",
    input: { id: taskId, ...taskPatch },
    run: (a, c) => {
      const { id, ...patch } = a;
      return c.ws.updateTask(c.actor, id, patch);
    },
  },
  {
    name: "task_move", group: "Tasks", title: "Move task",
    description: "Move a task to another status column, optionally leaving a comment. Moving to done is refused while open tasks block it.",
    input: { id: taskId, status, comment: z.string().max(5000).optional() },
    run: (a, c) => c.ws.moveTask(c.actor, a.id, a.status, a.comment),
  },
  {
    name: "task_bulk_update", group: "Tasks", title: "Bulk update tasks",
    description: "Apply one patch to every task matching a query (same language as task_search). Use dry_run first to see what would change. Large batches from agents need a person's approval.",
    input: { query: z.string().min(1).max(500), patch: z.object(taskPatch), dry_run: z.boolean().default(false) },
    approval: (a, c) => {
      if (a.dry_run) return null;
      const n = c.ws.search({ ...c.actor, kind: "system" }, a.query + " limit:500").total;
      const t = c.engine.policy().bulk_threshold;
      return t && n > t ? `Bulk update ${n} tasks matching "${a.query}" with ${JSON.stringify(a.patch)}` : null;
    },
    run: (a, c) => c.ws.bulkUpdate(c.actor, a.query, a.patch, a.dry_run),
  },
  {
    name: "task_delete", group: "Tasks", title: "Delete task", destructive: true,
    description: "Delete a task with its comments, checklist and links. Agents need a person's approval. Prefer task_move to canceled.",
    input: { id: taskId },
    approval: (a, c) => (c.engine.policy().task_delete ? `Delete ${a.id.toUpperCase()} "${c.ws.mustTask(a.id).title}"` : null),
    run: (a, c) => c.ws.deleteTask(c.actor, a.id),
  },
  {
    name: "task_comment", group: "Tasks", title: "Comment on task",
    description: "Add a comment (markdown). @handles in the text are reported as mentions and sent to webhooks.",
    input: { id: taskId, body: z.string().min(1).max(10000) },
    run: (a, c) => c.ws.comment(c.actor, a.id, a.body),
  },
  {
    name: "task_link", group: "Tasks", title: "Link dependency",
    description: "Mark a task as blocked by another (or remove that link). Cycles are refused.",
    input: { id: taskId, blocked_by: taskId, remove: z.boolean().default(false) },
    run: (a, c) => c.ws.link(c.actor, a.id, a.blocked_by, a.remove),
  },
  {
    name: "task_checklist", group: "Tasks", title: "Edit checklist",
    description: "Add, check, uncheck or remove checklist items. Refer to items by id, exact text or 1-based number.",
    input: { id: taskId, add: z.array(z.string().max(200)).max(50).optional(), check: z.array(z.string()).max(50).optional(), uncheck: z.array(z.string()).max(50).optional(), remove: z.array(z.string()).max(50).optional() },
    run: (a, c) => c.ws.checklist(c.actor, a.id, a),
  },

  // ───────────── sprints ─────────────
  {
    name: "sprint_list", group: "Sprints", title: "List sprints", readOnly: true,
    description: "Sprints of a project with status, dates, points and progress.",
    input: { project: projectRef },
    run: (a, c) => c.ws.sprints(c.actor, a.project),
  },
  {
    name: "sprint_create", group: "Sprints", title: "Create sprint",
    description: "Create a planned sprint. Defaults: starts the day after the last sprint ends, 14 days long, named Sprint N.",
    input: { project: projectRef, name: z.string().max(60).optional(), goal: z.string().max(500).optional(), start: dateExpr.optional(), end: dateExpr.optional(), length_days: z.number().int().min(1).max(60).optional() },
    run: (a, c) => c.ws.createSprint(c.actor, a),
  },
  {
    name: "sprint_plan", group: "Sprints", title: "Plan sprint",
    description: "Put tasks into a sprint (default: the next planned one). auto=true fills it from the backlog by priority and due date up to team capacity, skipping blocked and unestimated tasks and saying why. Use dry_run to preview.",
    input: { project: projectRef, sprint: z.string().max(60).optional(), tasks: z.array(taskId).max(100).optional(), auto: z.boolean().default(false), capacity: z.number().int().min(1).max(1000).optional(), default_estimate: z.number().int().min(0).max(20).optional(), dry_run: z.boolean().default(false) },
    run: (a, c) => c.ws.planSprint(c.actor, a),
  },
  {
    name: "sprint_start", group: "Sprints", title: "Start sprint",
    description: "Start a planned sprint (default: next) and lock in its committed points.",
    input: { project: projectRef, sprint: z.string().max(60).optional() },
    run: (a, c) => c.ws.startSprint(c.actor, a),
  },
  {
    name: "sprint_close", group: "Sprints", title: "Close sprint", destructive: true,
    description: "Close the active sprint: records completed points and carries unfinished tasks to the next planned sprint (or backlog). Agents need a person's approval.",
    input: { project: projectRef, sprint: z.string().max(60).optional(), carry_over: z.enum(["next", "backlog"]).default("next") },
    approval: (a, c) => (c.engine.policy().sprint_close ? `Close ${a.sprint ?? "the current sprint"} in ${c.ws.mustProject(a.project, c.actor).key} (carry over to ${a.carry_over ?? "next"})` : null),
    run: (a, c) => c.ws.closeSprint(c.actor, a),
  },
  {
    name: "sprint_report", group: "Sprints", title: "Sprint report", readOnly: true,
    description: "Burndown (ideal vs actual per day), points done/remaining, scope change, pace (on track/behind), average velocity of the last 3 sprints, cycle time and at-risk tasks.",
    input: { project: projectRef, sprint: z.string().max(60).optional() },
    run: (a, c) => c.insights.sprintReport(c.actor, a),
  },

  // ───────────── canvas ─────────────
  {
    name: "canvas_list", group: "Canvas", title: "List screens", readOnly: true,
    description: "Design screens on the live interface canvas with component counts, linked tasks and version.",
    input: { project: projectRef },
    run: (a, c) => c.ws.screens(c.actor, a.project),
  },
  {
    name: "canvas_get", group: "Canvas", title: "Get screen", readOnly: true,
    description: "A screen's full component tree (type, name, props, states, children).",
    input: { screen: z.string().describe("Screen id or name") },
    run: (a, c) => c.ws.screen(c.actor, a.screen),
  },
  {
    name: "canvas_upsert_screen", group: "Canvas", title: "Create or replace screen",
    description: "Create a screen (project + name + components) or update one (screen + any fields). Components are a tree; ids are generated when missing. Returns the state/accessibility check right away.",
    input: { project: projectRef, screen: z.string().optional().describe("Existing screen to update"), name: z.string().max(80).optional(), description: z.string().max(2000).optional(), components: z.array(componentSchema).max(80).optional(), link_tasks: z.array(taskId).max(20).optional() },
    run: (a, c) => c.ws.upsertScreen(c.actor, a),
  },
  {
    name: "canvas_edit_component", group: "Canvas", title: "Edit component",
    description: "Add a component (optionally under parent_id), update one's name/type/props/states, or remove it. Each edit bumps the screen version.",
    input: { screen: z.string(), op: z.enum(["add", "update", "remove"]), component_id: z.string().optional(), parent_id: z.string().optional(), component: componentSchema.optional() },
    run: (a, c) => c.ws.editComponent(c.actor, a),
  },
  {
    name: "canvas_check", group: "Canvas", title: "Auto-check states",
    description: "Detect missing interaction states (buttons without disabled/loading, lists without empty…), missing labels/alt text and low contrast. create_task=true drafts one fix task with every issue and links it to the screen.",
    input: { screen: z.string(), create_task: z.boolean().default(false) },
    run: (a, c) => c.ws.checkScreen(c.actor, a.screen, a.create_task),
  },

  // ───────────── meetings ─────────────
  {
    name: "meeting_list", group: "Meetings", title: "List meetings", readOnly: true,
    description: "Upcoming meetings (default: next 7 days), optionally for one member.",
    input: { from: dateExpr.optional(), days: z.number().int().min(1).max(60).default(7), member: z.string().optional() },
    run: (a, c) => c.ws.meetings(c.actor, a),
  },
  {
    name: "meeting_schedule", group: "Meetings", title: "Schedule meeting",
    description: 'Schedule a meeting ("tomorrow 14:00", "fri 09:30", "2026-01-12 10:30", UTC). Refuses double-booking and suggests free slots that day unless allow_conflicts is true.',
    input: { title: z.string().min(1).max(120), at: z.string().max(40), duration_min: z.number().int().min(5).max(480).default(30), attendees: z.array(z.string()).max(30).optional(), project: projectRef, agenda: z.array(z.string().max(200)).max(20).optional(), allow_conflicts: z.boolean().default(false) },
    run: (a, c) => c.ws.scheduleMeeting(c.actor, a),
  },
  {
    name: "meeting_update", group: "Meetings", title: "Update meeting",
    description: "Reschedule, rename, add attendees, write notes or mark a meeting done/canceled.",
    input: { id: z.string(), title: z.string().max(120).optional(), at: z.string().max(40).optional(), duration_min: z.number().int().min(5).max(480).optional(), status: z.enum(["scheduled", "done", "canceled"]).optional(), notes: z.string().max(20000).optional(), agenda: z.array(z.string().max(200)).max(20).optional(), add_attendees: z.array(z.string()).max(30).optional() },
    run: (a, c) => {
      const { id, ...p } = a;
      return c.ws.updateMeeting(c.actor, id, p);
    },
  },

  // ───────────── insights ─────────────
  {
    name: "assistant_brief", group: "Insights", title: "Assistant brief", readOnly: true,
    description: "A short brief of today (done, waiting for review, high risks) with suggested next actions — what the AI Assistant card shows.",
    input: { project: projectRef },
    run: (a, c) => c.insights.brief(c.actor, a),
  },
  {
    name: "standup_report", group: "Insights", title: "Standup report", readOnly: true,
    description: "Done / doing / blocked per person over the last N hours (default 24), plus ready-to-paste markdown.",
    input: { member: z.string().optional(), project: projectRef, hours: z.number().int().min(1).max(336).default(24) },
    run: (a, c) => c.insights.standup(c.actor, a),
  },
  {
    name: "release_notes", group: "Insights", title: "Draft release notes", readOnly: true,
    description: "Release notes in markdown from finished tasks of a sprint (default current, else last closed) or since a date, grouped into New / Improved / Fixed / Under the hood.",
    input: { project: projectRef, sprint: z.string().optional(), since: z.string().optional().describe("-14d, 2w or YYYY-MM-DD"), version: z.string().max(20).optional() },
    run: (a, c) => c.insights.releaseNotes(c.actor, a),
  },
  {
    name: "risk_scan", group: "Insights", title: "Flag risks", readOnly: true,
    description: "Flag blocked, overdue, due-soon-not-started, stale, waiting-for-review, unowned high-priority and unestimated tasks plus overloaded people — each with a suggested fix.",
    input: { project: projectRef },
    run: (a, c) => c.insights.riskScan(c.actor, a),
  },
  {
    name: "productivity_trend", group: "Insights", title: "Productivity trend", readOnly: true,
    description: "Completed vs planned tasks per month (default 11 months) with points and on-time rate.",
    input: { months: z.number().int().min(1).max(24).default(11), project: projectRef },
    run: (a, c) => c.insights.productivityTrend(c.actor, a),
  },
  {
    name: "team_load", group: "Insights", title: "Team load", readOnly: true,
    description: "Open points per person against their capacity (overloaded / ok / has room) and unassigned work.",
    input: { project: projectRef },
    run: (a, c) => c.insights.teamLoad(c.actor, a),
  },

  // ───────────── automation ─────────────
  {
    name: "automation_list", group: "Automation", title: "List automations", readOnly: true,
    description: "Rules that run when events happen (e.g. moved to review → add label), with run counts.",
    input: {},
    run: (_a, c) => c.ws.automations(c.actor),
  },
  {
    name: "automation_create", group: "Automation", title: "Create automation",
    description: "When <event> (task.created, task.moved, task.updated, comment.added…) matching optional to/project/label/priority, do one action: add_label, remove_label, assign, set_priority, move_to, comment ({task} and {title} are filled in) or notify (webhook event).",
    input: {
      name: z.string().min(1).max(80),
      trigger: z.object({ event: z.string(), to: z.string().optional(), project: z.string().optional(), label: z.string().optional(), priority: z.string().optional() }),
      action: z.object({ type: z.string(), value: z.string().max(2000).optional() }),
    },
    run: (a, c) => c.ws.createAutomation(c.actor, a),
  },
  {
    name: "automation_toggle", group: "Automation", title: "Pause or enable automation",
    description: "Turn an automation on or off by id or name.",
    input: { id: z.string(), active: z.boolean() },
    run: (a, c) => c.ws.toggleAutomation(c.actor, a.id, a.active),
  },
  {
    name: "view_save", group: "Automation", title: "Save view",
    description: "Save a named task query (e.g. 'Fires' = is:open priority:>=high due:<3d) to run later.",
    input: { name: z.string().min(1).max(60), query: z.string().min(1).max(500) },
    run: (a, c) => c.ws.saveView(c.actor, a.name, a.query),
  },
  {
    name: "view_run", group: "Automation", title: "Run saved view", readOnly: true,
    description: "Run a saved view by name. Call with no name to list saved views.",
    input: { name: z.string().max(60).optional() },
    run: (a, c) => (a.name ? c.ws.runView(c.actor, a.name) : c.ws.views(c.actor)),
  },

  // ───────────── safety ─────────────
  {
    name: "approval_request", group: "Safety", title: "Ask a person",
    description: "Ask the workspace owner to approve something before you do it (a risky change, spending, an external message). Poll approval_status until approved or rejected.",
    input: { summary: z.string().min(3).max(500), details: z.string().max(5000).optional() },
    run: (a, c) => c.engine.requestApproval(c.actor, "ask", { details: a.details ?? null }, a.summary),
  },
  {
    name: "approval_status", group: "Safety", title: "Approval status", readOnly: true,
    description: "Status of an approval (pending, approved, rejected, executed, failed, expired). For gated tools, 'executed' carries the tool's result.",
    input: { id: z.string() },
    run: (a, c) => c.engine.approval(a.id),
  },
  {
    name: "activity_feed", group: "Safety", title: "Activity feed", readOnly: true,
    description: "The audit trail: who did what, when, through which client, with outcome and whether it can be undone. Filter by tool, actor, task or since.",
    input: { limit: z.number().int().min(1).max(200).default(30), tool: z.string().optional(), actor: z.string().optional(), task: z.string().optional(), since: dateExpr.optional() },
    run: (a, c) => c.ws.activity(c.actor, a),
  },
  {
    name: "undo", group: "Safety", title: "Undo",
    description: "Undo your last change (or a specific activity id from activity_feed). Refused if someone changed the same items afterwards.",
    input: { activity: z.string().optional() },
    run: (a, c) => c.engine.undo(c.actor, a.activity),
  },

  // ───────────── admin ─────────────
  {
    name: "webhook_list", group: "Admin", title: "List webhooks", readOnly: true,
    description: "Outgoing webhooks with their event filters and recent deliveries. Needs admin scope.",
    input: {},
    run: (_a, c) => c.ws.webhooks(c.actor),
  },
  {
    name: "webhook_create", group: "Admin", title: "Add webhook",
    description: 'Send events (e.g. ["task.*","sprint.closed"] or ["*"]) to a URL, signed with HMAC-SHA256 (X-Kavalo-Signature), retried 3 times. Returns the secret once. Agents need approval.',
    input: { url: z.string().url().max(500), events: z.array(z.string().max(40)).max(30).optional() },
    approval: (a, c) => (c.engine.policy().webhook_change ? `Send workspace events to ${a.url}` : null),
    run: (a, c) => c.ws.createWebhook(c.actor, a),
  },
  {
    name: "webhook_delete", group: "Admin", title: "Remove webhook", destructive: true,
    description: "Remove a webhook. Agents need approval.",
    input: { id: z.string() },
    approval: (a, c) => (c.engine.policy().webhook_change ? `Remove webhook ${a.id}` : null),
    run: (a, c) => c.ws.deleteWebhook(c.actor, a.id),
  },
  {
    name: "webhook_test", group: "Admin", title: "Ping webhook",
    description: "Send a ping event to a webhook now and return the delivery result.",
    input: { id: z.string() },
    run: (a, c) => c.ws.testWebhook(c.actor, a.id),
  },
];

export const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

export function toolMeta() {
  return TOOLS.map((t) => ({ name: t.name, title: t.title, group: t.group, description: t.description, readOnly: !!t.readOnly, destructive: !!t.destructive, needsApproval: !!t.approval }));
}

/**
 * The single entry point for every client (MCP, REST, CLI, console, approvals):
 * validate → maybe park for approval → run.
 */
export async function invoke(name: string, rawArgs: unknown, ctx: Ctx): Promise<unknown> {
  const tool = TOOL_MAP.get(name);
  if (!tool) throw new KavaloError(`No tool "${name}".`, "not_found", "GET /api/v1/meta/tools lists them.");
  const raw = (rawArgs ?? {}) as Record<string, unknown>;
  const approved = ctx.approved ?? null;
  const parsed = z.object(tool.input).safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
    throw new KavaloError(`Invalid input for ${name}: ${msg}`, "bad_request");
  }
  const args = parsed.data;
  if (tool.approval && !approved && ctx.actor.kind !== "human" && ctx.actor.kind !== "system") {
    // an approval runs with the approver's rights, so the caller must hold the rights to ask for it
    const need = name.startsWith("webhook_") ? "admin" : "write";
    if (!ctx.actor.scopes.includes(need) && !ctx.actor.scopes.includes("admin")) {
      throw new KavaloError(`This token lacks the "${need}" scope needed for ${name}.`, "forbidden", "Create a token with that scope in the console (Connect).");
    }
    if (ctx.actor.projects) {
      const a = args as { id?: string; project?: string };
      if (name === "task_bulk_update" && !(a as { dry_run?: boolean }).dry_run) {
        const n = ctx.ws.search({ ...ctx.actor, kind: "system", projects: null }, (a as unknown as { query: string }).query + " limit:500").total;
        const mine = ctx.ws.search(ctx.actor, (a as unknown as { query: string }).query + " limit:500").total;
        if (n !== mine) throw new KavaloError("This token is limited to some projects, and that query reaches tasks outside them.", "forbidden", "Add project:KEY to the query.");
      } else if (name.startsWith("task_") && typeof a.id === "string") {
        ctx.engine.assertProjectAccess(ctx.actor, ctx.ws.mustTask(a.id).project_id, false);
      } else if (typeof a.project === "string" || name.startsWith("sprint_")) {
        ctx.engine.assertProjectAccess(ctx.actor, ctx.ws.mustProject(a.project, ctx.actor).id, false);
      }
    }
    const summary = tool.approval(args, ctx);
    if (summary) {
      const a = ctx.engine.requestApproval(ctx.actor, name, args, summary);
      return {
        pending_approval: a.id,
        status: "pending",
        summary,
        message: `This needs a person's approval. It was sent to the Kavalo console. Poll approval_status with id ${a.id}; when it shows "executed" the result is attached.`,
      };
    }
  }
  return await tool.run(args, ctx);
}
