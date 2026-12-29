/**
 * The shape of a model, read from its GGUF header, and the context (KV) cache that shape needs. Metadata only: no tensors are
 * loaded and nothing in the file is run. Adapted from the speccy88/badgr fork (src/enhanced/gguf.js and compatibility.js,
 * Apache-2.0), trimmed to what a memory estimate uses.
 */
import fs from 'node:fs';

const SIZE = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
const MAX_HEADER = 16 * 1024 * 1024;
const WANTED = /^general\.architecture$|\.(block_count|embedding_length|attention\.(head_count|head_count_kv|key_length|value_length))$/;
/** Bytes per value held in the cache. */
const BYTES = Object.freeze({ f16: 2, q8_0: 34 / 32, q4_0: 18 / 32 });

/** The wanted header values that could be read before the header ended or stopped making sense. */
export function parseGguf(b) {
  const kv = {};
  if (b.length < 24 || b.toString('ascii', 0, 4) !== 'GGUF' || ![2, 3].includes(b.readUInt32LE(4))) return kv;
  let p = 8;
  const need = (n) => { if (!(n >= 0) || p + n > b.length) throw new Error('end of header'); };
  const u32 = () => { need(4); const n = b.readUInt32LE(p); p += 4; return n; };
  const u64 = () => { need(8); const n = Number(b.readBigUInt64LE(p)); p += 8; return n; };
  const str = () => { const n = u64(); need(n); const s = b.toString('utf8', p, p + n); p += n; return s; };
  const value = (type, depth = 0) => {
    if (type === 8) return str();
    if (type === 9) {
      const item = u32(); const n = u64();
      if (depth > 2 || n > 1e8) throw new Error('unreadable list');
      const list = [];
      for (let i = 0; i < n; i += 1) { const v = value(item, depth + 1); if (list.length < 4096) list.push(v); }
      return list;
    }
    need(SIZE[type] ?? -1);
    const v = type === 4 ? b.readUInt32LE(p) : type === 5 ? b.readInt32LE(p) : type === 10 ? Number(b.readBigUInt64LE(p)) : type === 2 ? b.readUInt16LE(p) : type === 0 ? b.readUInt8(p) : null;
    p += SIZE[type];
    return v;
  };
  try {
    u64();   // tensor count
    for (let i = 0, count = u64(); i < count; i += 1) {
      const key = str(); const v = value(u32());
      if (WANTED.test(key)) kv[key] = v;
    }
  } catch { /* what was read before this point still counts */ }
  return kv;
}

const positive = (n) => Number.isFinite(n) && n > 0;

/** {layers, kvHeads, keyDim, valueDim} from a header, or null when the cache cannot be worked out from it. */
export function shapeFrom(kv) {
  const arch = kv['general.architecture'];
  const at = (k) => kv[`${arch}.${k}`];
  // Recurrent and hybrid models keep other state than an attention cache, so no figure is made up for them.
  if (!arch || /mamba|rwkv|jamba|retnet|hybrid|recurrent/i.test(arch)) return null;
  const layers = at('block_count'); const heads = at('attention.head_count'); const embedding = at('embedding_length');
  const kvHeads = at('attention.head_count_kv') ?? heads;
  const headDim = positive(embedding) && positive(heads) ? embedding / heads : null;
  const keyDim = at('attention.key_length') ?? headDim; const valueDim = at('attention.value_length') ?? keyDim;
  const perLayer = (v) => (Array.isArray(v) ? v.length === layers && v.every((n) => Number.isFinite(n) && n >= 0) : positive(v));
  return Number.isInteger(layers) && layers > 0 && layers <= 4096 && perLayer(kvHeads) && positive(keyDim) && positive(valueDim) ? { layers, kvHeads, keyDim, valueDim } : null;
}

const cache = new Map();   // file -> {stamp, shape}

/** The shape of one model file, or null when it is missing or says too little. */
export function modelShape(file) {
  let fd;
  try {
    const s = fs.statSync(file);
    const stamp = `${s.size}:${s.mtimeMs}`;
    if (cache.get(file)?.stamp === stamp) return cache.get(file).shape;
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(Math.min(s.size, MAX_HEADER));
    const shape = shapeFrom(parseGguf(b.subarray(0, fs.readSync(fd, b, 0, b.length, 0))));
    cache.set(file, { stamp, shape });
    return shape;
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Bytes of context cache for `contextTokens`, counting every layer at the full context (an upper bound for sliding windows). */
export function kvBytes(shape, contextTokens, kvCache = 'f16') {
  if (!shape || !BYTES[kvCache]) return null;
  const heads = Array.isArray(shape.kvHeads) ? shape.kvHeads.reduce((a, b) => a + b, 0) : shape.kvHeads * shape.layers;
  return Math.round(contextTokens * heads * (shape.keyDim + shape.valueDim) * BYTES[kvCache]);
}
