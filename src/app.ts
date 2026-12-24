import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Assistant } from "./agent/assistant.js";
import { Engine, SYSTEM, type Actor } from "./engine/engine.js";
import { Insights } from "./engine/insights.js";
import { seedDemo } from "./engine/seed.js";
import { Workspace } from "./engine/workspace.js";
import { invoke, type Ctx } from "./mcp/tools.js";

export const DEFAULT_PORT = 8790;

export function kavaloHome(): string {
  return process.env.KAVALO_HOME || join(homedir(), ".kavalo");
}

/** Everything the server, CLI and tests share. */
export class Kavalo {
  readonly engine: Engine;
  readonly ws: Workspace;
  readonly insights: Insights;
  readonly assistant: Assistant;

  constructor(opts: { file?: string; home?: string; clock?: () => Date; demo?: boolean } = {}) {
    let file = opts.file;
    if (!file) {
      const home = opts.home ?? kavaloHome();
      mkdirSync(home, { recursive: true });
      file = join(home, "kavalo.db");
    }
    this.engine = new Engine({ file, clock: opts.clock });
    this.ws = new Workspace(this.engine);
    this.insights = new Insights(this.ws);
    this.assistant = new Assistant(this);
    this.engine.owner();
    this.engine.setExecutor((tool, args, actor, approved) => this.call(tool, args, actor, approved));
    if (opts.demo) seedDemo(this.engine);
  }

  ctx(actor: Actor, approved?: string): Ctx {
    return { engine: this.engine, ws: this.ws, insights: this.insights, actor, approved };
  }

  call(tool: string, args: unknown, actor: Actor = SYSTEM, approved?: string): Promise<unknown> {
    return invoke(tool, args, this.ctx(actor, approved));
  }

  close() {
    this.engine.close();
  }
}
