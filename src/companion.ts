import { isRecord } from "./utils/json.utils.js";

const emotions = ["neutral", "affection", "joy", "concern", "curiosity", "playful", "shy", "sulky", "contemplation", "tired"] as const;
const baselines = ["awake", "drowsy"] as const;

export interface CompanionCue {
  emotion: typeof emotions[number];
  intensity: number;
  baseline?: typeof baselines[number];
}

export type CompanionIssue = "missing" | "shape" | "emotion" | "intensity" | "baseline";
type CompanionSignal = { companion?: CompanionCue; companionIssue?: CompanionIssue };

export const companionInstruction = `Every non-skipped reply must include companion. Show YOUR immediate visible reaction to the latest message, consistent with your words and personality, not the user's emotion. Choose ONE emotion: ${emotions.join(", ")}. Examples: their bad news → concern, good news → joy, a mystery → curiosity, flustered by praise → shy, mock annoyance → sulky. Use neutral when nothing changes. Intensity is a number: 0 for neutral, 0.4 subtle, 0.7 clear, 1 exceptional. Separately set baseline to drowsy only if YOU are sleepy in the current scene, otherwise awake. A sleepy character can still react with joy or concern.`;

export const companionSchema = {
  type: "object",
  description: companionInstruction,
  properties: {
    emotion: { type: "string", enum: emotions },
    intensity: { type: "number", minimum: 0, maximum: 1 },
    baseline: { type: "string", enum: baselines },
  },
  required: ["emotion", "intensity", "baseline"],
  additionalProperties: false,
};

export const companionHint = `"companion":{"emotion":"curiosity","intensity":0.7,"baseline":"awake"}`;

function label(value: unknown) {
  return typeof value === "string" ? value.trim().toLowerCase() : undefined;
}

// Normalize transport formatting only. Never retry dialogue or guess a reaction from prose.
export function readCompanionCue(value: unknown): CompanionSignal {
  if (value == null) return {};
  if (!isRecord(value) || Object.keys(value).some(k => !Object.hasOwn(companionSchema.properties, k))) {
    return { companionIssue: "shape" };
  }
  const emotion = emotions.find(name => name === label(value.emotion));
  if (!emotion) return { companionIssue: "emotion" };
  const raw = value.intensity;
  const intensity = typeof raw === "string" && /^(?:0|1|0?\.\d+|1\.0+)$/.test(raw.trim()) ? Number(raw) : raw;
  if (typeof intensity !== "number" || !Number.isFinite(intensity) || intensity < 0 || intensity > 1) {
    return { companionIssue: "intensity" };
  }
  const baseline = baselines.find(name => name === label(value.baseline));
  if (value.baseline !== undefined && !baseline) return { companionIssue: "baseline" };
  return { companion: { emotion, intensity, ...(baseline && { baseline }) } };
}

export function companionResult(enabled: boolean | undefined, signal: CompanionSignal): CompanionSignal {
  if (!enabled) return {};
  if (signal.companion) return { companion: signal.companion };
  const companionIssue = signal.companionIssue ?? "missing";
  console.warn("[CyberSoulClient] No usable companion cue:", companionIssue);
  return { companionIssue };
}
