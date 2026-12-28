/**
 * Public SDK contract — Layer A type lock.
 *
 * This barrel re-exports every type and class that is part of the
 * SDK's public surface. The intent (per
 * `cybersoul-service/doc/cybersoul-client-agent-harness-tech-approach.md`
 * §5.2 Layer A) is to give us ONE place to diff against a snapshot of
 * the published `.d.ts` so accidental renames / signature drift fail
 * CI before they ship.
 *
 * THE RULES:
 *  - Anything re-exported here is public. Adding to this file is a
 *    minor-version change; removing or renaming is a major-version
 *    change.
 *  - Nothing in `src/agent/` or `src/tools/` may be re-exported here
 *    until Phase 3 explicitly promotes them. They are internal.
 *  - `src/index.ts` re-exports from here, not from the implementation
 *    files directly, so future refactors cannot accidentally leak an
 *    internal type through the public barrel.
 *
 * (Phase 1 of the refactor does not yet wire CI to diff this against
 * a snapshot — that's a follow-up. The value today is documentation:
 * the surface below IS the contract.)
 */

// Types — the contract callers branch on.
export type { CompanionCue, CompanionIssue } from "../companion.js";
export type {
  GenericLLMConfig,
  CyberSoulClientConfig,
  HistoryCompactionConfig,
  HistoryEntry,
  InteractMetadata,
  PersistedDynamicContext,
  MediaReadyPayload,
  OutfitGiftedPayload,
  ProactiveParams,
  ProactiveResponse,
  InteractParams,
  OndemandEventParams,
  OndemandEventResponse,
  WardrobeCategory,
  WardrobeItem,
  InteractResponse,
  InteractMediaError,
  OngoingSceneState,
  DispatcherIntent,
  Appointment,
  CoreMemory,
  UserCodex,
  VoiceArgs,
  CommonVoiceArgs,
  VoiceModelState,
  CharacterState,
  BaseLLMProvider,
  LLMToolDeclaration,
  LLMToolCall,
  LLMChatResult,
  LLMConversationMessage,
  LLMPlainMessage,
  LLMStreamEvent,
  ModelCustomConfigValueType,
  IModelCustomConfigField,
  IVoiceModel,
  SupportedLLMModel,
  LlmMarket,
  ICharacterProfile,
  LikedPicture,
  MemoryArchive,
  MomentSummary,
} from "../types.js";
export type {
  ReplyFormat,
} from "../prompts/replyFormat.js";

export { InteractRequestType } from "../types.js";
export { isDialogueText } from "../tools/extractIntentFromRawText.js";
export * as proactivePolicy from "../proactive/policy.js";
export { supportsToolCalling } from "../types.js";
export { supportsStreaming } from "../types.js";

// Implementation surface that is part of the contract (callers `new` it
// or `instanceof` against it).
export { CyberSoulClient, canAutoConsolidate } from "../client.js";
export { GenericLLMProvider } from "../llm.provider.js";
export { CyberSoulApi } from "../api/cyberSoulApi.js";
export type {
  CyberSoulApiConfig,
  GeneratedImage,
  GeneratedVoice,
  DynamicContextPatchPayload,
  OndemandEventPayload,
  SaveMomentPayload,
} from "../api/cyberSoulApi.js";

// Error hierarchy — callers branch on `instanceof CyberSoulError`.
export {
  CyberSoulError,
  CyberSoulInvalidOutputError,
  CyberSoulNetworkError,
  CyberSoulTimeoutError,
  CyberSoulAuthError,
  CyberSoulInsufficientPointsError,
  CyberSoulWalletError,
  CyberSoulSensitiveContentError,
  CyberSoulApiError,
  CyberSoulLlmError,
  CyberSoulLlmApiError,
  CyberSoulLlmAuthError,
  CyberSoulLlmBadResponseError,
  CyberSoulLlmRateLimitError,
  CyberSoulLlmTemplateError,
  CyberSoulLlmUnavailableError,
} from "../errors.js";

export { VERSION } from "../version.js";

/* ------------------------------------------------------------------ */
/* Phase 3 — public CyberSoulAgent surface                            */
/* ------------------------------------------------------------------ */
//
// See cybersoul-service/doc/cybersoul-client-agent-harness-tech-approach.md
// §4 Phase 3. These are ADDITIVE — callers that use `CyberSoulClient`
// directly are unaffected. The agent types are the "graduate to"
// surface for power users that want streaming-shaped event
// consumption via `AsyncIterable<AgentEvent>`.

// The agent class itself.
export { CyberSoulAgent } from "../agent/cyberSoulAgent.js";

// Agent-layer primitives callers need to construct an agent, register
// custom tools, register hooks, and consume the event stream.
export type {
  AgentEvent,
  AgentRunParams,
  AgentProactiveParams,
  PersonaConfig,
  CyberSoulAgentOptions,
  Tool,
  ToolInputSchema,
  ToolContext,
  ToolResult,
  ToolFailure,
  Hook,
  HookName,
  HookPayload,
  TurnParams,
  AgentLoopConfig,
  AgentLoopTerminationReason,
} from "../agent/types.js";

// AsyncEventQueue — exported for callers that want to build their own
// event adapters on top of the same primitive the agent uses.
export { AsyncEventQueue } from "../agent/asyncEventQueue.js";

// Phase 3.2 — HistoryCompactor + the strategy types. Exported so
// callers can construct their own compactors (e.g. for tests or for
// custom turn pipelines) without reaching into agent/ internals.
export { HistoryCompactor } from "../agent/historyCompactor.js";
export type {
  HistoryCompactorOptions,
  CompactedHistory,
  CompactionStrategy,
} from "../agent/historyCompactor.js";

// Recall chat-history tool — host-facing primitive. The SDK owns the
// tool contract (name, schema, description, result formatting); the
// host supplies a `ChatHistorySearcher` closure that reads its local
// history store (MMKV, SQLite, …). See
// `cybersoul-chat/docs/recall-chat-history-tool.md`. Promoted to the
// public contract so any host can register the capability via
// `extraTools`.
export {
  buildRecallChatHistoryTool,
  searchRecallHistory,
  formatRecallTranscript,
  buildRecallChatHistoryDescription,
  DEFAULT_MAX_HITS,
  DEFAULT_MAX_TRANSCRIPT_CHARS,
} from "../tools/recallChatHistoryTool.js";
export type {
  RecallChatHistoryArgs,
  RecallChatHistoryHit,
  RecallChatHistoryResult,
  ChatHistorySearcher,
} from "../tools/recallChatHistoryTool.js";
