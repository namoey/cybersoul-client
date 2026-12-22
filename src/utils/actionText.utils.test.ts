/**
 * Action-text normalization tests — the paren-doubling bug fix.
 *
 * Renderers wrap `actionText` in their own parentheses (chat bubble
 * `({actionBody})`, history transcript ` (${actionText})`), so the SDK
 * must deliver the content WITHOUT any parentheses. Models violate this
 * with ASCII/full-width wraps, double layers, and mixed forms.
 */

import { normalizeActionText } from "./actionText.utils.js";

const assert = {
  equal: (a: any, b: any, msg?: string) => {
    if (a !== b)
      throw new Error(msg || `Assertion failed: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
  },
};

function runTests() {
  let passed = 0;
  let failed = 0;

  const cases: Array<{ name: string; input: unknown; expected: string }> = [
    { name: "plain action passes through unchanged", input: "她笑了笑，端起咖啡", expected: "她笑了笑，端起咖啡" },
    { name: "single ASCII wrap is stripped", input: "(smiles and sits down)", expected: "smiles and sits down" },
    { name: "double ASCII wrap is stripped (the reported doubling shape)", input: "((微笑))", expected: "微笑" },
    { name: "full-width wrap is stripped", input: "（她笑了笑，轻轻搅动咖啡）", expected: "她笑了笑，轻轻搅动咖啡" },
    { name: "mixed ASCII/full-width wrap is stripped", input: "(（微笑）)", expected: "微笑" },
    { name: "triple wrap is stripped", input: "(((waving)))", expected: "waving" },
    { name: "inner whitespace collapses after stripping", input: "( 微笑 )", expected: "微笑" },
    { name: "wrapped prefix keeps the trailing text", input: "（她笑了笑）端起咖啡", expected: "她笑了笑端起咖啡" },
    { name: "mid-text parens are removed too (stylistic)", input: "她坐下来(安静地)看书", expected: "她坐下来安静地看书" },
    { name: "paren-only input becomes empty (no action)", input: "（）", expected: "" },
    { name: "non-string input becomes empty", input: undefined, expected: "" },
    { name: "trailing whitespace is trimmed", input: "(waving)   ", expected: "waving" },
  ];

  for (const c of cases) {
    try {
      const result = normalizeActionText(c.input);
      assert.equal(result, c.expected, `${c.name}: got ${JSON.stringify(result)}`);
      console.log(`✅ ${c.name}`);
      passed++;
    } catch (e: any) {
      console.error(`❌ ${c.name}`);
      console.error(`   ${e?.message ?? e}`);
      failed++;
    }
  }

  console.log(`\nTests completed: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    throw new Error("Tests failed");
  }
}

runTests();
