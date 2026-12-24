import { randomBytes } from "node:crypto";

export const STATUSES = ["backlog", "todo", "in_progress", "review", "blocked", "done", "canceled"] as const;
export type Status = (typeof STATUSES)[number];
export const OPEN_STATUSES: Status[] = ["backlog", "todo", "in_progress", "review", "blocked"];
export const PRIORITIES = ["urgent", "high", "medium", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];
export const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

export class KavaloError extends Error {
  constructor(
    message: string,
    readonly code: string = "bad_request",
    readonly hint?: string,
  ) {
    super(message);
  }
}

export function id(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("base64url").replace(/[-_]/g, "x").slice(0, 8).toLowerCase()}`;
}

export function nowIso(clock: () => Date = () => new Date()): string {
  return clock().toISOString();
}

export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(d: Date, n: number): Date {
  const x = new Date(d);
  x.setUTCDate(x.getUTCDate() + n);
  return x;
}

export function daysBetween(a: string | Date, b: string | Date): number {
  const A = new Date(typeof a === "string" ? a.slice(0, 10) : isoDate(a)).getTime();
  const B = new Date(typeof b === "string" ? b.slice(0, 10) : isoDate(b)).getTime();
  return Math.round((B - A) / 86_400_000);
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/**
 * Parses friendly date expressions relative to `today`:
 * today, tomorrow, yesterday, mon..sun / monday.. (next occurrence), +3d, -2d, 2w, 1m,
 * eow (Friday), eom, next week, YYYY-MM-DD, MM/DD.
 */
export function parseDate(input: string, today: Date): string | null {
  const s = input.trim().toLowerCase().replace(/\s+/g, " ");
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const md = s.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (md) {
    let d = new Date(Date.UTC(today.getUTCFullYear(), +md[1] - 1, +md[2]));
    if (d < today) d = new Date(Date.UTC(today.getUTCFullYear() + 1, +md[1] - 1, +md[2]));
    return isoDate(d);
  }
  if (s === "today" || s === "now") return isoDate(today);
  if (s === "tomorrow" || s === "tmr") return isoDate(addDays(today, 1));
  if (s === "yesterday") return isoDate(addDays(today, -1));
  if (s === "next week") return isoDate(addDays(today, 7));
  if (s === "eow") return parseDate("fri", today);
  if (s === "eom") return isoDate(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0)));
  const rel = s.match(/^([+-]?)(\d+)\s*(d|day|days|w|wk|week|weeks|m|mo|month|months)$/);
  if (rel) {
    const n = +rel[2] * (rel[1] === "-" ? -1 : 1);
    const unit = rel[3][0];
    if (unit === "d") return isoDate(addDays(today, n));
    if (unit === "w") return isoDate(addDays(today, n * 7));
    const d = new Date(today);
    d.setUTCMonth(d.getUTCMonth() + n);
    return isoDate(d);
  }
  const wd = s.match(/^(next )?(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/);
  if (wd) {
    let diff = (WEEKDAYS.indexOf(wd[2]) - today.getUTCDay() + 7) % 7 || 7;
    if (wd[1] && diff < 7) diff += 7;
    return isoDate(addDays(today, diff));
  }
  return null;
}

/** Splits on whitespace but keeps "quoted strings" and key:"quoted values" together. */
export function tokenize(input: string): string[] {
  const out: string[] = [];
  const re = /(-?[\w.]+:"[^"]*"|"[^"]*"|\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input))) out.push(m[1]);
  return out;
}

export function unquote(s: string): string {
  return s.replace(/^"(.*)"$/, "$1");
}

/** Removes secrets-looking values before anything is logged. */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = /secret|token|password|code|key$/i.test(k) && typeof v === "string" ? "•••" : redact(v);
    }
    return out;
  }
  return value;
}

export function clampText(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
