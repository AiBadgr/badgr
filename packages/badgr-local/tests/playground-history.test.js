/**
 * The Playground's conversation budget: the newest turns are kept first, so a follow-up question still has the turn it
 * refers to, and nothing is cut from the newest message.
 */
import { describe, it, expect } from 'vitest';
import { fitPlaygroundHistory, historyLimitsFor, PLAYGROUND_HISTORY } from '../src/playgroundHistory.js';

describe('fitPlaygroundHistory', () => {
  it('keeps a short conversation whole and in order', () => {
    const msgs = [{ role: 'user', content: 'Find RTX 4090 prices.' }, { role: 'assistant', content: 'They range from $0.40 to $0.70 an hour.' }, { role: 'user', content: 'Which is cheapest?' }];
    expect(fitPlaygroundHistory(msgs).messages).toEqual(msgs);
  });

  it('keeps the newest turns when the conversation is longer than the message cap', () => {
    const msgs = Array.from({ length: 60 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i}` }));
    const kept = fitPlaygroundHistory(msgs).messages;
    expect(kept).toHaveLength(PLAYGROUND_HISTORY.maxMessages);
    expect(kept[kept.length - 1].content).toBe('turn 59');
    expect(kept[0].content).toBe('turn 20');
  });

  it('spends the character budget from the newest message backwards', () => {
    const big = 'x'.repeat(7000);
    const msgs = [{ role: 'user', content: 'old question' }, { role: 'assistant', content: big }, { role: 'user', content: 'follow-up' }];
    // 'follow-up' (9 characters) fits; the 7000-character answer would take the total to 7009, over the 7005 budget, so it and everything older is left out.
    const kept = fitPlaygroundHistory(msgs, { maxMessages: 40, maxChars: 7005, maxMessageChars: 8000 }).messages;
    expect(kept.map((m) => m.content)).toEqual(['follow-up']);
  });

  it('R2: keeps the newest message whole when it fits, and gives older turns only the space left', () => {
    const newest = 'q'.repeat(2027) + ' FINAL INSTRUCTION';
    const limits = historyLimitsFor(4096);   // 3,072 characters
    const { messages, oversized } = fitPlaygroundHistory([{ role: 'user', content: 'o'.repeat(2000) }, { role: 'assistant', content: 'a'.repeat(900) }, { role: 'user', content: newest }], limits);
    expect(oversized).toBeNull();
    expect(messages[messages.length - 1].content).toBe(newest);
    expect(messages.reduce((n, m) => n + m.content.length, 0)).toBeLessThanOrEqual(limits.maxChars);
    expect(messages.map((m) => m.content[0])).toEqual(['a', 'q']);   // the 2,000-character older turn no longer fits beside it and is dropped; the instruction never is
  });

  it('R2: a newest message larger than the whole budget is refused, never cut', () => {
    const { messages, oversized } = fitPlaygroundHistory([{ role: 'user', content: 'hi' }, { role: 'user', content: 'a'.repeat(20000) }], { maxMessages: 40, maxChars: 1000, maxMessageChars: 8000 });
    expect(messages).toEqual([]);
    expect(oversized).toEqual({ chars: 20000, limit: 1000 });
  });

  it('R2: a long newest message is not held to the per-message cap that older turns get', () => {
    const newest = 'n'.repeat(12000);
    const { messages } = fitPlaygroundHistory([{ role: 'user', content: 'x'.repeat(9000) }, { role: 'user', content: newest }], { maxMessages: 40, maxChars: 24000, maxMessageChars: 8000 });
    expect(messages.map((m) => m.content.length)).toEqual([8000, 12000]);
  });

  it('drops malformed entries and empty text, and keeps system messages out', () => {
    const kept = fitPlaygroundHistory([null, { role: 'system', content: 'secret' }, { role: 'user', content: '   ' }, { role: 'user', content: 42 }, { role: 'user', content: ' ok ' }]);
    expect(kept.messages).toEqual([{ role: 'user', content: 'ok' }]);
  });

  it('returns an empty list for a request without messages', () => {
    expect(fitPlaygroundHistory(undefined).messages).toEqual([]);
    expect(fitPlaygroundHistory('hello').messages).toEqual([]);
  });
});

describe('historyLimitsFor', () => {
  it('uses the fixed limits when the model window is not known', () => {
    for (const unknown of [null, undefined, 0, -5, NaN, '16384']) expect(historyLimitsFor(unknown)).toBe(PLAYGROUND_HISTORY);
  });

  it('keeps a quarter of the window (at least 3,072 tokens) free and estimates 3 characters a token', () => {
    expect(historyLimitsFor(16384)).toMatchObject({ maxChars: (16384 - 4096) * 3 });
    expect(historyLimitsFor(4096)).toMatchObject({ maxChars: 3072 });
    expect(historyLimitsFor(131072)).toMatchObject({ maxChars: (131072 - 32768) * 3 });
  });

  it('never goes below a floor for a tiny window, and one message may use at most half the budget', () => {
    expect(historyLimitsFor(2048).maxChars).toBe(2000);
    const l = historyLimitsFor(16384);
    expect(l.maxMessageChars).toBe(Math.floor(l.maxChars / 2));
  });

  it('a long conversation on a small window keeps fewer turns than on a large one, and always the newest', () => {
    const msgs = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i}:` + 'w'.repeat(600) }));
    const small = fitPlaygroundHistory(msgs, historyLimitsFor(4096)).messages;
    const large = fitPlaygroundHistory(msgs, historyLimitsFor(32768)).messages;
    expect(small.length).toBeLessThan(large.length);
    expect(small[small.length - 1].content.startsWith('29:')).toBe(true);
    expect(large[large.length - 1].content.startsWith('29:')).toBe(true);
  });
});
