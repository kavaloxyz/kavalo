import { KavaloError, PRIORITIES, STATUSES, parseDate, tokenize, unquote } from "./util.js";

/**
 * Kavalo query language (used by task_search, saved views and the console search box).
 *
 *   status:review assignee:@maya label:api -label:wontfix project:MOB priority:>=high
 *   due:<7d due:overdue due:none is:blocked is:open is:unassigned sprint:current
 *   estimate:>3 updated:>-3d "exact phrase" free words sort:due limit:20
 *
 * Values may be comma lists (status:todo,review). Prefix a term with "-" to negate it.
 */
export interface Term {
  key: string;
  op: "=" | "<" | ">" | "<=" | ">=";
  values: string[];
  negate: boolean;
}

export interface ParsedQuery {
  terms: Term[];
  text: string[];
  sort: { field: string; dir: "asc" | "desc" }[];
  limit: number;
}

export const QUERY_KEYS = [
  "status", "assignee", "project", "label", "priority", "due", "is", "sprint", "estimate",
  "created", "updated", "completed", "author", "id", "has",
] as const;

const ALIASES: Record<string, string> = {
  s: "status", a: "assignee", p: "project", l: "label", tag: "label", pri: "priority", est: "estimate", points: "estimate", pts: "estimate",
};

const SORTABLE = ["due", "priority", "updated", "created", "estimate", "status", "title", "position", "completed"];

export function parseQuery(input: string): ParsedQuery {
  const q: ParsedQuery = { terms: [], text: [], sort: [], limit: 50 };
  for (const raw of tokenize(input ?? "")) {
    const negate = raw.startsWith("-") && raw.includes(":");
    const tok = negate ? raw.slice(1) : raw;
    const m = tok.match(/^([a-z_]+):(.*)$/i);
    if (!m) {
      q.text.push(unquote(raw).toLowerCase());
      continue;
    }
    let key = m[1].toLowerCase();
    key = ALIASES[key] ?? key;
    let value = unquote(m[2]);
    if (key === "sort" || key === "order") {
      for (const part of value.split(",")) {
        const desc = part.startsWith("-");
        const field = part.replace(/^[-+]/, "");
        if (!SORTABLE.includes(field)) throw new KavaloError(`Cannot sort by "${field}".`, "bad_query", `Sortable: ${SORTABLE.join(", ")}`);
        q.sort.push({ field, dir: desc ? "desc" : "asc" });
      }
      continue;
    }
    if (key === "limit") {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 500) throw new KavaloError("limit must be 1–500.", "bad_query");
      q.limit = n;
      continue;
    }
    if (!(QUERY_KEYS as readonly string[]).includes(key)) {
      throw new KavaloError(`Unknown filter "${key}:".`, "bad_query", `Filters: ${QUERY_KEYS.join(", ")}, sort:, limit:`);
    }
    let op: Term["op"] = "=";
    const opm = value.match(/^(<=|>=|<|>|=)(.*)$/);
    if (opm) {
      op = (opm[1] === "=" ? "=" : opm[1]) as Term["op"];
      value = opm[2];
    }
    const values = value.split(",").map((v) => v.trim()).filter(Boolean);
    if (!values.length) throw new KavaloError(`Filter "${key}:" needs a value.`, "bad_query");
    if (key === "status") for (const v of values) if (!(STATUSES as readonly string[]).includes(norm(v))) throw new KavaloError(`Unknown status "${v}".`, "bad_query", `Statuses: ${STATUSES.join(", ")}`);
    if (key === "priority") for (const v of values) if (!(PRIORITIES as readonly string[]).includes(v)) throw new KavaloError(`Unknown priority "${v}".`, "bad_query", `Priorities: ${PRIORITIES.join(", ")}`);
    q.terms.push({ key, op, values: key === "status" ? values.map(norm) : values, negate });
  }
  return q;
}

function norm(s: string): string {
  const v = s.toLowerCase().replace(/[\s-]/g, "_");
  return v === "inprogress" || v === "doing" || v === "wip" ? "in_progress" : v === "complete" || v === "completed" ? "done" : v;
}

export interface QueryContext {
  today: Date;
  meId?: string;
  memberIdByHandle: (h: string) => string | undefined;
  projectIdByKey: (k: string) => string | undefined;
  activeSprintIds: Set<string>;
  sprintIdByName: (n: string) => string | undefined;
  isBlocked: (taskId: string) => boolean;
}

const PRI_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

function cmp(op: Term["op"], a: number, b: number): boolean {
  switch (op) {
    case "<": return a < b;
    case ">": return a > b;
    case "<=": return a <= b;
    case ">=": return a >= b;
    default: return a === b;
  }
}

function dateMatch(field: string | null | undefined, t: Term, value: string, ctx: QueryContext): boolean {
  const today = ctx.today;
  const todayIso = today.toISOString().slice(0, 10);
  if (value === "none") return !field;
  if (!field) return false;
  const d = field.slice(0, 10);
  if (value === "overdue") return d < todayIso;
  if (value === "today") return d === todayIso;
  if (value === "week" || value === "thisweek") {
    const end = parseDate("+7d", today)!;
    return d >= todayIso && d <= end;
  }
  // "<7d" on due means within the next 7 days (not overdue); on created/updated "-3d" style values are relative to today
  let target = parseDate(value.replace(/^(\d+)(d|w|m)$/, "+$1$2"), today);
  if (!target) throw new KavaloError(`Cannot read date "${value}".`, "bad_query", "Try today, tomorrow, fri, +3d, -7d, 2w, 2026-01-31, overdue, none.");
  if (t.op === "<" && /^\d+[dwm]$/.test(value)) return d >= todayIso && d < target;
  const A = d, B = target;
  switch (t.op) {
    case "<": return A < B;
    case ">": return A > B;
    case "<=": return A <= B;
    case ">=": return A >= B;
    default: return A === B;
  }
}

