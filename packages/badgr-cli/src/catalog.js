/**
 * Template catalog — shared by template.js, serve.js, and run.js.
 * No imports from other badgr commands to avoid circular dependencies.
 */

export const TEMPLATES = [
  {
    name:        'comfyui',
    title:       'ComfyUI',
    description: 'Stable Diffusion image generation with ComfyUI node editor',
    type:        'endpoint',
    image:       process.env.COMFYUI_IMAGE || 'yanwk/comfyui-boot:cu126-megapak@sha256:17408d9c8db3b52d3c4ba224ebea86df6abb1d5c24a3a4e6843ef6ec57e396f8',
    gpu:         'RTX_4090',
    gpu_count:   1,
    port:        8188,
    health_path: '/system_stats',
    min_vram_gb: 16,
    env:         {},
    notes: [
      'Access the ComfyUI UI at the returned endpoint URL.',
      'Tip: use `badgr comfyui run workflow.json` to also queue a workflow at boot.',
    ],
  },
  {
    name:        'axolotl',
    title:       'Axolotl Fine-Tuning',
    description: 'LLM LoRA/QLoRA fine-tuning with the Axolotl training framework',
    type:        'job',
    image:       'axolotlai/axolotl-cloud-uv:main-latest',
    gpu:         'A100',
    gpu_count:   1,
    min_vram_gb: 40,
    env: {
      HF_TOKEN:      '<your-hf-token>',
      WANDB_API_KEY: '<optional>',
      HF_HUB_CACHE:  '/workspace/hf-cache',
    },
    notes: [
      'Preferred: `badgr train config.yaml` auto-detects Axolotl configs.',
      'Pass HF_TOKEN via --env or BADGR_HF_TOKEN env var.',
    ],
  },
  {
    name:        'batch-inference',
    title:       'Batch Inference',
    description: 'Run a Python script against many inputs on GPU — eval, scoring, embedding, generation',
    type:        'job',
    image:       'pytorch/pytorch:2.3.0-cuda12.1-cudnn8-runtime',
    gpu:         'RTX_4090',
    gpu_count:   1,
    min_vram_gb: 16,
    env: {
      HF_TOKEN:         '<your-hf-token>',
      INPUT_FILE:       'inputs.jsonl',
      OUTPUT_FILE:      'outputs.jsonl',
      MODEL:            'meta-llama/Llama-3.1-8B-Instruct',
      HF_HUB_CACHE:     '/workspace/hf-cache',
      BADGR_OUTPUT_DIR: '/workspace/outputs',
    },
    notes: [
      'Put your script and inputs.jsonl in the project folder.',
      'Write outputs to $BADGR_OUTPUT_DIR — they are uploaded as artifacts (48h TTL).',
      'Download results: `badgr artifacts <job-id>`',
      'Example: `badgr run . --cmd "python batch.py" --max-cost 5 --save my-batch`',
    ],
  },
  {
    name:        'unsloth',
    title:       'Unsloth Fine-Tuning',
    description: 'Fast LoRA/QLoRA fine-tuning — 2x faster, 60% less VRAM than baseline',
    type:        'job',
    image:       'unslothai/unsloth:latest',
    gpu:         'RTX_4090',
    gpu_count:   1,
    min_vram_gb: 16,
    env: {
      HF_TOKEN: '<your-hf-token>',
    },
    notes: [
      'Use `badgr train config.yaml --framework unsloth` for config-driven runs.',
      'Unsloth detects the GPU environment automatically.',
    ],
  },
  {
    name:        'vllm',
    title:       'vLLM OpenAI Server',
    description: 'OpenAI-compatible LLM inference endpoint powered by vLLM',
    type:        'endpoint',
    image:       'vllm/vllm-openai:latest',
    gpu:         'RTX_4090',
    gpu_count:   1,
    port:        8000,
    health_path: '/v1/models',
    min_vram_gb: 24,
    env: {
      MODEL:                'meta-llama/Llama-3.1-8B-Instruct',
      HF_TOKEN:             '<for-gated-models>',
      MAX_MODEL_LEN:        '8192',
      TENSOR_PARALLEL_SIZE: '1',
    },
    command: [
      'python', '-m', 'vllm.entrypoints.openai.api_server',
      '--model', '${MODEL}',
      '--host', '0.0.0.0',
      '--port', '8000',
      '--tensor-parallel-size', '${TENSOR_PARALLEL_SIZE}',
    ],
    notes: [
      'Override MODEL with any HuggingFace model ID via --env MODEL=<id>.',
      'For multi-GPU: increase gpu_count and TENSOR_PARALLEL_SIZE to match.',
      'HF_TOKEN required for gated models (Llama, Gemma, Mistral).',
      'OpenAI client: OpenAI(base_url="<endpoint>/v1", api_key="<key>")',
    ],
  },
  {
    name:        'openwebui',
    title:       'Open WebUI',
    description: 'Self-hosted ChatGPT-style web UI for any OpenAI-compatible endpoint',
    type:        'endpoint',
    image:       process.env.OPENWEBUI_IMAGE || 'ghcr.io/open-webui/open-webui:main',
    gpu:         'RTX_3080',
    gpu_count:   1,
    port:        8080,
    health_path: '/health',
    min_vram_gb: 8,
    env: {
      OPENAI_API_BASE_URL: '<set-automatically-by-badgr-serve-openwebui>',
      OPENAI_API_KEY:      '<your-badgr-api-key>',
      WEBUI_AUTH:          'False',
    },
    notes: [
      'Preferred: `badgr serve openwebui --model qwen-7b` auto-launches (or reuses) a vLLM',
      'endpoint and connects Open WebUI to it — no manual env wiring needed.',
      'Open WebUI is a separate served app from the model — it needs a model endpoint',
      'behind it (usually vLLM), it is not itself powered by vLLM.',
      'Or set OPENAI_API_BASE_URL / OPENAI_API_KEY manually via --env to point at any',
      'OpenAI-compatible server, including one you already have running.',
      'Chat history and settings persist only for the life of this deployment.',
    ],
  },
  {
    name:        'llama-cpp',
    title:       'llama.cpp Server',
    description: 'Fast quantised (GGUF) model inference via llama.cpp HTTP server',
    type:        'endpoint',
    image:       'michaelmanleyx/llama-cpp:server-cuda@sha256:58f61a5dd0d04d997cecb1937c5f3e281715c87ffafa1335be7fc3272baceef0',
    gpu:         'RTX_4090',
    gpu_count:   1,
    port:        8000,
    health_path: '/health',
    min_vram_gb: 8,
    env: {
      LLAMA_ARG_HF_REPO: 'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF',
      LLAMA_ARG_HF_FILE: 'Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf',
    },
    notes: [
      'Preferred: `badgr serve --runtime llama.cpp --hf-repo <repo> --hf-file <file>`.',
      'Override LLAMA_ARG_HF_REPO and LLAMA_ARG_HF_FILE via --env.',
      'Supports any GGUF from HuggingFace Hub.',
    ],
  },
  {
    name:        'invokeai',
    title:       'InvokeAI',
    description: 'Professional Stable Diffusion image generation and editing with InvokeAI',
    type:        'endpoint',
    image:       'ghcr.io/invoke-ai/invokeai:latest',
    gpu:         'RTX_4090',
    gpu_count:   1,
    port:        9090,
    health_path: '/api/v1/app/version',
    min_vram_gb: 16,
    env: {
      INVOKEAI_ROOT: '/workspace/invokeai',
      PUBLIC_KEY:    '<optional-ssh-public-key>',
    },
    notes: [
      'First boot downloads models — allow 5–10 min before the UI is ready.',
      'Set PUBLIC_KEY to inject an SSH key for SCP file transfers.',
      'Models and outputs persist under INVOKEAI_ROOT.',
    ],
  },
  {
    name:        'kohya-ss',
    title:       'Kohya SS Training',
    description: 'Stable Diffusion LoRA/DreamBooth/fine-tuning via Kohya SS web GUI',
    type:        'endpoint',
    image:       'bmaltais/kohya-ss-gui:latest',
    gpu:         'RTX_4090',
    gpu_count:   1,
    port:        7860,
    health_path: '/',
    min_vram_gb: 8,
    env: {
      HUGGINGFACE_TOKEN: '<optional>',
    },
    notes: [
      'Kohya SS GUI is available at the returned endpoint URL (port 7860).',
      'For headless LoRA training, use `badgr train config.yaml` instead.',
    ],
  },
  {
    name:        'text-gen-webui',
    title:       'Text Generation WebUI',
    description: 'Oobabooga text-generation-webui — feature-rich LLM front-end for many backends',
    type:        'endpoint',
    image:       'atinoda/text-generation-webui:default-nightly',
    gpu:         'RTX_4090',
    gpu_count:   1,
    port:        7860,
    health_path: '/',
    min_vram_gb: 16,
    env: {
      HF_TOKEN: '<for-gated-models>',
    },
    notes: [
      'Load models from the web UI or pre-set via command args inside the container.',
      'Supports llama.cpp, ExLlamaV2, AutoGPTQ, transformers, and more.',
    ],
  },
  {
    name:        'sglang',
    title:       'SGLang Server',
    description: 'High-throughput LLM serving optimised for structured generation (SGLang)',
    type:        'endpoint',
    image:       'lmsysorg/sglang:latest',
    gpu:         'A100',
    gpu_count:   1,
    port:        30000,
    health_path: '/health',
    min_vram_gb: 40,
    env: {
      MODEL_PATH: 'meta-llama/Llama-3.1-8B-Instruct',
      HF_TOKEN:   '<for-gated-models>',
      TP_SIZE:    '1',
    },
    command: [
      'python', '-m', 'sglang.launch_server',
      '--model-path', '${MODEL_PATH}',
      '--host', '0.0.0.0',
      '--port', '30000',
      '--tp', '${TP_SIZE}',
    ],
    notes: [
      'Optimised for structured output (JSON schema, regex) and RadixAttention.',
      'OpenAI-compatible API on port 30000.',
      'Increase TP_SIZE and gpu_count together for tensor parallelism.',
      'HF_TOKEN required for gated models.',
    ],
  },
  {
    name:        'tgi',
    title:       'Text Generation Inference (TGI)',
    description: 'Hugging Face TGI — production-grade LLM inference with continuous batching',
    type:        'endpoint',
    image:       'ghcr.io/huggingface/text-generation-inference:latest',
    gpu:         'RTX_4090',
    gpu_count:   1,
    port:        80,
    health_path: '/health',
    min_vram_gb: 24,
    env: {
      MODEL_ID:         'meta-llama/Llama-3.1-8B-Instruct',
      HF_TOKEN:         '<for-gated-models>',
      MAX_INPUT_LENGTH: '4096',
      MAX_TOTAL_TOKENS: '8192',
      NUM_SHARD:        '1',
    },
    notes: [
      'OpenAI-compatible API at /v1/chat/completions.',
      'Set NUM_SHARD equal to gpu_count for sharded (tensor-parallel) inference.',
      'HF_TOKEN required for Llama, Gemma, and other gated models.',
    ],
  },
  {
    name:        'auto1111',
    title:       'AUTOMATIC1111',
    description: 'Stable Diffusion web UI — the largest SD ecosystem with ControlNet, LoRA, img2img, inpainting, and upscaling',
    type:        'endpoint',
    image:       'aidockorg/stable-diffusion-webui-cuda:latest',
    gpu:         'RTX_4090',
    gpu_count:   1,
    port:        7860,
    health_path: '/',
    min_vram_gb: 6,
    env: {
      WEBUI_FLAGS: '--xformers',
    },
    notes: [
      'Web UI at the returned endpoint URL (port 7860).',
      'Place model checkpoints under /opt/dl-ui/repositories/stable-diffusion-webui/models/Stable-diffusion/.',
      'Override WEBUI_FLAGS to pass extra launch args (e.g. --medvram for lower VRAM).',
    ],
  },
  {
    name:        'forge',
    title:       'Stable Diffusion WebUI Forge',
    description: 'Optimised fork of A1111 with GPU memory improvements — runs models that OOM on standard A1111',
    type:        'endpoint',
    image:       'aidockorg/stable-diffusion-webui-forge-cuda:latest',
    gpu:         'RTX_4090',
    gpu_count:   1,
    port:        7860,
    health_path: '/',
    min_vram_gb: 4,
    env: {
      WEBUI_FLAGS: '--xformers',
    },
    notes: [
      'Web UI at the returned endpoint URL (port 7860).',
      'Forge uses less VRAM than A1111 for the same model — good for 8–12 GB cards.',
      'Compatible with most A1111 extensions.',
    ],
  },
  {
    name:        'nerfstudio',
    title:       'Nerfstudio',
    description: 'NeRF and 3D Gaussian Splatting training and reconstruction from image captures',
    type:        'job',
    image:       'ghcr.io/nerfstudio-project/nerfstudio:latest',
    gpu:         'RTX_4090',
    gpu_count:   1,
    min_vram_gb: 16,
    env: {
      METHOD: 'nerfacto',
    },
    notes: [
      'Mount your images to /workspace/data and your output dir to /workspace/outputs.',
      'Override METHOD to switch between nerfacto, splatfacto, instant-ngp, etc.',
      'Training a typical scene takes 15–45 min depending on method and image count.',
    ],
  },
  {
    name:        'openfold',
    title:       'OpenFold',
    description: 'Trainable, memory-efficient GPU-friendly PyTorch reproduction of AlphaFold 2 for protein structure prediction',
    type:        'job',
    image:       'nvidia/cuda:12.1.0-cudnn8-devel-ubuntu22.04',
    gpu:         'A100',
    gpu_count:   1,
    min_vram_gb: 40,
    env: {
      OPENFOLD_REPO: 'https://github.com/aqlaboratory/openfold',
    },
    notes: [
      'No pre-built public image exists — this uses a CUDA base; clone and install OpenFold at boot.',
      'See https://github.com/aqlaboratory/openfold for full install steps.',
      'Full inference on a single sequence: ~5–20 min on an A100.',
    ],
  },
  {
    name:        'blender-render',
    title:       'Blender GPU Render',
    description: 'Headless Blender GPU rendering via CUDA — render .blend files to image sequences or video',
    type:        'job',
    image:       'blenderkit/headless-blender:blender-4.4',
    gpu:         'RTX_4090',
    gpu_count:   1,
    min_vram_gb: 8,
    env: {
      BLEND_FILE: '/workspace/scene.blend',
      FRAME_START: '1',
      FRAME_END:   '250',
    },
    notes: [
      'Mount your .blend file to /workspace/scene.blend.',
      'Set FRAME_START and FRAME_END to the frame range to render.',
      'Output frames are written to /workspace/output/ by default.',
    ],
  },
  {
    name:        'openmm',
    title:       'OpenMM',
    description: 'GPU-accelerated molecular dynamics simulation using the OpenMM toolkit',
    type:        'job',
    image:       'saladtechnologies/openmm:latest',
    gpu:         'RTX_4090',
    gpu_count:   1,
    min_vram_gb: 8,
    env: {
      SIMULATION_SCRIPT: '/workspace/simulate.py',
    },
    notes: [
      'Mount your Python simulation script to /workspace/simulate.py.',
      'OpenMM auto-selects CUDA platform when a GPU is present.',
      'Typical MD simulation runs: minutes to hours depending on system size and steps.',
    ],
  },
  {
    name:        'gromacs',
    title:       'GROMACS',
    description: 'High-performance molecular dynamics package with GPU-accelerated bonded and non-bonded calculations',
    type:        'job',
    image:       'scientiflow/gromacs-gpu:2024.3',
    gpu:         'RTX_4090',
    gpu_count:   1,
    min_vram_gb: 8,
    env: {
      GMX_GPU_DD_COMMS:    'true',
      GMX_GPU_PME_PP_COMMS: 'true',
    },
    notes: [
      'Mount your .tpr input file and output directory to /workspace.',
      'GROMACS auto-detects CUDA GPU — no extra flags needed.',
      'For multi-GPU: increase gpu_count and pass -ntmpi / -ntomp flags via command override.',
    ],
  },
  {
    name:        'lammps',
    title:       'LAMMPS',
    description: 'Large-scale Atomic/Molecular Massively Parallel Simulator with GPU acceleration via Kokkos/CUDA',
    type:        'job',
    image:       'nvcr.io/hpc/lammps:release-29Sep2021',
    gpu:         'RTX_4090',
    gpu_count:   1,
    min_vram_gb: 8,
    env: {
      LAMMPS_INPUT: '/workspace/in.lammps',
    },
    notes: [
      'Mount your LAMMPS input script to /workspace/in.lammps.',
      'GPU acceleration uses the Kokkos or GPU package — enable via -pk gpu 1 in your input.',
      'Simulation runtime scales with system size; use --max-runtime to cap spend.',
    ],
  },
  {
    name:        'diffusers',
    title:       'Hugging Face Diffusers',
    description: 'State-of-the-art diffusion model library for image, video, and audio generation',
    type:        'job',
    image:       'diffusers/diffusers-pytorch-cuda:latest',
    gpu:         'RTX_4090',
    gpu_count:   1,
    min_vram_gb: 16,
    env: {
      HF_TOKEN:   '<for-gated-models>',
      MODEL_ID:   'stabilityai/stable-diffusion-xl-base-1.0',
      SCRIPT:     '/workspace/run.py',
    },
    notes: [
      'Mount your generation or training script to /workspace/run.py.',
      'HF_TOKEN required for gated models.',
      'Supports SDXL, FLUX, Stable Diffusion 3, ControlNet, IP-Adapter, and more.',
    ],
  },
  {
    name:        'torchtune',
    title:       'torchtune',
    description: 'PyTorch-native post-training library for LLM fine-tuning via config-driven YAML recipes',
    type:        'job',
    image:       'pytorch/pytorch:2.6.0-cuda12.4-cudnn9-devel',
    gpu:         'A100',
    gpu_count:   1,
    min_vram_gb: 40,
    env: {
      HF_TOKEN: '<for-gated-models>',
      RECIPE:   'lora_finetune_single_device',
      CONFIG:   '/workspace/config.yaml',
    },
    notes: [
      'Install torchtune at boot: pip install torchtune.',
      'Mount your YAML recipe config to /workspace/config.yaml.',
      'HF_TOKEN required for Llama and other gated base models.',
      'Supports LoRA, QLoRA, DPO, full fine-tune, and quantisation-aware training.',
    ],
  },
];

