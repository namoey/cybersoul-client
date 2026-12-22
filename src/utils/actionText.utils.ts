/**
 * Action-text normalization.
 *
 * Contract: `actionText` carries the scene-description CONTENT only.
 * Every renderer wraps it in its own parentheses for display —
 * cybersoul-chat's bubble renders `({actionBody})`, the SDK's history
 * transcript renders ` (${actionText})`. Models routinely violate this
 * by wrapping their action in ASCII or full-width parentheses (often
 * double layers, e.g. "((微笑))" or "（她笑了笑）"), which surfaces to the
 * user as doubled parentheses.
 *
 * The fix strips every ASCII/full-width parenthesis character — in scene
 * descriptions they are purely stylistic — and collapses the whitespace
 * runs they leave behind. Applied at the single intent chokepoint
 * (`toolCallsToIntent`'s speak mapping), so every downstream surface
 * (response, text-ready event, proactive, history transcript) gets the
 * clean form.
 */

const PAREN_CHARS = /[()（）]/g;
const SPACE_RUN = /[ \t]{2,}/g;

export function normalizeActionText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(PAREN_CHARS, "")
    .replace(SPACE_RUN, " ")
    .trim();
}
