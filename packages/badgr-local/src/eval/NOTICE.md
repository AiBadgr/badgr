# Third-party material used by `badgr benchmark`

`official/` holds scoring code copied unchanged from other projects, run inside the isolated WebAssembly Python:

- `extraction.py`, `exact_match.py`, `ifeval_utils.py`: LM Evaluation Harness 0.4.13 (EleutherAI), MIT, `LICENSE.lm_eval.md`.
- `ifeval_instructions*.py`: Google Research IFEval checkers as shipped in that harness, Apache-2.0 (headers kept).
- `immutabledict.py`: immutabledict 4.3.1, MIT, `LICENSE.immutabledict`.

`quick-v1.json` holds 30 fixed items, as the exact requests the harness sends:

- GSM8K (`openai/gsm8k` @ 740312ad), MIT: test items 0 to 9, with the harness's 5 worked examples.
- MMLU (`cais/mmlu` @ c30699e8), MIT: the first test item of 10 subjects, chain-of-thought prompt.
- IFEval (`google/IFEval` @ 966cd895), Apache-2.0: the first 10 items that need neither NLTK nor a language detector
  (345 of 541 items qualify), so instructions about word, sentence and language counts are not covered.

Scores on these subsets are not official full-benchmark scores.
