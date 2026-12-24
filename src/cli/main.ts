#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync, accessSync, constants, rmSync } from "node:fs";
import { join } from "node:path";
import { Kavalo, DEFAULT_PORT, kavaloHome } from "../app.js";
import { KavaloError } from "../engine/util.js";
import { WEB_DIR, publicConfig, serve } from "../http/server.js";
import { VERSION } from "../mcp/server.js";
import { TOOLS } from "../mcp/tools.js";
import { Tenants } from "../hosted/tenants.js";
import type { Scope } from "../engine/engine.js";

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  lime: (s: string) => `\x1b[38;5;149m${s}\x1b[0m`,
};

interface Args {
  _: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) out.flags[k] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith("--") && !["no-open", "demo", "empty", "replace", "json", "headless", "yes"].includes(k) && !k.startsWith("no-")) out.flags[k] = argv[++i];
      else out.flags[k] = true;
    } else out._.push(a);
  }
  return out;
}

const home = () => kavaloHome();
const serverFile = () => join(home(), "server.json");

function openBrowser(url: string) {
  const cmd = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", '""', url.replace(/&/g, "^&")] : [url];
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore", windowsVerbatimArguments: process.platform === "win32" }).unref();
  } catch {
    /* printed link is the fallback */
  }
}

function writePrivate(file: string, text: string) {
  writeFileSync(file, text, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* windows */
  }
}

function runningServer(): { port: number; pid: number } | null {
  if (!existsSync(serverFile())) return null;
  try {
    const s = JSON.parse(readFileSync(serverFile(), "utf8"));
    process.kill(s.pid, 0);
    return s;
  } catch {
    return null;
  }
}

/** Where people reach this engine: the public URL when deployed, else localhost. */
const origin = (port: number) => publicConfig().url ?? `http://localhost:${port}`;

function loginUrl(app: Kavalo, port: number): string {
  const key = app.engine.createLoginKey();
  const url = `${origin(port)}/auth?key=${key}`;
  writePrivate(join(home(), "login-url"), url + "\n");
  return url;
}

function clientConfigs(port: number, token: string): string {
  const url = `${origin(port)}/mcp`;
  return [
    c.bold("Claude Code"),
    `  claude mcp add --transport http kavalo ${url} --header "Authorization: Bearer ${token}"`,
    "",
    c.bold("Cursor") + c.dim("  (~/.cursor/mcp.json)"),
    `  { "mcpServers": { "kavalo": { "url": "${url}", "headers": { "Authorization": "Bearer ${token}" } } } }`,
    "",
    c.bold("VS Code") + c.dim("  (.vscode/mcp.json)"),
    `  { "servers": { "kavalo": { "type": "http", "url": "${url}", "headers": { "Authorization": "Bearer ${token}" } } } }`,
    "",
    c.bold("Claude Desktop") + c.dim("  (Settings → Developer → Edit config)"),
    `  { "mcpServers": { "kavalo": { "command": "npx", "args": ["-y", "mcp-remote", "${url}", "--header", "Authorization: Bearer ${token}"] } } }`,
    "",
    c.bold("REST / curl"),
    `  curl -s -X POST ${origin(port)}/api/v1/tools/workspace_overview -H "Authorization: Bearer ${token}" -H "content-type: application/json" -d "{}"`,
  ].join("\n");
}

function parseScopes(v: unknown): Scope[] {
  const s = String(v ?? "read,write").split(",").map((x) => x.trim()).filter(Boolean);
  for (const x of s) if (!["read", "write", "admin"].includes(x)) throw new KavaloError(`Unknown scope "${x}" (read, write, admin).`);
  return s as Scope[];
}