function termMatches(task: any, t: Term, ctx: QueryContext): boolean {
  const any = (fn: (v: string) => boolean) => t.values.some(fn);
  switch (t.key) {
    case "status":
      return any((v) => task.status === v);
    case "priority":
      if (t.op === "=") return any((v) => task.priority === v);
      // ">=high" means high or more urgent
      return any((v) => cmp(t.op, -PRI_RANK[task.priority], -PRI_RANK[v]));
    case "assignee":
      return any((v) => {
        const h = v.replace(/^@/, "").toLowerCase();
        if (h === "none" || h === "nobody") return !task.assignee_id;
        if (h === "me") return !!ctx.meId && task.assignee_id === ctx.meId;
        return task.assignee_id === ctx.memberIdByHandle(h);
      });
    case "author":
      return any((v) => task.created_by === (v === "me" ? ctx.meId : ctx.memberIdByHandle(v.replace(/^@/, ""))));
    case "project":
      return any((v) => task.project_id === ctx.projectIdByKey(v.toUpperCase()));
    case "label":
      return any((v) => (task.labels as string[]).map((l) => l.toLowerCase()).includes(v.toLowerCase().replace(/^#/, "")));
    case "sprint":
      return any((v) => {
        if (v === "current" || v === "active") return !!task.sprint_id && ctx.activeSprintIds.has(task.sprint_id);
        if (v === "none") return !task.sprint_id;
        return task.sprint_id === (ctx.sprintIdByName(v) ?? v);
      });
    case "estimate":
      return any((v) => (v === "none" ? task.estimate == null : task.estimate != null && cmp(t.op, task.estimate, Number(v))));
    case "id":
      return any((v) => task.id.toLowerCase() === v.toLowerCase());
    case "has":
      return any((v) => {
        if (v === "description") return !!task.description;
        if (v === "estimate") return task.estimate != null;
        if (v === "due") return !!task.due_date;
        if (v === "assignee") return !!task.assignee_id;
        if (v === "labels") return task.labels.length > 0;
        throw new KavaloError(`has:${v} is not supported.`, "bad_query", "has: description, estimate, due, assignee, labels");
      });
    case "is":
      return any((v) => {
        switch (v) {
          case "open": return !["done", "canceled"].includes(task.status);
          case "closed": case "done": return ["done", "canceled"].includes(task.status);
          case "blocked": return task.status === "blocked" || ctx.isBlocked(task.id);
          case "unassigned": return !task.assignee_id;
          case "overdue": return !!task.due_date && task.due_date < ctx.today.toISOString().slice(0, 10) && !["done", "canceled"].includes(task.status);
          case "estimated": return task.estimate != null;
          case "stale": return !["done", "canceled", "backlog"].includes(task.status) && (Date.now() - new Date(task.updated_at).getTime()) / 86_400_000 > 5;
          default: throw new KavaloError(`is:${v} is not supported.`, "bad_query", "is: open, closed, blocked, unassigned, overdue, estimated, stale");
        }
      });
    case "due":
      return any((v) => dateMatch(task.due_date, t, v, ctx));
    case "created":
      return any((v) => dateMatch(task.created_at, t, v, ctx));
    case "updated":
      return any((v) => dateMatch(task.updated_at, t, v, ctx));
    case "completed":
      return any((v) => dateMatch(task.completed_at, t, v, ctx));
  }
  return true;
}

export function applyQuery<T extends Record<string, any>>(tasks: T[], q: ParsedQuery, ctx: QueryContext): { items: T[]; total: number } {
  const matched = tasks.filter((task) => {
    for (const t of q.terms) {
      const ok = termMatches(task, t, ctx);
      if (t.negate ? ok : !ok) return false;
    }
    if (q.text.length) {
      const hay = `${task.id} ${task.title} ${task.description} ${(task.labels as string[]).join(" ")}`.toLowerCase();
      if (!q.text.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
  const sort = q.sort.length ? q.sort : [{ field: "priority", dir: "asc" as const }, { field: "due", dir: "asc" as const }];
  const key = (t: T, f: string): any => {
    switch (f) {
      case "priority": return PRI_RANK[t.priority];
      case "due": return t.due_date ?? "9999";
      case "updated": return t.updated_at;
      case "created": return t.created_at;
      case "completed": return t.completed_at ?? "";
      case "estimate": return t.estimate ?? -1;
      case "status": return ["blocked", "review", "in_progress", "todo", "backlog", "done", "canceled"].indexOf(t.status);
      case "title": return t.title.toLowerCase();
      default: return t.position;
    }
  };
  matched.sort((a, b) => {
    for (const s of sort) {
      const A = key(a, s.field), B = key(b, s.field);
      if (A < B) return s.dir === "asc" ? -1 : 1;
      if (A > B) return s.dir === "asc" ? 1 : -1;
    }
    return 0;
  });
  return { items: matched.slice(0, q.limit), total: matched.length };
}
