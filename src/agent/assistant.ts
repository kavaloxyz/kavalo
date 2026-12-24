import Anthropic from "@anthropic-ai/sdk";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Kavalo } from "../app.js";
import { KavaloError } from "../engine/util.js";
import { TOOLS } from "../mcp/tools.js";

/**
 * The built-in assistant in the console: Claude driving the same tools agents get over MCP.
 * It acts as the "Kavalo AI" agent member, so risky tools wait for a person's approval,
 * held projects refuse it, and every call lands on the audit trail with undo.
 */

export const ASSISTANT_MODEL = process.env.KAVALO_ASSISTANT_MODEL?.trim() || "claude-opus-5-5";
const MAX_STEPS = 16;
const MAX_RESULT_CHARS = 24_000;
const MAX_CONVERSATIONS = 40;
const IDLE_MS = 2 * 60 * 60_000;

export type AssistantEvent =
  | { type: "text"; text: string }
  | { type: "tool"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; ok: boolean; summary: string; pending_approval?: string }
  | { type: "done"; conversation: string; stop: string }
  | { type: "error"; message: string };

const SYSTEM = `You are Kavalo AI, the assistant built into Kavalo, a project workspace for product teams (tasks, boards, sprints, design screens, meetings, reports).
You work for the signed-in workspace owner through tools. Use them to look things up and to make the changes asked for; do not invent tasks, ids, people or numbers.

How to work:
- Start with workspace_overview when you need context. Use task_search with the query language for finding tasks, task_quick_add for quick one-line tasks.
- Make the change the person asked for, then say in one or two sentences what you did, naming task ids (e.g. MOB-12).
- Some actions (deleting tasks, closing sprints, archiving projects, webhooks, large bulk edits) wait for the person's approval. When a tool returns pending_approval, tell them it is waiting in Approvals; do not retry it.
- If a project is held by a person, the change is refused: say so and do not try to get around it.
- If a request is ambiguous in a way that changes the outcome, ask one short question instead of guessing.
- Write plainly and briefly. Use short markdown lists when listing several items. Reply in the language the person writes in.`;

/** Tool definitions for the Messages API, built once from the same registry MCP uses (stable order keeps the prompt cache warm). */
const API_TOOLS: Anthropic.Beta.BetaTool[] = TOOLS.map((t) => {
  const schema = z.toJSONSchema(z.object(t.input), { unrepresentable: "any" }) as Record<string, unknown>;
  delete schema.$schema;
  return {
    name: t.name,
    description: `${t.title}. ${t.description}`.slice(0, 1024),
    input_schema: schema as Anthropic.Beta.BetaTool.InputSchema,
    eager_input_streaming: true,
  };
});

interface Conversation {
  messages: Anthropic.Beta.BetaMessageParam[];
  updated: number;
  busy: boolean;
}

