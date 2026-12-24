import { PRIORITIES, parseDate, tokenize, unquote } from "./util.js";

/**
 * Natural "quick add" line → task fields.
 *
 *   Fix login redirect @maya !high #auth #web due:fri 3pts in:MOB sprint:current
 *   "Write onboarding spec" @kenji !2 ~5 +DS due tomorrow
 *
 *  @handle            assignee
 *  !urgent|!high|!medium|!low or !1..!4    priority
 *  #label             label (repeatable)
 *  due:<date> / "due <date>"               due date (today, fri, +3d, 2026-01-31…)
 *  3pts / 3p / ~3 / est:3                  estimate in points
 *  in:KEY / +KEY / project:KEY             project
 *  sprint:current|<name>                   sprint
 *  status:todo                             initial status
 *  after:MOB-12                            blocked by another task
 */
export interface QuickAdd {
  title: string;
  assignee?: string;
  priority?: string;
  labels: string[];
  due_date?: string;
  estimate?: number;
  project?: string;
  sprint?: string;
  status?: string;
  blocked_by: string[];
  warnings: string[];
}

const PRI_NUM: Record<string, string> = { "1": "urgent", "2": "high", "3": "medium", "4": "low" };

export function parseQuickAdd(line: string, today: Date): QuickAdd {
  const out: QuickAdd = { title: "", labels: [], blocked_by: [], warnings: [] };
  const words: string[] = [];
  const toks = tokenize(line.trim());
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const lower = t.toLowerCase();
    let m: RegExpMatchArray | null;
    if ((m = t.match(/^@([\w.-]+)$/))) out.assignee = m[1].toLowerCase();
    else if ((m = lower.match(/^!(\w+)$/))) {
      const p = PRI_NUM[m[1]] ?? m[1];
      if ((PRIORITIES as readonly string[]).includes(p)) out.priority = p;
      else out.warnings.push(`Unknown priority "${t}", ignored.`);
    } else if ((m = t.match(/^#([\w./-]+)$/))) out.labels.push(m[1].toLowerCase());
    else if ((m = lower.match(/^(?:~|est:)(\d+)$/)) || (m = lower.match(/^(\d+)\s*(?:pts?|points?|p)$/))) out.estimate = +m[1];
    else if ((m = t.match(/^(?:in:|\+|project:)([A-Za-z][A-Za-z0-9]{1,9})$/))) out.project = m[1].toUpperCase();
    else if ((m = lower.match(/^sprint:(.+)$/))) out.sprint = unquote(m[1]);
    else if ((m = lower.match(/^status:(.+)$/))) out.status = m[1];
    else if ((m = t.match(/^(?:after|blocked-by|blockedby):([A-Za-z]+-\d+)$/i))) out.blocked_by.push(m[1].toUpperCase());
    else if ((m = lower.match(/^due:(.+)$/))) {
      const d = parseDate(unquote(m[1]), today);
      if (d) out.due_date = d;
      else out.warnings.push(`Could not read due date "${m[1]}".`);
    } else if (lower === "due" && toks[i + 1]) {
      // "due next fri", "due tomorrow", "due 2026-01-31"
      const two = `${toks[i + 1]} ${toks[i + 2] ?? ""}`.trim();
      const d2 = toks[i + 1].toLowerCase() === "next" ? parseDate(two, today) : null;
      const d1 = d2 ? null : parseDate(toks[i + 1], today);
      if (d2) {
        out.due_date = d2;
        i += 2;
      } else if (d1) {
        out.due_date = d1;
        i += 1;
      } else words.push(t);
    } else words.push(unquote(t));
  }
  out.title = words.join(" ").replace(/\s+/g, " ").trim();
  if (out.title) out.title = out.title[0].toUpperCase() + out.title.slice(1);
  return out;
}