export const TEMPLATE_MAP = Object.fromEntries(TEMPLATES.map(t => [t.name, t]));

// ---------------------------------------------------------------------------
// Productized runner catalogs
// ---------------------------------------------------------------------------

/** Blessed vLLM model aliases. `badgr serve qwen-7b` expands to the full model ID. */
export const BLESSED_VLLM_MODELS = {
  'qwen-7b': {
    model_id:    'Qwen/Qwen2.5-7B-Instruct',
    gpu_type:    'RTX_4090',
    image:       'vllm/vllm-openai:latest',
    health_path: '/v1/models',
    description: 'Qwen 2.5 7B Instruct — fast, multilingual',
  },
  'llama-8b': {
    model_id:    'meta-llama/Llama-3.1-8B-Instruct',
    gpu_type:    'RTX_4090',
    image:       'vllm/vllm-openai:latest',
    health_path: '/v1/models',
    description: 'Llama 3.1 8B Instruct — Meta flagship 8B',
  },
  'qwen-coder-7b': {
    model_id:    'Qwen/Qwen2.5-Coder-7B-Instruct',
    gpu_type:    'RTX_4090',
    image:       'vllm/vllm-openai:latest',
    health_path: '/v1/models',
    description: 'Qwen 2.5 Coder 7B — code generation specialist',
  },
};

