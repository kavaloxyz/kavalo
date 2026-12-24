import { randomBytes } from "node:crypto";
import type { Row } from "./db.js";
import { Engine, type Actor } from "./engine.js";
import { applyQuery, parseQuery, type QueryContext } from "./query.js";
import { parseQuickAdd } from "./quickadd.js";
import { KavaloError, OPEN_STATUSES, PRIORITIES, PRIORITY_RANK, STATUSES, addDays, daysBetween, id, isoDate, parseDate } from "./util.js";
import { checkWebhookUrl, hostedMode } from "./netguard.js";

export interface TaskInput {
  project?: string;
  title: string;
  description?: string;
  status?: string;
  priority?: string;
  assignee?: string | null;
  estimate?: number | null;
  due?: string | null;
  sprint?: string | null;
  labels?: string[];
  blocked_by?: string[];
  checklist?: string[];
}

export interface TaskPatch {
  title?: string;
  description?: string;
  status?: string;
  priority?: string;
  assignee?: string | null;
  estimate?: number | null;
  due?: string | null;
  sprint?: string | null;
  labels?: string[];
  add_labels?: string[];
  remove_labels?: string[];
}

export interface Component {
  id: string;
  type: string;
  name: string;
  props?: Record<string, unknown>;
  states?: string[];
  children?: Component[];
}

const COMPONENT_TYPES = ["frame", "stack", "grid", "card", "text", "heading", "button", "link", "input", "select", "checkbox", "toggle", "image", "icon", "list", "table", "nav", "tabs", "modal", "toast", "chart", "avatar", "badge"];

/** Which interaction states each component type is expected to define (used by canvas_check). */
const REQUIRED_STATES: Record<string, string[]> = {
  button: ["default", "hover", "disabled", "loading"],
  link: ["default", "hover"],
  input: ["default", "focus", "error", "disabled"],
  select: ["default", "focus", "disabled"],
  checkbox: ["default", "checked", "disabled"],
  toggle: ["default", "on", "disabled"],
  list: ["default", "empty", "loading"],
  table: ["default", "empty", "loading"],
  chart: ["default", "empty", "loading"],
  image: ["default", "loading"],
  modal: ["default"],
  tabs: ["default", "active"],
};

export class Workspace {
  constructor(readonly engine: Engine) {
    engine.automationRunner = (rule, data) => this.applyAutomation(rule, data);
  }

  get db() {
    return this.engine.db;
  }

  // ───────────────────────── resolution helpers ─────────────────────────

  member(ref: string | null | undefined, actor?: Actor): Row | undefined {
    if (!ref) return undefined;
    const h = ref.replace(/^@/, "").toLowerCase();
    if (h === "me" && actor) return this.db.byId("members", actor.id);
    return this.db.get("members", "SELECT * FROM members WHERE id = ? OR lower(handle) = ? OR lower(name) = ?", ref, h, ref.toLowerCase());
  }

  mustMember(ref: string, actor?: Actor): Row {
    const m = this.member(ref, actor);
    if (!m) {
      const handles = this.db.all("members", "SELECT handle FROM members ORDER BY handle").map((r) => "@" + r.handle);
      throw new KavaloError(`No member "${ref}".`, "not_found", `Members: ${handles.join(", ")}`);
    }
    return m;
  }

  project(ref: string | undefined): Row | undefined {
    if (!ref) return undefined;
    return this.db.get("projects", "SELECT * FROM projects WHERE id = ? OR upper(key) = ? OR lower(name) = ?", ref, ref.toUpperCase(), ref.toLowerCase());
  }

  mustProject(ref: string | undefined, actor?: Actor): Row {
    if (!ref) {
      const def = this.defaultProject(actor);
      if (def) return def;
      throw new KavaloError("Which project? Pass project (its key, e.g. MOB).", "bad_request", this.projectHint());
    }
    const p = this.project(ref);
    if (!p) throw new KavaloError(`No project "${ref}".`, "not_found", this.projectHint());
    return p;
  }

  private projectHint(): string {
    const ps = this.db.all("projects", "SELECT key, name FROM projects WHERE status = 'active' ORDER BY key");
    return ps.length ? `Projects: ${ps.map((p) => `${p.key} (${p.name})`).join(", ")}` : "No projects yet: create one with project_create.";
  }

  private defaultProject(actor?: Actor): Row | undefined {
    const ps = this.db.all("projects", "SELECT * FROM projects WHERE status = 'active'");
    const allowed = actor?.projects ? ps.filter((p) => actor.projects!.includes(p.id)) : ps;
    return allowed.length === 1 ? allowed[0] : undefined;
  }

  task(ref: string): Row | undefined {
    return this.db.get("tasks", "SELECT * FROM tasks WHERE upper(id) = ?", ref.trim().toUpperCase());
  }

  mustTask(ref: string): Row {
    const t = this.task(ref);
    if (!t) throw new KavaloError(`No task "${ref}".`, "not_found", "Task ids look like MOB-12. Use task_search to find one.");
    return t;
  }

  activeSprint(projectId: string): Row | undefined {
    return this.db.get("sprints", "SELECT * FROM sprints WHERE project_id = ? AND status = 'active' ORDER BY start_date DESC LIMIT 1", projectId);
  }

  sprint(project: Row, ref: string | null | undefined): Row | undefined {
    if (!ref) return undefined;
    if (ref === "current" || ref === "active") return this.activeSprint(project.id);
    if (ref === "next") return this.db.get("sprints", "SELECT * FROM sprints WHERE project_id = ? AND status = 'planned' ORDER BY start_date ASC LIMIT 1", project.id);
    return this.db.get("sprints", "SELECT * FROM sprints WHERE project_id = ? AND (id = ? OR lower(name) = ?)", project.id, ref, ref.toLowerCase());
  }

  mustSprint(project: Row, ref: string | null | undefined): Row {
    const s = this.sprint(project, ref ?? "current");
    if (!s) {
      const list = this.db.all("sprints", "SELECT name, status FROM sprints WHERE project_id = ? ORDER BY start_date", project.id);
      throw new KavaloError(`No sprint "${ref ?? "current"}" in ${project.key}.`, "not_found", list.length ? `Sprints: ${list.map((s) => `${s.name} (${s.status})`).join(", ")}` : "Create one with sprint_create.");
    }
    return s;
  }

  isBlocked(taskId: string): boolean {
    const r = this.db.raw
      .prepare("SELECT count(*) n FROM task_deps d JOIN tasks b ON b.id = d.blocked_by WHERE d.task_id = ? AND b.status NOT IN ('done','canceled')")
      .get(taskId) as Row;
    return r.n > 0;
  }

  private status(s: string | undefined): string | undefined {
    if (!s) return undefined;
    const v = s.toLowerCase().replace(/[\s-]/g, "_");
    const n = v === "inprogress" || v === "doing" || v === "wip" ? "in_progress" : v === "complete" || v === "completed" ? "done" : v;
    if (!(STATUSES as readonly string[]).includes(n)) throw new KavaloError(`Unknown status "${s}".`, "bad_request", `Statuses: ${STATUSES.join(", ")}`);
    return n;
  }

  private priority(p: string | undefined): string | undefined {
    if (!p) return undefined;
    if (!(PRIORITIES as readonly string[]).includes(p)) throw new KavaloError(`Unknown priority "${p}".`, "bad_request", `Priorities: ${PRIORITIES.join(", ")}`);
    return p;
  }

  private date(d: string | null | undefined): string | null | undefined {
    if (d === null) return null;
    if (d === undefined || d === "") return undefined;
    const v = parseDate(d, this.engine.today());
    if (!v) throw new KavaloError(`Cannot read date "${d}".`, "bad_request", "Use today, tomorrow, fri, +3d, 2w, eow, eom or YYYY-MM-DD.");
    return v;
  }

  /** Full task view: names resolved, deps, checklist, recent comments. */
  view(t: Row, detail = false): Row {
    const assignee = t.assignee_id ? this.db.byId("members", t.assignee_id) : undefined;
    const project = this.db.byId("projects", t.project_id);
    const sprint = t.sprint_id ? this.db.byId("sprints", t.sprint_id) : undefined;
    const blockedBy = this.db.all("tasks", "SELECT b.id, b.title, b.status FROM task_deps d JOIN tasks b ON b.id = d.blocked_by WHERE d.task_id = ?", t.id);
    const out: Row = {
      id: t.id, title: t.title, status: t.status, priority: t.priority,
      project: project?.key, assignee: assignee ? `@${assignee.handle}` : null, assignee_name: assignee?.name ?? null,
      estimate: t.estimate, due: t.due_date, sprint: sprint?.name ?? null, labels: t.labels,
      blocked: t.status === "blocked" || blockedBy.some((b) => !["done", "canceled"].includes(b.status)),
      updated_at: t.updated_at,
    };
    if (t.due_date && !["done", "canceled"].includes(t.status) && t.due_date < isoDate(this.engine.today())) out.overdue = true;
    if (detail) {
      out.description = t.description;
      out.created_at = t.created_at;
      out.started_at = t.started_at;
      out.completed_at = t.completed_at;
      out.blocked_by = blockedBy;
      out.blocks = this.db.all("tasks", "SELECT t.id, t.title, t.status FROM task_deps d JOIN tasks t ON t.id = d.task_id WHERE d.blocked_by = ?", t.id);
      out.checklist = this.db.all("checklist", "SELECT id, text, done FROM checklist WHERE task_id = ? ORDER BY position", t.id).map((c) => ({ ...c, done: !!c.done }));
      out.comments = this.db
        .all("comments", "SELECT c.id, c.body, c.created_at, m.name author FROM comments c LEFT JOIN members m ON m.id = c.author_id WHERE task_id = ? ORDER BY c.created_at DESC LIMIT 20", t.id)
        .reverse();
      out.screens = this.db.all("screens", "SELECT id, name, linked_tasks FROM screens").filter((s) => (s.linked_tasks as string[]).includes(t.id)).map((s) => ({ id: s.id, name: s.name }));
      const creator = t.created_by ? this.db.byId("members", t.created_by) : undefined;
      out.created_by = creator?.name ?? null;
    }
    return out;
  }

