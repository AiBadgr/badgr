# Runs the official scorers (official/) on a model's answers, inside the isolated WebAssembly Python. `OFFICIAL`,
# `ITEMS` and `ANSWERS` are set by the caller. The only code of our own here is the import plumbing: the libraries the
# fixed items never reach are stand-ins that raise, so a missing one is an error and never a silent score.
import sys, types, json, re, string, importlib.metadata

def mod(name, **kw):
    m = types.ModuleType(name); m.__dict__.update(kw); m.__path__ = []; sys.modules[name] = m
    if '.' in name: setattr(sys.modules[name.rsplit('.', 1)[0]], name.rsplit('.', 1)[1], m)
    return m

class Unused:
    def __init__(self, n): self.n = n
    def __getattr__(self, a):
        if a.startswith('__'): raise AttributeError(a)
        raise RuntimeError(f'{self.n} is not available')

importlib.metadata.version = lambda n: '99'
mod('packaging'); mod('packaging.version', parse=lambda v: v)
nltk = mod('nltk'); nltk.data = types.SimpleNamespace(find=lambda *a: True, load=Unused('nltk').__getattr__)
nltk.tokenize = Unused('nltk.tokenize'); nltk.download = nltk.word_tokenize = Unused('nltk').__getattr__
sys.modules['langdetect'] = Unused('langdetect')

class Filter:
    def __init__(self, **kw): pass

def load(name, file):
    m = mod(name); exec(compile(OFFICIAL[file], file, 'exec'), m.__dict__); return m

for p in ('lm_eval', 'lm_eval.api', 'lm_eval.filters', 'lm_eval.tasks', 'lm_eval.tasks.ifeval'): mod(p)
mod('lm_eval.api.filter', Filter=Filter); mod('lm_eval.api.registry', register_filter=lambda n: (lambda c: c))
load('immutabledict', 'immutabledict.py')
ex = load('lm_eval.filters.extraction', 'extraction.py')
for n in ('instructions_util', 'instructions', 'instructions_registry', 'utils'):
    load(f'lm_eval.tasks.ifeval.{n}', f'ifeval_{n}.py')
ifeval = sys.modules['lm_eval.tasks.ifeval.utils']

class A(list):   # the few numpy string operations the official metric uses
    def __eq__(self, o): return A(x == y for x, y in zip(self, o))

np = types.SimpleNamespace(array=A, asarray=A, mean=lambda x: sum(x) / len(x), char=types.SimpleNamespace(
    lower=lambda a: A(x.lower() for x in a), translate=lambda a, table: A(x.translate(table) for x in a)))
ns = {'re': re, 'string': string, 'np': np}
exec('from __future__ import annotations\n' + OFFICIAL['exact_match.py'], ns)

def score(item, text):
    d = item['doc']
    if item['eval'] == 'ifeval':   # prompt-level strict accuracy
        return bool(ifeval.process_results(d, [text])['prompt_level_strict_acc'])
    if item['eval'] == 'gsm8k':    # "flexible-extract" and the metric settings of gsm8k.yaml
        f = ex.RegexFilter(regex_pattern=r'(-?[$0-9.,]{2,})|(-?[0-9]+)', group_select=-1)
        kw = dict(ignore_case=True, ignore_punctuation=False, regexes_to_ignore=[',', r'\$', r'(?s).*#### ', r'\.$'])
    else:                          # "flexible-extract" of the MMLU chain-of-thought template
        f = ex.MultiChoiceRegexFilter(regex_pattern=r'(\([A-Z]\))', group_select=-1, ignore_case=True, ignore_punctuation=True)
        kw = dict(ignore_case=True, ignore_punctuation=True)
    pred = f.apply([[text]], [d])[0][0]
    return bool(ns['exact_match_hf_evaluate'](predictions=[pred], references=[item['target']], **kw)['exact_match'])

by_id = {i['id']: i for i in ITEMS}
print('SCORES ' + json.dumps({k: score(by_id[k], v) for k, v in ANSWERS.items()}))