// Hugging Face org/model prefixes that are known to gate access behind a license
// click-through. Used only to print a helpful HF_TOKEN hint — not exhaustive.
const GATED_MODEL_PREFIXES = [
  'meta-llama/',
  'google/gemma',
  'mistralai/Mistral-Large',
  'mistralai/Mixtral-8x22B',
];

/** Best-effort heuristic: is this HF model ID likely to require HF_TOKEN? */
export function isLikelyGatedModel(modelId) {
  if (!modelId) return false;
  return GATED_MODEL_PREFIXES.some(prefix => modelId.startsWith(prefix));
}

/** Blessed ComfyUI workflows accepted by `POST /v1/jobs` comfy.batch. */
export const BLESSED_COMFY_WORKFLOWS = {
  'sdxl-basic': {
    description: 'SDXL text-to-image with default sampler settings',
    gpu_type:    'RTX_4090',
    output_type: 'images',
  },
  'flux-basic': {
    description: 'FLUX.1-schnell text-to-image',
    gpu_type:    'RTX_4090',
    output_type: 'images',
  },
  'qwen-image-edit': {
    description: 'Qwen-Image-Edit-2511 image editing from a source image + instruction',
    gpu_type:    'RTX_4090',
    output_type: 'images',
    requires_image: true,
  },
};

