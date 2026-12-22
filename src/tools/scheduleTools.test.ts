/**
 * `update_schedule` tool execution tests.
 *
 * Layer B (see
 * cybersoul-service/doc/cybersoul-client-agent-harness-tech-approach.md
 * §5.2). The tool is the agent-path wrapper around
 * POST /characters/schedule/refresh: it must forward the reason to
 * `ctx.api.requestScheduleRefresh`, return `{requested}` on success, and
 * SWALLOW backend failures (the refresh is a side-effect; a failed request
 * must never abort the chat turn) — the same contract as `trigger_event`.
 */

import { buildUpdateScheduleTool } from "./scheduleTools.js";
import { SCHEDULE_TOOL_DESCRIPTION } from "../prompts/schedule.js";

const assert = {
  equal: (a: any, b: any, msg?: string) => {
    if (a !== b)
      throw new Error(msg || `Assertion failed: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
  },
  deepEqual: (a: any, b: any, msg?: string) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
      throw new Error(msg || `Deep assertion failed: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
  },
  ok: (condition: any, msg?: string) => {
    if (!condition) throw new Error(msg || "Assertion failed: expected truthy value");
  },
};

function runTests() {
  let passed = 0;
  let failed = 0;

  const tests: { name: string; run: () => void | Promise<void> }[] = [
    {
      name: "update_schedule — forwards the reason to requestScheduleRefresh and reports requested",
      run: async () => {
        const calls: any[] = [];
        const api = {
          requestScheduleRefresh: async (payload: any) => {
            calls.push(payload);
          },
        };
        const tool = buildUpdateScheduleTool();
        const result = await tool.execute(
          { reason: "剧情推进到突然见面：和用户在咖啡厅" },
          { api } as any,
        );
        assert.deepEqual(calls, [
          { reason: "剧情推进到突然见面：和用户在咖啡厅" },
        ]);
        assert.deepEqual(result.requested, {
          reason: "剧情推进到突然见面：和用户在咖啡厅",
        });
      },
    },
    {
      name: "update_schedule — backend failure is swallowed, returns {} (never aborts the turn)",
      run: async () => {
        const api = {
          requestScheduleRefresh: async () => {
            throw new Error("backend down");
          },
        };
        const tool = buildUpdateScheduleTool();
        const result = await tool.execute(
          { reason: "sudden encounter" },
          { api } as any,
        );
        assert.deepEqual(result, {});
      },
    },
    {
      name: "update_schedule — schema requires a string reason and the description carries the trigger_event split",
      run: () => {
        const tool: any = buildUpdateScheduleTool();
        assert.equal(tool.name, "update_schedule");
        assert.equal(tool.inputSchema.type, "object");
        assert.deepEqual(tool.inputSchema.required, ["reason"]);
        assert.ok(tool.inputSchema.properties.reason);
        // The policy must keep the two schedule tools from conflicting:
        // trigger_event commits user-proposed activities; update_schedule
        // handles reality drift; never both for the same cause.
        assert.ok(
          SCHEDULE_TOOL_DESCRIPTION.includes("trigger_event"),
          "description must reference trigger_event",
        );
        assert.ok(
          /never call both/i.test(SCHEDULE_TOOL_DESCRIPTION),
          "description must forbid calling both for the same cause",
        );
      },
    },
  ];

  async function main() {
    for (const t of tests) {
      try {
        await t.run();
        console.log(`✅ ${t.name}`);
        passed++;
      } catch (e: any) {
        console.error(`❌ ${t.name}`);
        console.error(`   ${e?.message ?? e}`);
        failed++;
      }
    }

    console.log(`\nTests completed: ${passed} passed, ${failed} failed.`);
    if (failed > 0) {
      throw new Error("Tests failed");
    }
  }

  return main();
}

runTests();
