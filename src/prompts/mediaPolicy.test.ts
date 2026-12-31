/**
 * Media-unavailability promise rules.
 *
 * When photos or voice are not offered for a turn (channel gate, budget, or
 * requestTypes), the prompt must forbid the character from PROMISING that
 * media in dialogue — "我拍了张照片，等下发给你" with no photo behind it is
 * an immersion break, exactly like a leaked tool marker.
 */

import {
  buildInteractModalitiesInstruction,
  buildInteractSystemPrompt,
  buildProactiveSystemPrompt,
} from "./promptBuilders.js";
import { InteractRequestType } from "../types.js";
import type { CharacterState } from "../types.js";

const assert = {
  ok: (condition: any, msg?: string) => {
    if (!condition) throw new Error(msg || "Assertion failed: expected truthy value");
  },
};

const state = {
  name: "Test",
  dynamic_context: { temperature: 50 },
} as CharacterState;

const PHOTO_RULE = /Photos are unavailable for this message: NEVER say you are sending, just sent, or will send a photo/;
const VOICE_RULE = /Voice messages are unavailable for this message: NEVER say you are sending, just sent, or will send a voice clip/;

function runTests() {
  let passed = 0;
  let failed = 0;

  const tests: { name: string; run: () => void }[] = [
    {
      name: "only a current voice message with AUTO and VOICE enabled changes the sparse policy",
      run: () => {
        const { AUTO, TEXT, VOICE } = InteractRequestType;
        for (const classic of [true, false]) {
          const inputs = {
            state, availableOutfits: "None", types: [AUTO, TEXT, VOICE], isAuto: true,
            requestedOthers: [VOICE], embedJsonSchemaHint: classic,
          };
          const voice = buildInteractSystemPrompt({ ...inputs, userMessageIsVoice: true });
          assert.ok(voice.includes("prefer a single voice reply"));
          assert.ok(voice.includes(classic ? "include 'voiceArgs'" : "call generate_voice once alongside speak"));
          const text = buildInteractSystemPrompt(inputs);
          assert.ok(!text.includes("prefer a single voice reply") && text.includes("sparingly"));
          assert.ok(text.includes("The user explicitly requests a voice message."));
          assert.ok(VOICE_RULE.test(buildInteractModalitiesInstruction([AUTO, TEXT], true, [], classic, true)));
          assert.ok(
            buildInteractModalitiesInstruction([VOICE], false, [VOICE], classic, true) ===
            buildInteractModalitiesInstruction([VOICE], false, [VOICE], classic),
          );
        }
      },
    },
    {
      name: "proactive prompt without media forbids promising photos and voice (classic + agent)",
      run: () => {
        for (const classic of [true, false]) {
          const prompt = buildProactiveSystemPrompt({
            state, availableOutfits: "None", imageAllowed: false, voiceAllowed: false,
            embedJsonSchemaHint: classic,
          });
          assert.ok(PHOTO_RULE.test(prompt), `proactive classic=${classic} must include the photo promise rule`);
          assert.ok(VOICE_RULE.test(prompt), `proactive classic=${classic} must include the voice promise rule`);
        }
      },
    },
    {
      name: "proactive prompt with media allowed carries no promise rule",
      run: () => {
        const prompt = buildProactiveSystemPrompt({
          state, availableOutfits: "None", imageAllowed: true, voiceAllowed: true,
        });
        assert.ok(!PHOTO_RULE.test(prompt) && !VOICE_RULE.test(prompt));
      },
    },
    {
      name: "interact modalities without media forbid promising (classic + agent)",
      run: () => {
        for (const classic of [true, false]) {
          const instruction = buildInteractModalitiesInstruction(
            [InteractRequestType.AUTO, InteractRequestType.TEXT],
            true,
            [],
            classic,
          );
          assert.ok(PHOTO_RULE.test(instruction), `interact classic=${classic} must include the photo promise rule`);
          assert.ok(VOICE_RULE.test(instruction), `interact classic=${classic} must include the voice promise rule`);
        }
      },
    },
    {
      name: "interact modalities with image+voice allowed carry no promise rule",
      run: () => {
        const instruction = buildInteractModalitiesInstruction(
          [InteractRequestType.AUTO, InteractRequestType.TEXT, InteractRequestType.IMAGE, InteractRequestType.VOICE],
          true,
          [InteractRequestType.IMAGE, InteractRequestType.VOICE],
        );
        assert.ok(!PHOTO_RULE.test(instruction) && !VOICE_RULE.test(instruction));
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

  console.log(`\nmediaPolicy: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error("Tests failed");
}

runTests();
