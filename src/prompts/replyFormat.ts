/**
 * Reply-format conventions the SDK can layer onto the interact /
 * proactive system prompts. `"chat-burst"` teaches the model to split
 * its dialogue value into one-message-per-line (the host then renders
 * each line as its own IM bubble — "弹幕式" replies). `"default"` keeps
 * the long-standing single-paragraph behavior.
 *
 * The format convention lives in [CHAT_BURST_PROMPT] and is injected
 * through the host-fragment slot (compliance → host → persona), so it
 * composes with a caller's own `systemPromptFragment`.
 */
export type ReplyFormat = "default" | "chat-burst";

/**
 * The chat-burst reply-format convention. Migrated verbatim from
 * cybersoul-chat's danmaku.ts, where it was tuned against the real
 * backend (E2E):
 *
 *  - The example must show the multi-line value as an ESCAPED STRING
 *    ("a\nb"), never as bare lines — models mimic shapes, and bare
 *    lines teach them to answer with raw text instead of the required
 *    structured turn (JSON textResponse / speak tool call), which the
 *    harness rejects as CyberSoulInvalidOutputError.
 *  - The persona template's "DEFAULT BRIEF: one short line" rule means
 *    PER-MESSAGE brevity; the fragment clarifies that so it is not
 *    misread as "the whole reply is one line".
 *  - Voice turns are excluded: a voice message IS one message.
 */
export const CHAT_BURST_PROMPT = `REPLY FORMAT (strict):
You are texting in a phone chat app — not writing an essay.
- The DIALOGUE VALUE you produce — the textResponse string (or the text you pass to speak) — consists of one or more separate chat messages, ONE PER LINE. The chat app delivers each line as its own message bubble, the way a real person fires off several texts in a row.
- Example of a textResponse VALUE (three separate messages): "今天好累\\n不过想到你就开心了\\n晚上一起吃饭?"
- How many messages you send is up to you and the moment: one short message is often exactly right; sometimes 2-4 fired off in a row. Never pad or split just to produce more lines.
- Each message is short, casual, spoken-style — like a real phone text. One idea per message. (Brevity applies PER message, not to the whole reply.) Do NOT merge messages into one comma-separated sentence.
- Do NOT end a message with a period. Question marks, exclamation marks, ellipses and tildes are natural.
- IMPORTANT: this convention changes only the CONTENT of the dialogue value. Your OUTPUT must still be the complete, valid, structured turn the system prompt requires — never reply with the chat lines as raw text.
- If you choose to send a voice message this turn, speak one complete natural sentence instead; voice messages are never split.`;

/**
 * Compose the host-fragment slot: the caller's own `systemPromptFragment`
 * first, then the chat-burst block when `replyFormat` is `"chat-burst"`.
 * `undefined` when neither is present — byte-identical to the pre-flag
 * prompt (no token cost).
 */
export function composeHostFragment(
  fragment: string | undefined,
  replyFormat: ReplyFormat | undefined,
): string | undefined {
  const parts = [
    typeof fragment === "string" ? fragment.trim() : "",
    replyFormat === "chat-burst" ? CHAT_BURST_PROMPT : "",
  ].filter((part) => part.length > 0);
  if (parts.length === 0) return undefined;
  return parts.join("\n\n");
}
