/**
 * End-to-end verification of the insufficient-points chain through the
 * REAL shipped dist build (no test doubles of the loop/harness/client).
 *
 * Scenario (the production AUTO-mode path):
 *   1. LLM iteration 1 calls speak + generate_image inline (agent loop)
 *   2. The backend image endpoint rejects with HTTP 402 INSUFFICIENT_POINTS
 *   3. LLM iteration 2 produces the final text
 *
 * Expected after the 1.12.2 fix:
 *   - reply.textResponse is the text (turn must NOT abort)
 *   - reply.imageUrl undefined
 *   - reply.mediaError.kind === "insufficient-points"   <-- the fix
 *   - reply.mediaError.affected includes "image"
 */
import {
  CyberSoulClient,
  CyberSoulInsufficientPointsError,
} from "../dist/index.js";

function assert(cond, msg) {
  if (!cond) {
    console.error("❌ FAIL:", msg);
    process.exit(1);
  }
  console.log("✅", msg);
}

const client = new CyberSoulClient({
  characterKey: "test-key",
  backendUrl: "http://stub.local",
  llmConfig: {
    provider: "openai",
    apiKey: "stub",
    model: "stub-model",
    // Explicit capability → no backend capability probe needed.
    capabilities: { toolCalling: true },
  },
  agentLoop: { maxIterations: 5 },
});

let llmIteration = 0;
client.llm = {
  async generate() {
    return "{}";
  },
  async chat() {
    llmIteration++;
    if (llmIteration === 1) {
      return {
        textResponse: "",
        toolCalls: [
          {
            id: "c1",
            name: "speak",
            arguments: JSON.stringify({ text: "let me send you a photo" }),
          },
          {
            id: "c2",
            name: "generate_image",
            arguments: JSON.stringify({
              mode: "full-prompt",
              full_prompt: "a selfie",
            }),
          },
        ],
      };
    }
    return { textResponse: "here is my reply", toolCalls: [] };
  },
};

const stubApi = {
  async getState() {
    return {
      name: "TestChar",
      persona: "",
      dynamic_context: {},
      updated_at: new Date().toISOString(),
    };
  },
  async getWardrobe() {
    return [];
  },
  async getMoments() {
    return [];
  },
  async updateState() {
    return {};
  },
  async generatePrimitive(type) {
    // The production behavior: cybersoul-service 402 → SDK api layer
    // throws the typed error (cyberSoulApi.ts maps 402/INSUFFICIENT_POINTS).
    throw new CyberSoulInsufficientPointsError(
      `/api/v1/cyber-soul/${type}/generate`,
      "POST",
      402,
      `Failed to generate ${type}: Insufficient points`,
      { status: "error", message: "Insufficient points", code: "INSUFFICIENT_POINTS" },
      "INSUFFICIENT_POINTS",
    );
  },
};

// The client's ContextManager captured the original api at construction,
// so both references must point at the stub.
client.api = stubApi;
client.context.api = stubApi;

const reply = await client.interact({
  userMessage: "send me a photo",
  requestTypes: ["text", "auto"],
});

console.log("\n--- reply:", JSON.stringify({
  status: reply.status,
  textResponse: reply.textResponse,
  imageUrl: reply.imageUrl,
  mediaError: reply.mediaError,
}, null, 2), "\n");

assert(reply.status === "success", "turn completed successfully (text not lost)");
// The speak tool-call text from iteration 1 wins over iteration-2 prose
// (toolCallsToIntent folding: mergeRawTextIntoIntent only fills empty text).
assert(
  reply.textResponse === "let me send you a photo",
  "speak text preserved as the reply text",
);
assert(!reply.imageUrl, "no image URL on the reply");
assert(reply.mediaError?.kind === "insufficient-points",
  "reply.mediaError.kind === 'insufficient-points' (drives MessageBus event + badge)");
assert(reply.mediaError?.code === "INSUFFICIENT_POINTS", "code carried through");
assert(Array.isArray(reply.mediaError?.affected) && reply.mediaError.affected.includes("image"),
  "affected modality = ['image']");

// The MessageBus hop this feeds (verbatim from cybersoul-chat):
//   if (reply.mediaError?.kind === "insufficient-points") {
//     this.emit({ type: "insufficient-points", ... });
//   }
// → chat screen: setRecentlyInsufficient(true) + refreshPoints()
// → isOutOfPoints === true → header top-up badge renders.
console.log("\n🎉 End-to-end: 402 on inline AUTO-mode image → mediaError present.");
