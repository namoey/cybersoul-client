# @space3-npm/cybersoul-client

`@space3-npm/cybersoul-client` is the official TypeScript client SDK for interacting with the Cyber-Soul backend service. It acts as the "Brain" orchestrator on the client side, converting your local text inputs into rich, multi-modal outputs (text, voice, and image) driven by an LLM architecture.

## Overview

Cyber-Soul Service transforms static text-based virtual companions into fully realized, multi-modal emotional personas. The `cybersoul-client` sits between your user-facing application (or OpenClaw agent) and the Cyber-Soul backend infrastructure.

### The Role of the SDK in the Architecture

1. **Context Management & Synchronization**: The client synchronizes the character's remote state (relationship stage, active daily events, current wardrobe) and merges it with local context.
2. **Local LLM Execution (BYOK)**: It securely utilizes the developer's provided LLM API key (e.g., MiniMax) locally. This keeps the heaviest cognitive lifting decoupled from the core database backend, letting the user control the underlying intelligence layer.
3. **Intent Parsing**: The LLM evaluates the chat context and returns a structured JSON intent determining what modalities are necessary (e.g., if a user asked for a photo, the LLM sets `imageParams`; if the relationship progressed, it creates a `stateUpdate`).
4. **Primitive Orchestration**: The SDK orchestrates low-level generation operations in parallel against the Cyber-Soul backend:
   - Evaluates `stateUpdate` and fires a `PATCH` request to persist emotional inertia remotely.
   - Generates images via `/api/v1/cyber-soul/image/generate`.
   - Synthesizes speech via `/api/v1/cyber-soul/voice/generate`.
5. **Consolidated Delivery**: Once all operations complete, it returns a clean, unified payload ready for UI rendering.

## Installation

**Prerequisites:** This SDK uses the native `fetch` API and requires **Node.js 18 or higher** (or a modern browser environment).

You can install the SDK locally or via npm:

```bash
npm install @space3-npm/cybersoul-client
```

## Quick Start

Initialize the client with your Character Key (provided by your Cyber-Soul Dashboard) and your local LLM configuration:

```typescript
import { CyberSoulClient } from '@space3-npm/cybersoul-client';

const client = new CyberSoulClient({
  characterKey: 'YOUR_CHARACTER_KEY_HASH', // Ties requests to your specific Cyber-Soul persona
  backendUrl: 'https://space3.cloud',      // The Cyber-Soul core service URL (e.g., http://localhost:3002 for local dev)
  llmConfig: {
    provider: 'minimax',
    apiKey: 'YOUR_MINIMAX_API_KEY',
    model: 'MiniMax-M2.7'
  }
});

// Interact with your Cyber-Soul
const response = await client.interact({
  userMessage: "Good morning! Can you send me a quick selfie before work?",
  requestTypes: ['auto'], // Can force 'text', 'image', or 'voice'. 'auto' lets the LLM decide.
  history: [
    { role: 'user', content: 'See you tomorrow!' },
    { role: 'assistant', content: 'Goodnight! Sweet dreams.' }
  ],
  onTextReady: (text) => {
    // Fired immediately as soon as the text intent is parsed from the LLM, 
    // before waiting for heavy media generations (voice/image) to complete.
    console.log("Instant text response:", text);
  }
});

if (response.status === 'success') {
  console.log("Final text:", response.textResponse);
  if (response.imageUrl) console.log("Image attached:", response.imageUrl);
  if (response.audioUrl) console.log("Audio attached:", response.audioUrl, "Duration:", response.durationSec);
}
```

## How It Works Under The Hood

```mermaid
flowchart TD
    App[User App / Chatbot] -- "interact(msg)" --> SDK[cybersoul-client SDK]
    SDK -- "1. Sync Context" --> CSBackend[Cyber-Soul Backend]
    CSBackend -. "State Profile (Wardrobe, Mood)" .-> SDK
    SDK -- "2. Build System Prompt & Run LLM" --> LLM[Local LLM / provider]
    LLM -. "JSON Intent (Text, Media args)" .-> SDK
    
    SDK -- "3. Trigger text ready callback" --> App
    SDK -- "4. Commit state updates" --> CSBackend
    
    subgraph ParallelMedia [Parallel Media Generation]
        SDK -- "5a. Fetch Image Primitive" --> GenImage[Backend: /image/generate]
        SDK -- "5b. Fetch Audio Primitive" --> GenAudio[Backend: /voice/generate]
    end
    
    GenImage -. "Image URL" .-> SDK
    GenAudio -. "Audio URL" .-> SDK
    SDK -- "6. Consolidated Promise resolves" --> App
```

