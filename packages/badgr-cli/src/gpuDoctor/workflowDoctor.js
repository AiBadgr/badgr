// Parses a ComfyUI workflow JSON (API-export or UI-export format) just
// enough to surface model references, non-core custom nodes, and a rough
// workload class / VRAM bucket. Read-only — never touches the Comfy install.

const KNOWN_BASE_CLASSES = new Set([
  'CheckpointLoaderSimple', 'CheckpointLoader', 'CLIPTextEncode', 'KSampler', 'KSamplerAdvanced',
  'VAEDecode', 'VAEEncode', 'EmptyLatentImage', 'SaveImage', 'LoadImage', 'LoraLoader',
  'LoraLoaderModelOnly', 'ControlNetLoader', 'ControlNetApply', 'ControlNetApplyAdvanced',
  'UpscaleModelLoader', 'ImageUpscaleWithModel', 'VAELoader', 'CLIPLoader', 'DualCLIPLoader',
  'UNETLoader', 'ConditioningCombine', 'ConditioningZeroOut', 'ImageScale', 'PreviewImage',
  'LatentUpscale', 'CLIPSetLastLayer', 'CLIPVisionLoader', 'CLIPVisionEncode', 'StyleModelLoader',
  'GLIGENLoader', 'DiffControlNetLoader', 'ImagePadForOutpaint', 'LatentComposite', 'LatentBlend',
  'Note', 'Reroute', 'PrimitiveNode',
]);

const MODEL_FIELD_KEYS = ['ckpt_name', 'vae_name', 'lora_name', 'unet_name', 'clip_name', 'control_net_name', 'model_name', 'style_model_name'];
const MODEL_FILE_PATTERN = /\.(safetensors|ckpt|pt|bin|gguf|pth)$/i;

function iterNodes(workflow) {
  if (Array.isArray(workflow?.nodes)) {
    // UI-export format: { nodes: [{ type, widgets_values }], ... }
    return workflow.nodes.map((n) => ({ classType: n.type, inputs: n.widgets_values }));
  }
  if (workflow && typeof workflow === 'object') {
    // API-export format: { "1": { class_type, inputs }, "2": {...}, ... }
    return Object.values(workflow)
      .filter((n) => n && typeof n === 'object' && n.class_type)
      .map((n) => ({ classType: n.class_type, inputs: n.inputs }));
  }
  return [];
}

export function parseWorkflowFile(raw) {
  return JSON.parse(raw);
}

/**
 * Best-effort ComfyUI workflow diagnosis. Not a full parser or node
 * validator — just enough signal to name a likely workload class and
 * flag anything that might be a missing model or custom node.
 */
export function diagnoseWorkflow(workflow) {
  const nodes = iterNodes(workflow);
  const models = new Set();
  const customNodes = new Set();
  const classTypes = new Set();

  for (const node of nodes) {
    if (!node.classType) continue;
    classTypes.add(node.classType);
    if (!KNOWN_BASE_CLASSES.has(node.classType)) customNodes.add(node.classType);

    if (node.inputs && typeof node.inputs === 'object' && !Array.isArray(node.inputs)) {
      for (const key of MODEL_FIELD_KEYS) {
        const val = node.inputs[key];
        if (typeof val === 'string' && val.trim()) models.add(val.trim());
      }
    } else if (Array.isArray(node.inputs)) {
      for (const val of node.inputs) {
        if (typeof val === 'string' && MODEL_FILE_PATTERN.test(val)) models.add(val.trim());
      }
    }
  }

  const signalText = [...models, ...classTypes].join(' ').toLowerCase();
  let likelyClass = 'unknown';
  let vramBucket = '8–12GB+ (rough estimate)';

  if (/flux/.test(signalText)) {
    likelyClass = 'Flux';
    vramBucket = '24GB+ (Flux dev/schnell)';
  } else if (/hunyuan/.test(signalText)) {
    likelyClass = 'Hunyuan Video';
    vramBucket = '24–48GB+ (video)';
  } else if (/\b(wan2?|ltx|svd|animatediff)\b/.test(signalText) || /video/.test(signalText)) {
    likelyClass = 'video workflow';
    vramBucket = '16–24GB+ (video)';
  } else if (/xl|sdxl/.test(signalText)) {
    likelyClass = 'SDXL';
    vramBucket = '12–16GB+';
  } else if (/sd[-_]?(1\.5|15)|v1-5/.test(signalText)) {
    likelyClass = 'SD 1.5';
    vramBucket = '6–8GB+';
  } else if (nodes.length === 0) {
    likelyClass = 'unrecognized (no nodes parsed)';
    vramBucket = 'unknown';
  }

  return {
    nodeCount: nodes.length,
    likelyClass,
    vramBucket,
    models: [...models],
    customNodes: [...customNodes],
  };
}
