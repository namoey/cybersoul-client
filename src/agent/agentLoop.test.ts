/**
 * Phase 3.3 — multi-step agent loop tests.
 *
 * Layer B (see
 * cybersoul-service/doc/cybersoul-client-agent-harness-tech-approach.md
 * §5.2). Pins the loop's three termination modes + tool-result
 * feedback semantics:
 *
 *   - Single iteration (no tool calls) terminates naturally.
 *   - Multi-iteration (tool calls in iter 1, no calls in iter 2)
 *     feeds results back and accumulates intent.
 *   - maxIterations cap fires after N iterations.
 *   - maxTotalTokensEstimate cap fires when budget exceeded.
 *   - Tool errors become JSON error objects the model can react to.
 *   - Unknown tools produce an error result, don't crash the loop.
 */

import { AgentHarness } from "./agentHarness.js";
import { CyberSoulClient } from "../client.js";
import { CyberSoulAgent } from "./cyberSoulAgent.js";
import { InteractRequestType } from "../types.js";
import * as policy from "../proactive/policy.js";
import { EventStream } from "./eventStream.js";
import { ToolRegistry } from "../tools/toolRegistry.js";
import { CyberSoulInsufficientPointsError, CyberSoulInvalidOutputError } from "../errors.js";
import type { AgentEvent, Tool } from "./types.js";
import type {
  BaseLLMProvider,
  LLMChatResult,
  LLMToolCall,
} from "../types.js";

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

/**
 * Scripted LLM that returns a sequence of LLMChatResults, one per
 * `chat()` call. Lets tests deterministically drive the loop's
 * iterations.
 */
class ScriptedLLM implements BaseLLMProvider {
  public callCount = 0;
  public capturedMessages: any[] = [];
  constructor(private script: LLMChatResult[]) {}
  async generate(): Promise<string> {
    return "{}";
  }
  async chat(params: {
    messages: any[];
    tools: any[];
  }): Promise<LLMChatResult> {
    this.callCount++;
    // Capture the message history so tests can verify tool-result
    // messages were appended between iterations.
    this.capturedMessages.push([...params.messages]);
    const result = this.script[Math.min(this.callCount - 1, this.script.length - 1)];
    return result;
  }
}

function buildToolCtx(stubApi: any = {}): any {
  return {
    api: stubApi,
    state: { name: "TestChar", dynamic_context: {} },
    params: {},
  };
}

const blue = { id: "w-blue", itemName: "蓝裙", category: "CASUAL" };
const call = (name: string, args: Record<string, unknown>) =>
  ({ type: "function", id: name, function: { name, arguments: JSON.stringify(args) } });

function wardrobeChat(script: (ReturnType<typeof call>[] | string)[], status = 200) {
  const native = Array.isArray(script[0]);
  const writes: string[] = [];
  const prompts: string[] = [];
  const inventory = [blue];
  const effects: string[] = [];
  const scenes: unknown[] = [];
  let reads = 0;
  let active: typeof blue | null = null;
  const client = new CyberSoulClient({
    backendUrl: "https://backend.test", characterKey: "fixture",
    llmConfig: { provider: `wardrobe-${native}`, model: "test", apiKey: "fixture" },
    agentLoop: { maxIterations: 5 },
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/template")) return Response.json({
        apiUrl: "https://provider.test/chat", headersTemplate: {}, basePayload: {},
        responsePath: "choices.0.message.content",
        ...(native && { toolsPayloadTemplate: { tools: "{{tools}}" },
          toolCallsResponsePath: "choices.0.message.tool_calls", toolCallArgsResponsePath: "function.arguments" }),
      });
      if (path.endsWith("/state")) return Response.json({ data: {
        name: "Test", current_time: new Date().toISOString(), active_wardrobe: active, dynamic_context: {},
      } });
      if (path.endsWith("/moments")) return Response.json({ data: [] });
      if (path.endsWith("/wardrobe")) {
        reads++;
        return Response.json({ data: inventory });
      }
      if (path.endsWith("/gift-outfit")) {
        inventory.push({ ...blue, id: "w-red", itemName: "红裙" });
        return Response.json({ status: "success", count: 1 });
      }
      if (path.endsWith("/dynamic-context")) {
        effects.push("scene");
        scenes.push(JSON.parse(String(init?.body)).ongoingScene);
        return Response.json({ status: "success", dynamicContext: {} });
      }
      if (path.endsWith("/image/generate")) {
        effects.push("photo");
        return Response.json({ image_url: "https://example.test/photo" });
      }
      if (path.endsWith("/wardrobe/w-blue/wear")) {
        writes.push(`${init?.method} ${path}`);
        if (new Headers(init?.headers).get("Content-Type") === "application/json" && !init?.body) {
          return Response.json({ code: "FST_ERR_CTP_EMPTY_JSON_BODY" }, { status: 400 });
        }
        if (status !== 200) return Response.json({ error: "No daily plan" }, { status });
        active = blue;
        effects.push("wear");
        return Response.json({ success: true, data: active });
      }
      if (path === "/chat" && script.length) {
        prompts.push(String(init?.body));
        const step = script.shift();
        const message = Array.isArray(step) ? { content: "", tool_calls: step } : { content: step };
        return Response.json({ choices: [{ message }] });
      }
      throw new Error("Unexpected request: " + path);
    },
  });
  return { client, agent: new CyberSoulAgent({ client }), writes, prompts, effects, scenes, reads: () => reads };
}

