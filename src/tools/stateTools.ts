/**
 * State tools — relationship-temperature + scene mutation, plus the
 * user-analysis payload that rides along on the same PATCH.
 *
 * Phase 1 extraction (see
 * `cybersoul-service/doc/cybersoul-client-agent-harness-tech-approach.md`
 * §3.1). The executor logic is lifted verbatim from
 * `CyberSoulClient._updateDynamicContextInternal` — the same
 * dispatcher-intent → backend-payload translation
 * (`temperatureDelta` → `temperature`, ongoing-scene normalization),
 * the same null-on-nothing-to-send / null-on-failure semantics.
 *
 * Server-authoritative snapshot rule (§7): the result returned here is
 * the ONLY authoritative temperature/stage; the harness never
 * recomputes the delta locally. Generalized in Phase 2 to "no tool
 * result is authoritative until the backend has confirmed it."
 */

import type { Tool, AgentEventSink } from "../agent/types.js";
import type {
  PersistedDynamicContext,
  DispatcherIntent,
  OngoingSceneState,
} from "../types.js";
import { normalizeOngoingSceneState } from "../utils/state.utils.js";
import {
  STATE_FIELDS,
  ONGOING_SCENE_FIELDS,
  USER_ANALYSIS_CATEGORIES,
} from "../prompts/intent.js";

/**
 * Build the PATCH payload exactly as the legacy
 * `_updateDynamicContextInternal` did: spread `stateUpdate`, rename
 * `temperatureDelta` → `temperature`, normalize `ongoingScene`.
 *
 * Kept as a standalone helper so it can be unit-tested without
 * standing up a tool.
 */
export function buildStatePatchPayload(
  stateUpdate: DispatcherIntent["stateUpdate"],
  userAnalysis?: DispatcherIntent["userAnalysis"],
): Record<string, unknown> | null {
  if (!stateUpdate && !userAnalysis) return null;

  const payload: any = { ...stateUpdate };
  if (userAnalysis) {
    payload.userAnalysis = userAnalysis;
  }
  if (payload.temperatureDelta !== undefined) {
    payload.temperature = payload.temperatureDelta;
    delete payload.temperatureDelta;
  }

  if (payload.ongoingScene !== undefined) {
    const normalizedOngoingScene: OngoingSceneState | undefined =
      normalizeOngoingSceneState(payload.ongoingScene);
    payload.ongoingScene = normalizedOngoingScene || null;
  }

  return payload;
}

export interface UpdateStateResult {
  /** Server-authoritative snapshot, or null when nothing was sent / the call failed. */
  persisted: PersistedDynamicContext | null;
}

/**
 * Build the `update_state` tool. Wraps the legacy
 * `_updateDynamicContextInternal` behavior byte-for-byte.
 *
 * Note: unlike the media tools, this tool does NOT take an EventSink
 * for `state-ready`. The harness emits that event itself because the
 * legacy code wired `onStateReady` to the in-flight promise with
 * special "fire `{}` even on failure" semantics (§5.4 item 2) — that
 * orchestration belongs in the harness, not the tool.
 */
export function buildUpdateStateTool(): Tool<
  {
    stateUpdate?: DispatcherIntent["stateUpdate"];
    userAnalysis?: DispatcherIntent["userAnalysis"];
    followUpInMins?: number | null;
  },
  UpdateStateResult
