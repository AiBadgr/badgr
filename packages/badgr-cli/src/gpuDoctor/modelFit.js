// Simple known-model/size heuristics — not perfect introspection.
// All numbers here are estimates; callers should present them as
// "likely" / "estimated" / "recommended", never as guarantees.

const BYTES_PER_PARAM = {
  fp16: 2,
  bf16: 2,
  fp8: 1,
  awq: 0.6,
  gptq: 0.6,
  '4bit': 0.55,
  gguf: 0.6,
};

export function estimateModelParamsB(model) {
  const m = String(model).match(/(\d+(?:\.\d+)?)\s*[bB](?:[-_]|$)/);
  return m ? Number(m[1]) : null;
}

export function detectQuantization(model) {
  const s = String(model);
  if (/awq/i.test(s)) return 'awq';
  if (/gptq/i.test(s)) return 'gptq';
  if (/fp8/i.test(s)) return 'fp8';
  if (/gguf/i.test(s)) return 'gguf';
  if (/(^|[-_./])4bit|int4|[-_]q4/i.test(s)) return '4bit';
  return null;
}

export function sizeClassLabel(paramsB) {
  if (paramsB == null) return 'unknown';
  if (paramsB >= 65) return '70B-class';
  if (paramsB >= 28) return '32B-class';
  if (paramsB >= 13) return '14B-class';
  if (paramsB >= 7.5) return '8B-class';
  if (paramsB >= 5) return '7B-class';
  return `${paramsB}B-class`;
}

export function recommendedGpuClassForVram(vramGb) {
  if (vramGb == null) return 'unknown — could not estimate required VRAM';
  if (vramGb <= 16) return '16GB+ class (e.g. RTX 4080, L4)';
  if (vramGb <= 24) return '24GB+ class (e.g. RTX 4090, RTX 3090)';
  if (vramGb <= 48) return '48GB class (e.g. L40S, A6000)';
  if (vramGb <= 80) return '80GB class (e.g. A100 80GB, H100)';
  return '80GB+ class or multi-GPU tensor-parallel route';
}

/**
 * Rough VRAM range estimate for a model label. Not exact — parameter count
 * is inferred from the name, weights are sized by quantization, and a
 * generous KV-cache/runtime overhead is layered on top.
 *
 * `gpuCount` models a tensor-parallel split across N GPUs: weights are
 * assumed to shard evenly, while the KV-cache/context overhead is charged
 * per GPU (every rank still needs its own activation/KV headroom). Returns
 * both the per-GPU figures (what a single card in the group needs — use
 * this to compare against one GPU's free VRAM) and the total across all
 * GPUs (for reporting the whole group's footprint).
 */
export function estimateModelFit(model, { contextLen = 8192, gpuCount = 1 } = {}) {
  const paramsB = estimateModelParamsB(model);
  const quant = detectQuantization(model);
  const bytesPerParam = quant ? BYTES_PER_PARAM[quant] : BYTES_PER_PARAM.fp16;
  const safeGpuCount = Math.max(1, Math.round(gpuCount) || 1);

  if (paramsB == null) {
    return {
      paramsB: null,
      quant,
      sizeClass: 'unknown',
      gpuCount: safeGpuCount,
      vramMinGb: null,
      vramMaxGb: null,
      perGpuVramMinGb: null,
      perGpuVramMaxGb: null,
      recommendedGpuClass: recommendedGpuClassForVram(null),
      quantSuggestion: 'could not infer parameter count from the model name — pass --vram-gb to size it manually',
    };
  }

  const weightsGb = paramsB * bytesPerParam;
  const contextOverheadGb = (contextLen / 8192) * 1.5;
  const vramMinGb = Math.ceil(weightsGb * 1.15);
  const vramMaxGb = Math.ceil(weightsGb * 1.45 + contextOverheadGb);
  const perGpuVramMinGb = Math.ceil(weightsGb * 1.15 / safeGpuCount);
  const perGpuVramMaxGb = Math.ceil((weightsGb * 1.45) / safeGpuCount + contextOverheadGb);

  const quantSuggestion = quant
    ? `already quantized (${quant})`
    : perGpuVramMaxGb > 24
      ? 'quantized weights (AWQ/GPTQ/FP8/4bit) would reduce the footprint'
      : 'quantization optional at this size';

  return {
    paramsB,
    quant,
    sizeClass: sizeClassLabel(paramsB),
    gpuCount: safeGpuCount,
    vramMinGb,
    vramMaxGb,
    perGpuVramMinGb,
    perGpuVramMaxGb,
    recommendedGpuClass: recommendedGpuClassForVram(perGpuVramMaxGb),
    quantSuggestion,
  };
}
