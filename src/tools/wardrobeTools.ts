/**
 * Wardrobe tools — outfit gifting / acquisition, on-demand listing and
 * wearing.
 *
 * `gift_outfit` is the Phase 1 extraction: same validation, same
 * `giftOutfit` -> `api.giftOutfit` call, same `outfit-gifted` event
 * emission, same non-fatal failure handling (§5.4 item 3: partial
 * failure MUST NOT abort the turn).
 *
 * `list_wardrobe` and `wear_outfit` pair up: the prompt no longer
 * embeds the full outfit list (it grows with the wardrobe market), so
 * the model lists owned outfits on demand and then wears one by exact
 * ID — the same backend endpoint the Web portal uses.
 */

import type { Tool, AgentEventSink } from "../agent/types.js";
import type { OutfitGiftedPayload, OutfitWornPayload, WardrobeItem } from "../types.js";
import { GIFT_OUTFIT_DESCRIPTION_TEXT_DESCRIPTION } from "../prompts/intent.js";

export interface GiftOutfitResult {
  /** Populated when an outfit was actually gifted; `undefined` when there was nothing to gift or the write failed. */
  giftedOutfit?: OutfitGiftedPayload;
}

export interface ListWardrobeResult {
  /** Owned outfits as compact { id, name, category } entries (empty array when the wardrobe is empty). */
  outfits: Array<{ id: string; name: string; category: string }>;
}

export interface WearOutfitResult {
  /** Populated when the character changed into an owned outfit; `undefined` when nothing valid was requested. */
  wornOutfit?: OutfitWornPayload;
}

/**
 * Build the `gift_outfit` tool. The executor validates the LLM's
 * `descriptionText`, performs the wardrobe write via `api.giftOutfit`,
 * and emits `outfit-gifted` on success.
 *
 * `onWardrobeChanged` (wired to `ContextManager.invalidateWardrobe`)
 * fires only after a successful write, so a follow-up `list_wardrobe`
 * in the same turn sees the new items instead of the 5-min cache.
 *
 * Failure is swallowed — the harness collects `giftedOutfit` and folds
 * it into the response shape. A wardrobe hiccup never aborts the turn.
 */
export function buildGiftOutfitTool(
  sink: AgentEventSink,
  onWardrobeChanged?: () => void,
): Tool<{ descriptionText: string }, GiftOutfitResult> {
  return {
    name: "gift_outfit",
    description:
      "Add a newly-acquired outfit to the character's wardrobe. Used for both user-initiated gifts and character-initiated acquisitions.",
    inputSchema: {
      type: "object",
      properties: {
        descriptionText: {
          type: "string",
          description: GIFT_OUTFIT_DESCRIPTION_TEXT_DESCRIPTION,
        },
      },
      required: ["descriptionText"],
    },
    async execute(args, ctx) {
      const result: GiftOutfitResult = {};

      const descriptionText =
        typeof args?.descriptionText === "string"
          ? args.descriptionText.trim()
          : "";
      if (descriptionText.length === 0) {
        return result;
      }

      try {
        const count = await ctx.api.giftOutfit(descriptionText);
        const giftedOutfit: OutfitGiftedPayload = { descriptionText };
        if (typeof count === "number") {
          giftedOutfit.count = count;
        }
        result.giftedOutfit = giftedOutfit;
        sink.emit({ type: "outfit-gifted", payload: giftedOutfit });
        onWardrobeChanged?.();
      } catch (e) {
        // Legacy behavior: log + swallow. The turn is not aborted.
        console.error("[CyberSoulClient] giftOutfit failed:", e);
      }
      return result;
    },
  };
}

/**
 * Build the `list_wardrobe` lookup tool. The interact prompt no longer
 * embeds the full outfit list (it grows with the market); the model
 * calls this alone first whenever it needs to know what the character
 * owns — before wearing an outfit, checking whether an outfit is new
 * (gift_outfit), or assigning one to a triggered event.
 *
 * `getItems` is the shared ContextManager read (`getWardrobeItems`,
 * 5-min TTL), so the prompt path and the tool converge on ONE GET per
 * window instead of one per tool call. Errors propagate — the agent
 * loop turns them into tool error results the model can react to.
 *
 * Read-only: no side effects, no event emission, and the result is fed
 * back to the model by the agent loop as a tool result.
 */
export function buildListWardrobeTool(
  getItems: () => Promise<WardrobeItem[]>,
): Tool<Record<string, never>, ListWardrobeResult> {
  return {
    name: "list_wardrobe",
    description:
      "List the outfits the character currently owns, as { id, name, category } entries. Call this ALONE first whenever you need wardrobe contents: before wearing an owned outfit (wear_outfit), before deciding whether an outfit is genuinely new (gift_outfit), or before assigning an outfit to an accepted activity (trigger_event outfitId).",
    inputSchema: { type: "object", properties: {} },
    async execute() {
      const items = await getItems();
      return {
        outfits: items.map((item) => ({
          id: item.id,
          name: item.itemName,
          category: String(item.category ?? ""),
        })),
      };
    },
  };
}

/**
 * Build the `wear_outfit` tool. Changes the character into an outfit she
 * already owns — the same backend endpoint the Web portal uses, so the
 * choice persists across event boundaries until the schedule's next
 * explicit outfit change, and subsequent image generation uses the new
 * outfit immediately.
 *
 * Unlike gift_outfit, failures are thrown: the agent loop turns tool
 * errors into JSON error results the model can react to (e.g. a wrong
 * ID lets it apologize or pick the correct one). The classic
 * side-effect layer catches and logs instead.
 */
export function buildWearOutfitTool(
  sink: AgentEventSink,
): Tool<{ outfitId: string }, WearOutfitResult> {
  return {
    name: "wear_outfit",
    description:
      "Change into an outfit the character already owns, right now. Use ONLY with an outfitId returned by list_wardrobe. Do NOT use it for outfits not yet owned (use gift_outfit) or for planning a future activity (use trigger_event with outfitId).",
    inputSchema: {
      type: "object",
      properties: {
        outfitId: {
          type: "string",
          description: "Exact wardrobe item ID from the list_wardrobe result.",
        },
      },
      required: ["outfitId"],
    },
    async execute(args, ctx) {
      const outfitId =
        typeof args?.outfitId === "string" ? args.outfitId.trim() : "";
      const result: WearOutfitResult = {};
      if (!outfitId) return result;

      // Deliberately not try/caught: the loop feeds the error back to
      // the model; the side-effect layer catches per-branch.
      const worn = await ctx.api.wearOutfit(outfitId);
      const wornOutfit: OutfitWornPayload = {
        outfitId: worn.id,
        ...(worn.itemName && { itemName: worn.itemName }),
        ...(worn.category && { category: worn.category }),
      };
      result.wornOutfit = wornOutfit;
      sink.emit({ type: "outfit-worn", payload: wornOutfit });
      return result;
    },
  };
}
