/**
 * The one place that decides how search works and what to tell the user about it.
 *
 *   tier order: SearXNG on this computer (the user's own address when set, else the one Badgr Local installs and runs itself) ->
 *   built-in zero-install provider -> Jarvoss hosted search as the last-resort fallback. Jarvoss needs no approval step: it is on by
 *   default and the user can turn it off (hosted tools off, or the hosted search skill off).
 *
 * Automatic mode, the Playground's Search/Research ticks and the API gateway all read `searchPlan()`; none keeps its own copy of
 * the order. A failed call falls to the next tier (the local tiers inside `web_search`, the hosted tier in chat.js's retry).
 * `SearchHealth` tests each tier at startup and on demand, and `describe()` turns that into the "Search is ready" line.
 */
export const HOSTED_SEARCH_ID = 'hosted_web_search';

/** Which tiers apply right now, in order. `hostedApproved` is true unless the user turned Jarvoss search off. */
export function searchPlan({ settings, registry, grants, hosted, searxng = null }) {
  const s = settings.get();
  const tiers = [];
  if (s.searxngUrl || searxng?.url || (searxng && searxng.state.phase !== 'idle')) tiers.push('searxng');
  tiers.push('builtin');
  const hostedApproved = Boolean(hosted.configured && registry.get(HOSTED_SEARCH_ID)?.source === 'hosted' && grants.isEnabled(HOSTED_SEARCH_ID));
  if (hostedApproved) tiers.push('hosted');
  return { tiers, hostedApproved, hostedOffered: Boolean(registry.get(HOSTED_SEARCH_ID)) };
}

const PROBE_QUERY = 'badgr local search check';

/** Tests each tier and keeps the answer. A probe sends only a fixed word list, never anything the user typed. */
export class SearchHealth {
  constructor({ plan, probe, now = Date.now }) {
    Object.assign(this, { plan, probe, now });
    this.state = null;
    this.running = null;
  }

  /** Runs every applicable check once (a second call joins the one in flight). */
  check() {
    return (this.running ??= (async () => {
      const { tiers, hostedApproved } = this.plan();
      const tierState = {};
      for (const t of ['searxng', 'builtin', 'hosted']) {
        if (!tiers.includes(t)) { tierState[t] = { state: t === 'hosted' ? 'off' : 'not_set', reason: '' }; continue; }
        try { tierState[t] = await this.probe(t); } catch (e) { tierState[t] = { state: 'failed', reason: String(e?.message ?? e).slice(0, 200) }; }
      }
      const active = tiers.find((t) => tierState[t].state === 'ok') ?? null;
      this.state = { checkedAt: this.now(), tiers: tierState, active, hostedApproved };
      return this.state;
    })().finally(() => { this.running = null; }));
  }

  get() { return this.state; }
}

const NAMES = { searxng: 'your private search engine', builtin: 'built-in search', hosted: 'Jarvoss hosted search' };

/** One plain line: which tier is active, or the real reason none is. `label` is "Search" or "Research". */
export function describe(state, label = 'Search') {
  if (!state) return { text: `${label} is being checked.`, tone: 'neutral', active: null };
  if (state.active) {
    const preparing = state.active !== 'searxng' && state.tiers.searxng?.state === 'preparing' ? ' Your private search engine is still setting up.' : '';
    const note = (state.active === 'hosted' ? ' Queries go to Jarvoss because local search did not answer.' : state.active === 'builtin' ? ' No setup needed.' : ' Free and unlimited.') + preparing;
    return { text: `${label} is ready: using ${NAMES[state.active]}.${note}`, tone: 'ok', active: state.active };
  }
  const reasons = ['searxng', 'builtin'].filter((t) => state.tiers[t].state === 'failed').map((t) => `${NAMES[t]}: ${state.tiers[t].reason.replace(/\.$/, '')}`);
  if (state.tiers.hosted.state === 'failed') reasons.push(`${NAMES.hosted}: ${state.tiers.hosted.reason.replace(/\.$/, '')}`);
  const offer = state.hostedApproved ? '' : ' Online search is turned off.';
  return { text: `${label} is not working: ${reasons.join('; ') || 'no search provider answered'}.${offer}`, tone: 'warn', active: null, canApproveHosted: !state.hostedApproved };
}
