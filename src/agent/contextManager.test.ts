/**
 * ContextManager characterization tests.
 *
 * Layer B (see
 * cybersoul-service/doc/cybersoul-client-agent-harness-tech-approach.md
 * §5.2). The ContextManager extraction is a Phase-1 low-risk win
 * (§6.3) that consolidates the duplicated `prepare*Context` preambles.
 * These tests pin its behavior so a regression in any of the three
 * concerns it owns — state fetch, wardrobe caching, request-type
 * normalization — fails CI before it ships.
 *
 * Follows the existing SDK test style (assert + runner), matching
 * `src/utils/json.utils.test.ts`.
 */

import { ContextManager } from "../agent/contextManager.js";
import {
  InteractRequestType,
  type CharacterState,
  type WardrobeItem,
  type WardrobeCategory,
} from "../types.js";
import { CyberSoulApi } from "../api/cyberSoulApi.js";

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

const FIXTURE_STATE: CharacterState = {
  current_time: "2026-07-21T10:00:00+08:00",
  name: "TestChar",
  relationship_stage: "FRIENDLY",
  dynamic_context: { temperature: 60 },
};

const FIXTURE_WARDROBE: WardrobeItem[] = [
  {
    id: "w1",
    itemName: "Casual Tee",
    category: "CASUAL" as WardrobeCategory,
    promptModifier: "",
  },
  {
    id: "w2",
    itemName: "Formal Suit",
    category: "FORMAL" as WardrobeCategory,
    promptModifier: "",
  },
];

function makeMockApi(opts: {
  state?: CharacterState;
  wardrobe?: WardrobeItem[];
  wardrobeThrows?: boolean;
}): CyberSoulApi {
  return {
    getState: async () => opts.state ?? FIXTURE_STATE,
    getWardrobe: async () => {
      if (opts.wardrobeThrows) throw new Error("wardrobe fetch failed");
      return opts.wardrobe ?? FIXTURE_WARDROBE;
    },
  } as unknown as CyberSoulApi;
}

