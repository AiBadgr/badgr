// Sample community capability. Copy it to ~/.badgr-local/extensions/ (restart Badgr Local), then turn it on in Settings.
// It declares no permissions, so it receives no network access at all.
export default {
  id: 'word_count',
  description: 'Count the words in a piece of text.',
  inputSchema: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 5000 } }, required: ['text'] },
  permissions: [],
  async execute({ text }) {
    return { ok: true, result: { words: text.trim().split(/\s+/).length } };
  },
};
