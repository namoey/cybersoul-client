import type { DispatcherIntent, LLMChatResult, LLMToolCall } from "../types.js";
import { isRecord } from "../utils/json.utils.js";
import { readCompanionCue } from "../companion.js";
import { toolCallsToIntent } from "./toolCallsToIntent.js";
import { IMAGE_FIELDS } from "../prompts/image.js";
import { STATE_FIELDS, USER_ANALYSIS_CATEGORIES } from "../prompts/intent.js";

const tools = [
  "speak", "update_state", "generate_image", "generate_voice", "trigger_event",
  "update_schedule", "gift_outfit", "wear_outfit", "like_picture", "end_turn", "skip_turn", "skip_proactive",
];
// NOTE: list_wardrobe is deliberately NOT a turn tool — like
// recall_chat_history it is a pure lookup: the loop executes it,
// feeds the result back to the model and never maps it into the
// final DispatcherIntent.
const normalize = (name: string) => name.toLowerCase().replace(/[-_ ]/g, "");
const aliases = new Map(tools.map(name => [normalize(name), name]));
for (const [key, name] of Object.entries({
  like: "like_picture", image: "generate_image", voice: "generate_voice",
  event: "trigger_event", gift: "gift_outfit", wear: "wear_outfit", state: "update_state", end: "end_turn",
  schedule: "update_schedule",
})) aliases.set(key, name);

export function isTurnTool(name: string): boolean {
  return tools.includes(name);
}

