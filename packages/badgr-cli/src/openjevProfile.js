// `badgr serve openjev/openjev`: Loop AI's decision model on vLLM with helper/shim.py in front, as one hosted Serve.
// This is the exact configuration verified live on one H100 (model card flags, calibration constants, fixed shim hash).
// It only fills in the existing --image/--cmd/--port serve path; spend caps, readiness, verification and teardown are
// the same as any other serve. `openjev/openjev-GGUF` is a different repo and keeps its llama.cpp path.

export const OPENJEV_REPO = 'openjev/openjev';
export const OPENJEV_IMAGE = 'vllm/vllm-openai:v0.29.0-cu129';
export const OPENJEV_DEFAULT_MAX_COST_USD = 3;
export const OPENJEV_PROFILE = { name: 'openjev', version: '1' };

const SCRIPT = String.raw`L=/tmp/startup.log
: > $L
stage() { echo "$(date -u +%H:%M:%S) STAGE $1" >> $L; }
cat > /tmp/logsrv.py <<'PY'
import os, http.server
K = os.environ.get("BADGR_ENDPOINT_API_KEY", "")
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.headers.get("Authorization", "") != "Bearer " + K:
            self.send_response(401); self.end_headers(); return
        if self.path.startswith("/log"):
            d = open("/tmp/startup.log", "rb").read()[-30000:]
            self.send_response(200); self.send_header("Content-Type", "text/plain"); self.end_headers(); self.wfile.write(d); return
        self.send_response(503); self.end_headers()
http.server.ThreadingHTTPServer(("0.0.0.0", 3000), H).serve_forever()
PY
python3 /tmp/logsrv.py &
LOGPID=$!
stage "entrypoint ok: $(python3 --version 2>&1) $(nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>&1 | head -1)"
stage "disk: $(df -h /workspace 2>&1 | tail -1)"
pip install -q "openai==3.16.2" "httpx==0.28.1" transformers huggingface_hub >> $L 2>&1; stage "pip exit=$?"
mkdir -p /workspace; cd /workspace
stage "model download start"
( while true; do sleep 30; echo "$(date -u +%H:%M:%S) PROGRESS download_mb=$(du -sm /workspace/openjev 2>/dev/null | cut -f1)" >> $L; done ) &
DLPID=$!
hf download openjev/openjev --local-dir /workspace/openjev >> $L 2>&1; stage "download exit=$?"
kill $DLPID 2>/dev/null
stage "model dir: $(du -sm /workspace/openjev | cut -f1) MB, $(ls /workspace/openjev | wc -l) files"
echo "81a22f1b1b8912a465059207ef9f60b7c6c16b4de6372305d867efbe38a1987a  openjev/helper/shim.py" | sha256sum -c - >> $L 2>&1; stage "shim sha exit=$?"
stage "vllm start (model-card flags, fp8)"
vllm serve ./openjev --host 127.0.0.1 --served-model-name qwen --port 8000 --enable-prefix-caching --max-model-len 16384 --gpu-memory-utilization 0.90 --limit-mm-per-prompt '{"image":1}' --trust-remote-code --max-num-seqs 256 --max-logprobs 64 --gdn-prefill-backend triton --quantization fp8 >> $L 2>&1 &
VPID=$!
( while kill -0 $VPID 2>/dev/null; do sleep 30; echo "$(date -u +%H:%M:%S) PROGRESS gpu_mem=$(nvidia-smi --query-gpu=memory.used --format=csv,noheader 2>&1 | head -1)" >> $L; done ) &
ok=0
while kill -0 $VPID 2>/dev/null; do
  curl -sf http://127.0.0.1:8000/v1/models >/dev/null && { ok=1; break; }
  sleep 5
done
if [ $ok = 1 ]; then stage "vllm ready"; else stage "vllm DIED exit=$(wait $VPID; echo $?)"; sleep 1500; exit 1; fi
kill $LOGPID; sleep 1
stage "shim start"
VLLM=http://127.0.0.1:8000/v1 TOKENIZER=./openjev READOUT_T=0.85 READOUT_NOUL_T=1.829074 READOUT_NOUL_BIAS=0 READOUT_TARGETED=1 READOUT_INSTR_STYLE=pyrepr SHIM_STAGGER=1 SHIM_TOKEN="@@KEY@@" python3 openjev/helper/shim.py --host 0.0.0.0 --port 3000`;

export const OPENJEV_SCRIPT = SCRIPT.replace('@@KEY@@', () => '${BADGR_ENDPOINT_API_KEY:?no key}');

export function isOpenJevDecisionRepo(model) {
  return typeof model === 'string' && model.trim().toLowerCase() === OPENJEV_REPO;
}

/** Fill the serve flags the verified deployment needs, never overriding one the caller passed. */
export function applyOpenJevProfile(flags) {
  flags.image = OPENJEV_IMAGE;
  flags.cmd = OPENJEV_SCRIPT;
  flags.port = 3000;
  flags.healthPath = '/v1/version';
  flags.verifyModel = 'qwen';
  flags.endpointKey = true;
  flags.openjev = true;
  flags.profile = OPENJEV_PROFILE;
  if (!flags.gpu) flags.gpu = 'H100';
  if (!flags.minDiskGb) flags.minDiskGb = 150;
  if (!flags.startupTimeout) flags.startupTimeout = 45;
  if (!flags.maxCost && !flags.persistent) flags.maxCost = OPENJEV_DEFAULT_MAX_COST_USD;
  return flags;
}

export const OPENJEV_LICENCE_NOTICE =
  'OpenJev weights are CC BY-NC 4.0 (research and non-commercial use). Commercial use needs a licence from Loop AI: support@loopai.com.';

/** The curl a user can paste once the endpoint is ready. `key` is only ever the caller's own endpoint key. */
export function openJevExampleRequest(endpointUrl, key) {
  const base = String(endpointUrl || '').replace(/\/+$/, '');
  return [
    `curl -s ${base}/v1/systemone \\`,
    `  -H "Authorization: Bearer ${key}" -H "Content-Type: application/json" \\`,
    `  -d '{"model":"openjev","state":"Customer says they were charged twice.","questions":{"route":{"type":"choice","instructions":"Which team should handle this?","criteria":{"billing":null,"shipping":null,"technical":null}}}}'`,
  ].join('\n');
}
