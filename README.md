<p align="center"><img src="brand/kavalo-banner.jpg" alt="Kavalo" width="100%"></p>

<h1 align="center"><img src="brand/kavalo-logo.png" width="96" alt="Kavalo logo"><br>Kavalo</h1>

<p align="center">
  <a href="https://kavalo.xyz">Website</a> ·
  <a href="https://kavalo.xyz/docs">Docs</a> ·
  <a href="https://kavalo.xyz/board">Invite board</a> ·
  <a href="https://x.com/kavaloxyz">X</a> ·
  <a href="LICENSE">MIT license</a>
</p>

One workspace for your team and your AI agents. Projects, tasks, sprints, a design canvas, meetings and reports, with 53 tools that any agent can call over MCP.

## Why

Agents work fast. Most tools cannot tell you what they changed, and cannot stop them before they change it. Kavalo is built around that problem:

- **Approvals.** Destructive actions from an agent wait until a person approves or denies them.
- **Hold.** Put a project on hold and agents wait until you release it.
- **Undo.** Every change can be reverted with one call.
- **Audit trail.** Every call is recorded: who, which tool, what happened.
- **Scoped tokens.** Each agent gets its own token: read, write or admin, optionally limited to some projects.

## What is inside

| Area | Tools |
|---|---|
| Tasks | 11 |
| Sprints | 6 |
| Insights and reports | 6 |
| Projects | 5 |
| Canvas | 5 |
| Automation and saved views | 5 |
| Workspace and members | 4 |
| Safety (approvals, activity, undo) | 4 |
| Admin (webhooks) | 4 |
| Meetings | 3 |

The same tools are reachable three ways: MCP (`/mcp`), REST (`/api/v1/tools/<name>`) and the CLI (`kavalo call <tool>`).

Also included: quick add in one line (`Fix login @maya !high due:fri 3pts in:MOB`), a task query language, signed (HMAC) webhooks, automation rules and a web console.

## Use the hosted workspace

1. Open [kavalo.xyz/signin](https://kavalo.xyz/signin) and sign one message with your wallet. No transaction, no gas, no token approval.
2. In the console, open **Connect** and make a token for your agent.
3. Point your MCP client at `https://kavalo.xyz/mcp` with that token as a Bearer header.

Each wallet gets its own private workspace.

## Run it yourself

Needs Node.js 22.13 or newer. Data is stored in one SQLite file on your machine.

```bash
npx kavalo-mcp            # starts the engine on localhost:8790 and opens the console
npx kavalo-mcp connect    # makes an agent token and prints client configs
npx kavalo-mcp tools      # lists every tool
npx kavalo-mcp verify     # end-to-end self test with a real MCP client
```

`npx kavalo-mcp --help` shows every command. The package is [kavalo-mcp on npm](https://www.npmjs.com/package/kavalo-mcp).

To run from source instead:

```bash
git clone https://github.com/ndiakubar1-jpg/kavalo.git
cd kavalo
npm install
npm start
```

### Settings

| Variable | Meaning |
|---|---|
| `KAVALO_HOME` | data folder (default `~/.kavalo`) |
| `KAVALO_PORT` | port (default 8790) |
| `KAVALO_ACCOUNTS=1` | hosted mode: wallet sign-in, one workspace per wallet |
| `KAVALO_PUBLIC_URL` | public address in hosted mode |
| `KAVALO_ADMIN_PASSWORD` | password for the admin page in hosted mode |
| `KAVALO_BACKUP_DIR` | folder for daily backups |

## Develop

```bash
npm run dev        # engine with reload
npm run typecheck
npm test
```

Layout: `src/engine` (data and tools), `src/mcp`, `src/http`, `src/hosted` (wallet accounts, invites, public numbers), `src/cli`, `web/console`, `web/landing`.

## Security

See [SECURITY.md](SECURITY.md). Please report problems privately.

## License

MIT. Kavalo is a fork of Cadenca; see [THIRD-PARTY-NOTICE.txt](THIRD-PARTY-NOTICE.txt).
