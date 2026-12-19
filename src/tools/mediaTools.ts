/**
 * Media tools — image + voice generation.
 *
 * Phase 1 extraction (see
 * `cybersoul-service/doc/cybersoul-client-agent-harness-tech-approach.md`
 * §3.1 and §6.1). Each tool wraps one branch of the legacy
 * `runInteractMediaTasks` media-task loop. Behavior is preserved
 * byte-for-byte:
 *
 *  - Wallet / insufficient-points / sensitive-content failures are
 *    captured as a typed `ToolFailure` so the harness can surface them
 *    in-band as `mediaError` (§5.4 item 3 — partial failure MUST NOT
 *    abort the turn).
 *  - Other failures are reported as generic media errors without dropping the text reply.
 *  - On success, `media-ready` is emitted to the EventStream so the
 *    UI can render the bubble per-modality as it resolves.
 *  - The `shouldGenerateImage` / `shouldGenerateVoice` gating logic
 *    lives in the harness (it depends on `requestTypes` + `isAuto`),
 *    NOT in the tool — the harness decides whether to dispatch the
 *    tool; the tool just does the work when called.
 */

import type { Tool, ToolFailure, AgentEventSink } from "../agent/types.js";
import type { MediaReadyPayload, VoiceModelState } from "../types.js";
import type { EventStream } from "../agent/eventStream.js";
import {
  CyberSoulError,
  CyberSoulInsufficientPointsError,
  CyberSoulSensitiveContentError,
  CyberSoulWalletError,
} from "../errors.js";
import { sanitizeTextForVoice } from "../utils/voice.utils.js";
import {
  IMAGE_TOOL_DESCRIPTION,
  buildImageToolInputSchema,
} from "../prompts/image.js";

/** The set of error subclasses that count as "typed media failures" (in-band). */
function isTypedMediaError(e: unknown): boolean {
  return (
    e instanceof CyberSoulInsufficientPointsError ||
    e instanceof CyberSoulWalletError ||
    e instanceof CyberSoulSensitiveContentError
  );
}

/**
 * Image generation result — mirrors what the legacy
 * `runInteractMediaTasks` accumulator stored for the image branch.
 */
export interface GenerateImageResult {
  imageUrl?: string;
  imageMediaId?: string;
  /** Typed failure (if any) — surfaced as `mediaError` in-band. */
  failure?: ToolFailure;
}

/**
 * Voice generation result — mirrors what the legacy
 * `runInteractMediaTasks` accumulator stored for the voice branch.
 */
export interface GenerateVoiceResult {
  audioUrl?: string;
  audioMediaId?: string;
  durationSec?: number;
  failure?: ToolFailure;
}

/**
 * Build the `generate_image` tool. The tool itself is stateless; it
 * closes over the EventSink so it can emit `media-ready` on success.
 *
 * The input shape is intentionally permissive (`any`) because the
 * legacy code accepts whatever the LLM produced (with a full-prompt
 * fallback when the LLM emitted nothing useful). Validating the LLM's
 * payload is the LLM's job (and Phase 2's native tool-calling).
 */
export function buildGenerateImageTool(
  sink: AgentEventSink,
): Tool<Record<string, unknown>, GenerateImageResult> {
  return {
    name: "generate_image",
    description: IMAGE_TOOL_DESCRIPTION,
    inputSchema: buildImageToolInputSchema(),
    async execute(imagePayload, ctx) {
      const result: GenerateImageResult = {};
      try {
        const res: any = await ctx.api.generatePrimitive("image", imagePayload);
        if (typeof res?.image_url !== "string" || !res.image_url.trim()) {
          throw new CyberSoulError("media", "Image generation returned no URL");
        }
        result.imageUrl = res.image_url;
        result.imageMediaId = res.id;
        if (result.imageUrl) {
          const payload: MediaReadyPayload = {
            modality: "image",
            url: result.imageUrl,
            mediaId: result.imageMediaId,
          };
          sink.emit({ type: "media-ready", payload });
        }
      } catch (e) {
        if (!isTypedMediaError(e)) {
          console.error("[CyberSoulClient] Image generation failed:", e instanceof Error ? e.name : "unknown");
        }
        result.failure = { tool: "generate_image", error: e instanceof CyberSoulError
          ? e : new CyberSoulError("media", "Image generation failed") };
      }
      return result;
    },
  };
}

