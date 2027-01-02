/**
 * CyberSoulAgent — public Phase 3 surface (see
 * cybersoul-service/doc/cybersoul-client-agent-harness-tech-approach.md
 * §4 Phase 3).
 *
 * Wraps a `CyberSoulClient` and exposes an `AsyncIterable<AgentEvent>`
 * instead of the legacy callback params. Existing consumers that use
 * `client.interact()` directly are UNCHANGED — `CyberSoulAgent` is the
 * "graduate to" surface for callers that want streaming-shaped event
 * consumption.
 *
 * What it does:
 *   - Translates the legacy `onTextReady` / `onMediaReady` /
 *     `onStateReady` / `onOutfitGifted` / `onOutfitWorn` callbacks into an
 *     `AsyncIterable<AgentEvent>` the caller can `for await` over.
 *   - Emits a final `{ type: "turn-complete", response }` event
 *     carrying the full `InteractResponse` / `ProactiveResponse`.
 *   - Propagates typed `CyberSoulError` throws via iterator rejection
 *     (the `for await` loop throws — callers use `try/catch`).
 *
 * What it deliberately does NOT do:
 *   - It does NOT re-implement the harness, tool dispatch, context
 *     management, or prompt assembly. All of that is delegated to the
 *     wrapped `CyberSoulClient`. The agent is purely an event-delivery
 *     adapter.
 *   - It does NOT emit `text-delta` (arrives in Phase 4 with streaming)
 *     or `tool-call` / `tool-result` (arrives when the harness gains
 *     per-tool event emission — Phase 3.1 follow-up).
 *   - It does NOT mutate the client's behavior. The persona +
 *     custom tools + hooks passed to the constructor are stored for
 *     Phase 3.1; Phase 3 itself doesn't inject them.
 *
 * Error contract (mirrors `client.interact()`'s contract):
 *   - `CyberSoulError` subclasses (insufficient points, wallet, auth,
 *     capability mismatch, etc.) → iterator REJECTS → `for await`
 *     throws. Callers `instanceof`-branch in the catch.
 *   - Legacy `{ status: "error" }` envelope (for non-typed failures)
 *     → `turn-complete` fires with `response.status === "error"`. The
 *     iterator does NOT reject; the caller reads the response.
 *   - `{ status: "skipped" }` → `turn-complete` fires with
 *     `response.status === "skipped"`. Same: no rejection.
 *
 * Single-consumer contract: each `run()` call yields a FRESH async
 * iterator. Multiple concurrent `run()` calls produce independent
 * streams that don't interfere.
 */

import type { CyberSoulClient } from "../client.js";
import { CyberSoulClient as CyberSoulClientImpl } from "../client.js";
import type {
  CyberSoulClientConfig,
  InteractResponse,
  ProactiveResponse,
} from "../types.js";
import { supportsToolCalling } from "../types.js";
import { CyberSoulError } from "../errors.js";
import type {
  AgentEvent,
  AgentLoopConfig,
  AgentProactiveParams,
  AgentRunParams,
  CyberSoulAgentOptions,
  Hook,
  Tool,
} from "./types.js";
import type { HistoryCompactionConfig } from "../types.js";
import type { ReplyFormat } from "../prompts/replyFormat.js";
import { AsyncEventQueue } from "./asyncEventQueue.js";

export class CyberSoulAgent {
  private readonly client: CyberSoulClient;
  private readonly hooks: Hook[];
  private readonly customTools: Tool[];
  private readonly systemPromptFragment: string | undefined;
  private readonly replyFormat: ReplyFormat | undefined;
  private readonly agentLoopConfig: AgentLoopConfig | undefined;
  private readonly historyCompactionConfig: HistoryCompactionConfig | undefined;

  constructor(options: CyberSoulAgentOptions) {
    // Mode selection: either wrap an existing client or self-construct.
    if (options.client && options.config) {
      throw new CyberSoulError(
        "agent-config-error",
        "CyberSoulAgentOptions: pass either 'client' OR 'config', not both.",
      );
    }
    if (!options.client && !options.config) {
      throw new CyberSoulError(
        "agent-config-error",
        "CyberSoulAgentOptions: must pass either 'client' or 'config'.",
      );
    }

    if (options.client) {
      // Mode 1: wrap existing client.
      this.client = options.client;
    } else {
      // Mode 2: self-construct. Phase 5 — we NO LONGER bake
      // `toolCalling: true` into the config. Instead, the underlying
      // CyberSoulClient auto-detects from the backend LLM template
      // on first use and routes accordingly. The agent's AsyncIterable
      // event API works on BOTH paths — tool-calling when the model
      // supports it, classic JSON-dispatcher when it doesn't.
      const cfg = options.config!;
      this.client = new CyberSoulClientImpl(cfg);
    }

    // Phase 5 — soft capability check. We no longer throw at
    // construction. The agent works on both paths (tool-calling AND
    // classic JSON-dispatcher). When the provider structurally can't
    // do tool-calling (no `chat()` method at all — e.g. a custom
    // minimal provider), we log a hint so the caller knows they're
    // on the classic path. The real per-model detection happens in
    // CyberSoulClient.resolveCapabilities() against the backend template.
    if (!supportsToolCalling((this.client as any).llm)) {
      console.info(
        "[CyberSoulAgent] The LLM provider does not implement chat() (native tool-calling). " +
          "The agent will use the classic JSON-dispatcher path. This is fine — the AsyncIterable event API works on both paths.",
      );
    }

    this.hooks = options.hooks ? [...options.hooks] : [];
    this.customTools = options.tools ? [...options.tools] : [];
    this.systemPromptFragment = options.persona?.systemPromptFragment;
    this.replyFormat = options.persona?.replyFormat;
    this.agentLoopConfig = options.agentLoop;
    this.historyCompactionConfig = options.historyCompaction;
  }