  // ───────────────────────── members ─────────────────────────

  members(actor: Actor): Row[] {
    return this.engine.run(actor, "member_list", {}, { mutates: false }, () => {
      const rows = this.db.all("members", "SELECT * FROM members ORDER BY kind, name");
      const load = this.db.all("tasks", "SELECT assignee_id, count(*) n, coalesce(sum(estimate),0) pts FROM tasks WHERE status IN ('todo','in_progress','review','blocked') GROUP BY assignee_id");
      return {
        result: rows.map((m) => {
          const l = load.find((x) => x.assignee_id === m.id);
          return { handle: `@${m.handle}`, name: m.name, kind: m.kind, role: m.role, title: m.title, capacity: m.capacity, open_tasks: l?.n ?? 0, open_points: l?.pts ?? 0, skills: m.skills };
        }),
      };
    });
  }

  upsertMember(actor: Actor, input: { handle: string; name?: string; title?: string; role?: string; capacity?: number; skills?: string[]; color?: string }): Row {
    return this.engine.run(actor, "member_upsert", input, { mutates: true, scope: "admin" }, () => {
      const handle = input.handle.replace(/^@/, "").toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{1,31}$/.test(handle)) throw new KavaloError("Handle: 2–32 of a-z, 0-9, dot, dash, underscore.", "bad_request");
      const ex = this.db.get("members", "SELECT * FROM members WHERE handle = ?", handle);
      if (ex) {
        this.engine.upd("members", ex.id, { name: input.name, title: input.title, role: input.role, capacity: input.capacity, skills: input.skills, color: input.color });
        return { result: this.db.byId("members", ex.id)!, summary: `Updated @${handle}` };
      }
      const m = { id: id("mem"), handle, name: input.name ?? handle, kind: "human", role: input.role ?? "member", title: input.title ?? null, color: input.color ?? "#2f5bea", capacity: input.capacity ?? 10, skills: input.skills ?? [], created_at: this.engine.now() };
      this.engine.ins("members", m);
      return { result: m, summary: `Added @${handle}`, events: [["member.added", { handle, name: m.name }]] };
    });
  }

  // ───────────────────────── projects ─────────────────────────

  projects(actor: Actor, includeArchived = false): Row[] {
    return this.engine.run(actor, "project_list", { includeArchived }, { mutates: false }, () => {
      const rows = this.db.all("projects", `SELECT * FROM projects ${includeArchived ? "" : "WHERE status = 'active'"} ORDER BY key`);
      return {
        result: rows
          .filter((p) => !actor.projects || actor.projects.includes(p.id))
          .map((p) => this.projectSummary(p)),
      };
    });
  }

  projectSummary(p: Row): Row {
    const counts = this.db.all("tasks", "SELECT status, count(*) n, coalesce(sum(estimate),0) pts FROM tasks WHERE project_id = ? GROUP BY status", p.id);
    const total = counts.filter((c) => c.status !== "canceled").reduce((a, c) => a + c.n, 0);
    const done = counts.find((c) => c.status === "done")?.n ?? 0;
    const sprint = this.activeSprint(p.id);
    const locker = p.locked_by ? this.db.byId("members", p.locked_by) : undefined;
    return {
      key: p.key, name: p.name, description: p.description, color: p.color, status: p.status,
      progress: total ? Math.round((done / total) * 100) : 0, tasks: Object.fromEntries(counts.map((c) => [c.status, c.n])),
      active_sprint: sprint ? { name: sprint.name, end: sprint.end_date } : null,
      locked: locker ? { by: locker.name, reason: p.locked_reason } : null,
    };
  }

  createProject(actor: Actor, input: { key: string; name: string; description?: string; color?: string; template?: string }): Row {
    return this.engine.run(actor, "project_create", input, { mutates: true }, () => {
      const key = input.key.toUpperCase();
      if (!/^[A-Z][A-Z0-9]{1,9}$/.test(key)) throw new KavaloError("Project key: 2–10 letters/digits starting with a letter, e.g. MOB.", "bad_request");
      if (this.project(key)) throw new KavaloError(`Project ${key} already exists.`, "conflict");
      const p = { id: id("prj"), key, name: input.name, description: input.description ?? "", color: input.color ?? "#2f5bea", status: "active", next_number: 1, created_at: this.engine.now() };
      this.engine.ins("projects", p);
      const created: string[] = [];
      for (const t of TEMPLATES[input.template ?? ""] ?? []) created.push(this.insertTask(actor, p, { title: t[0], labels: t[1], estimate: t[2], status: "backlog" }).id);
      return { result: { ...this.projectSummary(p), template_tasks: created }, summary: `Created project ${key}${created.length ? ` with ${created.length} template tasks` : ""}`, events: [["project.created", { project: key, name: p.name }]], projects: [p.id] };
    });
  }

  updateProject(actor: Actor, ref: string, patch: { name?: string; description?: string; color?: string }): Row {
    return this.engine.run(actor, "project_update", { project: ref, ...patch }, { mutates: true }, () => {
      const p = this.mustProject(ref, actor);
      this.engine.upd("projects", p.id, patch);
      return { result: this.projectSummary(this.db.byId("projects", p.id)!), summary: `Updated project ${p.key}`, events: [["project.updated", { project: p.key }]], projects: [p.id] };
    });
  }

  archiveProject(actor: Actor, ref: string): Row {
    return this.engine.run(actor, "project_archive", { project: ref }, { mutates: true }, () => {
      const p = this.mustProject(ref, actor);
      this.engine.upd("projects", p.id, { status: "archived" });
      return { result: { key: p.key, status: "archived" }, summary: `Archived ${p.key}`, events: [["project.archived", { project: p.key }]], projects: [p.id] };
    });
  }

  /** A person holds a project: agents can read it but not change it, like taking the wheel. */
  lockProject(actor: Actor, ref: string, lock: boolean, reason?: string): Row {
    if (actor.kind !== "human") throw new KavaloError("Only a person can hold or release a project.", "forbidden");
    return this.engine.run(actor, lock ? "project_hold" : "project_release", { project: ref, reason }, { mutates: true }, () => {
      const p = this.mustProject(ref, actor);
      this.engine.upd("projects", p.id, { locked_by: lock ? actor.id : null, locked_reason: lock ? reason ?? null : null });
      return { result: this.projectSummary(this.db.byId("projects", p.id)!), summary: `${lock ? "Holding" : "Released"} ${p.key}`, events: [[lock ? "project.held" : "project.released", { project: p.key, by: actor.name }]] };
    });
  }

  // ───────────────────────── tasks ─────────────────────────

  private insertTask(actor: Actor, p: Row, input: Omit<TaskInput, "project">): Row {
    const now = this.engine.now();
    const n = this.db.byId("projects", p.id)!.next_number as number;
    this.engine.upd("projects", p.id, { next_number: n + 1 });
    const assignee = input.assignee ? this.mustMember(input.assignee, actor) : undefined;
    const sprint = input.sprint ? this.mustSprint(p, input.sprint) : undefined;
    const status = this.status(input.status) ?? (sprint ? "todo" : "backlog");
    const maxPos = (this.db.raw.prepare("SELECT coalesce(max(position),0) m FROM tasks WHERE project_id = ? AND status = ?").get(p.id, status) as Row).m;
    const t = {
      id: `${p.key}-${n}`, project_id: p.id, title: input.title.trim(), description: input.description ?? "", status,
      priority: this.priority(input.priority) ?? "medium", assignee_id: assignee?.id ?? null, estimate: input.estimate ?? null,
      due_date: this.date(input.due) ?? null, sprint_id: sprint?.id ?? null, labels: [...new Set((input.labels ?? []).map((l) => l.toLowerCase()))],
      position: maxPos + 1, created_by: actor.id, created_at: now, updated_at: now,
      started_at: status === "in_progress" ? now : null, completed_at: status === "done" ? now : null,
    };
    if (!t.title) throw new KavaloError("A task needs a title.", "bad_request");
    this.engine.ins("tasks", t);
    for (const b of input.blocked_by ?? []) this.addDep(t.id, b);
    (input.checklist ?? []).forEach((text, i) => this.engine.ins("checklist", { id: id("chk"), task_id: t.id, text, done: 0, position: i }));
    return t;
  }

  createTask(actor: Actor, input: TaskInput): Row {
    return this.engine.run(actor, "task_create", input, { mutates: true }, () => {
      const p = this.mustProject(input.project, actor);
      if (p.status !== "active") throw new KavaloError(`${p.key} is archived.`, "conflict");
      const t = this.insertTask(actor, p, input);
      return { result: this.view(this.task(t.id)!, true), summary: `Created ${t.id} ${t.title}`, events: [["task.created", this.eventData(t, p)]], projects: [p.id] };
    });
  }

  quickAdd(actor: Actor, line: string, defaults: { project?: string } = {}): Row {
    return this.engine.run(actor, "task_quick_add", { line, ...defaults }, { mutates: true }, () => {
      const q = parseQuickAdd(line, this.engine.today());
      if (!q.title) throw new KavaloError("The line has no title words left after the shortcuts.", "bad_request", 'Example: "Fix login redirect @maya !high #auth due:fri 3pts in:MOB"');
      const p = this.mustProject(q.project ?? defaults.project, actor);
      const t = this.insertTask(actor, p, { title: q.title, assignee: q.assignee, priority: q.priority, labels: q.labels, due: q.due_date, estimate: q.estimate, sprint: q.sprint, status: q.status, blocked_by: q.blocked_by });
      return {
        result: { ...this.view(this.task(t.id)!, true), parsed: q, warnings: q.warnings },
        summary: `Quick-added ${t.id} ${t.title}`,
        events: [["task.created", this.eventData(t, p)]],
        projects: [p.id],
      };
    });
  }

  getTask(actor: Actor, ref: string): Row {
    return this.engine.run(actor, "task_get", { id: ref }, { mutates: false }, () => {
      const t = this.mustTask(ref);
      return { result: this.view(t, true), projects: [t.project_id] };
    });
  }

  search(actor: Actor, query: string): { items: Row[]; total: number; query: string } {
    return this.engine.run(actor, "task_search", { query }, { mutates: false }, () => {
      const q = parseQuery(query);
      let tasks = this.db.all("tasks", "SELECT * FROM tasks");
      if (actor.projects) tasks = tasks.filter((t) => actor.projects!.includes(t.project_id));
      const { items, total } = applyQuery(tasks, q, this.queryContext(actor));
      return { result: { items: items.map((t) => this.view(t)), total, query } };
    });
  }

  queryContext(actor: Actor): QueryContext {
    const active = new Set(this.db.all("sprints", "SELECT id FROM sprints WHERE status = 'active'").map((s) => s.id));
    return {
      today: this.engine.today(),
      meId: actor.id,
      memberIdByHandle: (h) => this.member(h)?.id,
      projectIdByKey: (k) => this.project(k)?.id,
      activeSprintIds: active,
      sprintIdByName: (n) => this.db.get("sprints", "SELECT id FROM sprints WHERE lower(name) = ?", n.toLowerCase())?.id,
      isBlocked: (tid) => this.isBlocked(tid),
    };
  }

  private applyPatch(actor: Actor, t: Row, patch: TaskPatch): { changes: Record<string, [unknown, unknown]>; moved?: [string, string] } {
    const p = this.db.byId("projects", t.project_id)!;
    const now = this.engine.now();
    const set: Row = {};
    const changes: Record<string, [unknown, unknown]> = {};
    const note = (k: string, before: unknown, after: unknown) => {
      if (JSON.stringify(before) !== JSON.stringify(after)) changes[k] = [before, after];
    };
    if (patch.title !== undefined) {
      if (!patch.title.trim()) throw new KavaloError("Title cannot be empty.", "bad_request");
      set.title = patch.title.trim();
      note("title", t.title, set.title);
    }
    if (patch.description !== undefined) {
      set.description = patch.description;
      note("description", t.description ? "…" : "", patch.description ? "…" : "");
    }
    if (patch.priority !== undefined) {
      set.priority = this.priority(patch.priority);
      note("priority", t.priority, set.priority);
    }
    if (patch.assignee !== undefined) {
      const m = patch.assignee ? this.mustMember(patch.assignee, actor) : null;
      set.assignee_id = m?.id ?? null;
      note("assignee", t.assignee_id ? "@" + this.db.byId("members", t.assignee_id)?.handle : null, m ? "@" + m.handle : null);
    }
    if (patch.estimate !== undefined) {
      if (patch.estimate !== null && (patch.estimate < 0 || patch.estimate > 100)) throw new KavaloError("Estimate must be 0–100 points.", "bad_request");
      set.estimate = patch.estimate;
      note("estimate", t.estimate, patch.estimate);
    }
    if (patch.due !== undefined) {
      set.due_date = this.date(patch.due);
      note("due", t.due_date, set.due_date);
    }
    if (patch.sprint !== undefined) {
      const s = patch.sprint ? this.mustSprint(p, patch.sprint) : null;
      if (s?.status === "closed") throw new KavaloError(`${s.name} is closed.`, "conflict");
      set.sprint_id = s?.id ?? null;
      note("sprint", t.sprint_id ? this.db.byId("sprints", t.sprint_id)?.name : null, s?.name ?? null);
    }
    let labels = t.labels as string[];
    if (patch.labels) labels = patch.labels.map((l) => l.toLowerCase());
    if (patch.add_labels) labels = [...labels, ...patch.add_labels.map((l) => l.toLowerCase())];
    if (patch.remove_labels) labels = labels.filter((l) => !patch.remove_labels!.map((x) => x.toLowerCase()).includes(l));
    labels = [...new Set(labels)];
    if (JSON.stringify(labels) !== JSON.stringify(t.labels)) {
      set.labels = labels;
      note("labels", t.labels, labels);
    }
    let moved: [string, string] | undefined;
    if (patch.status !== undefined) {
      const st = this.status(patch.status)!;
      if (st !== t.status) {
        if (st === "done" && this.isBlocked(t.id)) {
          const open = this.db.all("tasks", "SELECT b.id FROM task_deps d JOIN tasks b ON b.id = d.blocked_by WHERE d.task_id = ? AND b.status NOT IN ('done','canceled')", t.id);
          throw new KavaloError(`${t.id} is blocked by ${open.map((o) => o.id).join(", ")}; finish those first.`, "conflict", "Or remove the dependency with task_link (remove: true).");
        }
        set.status = st;
        if (st === "in_progress" && !t.started_at) set.started_at = now;
        if (st === "done") set.completed_at = now;
        if (t.status === "done" && st !== "done") set.completed_at = null;
        const maxPos = (this.db.raw.prepare("SELECT coalesce(max(position),0) m FROM tasks WHERE project_id = ? AND status = ?").get(t.project_id, st) as Row).m;
        set.position = maxPos + 1;
        moved = [t.status, st];
        note("status", t.status, st);
      }
    }
    if (Object.keys(set).length) {
      set.updated_at = now;
      this.engine.upd("tasks", t.id, set);
    }
    return { changes, moved };
  }

  private eventData(t: Row, p?: Row, extra: Row = {}): Record<string, unknown> {
    const project = p ?? this.db.byId("projects", t.project_id);
    return { task: t.id, title: t.title, project: project?.key, status: t.status, priority: t.priority, labels: t.labels, ...extra };
  }

  updateTask(actor: Actor, ref: string, patch: TaskPatch): Row {
    return this.engine.run(actor, "task_update", { id: ref, ...patch }, { mutates: true }, () => {
      const t = this.mustTask(ref);
      const { changes, moved } = this.applyPatch(actor, t, patch);
      const after = this.task(t.id)!;
      const events: [string, Record<string, unknown>][] = [];
      if (Object.keys(changes).length) events.push(["task.updated", this.eventData(after, undefined, { changes })]);
      if (moved) events.push(["task.moved", this.eventData(after, undefined, { from: moved[0], to: moved[1] })]);
      return {
        result: { ...this.view(after, true), changed: changes },
        summary: Object.keys(changes).length ? `${t.id}: ${Object.entries(changes).map(([k, [, b]]) => `${k} → ${Array.isArray(b) ? b.join(",") : b ?? "none"}`).join("; ")}` : `${t.id}: no change`,
        events,
        projects: [t.project_id],
      };
    });
  }

  moveTask(actor: Actor, ref: string, status: string, comment?: string): Row {
    return this.engine.run(actor, "task_move", { id: ref, status, comment }, { mutates: true }, () => {
      const t = this.mustTask(ref);
      const { moved } = this.applyPatch(actor, t, { status });
      if (comment) this.insertComment(actor, t.id, comment);
      const after = this.task(t.id)!;
      return {
        result: this.view(after, true),
        summary: moved ? `${t.id} ${moved[0]} → ${moved[1]}` : `${t.id} already ${t.status}`,
        events: moved ? [["task.moved", this.eventData(after, undefined, { from: moved[0], to: moved[1] })]] : [],
        projects: [t.project_id],
      };
    });
  }

  bulkUpdate(actor: Actor, query: string, patch: TaskPatch, dryRun = false): Row {
    return this.engine.run<Row>(actor, "task_bulk_update", { query, patch, dryRun }, { mutates: !dryRun }, () => {
      const q = parseQuery(query);
      q.limit = 500;
      let tasks = this.db.all("tasks", "SELECT * FROM tasks");
      if (actor.projects) tasks = tasks.filter((t) => actor.projects!.includes(t.project_id));
      const { items } = applyQuery(tasks, q, this.queryContext(actor));
      if (dryRun) return { result: { dry_run: true, would_change: items.map((t) => this.view(t)), count: items.length } };
      const events: [string, Record<string, unknown>][] = [];
      const changed: string[] = [];
      const failed: { id: string; error: string }[] = [];
      for (const t of items) {
        try {
          const { changes, moved } = this.applyPatch(actor, t, patch);
          if (Object.keys(changes).length) {
            changed.push(t.id);
            const after = this.task(t.id)!;
            events.push(["task.updated", this.eventData(after, undefined, { changes, bulk: true })]);
            if (moved) events.push(["task.moved", this.eventData(after, undefined, { from: moved[0], to: moved[1], bulk: true })]);
          }
        } catch (e) {
          failed.push({ id: t.id, error: (e as Error).message });
        }
      }
      return {
        result: { matched: items.length, changed, failed },
        summary: `Bulk update: ${changed.length} of ${items.length} tasks changed (${query})`,
        events,
        projects: [...new Set(items.map((t) => t.project_id))],
      };
    });
  }

  deleteTask(actor: Actor, ref: string): Row {
    return this.engine.run(actor, "task_delete", { id: ref }, { mutates: true }, () => {
      const t = this.mustTask(ref);
      for (const d of this.db.all("task_deps", "SELECT id FROM task_deps WHERE task_id = ? OR blocked_by = ?", t.id, t.id)) this.engine.del("task_deps", d.id);
      for (const c of this.db.all("checklist", "SELECT id FROM checklist WHERE task_id = ?", t.id)) this.engine.del("checklist", c.id);
      for (const c of this.db.all("comments", "SELECT id FROM comments WHERE task_id = ?", t.id)) this.engine.del("comments", c.id);
      this.engine.del("tasks", t.id);
      return { result: { deleted: t.id }, summary: `Deleted ${t.id} ${t.title}`, events: [["task.deleted", this.eventData(t)]], projects: [t.project_id] };
    });
  }

  private insertComment(actor: Actor, taskId: string, body: string): Row {
    if (!body.trim()) throw new KavaloError("Comment is empty.", "bad_request");
    const c = { id: id("cmt"), task_id: taskId, author_id: actor.id, body: body.trim(), created_at: this.engine.now() };
    this.engine.ins("comments", c);
    this.engine.upd("tasks", taskId, { updated_at: c.created_at });
    return c;
  }

  comment(actor: Actor, ref: string, body: string): Row {
    return this.engine.run(actor, "task_comment", { id: ref, body }, { mutates: true }, () => {
      const t = this.mustTask(ref);
      const c = this.insertComment(actor, t.id, body);
      const mentions = [...body.matchAll(/@([\w.-]+)/g)].map((m) => m[1].toLowerCase()).filter((h) => this.member(h));
      return { result: { id: c.id, task: t.id, mentions }, summary: `Commented on ${t.id}`, events: [["comment.added", this.eventData(t, undefined, { comment: c.id, body: c.body, mentions })]], projects: [t.project_id] };
    });
  }

  private addDep(taskId: string, blockerRef: string) {
    const b = this.mustTask(blockerRef);
    if (b.id === taskId) throw new KavaloError("A task cannot block itself.", "bad_request");
    // cycle check: walking up from the blocker must not reach taskId
    const seen = new Set<string>();
    const stack = [b.id];
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === taskId) throw new KavaloError(`${blockerRef} already depends on ${taskId}; that would make a cycle.`, "conflict");
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const d of this.db.all("task_deps", "SELECT blocked_by FROM task_deps WHERE task_id = ?", cur)) stack.push(d.blocked_by);
    }
    if (!this.db.get("task_deps", "SELECT id FROM task_deps WHERE task_id = ? AND blocked_by = ?", taskId, b.id)) {
      this.engine.ins("task_deps", { id: id("dep"), task_id: taskId, blocked_by: b.id });
    }
  }

  link(actor: Actor, ref: string, blockedBy: string, remove = false): Row {
    return this.engine.run(actor, "task_link", { id: ref, blocked_by: blockedBy, remove }, { mutates: true }, () => {
      const t = this.mustTask(ref);
      if (remove) {
        const d = this.db.get("task_deps", "SELECT id FROM task_deps WHERE task_id = ? AND blocked_by = ?", t.id, blockedBy.toUpperCase());
        if (d) this.engine.del("task_deps", d.id);
      } else this.addDep(t.id, blockedBy);
      return { result: this.view(this.task(t.id)!, true), summary: `${t.id} ${remove ? "no longer blocked by" : "blocked by"} ${blockedBy.toUpperCase()}`, events: [["task.updated", this.eventData(t, undefined, { blocked_by: blockedBy, removed: remove })]], projects: [t.project_id] };
    });
  }

  checklist(actor: Actor, ref: string, op: { add?: string[]; check?: string[]; uncheck?: string[]; remove?: string[] }): Row {
    return this.engine.run(actor, "task_checklist", { id: ref, ...op }, { mutates: true }, () => {
      const t = this.mustTask(ref);
      const items = this.db.all("checklist", "SELECT * FROM checklist WHERE task_id = ? ORDER BY position", t.id);
      const find = (ref: string) => {
        const i = items.find((c) => c.id === ref || c.text.toLowerCase() === ref.toLowerCase()) ?? items[Number(ref) - 1];
        if (!i) throw new KavaloError(`No checklist item "${ref}" on ${t.id}.`, "not_found", "Use the item id, its exact text, or its 1-based number.");
        return i;
      };
      let pos = items.length;
      for (const text of op.add ?? []) this.engine.ins("checklist", { id: id("chk"), task_id: t.id, text, done: 0, position: pos++ });
      for (const r of op.check ?? []) this.engine.upd("checklist", find(r).id, { done: 1 });
      for (const r of op.uncheck ?? []) this.engine.upd("checklist", find(r).id, { done: 0 });
      for (const r of op.remove ?? []) this.engine.del("checklist", find(r).id);
      this.engine.upd("tasks", t.id, { updated_at: this.engine.now() });
      const after = this.db.all("checklist", "SELECT * FROM checklist WHERE task_id = ?", t.id);
      return { result: this.view(this.task(t.id)!, true).checklist, summary: `${t.id} checklist ${after.filter((c) => c.done).length}/${after.length}`, events: [["task.updated", this.eventData(t, undefined, { checklist: true })]], projects: [t.project_id] };
    });
  }

  board(actor: Actor, ref?: string): Row {
    return this.engine.run(actor, "board", { project: ref }, { mutates: false }, () => {
      const p = this.mustProject(ref, actor);
      const tasks = this.db.all("tasks", "SELECT * FROM tasks WHERE project_id = ? AND status != 'canceled' ORDER BY position", p.id);
      const columns = ["backlog", "todo", "in_progress", "review", "blocked", "done"].map((s) => ({ status: s, tasks: tasks.filter((t) => t.status === s).map((t) => this.view(t)) }));
      return { result: { project: this.projectSummary(p), columns }, projects: [p.id] };
    });
  }

  // ───────────────────────── sprints ─────────────────────────

  sprints(actor: Actor, ref?: string): Row[] {
    return this.engine.run(actor, "sprint_list", { project: ref }, { mutates: false }, () => {
      const p = this.mustProject(ref, actor);
      return { result: this.db.all("sprints", "SELECT * FROM sprints WHERE project_id = ? ORDER BY start_date", p.id).map((s) => this.sprintSummary(s)), projects: [p.id] };
    });
  }

  sprintSummary(s: Row): Row {
    const tasks = this.db.all("tasks", "SELECT status, estimate FROM tasks WHERE sprint_id = ?", s.id);
    const pts = (f: (t: Row) => boolean) => tasks.filter(f).reduce((a, t) => a + (t.estimate ?? 0), 0);
    const total = pts((t) => t.status !== "canceled");
    const done = pts((t) => t.status === "done");
    return {
      id: s.id, name: s.name, goal: s.goal, status: s.status, start: s.start_date, end: s.end_date,
      tasks: tasks.length, points: total, done_points: done, progress: total ? Math.round((done / total) * 100) : 0,
      days_left: s.status === "active" && s.end_date ? Math.max(0, daysBetween(this.engine.today(), s.end_date)) : null,
      committed_points: s.committed_points, completed_points: s.completed_points,
    };
  }

  createSprint(actor: Actor, input: { project?: string; name?: string; goal?: string; start?: string; end?: string; length_days?: number }): Row {
    return this.engine.run(actor, "sprint_create", input, { mutates: true }, () => {
      const p = this.mustProject(input.project, actor);
      const last = this.db.get("sprints", "SELECT * FROM sprints WHERE project_id = ? ORDER BY end_date DESC LIMIT 1", p.id);
      const count = (this.db.raw.prepare("SELECT count(*) n FROM sprints WHERE project_id = ?").get(p.id) as Row).n;
      const start = this.date(input.start) ?? (last?.end_date ? isoDate(addDays(new Date(last.end_date), 1)) : isoDate(this.engine.today()));
      const end = this.date(input.end) ?? isoDate(addDays(new Date(start!), (input.length_days ?? 14) - 1));
      if (end! < start!) throw new KavaloError("Sprint ends before it starts.", "bad_request");
      const s = { id: id("spr"), project_id: p.id, name: input.name ?? `Sprint ${count + 1}`, goal: input.goal ?? "", start_date: start, end_date: end, status: "planned", committed_points: 0, completed_points: 0, created_at: this.engine.now() };
      this.engine.ins("sprints", s);
      return { result: this.sprintSummary(s), summary: `Created ${s.name} in ${p.key} (${start} → ${end})`, events: [["sprint.created", { project: p.key, sprint: s.name }]], projects: [p.id] };
    });
  }

  /**
   * Adds tasks to a sprint. With auto=true, fills it from the backlog by priority and due date
   * up to the team's capacity, skipping tasks still blocked by open work.
   */
  planSprint(actor: Actor, input: { project?: string; sprint?: string; tasks?: string[]; auto?: boolean; capacity?: number; dry_run?: boolean; default_estimate?: number }): Row {
    return this.engine.run(actor, "sprint_plan", input, { mutates: !input.dry_run }, () => {
      const p = this.mustProject(input.project, actor);
      const s = this.mustSprint(p, input.sprint ?? "next");
      if (s.status === "closed") throw new KavaloError(`${s.name} is closed.`, "conflict");
      const current = this.db.all("tasks", "SELECT * FROM tasks WHERE sprint_id = ?", s.id);
      let used = current.reduce((a, t) => a + (t.estimate ?? 0), 0);
      const humans = this.db.all("members", "SELECT capacity FROM members WHERE kind = 'human'");
      const sprintDays = s.start_date && s.end_date ? daysBetween(s.start_date, s.end_date) + 1 : 14;
      const capacity = input.capacity ?? Math.round(humans.reduce((a, m) => a + m.capacity, 0) * (sprintDays / 14));
      const picked: Row[] = [];
      const skipped: { id: string; reason: string }[] = [];
      if (input.tasks?.length) {
        for (const ref of input.tasks) {
          const t = this.mustTask(ref);
          if (t.project_id !== p.id) skipped.push({ id: t.id, reason: `belongs to another project` });
          else if (["done", "canceled"].includes(t.status)) skipped.push({ id: t.id, reason: `already ${t.status}` });
          else picked.push(t);
        }
      }
      if (input.auto) {
        const candidates = this.db
          .all("tasks", "SELECT * FROM tasks WHERE project_id = ? AND sprint_id IS NULL AND status IN ('backlog','todo','blocked')", p.id)
          .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || (a.due_date ?? "9999").localeCompare(b.due_date ?? "9999") || a.position - b.position);
        for (const t of candidates) {
          if (picked.some((x) => x.id === t.id)) continue;
          if (this.isBlocked(t.id)) {
            skipped.push({ id: t.id, reason: "blocked by open work" });
            continue;
          }
          const est = t.estimate ?? input.default_estimate;
          if (est == null) {
            skipped.push({ id: t.id, reason: "no estimate (set one, or pass default_estimate)" });
            continue;
          }
          if (used + est > capacity) {
            skipped.push({ id: t.id, reason: `over capacity (${used}/${capacity} pts)` });
            continue;
          }
          used += est;
          picked.push({ ...t, estimate: est });
        }
      } else used += picked.reduce((a, t) => a + (t.estimate ?? 0), 0);
      if (!input.dry_run) {
        for (const t of picked) this.engine.upd("tasks", t.id, { sprint_id: s.id, status: t.status === "backlog" ? "todo" : t.status, estimate: t.estimate, updated_at: this.engine.now() });
      }
      return {
        result: { sprint: s.name, dry_run: !!input.dry_run, added: picked.map((t) => ({ id: t.id, title: t.title, estimate: t.estimate, priority: t.priority })), skipped, points: used, capacity, load: capacity ? Math.round((used / capacity) * 100) + "%" : null },
        summary: `${input.dry_run ? "Would plan" : "Planned"} ${picked.length} tasks into ${s.name} (${used}/${capacity} pts)`,
        events: input.dry_run ? [] : [["sprint.planned", { project: p.key, sprint: s.name, added: picked.map((t) => t.id) }]],
        projects: [p.id],
      };
    });
  }

  startSprint(actor: Actor, input: { project?: string; sprint?: string }): Row {
    return this.engine.run(actor, "sprint_start", input, { mutates: true }, () => {
      const p = this.mustProject(input.project, actor);
      const s = this.mustSprint(p, input.sprint ?? "next");
      if (s.status !== "planned") throw new KavaloError(`${s.name} is ${s.status}.`, "conflict");
      const active = this.activeSprint(p.id);
      if (active) throw new KavaloError(`${active.name} is still active in ${p.key}.`, "conflict", "Close it first with sprint_close.");
      const committed = this.db.all("tasks", "SELECT estimate FROM tasks WHERE sprint_id = ?", s.id).reduce((a, t) => a + (t.estimate ?? 0), 0);
      this.engine.upd("sprints", s.id, { status: "active", start_date: isoDate(this.engine.today()) < (s.start_date ?? "") ? s.start_date : isoDate(this.engine.today()), committed_points: committed });
      return { result: this.sprintSummary(this.db.byId("sprints", s.id)!), summary: `Started ${s.name} with ${committed} pts`, events: [["sprint.started", { project: p.key, sprint: s.name, committed }]], projects: [p.id] };
    });
  }

  closeSprint(actor: Actor, input: { project?: string; sprint?: string; carry_over?: "next" | "backlog" }): Row {
    return this.engine.run(actor, "sprint_close", input, { mutates: true }, () => {
      const p = this.mustProject(input.project, actor);
      const s = this.mustSprint(p, input.sprint ?? "current");
      if (s.status === "closed") throw new KavaloError(`${s.name} is already closed.`, "conflict");
      const tasks = this.db.all("tasks", "SELECT * FROM tasks WHERE sprint_id = ?", s.id);
      const done = tasks.filter((t) => t.status === "done");
      const open = tasks.filter((t) => !["done", "canceled"].includes(t.status));
      let target: Row | undefined;
      if ((input.carry_over ?? "next") === "next") target = this.db.get("sprints", "SELECT * FROM sprints WHERE project_id = ? AND status = 'planned' AND id != ? ORDER BY start_date LIMIT 1", p.id, s.id);
      for (const t of open) this.engine.upd("tasks", t.id, { sprint_id: target?.id ?? null, updated_at: this.engine.now() });
      const completed = done.reduce((a, t) => a + (t.estimate ?? 0), 0);
      this.engine.upd("sprints", s.id, { status: "closed", completed_points: completed, end_date: s.end_date ?? isoDate(this.engine.today()) });
      return {
        result: { sprint: s.name, completed_points: completed, committed_points: s.committed_points, done: done.length, carried_over: open.map((t) => t.id), carried_to: target?.name ?? "backlog" },
        summary: `Closed ${s.name}: ${completed}/${s.committed_points} pts, ${open.length} carried to ${target?.name ?? "backlog"}`,
        events: [["sprint.closed", { project: p.key, sprint: s.name, completed, carried: open.length }]],
        projects: [p.id],
      };
    });
  }

  // ───────────────────────── meetings ─────────────────────────

  meetings(actor: Actor, opts: { from?: string; days?: number; member?: string }): Row[] {
    return this.engine.run(actor, "meeting_list", opts, { mutates: false }, () => {
      const from = this.date(opts.from) ?? isoDate(this.engine.today());
      const to = isoDate(addDays(new Date(from!), opts.days ?? 7));
      let rows = this.db.all("meetings", "SELECT * FROM meetings WHERE starts_at >= ? AND starts_at < ? AND status != 'canceled' ORDER BY starts_at", from, to + "T99");
      if (opts.member) {
        const m = this.mustMember(opts.member, actor);
        rows = rows.filter((r) => (r.attendees as string[]).includes(m.id));
      }
      return { result: rows.map((r) => this.meetingView(r)) };
    });
  }

  meetingView(r: Row): Row {
    return {
      id: r.id, title: r.title, starts_at: r.starts_at, duration_min: r.duration_min, status: r.status,
      attendees: (r.attendees as string[]).map((a) => this.db.byId("members", a)).filter(Boolean).map((m) => ({ handle: "@" + m!.handle, name: m!.name })),
      project: r.project_id ? this.db.byId("projects", r.project_id)?.key : null, agenda: r.agenda, notes: r.notes,
    };
  }

  scheduleMeeting(actor: Actor, input: { title: string; at: string; duration_min?: number; attendees?: string[]; project?: string; agenda?: string[]; allow_conflicts?: boolean }): Row {
    return this.engine.run(actor, "meeting_schedule", input, { mutates: true }, () => {
      const startsAt = this.parseDateTime(input.at);
      const dur = input.duration_min ?? 30;
      const attendees = (input.attendees ?? []).map((a) => this.mustMember(a, actor));
      const p = input.project ? this.mustProject(input.project, actor) : undefined;
      const end = new Date(new Date(startsAt).getTime() + dur * 60_000).toISOString();
      const conflicts: Row[] = [];
      for (const m of this.db.all("meetings", "SELECT * FROM meetings WHERE status = 'scheduled' AND starts_at < ? ", end)) {
        const mEnd = new Date(new Date(m.starts_at).getTime() + m.duration_min * 60_000).toISOString();
        if (mEnd <= startsAt) continue;
        const shared = attendees.filter((a) => (m.attendees as string[]).includes(a.id));
        if (shared.length) conflicts.push({ meeting: m.title, at: m.starts_at, people: shared.map((s) => "@" + s.handle) });
      }
      if (conflicts.length && !input.allow_conflicts) {
        throw new KavaloError(
          `Conflicts: ${conflicts.map((c) => `${c.people.join(", ")} in "${c.meeting}" at ${c.at.slice(11, 16)}`).join("; ")}.`,
          "conflict",
          `Free slots that day: ${this.freeSlots(startsAt.slice(0, 10), attendees.map((a) => a.id), dur).slice(0, 4).join(", ") || "none 09:00–18:00"}. Or pass allow_conflicts: true.`,
        );
      }
      const row = { id: id("mtg"), title: input.title, starts_at: startsAt, duration_min: dur, attendees: attendees.map((a) => a.id), project_id: p?.id ?? null, status: "scheduled", agenda: input.agenda ?? [], notes: "", created_at: this.engine.now() };
      this.engine.ins("meetings", row);
      return { result: { ...this.meetingView(row), conflicts }, summary: `Scheduled "${row.title}" ${startsAt.slice(0, 16).replace("T", " ")}`, events: [["meeting.scheduled", { id: row.id, title: row.title, at: startsAt }]], projects: p ? [p.id] : [] };
    });
  }

  updateMeeting(actor: Actor, ref: string, patch: { title?: string; at?: string; duration_min?: number; status?: string; notes?: string; agenda?: string[]; add_attendees?: string[] }): Row {
    return this.engine.run(actor, "meeting_update", { id: ref, ...patch }, { mutates: true }, () => {
      const m = this.db.byId("meetings", ref);
      if (!m) throw new KavaloError(`No meeting ${ref}.`, "not_found");
      if (patch.status && !["scheduled", "done", "canceled"].includes(patch.status)) throw new KavaloError("status: scheduled, done or canceled.", "bad_request");
      const attendees = [...new Set([...(m.attendees as string[]), ...(patch.add_attendees ?? []).map((a) => this.mustMember(a, actor).id)])];
      this.engine.upd("meetings", m.id, { title: patch.title, starts_at: patch.at ? this.parseDateTime(patch.at) : undefined, duration_min: patch.duration_min, status: patch.status, notes: patch.notes, agenda: patch.agenda, attendees });
      return { result: this.meetingView(this.db.byId("meetings", m.id)!), summary: `Updated meeting "${m.title}"`, events: [["meeting.updated", { id: m.id }]] };
    });
  }

  private parseDateTime(s: string): string {
    const m = s.trim().match(/^(.*?)(?:[ T](\d{1,2}):(\d{2})(?::\d{2})?(?:\.\d+)?Z?)?$/);
    const day = m?.[1] ? this.date(m[1]) : isoDate(this.engine.today());
    if (!day) throw new KavaloError(`Cannot read time "${s}".`, "bad_request", 'Use "2026-01-12 10:30", "tomorrow 14:00" or "fri 09:30" (UTC).');
    const hh = m?.[2] ? m[2].padStart(2, "0") : "09";
    const mm = m?.[3] ?? "00";
    return `${day}T${hh}:${mm}:00.000Z`;
  }

  freeSlots(day: string, memberIds: string[], durationMin: number): string[] {
    const busy = this.db
      .all("meetings", "SELECT * FROM meetings WHERE status = 'scheduled' AND substr(starts_at,1,10) = ?", day)
      .filter((m) => (m.attendees as string[]).some((a) => memberIds.includes(a)))
      .map((m) => {
        const d = new Date(m.starts_at);
        const s = d.getUTCHours() * 60 + d.getUTCMinutes();
        return [s, s + m.duration_min] as [number, number];
      });
    const out: string[] = [];
    for (let t = 9 * 60; t + durationMin <= 18 * 60; t += 30) {
      if (busy.every(([s, e]) => t + durationMin <= s || t >= e)) out.push(`${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`);
    }
    return out;
  }

  // ───────────────────────── canvas (screens + components) ─────────────────────────

  screens(actor: Actor, ref?: string): Row[] {
    return this.engine.run(actor, "canvas_list", { project: ref }, { mutates: false }, () => {
      const p = ref ? this.mustProject(ref, actor) : undefined;
      const rows = p ? this.db.all("screens", "SELECT * FROM screens WHERE project_id = ? ORDER BY name", p.id) : this.db.all("screens", "SELECT * FROM screens ORDER BY name");
      return { result: rows.map((s) => ({ id: s.id, name: s.name, project: this.db.byId("projects", s.project_id)?.key, components: countComponents(s.components), linked_tasks: s.linked_tasks, version: s.version, updated_at: s.updated_at })) };
    });
  }

  screen(actor: Actor, ref: string): Row {
    return this.engine.run(actor, "canvas_get", { screen: ref }, { mutates: false }, () => {
      const s = this.mustScreen(ref);
      return { result: { ...s, project: this.db.byId("projects", s.project_id)?.key }, projects: [s.project_id] };
    });
  }

  private mustScreen(ref: string): Row {
    const s = this.db.get("screens", "SELECT * FROM screens WHERE id = ? OR lower(name) = ?", ref, ref.toLowerCase());
    if (!s) throw new KavaloError(`No screen "${ref}".`, "not_found", "List screens with canvas_list.");
    return s;
  }

  upsertScreen(actor: Actor, input: { project?: string; screen?: string; name?: string; description?: string; components?: Component[]; link_tasks?: string[] }): Row {
    return this.engine.run(actor, "canvas_upsert_screen", input, { mutates: true }, () => {
      const comps = input.components ? normalizeComponents(input.components) : undefined;
      for (const t of input.link_tasks ?? []) this.mustTask(t);
      const linked = (input.link_tasks ?? []).map((t) => t.toUpperCase());
      if (input.screen) {
        const s = this.mustScreen(input.screen);
        this.engine.upd("screens", s.id, {
          name: input.name, description: input.description, components: comps,
          linked_tasks: [...new Set([...(s.linked_tasks as string[]), ...linked])], version: s.version + 1, updated_at: this.engine.now(),
        });
        const after = this.db.byId("screens", s.id)!;
        return { result: { ...after, check: checkComponents(after.components) }, summary: `Updated screen ${after.name} v${after.version}`, events: [["screen.updated", { id: s.id, name: after.name, version: after.version }]], projects: [s.project_id] };
      }
      const p = this.mustProject(input.project, actor);
      if (!input.name) throw new KavaloError("A new screen needs a name.", "bad_request");
      const s = { id: id("scr"), project_id: p.id, name: input.name, description: input.description ?? "", components: comps ?? [], linked_tasks: linked, version: 1, updated_at: this.engine.now(), created_at: this.engine.now() };
      this.engine.ins("screens", s);
      return { result: { ...s, check: checkComponents(s.components) }, summary: `Created screen ${s.name} in ${p.key}`, events: [["screen.created", { id: s.id, name: s.name, project: p.key }]], projects: [p.id] };
    });
  }

  /** Edit one component by id: add a child, patch props/states, or remove it. */
  editComponent(actor: Actor, input: { screen: string; op: "add" | "update" | "remove"; component_id?: string; parent_id?: string; component?: Partial<Component> }): Row {
    return this.engine.run(actor, "canvas_edit_component", input, { mutates: true }, () => {
      const s = this.mustScreen(input.screen);
      const tree = structuredClone(s.components) as Component[];
      const find = (list: Component[], cid: string): { node: Component; parent: Component[] } | null => {
        for (const c of list) {
          if (c.id === cid) return { node: c, parent: list };
          const r = c.children ? find(c.children, cid) : null;
          if (r) return r;
        }
        return null;
      };
      let summary = "";
      if (input.op === "add") {
        if (!input.component?.type) throw new KavaloError("component.type is required to add.", "bad_request", `Types: ${COMPONENT_TYPES.join(", ")}`);
        const [node] = normalizeComponents([input.component as Component]);
        if (input.parent_id) {
          const p = find(tree, input.parent_id);
          if (!p) throw new KavaloError(`No component ${input.parent_id} on ${s.name}.`, "not_found");
          (p.node.children ??= []).push(node);
        } else tree.push(node);
        summary = `Added ${node.type} "${node.name}" (${node.id}) to ${s.name}`;
      } else {
        if (!input.component_id) throw new KavaloError("component_id is required.", "bad_request");
        const hit = find(tree, input.component_id);
        if (!hit) throw new KavaloError(`No component ${input.component_id} on ${s.name}.`, "not_found");
        if (input.op === "remove") {
          hit.parent.splice(hit.parent.indexOf(hit.node), 1);
          summary = `Removed ${hit.node.type} "${hit.node.name}" from ${s.name}`;
        } else {
          const c = input.component ?? {};
          if (c.name) hit.node.name = c.name;
          if (c.type) hit.node.type = c.type;
          if (c.props) hit.node.props = { ...(hit.node.props ?? {}), ...c.props };
          if (c.states) hit.node.states = [...new Set(c.states)];
          summary = `Updated ${hit.node.type} "${hit.node.name}" on ${s.name}`;
        }
      }
      this.engine.upd("screens", s.id, { components: tree, version: s.version + 1, updated_at: this.engine.now() });
      return { result: { screen: s.name, version: s.version + 1, components: tree, check: checkComponents(tree) }, summary, events: [["screen.updated", { id: s.id, name: s.name, version: s.version + 1 }]], projects: [s.project_id] };
    });
  }

  checkScreen(actor: Actor, ref: string, createTasks = false): Row {
    return this.engine.run(actor, "canvas_check", { screen: ref, createTasks }, { mutates: createTasks }, () => {
      const s = this.mustScreen(ref);
      const issues = checkComponents(s.components);
      const created: string[] = [];
      if (createTasks && issues.length) {
        const p = this.db.byId("projects", s.project_id)!;
        const t = this.insertTask(actor, p, {
          title: `Fix ${issues.length} canvas issue${issues.length > 1 ? "s" : ""} on ${s.name}`,
          description: issues.map((i) => `- [${i.severity}] ${i.component}: ${i.message}`).join("\n"),
          labels: ["design", "canvas-check"], priority: issues.some((i) => i.severity === "error") ? "high" : "medium", estimate: Math.min(8, Math.ceil(issues.length / 2)),
        });
        created.push(t.id);
        const linked = [...new Set([...(s.linked_tasks as string[]), t.id])];
        this.engine.upd("screens", s.id, { linked_tasks: linked });
      }
      return {
        result: { screen: s.name, ok: issues.length === 0, issues, created_tasks: created },
        summary: `Checked ${s.name}: ${issues.length} issue(s)${created.length ? `, created ${created[0]}` : ""}`,
        events: created.length ? [["task.created", { task: created[0], project: this.db.byId("projects", s.project_id)?.key }]] : [],
        projects: [s.project_id],
      };
    });
  }

  // ───────────────────────── automations, views, webhooks ─────────────────────────

  automations(actor: Actor): Row[] {
    return this.engine.run(actor, "automation_list", {}, { mutates: false }, () => ({ result: this.db.all("automations", "SELECT * FROM automations ORDER BY created_at") }));
  }

  createAutomation(actor: Actor, input: { name: string; trigger: { event: string; to?: string; project?: string; label?: string; priority?: string }; action: { type: string; value?: string } }): Row {
    return this.engine.run(actor, "automation_create", input, { mutates: true }, () => {
      const events = ["task.created", "task.moved", "task.updated", "comment.added", "sprint.started", "sprint.closed"];
      if (!events.includes(input.trigger.event)) throw new KavaloError(`Trigger event must be one of ${events.join(", ")}.`, "bad_request");
      const types = ["add_label", "remove_label", "assign", "set_priority", "move_to", "comment", "notify"];
      if (!types.includes(input.action.type)) throw new KavaloError(`Action type must be one of ${types.join(", ")}.`, "bad_request");
      if (input.action.type !== "notify" && !input.action.value) throw new KavaloError(`Action ${input.action.type} needs a value.`, "bad_request");
      if (input.trigger.to) this.status(input.trigger.to);
      if (input.action.type === "move_to") this.status(input.action.value);
      if (input.action.type === "assign") this.mustMember(input.action.value!, actor);
      if (input.action.type === "set_priority") this.priority(input.action.value);
      const row = { id: id("aut"), name: input.name, trigger: input.trigger, action: input.action, active: 1, runs: 0, created_at: this.engine.now() };
      this.engine.ins("automations", row);
      return { result: row, summary: `Created automation "${row.name}"`, events: [["automation.created", { id: row.id, name: row.name }]] };
    });
  }

  toggleAutomation(actor: Actor, ref: string, active: boolean): Row {
    return this.engine.run(actor, "automation_toggle", { id: ref, active }, { mutates: true }, () => {
      const a = this.db.get("automations", "SELECT * FROM automations WHERE id = ? OR lower(name) = ?", ref, ref.toLowerCase());
      if (!a) throw new KavaloError(`No automation "${ref}".`, "not_found");
      this.engine.upd("automations", a.id, { active: active ? 1 : 0 });
      return { result: { ...a, active }, summary: `${active ? "Enabled" : "Paused"} automation "${a.name}"` };
    });
  }

  private applyAutomation(rule: Row, data: Record<string, unknown>) {
    const taskId = data.task as string | undefined;
    if (!taskId || !this.task(taskId)) return;
    const bot: Actor = { id: "automation", name: `Automation · ${rule.name}`, handle: "automation", kind: "automation", via: "automation", scopes: ["read", "write"], projects: null };
    const a = rule.action as { type: string; value?: string };
    switch (a.type) {
      case "add_label": this.updateTask(bot, taskId, { add_labels: [a.value!] }); break;
      case "remove_label": this.updateTask(bot, taskId, { remove_labels: [a.value!] }); break;
      case "assign": this.updateTask(bot, taskId, { assignee: a.value! }); break;
      case "set_priority": this.updateTask(bot, taskId, { priority: a.value! }); break;
      case "move_to": this.moveTask(bot, taskId, a.value!); break;
      case "comment": this.comment(bot, taskId, a.value!.replace("{task}", taskId).replace("{title}", String(data.title ?? ""))); break;
      case "notify": this.engine.emit("automation.notify", { rule: rule.name, task: taskId, message: a.value ?? null, ...data }); break;
    }
  }

  saveView(actor: Actor, name: string, query: string): Row {
    return this.engine.run(actor, "view_save", { name, query }, { mutates: true }, () => {
      parseQuery(query);
      const ex = this.db.get("views", "SELECT * FROM views WHERE lower(name) = ?", name.toLowerCase());
      if (ex) this.engine.upd("views", ex.id, { query });
      else this.engine.ins("views", { id: id("viw"), name, query, created_at: this.engine.now() });
      return { result: { name, query }, summary: `Saved view "${name}"` };
    });
  }

  views(actor: Actor): Row[] {
    return this.engine.run(actor, "view_list", {}, { mutates: false }, () => ({ result: this.db.all("views", "SELECT name, query FROM views ORDER BY name") }));
  }

  runView(actor: Actor, name: string): Row {
    const v = this.db.get("views", "SELECT * FROM views WHERE lower(name) = ?", name.toLowerCase());
    if (!v) throw new KavaloError(`No saved view "${name}".`, "not_found", "Save one with view_save.");
    return { view: v.name, ...this.search(actor, v.query) };
  }

  webhooks(actor: Actor): Row[] {
    return this.engine.run(actor, "webhook_list", {}, { mutates: false, scope: "admin" }, () => {
      const rows = this.db.all("webhooks", "SELECT * FROM webhooks ORDER BY created_at");
      return {
        result: rows.map((w) => {
          const recent = this.db.all("webhook_deliveries", "SELECT event, attempt, status_code, ok, error, at FROM webhook_deliveries WHERE webhook_id = ? ORDER BY at DESC LIMIT 5", w.id);
          return { id: w.id, url: w.url, events: w.events, active: !!w.active, secret_hint: w.secret.slice(0, 6) + "…", recent_deliveries: recent };
        }),
      };
    });
  }

  createWebhook(actor: Actor, input: { url: string; events?: string[] }): Row {
    return this.engine.run(actor, "webhook_create", { url: input.url, events: input.events }, { mutates: true, scope: "admin" }, () => {
      let u: URL;
      try {
        u = new URL(input.url);
      } catch {
        throw new KavaloError("That is not a URL.", "bad_request");
      }
      if (!["http:", "https:"].includes(u.protocol)) throw new KavaloError("Webhooks must be http(s).", "bad_request");
      checkWebhookUrl(u);
      if (hostedMode() && (this.db.get("webhooks", "SELECT count(*) n FROM webhooks") as { n: number }).n >= 10) throw new KavaloError("A workspace can have up to 10 webhooks. Remove one first.", "bad_request");
      const secret = `whsec_${randomBytes(18).toString("base64url")}`;
      const row = { id: id("whk"), url: u.toString(), events: input.events?.length ? input.events : ["*"], secret, active: 1, created_at: this.engine.now() };
      this.engine.ins("webhooks", row);
      return { result: { id: row.id, url: row.url, events: row.events, secret, verify: "HMAC-SHA256 of the raw body with this secret, hex, sent as X-Kavalo-Signature: sha256=<hex>" }, summary: `Added webhook ${u.host}` };
    });
  }

  deleteWebhook(actor: Actor, ref: string): Row {
    return this.engine.run(actor, "webhook_delete", { id: ref }, { mutates: true, scope: "admin" }, () => {
      const w = this.db.byId("webhooks", ref);
      if (!w) throw new KavaloError(`No webhook ${ref}.`, "not_found");
      this.engine.del("webhooks", w.id);
      return { result: { deleted: w.id }, summary: `Removed webhook ${new URL(w.url).host}` };
    });
  }

  async testWebhook(actor: Actor, ref: string): Promise<Row> {
    const w = this.engine.run(actor, "webhook_test", { id: ref }, { mutates: false, scope: "admin" }, () => {
      const w = this.db.byId("webhooks", ref);
      if (!w) throw new KavaloError(`No webhook ${ref}.`, "not_found");
      return { result: w };
    });
    await this.engine.sendWebhook(w, { type: "ping", at: this.engine.now(), data: { message: "Hello from Kavalo" } }, 1);
    return this.db.all("webhook_deliveries", "SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY at DESC LIMIT 1", w.id)[0];
  }

  // ───────────────────────── activity ─────────────────────────

  activity(actor: Actor, opts: { limit?: number; tool?: string; actor?: string; since?: string; task?: string }): Row[] {
    return this.engine.run(actor, "activity_feed", opts, { mutates: false }, () => {
      const where: string[] = ["tool NOT IN ('activity_feed')"];
      const params: any[] = [];
      if (opts.tool) where.push("tool = ?"), params.push(opts.tool);
      if (opts.actor) {
        const m = this.member(opts.actor, actor);
        where.push("actor_id = ?"), params.push(m?.id ?? opts.actor);
      }
      if (opts.since) where.push("at >= ?"), params.push(this.date(opts.since));
      if (opts.task) where.push("args LIKE ?"), params.push(`%${opts.task.toUpperCase()}%`);
      const rows = this.db.all("audit", `SELECT * FROM audit WHERE ${where.join(" AND ")} ORDER BY at DESC, rowid DESC LIMIT ?`, ...params, Math.min(opts.limit ?? 30, 200));
      return { result: rows.map((r) => ({ id: r.id, at: r.at, actor: r.actor_name, kind: r.actor_kind, via: r.via, tool: r.tool, outcome: r.outcome, summary: r.summary, error: r.error, undoable: !!r.undo && !r.undone, undone: !!r.undone, ms: r.duration_ms })) };
    });
  }

  // ───────────────────────── import / export ─────────────────────────

  exportAll(): Row {
    const tables = ["members", "projects", "sprints", "tasks", "task_deps", "checklist", "comments", "meetings", "screens", "automations", "views"];
    const out: Row = { format: "kavalo-export", version: 1, exported_at: this.engine.now() };
    for (const t of tables) out[t] = this.db.all(t, `SELECT * FROM ${t}`);
    return out;
  }

  importAll(actor: Actor, data: Row, mode: "merge" | "replace" = "merge"): Row {
    if (data?.format !== "kavalo-export") throw new KavaloError("Not a Kavalo export file.", "bad_request");
    return this.engine.run(actor, "workspace_import", { mode }, { mutates: true, scope: "admin" }, () => {
      const tables = ["members", "projects", "sprints", "tasks", "task_deps", "checklist", "comments", "meetings", "screens", "automations", "views"];
      const counts: Row = {};
      if (mode === "replace") for (const t of [...tables].reverse()) for (const r of this.db.all(t, `SELECT id FROM ${t}`)) if (!(t === "members" && r.id === this.engine.owner().id)) this.engine.del(t, r.id);
      for (const t of tables) {
        let n = 0;
        const cols = (this.db.all("_", `PRAGMA table_info(${t})`) as Row[]).map((c) => String(c.name));
        const rows = Array.isArray(data[t]) ? (data[t] as Row[]) : [];
        for (const r of rows) {
          if (!r || typeof r !== "object" || typeof r.id !== "string") continue;
          if (this.db.byId(t, r.id)) continue;
          if (t === "members" && this.db.get("members", "SELECT id FROM members WHERE handle = ?", r.handle)) continue;
          if (t === "projects" && this.project(r.key)) continue;
          const clean: Row = {};
          for (const c of cols) if (c in r) clean[c] = r[c];
          this.engine.ins(t, clean);
          n++;
        }
        counts[t] = n;
      }
      return { result: { mode, imported: counts }, summary: `Imported workspace (${mode})`, events: [["workspace.imported", { mode }]] };
    });
  }
}