async function runTests() {
  let passed = 0;
  let failed = 0;

  const tests: { name: string; run: () => void | Promise<void> }[] = [
    {
      name: "companion cues are opt-in and reach early and final results without another request",
      run: async () => {
        for (const tools of [false, true]) {
          const prompts: string[] = [];
          const cue = { emotion: "concern", intensity: .78, baseline: "drowsy" };
          const client = new CyberSoulClient({
            backendUrl: "https://backend.test", characterKey: "fixture",
            llmConfig: { provider: `test-companion-${tools}`, model: "fixture", apiKey: "fixture" },
            agentLoop: { maxIterations: 2 },
            fetchImpl: async (url, init) => {
              const path = new URL(String(url)).pathname;
              if (path.endsWith("/template")) return Response.json({
                apiUrl: "https://provider.test/chat", headersTemplate: {}, basePayload: { messages: [] },
                responsePath: "choices.0.message.content",
                ...(tools && { toolsPayloadTemplate: { tools: "{{tools}}" },
                  toolCallsResponsePath: "choices.0.message.tool_calls", toolCallArgsResponsePath: "function.arguments" }),
              });
              if (path.endsWith("/state")) return Response.json({
                data: { name: "Test", current_time: new Date().toISOString() },
              });
              if (path !== "/chat") return Response.json({ data: [] });
              prompts.push(String(init?.body));
              const companion = prompts.length === 3 ? { ...cue, intensity: 9 }
                : prompts.length === 5 ? undefined : { ...cue, emotion: " Concern ", intensity: "0.78",
                  ...(prompts.length === 6 && { expression: { action: "hold", name: "smile", seconds: 300 } }) };
              const message = tools ? { content: "", tool_calls: [{
                type: "function", id: "call", function: { name: "speak", arguments: JSON.stringify({ text: "Hello", companion }) },
              }] } : { content: JSON.stringify({ textResponse: "Hello", companion }) };
              return Response.json({ choices: [{ message }] });
            },
          });
          for (const enabled of [false, true, true]) {
            const events: unknown[] = [];
            const reply = await client.interact({ userMessage: "hi", companionMode: enabled,
              onTextReady: (_, __, meta) => events.push(meta?.companion) });
            const expected = prompts.length === 2 ? cue : undefined;
            assert.equal(reply.textResponse, "Hello");
            assert.equal(JSON.stringify(reply.companion), JSON.stringify(expected));
            assert.equal(reply.companionIssue, prompts.length === 3 ? "intensity" : undefined);
            assert.equal(JSON.stringify(events), JSON.stringify([expected]));
          }
          assert.equal(prompts.length, 3);
          assert.ok(!prompts[0].includes("Every non-skipped reply"));
          assert.ok(prompts[1].includes("Every non-skipped reply"));
          if (tools) assert.ok(prompts[1].includes('"required":["text","companion"]'));
          const proactiveEvents: unknown[] = [];
          const proactive = await client.proactiveInteract({ companionMode: true,
            onTextReady: (_, __, meta) => proactiveEvents.push(meta?.companion) });
          assert.equal(prompts.length, 4);
          assert.ok(prompts[3].includes("Every non-skipped reply"));
          assert.equal(JSON.stringify(proactive.companion), JSON.stringify(cue));
          assert.equal(JSON.stringify(proactiveEvents), JSON.stringify([cue]));
          const missing = await client.interact({ userMessage: "hi", companionMode: true });
          assert.equal(missing.companionIssue, "missing");
          assert.equal(missing.textResponse, "Hello");
          assert.equal(prompts.length, 5);
          const early: unknown[] = [];
          const held = await client.interact({ userMessage: "保持微笑5分钟", companionMode: true,
            onTextReady: (_, __, meta) => early.push(meta?.companion?.expression) });
          assert.equal(prompts.length, 6);
          assert.ok(prompts[5].includes("hold"));
          assert.equal(JSON.stringify(held.companion?.expression), JSON.stringify({ action: "hold", name: "smile", seconds: 300 }));
          assert.equal(JSON.stringify(early), JSON.stringify([held.companion?.expression]));
        }
      },
    },
    {
      name: "plain chat retries with a minimal JSON task, preserving persona and ignoring all actions",
      run: async () => {
        const requests: string[] = [];
        const client = new CyberSoulClient({
          backendUrl: "https://backend.test", characterKey: "fixture",
          llmConfig: { provider: "test-classic-recovery", model: "test", apiKey: "fixture" },
          fetchImpl: async (url, init) => {
            const path = new URL(String(url)).pathname;
            if (path.endsWith("/template")) return Response.json({
              apiUrl: "https://provider.test/chat", headersTemplate: {}, basePayload: {},
              responsePath: "choices.0.message.content",
            });
            if (path.endsWith("/state")) return Response.json({
              data: { name: "Test", current_time: new Date().toISOString(), compliance_boundary: { promptTemplate: "platform-rule" } },
            });
            if (path.endsWith("/moments") || path.endsWith("/wardrobe")) return Response.json({ data: [] });
            requests.push(path);
            if (path !== "/chat") throw new Error("Unexpected side effect");
            const { messages, tools } = JSON.parse(String(init?.body));
            assert.equal(tools, undefined);
            if (requests.length === 2) {
              const prompt = JSON.stringify(messages);
              for (const value of ["platform-rule", "host-rule", "previous", "context", "在吗"]) assert.ok(prompt.includes(value));
              assert.ok(!/invalid-raw|update_state|generate_image|Output JSON Schema/.test(prompt));
            }
            const content = requests.length === 1 ? "invalid-raw"
              : '{"textResponse":"在呢","imageParams":{"scene":"cafe"},"stateUpdate":{"temperatureDelta":3},"isEndTurn":true}';
            return Response.json({ choices: [{ message: { content } }] });
          },
        });
        const reply = await client.interact({
          userMessage: "在吗", localContext: "context", systemPromptFragment: "host-rule",
          history: [{ role: "user", content: "previous" }],
          requestTypes: [InteractRequestType.AUTO, InteractRequestType.IMAGE],
        });
        assert.equal(reply.textResponse, "在呢");
        assert.equal(reply.stateUpdate, undefined);
        assert.equal(reply.isEndTurn, undefined);
        assert.equal(requests.join(), "/chat,/chat");
      },
    },
    {
      name: "text-only recovery retains recall results without running a lookup twice",
      run: async () => {
        const llm = new ScriptedLLM([
          { textResponse: "", toolCalls: [{ name: "recall_chat_history", arguments: "{}" }] },
          { textResponse: "invalid-raw", toolCalls: [] },
        ]);
        let lookups = 0;
        const registry = new ToolRegistry([{
          name: "recall_chat_history", description: "", inputSchema: {},
          execute: async () => { lookups++; return { transcript: "Orchid Cafe" }; },
        }]);
        const harness = new AgentHarness(llm, new EventStream(), true, undefined, results => {
          assert.equal(results.length, 1);
          assert.ok(results[0].includes("Orchid Cafe"));
          return [{ role: "user", content: "fixture" }];
        });
        llm.generate = async () => '{"textResponse":"Orchid!"}';
        const result = await harness.runInteractDispatchLoop([], [], registry, buildToolCtx(), { maxIterations: 3 });
        assert.equal(result.parsedIntent.textResponse, "Orchid!");
        assert.equal(lookups, 1);
        assert.equal(llm.callCount, 2);
      },
    },
    {
      name: "validate the whole batch before callbacks or effects; conclude on the corrected speak",
      run: async () => {
        const effects: string[] = [];
        const tools = ["speak", "generate_image", "generate_voice", "update_state"].map(name => ({
          name, description: name, inputSchema: {},
          execute: async () => { effects.push(name); return {}; },
        }));
        const speech = { name: "speak", arguments: '{"text":"ready"}' };
        const batch = [
          speech, { name: "generate_image", arguments: '{"scene":"cafe"}' },
          { name: "update_state", arguments: '{"stateUpdate":{"temperatureDelta":1}}' },
        ];
        const llm = new ScriptedLLM([
          { textResponse: "", toolCalls: [...batch, { name: "generate_voice", arguments: '{"textForVoice":"<bad>"}' }] },
          { textResponse: "internal", toolCalls: [...batch, { name: "generate_voice", arguments: '{"textForVoice":"ready"}' }] },
          { textResponse: "", toolCalls: batch },
        ]);
        const sink = new EventStream();
        const displayed: string[] = [];
        sink.attachLegacy({ onTextReady: text => displayed.push(text) });
        const result = await new AgentHarness(llm, sink).runInteractDispatchLoop(
          [], tools, new ToolRegistry(tools), buildToolCtx(), { maxIterations: 5 },
        );
        assert.equal(llm.callCount, 2);
        assert.equal(displayed.join(), "ready");
        assert.equal(effects.sort().join(), "generate_image,generate_voice,speak,update_state");
        assert.equal(result.parsedIntent.textResponse, "ready");
        assert.ok(!JSON.stringify(llm.capturedMessages[1]).includes("<bad>"));
      },
    },
    {
      name: "invalid tool batch still dispatches its parseable update_state before dialogue recovery",
      run: async () => {
        const executed: any[] = [];
        const tools = [
          { name: "speak", description: "speak", inputSchema: {}, execute: async () => ({}) },
          {
            name: "update_state", description: "state", inputSchema: {},
            execute: async (args: any) => {
              executed.push(args);
              return { persisted: { status: "success" } };
            },
          },
        ];
        const stateArgs = {
          stateUpdate: { temperatureDelta: 1 },
          userAnalysis: {
            newFactsLearned: [
              { category: "hobby", value: "photography", subject: "user", evidence: "我最近喜欢上了摄影" },
            ],
          },
        };
        const llm = new ScriptedLLM([
          {
            textResponse: "",
            toolCalls: [
              { name: "speak", arguments: '{"text":' },
              { name: "update_state", arguments: JSON.stringify(stateArgs) },
            ],
          },
        ]);
        llm.generate = async () => '{"textResponse":"好呀"}';
        const harness = new AgentHarness(llm, new EventStream(), false, undefined, () => [
          { role: "user", content: "correction" },
        ]);
        const result = await harness.runInteractDispatchLoop(
          [], tools, new ToolRegistry(tools), buildToolCtx(), { maxIterations: 3 },
        );
        assert.equal(result.parsedIntent.textResponse, "好呀");
        assert.equal(executed.length, 1, "the parseable update_state must survive the invalid batch");
        assert.equal(executed[0].userAnalysis.newFactsLearned[0].value, "photography");
        assert.ok(result.loopDispatchedTools?.has("update_state"), "client must skip re-running update_state");
      },
    },
    {
      name: "a delivered market gift cannot be added again by the dispatcher",
      run: async () => {
        const harness = new AgentHarness(new ScriptedLLM([]), new EventStream(), false);
        let writes = 0;
        const ctx = buildToolCtx({ giftOutfit: async () => ++writes });
        for (const delivered of [true, false]) {
          await harness.runInteractSideEffects(
            { types: [InteractRequestType.TEXT], isAuto: false },
            { giftOutfit: { descriptionText: "Blue coat" }, textResponse: "Thanks!" },
            { userMessage: "A coat", outfitAlreadyDelivered: delivered },
            "Thanks!", ctx,
          );
          assert.equal(writes, delivered ? 0 : 1);
        }
      },
    },
    {
      name: "pick then wear: repair speech alone, stage a separate wear call and confirm once before dialogue",
      run: async () => {
        const { agent, client, writes } = wardrobeChat([
          [call("list_wardrobe", { purpose: "browse" })], [call("speak", { text: "选好了，蓝裙" })],
          [call("list_wardrobe", { purpose: "wear" })], [call("speak", { text: "Voilà !" })],
          [call("wear_outfit", { outfitId: blue.id })], [call("speak", { text: "C’est fait !" })],
        ]);
        const choice = await client.interact({ userMessage: "选一件衣服", requestTypes: [InteractRequestType.TEXT] });
        assert.equal(choice.textResponse, "选好了，蓝裙");
        assert.equal(writes.length, 0);
        const events: string[] = [];
        for await (const event of agent.run({
          userMessage: "那就这件吧", requestTypes: [InteractRequestType.TEXT],
          history: [{ role: "user", content: "选一件衣服" }, { role: "assistant", content: choice.textResponse! }],
        })) {
          if (event.type === "outfit-worn") events.push(event.payload.outfitId);
          if (event.type === "text-ready") events.push(event.text);
        }
        assert.deepEqual(events, [blue.id, "C’est fait !"]);
        assert.deepEqual(writes, ["POST /api/v1/cyber-soul/wardrobe/w-blue/wear"]);
        assert.equal((await client.getState()).active_wardrobe?.id, blue.id);
      },
    },
    {
      name: "wardrobe recommendation recovers an invalid final batch without silently wearing a staged choice",
      run: async () => {
        for (const first of [call("list_wardrobe", { purpose: "wear" }), call("wear_outfit", { outfitId: blue.id })]) {
          const { client, writes, prompts } = wardrobeChat([
            [first],
            [call("wear_outfit", { outfitId: blue.id }), call("speak", { text: "rejected-turn" }),
              call("update_state", { stateUpdate: { temperatureDelta: "invalid" } })],
            [call("speak", { text: "我选蓝裙，你觉得呢？" })],
          ]);
          const shown: string[] = [];
          const reply = await client.interact({
            userMessage: "穿哪个呀", replyFormat: "chat-burst",
            requestTypes: [InteractRequestType.AUTO, InteractRequestType.TEXT, InteractRequestType.IMAGE, InteractRequestType.VOICE],
            onTextReady: text => shown.push(text),
          });
          assert.deepEqual(shown, ["我选蓝裙，你觉得呢？"]);
          assert.equal(reply.wornOutfit, undefined);
          assert.equal(writes.length, 0);
          assert.equal(prompts.length, 3);
          assert.ok(!prompts[2].includes("rejected-turn"));
          if (first.function.name === "list_wardrobe") assert.ok(prompts[2].includes(blue.itemName));
        }
      },
    },
    {
      name: "wardrobe correction accepts one explicit wear and rejects repeated malformed replies without writes",
      run: async () => {
        const list = call("list_wardrobe", { purpose: "wear" });
        const invalid = call("wear_outfit", { outfitId: "" });
        const repaired = wardrobeChat([[list], [invalid], [
          call("wear_outfit", { outfitId: blue.id }), call("speak", { text: "换好啦" }),
        ]]);
        const reply = await repaired.client.interact({ userMessage: "穿上吧" });
        assert.equal(reply.wornOutfit?.outfitId, blue.id);
        assert.equal(repaired.writes.length, 1);

        const failed = wardrobeChat([[list], [invalid], [invalid], [call("speak", { text: "extra retry" })]]);
        const error = await failed.client.interact({ userMessage: "穿上吧" }).catch(err => err);
        assert.ok(error instanceof CyberSoulInvalidOutputError);
        assert.equal(failed.prompts.length, 3);
        assert.equal(failed.writes.length, 0);
      },
    },
    {
      name: "browse-only dialogue recovery retains wardrobe choices without exposing the rejected reply",
      run: async () => {
        const { client, writes, prompts } = wardrobeChat([
          [call("list_wardrobe", { purpose: "browse" })], "invalid-raw",
          JSON.stringify({ textResponse: "我选蓝裙。" }),
        ]);
        const reply = await client.interact({ userMessage: "穿哪个呀", requestTypes: [InteractRequestType.TEXT] });
        assert.equal(reply.textResponse, "我选蓝裙。");
        assert.ok(prompts[2].includes(blue.itemName));
        assert.ok(!prompts[2].includes("invalid-raw"));
        assert.equal(writes.length, 0);
      },
    },
    {
      name: "a classic wear with no dialogue retries the full decision before committing",
      run: async () => {
        const wearOutfit = { outfitId: blue.id };
        const { client, writes, prompts } = wardrobeChat([
          JSON.stringify({ wearOutfit }),
          JSON.stringify({ textResponse: "Ready", wearOutfit }),
        ]);
        const reply = await client.interact({ userMessage: "Wear it" });
        assert.equal(reply.wornOutfit?.outfitId, blue.id);
        assert.equal(writes.length, 1);
        assert.ok(prompts[1].includes(blue.id));
      },
    },
    {
      name: "classic and native turns cannot publish a successful change before the write succeeds",
      run: async () => {
        for (const native of [true, false]) {
          const wear = { outfitId: blue.id };
          const { client, writes } = wardrobeChat(native ? [
            [call("speak", { text: "穿上了" }), call("wear_outfit", wear)],
          ] : [
            JSON.stringify({ textResponse: "穿上了", wearOutfit: wear }),
          ], 500);
          const shown: string[] = [];
          const error = await client.interact({
            userMessage: "穿上那条蓝裙", requestTypes: [InteractRequestType.TEXT],
            onTextReady: text => shown.push(text), onOutfitWorn: item => shown.push(item.outfitId),
          }).catch(err => err);
          assert.equal(error.status, 500);
          assert.deepEqual(shown, []);
          assert.equal(writes.length, 1);
        }
      },
    },
    {
      name: "dialogue alone and skipped staged changes never authorize a write",
      run: async () => {
        const dialogue = wardrobeChat([[call("speak", { text: "我已经穿上了！" })]]);
        const reply = await dialogue.client.interact({ userMessage: "把穿衣服这句话读一遍" });
        assert.equal(reply.textResponse, "我已经穿上了！");
        assert.equal(dialogue.writes.length, 0);
        assert.equal(dialogue.reads(), 0);
        const skipped = wardrobeChat([[
          call("wear_outfit", { outfitId: blue.id }), call("update_state", { stateUpdate: { temperatureDelta: 1 } }),
        ], [call("skip_turn", {})]]);
        const response = await skipped.client.interact({ userMessage: "穿上吧", allowSkip: true });
        assert.equal(response.status, "skipped");
        assert.equal(skipped.writes.length, 0);
        assert.equal(skipped.effects.length, 0);
      },
    },
    {
      name: "reactive, non-loop and proactive split turns commit wear before the scene and authorized photo",
      run: async () => {
        for (const mode of ["reactive", "non-loop", "proactive"]) {
          const { client, writes, effects, scenes, prompts } = wardrobeChat([
            [call("list_wardrobe", { purpose: "browse" })],
            [call("wear_outfit", { outfitId: blue.id }), call("update_state", {
              stateUpdate: { ongoingScene: { scene: "home", outfit: "old" } },
            })],
            [call("speak", { text: "换好啦" }), call("generate_image", { scene: "home", outfit: "auto" })],
          ]);
          const params = { requestTypes: [InteractRequestType.AUTO, InteractRequestType.TEXT, InteractRequestType.IMAGE] };
          const response = mode === "proactive"
            ? await client.proactiveInteract({ ...params, authorizeMedia: async () => { effects.push("authorize"); return true; } })
            : await client.interact({ ...params, userMessage: "换好让我看看", agentLoop: mode === "non-loop" ? null : {} });
          assert.equal(response.wornOutfit?.outfitId, blue.id);
          assert.equal(writes.length, 1);
          assert.equal(effects[0], "wear");
          assert.equal(effects.filter(action => action === "photo").length, 1);
          if (mode === "proactive") assert.ok(effects.indexOf("authorize") > 0 && effects.indexOf("authorize") < effects.indexOf("photo"));
          assert.deepEqual(scenes, [{ scene: "home", outfit: blue.itemName }]);
          assert.ok(prompts[1].includes(blue.id));
        }
      },
    },
    {
      name: "proactive missing-action repair does not replay a lookup or bypass a media veto",
      run: async () => {
        const { client, effects, reads } = wardrobeChat([
          [call("list_wardrobe", { purpose: "wear" })], [call("speak", { text: "premature" })],
          [call("wear_outfit", { outfitId: blue.id })],
          [call("speak", { text: "confirmed" }), call("generate_image", { scene: "cafe" })],
        ]);
        const response = await client.proactiveInteract({
          requestTypes: [InteractRequestType.AUTO, InteractRequestType.TEXT, InteractRequestType.IMAGE],
          authorizeMedia: async () => false,
        });
        assert.equal(response.textResponse, "confirmed");
        assert.deepEqual(effects, ["wear"]);
        assert.equal(reads(), 1);
      },
    },
    {
      name: "classic, proactive and native gift confirmations all invalidate the shared wardrobe cache",
      run: async () => {
        for (const mode of ["classic", "proactive", "native"]) {
          const gift = { descriptionText: "red dress" };
          const browse = call("list_wardrobe", { purpose: "browse" });
          const speak = call("speak", { text: "ok" });
          const { client, prompts, reads } = wardrobeChat(mode === "classic" ? [
            JSON.stringify({ textResponse: "ok", giftOutfit: gift }), JSON.stringify({ textResponse: "ok" }),
          ] : [[browse], [call("gift_outfit", gift), speak], [browse], [speak]]);
          const request = { userMessage: "test", requestTypes: [InteractRequestType.TEXT] };
          const first = mode === "proactive" ? await client.proactiveInteract({}) : await client.interact(request);
          assert.equal(first.giftedOutfit?.count, 1);
          await client.interact(request);
          assert.equal(reads(), 2);
          assert.ok(prompts.at(-1)?.includes("w-red"), mode);
        }
      },
    },
    {
      name: "agent path: wardrobe is a tool not prompt text — lookup then wear surfaces in the response and callback",
      run: async () => {
        const chatRequests: any[] = [];
        const wardrobeGets: number[] = [];
        const wearPosts: string[] = [];
        const wornCallbacks: any[] = [];
        let chatCall = 0;
        const client = new CyberSoulClient({
          backendUrl: "https://backend.test", characterKey: "fixture",
          llmConfig: { provider: "test-wardrobe-tools", model: "test", apiKey: "fixture" },
          fetchImpl: async (url, init) => {
            const path = new URL(String(url)).pathname;
            if (path.endsWith("/template")) return Response.json({
              apiUrl: "https://provider.test/chat", headersTemplate: {}, basePayload: {},
              responsePath: "choices.0.message.content", toolsPayloadTemplate: { tools: "{{tools}}" },
              toolCallsResponsePath: "choices.0.message.tool_calls", toolCallArgsResponsePath: "function.arguments",
            });
            if (path.endsWith("/state")) return Response.json({
              data: { name: "Test", current_time: new Date().toISOString(), dynamic_context: { temperature: 70 } },
            });
            if (path.endsWith("/moments")) return Response.json({ data: [] });
            if (path.endsWith("/wardrobe") && !path.includes("/wear")) {
              wardrobeGets.push(1);
              return Response.json({ data: [
                { id: "w-blue", itemName: "蓝裙", category: "CASUAL", promptModifier: "blue dress" },
                { id: "w-red", itemName: "红裙", category: "FORMAL", promptModifier: "red dress" },
              ] });
            }
            if (/\/wardrobe\/[^/]+\/wear$/.test(path)) {
              wearPosts.push(path);
              return Response.json({ success: true, data: { id: "w-blue", itemName: "蓝裙", category: "CASUAL" } });
            }
            if (path.endsWith("/dynamic-context")) return Response.json({ status: "success", dynamicContext: { temperature: 71 } });
            if (path === "/chat") {
              chatCall++;
              chatRequests.push(JSON.parse(String(init?.body)));
              if (chatCall === 1) {
                return Response.json({ choices: [{ message: { content: "", tool_calls: [
                  { type: "function", id: "l1", function: { name: "list_wardrobe", arguments: "{}" } },
                ] } }] });
              }
              return Response.json({ choices: [{ message: { content: "", tool_calls: [
                { type: "function", id: "w1", function: { name: "wear_outfit", arguments: '{"outfitId":"w-blue"}' } },
                { type: "function", id: "s1", function: { name: "speak", arguments: '{"text":"换好啦，看看～"}' } },
              ] } }] });
            }
            throw new Error("unexpected " + path);
          },
        });
        const reply = await client.interact({
          userMessage: "换上那条蓝裙子给我看看",
          requestTypes: [InteractRequestType.TEXT],
          agentLoop: {},
          onOutfitWorn: (payload) => { wornCallbacks.push(payload); },
        });
        assert.equal(reply.status, "success");
        assert.equal(reply.textResponse, "换好啦，看看～");
        assert.deepEqual(reply.wornOutfit, { outfitId: "w-blue", itemName: "蓝裙", category: "CASUAL" });
        assert.deepEqual(wornCallbacks, [reply.wornOutfit]);
        // One wear POST — the side-effect layer skipped the loop's dispatch.
        assert.deepEqual(wearPosts, ["/api/v1/cyber-soul/wardrobe/w-blue/wear"]);
        // Only list_wardrobe reads the inventory in tool mode.
        assert.equal(wardrobeGets.length, 1);
        const systemPrompt: string = chatRequests[0].messages[0].content;
        assert.ok(!systemPrompt.includes("Available Wardrobe Outfits"),
          "agent-path prompt must not embed the full wardrobe list");
        assert.ok(systemPrompt.includes("list_wardrobe"),
          "agent-path prompt must point at the list_wardrobe tool");
        assert.ok(chatRequests[0].tools.some((t: any) => t.function.name === "list_wardrobe"));
        assert.ok(chatRequests[0].tools.some((t: any) => t.function.name === "wear_outfit"));
        // Iteration 2 saw the lookup's tool result with the outfit list.
        const secondMessages: any[] = chatRequests[1].messages;
        const toolResult = JSON.stringify(secondMessages);
        assert.ok(toolResult.includes("w-blue") && toolResult.includes("蓝裙"),
          "the list_wardrobe result must be fed back to the model");
      },
    },
    {
      name: "proactive text and photo are generated in the same turn when media is authorized",
      run: async () => {
        let authorized = 0;
        const requests: any[] = [];
        const client = new CyberSoulClient({
          backendUrl: "https://backend.test", characterKey: "fixture",
          llmConfig: { provider: "test-proactive-media", model: "test", apiKey: "fixture" },
          fetchImpl: async (url, init) => {
            const path = new URL(String(url)).pathname;
            if (path.endsWith("/template")) return Response.json({
              apiUrl: "https://provider.test/chat", headersTemplate: {}, basePayload: {},
              responsePath: "choices.0.message.content", toolsPayloadTemplate: { tools: "{{tools}}" },
              toolCallsResponsePath: "choices.0.message.tool_calls", toolCallArgsResponsePath: "function.arguments",
            });
            if (path.endsWith("/state")) return Response.json({
              data: { name: "Test", current_time: new Date().toISOString(), dynamic_context: { temperature: 70 } },
            });
            if (path.endsWith("/wardrobe") || path.endsWith("/moments")) return Response.json({ data: [] });
            if (path.endsWith("/dynamic-context")) return Response.json({ status: "success", dynamicContext: { temperature: 71 } });
            if (path.endsWith("/image/generate")) return Response.json({ image_url: "https://media.test/photo.jpg", id: "media-1" });
            if (path === "/chat") {
              requests.push(JSON.parse(String(init?.body)));
              return Response.json({ choices: [{ message: { content: "", tool_calls: [
                { type: "function", id: "a", function: { name: "speak", arguments: '{"text":"刚拍到一只超可爱的猫！给你看～"}' } },
                { type: "function", id: "b", function: { name: "generate_image", arguments: '{"mode":"full-prompt","full_prompt":"a cute cat photo"}' } },
              ] } }] });
            }
            throw new Error("unexpected " + path);
          },
        });
        const reply = await client.proactiveInteract({
          requestTypes: [InteractRequestType.AUTO, InteractRequestType.TEXT, InteractRequestType.VOICE, InteractRequestType.IMAGE],
          allowVoice: true,
          authorizeMedia: async () => { authorized++; return true; },
        });
        assert.equal(reply.status, "success");
        assert.equal(reply.textResponse, "刚拍到一只超可爱的猫！给你看～");
        assert.equal(reply.imageUrl, "https://media.test/photo.jpg");
        assert.equal(reply.imageMediaId, "media-1");
        assert.equal(authorized, 1);
        assert.ok(requests[0].tools.some((t: any) => t.function.name === "generate_image"));
      },
    },
    {
      name: "proactive without media offers no image tool and the prompt forbids promising one",
      run: async () => {
        const requests: any[] = [];
        const client = new CyberSoulClient({
          backendUrl: "https://backend.test", characterKey: "fixture",
          llmConfig: { provider: "test-proactive-nomedia", model: "test", apiKey: "fixture" },
          fetchImpl: async (url, init) => {
            const path = new URL(String(url)).pathname;
            if (path.endsWith("/template")) return Response.json({
              apiUrl: "https://provider.test/chat", headersTemplate: {}, basePayload: {},
              responsePath: "choices.0.message.content", toolsPayloadTemplate: { tools: "{{tools}}" },
              toolCallsResponsePath: "choices.0.message.tool_calls", toolCallArgsResponsePath: "function.arguments",
            });
            if (path.endsWith("/state")) return Response.json({
              data: { name: "Test", current_time: new Date().toISOString(), dynamic_context: { temperature: 70 } },
            });
            if (path.endsWith("/wardrobe") || path.endsWith("/moments")) return Response.json({ data: [] });
            if (path === "/chat") {
              requests.push(JSON.parse(String(init?.body)));
              return Response.json({ choices: [{ message: { content: "", tool_calls: [
                { type: "function", id: "a", function: { name: "speak", arguments: '{"text":"刚拍到一只超可爱的猫！给你看～"}' } },
              ] } }] });
            }
            throw new Error("unexpected " + path);
          },
        });
        const reply = await client.proactiveInteract({ requestTypes: [InteractRequestType.AUTO, InteractRequestType.TEXT] });
        assert.equal(reply.status, "success");
        assert.equal(reply.textResponse, "刚拍到一只超可爱的猫！给你看～");
        assert.equal(reply.imageUrl, undefined);
        assert.ok(!requests[0].tools?.some((t: any) => t.function.name === "generate_image"));
        assert.ok(/Photos are unavailable for this message/.test(requests[0].messages[0].content));
      },
    },
    {
      name: "malformed native and classic responses fail explicitly after one repair, never skip",
      run: async () => {
        const llm = new ScriptedLLM([
          { textResponse: "<speak>oops</speak><state", toolCalls: [] },
          { textResponse: '{"unknown":"bad"}', toolCalls: [] },
        ]);
        let generations = 0;
        llm.generate = async () => { generations++; return '{"reason":"not a skip"}'; };
        const harness = new AgentHarness(llm, new EventStream(), true);
        for (const run of [
          () => harness.runInteractDispatch([]),
          () => harness.runProactiveDispatch([]),
          () => harness.runInteractDispatchWithTools([], []),
          () => harness.runProactiveDispatchWithTools([], []),
        ]) {
          const outcome = await run().catch(error => error);
          assert.ok(outcome instanceof CyberSoulInvalidOutputError);
        }
        assert.equal(generations, 4);
        assert.equal(llm.callCount, 4);
      },
    },
    {
      name: "skip_turn ends a reactive loop before concurrent media or another inference",
      run: async () => {
        const llm = new ScriptedLLM([{ textResponse: "", toolCalls: [
          { name: "skip_turn", arguments: "{}" }, { name: "generate_image", arguments: "{}" },
        ] }]);
        let paid = false;
        const registry = new ToolRegistry([{
          name: "generate_image", description: "", inputSchema: { type: "object", properties: {} },
          execute: async () => { paid = true; },
        }]);
        const harness = new AgentHarness(llm, new EventStream());
        const result = await harness.runInteractDispatchLoop([], [], registry, buildToolCtx(), { maxIterations: 5 }, true);
        assert.equal(result.parsedIntent.shouldSkipInteract, true);
        assert.equal(llm.callCount, 1);
        assert.equal(paid, false);
      },
    },
    {
      name: "a proactive lookup feeds its result back before the final decision",
      run: async () => {
        const llm = new ScriptedLLM([
          { textResponse: "", toolCalls: [{ id: "lookup", name: "recall_chat_history", arguments: '{"query":["cafe"]}' }] },
          { textResponse: "", toolCalls: [{ name: "speak", arguments: '{"text":"Remember the cafe?"}' }] },
        ]);
        const harness = new AgentHarness(llm, new EventStream());
        const result = await harness.runProactiveDispatchWithTools([], [], async args => {
          assert.equal(JSON.stringify(args.query), '["cafe"]');
          return { transcript: "Orchid Cafe" };
        });
        assert.equal(result.kind, "proceed");
        assert.equal(llm.capturedMessages[1][1].toolCallId, "lookup");
        assert.ok(llm.capturedMessages[1][1].content.includes("Orchid Cafe"));
      },
    },
    {
      name: "proactive gates use the user's timezone, rolling fire count and clamped promises",
      run: () => {
        const quiet = { start: 23, end: 8, timeZone: "Asia/Shanghai" };
        const now = Date.parse("2026-01-02T15:30:00Z");
        assert.equal(policy.shiftOutOfQuietHours(now, quiet), Date.parse("2026-01-03T00:00:00Z"));
        const daytime = now - 6 * 3_600_000;
        const state = { enabled: true, pausedUntilUserReply: false, lastFiredAt: null, deferralCount: 0 };
        assert.ok(!policy.canFireNow({ ...state, fires: Array(6).fill(daytime - 1) }, quiet, daytime).ok);
        assert.equal(policy.computeNextFireAt({ ...state, deferralCount: 2 }, quiet, daytime, () => 0), daytime + 7_200_000);
        assert.equal(policy.followUpDelayMsFromLlmMins(0.01)?.delayMs, 30_000);
        assert.equal(policy.followUpDelayMsFromLlmMins(100)?.delayMs, 3_600_000);
      },
    },
    {
      name: "tool-mode prompt pairs agree and a flat voice-only reply synthesizes exactly once",
      run: async () => {
        const prompts: string[] = [];
        const voices: unknown[] = [];
        const client = new CyberSoulClient({
          backendUrl: "https://backend.test",
          characterKey: "test",
          llmConfig: { provider: "test-voice-recovery", model: "test", apiKey: "test" },
          agentLoop: { maxIterations: 5 },
          fetchImpl: async (input, init) => {
            const url = String(input);
            if (url.includes("/llm-models/template")) return Response.json({
              apiUrl: "https://provider.test/chat",
              headersTemplate: {},
              basePayload: { messages: [] },
              responsePath: "choices.0.message.content",
              toolsPayloadTemplate: { tools: "{{tools}}" },
              toolCallsResponsePath: "choices.0.message.tool_calls",
              toolCallArgsResponsePath: "function.arguments",
            });
            if (url.endsWith("/state")) return Response.json({
              data: { name: "Test", dynamic_context: { temperature: 60 }, current_time: new Date().toISOString() },
            });
            if (url.endsWith("/chat")) {
              const { messages } = JSON.parse(String(init?.body));
              prompts.push(messages.map((m: { content: string }) => m.content).join("\n"));
              const content = prompts.length !== 2
                ? '{"textResponse":"","voiceArgs":{"textForVoice":"Hello","dynamicArgs":{"emotion":"happy"}},"endTurn":true}'
                : '{"skip_proactive":{"reason":"quiet"}}';
              return Response.json({ choices: [{ message: { content } }] });
            }
            if (url.endsWith("/voice/generate")) {
              voices.push(JSON.parse(String(init?.body)));
              return Response.json({ audio_url: "https://media.test/hello.mp3", id: "voice" });
            }
            return Response.json({ data: [] });
          },
        });
        const result = await client.interact({
          userMessage: "Send a voice message",
          requestTypes: [InteractRequestType.AUTO, InteractRequestType.VOICE, InteractRequestType.IMAGE],
        });
        assert.equal(result.status, "success");
        assert.equal(result.textResponse, "Hello");
        assert.equal(result.audioUrl, "https://media.test/hello.mp3");
        assert.equal(JSON.stringify(voices), '[{"text":"Hello","dynamicArgs":{"emotion":"happy"}}]');
        assert.equal((await client.proactiveInteract({})).status, "skipped");
        assert.equal(prompts.length, 2);
        for (const prompt of prompts) {
          assert.ok(!/textResponse|imageParams|voiceArgs|triggerEvent|giftOutfit|JSON schema|Return only valid JSON/i.test(prompt));
        }
        assert.ok(prompts[0].includes("generate_voice") && prompts[0].includes("PRIVACY GATE"));
        assert.ok(prompts[1].includes("skip_proactive"));
        const voice = { requestTypes: [InteractRequestType.VOICE] };
        await client.proactiveInteract(voice);
        await client.proactiveInteract({ ...voice, allowVoice: true, authorizeMedia: async () => false });
        assert.equal(voices.length, 1, "no proactive generation without permission");
        const proactive = await client.proactiveInteract({
          ...voice, allowVoice: true, authorizeMedia: async kind => kind === "voice",
        });
        assert.equal(proactive.audioMediaId, "voice");
        assert.equal(voices.length, 2);
      },
    },
    {
      name: "3.3 loop — single iteration when model returns no tool calls (natural completion)",
      run: async () => {
        const events: AgentEvent[] = [];
        const sink: { emit(e: AgentEvent): void } = { emit: (e) => events.push(e) };
        const llm = new ScriptedLLM([
          { textResponse: '{"textResponse":"hi"}', toolCalls: [] },
        ]);
        const harness = new AgentHarness(llm as any, sink as unknown as EventStream);
        const registry = new ToolRegistry();
        const result = await harness.runInteractDispatchLoop(
          [{ role: "system", content: "sys" }, { role: "user", content: "u" }],
          [],
          registry,
          buildToolCtx(),
          {},
        );
        assert.equal(llm.callCount, 1);
        assert.equal(result.parsedIntent.textResponse, "hi");
      },
    },
    {
      name: "3.3 loop — multi-iteration: tool call in iter 1, no calls in iter 2",
      run: async () => {
        const events: AgentEvent[] = [];
        const sink: { emit(e: AgentEvent): void } = { emit: (e) => events.push(e) };
        const llm = new ScriptedLLM([
          // Iter 1: model calls a tool
          {
            textResponse: "",
            toolCalls: [
              { id: "c1", name: "remember_birthday", arguments: '{"date":"2026-01-01"}' },
            ],
          },
          // Iter 2: model produces final reply
          { textResponse: '{"textResponse":"Got it!"}', toolCalls: [] },
        ]);
        const harness = new AgentHarness(llm as any, sink as unknown as EventStream);

        // Register a custom tool the model calls
        const customTool: Tool = {
          name: "remember_birthday",
          description: "",
          inputSchema: {},
          async execute(args: any) {
            return { saved: args.date };
          },
        };
        const registry = new ToolRegistry([customTool]);

        const result = await harness.runInteractDispatchLoop(
          [{ role: "user", content: "remember my birthday" }],
          [{ name: "remember_birthday", description: "", inputSchema: {} }],
          registry,
          buildToolCtx(),
          {},
        );

        assert.equal(llm.callCount, 2);
        // Iter 2 should have seen the tool-result message appended
        const iter2Messages = llm.capturedMessages[1];
        assert.ok(
          iter2Messages.some((m: any) => m.role === "tool"),
          "Expected a tool-result message in iter 2's history",
        );
        // Final intent should have the text reply
        assert.equal(result.parsedIntent.textResponse, "Got it!");
        // Tool-call / tool-result events fired
        const toolCallEvents = events.filter((e: any) => e.type === "tool-call");
        const toolResultEvents = events.filter((e: any) => e.type === "tool-result");
        assert.ok(toolCallEvents.length >= 1);
        assert.ok(toolResultEvents.length >= 1);
      },
    },
    {
      name: "3.3 loop — maxIterations cap fires after N iterations",
      run: async () => {
        const events: AgentEvent[] = [];
        const sink: { emit(e: AgentEvent): void } = { emit: (e) => events.push(e) };
        // Model keeps calling tools forever
        const llm = new ScriptedLLM([
          {
            textResponse: "",
            toolCalls: [{ id: "c", name: "noop", arguments: "{}" }],
          },
        ]);
        const harness = new AgentHarness(llm as any, sink as unknown as EventStream);
        const registry = new ToolRegistry([
          {
            name: "noop",
            description: "",
            inputSchema: {},
            async execute() {
              return {};
            },
          },
        ]);

        await harness.runInteractDispatchLoop(
          [{ role: "user", content: "loop forever" }],
          [],
          registry,
          buildToolCtx(),
          { maxIterations: 3 },
        ).then(() => { throw new Error("Expected iteration cap failure"); },
          error => assert.ok(error instanceof CyberSoulInvalidOutputError));

        // Should stop after 3 iterations
        assert.equal(llm.callCount, 3);
        // Cap-hit surfaced as a synthetic tool-result
        const capEvents = events.filter(
          (e: any) =>
            e.type === "tool-result" &&
            e.tool === "__agent_loop__" &&
            e.result?.__termination === "max-iterations",
        );
        assert.ok(capEvents.length === 1, "Expected one cap-hit event");
      },
    },
    {
      name: "3.3 loop — maxTotalTokensEstimate cap fires",
      run: async () => {
        const events: AgentEvent[] = [];
        const sink: { emit(e: AgentEvent): void } = { emit: (e) => events.push(e) };
        const llm = new ScriptedLLM([
          {
            textResponse: "",
            toolCalls: [{ id: "c", name: "noop", arguments: "{}" }],
          },
        ]);
        const harness = new AgentHarness(llm as any, sink as unknown as EventStream);
        const registry = new ToolRegistry([
          {
            name: "noop",
            description: "",
            inputSchema: {},
            async execute() {
              return {};
            },
          },
        ]);

        await harness.runInteractDispatchLoop(
          [{ role: "user", content: "x".repeat(1000) }], // already over a tiny budget
          [],
          registry,
          buildToolCtx(),
          { maxIterations: 10, maxTotalTokensEstimate: 50 },
        ).then(() => { throw new Error("Expected token cap failure"); },
          error => assert.ok(error instanceof CyberSoulInvalidOutputError));

        // Should have stopped early due to token cap, before reaching 10 iters
        assert.ok(llm.callCount < 10, `Expected early termination, got ${llm.callCount} calls`);
        const capEvents = events.filter(
          (e: any) =>
            e.type === "tool-result" &&
            e.tool === "__agent_loop__" &&
            e.result?.__termination === "max-tokens",
        );
        assert.ok(capEvents.length === 1, "Expected max-tokens cap event");
      },
    },
    {
      name: "3.3 loop — tool execution error becomes JSON error result fed back",
      run: async () => {
        const events: AgentEvent[] = [];
        const sink: { emit(e: AgentEvent): void } = { emit: (e) => events.push(e) };
        const llm = new ScriptedLLM([
          {
            textResponse: "",
            toolCalls: [{ id: "c1", name: "failing_tool", arguments: "{}" }],
          },
          { textResponse: '{"textResponse":"sorry it failed"}', toolCalls: [] },
        ]);
        const harness = new AgentHarness(llm as any, sink as unknown as EventStream);
        const registry = new ToolRegistry([
          {
            name: "failing_tool",
            description: "",
            inputSchema: {},
            async execute() {
              throw new Error("tool broke");
            },
          },
        ]);

        const result = await harness.runInteractDispatchLoop(
          [{ role: "user", content: "try" }],
          [],
          registry,
          buildToolCtx(),
          {},
        );

        // Iter 2 saw the error JSON
        const iter2Messages = llm.capturedMessages[1];
        const toolMsg = iter2Messages.find((m: any) => m.role === "tool");
        assert.ok(toolMsg, "Expected tool-result message");
        assert.ok(
          toolMsg.content.includes("tool broke"),
          "Expected error message in tool result",
        );
        assert.equal(result.parsedIntent.textResponse, "sorry it failed");
      },
    },
    {
      name: "unknown tool requests a correction without forwarding invalid arguments",
      run: async () => {
        const events: AgentEvent[] = [];
        const sink: { emit(e: AgentEvent): void } = { emit: (e) => events.push(e) };
        const llm = new ScriptedLLM([
          {
            textResponse: "",
            toolCalls: [{ id: "c1", name: "nonexistent_tool", arguments: "{}" }],
          },
          { textResponse: '{"textResponse":"ok"}', toolCalls: [] },
        ]);
        const harness = new AgentHarness(llm as any, sink as unknown as EventStream);
        const registry = new ToolRegistry(); // empty — no tools registered

        const result = await harness.runInteractDispatchLoop(
          [{ role: "user", content: "try" }],
          [],
          registry,
          buildToolCtx(),
          {},
        );

        const iter2Messages = llm.capturedMessages[1];
        assert.ok(!JSON.stringify(iter2Messages).includes("nonexistent_tool"));
        assert.equal(llm.callCount, 2);
        assert.equal(result.parsedIntent.textResponse, "ok");
      },
    },
    {
      name: "3.3 loop — inline generate_image 402 failure is captured into loopMedia.failures",
      run: async () => {
        // Regression guard: media tools dispatched inline by the loop
        // are SKIPPED by the side-effect layer (loopDispatchedTools),
        // so a typed failure (HTTP 402 insufficient points) must be
        // captured on loopMedia — otherwise the in-band `mediaError`
        // is silently dropped and the host app never fires its
        // insufficient-points event / top-up badge.
        const events: AgentEvent[] = [];
        const sink: { emit(e: AgentEvent): void } = { emit: (e) => events.push(e) };
        const llm = new ScriptedLLM([
          {
            textResponse: "",
            toolCalls: [
              { id: "c1", name: "generate_image", arguments: '{"mode":"full-prompt","full_prompt":"a photo"}' },
            ],
          },
          { textResponse: "here is my reply", toolCalls: [] },
        ]);
        const harness = new AgentHarness(llm as any, sink as unknown as EventStream);
        const walletErr = new CyberSoulInsufficientPointsError(
          "/api/v1/cyber-soul/image/generate",
          "POST",
          402,
          "Failed to generate image: Insufficient points",
        );
        const registry = new ToolRegistry([
          {
            name: "generate_image",
            description: "",
            inputSchema: {},
            // Mirrors buildGenerateImageTool: typed errors are caught
            // and returned in-band as `failure`, never thrown.
            async execute() {
              return { failure: { tool: "generate_image", error: walletErr } };
            },
          },
        ]);

        const result = await harness.runInteractDispatchLoop(
          [{ role: "user", content: "send a photo" }],
          [],
          registry,
          buildToolCtx(),
          {},
        );

        assert.ok(
          result.loopDispatchedTools?.has("generate_image"),
          "Expected generate_image marked as dispatched inline",
        );
        assert.equal(result.loopMedia?.failures.length, 1);
        assert.ok(
          result.loopMedia!.failures[0].error === walletErr,
          "Expected the typed 402 error on loopMedia.failures",
        );
      },
    },
    {
      name: "3.3 loop — inline generate_voice 402 failure is captured into loopMedia.failures",
      run: async () => {
        // Voice burns points the same way image does — a 402 during an
        // inline speak/photo turn must not be silently dropped either.
        const events: AgentEvent[] = [];
        const sink: { emit(e: AgentEvent): void } = { emit: (e) => events.push(e) };
        const llm = new ScriptedLLM([
          {
            textResponse: "",
            toolCalls: [
              { id: "c1", name: "generate_voice", arguments: '{"textForVoice":"hi"}' },
            ],
          },
          { textResponse: "listen to this", toolCalls: [] },
        ]);
        const harness = new AgentHarness(llm as any, sink as unknown as EventStream);
        const walletErr = new CyberSoulInsufficientPointsError(
          "/api/v1/cyber-soul/voice/generate",
          "POST",
          402,
          "Failed to generate voice: Insufficient points",
        );
        const registry = new ToolRegistry([
          {
            name: "generate_voice",
            description: "",
            inputSchema: {},
            async execute() {
              return { failure: { tool: "generate_voice", error: walletErr } };
            },
          },
        ]);

        const result = await harness.runInteractDispatchLoop(
          [{ role: "user", content: "say something" }],
          [],
          registry,
          buildToolCtx(),
          {},
        );

        assert.ok(result.loopDispatchedTools?.has("generate_voice"));
        assert.equal(result.loopMedia?.failures.length, 1);
        assert.ok(result.loopMedia!.failures[0].error === walletErr);
        assert.equal(result.loopMedia!.failures[0].tool, "generate_voice");
      },
    },
    {
      name: "3.3 loop — future point-charging tool failures are captured (capture is not name-gated)",
      run: async () => {
        // The failure capture reads the `failure` envelope from ANY
        // tool result, so a future paid primitive (e.g. video) that
        // adopts the same in-band contract is covered without loop
        // changes. Pins that contract.
        const events: AgentEvent[] = [];
        const sink: { emit(e: AgentEvent): void } = { emit: (e) => events.push(e) };
        const llm = new ScriptedLLM([
          {
            textResponse: "",
            toolCalls: [
              { id: "c1", name: "generate_video", arguments: '{"prompt":"a clip"}' },
            ],
          },
          { textResponse: '{"textResponse":"done"}', toolCalls: [] },
        ]);
        const harness = new AgentHarness(llm as any, sink as unknown as EventStream);
        const walletErr = new CyberSoulInsufficientPointsError(
          "/api/v1/cyber-soul/video/generate",
          "POST",
          402,
          "Failed to generate video: Insufficient points",
        );
        const registry = new ToolRegistry([
          {
            name: "generate_video",
            description: "",
            inputSchema: {},
            async execute() {
              return { failure: { tool: "generate_video", error: walletErr } };
            },
          },
        ]);

        const result = await harness.runInteractDispatchLoop(
          [{ role: "user", content: "make a clip" }],
          [],
          registry,
          buildToolCtx(),
          {},
        );

        assert.equal(result.loopMedia?.failures.length, 1);
        assert.ok(result.loopMedia!.failures[0].error === walletErr);
      },
    },
    {
      name: "3.3 loop — raw JSON leak regression: skip_turn-as-text recovers as shouldSkipInteract (no raw JSON in textResponse)",
      run: async () => {
        // Regression guard for the cybersoul-chat bug where the model
        // emitted {"skip_turn":{"reason":"..."}} as TEXT content (no
        // tool_calls) and the raw JSON leaked into parsedIntent.textResponse
        // → shown in the chat bubble. The loop path must recover it via
        // extractIntentFromRawText into a proper shouldSkipInteract intent,
        // and textResponse must stay empty (no raw JSON leak).
        const events: AgentEvent[] = [];
        const sink: { emit(e: AgentEvent): void } = { emit: (e) => events.push(e) };
        const skipJson = `{"skip_turn":{"reason":"对方只是回了声'嗯嗯'确认晚安，对话已自然结束，不需要再回复。"}}`;
        const llm = new ScriptedLLM([
          // Model emits the nested tool schema as plain text, no tool calls.
          { textResponse: skipJson, toolCalls: [] },
        ]);
        const harness = new AgentHarness(llm as any, sink as unknown as EventStream);
        const registry = new ToolRegistry();

        const result = await harness.runInteractDispatchLoop(
          [{ role: "user", content: "嗯嗯" }],
          [],
          registry,
          buildToolCtx(),
          {},
          true,
        );

        // Recovery should map skip_turn → shouldSkipInteract + skipReason.
        assert.equal(result.parsedIntent.shouldSkipInteract, true);
        assert.ok(
          typeof result.parsedIntent.skipReason === "string" &&
            result.parsedIntent.skipReason.includes("晚安"),
          `skipReason should carry the reason, got: ${result.parsedIntent.skipReason}`,
        );
        // CRITICAL: textResponse must NOT contain the raw JSON.
        assert.ok(
          !result.parsedIntent.textResponse ||
            result.parsedIntent.textResponse.trim().length === 0,
          `textResponse must be empty for a skip turn, got: ${result.parsedIntent.textResponse}`,
        );
        assert.ok(
          !result.parsedIntent.textResponse?.includes("{"),
          "raw JSON must not leak into textResponse",
        );
      },
    },
    {
      name: "3.3 loop — raw JSON leak regression: speak-as-text recovers the dialogue",
      run: async () => {
        // The other half of the bug: nested speak schema as text must
        // recover speak.text into textResponse (not the raw JSON).
        const events: AgentEvent[] = [];
        const sink: { emit(e: AgentEvent): void } = { emit: (e) => events.push(e) };
        const speakJson = `{"speak":{"text":"你好呀！","actionText":"(微笑)"},"update_state":null}`;
        const llm = new ScriptedLLM([
          { textResponse: speakJson, toolCalls: [] },
        ]);
        const harness = new AgentHarness(llm as any, sink as unknown as EventStream);
        const registry = new ToolRegistry();

        const result = await harness.runInteractDispatchLoop(
          [{ role: "user", content: "hi" }],
          [],
          registry,
          buildToolCtx(),
          {},
        );

        assert.equal(result.parsedIntent.textResponse, "你好呀！");
        // actionText "(微笑)" is paren-normalized to "微笑" — renderers
        // (chat bubble / history transcript) add their own parentheses.
        assert.equal(result.parsedIntent.actionText, "微笑");
        assert.ok(
          !result.parsedIntent.textResponse?.includes("{"),
          "raw JSON must not leak — textResponse should be the recovered dialogue",
        );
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
    throw new Error("Tests failed");
  }
}

void runTests();