/**
 * Build the args array passed to serveCommand / runCommand.
 * Template defaults are applied first; CLI overrides win.
 */
export function buildTemplateFlags(template, overrides) {
  const args = ['--image', template.image];

  args.push('--gpu', overrides.gpu ?? template.gpu);

  const count = overrides.count ?? template.gpu_count ?? 1;
  if (count > 1) args.push('--count', String(count));

  if (overrides.region)           args.push('--region', overrides.region);
  if (overrides.maxCost != null)  args.push('--max-cost', String(overrides.maxCost));
  if (overrides.maxPrice != null) args.push('--max-price', String(overrides.maxPrice));
  if (overrides.tier)             args.push('--tier', overrides.tier);
  if (overrides.name)             args.push('--name', overrides.name);
  if (overrides.noWait)           args.push('--no-wait');
  if (overrides.persistent)       args.push('--persistent');
  if (overrides.detach)           args.push('--detach');
  if (overrides.minDiskGb != null)      args.push('--min-disk', String(overrides.minDiskGb));
  // `badgr run` parses none of these, so only `badgr serve` (endpoint) templates receive them.
  if (template.type === 'endpoint') {
    if (overrides.yes)                    args.push('--yes');
    if (overrides.startupTimeout != null) args.push('--startup-timeout', String(overrides.startupTimeout));
    if (overrides.idleTimeout != null)    args.push('--idle-timeout', String(overrides.idleTimeout));
  }
  if (overrides.vllmArgs?.length) {
    for (const a of overrides.vllmArgs) args.push('--vllm-arg', a);
  }

  if (template.type === 'endpoint' && template.health_path) {
    args.push('--health-path', template.health_path);
  }

  // Merge env: template defaults first, user overrides win
  const mergedEnv = { ...(template.env || {}), ...(overrides.env || {}) };
  for (const [k, v] of Object.entries(mergedEnv)) {
    if (!v.startsWith('<')) args.push('--env', `${k}=${v}`);
  }

  return args;
}