const TEMPLATES: Record<string, [string, string[], number][]> = {
  "mobile-app": [
    ["Set up navigation shell", ["mobile", "setup"], 3], ["Sign-in and session handling", ["auth"], 5], ["Push notification opt-in", ["mobile"], 3],
    ["Offline cache for lists", ["mobile", "perf"], 5], ["App store screenshots", ["launch"], 2], ["Crash reporting", ["ops"], 2],
  ],
  "design-system": [
    ["Color and type tokens", ["tokens"], 3], ["Button with all states", ["components"], 3], ["Input + validation states", ["components"], 5],
    ["Card and list patterns", ["components"], 3], ["Docs site for components", ["docs"], 5], ["Accessibility audit", ["a11y"], 3],
  ],
  "website": [
    ["Information architecture", ["planning"], 2], ["Homepage hero + CTA", ["web"], 3], ["Pricing page", ["web"], 3],
    ["SEO metadata and OG images", ["seo"], 2], ["Analytics events", ["telemetry"], 2], ["Launch checklist", ["launch"], 1],
  ],
  api: [
    ["Auth tokens and scopes", ["auth", "api"], 5], ["Rate limiting", ["api", "ops"], 3], ["Webhooks with signatures", ["api"], 5],
    ["OpenAPI reference", ["docs"], 3], ["Error format and codes", ["api"], 2], ["Load test", ["perf"], 3],
  ],
};