## Usage in Custom Applications (OpenClaw / Frontend)

When plugging this SDK into an existing bot framework like OpenClaw, you will generally bootstrap the system once with your config files, then call `.interact()` on every new message event. 

Because `interact` acts as an all-in-one state-machine adapter, it isolates multi-modal state tracking—you simply provide the raw user string and the array of recent history, and the SDK takes care of API generation, prompt construction, and relationship temperature updates implicitly.

## Proactive scheduling (1.13)

`proactivePolicy` exposes pure clock, cadence, quiet-hours and follow-up helpers.
Hosts own persistence and dispatch. Pass the user's IANA `timeZone` on a server.
`proactiveInteract` only generates an image when `requestTypes` includes `IMAGE`.
Voice requires both `VOICE` and `allowVoice: true`. The optional async
`authorizeMedia(kind)` hook reserves a paid attempt before generation; returning
false keeps the text and skips the primitive. At most one medium is selected.
Hosts handle `likePreviousPicture` against their own previously sent image IDs.

## API Reference

The SDK perfectly mirrors the underlying Cyber-Soul backend capabilities via typed TypeScript primitives:

- `getState()`: Fetches the current dynamic context, relationship stage, next events, and wardrobe metadata.
- `updateDynamicContext(stateUpdate)`: Manually patches the character's relationship temperature or mood delta.
- `generateImage(params)`: Synthesizes a new explicit image of the character outside of standard chat flow logic.
- `generateVoice(params)`: Synthesizes explicit character audio (ElevenLabs/TTS) returning the URL and duration.
- `giftOutfit(descriptionText)`: Provisions a new explicit outfit descriptor to the character's backend inventory.
- `run()` and `runProactive()` emit `outfit-worn` only after the server confirms the wardrobe item ID, before publishing the change or requesting a photo. Match `payload.outfitId` to the character's wardrobe ID, not the market product ID. On a fresh screen use `(await client.getState()).active_wardrobe`.
- `bootstrapCharacter(workspaceFiles)`: Automates character profile and prompt setup directly from local markdown configuration files.
- `generateDailyScript()`: Cron-job helper instructing the AI scheduling system to compute the next block of dynamic events and plans.
- `interact(params)`: The primary orchestrated multi-modal dialogue endpoint processing standard human <-> agent chat requests.
- `ondemandEvent(params)`: Evaluates and triggers an on-demand event, using the LLM to intelligently decide if the character accepts the event and whether an outfit change is appropriate.
- `consolidateCoreMemory(input)`: Uses edge LLM logic to merge recent events with the character's core memory and synchronizes the updated memory to the remote database.

### Voice replies (1.20)

Pass `userMessageIsVoice: true` to `interact` or `agent.run` only when the
latest user message in this turn is a voice clip. With both `AUTO` and `VOICE`
enabled, this favors one spoken reply without requiring synthesis. Omit it
for text, even after a voice exchange. Neither transcript markers nor past
media enable the preference. Explicit media requests and proactive turns
are unchanged.

### Companion reactions (1.18)

Set `companionMode: true` on a visible character's `interact` / `proactiveInteract` call (or `agent.run` / `agent.runProactive`). Every non-skipped reply requests `companion` in the existing JSON contract or `speak` tool, not a second inference. Read `metadata.companion` on `text-ready` or `onTextReady`, then use `response.companion` only as a fallback for that turn. It describes the character, not the user's emotions.

