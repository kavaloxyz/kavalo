import { DatabaseSync } from "node:sqlite";

export type Row = Record<string, any>;

/** JSON columns per table: parsed on read, stringified on write. */
export const JSON_COLS: Record<string, string[]> = {
  tasks: ["labels"],
  meetings: ["attendees", "agenda"],
  screens: ["components", "linked_tasks"],
  approvals: ["payload", "result"],
  audit: ["args", "undo"],
  tokens: ["scopes", "projects"],
  webhooks: ["events"],
  automations: ["trigger", "action"],
  members: ["skills"],
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'human', role TEXT NOT NULL DEFAULT 'member',
  title TEXT, color TEXT, capacity INTEGER NOT NULL DEFAULT 10, skills TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#2f5bea', status TEXT NOT NULL DEFAULT 'active', next_number INTEGER NOT NULL DEFAULT 1,
  locked_by TEXT, locked_reason TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sprints (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '',
  start_date TEXT, end_date TEXT, status TEXT NOT NULL DEFAULT 'planned',
  committed_points INTEGER NOT NULL DEFAULT 0, completed_points INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo', priority TEXT NOT NULL DEFAULT 'medium', assignee_id TEXT, estimate INTEGER,
  due_date TEXT, sprint_id TEXT, labels TEXT NOT NULL DEFAULT '[]', position REAL NOT NULL DEFAULT 0,
  created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT, completed_at TEXT
);
CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id, status);
CREATE TABLE IF NOT EXISTS task_deps (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, blocked_by TEXT NOT NULL, UNIQUE(task_id, blocked_by));
CREATE TABLE IF NOT EXISTS checklist (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, text TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author_id TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, starts_at TEXT NOT NULL, duration_min INTEGER NOT NULL DEFAULT 30,
  attendees TEXT NOT NULL DEFAULT '[]', project_id TEXT, status TEXT NOT NULL DEFAULT 'scheduled',
  agenda TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS screens (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  components TEXT NOT NULL DEFAULT '[]', linked_tasks TEXT NOT NULL DEFAULT '[]', version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, action TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}',
  requested_by TEXT, status TEXT NOT NULL DEFAULT 'pending', decided_by TEXT, decided_at TEXT, reason TEXT,
  result TEXT, created_at TEXT NOT NULL, expires_at TEXT
);
CREATE TABLE IF NOT EXISTS audit (
  id TEXT PRIMARY KEY, at TEXT NOT NULL, actor_id TEXT, actor_name TEXT, actor_kind TEXT, via TEXT,
  tool TEXT NOT NULL, args TEXT NOT NULL DEFAULT '{}', outcome TEXT NOT NULL, error TEXT, duration_ms INTEGER,
  summary TEXT, undo TEXT, undone INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, member_id TEXT NOT NULL, hash TEXT UNIQUE NOT NULL, prefix TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '["read","write"]', projects TEXT, rate_per_min INTEGER NOT NULL DEFAULT 240,
  created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL DEFAULT '["*"]', secret TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY, webhook_id TEXT NOT NULL, event TEXT NOT NULL, attempt INTEGER NOT NULL,
  status_code INTEGER, ok INTEGER NOT NULL, error TEXT, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, trigger TEXT NOT NULL, action TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, runs INTEGER NOT NULL DEFAULT 0, last_run_at TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS views (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, query TEXT NOT NULL, created_at TEXT NOT NULL);
`;

export class Db {
  readonly raw: DatabaseSync;
  private depth = 0;

  constructor(file: string) {
    this.raw = new DatabaseSync(file);
    this.raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;");
    this.raw.exec(SCHEMA);
  }

  close() {
    this.raw.close();
  }

  decode(table: string, row: Row | undefined): Row | undefined {
    if (!row) return row;
    const out: Row = { ...row };
    for (const c of JSON_COLS[table] ?? []) {
      if (typeof out[c] === "string") {
        try {
          out[c] = JSON.parse(out[c]);
        } catch {
          /* leave as text */
        }
      }
    }
    return out;
  }

  encode(table: string, row: Row): Row {
    const out: Row = {};
    for (const [k, v] of Object.entries(row)) {
      if (v === undefined) continue;
      if ((JSON_COLS[table] ?? []).includes(k) && v !== null && typeof v !== "string") out[k] = JSON.stringify(v);
      else if (typeof v === "boolean") out[k] = v ? 1 : 0;
      else out[k] = v;
    }
    return out;
  }

  all(table: string, sql: string, ...params: any[]): Row[] {
    return (this.raw.prepare(sql).all(...params) as Row[]).map((r) => this.decode(table, r)!);
  }

  get(table: string, sql: string, ...params: any[]): Row | undefined {
    return this.decode(table, this.raw.prepare(sql).get(...params) as Row | undefined);
  }

  run(sql: string, ...params: any[]) {
    return this.raw.prepare(sql).run(...params);
  }

  byId(table: string, id: string): Row | undefined {
    return this.get(table, `SELECT * FROM ${table} WHERE id = ?`, id);
  }

  insert(table: string, row: Row) {
    const r = this.encode(table, row);
    const cols = Object.keys(r);
    this.run(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...cols.map((c) => r[c]));
  }

  update(table: string, id: string, patch: Row) {
    const r = this.encode(table, patch);
    const cols = Object.keys(r).filter((c) => c !== "id");
    if (!cols.length) return;
    this.run(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, ...cols.map((c) => r[c]), id);
  }

  delete(table: string, id: string) {
    this.run(`DELETE FROM ${table} WHERE id = ?`, id);
  }

  /** Nested-safe transaction using savepoints. */
  tx<T>(fn: () => T): T {
    const sp = `sp${this.depth++}`;
    this.raw.exec(`SAVEPOINT ${sp}`);
    try {
      const out = fn();
      this.raw.exec(`RELEASE ${sp}`);
      return out;
    } catch (e) {
      this.raw.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw e;
    } finally {
      this.depth--;
    }
  }

  getMeta<T>(key: string, fallback: T): T {
    const r = this.raw.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Row | undefined;
    if (!r) return fallback;
    try {
      return JSON.parse(r.value) as T;
    } catch {
      return fallback;
    }
  }

  setMeta(key: string, value: unknown) {
    this.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
  }
}
