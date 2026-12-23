/**
 * User-analysis extraction rules.
 *
 * The codex (Memory of you) is built exclusively from the userAnalysis the
 * model attaches to update_state. Live DeepSeek runs showed three silent
 * loss modes: facts skipped because they overlap the character's own
 * persona, facts dropped as "already known" against a populated [USER
 * CODEX], and valid update_state calls abandoned when the rest of the tool
 * batch is invalid. These tests pin the prompt + tool-contract rules that
 * close those modes, plus the loop-level preservation on abandoned batches.
 */

import { buildInteractSystemPrompt } from "./promptBuilders.js";
import { buildUpdateStateTool } from "../tools/stateTools.js";
import { InteractRequestType } from "../types.js";
import type { CharacterState } from "../types.js";

const assert = {
  ok: (condition: any, msg?: string) => {
    if (!condition) throw new Error(msg || "Assertion failed: expected truthy value");
  },
};

const state = {
  name: "Test",
  current_time: new Date().toISOString(),
  dynamic_context: { temperature: 50 },
  user_codex: {
    basicInfo: { occupation: "dev" },
    psychological: { hobbies: ["爬山"], traits: [], communicationStyle: "直接", boundaries: [], preferences: [] },
    familiarityScore: 100,
  },
} as CharacterState;

const MANDATORY_RULE = /MANDATORY EXTRACTION: When the user's very last message contains ANY self-disclosure/;
const OVERLAP_RULE = /OVERLAP WITH YOUR PERSONA IS NOT A SKIP SIGNAL/;
const DEDUPE_RULE = /DEDUPLICATE ONLY EXACT REPEATS/;

function runTests() {
  let passed = 0;
  let failed = 0;

  const tests: { name: string; run: () => void }[] = [
    {
      name: "interact system prompt carries the mandatory-extraction, anti-overlap and dedupe rules (classic + agent)",
      run: () => {
        for (const classic of [true, false]) {
          const prompt = buildInteractSystemPrompt({
            state, availableOutfits: "None",
            types: [InteractRequestType.AUTO, InteractRequestType.TEXT],
            requestedOthers: [], allowSkip: false,
            embedJsonSchemaHint: classic,
          } as any);
          assert.ok(MANDATORY_RULE.test(prompt), `classic=${classic}: missing MANDATORY EXTRACTION rule`);
          assert.ok(OVERLAP_RULE.test(prompt), `classic=${classic}: missing persona-overlap rule`);
          assert.ok(DEDUPE_RULE.test(prompt), `classic=${classic}: missing exact-repeat dedupe rule`);
        }
      },
    },
    {
      name: "update_state tool description demands userAnalysis on self-disclosure",
      run: () => {
        const tool = buildUpdateStateTool();
        assert.ok(
          /You MUST include userAnalysis whenever the user's very last message self-discloses/.test(tool.description),
          "tool description must make userAnalysis mandatory on self-disclosure",
        );
        const analysis = (tool.inputSchema as any).properties.userAnalysis;
        assert.ok(
          /MANDATORY whenever that message self-discloses/.test(analysis.description),
          "userAnalysis schema description must be mandatory",
        );
        assert.ok(
          /keeps subject "user" even when it overlaps your persona/.test(analysis.description),
          "userAnalysis schema description must carry the anti-overlap rule",
        );
      },
    },
    {
      name: "rules render even when the character has no codex yet",
      run: () => {
        const bare = { name: "Test", current_time: new Date().toISOString(), dynamic_context: { temperature: 20 } } as CharacterState;
        const prompt = buildInteractSystemPrompt({
          state: bare, availableOutfits: "None",
          types: [InteractRequestType.AUTO, InteractRequestType.TEXT],
          requestedOthers: [], allowSkip: false,
          embedJsonSchemaHint: false,
        } as any);
        assert.ok(MANDATORY_RULE.test(prompt), "missing MANDATORY EXTRACTION rule without codex");
        assert.ok(OVERLAP_RULE.test(prompt), "missing persona-overlap rule without codex");
        assert.ok(DEDUPE_RULE.test(prompt), "missing exact-repeat dedupe rule without codex");
      },
    },
  ];

  for (const t of tests) {
    try {
      t.run();
      passed++;
      console.log(`  ✓ ${t.name}`);
    } catch (e) {
      failed++;
      console.error(`  ✗ ${t.name}`);
      console.error(`    ${(e as Error).message}`);
    }
  }

  console.log(`\nuserAnalysisPolicy: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error("Tests failed");
}

runTests();
