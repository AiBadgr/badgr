// The conversation a Playground request sends to the local model. The newest message is always kept whole (or refused as too
// long, never cut); the rest of the budget is spent backwards from it, so a follow-up question keeps the turn it refers to. Nothing here calls a model; the limits are characters.

export const PLAYGROUND_HISTORY = Object.freeze({ maxMessages: 40, maxChars: 24000, maxMessageChars: 8000 });

// Limits sized to the model's real context window, when the runtime reports it. There is no tokenizer here, so tokens are
// estimated at 3 characters each, which is deliberately on the cautious side for English prose and code. A quarter of the window
// (at least 3,072 tokens) is kept free for the answer, the skills' own prompt and the tool definitions. With no known window the
// fixed limits above apply.
const CHARS_PER_TOKEN = 3;
export function historyLimitsFor(contextTokens) {
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) return PLAYGROUND_HISTORY;
  const reserve = Math.max(3072, Math.round(contextTokens * 0.25));
  const maxChars = Math.max(2000, (contextTokens - reserve) * CHARS_PER_TOKEN);
  return { maxMessages: 100, maxChars, maxMessageChars: Math.max(1000, Math.floor(maxChars / 2)) };
}

// Returns { messages, oversized }. The newest message is never shortened: if it fits the budget it is sent whole and older turns
// only get the space left over; if it alone is larger than the whole budget nothing is sent and `oversized` says by how much, so
// the caller can tell the user instead of silently dropping part of their instructions. Older messages are shortened (start kept)
// to the per-message cap, then dropped oldest-first once the budget is spent.
export function fitPlaygroundHistory(messages, limits = PLAYGROUND_HISTORY) {
  const valid = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.trim() }));
  if (valid.length === 0) return { messages: [], oversized: null };
  const newest = valid[valid.length - 1];
  if (newest.content.length > limits.maxChars) return { messages: [], oversized: { chars: newest.content.length, limit: limits.maxChars } };
  const kept = [newest];
  let total = newest.content.length;
  for (let i = valid.length - 2; i >= 0 && kept.length < limits.maxMessages; i--) {
    const m = valid[i];
    const content = m.content.length > limits.maxMessageChars ? m.content.slice(0, limits.maxMessageChars) : m.content;
    if (total + content.length > limits.maxChars) break;
    kept.unshift({ role: m.role, content });
    total += content.length;
  }
  return { messages: kept, oversized: null };
}
