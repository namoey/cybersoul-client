/**
 * Provider output must pass the same turn contract before it can trigger
 * callbacks, state writes or media. A correction is generation only, never
 * a replay of an already dispatched turn.
 */

import type {
  BaseLLMProvider,
  DispatcherIntent,
  InteractParams,
  LLMToolCall,
  LLMChatResult,
  LLMConversationMessage,
  LLMPlainMessage,
  LLMToolDeclaration,
  OutfitGiftedPayload,
  PersistedDynamicContext,
  ProactiveParams,
} from "../types.js";
import { InteractRequestType, supportsToolCalling, supportsStreaming } from "../types.js";
import type { ToolContext, ToolFailure, AgentLoopConfig, AgentLoopTerminationReason } from "./types.js";
import type { EventStream } from "./eventStream.js";
import {
  buildGenerateImageTool,
  buildGenerateVoiceTool,
  buildGiftOutfitTool,
  buildTriggerEventTool,
  buildUpdateScheduleTool,
  buildUpdateStateTool,
  buildWearOutfitTool,
  decideTurn,
  isTurnTool,
} from "../tools/index.js";
import type {
  GenerateImageResult,
  GenerateVoiceResult,
  GiftOutfitResult,
  TriggerEventResult,
  UpdateStateResult,
} from "../tools/index.js";
import { isRecord } from "../utils/json.utils.js";
import {
  dialogueOnly, extractIntentFromRawText, outputCategory, parseArguments, readDialogueCorrection, stagedWear, type TurnMode,
} from "../tools/extractIntentFromRawText.js";
import { sanitizeTextForVoice } from "../utils/voice.utils.js";
import { normalizeOngoingSceneState } from "../utils/state.utils.js";
import {
  CyberSoulError,
  CyberSoulInvalidOutputError,
  CyberSoulInsufficientPointsError,
  CyberSoulSensitiveContentError,
  CyberSoulWalletError,
} from "../errors.js";

const RETRY_TOOLS = "Return one complete final turn now using the declared tools. Call speak for dialogue and include any related actions in this same response. Do not write markup, reasoning or raw text.";
const RETRY_JSON = "Return one complete JSON object matching the requested schema. Put dialogue in textResponse. No markup, explanation or code fences.";
const RETRY_WEAR = "Return a valid final reply using speak. No outfit has been changed; any pending change was cancelled. For a question about which outfit to choose, recommend one by name without changing. Only if actually changing now, include wear_outfit with the exact wardrobe ID alongside speak. If unsure, ask for clarification. Do not repeat the lookup.";

type Conversation = Array<LLMConversationMessage | LLMPlainMessage>;
type ReadOnlyDispatch = {
  stream?: boolean;
  recall?: (args: Record<string, unknown>) => Promise<unknown>;
  listWardrobe?: () => Promise<unknown>;
};
type InlineDispatch = {
  toolRegistry: import("../tools/toolRegistry.js").ToolRegistry;
  toolCtx: ToolContext;
};

// Keep the original human message last. A synthetic user turn would change
// what the model considers evidence for newly learned user facts.
function correction(messages: LLMPlainMessage[], instruction: string): LLMPlainMessage[] {
  const [first, ...rest] = messages;
  return first?.role === "system"
    ? [{ ...first, content: `${first.content}\n\n${instruction}` }, ...rest]
    : [{ role: "system", content: instruction }, ...messages];
}

/**
 * Result of the dispatcher phase. Mirrors what
 * `dispatchInteractWithRetry` returned.
 */
export interface DispatchResult {
  parsedIntent: DispatcherIntent;
  /**
   * Phase 3.3.1 — when the multi-step loop ran and dispatched media
   * tools (generate_image, generate_voice) inline, this lists which
   * side-effect tools were ALREADY executed so the client can skip
   * re-running them in `runInteractSideEffects`. Prevents double
   * generation.
   *
   * Empty set for single-shot paths (classic JSON-dispatcher, single-
   * shot tool-calling) — those paths need the side-effect layer to
   * run all media.
   */
  loopDispatchedTools?: Set<string>;
  /**
   * Phase 3.3.1 — media URLs generated inline by the loop. When the
   * loop dispatches generate_image/generate_voice, the results are
   * captured here so the client can populate the final
   * InteractResponse without re-running the side-effect layer.
   * The side-effect layer SKIPS these tools (via loopDispatchedTools),
   * so without this capture the URLs would be lost.
   */
  loopMedia?: {
    imageUrl?: string;
    imageMediaId?: string;
    audioUrl?: string;
    audioMediaId?: string;
    durationSec?: number;
    giftedOutfit?: OutfitGiftedPayload;
    /**
     * Typed failures (402 insufficient points, wallet, sensitive
     * content) from media tools the loop dispatched inline. The
     * side-effect layer SKIPS those tools (via loopDispatchedTools),
     * so without this capture the failures — and the in-band
     * `mediaError` they should produce on the final reply — are
     * silently dropped.
     */
    failures: ToolFailure[];
  };
}

/**
 * Result of the side-effect phase. Mirrors what
 * `runInteractMediaTasks` returned (with the `triggered` field added
 * — the legacy code dropped the trigger-event success on the floor;
 * we preserve that by leaving it unused in client.ts, but tracking it
 * here makes Phase 2 observability trivial).
 */
export interface InteractSideEffectResult {
  imageUrl?: string;
  imageMediaId?: string;
  audioUrl?: string;
  audioMediaId?: string;
  durationSec?: number;
  giftedOutfit?: OutfitGiftedPayload;
  triggeredEvent?: NonNullable<DispatcherIntent["triggerEvent"]>;
  firstMediaError: CyberSoulError | null;
  affected: Array<"image" | "voice">;
}

function voiceToolArgs(intent: DispatcherIntent, text: string) {
  const { textForVoice, dynamicArgs, ...style } = intent.voiceArgs ?? {};
  return {
    textForVoice: typeof textForVoice === "string" && textForVoice.trim() ? textForVoice : text,
    dynamicArgs: isRecord(dynamicArgs) ? dynamicArgs : style,
  };
}