  /**
   * Resolve the effective systemPromptFragment for a turn: caller's
   * per-turn value wins over the agent's persona-level value (so a
   * caller can override or unset it ad-hoc). `undefined` when neither
   * is set → no injection, byte-identical to the legacy prompt.
   */
  private resolveSystemPromptFragment(
    turnLevel: string | undefined,
  ): string | undefined {
    if (turnLevel !== undefined) return turnLevel;
    return this.systemPromptFragment;
  }

  /**
   * Resolve the effective replyFormat for a turn: caller's per-turn
   * value wins over the agent's persona-level value. `undefined` when
   * neither is set → `"default"` behavior, byte-identical prompt.
   */
  private resolveReplyFormat(
    turnLevel: ReplyFormat | undefined,
  ): ReplyFormat {
    if (turnLevel !== undefined) return turnLevel;
    return this.replyFormat ?? "default";
  }

  /**
   * Phase 3.1b — resolve the effective extraTools for a turn. Caller's
   * per-turn value wins over the agent's persona-level value (so a
   * caller can override or unset ad-hoc by passing `[]`). Empty when
   * neither is set → no extra tools registered.
   */
  private resolveExtraTools(
    turnLevel: Tool[] | undefined,
  ): Tool[] {
    if (turnLevel !== undefined) return turnLevel;
    return this.customTools;
  }

  /**
   * Phase 3.3 — resolve the effective agentLoop config. Per-turn wins
   * over constructor-level; null per-turn explicitly disables.
   */
  private resolveAgentLoop(
    turnLevel: AgentLoopConfig | null | undefined,
  ): AgentLoopConfig | null | undefined {
    if (turnLevel !== undefined) return turnLevel;
    return this.agentLoopConfig;
  }

  /**
   * Phase 3.2 — resolve the effective historyCompaction config.
   * Per-turn wins over constructor-level; null per-turn explicitly
   * disables.
   */
  private resolveHistoryCompaction(
    turnLevel: HistoryCompactionConfig | null | undefined,
  ): HistoryCompactionConfig | null | undefined {
    if (turnLevel !== undefined) return turnLevel;
    return this.historyCompactionConfig;
  }

