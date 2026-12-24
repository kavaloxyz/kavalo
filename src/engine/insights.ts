import type { Row } from "./db.js";
import type { Actor } from "./engine.js";
import type { Workspace } from "./workspace.js";
import { KavaloError, addDays, daysBetween, isoDate } from "./util.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export interface Risk {
  severity: "high" | "medium" | "low";
  kind: string;
  task?: string;
  member?: string;
  message: string;
  suggestion: string;
}

export class Insights {
  constructor(readonly ws: Workspace) {}

  private get e() {
    return this.ws.engine;
  }
  private get db() {
    return this.ws.db;
  }

  private tasksFor(actor: Actor, projectRef?: string): Row[] {
    let rows = projectRef
      ? this.db.all("tasks", "SELECT * FROM tasks WHERE project_id = ?", this.ws.mustProject(projectRef, actor).id)
      : this.db.all("tasks", "SELECT * FROM tasks");
    if (actor.projects) rows = rows.filter((t) => actor.projects!.includes(t.project_id));
    return rows;
  }

  /** The dashboard's numbers in one call: what an agent should read first. */
  overview(actor: Actor): Row {
    return this.e.run(actor, "workspace_overview", {}, { mutates: false }, () => {
      const today = this.e.today();
      const tasks = this.tasksFor(actor);
      const monthStart = isoDate(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)));
      const lastMonthStart = isoDate(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)));
      const doneThisMonth = tasks.filter((t) => t.completed_at && t.completed_at >= monthStart).length;
      const doneLastMonth = tasks.filter((t) => t.completed_at && t.completed_at >= lastMonthStart && t.completed_at < monthStart).length;
      const projects = this.ws.projects(actor);
      const sprints = this.db.all("sprints", "SELECT * FROM sprints WHERE status = 'active'").filter((s) => !actor.projects || actor.projects.includes(s.project_id));
      const closed = this.db.all("sprints", "SELECT * FROM sprints WHERE status = 'closed' ORDER BY end_date DESC LIMIT 6");
      const velocity = closed.length ? Math.round((closed.reduce((a, s) => a + (s.committed_points ? s.completed_points / s.committed_points : 0), 0) / closed.length) * 100) : null;
      const todayIso = isoDate(today);
      const me = this.db.byId("members", actor.id);
      const meetings = this.db.all("meetings", "SELECT * FROM meetings WHERE status = 'scheduled' AND starts_at >= ? ORDER BY starts_at LIMIT 5", todayIso).map((m) => this.ws.meetingView(m));
      const risks = this.risks(tasks);
      return {
        result: {
          greeting: `${greet(this.e.clock())}, ${me?.name ?? actor.name}`,
          today: todayIso,
          tasks_completed: { this_month: doneThisMonth, last_month: doneLastMonth, change: doneLastMonth ? Math.round(((doneThisMonth - doneLastMonth) / doneLastMonth) * 100) + "%" : null },
          open_tasks: tasks.filter((t) => ["todo", "in_progress", "review", "blocked"].includes(t.status)).length,
          in_review: tasks.filter((t) => t.status === "review").length,
          overdue: tasks.filter((t) => t.due_date && t.due_date < todayIso && !["done", "canceled"].includes(t.status)).length,
          blocked: risks.filter((r) => r.kind === "blocked").length,
          active_projects: projects.length,
          team_velocity: velocity != null ? velocity + "%" : null,
          active_sprints: sprints.map((s) => ({ project: this.db.byId("projects", s.project_id)?.key, ...this.ws.sprintSummary(s) })),
          projects: projects.map((p) => ({ key: p.key, name: p.name, progress: p.progress, active_sprint: p.active_sprint, locked: p.locked })),
          upcoming_meetings: meetings,
          pending_approvals: this.e.approvals("pending").length,
          top_risks: risks.slice(0, 5),
        },
      };
    });
  }

  productivityTrend(actor: Actor, opts: { months?: number; project?: string }): Row {
    return this.e.run(actor, "productivity_trend", opts, { mutates: false }, () => {
      const n = Math.min(Math.max(opts.months ?? 11, 1), 24);
      const tasks = this.tasksFor(actor, opts.project);
      const today = this.e.today();
      const series = [];
      for (let i = n - 1; i >= 0; i--) {
        const start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - i, 1));
        const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
        const s = isoDate(start), e = isoDate(end);
        const completed = tasks.filter((t) => t.completed_at && t.completed_at.slice(0, 10) >= s && t.completed_at.slice(0, 10) < e);
        const planned = tasks.filter((t) => t.due_date && t.due_date >= s && t.due_date < e);
        series.push({
          month: `${MONTHS[start.getUTCMonth()]} ${start.getUTCFullYear()}`, label: MONTHS[start.getUTCMonth()],
          completed: completed.length, planned: planned.length,
          completed_points: completed.reduce((a, t) => a + (t.estimate ?? 0), 0),
          on_time: completed.filter((t) => !t.due_date || t.completed_at.slice(0, 10) <= t.due_date).length,
        });
      }
      const done = series.reduce((a, s) => a + s.completed, 0);
      const onTime = series.reduce((a, s) => a + s.on_time, 0);
      return { result: { series, total_completed: done, on_time_rate: done ? Math.round((onTime / done) * 1000) / 10 + "%" : null } };
    });
  }

  sprintReport(actor: Actor, opts: { project?: string; sprint?: string }): Row {
    return this.e.run(actor, "sprint_report", opts, { mutates: false }, () => {
      const p = this.ws.mustProject(opts.project, actor);
      const s = this.ws.mustSprint(p, opts.sprint ?? "current");
      const tasks = this.db.all("tasks", "SELECT * FROM tasks WHERE sprint_id = ?", s.id);
      const total = tasks.filter((t) => t.status !== "canceled").reduce((a, t) => a + (t.estimate ?? 0), 0);
      const start = s.start_date ?? isoDate(this.e.today());
      const end = s.end_date ?? isoDate(addDays(new Date(start), 13));
      const days = daysBetween(start, end) + 1;
      const todayIso = isoDate(this.e.today());
      const burndown = [];
      for (let i = 0; i < days; i++) {
        const day = isoDate(addDays(new Date(start), i));
        const ideal = Math.round((total - (total * i) / Math.max(days - 1, 1)) * 10) / 10;
        const remaining = day > todayIso ? null : total - tasks.filter((t) => t.status === "done" && t.completed_at && t.completed_at.slice(0, 10) <= day).reduce((a, t) => a + (t.estimate ?? 0), 0);
        burndown.push({ day, ideal, remaining });
      }
      const done = tasks.filter((t) => t.status === "done");
      const donePts = done.reduce((a, t) => a + (t.estimate ?? 0), 0);
      const elapsed = Math.min(days, Math.max(0, daysBetween(start, todayIso) + 1));
      const expected = total * (elapsed / days);
      const closed = this.db.all("sprints", "SELECT * FROM sprints WHERE project_id = ? AND status = 'closed' ORDER BY end_date DESC LIMIT 3", p.id);
      const avgVelocity = closed.length ? Math.round(closed.reduce((a, c) => a + c.completed_points, 0) / closed.length) : null;
      const cycle = done.filter((t) => t.started_at && t.completed_at).map((t) => (new Date(t.completed_at).getTime() - new Date(t.started_at).getTime()) / 86_400_000);
      const byStatus: Row = {};
      for (const t of tasks) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
      const pace = s.status !== "active" ? null : donePts >= expected ? "on track" : donePts >= expected * 0.75 ? "slightly behind" : "behind";
      return {
        result: {
          project: p.key, sprint: s.name, goal: s.goal, status: s.status, start, end, days, day: elapsed,
          points: { total, done: donePts, remaining: total - donePts, committed: s.committed_points, scope_change: s.committed_points ? total - s.committed_points : null },
          progress: total ? Math.round((donePts / total) * 100) : 0, pace,
          by_status: byStatus, avg_velocity_last_3: avgVelocity,
          avg_cycle_days: cycle.length ? Math.round((cycle.reduce((a, b) => a + b, 0) / cycle.length) * 10) / 10 : null,
          burndown,
          at_risk: this.risks(tasks).slice(0, 8),
        },
        projects: [p.id],
      };
    });
  }

  teamLoad(actor: Actor, opts: { project?: string }): Row {
    return this.e.run(actor, "team_load", opts, { mutates: false }, () => {
      const tasks = this.tasksFor(actor, opts.project).filter((t) => ["todo", "in_progress", "review", "blocked"].includes(t.status));
      const members = this.db.all("members", "SELECT * FROM members WHERE kind = 'human' OR id IN (SELECT DISTINCT assignee_id FROM tasks WHERE assignee_id IS NOT NULL)");
      const rows = members.map((m) => {
        const mine = tasks.filter((t) => t.assignee_id === m.id);
        const pts = mine.reduce((a, t) => a + (t.estimate ?? 0), 0);
        const load = m.capacity ? Math.round((pts / m.capacity) * 100) : null;
        return { member: "@" + m.handle, name: m.name, kind: m.kind, open_tasks: mine.length, in_progress: mine.filter((t) => t.status === "in_progress").length, points: pts, capacity: m.capacity, load: load != null ? load + "%" : null, state: load == null ? "n/a" : load > 110 ? "overloaded" : load < 50 ? "has room" : "ok" };
      });
      const unassigned = tasks.filter((t) => !t.assignee_id);
      return { result: { members: rows.sort((a, b) => b.points - a.points), unassigned: unassigned.length, unassigned_points: unassigned.reduce((a, t) => a + (t.estimate ?? 0), 0) } };
    });
  }

  /** Deterministic risk scan used by flag_risks, the overview and sprint reports. */
  risks(tasks: Row[]): Risk[] {
    const out: Risk[] = [];
    const todayIso = isoDate(this.e.today());
    const soon = isoDate(addDays(this.e.today(), 3));
    const open = tasks.filter((t) => !["done", "canceled"].includes(t.status));
    for (const t of open) {
      const blockers = this.db.all("tasks", "SELECT b.id, b.status FROM task_deps d JOIN tasks b ON b.id = d.blocked_by WHERE d.task_id = ? AND b.status NOT IN ('done','canceled')", t.id);
      if (t.status === "blocked" || blockers.length) {
        out.push({ severity: t.priority === "urgent" || t.priority === "high" ? "high" : "medium", kind: "blocked", task: t.id, message: `${t.id} "${t.title}" is blocked${blockers.length ? ` by ${blockers.map((b) => b.id).join(", ")}` : ""}`, suggestion: blockers.length ? `Unblock ${blockers[0].id} first or split the work.` : "Comment what it is waiting on, or move it back to todo." });
      }
      if (t.due_date && t.due_date < todayIso) {
        out.push({ severity: "high", kind: "overdue", task: t.id, message: `${t.id} "${t.title}" was due ${t.due_date} (${-daysBetween(todayIso, t.due_date)}d ago)`, suggestion: "Re-plan the due date or cut scope." });
      } else if (t.due_date && t.due_date <= soon && ["backlog", "todo"].includes(t.status)) {
        out.push({ severity: "medium", kind: "due_soon_not_started", task: t.id, message: `${t.id} is due ${t.due_date} and not started`, suggestion: "Start it now or move the date." });
      }
      if (["in_progress", "review"].includes(t.status)) {
        const idle = (this.e.clock().getTime() - new Date(t.updated_at).getTime()) / 86_400_000;
        if (idle > 5) out.push({ severity: t.status === "review" ? "medium" : "low", kind: t.status === "review" ? "review_waiting" : "stale", task: t.id, message: `${t.id} has sat in ${t.status} for ${Math.floor(idle)} days`, suggestion: t.status === "review" ? "Ask a reviewer or schedule a design review." : "Check in with the assignee." });
      }
      if (!t.assignee_id && ["urgent", "high"].includes(t.priority) && t.status !== "backlog") {
        out.push({ severity: "medium", kind: "unassigned_priority", task: t.id, message: `${t.id} is ${t.priority} priority with no owner`, suggestion: "Assign someone with room (see team_load)." });
      }
      if (t.estimate == null && t.sprint_id) out.push({ severity: "low", kind: "unestimated", task: t.id, message: `${t.id} is in a sprint without an estimate`, suggestion: "Add points so burndown stays honest." });
    }
    const byMember = new Map<string, number>();
    for (const t of open.filter((t) => t.status !== "backlog")) if (t.assignee_id) byMember.set(t.assignee_id, (byMember.get(t.assignee_id) ?? 0) + (t.estimate ?? 0));
    for (const [mid, pts] of byMember) {
      const m = this.db.byId("members", mid);
      if (m && m.kind === "human" && m.capacity && pts > m.capacity * 1.1) out.push({ severity: "medium", kind: "overloaded", member: "@" + m.handle, message: `${m.name} holds ${pts} pts against a capacity of ${m.capacity}`, suggestion: "Reassign or defer lower-priority tasks." });
    }
    const rank = { high: 0, medium: 1, low: 2 };
    return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
  }

  riskScan(actor: Actor, opts: { project?: string; create_tasks?: boolean }): Row {
    return this.e.run(actor, "risk_scan", opts, { mutates: false }, () => {
      const risks = this.risks(this.tasksFor(actor, opts.project));
      const counts: Row = {};
      for (const r of risks) counts[r.kind] = (counts[r.kind] ?? 0) + 1;
      return { result: { total: risks.length, by_kind: counts, risks }, summary: `Risk scan: ${risks.length} flag(s)` };
    });
  }

  standup(actor: Actor, opts: { member?: string; project?: string; hours?: number }): Row {
    return this.e.run(actor, "standup_report", opts, { mutates: false }, () => {
      const since = new Date(this.e.clock().getTime() - (opts.hours ?? 24) * 3_600_000).toISOString();
      const tasks = this.tasksFor(actor, opts.project);
      const people = opts.member ? [this.ws.mustMember(opts.member, actor)] : this.db.all("members", "SELECT * FROM members ORDER BY kind, name");
      const sections = people
        .map((m) => {
          const mine = tasks.filter((t) => t.assignee_id === m.id);
          const done = mine.filter((t) => t.completed_at && t.completed_at >= since);
          const doing = mine.filter((t) => ["in_progress", "review"].includes(t.status));
          const blocked = mine.filter((t) => t.status === "blocked" || (!["done", "canceled"].includes(t.status) && this.ws.isBlocked(t.id)));
          return { member: "@" + m.handle, name: m.name, done: done.map(line), doing: doing.map(line), blocked: blocked.map(line) };
        })
        .filter((s) => s.done.length || s.doing.length || s.blocked.length);
      const md = [`# Standup · ${isoDate(this.e.today())}`, ""];
      for (const s of sections) {
        md.push(`## ${s.name}`);
        if (s.done.length) md.push("**Done**", ...s.done.map((x) => `- ${x}`));
        if (s.doing.length) md.push("**Doing**", ...s.doing.map((x) => `- ${x}`));
        if (s.blocked.length) md.push("**Blocked**", ...s.blocked.map((x) => `- ${x}`));
        md.push("");
      }
      if (!sections.length) md.push("_Nothing moved in this window._");
      return { result: { since, people: sections, markdown: md.join("\n") } };
    });
  }

  releaseNotes(actor: Actor, opts: { project?: string; sprint?: string; since?: string; version?: string }): Row {
    return this.e.run(actor, "release_notes", opts, { mutates: false }, () => {
      const p = this.ws.mustProject(opts.project, actor);
      let done: Row[];
      let range: string;
      if (opts.since) {
        const from = parseSince(opts.since, this.e.today());
        done = this.db.all("tasks", "SELECT * FROM tasks WHERE project_id = ? AND status = 'done' AND completed_at >= ? ORDER BY completed_at", p.id, from);
        range = `since ${from}`;
      } else {
        const s = this.ws.sprint(p, opts.sprint ?? "current") ?? this.db.get("sprints", "SELECT * FROM sprints WHERE project_id = ? AND status = 'closed' ORDER BY end_date DESC LIMIT 1", p.id);
        if (!s) throw new KavaloError(`No sprint to write notes for in ${p.key}.`, "not_found", "Pass since: (e.g. -14d).");
        done = this.db.all("tasks", "SELECT * FROM tasks WHERE sprint_id = ? AND status = 'done' ORDER BY completed_at", s.id);
        range = s.name;
      }
      const groups: Record<string, Row[]> = { "New": [], "Improved": [], "Fixed": [], "Under the hood": [] };
      for (const t of done) groups[categorize(t)].push(t);
      const md = [`# ${p.name} ${opts.version ?? ""}`.trim(), `_${range} · ${done.length} change${done.length === 1 ? "" : "s"}_`, ""];
      for (const [g, list] of Object.entries(groups)) {
        if (!list.length) continue;
        md.push(`## ${g}`, ...list.map((t) => `- ${t.title} (${t.id})`), "");
      }
      if (!done.length) md.push("_No completed work in this range yet._");
      return { result: { project: p.key, range, count: done.length, groups: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.map((t) => t.id)])), markdown: md.join("\n") }, projects: [p.id] };
    });
  }

  /** "Ready to summarize today's sprint?" — a one-shot brief for the AI Assistant card. */
  brief(actor: Actor, opts: { project?: string }): Row {
    return this.e.run(actor, "assistant_brief", opts, { mutates: false }, () => {
      const tasks = this.tasksFor(actor, opts.project);
      const risks = this.risks(tasks);
      const todayIso = isoDate(this.e.today());
      const doneToday = tasks.filter((t) => t.completed_at?.slice(0, 10) === todayIso);
      const review = tasks.filter((t) => t.status === "review");
      const lines = [
        `${doneToday.length} task${doneToday.length === 1 ? "" : "s"} done today, ${review.length} waiting for review, ${risks.filter((r) => r.severity === "high").length} high risks.`,
        ...risks.slice(0, 3).map((r) => `• ${r.message} → ${r.suggestion}`),
      ];
      const suggestions = [
        review.length ? { label: "Schedule a design review", tool: "meeting_schedule" } : null,
        risks.some((r) => r.kind === "blocked") ? { label: "Flag blocked tasks", tool: "risk_scan" } : null,
        { label: "Draft release notes", tool: "release_notes" },
        { label: "Write today's standup", tool: "standup_report" },
      ].filter(Boolean);
      return { result: { text: lines.join("\n"), suggestions } };
    });
  }
}

function line(t: Row): string {
  return `${t.id} ${t.title}${t.estimate != null ? ` (${t.estimate}p)` : ""}`;
}

function greet(d: Date): string {
  const h = d.getHours();
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

function categorize(t: Row): string {
  const l = (t.labels as string[]).join(" ") + " " + t.title.toLowerCase();
  if (/\b(bug|fix|hotfix|crash|regression|broken)\b/.test(l)) return "Fixed";
  if (/\b(chore|refactor|infra|ops|deps|ci|perf|tech-debt|setup)\b/.test(l)) return "Under the hood";
  if (/\b(improve|polish|update|faster|ux|a11y|tweak)\b/.test(l)) return "Improved";
  return "New";
}

function parseSince(s: string, today: Date): string {
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^-?(\d+)\s*([dw])$/);
  if (!m) throw new KavaloError(`Cannot read since "${s}".`, "bad_request", "Use -14d, 2w or YYYY-MM-DD.");
  return isoDate(addDays(today, -(+m[1] * (m[2] === "w" ? 7 : 1))));
}
