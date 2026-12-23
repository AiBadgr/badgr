/**
 * The fixed accuracy subsets and their official scorers. Prompts come from the subset file exactly as the harness sends
 * them; scoring runs in the isolated WebAssembly Python on every system, so no Python has to be installed.
 */
import fs from 'node:fs';
import { createSandbox } from '../builtin/local/sandbox.js';

const here = (f) => new URL(f, import.meta.url);
export const SUBSET = JSON.parse(fs.readFileSync(here('./quick-v1.json'), 'utf8'));
export const EVAL_VERSION = SUBSET.version;
export const EVALS = Object.freeze(['gsm8k', 'mmlu', 'ifeval']);
export const itemsOf = (name) => SUBSET.items.filter((i) => i.eval === name);

const OFFICIAL_FILES = ['exact_match.py', 'extraction.py', 'ifeval_instructions.py', 'ifeval_instructions_registry.py', 'ifeval_instructions_util.py', 'ifeval_utils.py', 'immutabledict.py'];

export function createScorer({ runtime, sandbox = createSandbox({ runtime, native: false }) }) {
  return {
    available: () => sandbox.available('python'),
    install: () => sandbox.installPortable(),
    /** {itemId: answer text} to {itemId: true|false}. Throws when it cannot score; it never guesses. */
    async score(answers) {
      const official = Object.fromEntries(OFFICIAL_FILES.map((f) => [f, fs.readFileSync(here(`./official/${f}`), 'utf8')]));
      const items = SUBSET.items.filter((i) => i.id in answers).map(({ id, eval: e, target, doc }) => ({ id, eval: e, target, doc }));
      const literal = (v) => `json.loads(${JSON.stringify(JSON.stringify(v))})`;
      const code = `import json\nOFFICIAL = ${literal(official)}\nITEMS = ${literal(items)}\nANSWERS = ${literal(answers)}\n${fs.readFileSync(here('./score.py'), 'utf8')}`;
      const out = await sandbox.run({ language: 'python', code, seconds: 30, portable: true });
      const line = out.ok && out.exitCode === 0 && /^SCORES (.*)$/m.exec(out.stdout ?? '');
      if (!line) throw new Error(`The answers could not be scored: ${(out.message ?? out.stderr ?? 'no result').slice(-300)}`);
      return JSON.parse(line[1]);
    },
  };
}