/** key=value pairs → object; values that parse as JSON are kept typed (numbers, booleans, arrays). */
function kvArgs(parts: string[]): Record<string, unknown> {
  if (parts.length === 1 && parts[0].trim().startsWith("{")) return JSON.parse(parts[0]);
  const out: Record<string, unknown> = {};
  for (const p of parts) {
    const i = p.indexOf("=");
    if (i < 0) throw new KavaloError(`Expected key=value, got "${p}".`);
    const k = p.slice(0, i), v = p.slice(i + 1);
    try {
      out[k] = /^[\[{\d]|^(true|false|null)$/.test(v) ? JSON.parse(v) : v;
    } catch {
      out[k] = v;
    }
  }
  return out;
}

const HELP = `${c.lime("kavalo")} ${c.dim("v" + VERSION)} — the Kavalo workspace engine for AI agents (MCP)

${c.bold("Usage")}
  kavalo [start]          start the engine and open the console, signed in
    --port 8790              port (localhost only)
    --no-open                print the sign-in link instead of opening a browser
    --empty                  start with an empty workspace (default: demo team on first run)
  kavalo open             open the console again with a fresh sign-in link
  kavalo connect          make an agent token and print configs for Claude Code, Cursor, VS Code, Claude Desktop
    --name "Claude Code"     who the agent shows up as in the audit trail
    --scopes read,write      read | write | admin
    --projects MOB,DS        limit the token to these projects
    --install claude-code    also run \`claude mcp add\` for you
  kavalo token list | revoke <id>
  kavalo tools            list every MCP tool
  kavalo call <tool> [key=value ...|'{json}']   run a tool as you, no server needed
  kavalo doctor           check Node, data folder, database, port and web files
  kavalo verify           end-to-end self test with a real MCP client (keeps nothing)
  kavalo export [file]    write the workspace to JSON
  kavalo import <file> [--replace]
  kavalo demo             add the demo team and projects to an empty workspace

Data: ${home()}  (set KAVALO_HOME to move it)`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args.flags.help || args.flags.h ? "help" : args.flags.version || args.flags.v ? "version" : (args._[0] ?? "start");
  const port = Number(args.flags.port ?? process.env.KAVALO_PORT ?? DEFAULT_PORT);

  switch (cmd) {
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return;
    case "version":
    case "--version":
      console.log(VERSION);
      return;

    case "start": {
      const fresh = !existsSync(join(home(), "kavalo.db"));
      const app = new Kavalo({ demo: fresh && !args.flags.empty });
      const already = runningServer();
      if (already && already.pid !== process.pid) {
        console.log(`Kavalo is already running on port ${already.port}. Opening the console…`);
        const url = loginUrl(app, already.port);
        if (args.flags["no-open"]) console.log(url);
        else openBrowser(url);
        app.close();
        return;
      }
      // hosted mode: anyone signs in with a wallet and gets a private workspace of their own
      const tenants = process.env.KAVALO_ACCOUNTS === "1" ? new Tenants(home(), app) : undefined;
      try {
        await serve(app, { port, tenants });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EADDRINUSE") {
          console.error(c.red(`Port ${port} is taken.`) + ` Try: kavalo start --port ${port + 1}`);
          process.exit(1);
        }
        throw e;
      }
      writePrivate(serverFile(), JSON.stringify({ port, pid: process.pid, started: new Date().toISOString() }));
      const url = loginUrl(app, port);
      console.log(`\n  ${c.lime("●")} ${c.bold("Kavalo")} ${c.dim("v" + VERSION)} running\n`);
      console.log(`  Site      http://localhost:${port}/`);
      console.log(`  Console   http://localhost:${port}/app`);
      console.log(`  MCP       http://localhost:${port}/mcp   ${c.dim(`(${TOOLS.length} tools)`)}`);
      if (tenants) {
        console.log(`  Accounts  wallet sign-in on  ${c.dim(`(${tenants.count()} accounts)`)}`);
        // daily copy of every database, 14 days kept (KAVALO_BACKUP_DIR to put them elsewhere)
        const runBackup = async () => {
          try {
            const b = await tenants.backup(process.env.KAVALO_BACKUP_DIR || undefined);
            console.log(`[backup] ${b.files} database(s) → ${b.folder}`);
          } catch (e) {
            console.error(`[backup] failed: ${(e as Error).message}`);
          }
        };
        setTimeout(runBackup, 2 * 60_000).unref();
        setInterval(runBackup, 24 * 3600_000).unref();
      }
      console.log(`  Data      ${home()}${fresh && !args.flags.empty ? c.dim("  (demo workspace created)") : ""}\n`);
      if (args.flags["no-open"]) console.log(`  Sign in:  ${url}\n`);
      else {
        openBrowser(url);
        console.log(c.dim("  Console opened in your browser, already signed in."));
      }
      console.log(c.dim(`  Connect an agent:  npx kavalo-mcp connect   ·   Stop: Ctrl+C\n`));
      const stop = () => {
        try {
          rmSync(serverFile(), { force: true });
          app.close();
        } catch {
          /* ignore */
        }
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      return;
    }

    case "open": {
      const s = runningServer();
      if (!s) {
        console.log("Kavalo is not running. Start it with: npx kavalo-mcp");
        process.exit(1);
      }
      const app = new Kavalo();
      const url = loginUrl(app, s.port);
      app.close();
      if (args.flags["no-open"]) console.log(url);
      else {
        openBrowser(url);
        console.log(`Opened http://localhost:${s.port}/app`);
      }
      return;
    }

    case "connect": {
      const app = new Kavalo();
      const projects = args.flags.projects ? String(args.flags.projects).split(",").map((k) => app.ws.mustProject(k.trim()).id) : null;
      const name = String(args.flags.name ?? "Claude Code");
      const t = app.engine.createToken({ name, scopes: parseScopes(args.flags.scopes), projects });
      app.close();
      const p = runningServer()?.port ?? port;
      console.log(`\nToken for ${c.bold(name)} ${c.dim(`(@${t.member.handle}, ${t.id})`)} — shown once, keep it secret:\n\n  ${c.lime(t.token)}\n`);
      console.log(clientConfigs(p, t.token) + "\n");
      if (args.flags.install === "claude-code") {
        const r = spawnSync("claude", ["mcp", "add", "--transport", "http", "kavalo", `http://localhost:${p}/mcp`, "--header", `Authorization: Bearer ${t.token}`], { stdio: "inherit", shell: process.platform === "win32" });
        console.log(r.status === 0 ? c.green("Added to Claude Code.") : c.red("Could not run `claude mcp add`; paste the command above."));
      }
      if (!runningServer()) console.log(c.dim("The engine is not running yet: start it with `npx kavalo-mcp`.\n"));
      return;
    }

    case "token": {
      const app = new Kavalo();
      const sub = args._[1] ?? "list";
      if (sub === "list") {
        for (const t of app.engine.tokens()) console.log(`${t.id}  ${t.prefix}…  ${t.name.padEnd(18)} ${(t.scopes as string[]).join(",").padEnd(16)} ${t.revoked_at ? c.red("revoked") : t.last_used_at ? "used " + t.last_used_at.slice(0, 16) : c.dim("never used")}`);
      } else if (sub === "revoke") {
        app.engine.revokeToken(args._[2]);
        console.log("Revoked.");
      } else if (sub === "create") {
        const t = app.engine.createToken({ name: String(args._[2] ?? args.flags.name ?? "Agent"), scopes: parseScopes(args.flags.scopes) });
        console.log(t.token);
      } else throw new KavaloError("kavalo token list | create <name> | revoke <id>");
      app.close();
      return;
    }

    case "tools": {
      let group = "";
      for (const t of TOOLS) {
        if (t.group !== group) console.log(`\n${c.bold((group = t.group))}`);
        console.log(`  ${t.name.padEnd(24)} ${c.dim(t.readOnly ? "read " : t.approval ? "gated" : "write")}  ${t.description.split(". ")[0]}`);
      }
      console.log();
      return;
    }

    case "call": {
      const tool = args._[1];
      if (!tool) throw new KavaloError("kavalo call <tool> [key=value ...]", "bad_request", "List tools with `kavalo tools`.");
      const app = new Kavalo();
      try {
        const out = await app.call(tool, kvArgs(args._.slice(2)), app.engine.ownerActor("cli"));
        console.log(typeof out === "object" && out && "markdown" in (out as object) && !args.flags.json ? (out as { markdown: string }).markdown : JSON.stringify(out, null, 2));
      } finally {
        await Promise.all([...app.engine.pending]);
        app.close();
      }
      return;
    }

    case "doctor": {
      let bad = 0;
      const check = (label: string, ok: boolean, detail = "") => {
        if (!ok) bad++;
        console.log(`  ${ok ? c.green("✓") : c.red("✗")} ${label}${detail ? c.dim("  " + detail) : ""}`);
      };
      console.log(`\n${c.bold("kavalo doctor")}\n`);
      const [maj, min] = process.versions.node.split(".").map(Number);
      check("Node.js 22.13+", maj > 22 || (maj === 22 && min >= 13), process.versions.node);
      let writable = true;
      try {
        new Kavalo().close();
        accessSync(home(), constants.W_OK);
      } catch {
        writable = false;
      }
      check("Data folder writable", writable, home());
      try {
        const app = new Kavalo();
        const r = app.engine.db.raw.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
        const n = (app.engine.db.raw.prepare("SELECT count(*) n FROM tasks").get() as { n: number }).n;
        check("Database healthy", r.integrity_check === "ok", `${n} tasks`);
        check("Agent tokens", app.engine.tokens().some((t) => !t.revoked_at), app.engine.tokens().filter((t) => !t.revoked_at).length + " active (make one with `kavalo connect`)");
        app.close();
      } catch (e) {
        check("Database healthy", false, (e as Error).message);
      }
      check("Web files present", existsSync(join(WEB_DIR, "landing", "index.html")) && existsSync(join(WEB_DIR, "console", "index.html")), WEB_DIR);
      const s = runningServer();
      if (s) {
        try {
          const r = await fetch(`http://localhost:${s.port}/api/v1/meta/info`);
          check("Engine answering", r.ok, `port ${s.port}, pid ${s.pid}`);
        } catch {
          check("Engine answering", false, `server.json says port ${s.port} but nothing answered`);
        }
      } else console.log(`  ${c.dim("·")} Engine not running ${c.dim("(start with `npx kavalo-mcp`)")}`);
      console.log(bad ? `\n${c.red(bad + " problem(s).")}\n` : `\n${c.green("All good.")}\n`);
      process.exit(bad ? 1 : 0);
    }

    case "verify": {
      const { verify } = await import("../verify.js");
      const okAll = await verify((line) => console.log(line));
      process.exit(okAll ? 0 : 1);
    }

    case "export": {
      const app = new Kavalo();
      const data = JSON.stringify(app.ws.exportAll(), null, 2);
      app.close();
      if (args._[1]) {
        writeFileSync(args._[1], data);
        console.log(`Wrote ${args._[1]}`);
      } else process.stdout.write(data + "\n");
      return;
    }

    case "import": {
      if (!args._[1]) throw new KavaloError("kavalo import <file> [--replace]");
      const app = new Kavalo();
      const out = app.ws.importAll(app.engine.ownerActor("cli"), JSON.parse(readFileSync(args._[1], "utf8")), args.flags.replace ? "replace" : "merge");
      app.close();
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    case "demo": {
      const app = new Kavalo({ demo: true });
      app.close();
      console.log("Demo workspace ready (skipped if you already had projects).");
      return;
    }

    default:
      console.log(HELP);
      process.exit(1);
  }
}

main().catch((e) => {
  if (e instanceof KavaloError) {
    console.error(c.red(e.message) + (e.hint ? `\n${c.dim(e.hint)}` : ""));
  } else console.error(e);
  process.exit(1);
});