/** Only for fields already identified as dialogue, never for raw provider content. */
export function isDialogueText(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  // Reject serialized envelopes even when embedded in a typed string field.
  return !/<\/?\s*(?:[a-z_][\w:.-]*(?=[\s"'/>]|$)|[|｜])|```|[{\[]\s*["“]|\[\s*\{/i.test(value);
}

function object(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function validArgs(name: string, args: Record<string, unknown>): boolean {
  switch (name) {
    case "speak":
      return isDialogueText(args.text) && (args.actionText == null || args.actionText === "" || isDialogueText(args.actionText));
    case "generate_voice":
      return isDialogueText(args.textForVoice) && (args.dynamicArgs == null || isRecord(args.dynamicArgs));
    case "generate_image":
      return Object.entries(args).some(([key, value]) =>
        key !== "mode" && (Object.prototype.hasOwnProperty.call(IMAGE_FIELDS, key) || key === "prompt") && isDialogueText(value));
    case "gift_outfit":
      return isDialogueText(args.descriptionText);
    case "wear_outfit":
      return typeof args.outfitId === "string" && /^[A-Za-z0-9-]{6,}$/.test(args.outfitId.trim());
    case "trigger_event":
      return isDialogueText(args.eventDescription) && (!args.eventTitle || isDialogueText(args.eventTitle));
    case "update_schedule":
      return isDialogueText(args.reason);
    case "update_state": {
      const { stateUpdate: state, userAnalysis, followUpInMins } = args;
      if (state != null && !isRecord(state)) return false;
      if (isRecord(state)) {
        if (Object.keys(state).some(key => key !== "ongoingScene" &&
            !Object.prototype.hasOwnProperty.call(STATE_FIELDS, key))) return false;
        const delta = state.temperatureDelta;
        if (delta != null && !Number.isFinite(delta) &&
            !(typeof delta === "string" && /^[+-]?\d+(?:\.\d+)?$/.test(delta.trim()))) return false;
        for (const key of ["userNickname", "agentNickname", "talkingStyle"]) {
          if (state[key] != null && state[key] !== "" && !isDialogueText(state[key])) return false;
        }
        const scene = state.ongoingScene;
        if (isRecord(scene)) {
          if ([scene.scene, scene.outfit].some(v => v != null && v !== "" && !isDialogueText(v))) return false;
        } else if (scene != null && scene !== "" && !isDialogueText(scene)) return false;
      }
      return (userAnalysis == null || (isRecord(userAnalysis) && Array.isArray(userAnalysis.newFactsLearned) &&
        userAnalysis.newFactsLearned.every(fact => isRecord(fact) &&
          USER_ANALYSIS_CATEGORIES.some(category => category === fact.category) && isDialogueText(fact.value)))) &&
        (followUpInMins == null || Number.isFinite(followUpInMins));
    }
    case "skip_turn":
    case "skip_proactive":
      return args.reason == null || typeof args.reason === "string";
    default:
      return name === "end_turn" || name === "like_picture";
  }
}

export function parseArguments(call: LLMToolCall) {
  return object(call.arguments || "{}");
}

/** Validate the entire batch before dispatching even one tool or callback. */
function fold(calls: LLMToolCall[]): DispatcherIntent | null {
  if (!calls.length) return null;
  const seen = new Set<string>();
  for (const call of calls) {
    const { name } = call;
    const args = parseArguments(call);
    if (!args || seen.has(name) || !validArgs(name, args)) return null;
    seen.add(name);
  }
  return toolCallsToIntent(calls);
}

/** A provider may send an outfit and its scene update before the actual dialogue. */
export function stagedWear(result: LLMChatResult) {
  if (result.stopReason === "length" || result.stopReason === "max_tokens" ||
      !result.toolCalls.some(call => call.name === "wear_outfit") ||
      result.toolCalls.some(call => call.name !== "wear_outfit" && call.name !== "update_state")) return;
  return fold(result.toolCalls) ?? undefined;
}

function envelope(raw?: string | null): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  const json = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)?.[1] ?? text;
  if (!json.startsWith("{") || !json.endsWith("}")) return null;
  return object(json);
}

/** Classic JSON and the nested tool envelope are the only accepted text transports. */
export function extractIntentFromRawText(raw?: string | null): DispatcherIntent | null {
  const parsed = envelope(raw);
  if (!parsed) return null;
  const calls: LLMToolCall[] = [];
  function add(name: string, args: unknown) {
    calls.push({ name, arguments: JSON.stringify(args) });
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (value == null || value === false) continue;
    const normalized = normalize(key);
    const name = aliases.get(normalized);
    if (normalized === "skip" && (value === true || isRecord(value))) {
      add("skip_turn", value === true ? {} : value);
      add("skip_proactive", value === true ? {} : value);
    } else if (name) {
      add(name, value === true && ["like_picture", "end_turn", "skip_turn", "skip_proactive"].includes(name)
        ? {} : value);
    }
  }
  if (parsed.shouldSkipInteract === true) add("skip_turn", { reason: parsed.skipReason });
  if (parsed.shouldSkipProactive === true) add("skip_proactive", { reason: parsed.skipReason });
  const skips = calls.filter(call => call.name === "skip_turn" || call.name === "skip_proactive");
  if (skips.length) return fold(skips);
  if (parsed.textResponse != null && parsed.textResponse !== "") {
    add("speak", { text: parsed.textResponse, actionText: parsed.actionText, companion: parsed.companion });
  }
  if (parsed.isEndTurn === true) add("end_turn", {});
  if (parsed.likePreviousPicture === true) add("like_picture", {});
  if (parsed.stateUpdate != null || parsed.userAnalysis != null || parsed.followUpInMins != null) {
    add("update_state", {
      stateUpdate: parsed.stateUpdate, userAnalysis: parsed.userAnalysis, followUpInMins: parsed.followUpInMins,
    });
  }
  if (parsed.imageParams != null) add("generate_image", parsed.imageParams);
  const intent = calls.length ? fold(calls) : { textResponse: "" };
  if (!intent) return null;
  if (!calls.some(call => call.name === "speak")) Object.assign(intent, readCompanionCue(parsed.companion));
  if (parsed.isEndTurn === false) intent.isEndTurn ??= false;
  if (parsed.likePreviousPicture === false) intent.likePreviousPicture ??= false;
  // Classic voiceArgs may carry provider-specific parameters alongside the script.
  if (parsed.voiceArgs != null) {
    if (!isRecord(parsed.voiceArgs) || intent.voiceArgs) return null;
    const script = parsed.voiceArgs.textForVoice;
    if (script != null && !isDialogueText(script)) return null;
    if (!intent.textResponse && isDialogueText(script)) intent.textResponse = script.trim();
    if (!intent.textResponse) return null;
    intent.voiceArgs = parsed.voiceArgs;
  }
  return calls.length || intent.voiceArgs ? intent : null;
}

export type TurnMode = "reactive" | "optional" | "proactive";
export type TurnDecision =
  | { kind: "reply"; intent: DispatcherIntent }
  | { kind: "skip"; intent: DispatcherIntent }
  | { kind: "invalid" };

/** Project a single trusted speech field, never the rejected batch or its actions. */
export function dialogueOnly(result: LLMChatResult): DispatcherIntent | null {
  if (result.stopReason === "length" || result.stopReason === "max_tokens") return null;
  let text: unknown;
  let companion: unknown;
  if (result.toolCalls.length) {
    for (const call of result.toolCalls) {
      if (call.name === "update_state" || call.name === "end_turn") continue;
      if (call.name !== "speak" || text !== undefined) return null;
      const args = parseArguments(call);
      if (!args || !isDialogueText(args.text)) return null;
      text = args.text;
      companion = args.companion;
    }
  } else {
    const parsed = envelope(result.textResponse);
    if (!parsed) return null;
    companion = parsed.companion;
    for (const [key, value] of Object.entries(parsed)) {
      if (value == null || value === false || key === "companion") continue;
      if (["stateUpdate", "update_state", "userAnalysis", "actionText", "isEndTurn", "end_turn", "followUpInMins"].includes(key)) continue;
      if (text !== undefined) return null;
      if (key === "textResponse") text = value;
      else if (key === "speak" && isRecord(value) && isDialogueText(value.text)) {
        text = value.text;
        companion = value.companion;
      }
      else return null;
    }
  }
  if (!isDialogueText(text)) return null;
  return { textResponse: text.trim(), ...readCompanionCue(companion) };
}

/** The recovery request cannot authorize any tool, even if the model emits one. */
export function readDialogueCorrection(raw: string, allowSkip: boolean): TurnDecision {
  const parsed = envelope(raw);
  if (!parsed) return { kind: "invalid" };
  if (allowSkip && parsed.shouldSkipInteract === true && !parsed.textResponse) {
    return { kind: "skip", intent: { shouldSkipInteract: true } };
  }
  if (parsed.shouldSkipInteract !== true && isDialogueText(parsed.textResponse)) {
    return { kind: "reply", intent: { textResponse: parsed.textResponse.trim(), ...readCompanionCue(parsed.companion) } };
  }
  return { kind: "invalid" };
}

export function outputCategory(result: LLMChatResult): string {
  if (result.stopReason === "length" || result.stopReason === "max_tokens") return "truncated";
  if (result.toolCalls.length) {
    return result.toolCalls.some(call => call.name === "speak") ? "invalid-batch" : "no-speak";
  }
  if (!result.textResponse.trim()) return "empty";
  return envelope(result.textResponse) ? "invalid-envelope" : "unstructured";
}

export function decideTurn(result: LLMChatResult, mode: TurnMode, modalities?: readonly string[]): TurnDecision {
  if (result.stopReason === "length" || result.stopReason === "max_tokens") return { kind: "invalid" };
  const skip = mode === "proactive" ? "skip_proactive" : "skip_turn";
  const explicit = result.toolCalls.find(call => call.name === skip);
  const intent = result.toolCalls.length
    ? fold(explicit ? [explicit] : result.toolCalls)
    : extractIntentFromRawText(result.textResponse);
  if (!intent) return { kind: "invalid" };
  if (intent.shouldSkipInteract || intent.shouldSkipProactive) {
    const allowed = mode === "proactive" ? intent.shouldSkipProactive : mode === "optional" && intent.shouldSkipInteract;
    return allowed ? { kind: "skip", intent } : { kind: "invalid" };
  }
  if (modalities && ((intent.imageParams && !modalities.includes("image")) ||
      (intent.voiceArgs && !modalities.includes("voice")))) return { kind: "invalid" };
  if (!isDialogueText(intent.textResponse) && !(mode !== "proactive" && !intent.textResponse && intent.imageParams)) {
    return { kind: "invalid" };
  }
  return { kind: "reply", intent };
}
