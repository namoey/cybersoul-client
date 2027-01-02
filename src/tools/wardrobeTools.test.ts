/**
 * Wardrobe tool tests — list_wardrobe + wear_outfit.
 *
 * Layer B characterization: `list_wardrobe` is a read-only lookup that
 * maps `GET /wardrobe` items to compact { id, name, category }
 * entries; `wear_outfit` calls `POST /wardrobe/:id/wear`, emits the
 * `outfit-worn` event and returns the payload, and propagates
 * backend failures before any confirmation is published.
 */

import { EventStream } from "../agent/eventStream.js";
import { buildGiftOutfitTool, buildListWardrobeTool, buildWearOutfitTool } from "./wardrobeTools.js";
import type { AgentEvent } from "../agent/types.js";
import type { ToolContext } from "../agent/types.js";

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
  rejects: async (fn: () => Promise<unknown>, msg?: string) => {
    try {
      await fn();
    } catch {
      return;
    }
    throw new Error(msg || "Expected the promise to reject");
  },
};

function buildToolCtx(api: Partial<ToolContext["api"]>): ToolContext {
  return {
    api: api as ToolContext["api"],
    state: { name: "TestChar", current_time: new Date().toISOString(), dynamic_context: {} } as any,
    params: {},
  };
}

async function runTests() {
  let passed = 0;
  let failed = 0;

  const tests: { name: string; run: () => Promise<void> | void }[] = [
    {
      name: "list_wardrobe — maps loader items to compact entries, read-only",
      run: async () => {
        const calls: string[] = [];
        const tool = buildListWardrobeTool(async () => {
          calls.push("list");
          return [
            { id: "w1", itemName: "红裙", category: "CASUAL" as any, promptModifier: "red dress" },
            { id: "w2", itemName: "睡衣", category: "SLEEPWEAR" as any, promptModifier: "pajamas" },
          ];
        });
        const r = await tool.execute({}, buildToolCtx({}));
        assert.deepEqual(r.outfits, [
          { id: "w1", name: "红裙", category: "CASUAL" },
          { id: "w2", name: "睡衣", category: "SLEEPWEAR" },
        ]);
        assert.equal(calls.length, 1);
      },
    },
    {
      name: "list_wardrobe — empty wardrobe yields an empty list (never undefined)",
      run: async () => {
        const tool = buildListWardrobeTool(async () => []);
        const r = await tool.execute({}, buildToolCtx({}));
        assert.deepEqual(r.outfits, []);
      },
    },
    {
      name: "list_wardrobe — loader failure propagates instead of returning an empty inventory",
      run: async () => {
        const tool = buildListWardrobeTool(async () => {
          throw new Error("wardrobe fetch failed (500)");
        });
        await assert.rejects(() => tool.execute({}, buildToolCtx({})));
      },
    },
    {
      name: "gift_outfit — only confirmed additions emit a gift event",
      run: async () => {
        const sink = new EventStream();
        const counts: Array<number | undefined> = [];
        sink.attachLegacy({ onOutfitGifted: gift => counts.push(gift.count) });
        const tool = buildGiftOutfitTool(sink);
        const empty = await tool.execute({ descriptionText: "裙子" }, buildToolCtx({ giftOutfit: async () => 0 }));
        assert.equal(empty.giftedOutfit, undefined);
        const ctx = buildToolCtx({ giftOutfit: async () => 2 });
        const r = await tool.execute({ descriptionText: "白色连衣裙" }, ctx);
        assert.ok(r.giftedOutfit, "gifted payload present");
        assert.deepEqual(counts, [2]);
      },
    },
    {
      name: "gift_outfit — failure or empty description never emits a gift event",
      run: async () => {
        const sink = new EventStream();
        let emitted = 0;
        sink.attachLegacy({ onOutfitGifted: () => emitted++ });
        const tool = buildGiftOutfitTool(sink);
        const failCtx = buildToolCtx({
          giftOutfit: async () => {
            throw new Error("gift failed");
          },
        });
        const r = await tool.execute({ descriptionText: "红裙" }, failCtx);
        assert.ok(r.giftedOutfit === undefined, "no payload on failure");
        await tool.execute({ descriptionText: "   " }, buildToolCtx({}));
        assert.equal(emitted, 0);
      },
    },
    {
      name: "wear_outfit — POSTs the outfitId, emits outfit-worn and returns the payload",
      run: async () => {
        const sink = new EventStream();
        const events: AgentEvent[] = [];
        sink.attachLegacy({
          onOutfitWorn: (payload) => events.push({ type: "outfit-worn", payload }),
        });
        const tool = buildWearOutfitTool(sink);
        const worn: string[] = [];
        const ctx = buildToolCtx({
          wearOutfit: async (id: string) => {
            worn.push(id);
            return { id, itemName: "蓝裙", category: "CASUAL" };
          },
        });
        const r = await tool.execute({ outfitId: "w-blue " }, ctx);
        assert.deepEqual(worn, ["w-blue"]); // trimmed before the call
        assert.deepEqual(r.wornOutfit, { outfitId: "w-blue", itemName: "蓝裙", category: "CASUAL" });
        assert.equal(events.length, 1);
        assert.deepEqual((events[0] as any).payload, r.wornOutfit);
      },
    },
    {
      name: "wear_outfit — empty/missing outfitId is a no-op (no API call, no event)",
      run: async () => {
        const sink = new EventStream();
        const events: AgentEvent[] = [];
        sink.attachLegacy({
          onOutfitWorn: (payload) => events.push({ type: "outfit-worn", payload }),
        });
        const tool = buildWearOutfitTool(sink);
        let called = 0;
        const ctx = buildToolCtx({
          wearOutfit: async () => {
            called++;
            return { id: "x" };
          },
        });
        for (const args of [{ outfitId: "  " }, {}, undefined as any]) {
          const r = await tool.execute(args, ctx);
          assert.ok(r.wornOutfit === undefined, "no payload on empty input");
        }
        assert.equal(called, 0);
        assert.equal(events.length, 0);
      },
    },
    {
      name: "wear_outfit — backend failure propagates without a confirmation",
      run: async () => {
        const tool = buildWearOutfitTool(new EventStream());
        const ctx = buildToolCtx({
          wearOutfit: async () => {
            throw new Error("Failed to wear outfit (500)");
          },
        });
        await assert.rejects(() => tool.execute({ outfitId: "w-404" }, ctx));
      },
    },
    {
      name: "wear_outfit — payload omits omitted name/category instead of fabricating them",
      run: async () => {
        const sink = new EventStream();
        const tool = buildWearOutfitTool(sink);
        const ctx = buildToolCtx({
          wearOutfit: async (id: string) => ({ id }),
        });
        const r = await tool.execute({ outfitId: "w-min" }, ctx);
        assert.deepEqual(r.wornOutfit, { outfitId: "w-min" });
      },
    },
  ];

  for (const test of tests) {
    try {
      await test.run();
      passed++;
      console.log(`✅ ${test.name}`);
    } catch (error) {
      failed++;
      console.error(`❌ ${test.name}`);
      console.error(error instanceof Error ? error.stack : error);
    }
  }

  console.log(`\nTests completed: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    throw new Error("Tests failed");
  }
}

runTests().catch((e) => {
  console.error(e);
});
