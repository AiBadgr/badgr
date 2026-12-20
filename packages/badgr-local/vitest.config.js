// Tests never reach a real search site, the real hosted service, or install anything: the built-in search tier and the default hosted address
// point at a closed local port, and the managed SearXNG install is off, unless a test supplies its own fake.
export default { test: { env: { BADGR_LOCAL_BUILTIN_SEARCH_URL: 'http://127.0.0.1:1/', BADGR_LOCAL_HOSTED_URL: 'http://127.0.0.1:1/api/mcp/hosted', BADGR_LOCAL_SEARXNG: 'off' } } };
