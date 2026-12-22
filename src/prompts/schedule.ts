/**
 * Single source of truth for the update_schedule tool schema and policy.
 *
 * Both dispatch paths consume this:
 *   - Tool-calling path: `buildScheduleRefreshToolInputSchema()` → tool inputSchema
 *   - Classic JSON-dispatcher: `buildScheduleJsonSchemaString()` → embedded in prompt
 *
 * Same pattern as prompts/event.ts — eliminates schema drift.
 *
 * Division of labor with trigger_event (the reason both exist):
 *   trigger_event  — the user PROPOSED a new activity/hangout and the character
 *                    accepts: commits a concrete event block (time/duration/
 *                    outfit) into the plan; the backend re-arranges the rest
 *                    of the day around it.
 *   update_schedule — reality already drifted from the plan with NO committed
 *                    event (story-driven encounter, plans that became
 *                    impossible): re-computes the remaining schedule from the
 *                    current time so it matches what is actually happening.
 */

// ── Field definitions ─────────────────────────────────────────────

export interface ScheduleFieldDef {
  type: string;
  description: string;
}

export const SCHEDULE_REFRESH_FIELDS: Record<string, ScheduleFieldDef> = {
  reason: {
    type: "string",
    description:
      "One short concrete sentence (same language as the conversation) describing what actually changed and why the remaining plan no longer holds — e.g. '剧情推进到突然见面：现在和用户在咖啡厅，原计划的下午工作安排已不成立'. This is fed to the planner that rebuilds the rest of the day.",
  },
};

export const SCHEDULE_REQUIRED_FIELDS = ["reason"];

// ── Policy guidance ───────────────────────────────────────────────
// Used in the tool description AND the classic prompt's policy section.

function schedulePolicy(classic: boolean): string {
  const include = classic
    ? "Include 'updateSchedule'"
    : "Call update_schedule";
  const omit = classic
    ? "set 'updateSchedule' to null"
    : "do not call update_schedule";
  return `- ${include} ONLY when your actual current situation has diverged from what today's plan assumes for the rest of the day AND no event was committed for it. Typical cases: an UNPLANNED in-person encounter just happened (the story moved, or you ran into each other) so you are physically together while the plan still has you elsewhere or still 'heading out to meet' later; an activity started or ended far off its planned time so the remaining blocks no longer make sense; your day changed unilaterally (NOT a proposal from the user). The backend then re-computes the remaining schedule from the current time.
    - DO NOT ${include} for: activities/hangouts the user proposes and you accept (that is trigger_event — it commits the event AND already re-arranges the rest of the day around it); scheduling future appointments (also trigger_event with a date); minor scene drift that is still consistent with the plan's Active Event. When in doubt, ${omit}.
    - NEVER call both trigger_event and update_schedule for the same cause in one turn — trigger_event's backend pass already refreshes the rest of the day.
    - THROTTLE (hard): the backend ignores refresh requests that repeat within ~10 minutes. Call it once when the divergence appears; do not re-call it every turn while the plan catches up in the background.`;
}

export const SCHEDULE_POLICY_PROMPT = schedulePolicy(true);
export const SCHEDULE_TOOL_POLICY = schedulePolicy(false);

export const SCHEDULE_TOOL_DESCRIPTION = `Ask the backend to re-compute the remainder of today's schedule from the current time, because reality diverged from the plan. ${SCHEDULE_TOOL_POLICY}`;

// ── Schema builders ───────────────────────────────────────────────

/**
 * Build the tool inputSchema (for the tool-calling path).
 */
export function buildScheduleRefreshToolInputSchema() {
  const properties: Record<string, any> = {};
  for (const [name, field] of Object.entries(SCHEDULE_REFRESH_FIELDS)) {
    properties[name] = {
      type: field.type,
      description: field.description,
    };
  }
  return {
    type: "object",
    properties,
    required: SCHEDULE_REQUIRED_FIELDS,
  };
}

/**
 * Build the legacy JSON schema string (for the classic JSON-dispatcher
 * prompt).
 */
export function buildScheduleJsonSchemaString(): string {
  const lines: string[] = [];
  for (const [fieldName, field] of Object.entries(SCHEDULE_REFRESH_FIELDS)) {
    lines.push(`    "${fieldName}": "${field.description}"`);
  }
  return lines.join(", ");
}
