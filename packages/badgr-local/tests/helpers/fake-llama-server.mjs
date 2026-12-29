#!/usr/bin/env node
// A stand-in for llama-server: same flags and endpoints Badgr Local uses (--port, --api-key, /health, /v1/chat/completions).
import http from 'node:http';
const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
const port = Number(arg('--port')); const key = arg('--api-key'); const alias = arg('--alias');
if (process.argv.includes('--tools')) process.exit(3);   // Badgr must never enable llama.cpp's own tools
http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"status":"ok"}'); }
  if (req.headers.authorization !== `Bearer ${key}`) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"bad key"}'); }
  let body = ''; req.on('data', (c) => (body += c));
  req.on('end', () => {
    const b = body ? JSON.parse(body) : {};
    if (req.url === '/slots' && alias.startsWith('clamped')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('[{"n_ctx":2048}]'); }   // the server runs less than it was started with
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end('{}'); }
    const user = [...(b.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
    const answered = (b.messages ?? []).some((m) => m.role === 'tool');
    const msg = b.tools && !answered && /news/.test(user)
      ? { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: b.tools[0].function.name, arguments: JSON.stringify({ query: 'ai news' }) } }] }
      : { role: 'assistant', content: alias === 'mute' ? '' : `llama answer from ${alias}` };   // "mute" loads but never answers
    if (b.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const sse = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (msg.tool_calls) {
        const tc = msg.tool_calls[0];
        const args = tc.function.arguments; const mid = Math.floor(args.length / 2);
        sse({ id: 'cmpl-1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: tc.id, type: 'function', function: { name: tc.function.name, arguments: args.slice(0, mid) } }] }, finish_reason: null }] });
        sse({ id: 'cmpl-1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(mid) } }] }, finish_reason: null }] });
        sse({ id: 'cmpl-1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        sse({ id: 'cmpl-1', choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } });
        return res.end('data: [DONE]\n\n');
      }
      const words = msg.content ? msg.content.split(' ') : [];
      let i = 0;
      const tick = setInterval(() => {
        if (i < words.length) { sse({ id: 'cmpl-1', choices: [{ index: 0, delta: { content: (i ? ' ' : '') + words[i] }, finish_reason: null }] }); i += 1; return; }
        clearInterval(tick);
        sse({ id: 'cmpl-1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        sse({ id: 'cmpl-1', choices: [], usage: { prompt_tokens: 5, completion_tokens: words.length } });
        res.end('data: [DONE]\n\n');
      }, 120);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: alias, choices: [{ message: msg, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
  });
}).listen(port, '127.0.0.1');