export const PROJECT_TEMPLATES = Object.keys(TEMPLATES);

function normalizeComponents(list: Component[], depth = 0): Component[] {
  if (depth > 12) throw new KavaloError("Component tree is nested deeper than 12 levels.", "bad_request");
  return list.map((c) => {
    if (!c.type) throw new KavaloError("Every component needs a type.", "bad_request", `Types: ${COMPONENT_TYPES.join(", ")}`);
    const type = c.type.toLowerCase();
    return {
      id: c.id ?? id("cmp"),
      type,
      name: c.name ?? type,
      props: c.props ?? {},
      states: [...new Set(c.states ?? ["default"])],
      ...(c.children?.length ? { children: normalizeComponents(c.children, depth + 1) } : {}),
    };
  });
}

function countComponents(list: Component[]): number {
  return list.reduce((a, c) => a + 1 + countComponents(c.children ?? []), 0);
}

export interface CanvasIssue {
  component: string;
  id: string;
  severity: "error" | "warning" | "info";
  rule: string;
  message: string;
}

/** Detect step of "Detect → Draft → Sync": missing states, accessibility and structure problems. */
export function checkComponents(list: Component[], path = ""): CanvasIssue[] {
  const issues: CanvasIssue[] = [];
  for (const c of list) {
    const label = `${path}${c.name}`;
    const states = c.states ?? [];
    const need = REQUIRED_STATES[c.type] ?? [];
    const missing = need.filter((s) => !states.includes(s));
    if (missing.length) issues.push({ component: label, id: c.id, severity: c.type === "button" || c.type === "input" ? "error" : "warning", rule: "states", message: `${c.type} is missing state(s): ${missing.join(", ")}` });
    const p = c.props ?? {};
    if (["button", "link"].includes(c.type) && !p.label && !p.text && !p.aria_label) issues.push({ component: label, id: c.id, severity: "error", rule: "a11y-label", message: `${c.type} has no visible label or aria_label` });
    if (c.type === "image" && p.alt === undefined) issues.push({ component: label, id: c.id, severity: "error", rule: "a11y-alt", message: "image has no alt text (use alt: \"\" for decorative)" });
    if (c.type === "input" && !p.label && !p.aria_label) issues.push({ component: label, id: c.id, severity: "error", rule: "a11y-label", message: "input has no label" });
    if (c.type === "icon" && p.interactive && !p.aria_label) issues.push({ component: label, id: c.id, severity: "warning", rule: "a11y-label", message: "interactive icon has no aria_label" });
    if (["frame", "stack", "grid", "card", "list", "nav", "tabs", "modal"].includes(c.type) && !(c.children?.length) && c.type !== "list") issues.push({ component: label, id: c.id, severity: "info", rule: "empty-container", message: `${c.type} has no children` });
    if (typeof p.contrast === "number" && p.contrast < 4.5) issues.push({ component: label, id: c.id, severity: "warning", rule: "contrast", message: `text contrast ${p.contrast}:1 is below 4.5:1` });
    if (c.children) issues.push(...checkComponents(c.children, `${label} › `));
  }
  return issues;
}

export { OPEN_STATUSES };
