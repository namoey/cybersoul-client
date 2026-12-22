/**
 * Schedule tools — reality-drift schedule refresh.
 *
 * The agent's prompt shows both the plan's Active/Next Event and the actual
 * ongoing scene. When those contradict each other (e.g. the story advanced
 * to a sudden encounter: the character is physically together with the user
 * while the plan still says she is at the office until 18:00, or still
 * "heading out to meet" for a meeting that already happened), the agent
 * calls `update_schedule`; the backend recomputes the remaining part of
 * today's schedule from the current time via the LLM.
 *
 * Complementary to `trigger_event` (see prompts/schedule.ts for the policy
 * split): trigger_event commits a NEW event when the user proposes one;
 * update_schedule only re-plans the existing day to match reality.
 *
 * Same swallow-on-failure semantics as eventTools: the refresh is a
 * side-effect; its failure is logged but does NOT abort the turn. The
 * backend fire-and-forgets the LLM pass, so this resolves quickly.
 */

import type { Tool } from "../agent/types.js";
import type { DispatcherIntent } from "../types.js";
import {
  SCHEDULE_TOOL_DESCRIPTION,
  buildScheduleRefreshToolInputSchema,
} from "../prompts/schedule.js";

export interface UpdateScheduleResult {
  /** Always `undefined` today — the backend recomputes asynchronously. Here for observability. */
  requested?: {
    reason: string;
  };
}

export function buildUpdateScheduleTool(): Tool<
  NonNullable<DispatcherIntent["scheduleRefresh"]>,
  UpdateScheduleResult
> {
  return {
    name: "update_schedule",
    description: SCHEDULE_TOOL_DESCRIPTION,
    inputSchema: buildScheduleRefreshToolInputSchema(),
    async execute(args, ctx) {
      try {
        await ctx.api.requestScheduleRefresh({
          reason: args.reason,
        });
        return { requested: { reason: args.reason } };
      } catch (e) {
        console.error(
          "[CyberSoulClient] update_schedule request failed:",
          e,
        );
        return {};
      }
    },
  };
}
