// Dev helper for browser integration runs: starts a FAKE Ollama and a real Badgr Local on 127.0.0.1:11435 in front of it,
// creates one client key and prints it. Used when no real Ollama is available. Stop with Ctrl+C.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';

const fake = http.createServer((req, res) => {
  const j = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.url === '/api/version') return j({ version: '0.0.0-fake' });
  if (req.url === '/api/tags') return j({ models: [{ name: 'fake-llama:3b', size: 2e9, details: { parameter_size: '3B' } }] });
  if (req.url === '/api/ps') return j({ models: [] });
  if (req.url === '/v1/chat/completions') return j({ choices: [{ message: { content: 'fake reply' } }], usage: { prompt_tokens: 7, completion_tokens: 3 } });
  j({}, 404);
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const app = createLocalServer({ configDir: fs.mkdtempSync(path.join(os.tmpdir(), 'bl-live-')), ollama: new OllamaClient(`http://127.0.0.1:${fake.address().port}`) });
await app.listen(11435);
const { key } = app.clients.create('live-test');
console.log(`READY key=${key}`);
