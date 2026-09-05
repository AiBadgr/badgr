# badgr-cli — How It Works

The `badgr` command is the single interface for provisioning and managing GPU compute on Badgr. You run one command, it finds the cheapest available GPU across Vast.ai / RunPod / SaladCloud, deploys your workload, and hands back an OpenAI-compatible endpoint URL and a receipt.

---

## Setup

```bash
npm install -g badgr-cli
badgr login
```

`badgr login` prompts for your API key and base URL, then writes them to `~/.badgr/config.json`. Every subsequent command reads that file — no env vars required.

---

## The 5 Core Commands

### `badgr serve` — Provision

The main command. Two workload modes:

| Mode | What it does |
|------|-------------|
| `endpoint` | Deploys a vLLM inference server, returns an OpenAI-compatible base URL |
| `job` | Runs a one-off container and exits |

**Flags:**

| Flag | Default | Description |
|------|---------|-------------|
| `--endpoint` | — | Shorthand for `--type endpoint` |
| `--job` | — | Shorthand for `--type job` |
| `--model <id>` | `meta-llama/Llama-3.1-8B-Instruct` | LLM model for endpoint mode |
| `--image <img>` | `vllm/vllm-openai:latest` | Docker image for job mode |
| `--gpu <type>` | `RTX_4090` | GPU type (see GPU catalog below) |
| `--count <n>` | `1` | Number of GPUs (1–8) |
| `--region US\|EU\|AU` | `US` | Region preference |
| `--max-price <$/hr>` | none | Hard cap on GPU-hour price |
| `--name <name>` | auto-generated | Human-readable deployment name |
| `--dry-run` | — | Preview route plan without provisioning |

**Example — the target command from the spec:**

```bash
badgr serve --endpoint --model meta-llama/Llama-3.3-70B --gpu L40S
```

Output:
```
✓ Provisioned

  Deployment:  dep-a3f1bc20
  Name:        l40s-a3f1bc
  Type:        endpoint
  Model:       meta-llama/Llama-3.3-70B
  GPU:         L40S × 1
  Provider:    vastai
  Endpoint:    https://api.gpu.ai/v1
  Rate:        $1.10/hr

  Receipt ID:  rcpt-8d4e2f1a90

  Use with OpenAI client:
    client = OpenAI(api_key="sk-...", base_url="https://api.gpu.ai/v1")
    # model: "meta-llama/Llama-3.3-70B"
```

**Dry run:**

```bash
badgr serve --endpoint --model X --gpu RTX_4090 --dry-run
```

```
🔍 Dry Run — Route Plan

  Spec
  ────────────────────────────────────────
  type:    endpoint
  model:   X
  gpu:     RTX_4090 × 1
  region:  US

  Lane 1 — Own GPU Hosts
  ────────────────────────────────────────
  checked at runtime against live worker pool

  Lane 2 — Overflow Providers  (cheapest-first)
  ────────────────────────────────────────
  1. vastai       RTX_4090    $0.65/hr  reliability: 94% ← primary
  2. runpod       RTX_4090    $0.72/hr  reliability: 97%
  3. tensordock   RTX_4090    $0.81/hr  reliability: 91%
  4. salad        RTX_4090    $0.89/hr  reliability: 89%

  Estimated range: $0.65–$0.89/hr
  With 25% overhead (startup risk + badgr margin): ~$0.81/hr
```

---

### `badgr down` — Terminate

```bash
badgr down <name|id>
```

Stops the deployment, removes it from local state, and writes a termination receipt.

---

### `badgr status` — Active Deployments

```bash
badgr status
```

Prints a table of everything currently provisioned: name, type, GPU, provider, status, and rate. Endpoint deployments also show their base URL.

---

### `badgr logs` — Logs

```bash
badgr logs <name|id> [--follow]
```

For **endpoint** deployments: shows the receipts URL (per-request cost/route/latency records from the API).

For **job** deployments: directs you to `badgr receipts` for the execution record.

Live log streaming (`--follow`) requires a running backend connection.

---

### `badgr receipts` — Cost & Route Records

```bash
badgr receipts [n]        # default: last 10
```

Shows two sets of receipts:

1. **CLI action receipts** — every `badgr serve` / `badgr down` recorded locally in `~/.badgr/deployments.json`, with provider, retries, latency, and cost.
2. **Inference receipts** — per-request records fetched from `GET /v1/receipts` on the API (requires `badgr login`).

Every action — including failures — generates a receipt. Receipt IDs are printed on every command output so you can look them up later.

---

## How Routing Works

When you run `badgr serve`, the system tries providers in lane order, cheapest-first within each lane:

```
Lane 1 — Own GPU Hosts (AI Badgr workers)
  Checked at runtime against the live worker pool.
  Highest margin; used first when capacity is available.

Lane 2 — Overflow Providers
  Queried in parallel: Vast.ai, RunPod, TensorDock, SaladCloud
  Sorted by price ascending.
  A 25% overhead is added (startup risk + failure buffer + Badgr margin).
  Max-price cap applied if --max-price was set.

Lane 3 — Enterprise Fallback
  Lambda, CoreWeave, Crusoe — manual approval required.
```

The dry-run output shows exactly which providers will be tried and in what order before any resources are created.

---

## GPU Catalog

| ID | Canonical | VRAM | Rate/hr | Good for |
|----|-----------|------|---------|----------|
| `rtx-3080` | RTX_3080 | 10 GB | $0.35 | dev, inference |
| `rtx-4090` | RTX_4090 | 24 GB | $1.10 | inference, training |
| `l40s` | L40S | 48 GB | $1.40 | inference, training |
| `a6000` | A6000 | 48 GB | $1.60 | inference, training |
| `a100-40gb` | A100 | 40 GB | $1.80 | training, inference |
| `a100-80gb` | A100 | 80 GB | $2.50 | training, large models |
| `h100` | H100 | 80 GB | $3.50 | training, large models |

GPU type aliases are normalized automatically: `rtx-4090`, `rtx4090`, `4090`, `RTX_4090` all resolve to `RTX_4090`.

---

## Provider Pricing (Lane 2, cheapest-first per GPU)

| GPU | vastai | runpod | tensordock | salad |
|-----|--------|--------|------------|-------|
| RTX_4090 | $0.65 | $0.72 | $0.81 | $0.89 |
| L40S | $1.10 | $1.25 | — | $1.40 |
| A6000 | $1.05 | $1.20 | — | $1.35 |
| A100 | $1.35 | $1.20 | $1.50 | — |
| H100 | $3.10 | $2.80 | — | — |

---

## Local State

All CLI state lives in `~/.badgr/`:

```
~/.badgr/
  config.json          API key + base URL
  deployments.json     Active deployments + receipt log (last 200)
```

`deployments.json` is updated on every `badgr serve` / `badgr down`. It's what `badgr status`, `badgr logs`, and `badgr receipts` read from. The backend is the source of truth for inference receipts — local state only covers provisioning actions.

---

## OpenAI Compatibility

Every endpoint deployment returns a base URL. Point any OpenAI-compatible client at it:

```python
from openai import OpenAI

client = OpenAI(
    api_key="sk-your-key",
    base_url="https://api.gpu.ai/v1",   # from `badgr serve` output
)

response = client.chat.completions.create(
    model="meta-llama/Llama-3.1-8B-Instruct",
    messages=[{"role": "user", "content": "Hello"}],
)
```

No other code changes needed — it's a drop-in base URL swap.

---

## Other Commands

```bash
badgr models      # List GPU options + available LLM models from the API
badgr config      # Show current config (API key masked)
badgr run <script>  # Quick one-off job alias
```