function assistantToolTurn(calls: LLMToolCall[], content: string, reasoning: string) {
  return {
    role: "assistant" as const, content, reasoning_content: reasoning,
    tool_calls: calls.map((call, index) => ({
      id: call.id || `call_${index}_${Date.now()}`,
      type: "function",
      function: { name: call.name, arguments: call.arguments || "{}" },
    })),
  };
}

export class AgentHarness {
  constructor(
    private readonly llm: BaseLLMProvider,
    private readonly sink: EventStream,
    private readonly allowSkip = false,
    private readonly modalities?: InteractRequestType[],
    private readonly dialogueCorrection?: (recalled: string[]) => LLMPlainMessage[],
  ) {}

  private get reactiveMode(): TurnMode {
    return this.allowSkip ? "optional" : "reactive";
  }

  private async recoverDialogue(
    result: LLMChatResult, recalled: string[] = [], remaining = true, tokenBudget = Infinity,
  ) {
    const category = outputCategory(result);
    const intent = dialogueOnly(result);
    if (intent) {
      console.warn("[CyberSoulClient] output recovery", category, "kept-dialogue");
      return { kind: "reply" as const, intent };
    }
    if (!remaining || !this.dialogueCorrection) {
      console.warn("[CyberSoulClient] output recovery", category, "iteration-cap");
      throw new CyberSoulInvalidOutputError();
    }
    const messages = this.dialogueCorrection(recalled);
    if (Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4) > tokenBudget) {
      console.warn("[CyberSoulClient] output recovery", category, "token-cap");
      throw new CyberSoulInvalidOutputError();
    }
    const text = await this.llm.generate(messages, 800, 0.2);
    const decision = readDialogueCorrection(text, this.allowSkip);
    console.warn("[CyberSoulClient] output recovery", category, decision.kind);
    if (decision.kind === "invalid") throw new CyberSoulInvalidOutputError();
    return decision;
  }

  // One regeneration, before any writes. Never include a malformed output in
  // the next prompt, and never turn a transport failure into a format retry.
  private async finalTurn(mode: TurnMode, request: (retry: boolean) => Promise<LLMChatResult>) {
    for (const retry of [false, true]) {
      const result = await request(retry);
      const decision = decideTurn(result, mode, this.modalities);
      if (decision.kind !== "invalid") return decision;
      // A text-only correction cannot confirm a classic JSON wardrobe action.
      if (!retry && extractIntentFromRawText(result.textResponse)?.wearOutfit) continue;
      if (!retry && mode !== "proactive" && this.dialogueCorrection) return this.recoverDialogue(result);
    }
    throw new CyberSoulInvalidOutputError();
  }

  async runInteractDispatch(promptMessages: LLMPlainMessage[]): Promise<DispatchResult> {
    const decision = await this.finalTurn(this.reactiveMode, async retry => ({
      textResponse: await this.llm.generate(
        retry ? correction(promptMessages, RETRY_JSON) : promptMessages,
        15000, retry ? 0.2 : 0.7,
      ),
      toolCalls: [],
    }));
    return { parsedIntent: decision.intent };
  }

  /* ============================================================ */
  /* Phase 2 — native tool-calling dispatch path                  */
  /* ============================================================ */

  /**
   * Throw a typed `CyberSoulError` (kind `"llm-capability-mismatch"`)
   * if the configured LLM provider doesn't implement `chat()`.
   *
   * Called at the top of both tool-calling dispatch methods so a
   * capability mismatch surfaces as an actionable, typed error
   * instead of a confusing `TypeError: this.llm.chat is not a
   * function` from the non-null assertion at the call site. The
   * error is a `CyberSoulError` (not a plain `Error`) so `client.ts`'s
   * outer catch re-throws it instead of wrapping it in the legacy
   * `{ status: "error" }` envelope — callers can branch on
   * `instanceof CyberSoulError` + `err.kind`.
   *
   * The error message is intentionally prescriptive — it tells the
   * operator exactly which knob to turn (unset
   * `capabilities.toolCalling` to fall back to the JSON-dispatcher).
   * This is the Scenario-D fix from the Phase 2.1 design review.
   */
  private assertToolCallingSupported(): void {
    if (!supportsToolCalling(this.llm)) {
      throw new CyberSoulError(
        "llm-capability-mismatch",
        "Tool-calling dispatch path selected (llmConfig.capabilities.toolCalling === true) but the LLM provider does not implement chat(). Either implement chat() on the provider, or unset capabilities.toolCalling to fall back to the JSON-dispatcher path.",
      );
    }
  }

  /**
   * Phase 3.1c — wrap a tool execution with `tool-call` + `tool-result`
   * events so `CyberSoulAgent` consumers see each side-effect fire on
   * the AsyncIterable surface. The events are emitted BEFORE the
   * executor starts and AFTER it settles, regardless of success or
   * failure — consumers always see the closing `tool-result`.
   *
   * Result shape:
   *   - Success → `{ type: "tool-result", tool, result: <TResult> }`
   *   - Failure → `{ type: "tool-result", tool, result: { __error: ... } }`
   *
   * The error is re-thrown after emission so the harness's existing
   * typed-error-capture logic (`captureMediaError` etc.) still runs.
   * Events are an OBSERVATION channel — they do not change the
   * control flow of the side-effect layer.
   *
   * For backward compatibility with `client.ts` callers using the
   * legacy EventStream, the EventStream treats `tool-call` /
   * `tool-result` as no-op (no legacy callback to fan out to) — only
   * `CyberSoulAgent` consumers actually see them via the
   * AsyncEventQueue.
   */
  private async withToolEvents<T>(
    toolName: string,
    args: Record<string, unknown>,
    exec: () => Promise<T>,
  ): Promise<T> {
    this.sink.emit({ type: "tool-call", tool: toolName, args });
    try {
      const result = await exec();
      this.sink.emit({ type: "tool-result", tool: toolName, result });
      return result;
    } catch (e) {
      this.sink.emit({
        type: "tool-result",
        tool: toolName,
        result: {
          __error: e instanceof Error ? e.message : String(e),
          __kind: e instanceof CyberSoulError ? e.kind : undefined,
        },
      });
      throw e;
    }
  }

  /** Without the general agent loop, only wardrobe reads and staging may continue a turn. */
  async runInteractDispatchWithTools(
    promptMessages: Array<{ role: string; content: string }>,
    toolDeclarations: import("../types.js").LLMToolDeclaration[],
    listWardrobe?: () => Promise<unknown>,
  ): Promise<DispatchResult> {
    return this.runNativeLoop(promptMessages, toolDeclarations, this.reactiveMode, {}, { listWardrobe });
  }

  /**
   * Phase 2 native tool-calling proactive dispatcher. Mirrors
   * `runProactiveDispatch`'s return shape so the proactive gating in
   * client.ts stays untouched.
   *
   * Same capability contract as `runInteractDispatchWithTools`:
   * throws `CyberSoulError` (kind `"llm-capability-mismatch"`) if the
   * provider doesn't implement `chat()`.
   */
  async runProactiveDispatchWithTools(
    promptMessages: Array<{ role: string; content: string }>,
    toolDeclarations: import("../types.js").LLMToolDeclaration[],
    recall?: (args: Record<string, unknown>) => Promise<unknown>,
    listWardrobe?: () => Promise<unknown>,
  ): Promise<
    | { kind: "skip"; reason: string }
    | { kind: "proceed"; intent: DispatcherIntent }
  > {
    const { parsedIntent } = await this.runNativeLoop(promptMessages, toolDeclarations, "proactive", {}, { recall, listWardrobe });
    return parsedIntent.shouldSkipProactive
      ? { kind: "skip", reason: parsedIntent.skipReason || "Character chose not to reach out." }
      : { kind: "proceed", intent: parsedIntent };
  }

  /* ============================================================ */
  /* Phase 3.3 — multi-step agent dispatch loop                   */
  /* ============================================================ */

  /**
   * Lookups continue the loop. Built-ins form one terminal batch:
   * validate everything, then dispatch once without another inference.
   *
   * Tool dispatch reuses the existing `withToolEvents` helper, so
   * `tool-call` / `tool-result` events fire for EVERY tool call
   * across every iteration — `CyberSoulAgent` consumers see the full
   * trajectory.
   *
   * SAFETY RAILS (cannot be disabled):
   *   - `maxIterations` (default 5): hard stop on iteration count.
   *   - `maxTotalTokensEstimate` (default 50000): best-effort cost
   *     guard using the 4-chars-≈-1-token heuristic.
   *
   * A cap without a final decision is not a successful turn.
   *
   * Capability contract: same as `runInteractDispatchWithTools` —
   * pre-check `supportsToolCalling(this.llm)`.
   *
   * @param promptMessages Initial {system, user} pair.
   * @param toolDeclarations Tools the LLM may call.
   * @param toolRegistry Resolves tool names → executors. Tools not in
   *   the registry are skipped (their result is an error JSON).
   * @param toolCtx Context passed to every tool executor.
   * @param loopOpts Loop config. Undefined → loop OFF (use
   *   `runInteractDispatchWithTools` instead). The caller chooses.
   */
  async runInteractDispatchLoop(
    promptMessages: Array<{ role: string; content: string }>,
    toolDeclarations: import("../types.js").LLMToolDeclaration[],
    toolRegistry: import("../tools/toolRegistry.js").ToolRegistry,
    toolCtx: ToolContext,
    loopOpts: AgentLoopConfig,
    allowSkip = this.allowSkip,
  ): Promise<DispatchResult> {
    return this.runNativeLoop(promptMessages, toolDeclarations, allowSkip ? "optional" : "reactive",
      loopOpts, { toolRegistry, toolCtx });
  }

  private async runNativeLoop(
    promptMessages: LLMPlainMessage[], toolDeclarations: LLMToolDeclaration[],
    mode: TurnMode, loopOpts: AgentLoopConfig, dispatch: InlineDispatch | ReadOnlyDispatch,
  ): Promise<DispatchResult> {
    const inline = "toolRegistry" in dispatch ? dispatch : undefined;
    const readers = "toolRegistry" in dispatch ? undefined : dispatch;
    const reader = (name: string) => name === "list_wardrobe" ? readers?.listWardrobe
      : name === "recall_chat_history" ? readers?.recall : undefined;
    if (!readers?.stream) this.assertToolCallingSupported();
    let lookupUsed = false;

    const maxIterations = loopOpts.maxIterations ?? 5;
    const maxTokens = loopOpts.maxTotalTokensEstimate ?? 50000;

    // Mutable conversation history — we append assistant tool-call
    // echoes + tool-result messages as the loop progresses. Start
    // from the initial prompt pair.
    const conversation: Conversation = [...promptMessages];
    const recalled: string[] = [];
    let repair: string | undefined;
    let requestedWear = false;
    let pendingWear: DispatcherIntent | undefined;
    // DeepSeek thinking mode: the most recent non-empty reasoning_content
    // seen from the model across iterations. Carried forward onto
    // assistant tool-call echoes when the current turn produced no
    // reasoning (the model doesn't always think before a tool call).
    // See the assistant-echo comment below for why the field must be
    // present on every tool_call-bearing assistant message.
    let lastReasoningContent = "";
    // Track which side-effect tools the loop already executed so the
    // client can skip re-running them.
    const loopDispatchedTools = new Set<string>();
    // Capture media results from inline tool dispatches so the client
    // can populate the final response without re-running side-effects.
    const loopMedia: {
      imageUrl?: string;
      imageMediaId?: string;
      audioUrl?: string;
      audioMediaId?: string;
      durationSec?: number;
      giftedOutfit?: OutfitGiftedPayload;
      failures: ToolFailure[];
    } = { failures: [] };
    let totalChars = conversation.reduce(
      (sum, m) => sum + (m.content?.length ?? 0),
      0,
    );

    let termination: AgentLoopTerminationReason = "no-tool-calls";

    for (let iter = 1; iter <= maxIterations; iter++) {
      // Cost guard — check BEFORE the LLM call so we don't blow the
      // budget on the iteration that would exceed it.
      const estimatedTokens = Math.ceil(totalChars / 4);
      if (estimatedTokens > maxTokens) {
        termination = "max-tokens";
        console.warn(
          `[CyberSoulClient] Agent loop terminated: token estimate ${estimatedTokens} exceeds cap ${maxTokens} (iteration ${iter}/${maxIterations}).`,
        );
        break;
      }

      const messages = repair ? correction(conversation, repair) : conversation;
      const tools = repair || (readers && lookupUsed)
        ? toolDeclarations.filter(tool => isTurnTool(tool.name)) : toolDeclarations;
      const result = readers?.stream ? await this.readStream(messages, tools) : await this.llm.chat!({
        messages, tools,
        maxTokens: mode === "proactive" ? 800 : 15000,
        temperature: repair ? 0.2 : mode === "proactive" ? 0.5 : 0.7,
      });

      const decision = decideTurn(result, mode, this.modalities);
      if (decision.kind === "skip") return { parsedIntent: decision.intent };
      lastReasoningContent = result.reasoningContent?.trim() || lastReasoningContent;
      const wear = stagedWear(result);
      if (wear && !pendingWear && (inline?.toolRegistry.get("wear_outfit") || readers?.listWardrobe)) {
        // Stage only: a skip, malformed follow-up or exhausted budget must not change clothing.
        pendingWear = wear;
        const echo = assistantToolTurn(result.toolCalls, "", lastReasoningContent);
        conversation.push(echo);
        totalChars += echo.reasoning_content.length;
        for (const call of echo.tool_calls) {
          const content = '{"status":"pending","next":"Call speak to complete the turn. Do not repeat pending actions."}';
          conversation.push({ role: "tool", toolCallId: call.id, content });
          totalChars += call.function.arguments.length + content.length;
        }
        continue;
      }
      if (decision.kind === "reply" && pendingWear && !decision.intent.triggerEvent && !decision.intent.giftOutfit) {
        if (!decision.intent.wearOutfit || decision.intent.wearOutfit.outfitId === pendingWear.wearOutfit?.outfitId) {
          decision.intent.wearOutfit ??= pendingWear.wearOutfit;
          if (pendingWear.stateUpdate) {
            decision.intent.stateUpdate = { ...pendingWear.stateUpdate, ...decision.intent.stateUpdate };
          }
          decision.intent.userAnalysis ??= pendingWear.userAnalysis;
          decision.intent.followUpInMins ??= pendingWear.followUpInMins;
        }
      }
      const lookups = repair || (readers && lookupUsed) ? [] : result.toolCalls.filter(call =>
        !isTurnTool(call.name) && (inline?.toolRegistry.get(call.name) || reader(call.name)) && parseArguments(call));
      const invalidFinal = decision.kind === "invalid" && !lookups.length;
      const missingWear = decision.kind === "reply" && requestedWear && !decision.intent.wearOutfit && !repair;
      const hasWear = result.toolCalls.some(call => call.name === "wear_outfit");
      if (missingWear || (invalidFinal && (hasWear || pendingWear || requestedWear || repair === RETRY_WEAR))) {
        const canRepair = !repair && iter < maxIterations;
        console.warn("[CyberSoulClient] wardrobe decision", missingWear ? "missing-action" : outputCategory(result),
          pendingWear ? "staged" : "lookup", canRepair ? "retry" : "exhausted");
        if (!canRepair) throw new CyberSoulInvalidOutputError();
        // A repaired recommendation must not commit a staged change from the rejected turn.
        pendingWear = undefined;
        repair = RETRY_WEAR;
        totalChars += repair.length;
        continue;
      }
      if (invalidFinal) {
        if (this.dialogueCorrection) {
          // The recovery below abandons the model's tool batch. The
          // update_state PATCH is cheap, server-validated and carries the
          // userAnalysis facts the codex is built from — execute any
          // parseable update_state call before dropping the batch, or every
          // recovered turn silently loses the user facts the model did
          // extract. Media tools stay excluded: they only run on valid turns.
          if (inline) await this.preserveStateWrites(result, inline.toolRegistry, inline.toolCtx, loopDispatchedTools);
          const recovered = await this.recoverDialogue(result, recalled, iter < maxIterations, maxTokens);
          return { parsedIntent: recovered.intent, loopDispatchedTools, loopMedia };
        }
        if (repair || iter === maxIterations) {
          // Same preservation before the hard failure: the reply dies, the
          // learned facts should not.
          if (inline) await this.preserveStateWrites(result, inline.toolRegistry, inline.toolCtx, loopDispatchedTools);
          throw new CyberSoulInvalidOutputError();
        }
        repair = RETRY_TOOLS;
        totalChars += RETRY_TOOLS.length;
        continue;
      }
      // Wear turns commit through the same client gate as classic JSON, before
      // any state, speech or media. Proactive media still needs host authorization.
      if (decision.kind === "reply" && (!inline || decision.intent.wearOutfit || !result.toolCalls.length)) {
        return { parsedIntent: decision.intent, loopDispatchedTools, loopMedia };
      }
      // Speculative writes alongside a lookup are not a final decision.
      const calls = lookups.length ? (inline ? lookups : lookups.slice(0, 1)) : result.toolCalls;
      if (lookups.length) lookupUsed = true;

      // Echo the assistant's tool-call turn back into the conversation.
      // OpenAI/DeepSeek REQUIRE the assistant message to carry the
      // actual tool_calls array (not a text summary) so the provider
      // can correlate each subsequent tool-result message to its
      // originating call via tool_call_id.
      //
      // CRITICAL for DeepSeek thinking mode: the `reasoning_content`
      // field MUST be present on EVERY assistant message that carries
      // tool_calls. DeepSeek returns 400 "The reasoning_content in the
      // thinking mode must be passed back to the API" otherwise. The
      // model sometimes legitimately omits reasoning on a tool-call
      // turn (it's not required to think before every tool call), so
      // we CANNOT rely on `result.reasoningContent` being populated.
      // When it's empty, carry forward the most recent non-empty
      // reasoning seen earlier in the loop — DeepSeek wants the
      // reasoning thread preserved across the tool-call sequence, and
      // the last thinking turn is the best available approximation.
      // If no reasoning has been seen at all yet (first turn, no
      // thinking), fall back to an empty string so the FIELD is
      // present even if the VALUE is empty (satisfies the "must be
      // passed back" contract).
      const echo = assistantToolTurn(calls, "", lastReasoningContent);
      conversation.push(echo);
      totalChars += echo.reasoning_content.length + calls.reduce((n, call) => n + call.arguments.length, 0);
      const callIds = echo.tool_calls.map(call => call.id);

      // Pre-scan: detect whether this iteration includes voice/image
      // generation alongside speak. This lets us set willGenerateVoice
      // on the speak text-ready event so the UI can suppress the early
      // text bubble (avoiding the text→voice flicker).
      const hasVoiceInIteration = calls.some(
        (c) => c.name === "generate_voice",
      );

      // Dispatch each tool call via the registry. Run them
      // concurrently — most tools are independent within one
      // iteration. Errors are captured as JSON error objects so the
      // model can react to them on the next iteration.
      const toolResultPromises = calls.map(async (call) => {
        const tool = inline?.toolRegistry.get(call.name);
        const lookup = reader(call.name);
        let resultStr: string;
        if (!tool && !lookup) {
          resultStr = JSON.stringify({
            __error: `Unknown tool: ${call.name}`,
          });
        } else {
          try {
            const args = parseArguments(call);
            if (!args) throw new CyberSoulInvalidOutputError();
            if (call.name === "speak" && decision.kind === "reply") {
              this.sink.emit({
                type: "text-ready",
                text: decision.intent.textResponse!,
                actionText: decision.intent.actionText,
                metadata: {
                  ...(inline?.toolCtx.params.companionMode && decision.intent.companion && { companion: decision.intent.companion }),
                  willGenerateVoice: hasVoiceInIteration,
                },
              });
            }

            if (isTurnTool(call.name)) loopDispatchedTools.add(call.name);
            const r = await this.withToolEvents(call.name, args, () => {
              if (lookup) return lookup(args);
              if (!tool || !inline) throw new CyberSoulInvalidOutputError();
              return tool.execute(args, inline.toolCtx);
            });
            if (call.name === "list_wardrobe" && args.purpose === "wear" &&
                isRecord(r) && Array.isArray(r.outfits) && r.outfits.length) {
              requestedWear = true;
            }
            resultStr = decision.kind === "reply" ? "" : JSON.stringify(r ?? null);

            // Capture media/gift results from inline dispatches so the
            // client can populate the final response without re-running
            // the side-effect layer (which skips these tools).
            if (call.name === "generate_image" && r) {
              const ir = r as GenerateImageResult;
              if (ir.imageUrl) loopMedia.imageUrl = ir.imageUrl;
              if (ir.imageMediaId) loopMedia.imageMediaId = ir.imageMediaId;
            } else if (call.name === "generate_voice" && r) {
              const vr = r as GenerateVoiceResult;
              if (vr.audioUrl) loopMedia.audioUrl = vr.audioUrl;
              if (vr.audioMediaId) loopMedia.audioMediaId = vr.audioMediaId;
              if (vr.durationSec) loopMedia.durationSec = vr.durationSec;
            } else if (call.name === "gift_outfit" && r) {
              const gr = r as GiftOutfitResult;
              if (gr.giftedOutfit) loopMedia.giftedOutfit = gr.giftedOutfit;
            }
            // Typed-failure capture is deliberately NOT name-gated: any
            // tool that charges points (generate_image / generate_voice
            // today; future paid primitives such as video tomorrow) must
            // surface its typed failures (402 insufficient points, wallet,
            // sensitive content) through this envelope. The side-effect
            // layer skips loop-dispatched tools, so without this capture
            // their failures are silently dropped.
            const toolFailure = (r as { failure?: ToolFailure } | undefined)
              ?.failure;
            if (toolFailure) loopMedia.failures.push(toolFailure);
          } catch (e) {
            if (isTurnTool(call.name) || call.name === "list_wardrobe") throw e;
            resultStr = JSON.stringify({
              __error: e instanceof Error ? e.message : String(e),
            });
          }
        }
        return resultStr;
      });

      const toolResults = await Promise.all(toolResultPromises);

      if (decision.kind === "reply") {
        return { parsedIntent: decision.intent, loopDispatchedTools, loopMedia };
      }
      for (let i = 0; i < toolResults.length; i++) {
        const resultStr = toolResults[i];
        if (calls[i].name === "recall_chat_history" || calls[i].name === "list_wardrobe") recalled.push(resultStr);
        // Use the stable ID from the assistant message's tool_calls
        // array so the provider can correlate.
        const toolCallId = callIds[i];
        conversation.push({
          role: "tool",
          toolCallId,
          content: resultStr,
        });
        totalChars += resultStr.length;
      }

      // If this was the last allowed iteration, terminate with the cap.
      if (iter === maxIterations) {
        termination = "max-iterations";
        console.warn(
          `[CyberSoulClient] Agent loop terminated: max iterations (${maxIterations}) reached.`,
        );
      }
    }

    if (termination === "max-iterations" || termination === "max-tokens") {
      // The hook channel is the EventStream's sink. We don't have a
      // direct hook list here; emit a synthetic tool-result that
      // surfaces the cap so consumers see it.
      this.sink.emit({
        type: "tool-result",
        tool: "__agent_loop__",
        result: {
          __termination: termination,
          __warning: `Agent loop terminated via safety cap (${termination}).`,
        },
      });
    }

    throw new CyberSoulInvalidOutputError();
  }

  /* ============================================================ */
  /* Phase 4 — streaming text dispatch                            */
  /* ============================================================ */

  /**
   * Phase 4 — streaming text dispatch (see
   * cybersoul-service/doc/cybersoul-client-agent-harness-tech-approach.md
   * §4 Phase 4). Uses `provider.chatStream()` to get text deltas as
   * they arrive, emitting `text-delta` events through the sink so
   * `CyberSoulAgent` consumers see the "typing" effect in real time.
   *
   * Provider chunks are not yet dialogue. Buffer until validation, then
   * publish only the approved text, never a prefix of a rejected payload.
   *
   * Capability contract: pre-check `supportsStreaming(this.llm)`.
   *
   * @param promptMessages Same {system, user} pair as other dispatchers.
   * @param toolDeclarations For tool-calling providers; pass [] if N/A.
   */
  async runInteractDispatchStream(
    promptMessages: Array<{ role: string; content: string }>,
    toolDeclarations: import("../types.js").LLMToolDeclaration[],
    listWardrobe?: () => Promise<unknown>,
  ): Promise<DispatchResult> {
    if (!supportsStreaming(this.llm)) {
      throw new CyberSoulError(
        "llm-capability-mismatch",
        "Streaming dispatch path selected (llmConfig.capabilities.streaming === true) but the LLM provider does not implement chatStream(). Either implement chatStream() on the provider, or unset capabilities.streaming.",
      );
    }

    const { parsedIntent } = await this.runNativeLoop(promptMessages, toolDeclarations, this.reactiveMode, {},
      { stream: true, listWardrobe });
    if (parsedIntent.textResponse && !parsedIntent.wearOutfit) {
      this.sink.emit({ type: "text-delta", delta: parsedIntent.textResponse });
    }
    return { parsedIntent };
  }

  private async readStream(
    promptMessages: LLMPlainMessage[],
    toolDeclarations: import("../types.js").LLMToolDeclaration[],
  ): Promise<LLMChatResult> {
    let fullText = "";
    let stopReason: string | undefined;
    let reasoningContent: string | undefined;
    const allToolCalls: import("../types.js").LLMToolCall[] = [];

    for await (const ev of this.llm.chatStream!({
      messages: promptMessages, tools: toolDeclarations, maxTokens: 15000, temperature: 0.7,
    })) {
      switch (ev.type) {
        case "text-delta":
          fullText += ev.delta;
          break;
        case "tool-call":
          allToolCalls.push(ev.toolCall);
          break;
        case "message-complete":
          stopReason = ev.stopReason;
          reasoningContent = ev.reasoningContent;
          fullText = ev.textResponse;
          allToolCalls.length = 0;
          allToolCalls.push(...ev.toolCalls);
          break;
        case "error":
          throw ev.error;
      }
    }
    return { textResponse: fullText, toolCalls: allToolCalls, stopReason, reasoningContent };
  }

  async runProactiveDispatch(
    promptMessages: Array<{ role: string; content: string }>,
  ): Promise<
    | { kind: "skip"; reason: string }
    | { kind: "proceed"; intent: DispatcherIntent }
  > {
    const decision = await this.finalTurn("proactive", async retry => ({
      textResponse: await this.llm.generate(
        retry ? correction(promptMessages, RETRY_JSON) : promptMessages,
        800, retry ? 0.2 : 0.5,
      ),
      toolCalls: [],
    }));
    return decision.kind === "skip"
      ? { kind: "skip", reason: decision.intent.skipReason || "Character chose not to reach out." }
      : { kind: "proceed", intent: decision.intent };
  }

  /* ============================================================ */
  /* Phase 1 — side-effect orchestration                          */
  /* ============================================================ */

  /**
   * Reproduce `startInteractStateUpdate` byte-for-byte.
   *
   * Kicks off the dynamic-context PATCH in parallel with everything
   * else. Returns the in-flight promise (awaited at the end of the
   * turn to surface the server-authoritative snapshot). Also wires
   * `state-ready` via EventStream so the UI updates temperature/stage
   * the moment the PATCH resolves — independent of (potentially slow)
   * image generation. The "fire `{}` even when the PATCH fails or
   * there's nothing to send" behavior from §5.4 item 2 is preserved.
   */
  /**
   * Execute a parseable `update_state` call from a tool batch the loop is
   * about to abandon (invalid batch → dialogue recovery or hard failure).
   * The PATCH is the only channel userAnalysis facts reach the codex
   * through, so dropping the batch must not drop them. Idempotent guard:
   * only runs when the loop has not already dispatched update_state, and
   * marks it dispatched so the client skips its own re-run.
   */
  private async preserveStateWrites(
    result: LLMChatResult,
    toolRegistry: import("../tools/toolRegistry.js").ToolRegistry,
    toolCtx: ToolContext,
    loopDispatchedTools: Set<string>,
  ): Promise<void> {
    if (loopDispatchedTools.has("update_state")) return;
    const call = result.toolCalls.find(c => c.name === "update_state");
    if (!call) return;
    const args = parseArguments(call);
    if (!args) return;
    const tool = toolRegistry.get("update_state");
    if (!tool) return;
    loopDispatchedTools.add("update_state");
    try {
      await this.withToolEvents("update_state", args, () => tool.execute(args, toolCtx));
    } catch {
      // Non-fatal by design — update_state's legacy semantics are
      // null-on-failure and the turn is already being recovered.
    }
  }

  startInteractStateUpdate(
    parsedIntent: DispatcherIntent,
    toolCtx: ToolContext,
  ): Promise<PersistedDynamicContext | null> {
    let persistedStatePromise: Promise<PersistedDynamicContext | null> =
      Promise.resolve(null);

    if (parsedIntent.stateUpdate || parsedIntent.userAnalysis) {
      const updateState = buildUpdateStateTool().execute(
        {
          stateUpdate: parsedIntent.stateUpdate,
          userAnalysis: parsedIntent.userAnalysis,
        },
        toolCtx,
      );
      // unwrap the tool's { persisted } envelope so the returned promise
      // has the same type as the legacy startInteractStateUpdate.
      persistedStatePromise = updateState.then((r: UpdateStateResult) => r.persisted);
    }

    // Wire onStateReady with the legacy "fire {} on failure / no-op" pattern.
    persistedStatePromise
      .then((persisted) => {
        this.sink.emit({
          type: "state-ready",
          persisted: persisted ?? {},
        });
      })
      .catch(() => {
        this.sink.emit({ type: "state-ready", persisted: {} });
      });

    return persistedStatePromise;
  }

  /**
   * Reproduce `startProactiveStateUpdate` byte-for-byte. Mirrors the
   * interact path but only fires on `stateUpdate` (proactive turns
   * never emit `userAnalysis`).
   */
  startProactiveStateUpdate(
    parsedIntent: DispatcherIntent,
    toolCtx: ToolContext,
  ): Promise<PersistedDynamicContext | null> {
    let persistedStatePromise: Promise<PersistedDynamicContext | null> =
      Promise.resolve(null);

    if (parsedIntent.stateUpdate) {
      const updateState = buildUpdateStateTool().execute(
        { stateUpdate: parsedIntent.stateUpdate },
        toolCtx,
      );
      persistedStatePromise = updateState.then((r: UpdateStateResult) => r.persisted);
    }

    persistedStatePromise
      .then((persisted) => {
        this.sink.emit({
          type: "state-ready",
          persisted: persisted ?? {},
        });
      })
      .catch(() => {
        this.sink.emit({ type: "state-ready", persisted: {} });
      });

    return persistedStatePromise;
  }

  /**
   * Reproduce `runInteractMediaTasks` byte-for-byte.
   *
   * Dispatches the four side-effect branches (triggerEvent, giftOutfit,
   * image, voice) in parallel via Promise.all, capturing typed media
   * failures into `firstMediaError` / `affected` and swallowing
   * everything else. Each successful branch emits its
   * media-ready / outfit-gifted event via the EventStream with the
   * same args the legacy code passed to the callbacks.
   *
   * The harness decides which branches to dispatch by mirroring the
   * legacy gating:
   *   - triggerEvent: dispatched iff parsedIntent.triggerEvent is set.
   *   - giftOutfit:   dispatched iff the LLM emitted a valid
   *                    giftOutfit.descriptionText.
   *   - image:        dispatched iff `types.includes(IMAGE)` AND
   *                    (`!isAuto` OR parsedIntent.imageParams is set).
   *   - voice:        dispatched iff `types.includes(VOICE)` AND
   *                    (`!isAuto` OR parsedIntent.voiceArgs is set),
   *                    using the resolved text response (sanitized +
   *                    "..." fallback inside the tool).
   */
  async runInteractSideEffects(
    ctx: { types: InteractRequestType[]; isAuto: boolean },
    parsedIntent: DispatcherIntent,
    params: InteractParams,
    resolvedTextResponse: string,
    toolCtx: ToolContext,
    /**
     * Phase 3.3.1 — when the multi-step loop already dispatched
     * certain tools inline (e.g. generate_image, generate_voice),
     * this set contains their names. The side-effect layer SKIPS
     * them to prevent double generation. Undefined or empty for
     * single-shot paths.
     */
    dispatchedTools?: Set<string>,
  ): Promise<InteractSideEffectResult> {
    const skip = new Set(dispatchedTools ?? []);
    let imageUrl: string | undefined = undefined;
    let imageMediaId: string | undefined = undefined;
    let audioUrl: string | undefined = undefined;
    let audioMediaId: string | undefined = undefined;
    let durationSec: number | undefined = undefined;
    let giftedOutfit: OutfitGiftedPayload | undefined = undefined;
    let triggeredEvent: NonNullable<DispatcherIntent["triggerEvent"]> | undefined;

    const affected: Array<"image" | "voice"> = [];
    let firstMediaError: CyberSoulError | null = null;
    const captureMediaError = (
      modality: "image" | "voice",
      failure: ToolFailure | undefined,
    ): void => {
      if (!failure) return;
      const e = failure.error;
      // Retain ANY typed CyberSoulError so non-wallet/non-sensitive
      // failures (network, timeout, generic API error) still surface
      // in-band as `mediaError` instead of being silently dropped.
      // `buildMediaError` maps the un-typed ones to `kind: "unknown"`,
      // which the host app renders as a friendly generic bubble.
      if (!(e instanceof CyberSoulError)) {
        return;
      }
      if (!affected.includes(modality)) {
        affected.push(modality);
      }
      if (!firstMediaError) firstMediaError = e;
    };

    const tasks: Promise<unknown>[] = [];

    // [1] triggerEvent — same catch-and-swallow as the legacy code.
    if (parsedIntent.triggerEvent && !skip.has("trigger_event")) {
      const triggerEvent = buildTriggerEventTool();
      tasks.push(
        this.withToolEvents("trigger_event", parsedIntent.triggerEvent as Record<string, unknown>, () =>
          triggerEvent.execute(parsedIntent.triggerEvent!, toolCtx),
        )
          .then((r: TriggerEventResult) => {
            if (r.triggered) triggeredEvent = r.triggered;
          }),
      );
    }

    // [1b] scheduleRefresh — reality diverged from the plan (e.g. the story
    // advanced to an unplanned in-person encounter). Fire-and-forget with
    // the same swallow semantics; the backend recomputes asynchronously and
    // throttles repeats, so nothing is awaited back into the turn.
    if (parsedIntent.scheduleRefresh && !skip.has("update_schedule")) {
      const updateSchedule = buildUpdateScheduleTool();
      tasks.push(
        this.withToolEvents("update_schedule", parsedIntent.scheduleRefresh as Record<string, unknown>, () =>
          updateSchedule.execute(parsedIntent.scheduleRefresh!, toolCtx),
        ),
      );
    }

    // [2] giftOutfit — same validation + capture as the legacy code.
    if (
      !params.outfitAlreadyDelivered &&
      !skip.has("gift_outfit") &&
      parsedIntent.giftOutfit &&
      typeof parsedIntent.giftOutfit === "object" &&
      typeof parsedIntent.giftOutfit.descriptionText === "string" &&
      parsedIntent.giftOutfit.descriptionText.trim().length > 0
    ) {
      const giftOutfit = buildGiftOutfitTool(this.sink);
      const giftArgs = { descriptionText: parsedIntent.giftOutfit.descriptionText };
      tasks.push(
        this.withToolEvents("gift_outfit", giftArgs, () =>
          giftOutfit.execute(giftArgs, toolCtx),
        )
          .then((r: GiftOutfitResult) => {
            if (r.giftedOutfit) giftedOutfit = r.giftedOutfit;
          }),
      );
    }

    // [3] image — mirrors the legacy shouldGenerateImage gate.
    // Skip if the loop already dispatched generate_image inline.
    const shouldGenerateImage =
      !skip.has("generate_image") &&
      ctx.types.includes(InteractRequestType.IMAGE) &&
      (!ctx.isAuto || !!parsedIntent.imageParams);
    if (shouldGenerateImage) {
      const imagePayload =
        parsedIntent.imageParams && typeof parsedIntent.imageParams === "object"
          ? parsedIntent.imageParams
          : { mode: "full-prompt", full_prompt: resolvedTextResponse };
      const imageArgs = imagePayload as Record<string, unknown>;

      const generateImage = buildGenerateImageTool(this.sink);
      tasks.push(
        this.withToolEvents("generate_image", imageArgs, () =>
          generateImage.execute(imageArgs, toolCtx),
        )
          .then((r: GenerateImageResult) => {
            imageUrl = r.imageUrl;
            imageMediaId = r.imageMediaId;
            captureMediaError("image", r.failure);
          }),
      );
    }

    // [4] voice — mirrors the legacy shouldGenerateVoice gate.
    // Skip if the loop already dispatched generate_voice inline.
    const shouldGenerateVoice =
      !skip.has("generate_voice") &&
      ctx.types.includes(InteractRequestType.VOICE) &&
      (!ctx.isAuto || !!parsedIntent.voiceArgs);
    if (shouldGenerateVoice) {
      const voiceArgs = voiceToolArgs(parsedIntent, resolvedTextResponse);

      const generateVoice = buildGenerateVoiceTool(this.sink);
      tasks.push(
        this.withToolEvents("generate_voice", voiceArgs, () =>
          generateVoice.execute(voiceArgs, toolCtx),
        )
          .then((r: GenerateVoiceResult) => {
            audioUrl = r.audioUrl;
            audioMediaId = r.audioMediaId;
            durationSec = r.durationSec;
            captureMediaError("voice", r.failure);
          }),
      );
    }

    await Promise.all(tasks);

    return {
      imageUrl,
      imageMediaId,
      audioUrl,
      audioMediaId,
      durationSec,
      giftedOutfit,
      triggeredEvent,
      firstMediaError,
      affected,
    };
  }

  async runProactiveMediaTask(
    kind: "image" | "voice",
    parsedIntent: DispatcherIntent,
    toolCtx: ToolContext,
  ): Promise<GenerateImageResult & GenerateVoiceResult> {
    if (kind === "image") {
      return buildGenerateImageTool(this.sink).execute(parsedIntent.imageParams, toolCtx);
    }
    return buildGenerateVoiceTool(this.sink).execute(
      voiceToolArgs(parsedIntent, parsedIntent.textResponse ?? ""), toolCtx,
    );
  }

  /**
   * Reproduce the proactive gift-outfit path. Mirrors the legacy
   * `processGiftOutfit` invocation (returns the payload or undefined
   * on failure / nothing-to-gift; outfit-gifted event fires from
   * inside the tool).
   */
  async runProactiveGiftOutfit(
    parsedIntent: DispatcherIntent,
    toolCtx: ToolContext,
  ): Promise<OutfitGiftedPayload | undefined> {
    const giftOutfit = buildGiftOutfitTool(this.sink);
    const r = await giftOutfit.execute(
      { descriptionText: parsedIntent.giftOutfit?.descriptionText ?? "" },
      toolCtx,
    );
    return r.giftedOutfit;
  }

  /** Commit before publishing dialogue or generating media that depends on the outfit. */
  async runWearOutfit(
    parsedIntent: DispatcherIntent,
    toolCtx: ToolContext,
  ): Promise<import("../types.js").OutfitWornPayload | undefined> {
    const outfitId = parsedIntent.wearOutfit?.outfitId?.trim();
    if (!outfitId) return undefined;
    const tool = buildWearOutfitTool(this.sink);
    const args = { outfitId };
    const result = await this.withToolEvents(tool.name, args, () => tool.execute(args, toolCtx));
    if (!result.wornOutfit) throw new CyberSoulInvalidOutputError();
    const scene = normalizeOngoingSceneState(parsedIntent.stateUpdate?.ongoingScene);
    if (scene && parsedIntent.stateUpdate && result.wornOutfit.itemName) {
      parsedIntent.stateUpdate.ongoingScene = { ...scene, outfit: result.wornOutfit.itemName };
    }
    return result.wornOutfit;
  }
}

/**
 * Convenience: legacy `sanitizeTextForVoice` is re-exported so client.ts
 * can drop the voice.utils import (it was only used in two places,
 * both now inside the harness/tools layer).
 */
export { sanitizeTextForVoice };
