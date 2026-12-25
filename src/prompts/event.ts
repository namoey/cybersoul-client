/**
 * Single source of truth for the trigger_event schema.
 *
 * Both paths consume this:
 *   - Tool-calling path: `buildEventToolInputSchema()` → tool inputSchema
 *   - Classic JSON-dispatcher: `buildEventJsonSchemaString()` → embedded in prompt
 *
 * Same pattern as prompts/image.ts — eliminates schema drift.
 */

// ── Event policy guidance ─────────────────────────────────────────
// Used in the tool description AND the classic prompt's trigger policy.

export function getOutfitSelectionPrompt(classic = true): string {
  const instruction = classic
    ? "When generating a triggerEvent, you MUST provide a suitable 'triggerEvent.outfitId'"
    : "When calling trigger_event, you MUST provide a suitable 'outfitId'";
  return `${instruction} if the VERY LAST USER MESSAGE explicitly asks for an outfit change, OR if the new activity implies a context/location shift that conflicts with the current outfit (e.g., currently in SLEEPWEAR at home but going outside). Otherwise, keep it null. When changing outfits, match it to the event's activity, environment, and relationship stage (e.g., CASUAL, COSTUME, INTIMATE, SLEEPWEAR, etc.).`;
}

function eventPolicy(classic: boolean): string {
  const include = classic ? "Include 'triggerEvent'" : "Call trigger_event";
  const omit = classic ? "set 'triggerEvent' to null" : "do not call trigger_event";
  return `- ${include} only if the VERY LAST USER MESSAGE proposes a new activity/hangout AND you accept the invitation, explicitly requests an outfit change AND you agree, or proposes romantic actions AND you agree; ignore older history. DO NOT include it if you decline or reject the proposal.
    REPETITION GATE (hard): Prior assistant turns that already auto-triggered an event are tagged with a [Triggered Event: ...] marker in '[CHAT HISTORY]'. If such a marker already exists for the SAME activity the VERY LAST USER MESSAGE is referring to (e.g. it is just acknowledging, hurrying, confirming, or continuing an already-accepted outing), ${omit}. Only ${classic ? "emit a NEW 'triggerEvent'" : "call trigger_event"} when the user proposes a genuinely DIFFERENT activity that has not already been triggered. Do NOT re-trigger the same event just because the conversation continues. ${getOutfitSelectionPrompt(classic)}`;
}

export const EVENT_POLICY_PROMPT = eventPolicy(true);
export const EVENT_TOOL_POLICY = eventPolicy(false);

// ── Field definitions ─────────────────────────────────────────────

export interface EventFieldDef {
  type: string;
  description: string;
  /** Override for the legacy JSON schema string format. */
  jsonHintOverride?: string;
}

export const EVENT_FIELDS: Record<string, EventFieldDef> = {
  eventTitle: {
    type: "string",
    description:
      "CRITICAL: Must include BOTH 'WHAT to do' AND 'WITH WHOM'. Use the user's specific name if known (e.g., 'Having coffee with the user'). DO NOT use your own character name in the title! If you don't explicitly include WITH WHOM the event is by name, it is a hard failure.",
  },
  eventDescription: {
    type: "string",
    description:
      "Detailed description of the event and virtual scene (e.g., 'Meeting at the cafe, chatting about life').",
  },
  scheduledDateStr: {
    type: "string",
    description:
      "YYYY-MM-DD format. Optional. If the user specifies a future date like 'tomorrow', 'Saturday', or 'next week', calculate the exact calendar date based on the 'Current time' provided in the context. When the reference combines a future date with a time-of-day (e.g., '明晚', 'tomorrow night'), set BOTH this date and scheduledStartTimeStr. Otherwise, return null.",
  },
  scheduledStartTimeStr: {
    type: "string",
    description:
      "HH:MM 24-hour format (e.g., '19:00'). CRITICAL: provide it whenever the accepted activity has ANY time anchor, not just exact clock times — an explicit time ('14:30', '8点', '8pm' → 24-hour form), a time-of-day word estimated to one concrete hour ('晚上'/'今晚'/'tonight' → '19:00'-'21:00', '傍晚'/'evening' → '18:00', '下午'/'afternoon' → '14:00', '中午'/'noon' → '12:00', '早上'/'morning' → '09:00', '深夜'/'late night' → '23:00'), or a date-only future plan ('下周六见', 'see you Saturday') with a natural default time (e.g., '19:00' for an evening hangout, '10:00' for an outing — with no time at all the appointment defaults to midnight). If that time-of-day has already passed per the 'Current time' in the context, the user effectively means now — use the current time. Return null ONLY when the activity starts immediately or the user gave no time reference at all — never drop a time reference the user made, or the event would be scheduled at the wrong moment.",
  },
  durationMins: {
    type: "number",
    description: "Duration of the event in minutes (e.g., 60).",
  },
  outfitId: {
    type: "string",
    description:
      "Wardrobe ID. Provide ONLY if the user explicitly requested an outfit change OR if the new activity conflicts with the current outfit context (e.g., SLEEPWEAR at home -> going outside). Otherwise, use null.",
  },
};

export const EVENT_REQUIRED_FIELDS = ["eventDescription"];

export const EVENT_TOOL_DESCRIPTION = `Auto-trigger an on-demand event the character accepted during this turn. ${EVENT_TOOL_POLICY}`;

// ── Schema builders ───────────────────────────────────────────────

/**
 * Build the tool inputSchema (for the tool-calling path).
 */
export function buildEventToolInputSchema() {
  const properties: Record<string, any> = {};
  for (const [name, field] of Object.entries(EVENT_FIELDS)) {
    properties[name] = {
      type: field.type,
      description: field.description,
    };
  }
  return {
    type: "object",
    properties,
    required: EVENT_REQUIRED_FIELDS,
  };
}

/**
 * Build the legacy JSON schema string (for the classic JSON-dispatcher
 * prompt). The eventTitle field is special — it interpolates the
 * user's name dynamically.
 */
export function buildEventJsonSchemaString(userName?: string): string {
  const name = userName || "the user";

  const lines: string[] = [];
  for (const [fieldName, field] of Object.entries(EVENT_FIELDS)) {
    let hint: string;
    if (fieldName === "eventTitle") {
      // Special: interpolate userName into the title hint
      hint = `CRITICAL: Must include BOTH 'WHAT to do' AND 'WITH WHOM' (use the user's specific name if known, e.g., 'Having coffee with ${name}'). DO NOT use your own character name in the title! If you don't explicitly include WITH WHOM the event is by name, it is a hard failure.`;
    } else if (field.jsonHintOverride) {
      hint = field.jsonHintOverride;
    } else {
      hint = field.description;
    }
    lines.push(`    "${fieldName}": "${hint}"`);
  }

  return lines.join(",\n");
}
