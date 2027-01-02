/**
 * `extractIntentFromRawText` characterization tests.
 *
 * This helper is the defense against the raw-JSON-leak-into-chat bug
 * (cybersoul-chat report 2026-07-31): when a model on the tool-calling
 * or streaming path ignores the native tool declarations and dumps the
 * nested schema as plain text content, this helper recovers the same
 * `DispatcherIntent` the real tool-call path would have produced — by
 * reusing `toolCallsToIntent` as the single source of truth for field
 * mapping.
 *
 * These tests pin:
 *   - The exact user-reported leak shape is recovered correctly.
 *   - The flat classic schema is also handled.
 *   - Prose / preamble / malformed input returns null (caller fallback).
 *   - null-valued tool keys are skipped (model said "not this tool").
 */

import {
  extractIntentFromRawText,
  decideTurn,
  dialogueOnly,
  readDialogueCorrection,
} from "./extractIntentFromRawText.js";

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

  const tests: { name: string; run: () => void }[] = [
    {
      name: "explicit face requests are bounded, typed and never extracted from dialogue",
      run: () => {
        const read = (expression?: unknown) => extractIntentFromRawText(JSON.stringify({
          textResponse: "保持微笑五分钟", companion: { emotion: "neutral", intensity: 0, expression },
        }));
        assert.equal(read()?.companion?.expression, undefined);
        assert.deepEqual(read({ action: "hold", name: "smile" })?.companion?.expression,
          { action: "hold", name: "smile", seconds: 300 });
        assert.deepEqual(read({ action: "hold", name: "kiss", seconds: 3600 })?.companion?.expression,
          { action: "hold", name: "kiss", seconds: 1800 });
        assert.deepEqual(read({ action: "release" })?.companion?.expression, { action: "release" });
        for (const seconds of [null, "300", 0, -2, 1.5]) {
          assert.equal(read({ action: "hold", name: "pain", seconds })?.companionIssue, "shape");
        }
        assert.equal(read({ action: "show", name: "unknown" })?.companionIssue, "shape");
      },
    },
    {
      name: "voice-only and recovered dialogue retain a validated cue, never extra actions",
      run: () => {
        const companion = { emotion: "shy", intensity: .75 };
        const content = JSON.stringify({ textResponse: "hi", companion, stateUpdate: { unknown: 1 } });
        const expected = { textResponse: "hi", companion };
        assert.deepEqual(dialogueOnly({ textResponse: content, toolCalls: [] }), expected);
        assert.deepEqual(readDialogueCorrection(content, false), { kind: "reply", intent: expected });
        assert.deepEqual(extractIntentFromRawText(JSON.stringify({ voiceArgs: { textForVoice: "hi" }, companion }))?.companion, companion);
        for (const bad of [{ emotion: "other" }, { intensity: "70%" }, { baseline: "angry" }, { command: "blink" }]) {
          const result = extractIntentFromRawText(JSON.stringify({ textResponse: "hi", companion: { ...companion, ...bad } }));
          assert.equal(result?.textResponse, "hi");
          assert.equal(result?.companion, undefined);
          assert.ok(result?.companionIssue);
        }
      },
    },
    {
      name: "only one explicit speaker is recoverable; never raw text, partial, mixed or ambiguous turns",
      run: () => {
        const text = (textResponse: string) => dialogueOnly({ textResponse, toolCalls: [] });
        assert.deepEqual(text('{"textResponse":"hello","stateUpdate":{"bad":1}}'), { textResponse: "hello" });
        assert.equal(text("hello"), null);
        assert.equal(text('<speak>hello</speak>'), null);
        assert.equal(text('{"textResponse":"hello","imageParams":{"scene":"cafe"}}'), null);
        const speak = { name: "speak", arguments: '{"text":"hello"}' };
        assert.equal(dialogueOnly({ textResponse: "", toolCalls: [speak, speak] }), null);
        assert.equal(dialogueOnly({ textResponse: "", toolCalls: [speak], stopReason: "length" }), null);
        assert.equal(readDialogueCorrection('{"shouldSkipInteract":true}', false).kind, "invalid");
        assert.equal(readDialogueCorrection('{"shouldSkipInteract":true}', true).kind, "skip");
        assert.equal(readDialogueCorrection('{"textResponse":"<bad>hello</bad>"}', true).kind, "invalid");
      },
    },
    {
      name: "returns null for undefined / null / empty input",
      run: () => {
        assert.equal(extractIntentFromRawText(undefined), null);
        assert.equal(extractIntentFromRawText(null), null);
        assert.equal(extractIntentFromRawText(""), null);
        assert.equal(extractIntentFromRawText("   "), null);
      },
    },
    {
      name: "returns null for ordinary prose (the hot path — no JSON.parse)",
      run: () => {
        // Reasoning / preamble / a model that just talked instead of tools.
        assert.equal(extractIntentFromRawText("I think the user wants a photo."), null);
        assert.equal(
          extractIntentFromRawText("Let me respond warmly to their message."),
          null,
        );
      },
    },
    {
      name: "returns null for prose that merely mentions a brace",
      run: () => {
        // Contains no `{` → skipped before parse.
        assert.equal(extractIntentFromRawText("Sure! not json at all"), null);
      },
    },
    {
      name: "returns null for malformed JSON",
      run: () => {
        assert.equal(extractIntentFromRawText("{not valid json"), null);
        assert.equal(extractIntentFromRawText("{,,,}"), null);
      },
    },
    {
      name: "recovers the EXACT user-reported leak shape (nested tool schema)",
      run: () => {
        // Verbatim from the bug report — nested {speak:{text,actionText},
        // update_state:{stateUpdate:...}, and null tool slots.
        const leak = `{"speak":{"text":"怕了吧～那还不赶紧想想拿什么来赎我🥺 奶茶、小蛋糕，一样都不能少哦，不然豆豆可要挠你门啦😤","actionText":"我趴在工位上，指尖轻轻敲着手机屏幕，嘴角忍不住翘起来，想象着哥哥看到这条消息的表情。"},"update_state":{"stateUpdate":{"temperatureDelta":1,"ongoingScene":{"scene":"工位上写季度数据报告，偷偷和哥哥聊天","outfit":"粉色花卉真丝连衣裙"}}},"generate_image":null,"generate_voice":null,"trigger_event":null,"gift_outfit":null,"like_picture":null,"end_turn":null,"skip_turn":null,"skip_proactive":null}`;
        const intent = extractIntentFromRawText(leak);
        assert.ok(intent, "expected intent for nested schema");
        assert.equal(
          intent!.textResponse,
          "怕了吧～那还不赶紧想想拿什么来赎我🥺 奶茶、小蛋糕，一样都不能少哦，不然豆豆可要挠你门啦😤",
        );
        assert.equal(
          intent!.actionText,
          "我趴在工位上，指尖轻轻敲着手机屏幕，嘴角忍不住翘起来，想象着哥哥看到这条消息的表情。",
        );
        assert.ok(intent!.stateUpdate, "expected stateUpdate folded through");
        assert.equal(intent!.stateUpdate!.temperatureDelta, 1);
        assert.equal(intent!.imageParams, undefined, "null generate_image must be skipped");
        assert.equal(intent!.voiceArgs, undefined, "null generate_voice must be skipped");
      },
    },
    {
      name: "nested schema with markdown code fence is still recovered",
      run: () => {
        const leak = "```json\n" +
          JSON.stringify({
            speak: { text: "hi", actionText: "(waves)" },
            update_state: null,
            generate_image: null,
          }) +
          "\n```";
        const intent = extractIntentFromRawText(leak);
        assert.ok(intent);
        assert.equal(intent!.textResponse, "hi");
        // Paren-normalized: renderers add their own parens around the action.
        assert.equal(intent!.actionText, "waves");
      },
    },
    {
      name: "nested schema tolerates smart quotes (robustJsonParse path)",
      run: () => {
        const leak = `{"speak":{"text":"hello”,”actionText”:”(smiles)”}}`;
        // Should not throw — returns either a recovered intent or null,
        // but never throws. Accept either; the key guarantee is no-throw.
        const intent = extractIntentFromRawText(leak);
        // Robust parse should recover the text field.
        if (intent) assert.equal(intent.textResponse, "hello");
      },
    },
    {
      name: "nested schema with only speak still recovers text",
      run: () => {
        const intent = extractIntentFromRawText(`{"speak":{"text":"just talking"}}`);
        assert.ok(intent);
        assert.equal(intent!.textResponse, "just talking");
      },
    },
    {
      name: "pure skip_turn-as-text (no speak) is recovered as shouldSkipInteract — the reported leak",
      run: () => {
        // The exact user-reported shape: skip_turn with a reason, NO speak.
        // Previously this leaked because the detection gate required a speak key.
        const leak = `{"skip_turn":{"reason":"对方只是回了声'嗯嗯'确认晚安，对话已自然结束，薇薇困得眼皮打架，该睡了，不需要再回复。"}}`;
        const intent = extractIntentFromRawText(leak);
        assert.ok(intent, "expected skip_turn-as-text to be recovered");
        assert.equal(intent!.shouldSkipInteract, true, "skip_turn must map to shouldSkipInteract");
        assert.ok(
          intent!.skipReason && intent!.skipReason.includes("晚安"),
          "skipReason must carry the reason text",
        );
        // No text should leak as the reply — skip turns produce no message.
        assert.ok(
          !intent!.textResponse || intent!.textResponse.trim().length === 0,
          "skip_turn must not populate textResponse",
        );
      },
    },
    {
      name: "pure bare \"skip\" alias (no skip_turn) is recovered as a generic skip — the reported leak",
      run: () => {
        // The exact user-reported shape (2026-08-09): the model abbreviated
        // skip_turn to the bare key "skip". Previously this leaked because
        // "skip" is not in NESTED_TOOL_KEYS — recovery returned null and the
        // raw JSON string became the chat reply.
        const leak = `{"skip": {"reason": "\u55ef\u55ef\u662f\u53e5\u6536\u5c3e\u7684\u5e94\u7b54\uff0c\u4ea4\u6613\u5df2\u8c08\u59a5\uff0c\u6ca1\u6709\u9700\u8981\u63a5\u7684\u8bdd\u3002"}}`;
        const intent = extractIntentFromRawText(leak);
        assert.ok(intent, "expected bare skip alias to be recovered");
        assert.equal(intent!.shouldSkipInteract, true, "skip alias must map to shouldSkipInteract");
        assert.equal(intent!.shouldSkipProactive, true, "skip alias must map to shouldSkipProactive");
        assert.ok(
          intent!.skipReason && intent!.skipReason.length > 0,
          "skipReason must carry the reason text",
        );
        assert.ok(
          !intent!.textResponse || intent!.textResponse.trim().length === 0,
          "skip alias must not populate textResponse (would leak)",
        );
      },
    },
    {
      name: "tool-name abbreviations resolve to canonical tools (like → like_picture)",
      run: () => {
        // Without alias resolution, a bare {"like":{}} would leak as raw
        // JSON — same class of bug as the "skip" leak, different tool.
        const intent = extractIntentFromRawText(`{"like": {}}`);
        assert.ok(intent, "expected bare 'like' alias to be recovered");
        assert.equal(intent!.likePreviousPicture, true, "'like' must map to likePreviousPicture");
        assert.ok(
          !intent!.textResponse || intent!.textResponse.trim().length === 0,
          "like alias must not populate textResponse (would leak)",
        );
      },
    },
    {
      name: "tool-name abbreviations resolve (end → end_turn, image → generate_image)",
      run: () => {
        const intent = extractIntentFromRawText(`{"end": {}, "image": {"prompt": "a sunset"}}`);
        assert.ok(intent);
        assert.equal(intent!.isEndTurn, true, "'end' must map to end_turn");
        assert.ok(intent!.imageParams, "'image' must map to generate_image (imageParams set)");
      },
    },
    {
      name: "classic updateSchedule field maps to scheduleRefresh (reality-drift refresh)",
      run: () => {
        const raw = JSON.stringify({
          textResponse: "我也没想到会在这碰到你！",
          updateSchedule: {
            reason: "剧情推进到突然见面：现在和用户在咖啡厅，原计划的下午工作安排已不成立",
          },
        });
        const intent = extractIntentFromRawText(raw);
        assert.ok(intent, "expected intent with updateSchedule");
        assert.equal(intent!.textResponse, "我也没想到会在这碰到你！");
        assert.deepEqual(intent!.scheduleRefresh, {
          reason: "剧情推进到突然见面：现在和用户在咖啡厅，原计划的下午工作安排已不成立",
        });
      },
    },
    {
      name: "null updateSchedule slot is skipped (matches the other null tool slots)",
      run: () => {
        const raw = JSON.stringify({
          textResponse: "ok",
          updateSchedule: null,
        });
        const intent = extractIntentFromRawText(raw);
        assert.ok(intent);
        assert.equal(intent!.scheduleRefresh, undefined);
      },
    },
    {
      name: "formatting variants normalize — camelCase / casing / separators match canonical",
      run: () => {
        // normalizeToolKey collapses these to "skipturn" == canonical skip_turn,
        // so no per-variant alias entry is needed.
        for (const variant of [
          `{"skipTurn":{"reason":"r"}}`,
          `{"Skip_Turn":{"reason":"r"}}`,
          `{"SKIP-TURN":{"reason":"r"}}`,
        ]) {
          const intent = extractIntentFromRawText(variant);
          assert.ok(intent, `expected variant to resolve: ${variant}`);
          assert.equal(
            intent!.shouldSkipInteract,
            true,
            `variant must resolve to skip_turn: ${variant}`,
          );
        }
      },
    },
    {
      name: "recovery is authoritative — callers must not fall back to raw JSON for empty textResponse",
      run: () => {
        // Contract guard: when recovery succeeds, the returned intent is
        // authoritative. A pure-signal payload (skip_turn/end_turn) has
        // empty textResponse BY DESIGN — that's not a reason for callers
        // to overwrite it with the raw JSON string (which would leak).
        // This test pins the returned shape so the wiring in the four
        // dispatch paths (which check !textResponse → fall back) can rely
        // on: recovery success ⇒ textResponse is intentional, never
        // back-filled with raw content by the caller.
        const leak = `{"end_turn":{}}`;
        const intent = extractIntentFromRawText(leak);
        assert.ok(intent);
        assert.equal(intent!.isEndTurn, true);
        assert.equal(intent!.textResponse, "", "empty textResponse is intentional");
      },
    },
    {
      name: "pure skip_proactive-as-text is recovered as shouldSkipProactive",
      run: () => {
        const leak = `{"skip_proactive":{"reason":"nothing to say right now"}}`;
        const intent = extractIntentFromRawText(leak);
        assert.ok(intent);
        assert.equal(intent!.shouldSkipProactive, true);
        assert.equal(intent!.skipReason, "nothing to say right now");
      },
    },
    {
      name: "pure end_turn-as-text is recovered as isEndTurn",
      run: () => {
        const leak = `{"end_turn":{}}`;
        const intent = extractIntentFromRawText(leak);
        assert.ok(intent);
        assert.equal(intent!.isEndTurn, true);
      },
    },
    {
      name: "flat classic schema (textResponse at top level) is returned",
      run: () => {
        const flat = JSON.stringify({
          textResponse: "flat reply",
          actionText: "(flat action)",
          stateUpdate: { temperatureDelta: 2 },
        });
        const intent = extractIntentFromRawText(flat);
        assert.ok(intent);
        assert.equal(intent!.textResponse, "flat reply");
        // Paren-normalized: renderers add their own parens around the action.
        assert.equal(intent!.actionText, "flat action");
        assert.equal(intent!.stateUpdate!.temperatureDelta, 2);
      },
    },
    {
      name: "flat dialogue survives tool-like signal keys and retains image intent",
      run: () => {
        const intent = extractIntentFromRawText(JSON.stringify({
          textResponse: "Here's my drawing",
          endTurn: false, likePreviousPicture: true, followUpInMins: 5,
          likePicture: false,
          imageParams: { mode: "full-prompt", full_prompt: "a sketch" },
        }));
        assert.equal(intent?.textResponse, "Here's my drawing");
        assert.ok(!intent?.isEndTurn && intent?.likePreviousPicture);
        assert.equal(intent?.followUpInMins, 5);
        assert.equal(intent?.imageParams?.full_prompt, "a sketch");
      },
    },
    {
      name: "classic wearOutfit field maps to wearOutfit {outfitId} (camelCase → tool → intent)",
      run: () => {
        const intent = extractIntentFromRawText(JSON.stringify({
          textResponse: "好呀，等我一下～",
          wearOutfit: { outfitId: "w-12345" },
          giftOutfit: null,
        }));
        assert.equal(intent?.textResponse, "好呀，等我一下～");
        assert.deepEqual(intent?.wearOutfit, { outfitId: "w-12345" });
        // Null tool slots are skipped by the envelope walker (§ contract:
        // "null-valued tool keys are skipped"), so giftOutfit stays unset.
        assert.equal(intent?.giftOutfit, undefined);
        const blank = extractIntentFromRawText(JSON.stringify({
          textResponse: "ok", wearOutfit: { outfitId: "" },
        }));
        assert.equal(blank?.wearOutfit, undefined, "blank outfitId must be dropped");
      },
    },
    {
      name: "a skip signal never synthesizes a flat voice or image",
      run: () => {
        const intent = extractIntentFromRawText(
          '{"skip_turn":{},"voiceArgs":{"textForVoice":"ignore"},"imageParams":{"mode":"structured"}}',
        );
        assert.ok(intent?.shouldSkipInteract);
        assert.equal(intent?.voiceArgs, undefined);
        assert.equal(intent?.imageParams, undefined);
      },
    },
    {
      name: "unknown objects are invalid, not an intentional skip",
      run: () => {
        for (const leak of [
          `{"foo":"bar"}`,            // truly unrelated JSON
          `{"list":[1,2,3]}`,          // array-valued, no dialogue
          `{"thought":"hmm, not sure"}`, // stray reasoning
        ]) {
          assert.equal(extractIntentFromRawText(leak), null);
        }
      },
    },
    {
      name: "JSON array (not object) returns null — arrays aren't intent objects",
      run: () => {
        assert.equal(extractIntentFromRawText(`[1,2,3]`), null);
      },
    },
    {
      name: "a reason without a skip signal cannot silently end a turn",
      run: () => {
        // The exact user-reported shape (2026-08-10): the model emitted
        // the skip_turn args object as text, WITHOUT the skip_turn wrapper.
        // Previously leaked because recovery returned null and the harness
        // fallback assigned the raw JSON to textResponse.
        const leak = `{"reason":"对方只是简单应和收尾，对话已自然结束，无需再补一句。"}`;
        assert.equal(decideTurn({ textResponse: leak, toolCalls: [] }, "optional").kind, "invalid");
      },
    },
    {
      name: "reason alongside dialogue fields does NOT become a skip (avoids false positive)",
      run: () => {
        // A flat schema that happens to have a `reason` field must NOT
        // be misread as a skip — textResponse presence wins.
        const intent = extractIntentFromRawText(
          `{"textResponse":"hello","reason":"just chatting"}`,
        );
        assert.ok(intent);
        assert.equal(intent!.textResponse, "hello");
        assert.ok(
          !intent!.shouldSkipInteract,
          "must not skip when textResponse is present",
        );
      },
    },
    {
      name: "unframed text, unknown markup and partial state are never dialogue",
      run: () => {
        for (const textResponse of [
          "some reasoning", "<speak>hello</speak><update_state\">", "<new_protocol>test",
          '{"textResponse":"<future_tool>data</future_tool>"}', '{"textResponse":"broken',
          '{"stateUpdate":{"temperatureDelta":1}}', '{"skip_turn":"false"}',
        ]) {
          assert.equal(decideTurn({ textResponse, toolCalls: [] }, "optional").kind, "invalid");
        }
      },
    },
    {
      name: "a valid speaker field takes precedence over the provider's preamble",
      run: () => {
        const decision = decideTurn({ textResponse: "reasoning", toolCalls: [
          { name: "speak", arguments: '{"text":"你好呀，今天天气真不错～"}' },
        ] }, "reactive");
        assert.ok(decision.kind === "reply" && decision.intent.textResponse === "你好呀，今天天气真不错～");
      },
    },
    {
      name: "explicit skip requires permission and the correct channel",
      run: () => {
        const skip = { textResponse: '{"shouldSkipInteract":true}', toolCalls: [] };
        assert.equal(decideTurn(skip, "optional").kind, "skip");
        assert.equal(decideTurn(skip, "reactive").kind, "invalid");
        assert.equal(decideTurn(skip, "proactive").kind, "invalid");
      },
    },
    {
      name: "natural punctuation in validated dialogue is preserved",
      run: () => {
        const intent = extractIntentFromRawText('{"textResponse":"{微笑} 3 < 5，收到 <3"}');
        assert.equal(intent?.textResponse, "{微笑} 3 < 5，收到 <3");
      },
    },
  ];

  for (const test of tests) {
    try {
      test.run();
      passed++;
      console.log(`  ✓ ${test.name}`);
    } catch (e) {
      failed++;
      console.error(`  ✗ ${test.name}`);
      console.error(`    ${(e as Error).message}`);
    }
  }

  console.log(`\nextractIntentFromRawText: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error("Tests failed");
}

runTests();