async function runTests() {
  let passed = 0;
  let failed = 0;

  const tests: { name: string; run: () => void | Promise<void> }[] = [
    {
      name: "only prompt reads use the summary view; legacy servers and full Moment callers keep working",
      run: async () => {
        const urls: string[] = [];
        const api = new CyberSoulApi({
          characterKey: "fixture", backendUrl: "https://fixture.test",
          fetchImpl: async url => {
            urls.push(String(url));
            return Response.json({ data: Array.from({ length: 12 }, (_, i) => ({
              summary: `entry-${i}`, likedPictures: [{ mediaId: `photo-${i}` }],
            })) });
          },
        });
        const cm = new ContextManager(api);
        assert.equal((await cm.getRecentMoments()).length, 10);
        assert.ok(urls[0].endsWith("/characters/moments?view=prompt"));
        assert.equal((await api.getMoments(12))[11].likedPictures?.[0].mediaId, "photo-11");
        assert.ok(urls[1].endsWith("/characters/moments"));
      },
    },
    {
      name: "ContextManager.prepareInteract — derives isAuto from AUTO + drops AUTO/TEXT from requestedOthers",
      run: async () => {
        const api = makeMockApi({});
        const cm = new ContextManager(api);
        const ctx = await cm.prepareInteract({
          userMessage: "hi",
          requestTypes: [InteractRequestType.AUTO, InteractRequestType.TEXT],
        });
        assert.ok(ctx.isAuto, "AUTO should set isAuto=true");
        assert.ok(!ctx.requestedOthers.includes(InteractRequestType.AUTO));
        assert.ok(!ctx.requestedOthers.includes(InteractRequestType.TEXT));
        assert.equal(ctx.state.name, "TestChar");
      },
    },
    {
      name: "ContextManager.prepareInteract — explicit IMAGE+VOICE requestTypes preserves them in requestedOthers",
      run: async () => {
        const api = makeMockApi({});
        const cm = new ContextManager(api);
        const ctx = await cm.prepareInteract({
          userMessage: "hi",
          requestTypes: [InteractRequestType.IMAGE, InteractRequestType.VOICE],
        });
        // TEXT is force-added by normalizeRequestTypes
        assert.ok(ctx.types.includes(InteractRequestType.TEXT), "TEXT must always be present");
        assert.ok(ctx.requestedOthers.includes(InteractRequestType.IMAGE));
        assert.ok(ctx.requestedOthers.includes(InteractRequestType.VOICE));
        assert.ok(!ctx.isAuto, "no AUTO → isAuto should be false");
      },
    },
    {
      name: "ContextManager.prepareProactive — imageAllowed derived from requestedOthers (no AUTO gate)",
      run: async () => {
        const api = makeMockApi({});
        const cm = new ContextManager(api);
        const ctx = await cm.prepareProactive({
          requestTypes: [InteractRequestType.IMAGE],
        });
        assert.ok(ctx.imageAllowed, "IMAGE in requestTypes → imageAllowed=true");
      },
    },
    {
      name: "ContextManager.prepareProactive — imageAllowed false when IMAGE absent",
      run: async () => {
        const api = makeMockApi({});
        const cm = new ContextManager(api);
        const ctx = await cm.prepareProactive({ requestTypes: [] });
        // Empty requestTypes defaults to [AUTO, TEXT]; AUTO/TEXT filtered out of requestedOthers
        assert.ok(!ctx.imageAllowed, "no IMAGE → imageAllowed=false");
      },
    },
    {
      name: "ContextManager.getWardrobePromptStr — formats wardrobe items as ID/Name/Category lines",
      run: async () => {
        const api = makeMockApi({});
        const cm = new ContextManager(api);
        const str = await cm.getWardrobePromptStr();
        assert.ok(str.includes("- ID: w1 | Name: Casual Tee | Category: CASUAL"));
        assert.ok(str.includes("- ID: w2 | Name: Formal Suit | Category: FORMAL"));
      },
    },
    {
      name: "ContextManager.getWardrobePromptStr — falls back to 'None available' on empty wardrobe",
      run: async () => {
        const api = makeMockApi({ wardrobe: [] });
        const cm = new ContextManager(api);
        const str = await cm.getWardrobePromptStr();
        assert.equal(str, "None available");
      },
    },
    {
      name: "a failed wardrobe read is unknown, never cached as an empty inventory",
      run: async () => {
        const responses = [
          Response.json({}, { status: 403 }), new Response("not json"), Response.json({}),
          Response.json({ data: [] }),
        ];
        const cm = new ContextManager(new CyberSoulApi({
          backendUrl: "https://fixture.test", characterKey: "fixture",
          fetchImpl: async () => responses.shift()!,
        }));
        assert.ok((await cm.getWardrobePromptStr()).includes("unknown"));
        await assert.rejects(() => cm.getWardrobeItems());
        await assert.rejects(() => cm.getWardrobeItems());
        assert.equal(await cm.getWardrobePromptStr(), "None available");
        assert.deepEqual(await cm.getWardrobeItems(), []);
        assert.equal(responses.length, 0);
      },
    },
    {
      name: "a slow pre-gift read cannot overwrite the post-gift wardrobe; concurrent lookups share one request",
      run: async () => {
        const api = makeMockApi({});
        let finish!: (items: WardrobeItem[]) => void;
        let reads = 0;
        api.getWardrobe = async () => ++reads === 1
          ? new Promise<WardrobeItem[]>(resolve => { finish = resolve; })
          : FIXTURE_WARDROBE;
        const cm = new ContextManager(api);
        const stale = Promise.all([cm.getWardrobeItems(), cm.getWardrobeItems()]);
        assert.equal(reads, 1);
        cm.invalidateWardrobe();
        await cm.getWardrobeItems();
        finish([]);
        await stale;
        assert.deepEqual(await cm.getWardrobeItems(), FIXTURE_WARDROBE);
        assert.equal(reads, 2);
      },
    },
    {
      name: "ContextManager.getWardrobePromptStr — 5-minute cache TTL (no refetch within window)",
      run: async () => {
        let fetchCount = 0;
        const api: CyberSoulApi = {
          getState: async () => FIXTURE_STATE,
          getWardrobe: async () => {
            fetchCount++;
            return FIXTURE_WARDROBE;
          },
        } as unknown as CyberSoulApi;
        const cm = new ContextManager(api);
        await cm.getWardrobePromptStr();
        await cm.getWardrobePromptStr();
        await cm.getWardrobePromptStr();
        assert.equal(fetchCount, 1, "wardrobe should be fetched exactly once within the TTL");
      },
    },
    {
      name: "ContextManager.getWardrobeItems — 5-minute TTL cache shared with the prompt string (one GET per window)",
      run: async () => {
        let fetchCount = 0;
        const api: CyberSoulApi = {
          getState: async () => FIXTURE_STATE,
          getWardrobe: async () => {
            fetchCount++;
            return FIXTURE_WARDROBE;
          },
        } as unknown as CyberSoulApi;
        const cm = new ContextManager(api);
        const items = await cm.getWardrobeItems();
        assert.equal(items.length, 2);
        await cm.getWardrobeItems();
        await cm.getWardrobePromptStr();  // prompt path reuses the raw cache
        await cm.getWardrobeItems();
        assert.equal(fetchCount, 1, "prompt string + tool lookups converge on a single GET");
      },
    },
    {
      name: "ContextManager.getWardrobeItems — failures propagate and are never cached (next call retries)",
      run: async () => {
        let calls = 0;
        const api: CyberSoulApi = {
          getState: async () => FIXTURE_STATE,
          getWardrobe: async () => {
            calls++;
            if (calls === 1) throw new Error("wardrobe fetch failed");
            return FIXTURE_WARDROBE;
          },
        } as unknown as CyberSoulApi;
        const cm = new ContextManager(api);
        await assert.rejects(() => cm.getWardrobeItems(), "error must reach the tool caller");
        const items = await cm.getWardrobeItems();
        assert.equal(items.length, 2, "failure was not cached — the retry succeeds");
        assert.equal(calls, 2);
      },
    },
    {
      name: "ContextManager.invalidateWardrobe — clears both the raw items and the prompt string caches",
      run: async () => {
        let fetchCount = 0;
        const api: CyberSoulApi = {
          getState: async () => FIXTURE_STATE,
          getWardrobe: async () => {
            fetchCount++;
            return FIXTURE_WARDROBE;
          },
        } as unknown as CyberSoulApi;
        const cm = new ContextManager(api);
        await cm.getWardrobeItems();
        await cm.getWardrobePromptStr();
        assert.equal(fetchCount, 1);
        cm.invalidateWardrobe();
        await cm.getWardrobeItems();
        await cm.getWardrobePromptStr();
        assert.equal(fetchCount, 2, "invalidation forces a fresh fetch for both surfaces");
      },
    },
  ];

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
    throw new Error('Tests failed');
  }
}

void runTests();
