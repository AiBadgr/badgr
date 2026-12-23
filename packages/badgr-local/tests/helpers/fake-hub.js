/** A fake Hugging Face: the model listing (with its filters) and each repository's files. */
export function fakeHub(models, { seen = [] } = {}) {
  return async (url) => {
    const u = new URL(String(url));
    seen.push(u.href);
    const repo = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(u.pathname)?.[1];
    if (repo && u.searchParams.has('expand[]')) {   // an original model's card
      const card = models.find((x) => x.id === repo)?.card ?? models.map((x) => x.cards?.[repo]).find(Boolean);
      return card ? Response.json(card) : new Response('no', { status: 404 });
    }
    if (repo) {
      const m = models.find((x) => x.id === repo);
      return m ? Response.json({ siblings: m.files.map(([rfilename, size]) => ({ rfilename, size })) }) : new Response('no', { status: 404 });
    }
    if (u.pathname !== '/api/models') return new Response('no', { status: 500 });
    const max = Number(/max:(\d+)/.exec(u.searchParams.get('num_parameters'))?.[1] ?? Infinity);
    return Response.json(models.filter((m) => (m.gguf?.total ?? 0) <= max).map(({ files, ...m }) => m));
  };
}

const G = 1024 ** 3;
/** A repository entry as the listing returns it, with one Q4_K_M file of about 0.6 bytes per parameter. */
export const entry = (id, billions, extra = {}) => ({
  id, likes: 10, createdAt: '2026-10-01T00:00:00Z', pipeline_tag: 'text-generation', tags: ['gguf', 'conversational'],
  gguf: { total: billions * 1e9, architecture: 'llama' },
  files: [[`${id.split('/')[1]}-Q4_K_M.gguf`, Math.round(billions * 0.57 * G)]],
  ...extra,
});