`CompanionCue` contains `emotion` (`neutral`, `affection`, `joy`, `concern`, `curiosity`, `playful`, `shy`, `sulky`, `contemplation`, `tired`), numeric `intensity` in `[0, 1]` and a separate `baseline` (`awake` or `drowsy`, omitted by older models). Missing or invalid cues leave dialogue intact; a successful response then reports `companionIssue` without raw model output. Never infer a cue from `actionText`, persist it in history or replay it on resume.

### Validated conversation turns (1.15)

`interact` and `proactiveInteract` accept a final native tool batch or a
complete JSON object (classic or nested schema). Dialogue must come from
`speak.text`, `textResponse`, or a validated voice script. Raw provider prose,
markup, bare reasons and unknown objects are not dialogue or intentional
silence. Reactive skip requires `allowSkip: true`. An image-only reply can
have empty text; never substitute the user's input.

Lookups run before the final decision. Submit `speak` and all related actions
in the same batch, at most once per tool. The SDK validates the batch before
publishing callbacks or executing built-in side effects, and stops after the
final batch. Invalid output can get **one** correction within the loop budget.
Reactive, proactive and streaming turns can stage `wear_outfit` alone or
with `update_state` until a valid reply follows. Non-looping native turns
allow one read-only lookup; proactive media still requires host authorization.
A `list_wardrobe` lookup with `purpose: "browse"` only lists
items, including when asked for a recommendation. A `purpose: "wear"` lookup
with options but no follow-up action, or an invalid reply during a change,
can prompt one corrected decision using the existing lookup. Rejected batches
cancel staged changes; a corrected reply must explicitly request any change.
Neither lookup nor dialogue authorizes a write:
only `wear_outfit` (classic: `wearOutfit`) supplies the wardrobe ID. Failed
writes are not replayed and do not publish confirmation.

Native wardrobe lookups are lazy. Successful reads (including an empty
inventory) share a five-minute cache with the classic prompt. Errors are
not cached. A confirmed gift with a positive count or `outfitAlreadyDelivered`
invalidates the cache before subsequent reads. A failed or empty extraction
does not emit `outfit-gifted`.

Since 1.15.1, an ordinary reactive turn with malformed optional state can keep
one validated speech field without running any actions. Otherwise the correction
uses a separate text-only JSON prompt with persona, conversation and recall
context, without the failed output or tool declarations. This also applies to
AUTO turns, not explicitly required media or proactive dispatch. Only validated
dialogue or an authorized skip can leave this recovery path. `output recovery`
logs contain categories and outcomes, not the original messages.
Exhaustion throws `CyberSoulInvalidOutputError` (`kind: "invalid-output"`).
Hosts should surface the failure, not replay the entire interaction. Streaming
dispatch buffers provider chunks and emits only validated dialogue in one
`text-delta`. Low-level provider methods are not a display API.

### Resumable memory archives (1.14)

Deploy the revision-aware Service first. After a confirmed end-turn, use
`canAutoConsolidate(pendingCount, lastSummaryTimestamp)` (six entries, three
minutes). Freeze the pending slice and call `summarizeHistory(entries, { strict: true })`.
Strict mode rejects failed/empty summaries and incompatible backends rather than
returning a placeholder. Persist the summary and a stable archive ID before
calling `saveMoment(summary, date, time, pictures, archive)` and
`consolidateCoreMemory({ events, archive })`. Reuse the same ID across retries;
advance the local cutoff only on `status: "success"`. A stale memory revision
causes one fresh read and regeneration, not a replay of the old replacement.
This durable flow is independent of `historyCompaction`, which only shortens
the prompt. Hosts still own the archive trigger and retry policy.

Chat context requests `GET /characters/moments?view=prompt` for the latest
ten dated summaries rather than the full gallery. Archive generation uses
`GET /state?view=memory` so it does not reload wardrobe, voice and schedule
data. The regular `getState()` and `getMoments()` calls keep their full views.
Older servers that ignore the query parameters still return usable responses.

`searchRecallHistory(newestFirst, args)` provides role, time and OR-keyword
filtering for host-owned transcripts. Register it via `buildRecallChatHistoryTool`
in `extraTools`. Native proactive dispatch allows one read-only lookup before
its final decision; it does not run media tools in the lookup step. Reactive
`allowSkip` honors a native `skip_turn` before dispatching side effects.