  /**
   * Run one interact turn, returning an async iterable of events.
   *
   * Events fire in the same order the legacy callbacks fire:
   *
   *   1. `text-ready`     — exactly once, after the dispatcher resolves
   *   2. `state-ready`    — once when the PATCH resolves (may fire
   *                         before or after media-ready depending on
   *                         which settles first — both run in parallel)
   *   3. `media-ready`    — zero or more times (once per modality that
   *                         actually generated)
   *   4. `outfit-gifted` / `outfit-worn` — when a wardrobe write succeeds
   *   5. `turn-complete`  — exactly once, last, carrying the full
   *                         `InteractResponse`
   *
   * On a thrown `CyberSoulError`, the iterator rejects — no
   * `turn-complete` is emitted. Callers use `try/catch` around the
   * `for await` loop.
   */
  async *run(params: AgentRunParams): AsyncGenerator<AgentEvent> {
    const queue = new AsyncEventQueue<AgentEvent>();

    // Kick off the turn WITHOUT awaiting — we need to iterate the
    // queue concurrently so events can stream as they fire. The
    // turnPromise settles after every callback has fired; we close
    // the queue when it does.
    const turnPromise = this.client.interact({
      ...params,
      // Phase 3.1 — inject the persona's fragment unless the caller
      // explicitly overrode it at the turn level.
      systemPromptFragment: this.resolveSystemPromptFragment(
        params.systemPromptFragment,
      ),
      // Reply-format convention — persona-level default, per-turn
      // override (the client composes it into the host-fragment slot).
      replyFormat: this.resolveReplyFormat(params.replyFormat),
      // Phase 3.1b — register the agent's custom tools alongside the
      // built-in toolset. Caller's per-turn extraTools (if any) wins
      // over the constructor-level persona tools.
      extraTools: this.resolveExtraTools(params.extraTools),
      // Phase 5 — the agent path NEVER embeds the JSON schema hint.
      // Native tool declarations via toolsPayloadTemplate + constrained
      // decoding enforce the response shape. The schema hint is omitted
      // to save tokens and avoid conflicting with the constrained-
      // decoding mask.
      embedJsonSchemaHint: false,
      // Phase 3.3 — inject the agent's loop config unless overridden.
      agentLoop: this.resolveAgentLoop(params.agentLoop),
      // Phase 3.2 — inject the agent's compaction config unless overridden.
      historyCompaction: this.resolveHistoryCompaction(
        params.historyCompaction,
      ),
      // Phase 4 — forward streaming text deltas as text-delta events.
      onTextDelta: (delta) => {
        queue.push({ type: "text-delta", delta });
      },
      onTextReady: (text, actionText, metadata) => {
        queue.push({
          type: "text-ready",
          text,
          actionText,
          // The legacy callback allows `metadata === undefined`; the
          // event contract requires the field. Default to `{}` so the
          // shape is stable for consumers reading `ev.metadata.*`.
          metadata: metadata ?? {},
        });
      },
      onStateReady: (persisted) => {
        queue.push({ type: "state-ready", persisted });
      },
      onMediaReady: (payload) => {
        queue.push({ type: "media-ready", payload });
      },
      onOutfitGifted: (payload) => {
        queue.push({ type: "outfit-gifted", payload });
      },
      onOutfitWorn: (payload) => {
        queue.push({ type: "outfit-worn", payload });
      },
    });

    // Wire the turn's completion to the queue's close. Two paths:
    //   - Success: emit turn-complete, then close normally.
    //   - Throw: close with error → iterator rejects.
    turnPromise
      .then((response: InteractResponse) => {
        for (const hook of this.hooks) {
          try {
            hook("onTurnComplete", { onTurnComplete: { response } });
          } catch {
            // Hooks are observers; their failures must never abort
            // the turn's event delivery.
          }
        }
        queue.push({ type: "turn-complete", response });
        queue.close();
      })
      .catch((error: unknown) => {
        for (const hook of this.hooks) {
          try {
            hook("onError", { onError: { error } });
          } catch {
            // same — observer failures are swallowed
          }
        }
        queue.closeWithError(error);
      });

    // Babel's async yield* helper masks a rejected next() when the delegate has no throw().
    for await (const event of queue) yield event;
  }

  /**
   * Run one proactive turn. Same event-delivery contract as `run()`
   * but delegates to `client.proactiveInteract()`. The
   * `turn-complete` event carries a `ProactiveResponse`.
   *
   * Skipped proactive turns (spam guard, LLM chose not to reach out)
   * arrive as `turn-complete` with `response.status === "skipped"`.
   */
  async *runProactive(
    params: AgentProactiveParams,
  ): AsyncGenerator<AgentEvent> {
    const queue = new AsyncEventQueue<AgentEvent>();

    const turnPromise = this.client.proactiveInteract({
      ...params,
      systemPromptFragment: this.resolveSystemPromptFragment(
        params.systemPromptFragment,
      ),
      // Reply-format convention — persona-level default, per-turn
      // override (the client composes it into the host-fragment slot).
      replyFormat: this.resolveReplyFormat(params.replyFormat),
      extraTools: this.resolveExtraTools(params.extraTools),
      embedJsonSchemaHint: false,
      historyCompaction: this.resolveHistoryCompaction(
        params.historyCompaction,
      ),
      onTextDelta: (delta) => {
        queue.push({ type: "text-delta", delta });
      },
      onTextReady: (text, actionText, metadata) => {
        queue.push({
          type: "text-ready",
          text,
          actionText,
          metadata: metadata ?? {},
        });
      },
      onStateReady: (persisted) => {
        queue.push({ type: "state-ready", persisted });
      },
      onMediaReady: (payload) => {
        queue.push({ type: "media-ready", payload });
      },
      onOutfitGifted: (payload) => {
        queue.push({ type: "outfit-gifted", payload });
      },
      onOutfitWorn: (payload) => {
        queue.push({ type: "outfit-worn", payload });
      },
    });

    turnPromise
      .then((response: ProactiveResponse) => {
        for (const hook of this.hooks) {
          try {
            hook("onTurnComplete", { onTurnComplete: { response } });
          } catch {
            // observer failures swallowed
          }
        }
        queue.push({ type: "turn-complete", response });
        queue.close();
      })
      .catch((error: unknown) => {
        for (const hook of this.hooks) {
          try {
            hook("onError", { onError: { error } });
          } catch {
            // same
          }
        }
        queue.closeWithError(error);
      });

    for await (const event of queue) yield event;
  }
}