/**
 * Build the `generate_voice` tool. Mirrors the legacy voice branch:
 * sanitizes the text for TTS, falls back to "..." when fully stripped,
 * then dispatches to the voice primitive.
 *
 * `textForVoice` is passed in via args by the harness (which already
 * has the resolved text response). Keeping the sanitization + fallback
 * here means the tool owns everything voice-specific.
 *
 * When `state.voice_model.dynamic_params` is configured, the tool's
 * `dynamicArgs` schema is enriched with the exact field names +
 * descriptions from the DB — mirroring what the legacy
 * `getVoiceSchemaFromState()` embedded in the JSON schema prompt.
 * The `dynamic_param_prompt_template` (voice director instruction)
 * is appended to the tool description so the LLM knows HOW to choose
 * voice parameters.
 */
export function buildGenerateVoiceTool(
  sink: AgentEventSink,
  state?: { voice_model?: VoiceModelState | null },
): Tool<
  { textForVoice: string; dynamicArgs: Record<string, unknown> },
  GenerateVoiceResult
> {
  const dynamicParams = state?.voice_model?.dynamic_params;
  const directorInstruction =
    state?.voice_model?.dynamic_param_prompt_template?.trim() ||
    "Analyze the text according to the character's relationship stage and emotional inertia to determine the best dynamic voice parameters for TTS.";

  // Build the dynamicArgs properties from the voice model config, or
  // fall back to a generic schema (mirrors getVoiceSchemaParams).
  const dynamicArgsProperties: Record<string, any> = {};
  if (dynamicParams && dynamicParams.length > 0) {
    for (const p of dynamicParams) {
      dynamicArgsProperties[p.name] = {
        type: p.type || "string",
        description: p.required
          ? `${p.description} (required)`
          : `${p.description} (optional)`,
      };
    }
  } else {
    dynamicArgsProperties.style_instruction = {
      type: "string",
      description: "How the line should be spoken (required)",
    };
  }

  return {
    name: "generate_voice",
    description:
      `Synthesize voice audio from text. Pass the character's reply text in textForVoice. ` +
      `Voice direction: ${directorInstruction} ` +
      `Fill all the dynamicArgs fields to control the voice style — these map to the TTS provider's parameters.`,
    inputSchema: {
      type: "object",
      properties: {
        textForVoice: {
          type: "string",
          description: "The text to synthesize into speech (the character's reply).",
        },
        dynamicArgs: {
          type: "object",
          description: "TTS voice parameters. Fill ALL fields for best quality.",
          properties: dynamicArgsProperties,
        },
      },
      required: ["textForVoice", "dynamicArgs"],
    },
    async execute(args, ctx) {
      const result: GenerateVoiceResult = {};
      let text = sanitizeTextForVoice(args.textForVoice);
      if (text.length === 0) {
        text = "...";
      }
      try {
        const res: any = await ctx.api.generatePrimitive("voice", {
          text,
          dynamicArgs: args.dynamicArgs ?? {},
        });
        if (typeof res?.audio_url !== "string" || !res.audio_url.trim()) {
          throw new CyberSoulError("media", "Voice generation returned no URL");
        }
        result.audioUrl = res.audio_url;
        result.audioMediaId = res.id;
        result.durationSec = res.duration_sec;
        if (result.audioUrl) {
          const payload: MediaReadyPayload = {
            modality: "voice",
            url: result.audioUrl,
            mediaId: result.audioMediaId,
            durationSec: result.durationSec,
          };
          sink.emit({ type: "media-ready", payload });
        }
      } catch (e) {
        if (!isTypedMediaError(e)) {
          console.error("[CyberSoulClient] Voice generation failed:", e instanceof Error ? e.name : "unknown");
        }
        result.failure = { tool: "generate_voice", error: e instanceof CyberSoulError
          ? e : new CyberSoulError("media", "Voice generation failed") };
      }
      return result;
    },
  };
}

/**
 * Re-exported for the EventStream adapter — the harness uses this to
 * bridge the legacy callback fanout without circular imports.
 */
export type { EventStream };
