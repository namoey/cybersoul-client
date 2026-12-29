import { isRecord } from "./utils/json.utils.js";

const emotions = ["neutral", "affection", "joy", "concern", "curiosity", "playful", "shy", "sulky", "contemplation", "tired"] as const;
const baselines = ["awake", "drowsy"] as const;
const faces = ["neutral", "smile", "blink", "happy", "half_closed", "shy", "curious", "thinking", "pouting", "amused", "concerned", "sleepy", "tongue", "kiss", "bliss", "pain"] as const;
type Face = typeof faces[number];
type ExpressionCommand = { action: "release" } | { action: "show"; name: Face } |
  { action: "hold"; name: Face; seconds: number };

export interface CompanionCue {
  emotion: typeof emotions[number];
  intensity: number;
  baseline?: typeof baselines[number];
  expression?: ExpressionCommand;
}

export type CompanionIssue = "missing" | "shape" | "emotion" | "intensity" | "baseline";
type CompanionSignal = { companion?: CompanionCue; companionIssue?: CompanionIssue };

export const companionInstruction = `Every non-skipped reply must include companion. Show YOUR immediate visible reaction to the latest message, consistent with your words and personality, not the user's emotion. Choose ONE emotion: ${emotions.join(", ")}. Examples: their bad news → concern, good news → joy, a mystery → curiosity, flustered by praise → shy, mock annoyance → sulky. Use neutral when nothing changes. Intensity is a number: 0 for neutral, 0.4 subtle, 0.7 clear, 1 exceptional. Separately set baseline to drowsy only if YOU are sleepy in the current scene, otherwise awake. A sleepy character can still react with joy or concern.
Optional companion.expression is ONLY for an explicit request in the latest user message to change your visible expression. Omit for ordinary reactions, quotes, hypothetical requests, past messages and proactive turns. Never repeat a previous command. Faces: ${faces.join(", ")}. pouting = a sulky lower-lip pout with eyes open (委屈嘟嘴), NOT a kiss. kiss = lean in for a closed-eye kiss. 亲我一下 or 再亲一下 means show kiss once, not hold. 保持亲吻的样子 means hold kiss, not repeated kisses. tongue = playful tongue out, bliss = serene closed eyes, pain = a wince with closed eyes, blink = eyes shut.
For a momentary request use {"action":"show","name":"kiss"}. For a hold, convert the requested duration to whole seconds (1–1800; default 300). Example: 你现在一直保持微笑，保持5分钟 → {"action":"hold","name":"smile","seconds":300}. Stop a hold with {"action":"release"}. Put this object inside companion as "expression", never in spoken text.`;

export const companionSchema = {
  type: "object",
  description: companionInstruction,
  properties: {
    emotion: { type: "string", enum: emotions },
    intensity: { type: "number", minimum: 0, maximum: 1 },
    baseline: { type: "string", enum: baselines },
    expression: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["show", "hold", "release"] },
        name: { type: "string", enum: faces },
        seconds: { type: "integer", minimum: 1, maximum: 1800 },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  required: ["emotion", "intensity", "baseline"],
  additionalProperties: false,
};

export const companionHint = `"companion":{"emotion":"curiosity","intensity":0.7,"baseline":"awake"}`;

function label(value: unknown) {
  return typeof value === "string" ? value.trim().toLowerCase() : undefined;
}

function readExpression(value: unknown): ExpressionCommand | undefined {
  if (!isRecord(value) || Object.keys(value).some(k => !Object.hasOwn(companionSchema.properties.expression.properties, k))) return;
  if (value.action === "release" && value.name === undefined && value.seconds === undefined) return { action: "release" };
  const name = faces.find(id => id === label(value.name));
  if (!name) return;
  if (value.action === "show" && value.seconds === undefined) return { action: "show", name };
  const seconds = value.seconds === undefined ? 300 : value.seconds;
  if (value.action === "hold" && typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0) {
    return { action: "hold", name, seconds: Math.min(1800, seconds) };
  }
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
  const expression = readExpression(value.expression);
  if (value.expression !== undefined && !expression) return { companionIssue: "shape" };
  return { companion: { emotion, intensity, ...(baseline && { baseline }), ...(expression && { expression }) } };
}

export function companionResult(enabled: boolean | undefined, signal: CompanionSignal): CompanionSignal {
  if (!enabled) return {};
  if (signal.companion) return { companion: signal.companion };
  const companionIssue = signal.companionIssue ?? "missing";
  console.warn("[CyberSoulClient] No usable companion cue:", companionIssue);
  return { companionIssue };
}