/** Parse the flags that follow `badgr serve template <name>` or `badgr run template <name>`. */
export function parseTemplateOverrides(args) {
  const overrides = { env: {} };
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '--gpu')         { overrides.gpu = args[++i]; i++; continue; }
    if (a === '--count')       { overrides.count = parseInt(args[++i], 10); i++; continue; }
    if (a === '--region')      { overrides.region = args[++i]; i++; continue; }
    if (a === '--max-cost')    { overrides.maxCost = parseFloat(args[++i]); i++; continue; }
    if (a === '--max-price')   { overrides.maxPrice = parseFloat(args[++i]); i++; continue; }
    if (a === '--max-runtime') { overrides.maxRuntime = parseFloat(args[++i]); i++; continue; }
    if (a === '--tier')        { overrides.tier = args[++i]; i++; continue; }
    if (a === '--name')        { overrides.name = args[++i]; i++; continue; }
    if (a === '--no-wait')     { overrides.noWait = true; i++; continue; }
    if (a === '--persistent')  { overrides.persistent = true; i++; continue; }
    // Forwarded to the expanded `badgr serve` / `badgr run` args. Without these the duplicate guard's
    // "add --yes to this command" advice could never take effect through `template`.
    if (a === '--yes' || a === '-y') { overrides.yes = true; i++; continue; }
    if (a === '--detach' || a === '--async') { overrides.detach = true; i++; continue; }
    if (a === '--startup-timeout') { overrides.startupTimeout = parseInt(args[++i], 10); i++; continue; }
    if (a === '--idle-timeout')    { overrides.idleTimeout = parseInt(args[++i], 10); i++; continue; }
    if (a === '--min-disk')        { overrides.minDiskGb = parseInt(args[++i], 10); i++; continue; }
    if (a === '--env') {
      const kv = args[++i]; i++;
      const idx = kv.indexOf('=');
      if (idx > 0) overrides.env[kv.slice(0, idx)] = kv.slice(idx + 1);
      continue;
    }
    if (a === '--') {
      if (!overrides.vllmArgs) overrides.vllmArgs = [];
      overrides.vllmArgs.push(...args.slice(i + 1));
      break;
    }
    if (a === '--vllm-arg') {
      if (!overrides.vllmArgs) overrides.vllmArgs = [];
      overrides.vllmArgs.push(args[++i]); i++; continue;
    }
    i++;
  }
  return overrides;
}
