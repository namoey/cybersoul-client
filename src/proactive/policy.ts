const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const FOLLOWUP_STALE_MS = 2 * HOUR;
export const FOLLOWUP_MAX_CHAIN = 3;

export interface QuietHours {
  start: number;
  end: number;
  /** Omit on device to use the device clock. Server hosts must supply an IANA zone. */
  timeZone?: string;
}

export interface ProactivePolicyState {
  enabled: boolean;
  pausedUntilUserReply: boolean;
  lastFiredAt: number | null;
  deferralCount: number;
  fires?: readonly number[];
}

function localHour(time: number, zone?: string): number {
  if (!zone) return new Date(time).getHours();
  return Number(new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit", hourCycle: "h23", timeZone: zone,
  }).format(time));
}

export function isWithinQuietHours(time: number, hours: QuietHours): boolean {
  if (![hours.start, hours.end].every(h => Number.isInteger(h) && h >= 0 && h < 24)) {
    throw new RangeError("Quiet hours must be integers between 0 and 23");
  }
  if (hours.start === hours.end) return false;
  const hour = localHour(time, hours.timeZone);
  return hours.start > hours.end
    ? hour >= hours.start || hour < hours.end
    : hour >= hours.start && hour < hours.end;
}

export function shiftOutOfQuietHours(time: number, hours: QuietHours): number {
  if (!isWithinQuietHours(time, hours)) return time;
  // Find the boundary in elapsed time, including DST changes and half-hour zones.
  let lo = Math.floor(time / MINUTE);
  let hi = lo + 1;
  while (hi * MINUTE - time < 48 * HOUR && isWithinQuietHours(hi * MINUTE, hours)) {
    lo = hi;
    hi += 60;
  }
  if (isWithinQuietHours(hi * MINUTE, hours)) throw new RangeError("No active hour in two days");
  while (hi - lo > 1) {
    const mid = Math.floor((hi + lo) / 2);
    if (isWithinQuietHours(mid * MINUTE, hours)) lo = mid;
    else hi = mid;
  }
  return hi * MINUTE;
}

function earliestBase(state: ProactivePolicyState, now: number): number {
  const recent = (state.fires ?? []).filter(t => t > now - 6 * HOUR).sort((a, b) => a - b);
  return Math.max(
    now,
    state.lastFiredAt == null ? now : state.lastFiredAt + 20 * MINUTE,
    recent.length >= 6 ? recent[recent.length - 6] + 6 * HOUR : now,
  );
}

export function canFireNow(state: ProactivePolicyState, hours: QuietHours, now: number):
  { ok: true } | { ok: false; reason: string } {
  if (!state.enabled) return { ok: false, reason: "disabled" };
  if (state.pausedUntilUserReply) return { ok: false, reason: "paused-until-reply" };
  if (isWithinQuietHours(now, hours)) return { ok: false, reason: "quiet-hours" };
  if (earliestBase(state, now) > now) return { ok: false, reason: "cadence-cap" };
  return { ok: true };
}

export function baseDelayMs(deferralCount = 0, random = Math.random): number {
  const delay = deferralCount > 0
    ? Math.min(4, 2 ** (deferralCount - 1)) * HOUR + random() * 30 * MINUTE
    : (20 + random() * 70) * MINUTE;
  return Math.floor(delay);
}

export function computeNextFireAt(
  state: ProactivePolicyState, hours: QuietHours, now: number, random = Math.random,
): number {
  return shiftOutOfQuietHours(earliestBase(state, now) + baseDelayMs(state.deferralCount, random), hours);
}

export function followUpDelayMsFromLlmMins(mins?: number | null): { delayMs: number } | null {
  if (typeof mins !== "number" || !Number.isFinite(mins) || mins <= 0) return null;
  return { delayMs: Math.round(Math.min(HOUR, Math.max(30_000, mins * MINUTE))) };
}

export function buildFollowUpLocalContext(elapsedMs: number): string {
  const minutes = Math.max(1, Math.round(elapsedMs / MINUTE));
  return [
    "[SYSTEM NOTE — PROMISED FOLLOW-UP, NOT NEW OUTREACH]",
    `You promised to follow up about ${minutes} minute(s) ago. Complete that beat, not a new outreach.`,
    "This overrides the general 'too soon' and 'do not continue your own turn' guidance.",
    "Use the available context. If the promise was made elsewhere, do not invent missing details.",
    "Share the result or say you need more time and set followUpInMins. Skip if silence is more appropriate.",
  ].join("\n");
}