> {
  return {
    name: "update_state",
    description:
      "PATCH the character's dynamic context (relationship temperature, scene, nicknames, user analysis). Returns the server-authoritative post-write snapshot. You MUST include userAnalysis whenever the user's very last message self-discloses anything durable about them — a name, job, age, hobby, taste, preference, limit, or a directive about how they want you to talk to them (e.g. \"别啰嗦\", \"be concise\"). A fact the user states about themselves stays subject \"user\" even when it overlaps your own persona.",
    inputSchema: {
      type: "object",
      properties: {
        followUpInMins: {
          type: ["number", "null"],
          description:
            "Schedule a near-term follow-up: set when THIS reply creates an expectation that you will message the user again on your own soon — you step away mid-activity ('I'm cooking, give me a few minutes') or the user explicitly asks you to message them later ('text me in 5 minutes', '5分钟后给我发消息' — use the delay they asked for). Realistic minutes until that message (decimals allowed, 0.5 ≈ 30s; the app sends your message at that time). Null for later-day deferrals / scheduled appointments / no comeback implied.",
        },
        stateUpdate: {
          type: "object",
          description: "Relationship temperature, scene, nicknames. Cannot be null.",
          properties: {
            temperatureDelta: {
              type: "number",
              description: STATE_FIELDS.temperatureDelta.toolDescription,
            },
            userNickname: {
              type: "string",
              description: STATE_FIELDS.userNickname.toolDescription,
            },
            agentNickname: {
              type: "string",
              description: STATE_FIELDS.agentNickname.toolDescription,
            },
            talkingStyle: {
              type: "string",
              description: STATE_FIELDS.talkingStyle.toolDescription,
            },
            ongoingScene: {
              type: ["object", "string", "null"],
              description:
                "Track the current physical scene and outfit. Update the scene whenever physical reality materially changes — most importantly when you and the user become physically TOGETHER in person (a meetup, a sudden encounter, arriving where they are) or part ways — and when the location/activity changes (gym, shower, sleep, going out); update the outfit when the scene implies a clothes change. Keep both the same otherwise.",
              properties: {
                scene: {
                  type: "string",
                  description: ONGOING_SCENE_FIELDS.scene,
                },
                outfit: {
                  type: "string",
                  description: ONGOING_SCENE_FIELDS.outfit,
                },
              },
            },
          },
        },
        userAnalysis: {
          type: "object",
          description: "Extract facts ONLY about the HUMAN USER (the person you are talking TO) from their VERY LAST MESSAGE. MANDATORY whenever that message self-discloses anything durable (name, job, age, hobby, preference, limit, or a directive about how they want you to talk to them, e.g. \"别啰嗦\"). NEVER extract facts about yourself — your own personality traits, hobbies, boundaries, communication style, or anything from your persona definition must NOT appear here; a user's statement about themselves keeps subject \"user\" even when it overlaps your persona. Exclude transient activities. Skip only exact repeats of already-recorded facts; related-but-distinct statements are new.",
          properties: {
            newFactsLearned: {
              type: "array",
              description: "Add only explicit new user facts from this turn (no inference). If none, omit.",
              items: {
                type: "object",
                properties: {
                  category: {
                    type: "string",
                    enum: [...USER_ANALYSIS_CATEGORIES],
                    description: "Fact category. 'preference' = DURABLE user likes/dislikes — NOT a momentary want or request about this conversation (e.g., 'want to see your photo' is NOT a preference). 'boundary' = explicit rejections.",
                  },
                  value: {
                    type: "string",
                    description: "The explicit new user fact from THEIR VERY LAST MESSAGE.",
                  },
                  subject: {
                    type: "string",
                    enum: ["user", "character"],
                    description: "Who the fact is about. Anything describing the CHARACTER (you) must use 'character' — it is then ignored downstream.",
                  },
                  evidence: {
                    type: "string",
                    description: "Short verbatim quote copied EXACTLY from the user's very last message proving the fact. Copying it exactly forces you to ground every fact in the user's actual words — never invent, translate, or paraphrase.",
                  },
                },
                required: ["category", "value"],
              },
            },
          },
        },
      },
    },
    async execute(args, ctx) {
      const payload = buildStatePatchPayload(
        args.stateUpdate,
        args.userAnalysis,
      );
      if (!payload) {
        return { persisted: null };
      }
      // Legacy behavior: failure is non-fatal for the chat turn, surface null.
      try {
        const persisted = await ctx.api.patchDynamicContext(payload);
        return { persisted };
      } catch (e) {
        return { persisted: null };
      }
    },
  };
}
