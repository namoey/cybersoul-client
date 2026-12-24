/**
 * Tests for the reply-format host-fragment composition.
 *
 * Pins the contract of [composeHostFragment]:
 *  - "default" / omitted → undefined → byte-identical prompt (no
 *    injection, no token cost) for callers that never opted in.
 *  - "chat-burst" → the CHAT_BURST_PROMPT block, alone or joined after
 *    a caller's own systemPromptFragment (caller fragment first).
 */

import { CHAT_BURST_PROMPT, composeHostFragment } from "./replyFormat.js";

const assert = {
  equal: (a: any, b: any, msg?: string) => {
    if (a !== b)
      throw new Error(msg || `Assertion failed: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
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
      name: "default / omitted → undefined (byte-identical prompt)",
      run: () => {
        assert.equal(composeHostFragment(undefined, undefined), undefined);
        assert.equal(composeHostFragment(undefined, "default"), undefined);
        assert.equal(composeHostFragment("", "default"), undefined);
      },
    },
    {
      name: "chat-burst → the convention block",
      run: () => {
        assert.equal(composeHostFragment(undefined, "chat-burst"), CHAT_BURST_PROMPT);
      },
    },
    {
      name: "caller fragment + chat-burst → joined, caller first",
      run: () => {
        const composed = composeHostFragment("Always reply in French", "chat-burst");
        assert.ok(composed!.startsWith("Always reply in French\n\n"), "caller fragment first");
        assert.ok(composed!.includes(CHAT_BURST_PROMPT), "convention block second");
      },
    },
    {
      name: "whitespace-only caller fragment is dropped",
      run: () => {
        assert.equal(composeHostFragment("   \n  ", "default"), undefined);
        const composed = composeHostFragment("   \n  ", "chat-burst");
        assert.equal(composed, CHAT_BURST_PROMPT);
      },
    },
    {
      name: "the convention block keeps its hard-won wording guards",
      run: () => {
        // Escaped-string example (never bare lines — models mimic shapes).
        assert.ok(CHAT_BURST_PROMPT.includes('"今天好累\\n不过想到你就开心了\\n晚上一起吃饭?"'));
        // Structured-output guard (prevents CyberSoulInvalidOutputError).
        assert.ok(CHAT_BURST_PROMPT.includes("never reply with the chat lines as raw text"));
        // Voice turns are never split.
        assert.ok(CHAT_BURST_PROMPT.includes("voice messages are never split"));
      },
    },
  ];

  for (const t of tests) {
    try {
      t.run();
      passed++;
      console.log(`  ✔ ${t.name}`);
    } catch (err) {
      failed++;
      console.error(`  ✖ ${t.name}`);
      console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(`\nreplyFormat: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) throw new Error("Tests failed");
}

runTests();