export interface AssistantUsage {
  model: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export class Assistant {
  /** Called after every model response with its token usage (hosted mode keeps a ledger per workspace). */
  onUsage?: (u: AssistantUsage) => void;
  private client: Anthropic | null = null;
  private conversations = new Map<string, Conversation>();

  constructor(private app: Kavalo) {}

  /** The key is read from the server's environment only; it never reaches the browser. */
  /** True while any conversation in this workspace is mid-turn (hosted mode keeps the workspace open). */
  get busy(): boolean {
    for (const c of this.conversations.values()) if (c.busy) return true;
    return false;
  }

  get configured(): boolean {
    return !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
  }

  private api(): Anthropic {
    if (!this.configured) throw new KavaloError("The assistant is not set up on this server.", "unavailable", "Set ANTHROPIC_API_KEY in the server's environment and restart it.");
    this.client ??= new Anthropic();
    return this.client;
  }

  private conversation(id: string | undefined): [string, Conversation] {
    const now = Date.now();
    for (const [k, c] of this.conversations) if (now - c.updated > IDLE_MS && !c.busy) this.conversations.delete(k);
    if (id && this.conversations.has(id)) return [id, this.conversations.get(id)!];
    if (this.conversations.size >= MAX_CONVERSATIONS) {
      const oldest = [...this.conversations.entries()].filter(([, c]) => !c.busy).sort((a, b) => a[1].updated - b[1].updated)[0];
      if (oldest) this.conversations.delete(oldest[0]);
    }
    const fresh = randomBytes(9).toString("base64url");
    const c: Conversation = { messages: [], updated: now, busy: false };
    this.conversations.set(fresh, c);
    return [fresh, c];
  }

  reset(id: string) {
    this.conversations.delete(id);
  }

  async chat(conversationId: string | undefined, text: string, emit: (ev: AssistantEvent) => void, signal?: AbortSignal, guard?: () => void): Promise<void> {
    const client = this.api();
    const [cid, conv] = this.conversation(conversationId);
    if (conv.busy) throw new KavaloError("This conversation is still working on the last message.", "conflict");
    conv.busy = true;
    conv.updated = Date.now();
    const actor = this.app.engine.assistantActor();
    const today = new Date().toISOString().slice(0, 16).replace("T", " ");
    // the date rides on the user turn so the system prompt and tools stay byte-identical (cacheable)
    const startLen = conv.messages.length;
    conv.messages.push({ role: "user", content: `${text}\n\n(Now: ${today} UTC)` });
    let stop = "end_turn";
    let jsonRetries = 0;
    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        guard?.();
        const stream = client.beta.messages.stream(
          {
            model: ASSISTANT_MODEL,
            max_tokens: 16000,
            system: SYSTEM,
            tools: API_TOOLS,
            messages: conv.messages,
            output_config: { effort: "medium" },
            cache_control: { type: "ephemeral" },
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
          },
          { signal },
        );
        stream.on("text", (delta) => emit({ type: "text", text: delta }));
        let message: Anthropic.Beta.BetaMessage;
        try {
          message = await stream.finalMessage();
          jsonRetries = 0;
          const u = message.usage;
          try {
            this.onUsage?.({ model: message.model, input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cache_read: u.cache_read_input_tokens ?? 0, cache_write: u.cache_creation_input_tokens ?? 0 });
          } catch {
            /* the ledger must never break a chat */
          }
        } catch (err) {
          // an unparseable streamed tool input or a dropped connection: re-issue the turn; API errors go up
          if (err instanceof Anthropic.APIError || signal?.aborted || jsonRetries++ >= 2) throw err;
          continue;
        }
        stop = message.stop_reason ?? "end_turn";
        if (stop === "pause_turn") {
          conv.messages.push({ role: "assistant", content: message.content });
          continue;
        }
        if (stop === "refusal") {
          emit({ type: "text", text: "\n\n(I can't help with that request.)" });
          conv.messages.push({ role: "assistant", content: message.content.length ? message.content : [{ type: "text", text: "(declined)" }] });
          break;
        }
        const calls = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
        conv.messages.push({ role: "assistant", content: message.content });
        if (!calls.length) break;
        if (stop === "max_tokens") {
          // a tool input cut off mid-way must not run
          conv.messages.push({ role: "user", content: calls.map((b) => ({ type: "tool_result" as const, tool_use_id: b.id, is_error: true, content: "Your output was cut off before this call was complete. Make smaller changes per call." })) });
          continue;
        }
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
        for (const call of calls) {
          emit({ type: "tool", id: call.id, name: call.name, input: call.input });
          try {
            // invoke() validates the input against the tool's schema before anything runs
            const result = await this.app.call(call.name, call.input, actor);
            const pending = (result as { pending_approval?: string } | null)?.pending_approval;
            let body = JSON.stringify(result ?? null);
            if (body.length > MAX_RESULT_CHARS) body = body.slice(0, MAX_RESULT_CHARS) + `… [${body.length - MAX_RESULT_CHARS} more characters not shown; narrow the query or use limit]`;
            results.push({ type: "tool_result", tool_use_id: call.id, content: body });
            emit({ type: "tool_result", id: call.id, ok: true, summary: summarize(call.name, result), pending_approval: pending });
          } catch (e) {
            const err = e as KavaloError;
            const msg = `${err.message}${err.hint ? ` (${err.hint})` : ""}`;
            results.push({ type: "tool_result", tool_use_id: call.id, is_error: true, content: msg });
            emit({ type: "tool_result", id: call.id, ok: false, summary: msg });
          }
        }
        conv.messages.push({ role: "user", content: results });
        if (step === MAX_STEPS - 1) {
          stop = "step_limit";
          emit({ type: "text", text: "\n\n(Stopped after many steps. Tell me to continue if you want more.)" });
        }
      }
      emit({ type: "done", conversation: cid, stop });
    } catch (e) {
      // keep the history valid: drop this turn if it never completed (a dangling tool_use would break the next request)
      const last = conv.messages[conv.messages.length - 1];
      const dangling = last?.role === "assistant" && Array.isArray(last.content) && last.content.some((b) => b.type === "tool_use");
      if (dangling || conv.messages.length === startLen + 1) conv.messages.length = startLen;
      emit({ type: "error", message: describeError(e) });
      emit({ type: "done", conversation: cid, stop: "error" });
    } finally {
      conv.busy = false;
      conv.updated = Date.now();
    }
  }
}

function summarize(tool: string, result: unknown): string {
  const r = result as Record<string, any> | null;
  if (!r || typeof r !== "object") return "done";
  if (r.pending_approval) return `waiting for approval: ${r.summary}`;
  if (Array.isArray(r)) return `${r.length} item${r.length === 1 ? "" : "s"}`;
  if (typeof r.total === "number") return `${r.total} result${r.total === 1 ? "" : "s"}`;
  if (r.id && r.title) return `${r.id} ${r.title}`;
  if (r.deleted) return `deleted ${r.deleted}`;
  return tool.replace(/_/g, " ") + " ok";
}

function describeError(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return "The Claude API key on this server was rejected. Set a valid ANTHROPIC_API_KEY and restart.";
  if (e instanceof Anthropic.PermissionDeniedError) return "This API key is not allowed to use that model.";
  if (e instanceof Anthropic.RateLimitError) return "Claude is rate-limited right now. Try again in a minute.";
  if (e instanceof Anthropic.APIError) return `Claude API error ${e.status ?? ""}: ${e.message}`;
  if (e instanceof KavaloError) return e.message;
  if ((e as Error)?.name === "AbortError") return "Stopped.";
  return (e as Error)?.message ?? String(e);
}
