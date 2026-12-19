source /home/faisal/venvs/vllm-rocm-0.28.0/bin/activate && \
env \
-u ROCP_TOOL_ATTACH \
-u LD_PRELOAD \
-u HSA_DISABLE_CACHE \
-u PYTORCH_ALLOC_CONF \
-u PYTORCH_CUDA_ALLOC_CONF \
-u VLLM_ROCM_TUNABLEOP_EXPLICIT_LOAD \
-u VLLM_ROCM_TUNABLEOP_EXPLICIT_FILE_PATTERN \
PYTHONPATH=/home/faisal/vllm-0.28.0-Qwen3.8-27B-20260910 \
VLLM_TARGET_DEVICE=rocm \
PYTORCH_ROCM_ARCH=gfx1030 \
HSA_OVERRIDE_GFX_VERSION=10.3.0 \
ROCR_VISIBLE_DEVICES=0,1,2,3 \
HIP_FORCE_DEV_KERNARG=1 \
TORCH_BLAS_PREFER_HIPBLASLT=0 \
PYTORCH_TUNABLEOP_ENABLED=1 \
PYTORCH_TUNABLEOP_TUNING=0 \
PYTORCH_TUNABLEOP_RECORD_UNTUNED=0 \
PYTORCH_TUNABLEOP_HIPBLASLT_ENABLED=0 \
PYTORCH_TUNABLEOP_ROCBLAS_ENABLED=1 \
PYTORCH_TUNABLEOP_FILENAME=/home/faisal/vllm_splitkv_real_64k_20260907_113722/tuning/results%d.csv \
VLLM_ROCM_USE_SKINNY_GEMM=1 \
VLLM_ROCM_EXPERIMENTAL_GFX1030_CUSTOM_AR=1 \
VLLM_ROCM_EXPERIMENTAL_GFX1030_WIDE_UA=1 \
VLLM_USE_TRITON_AWQ=1 \
VLLM_USE_DEEP_GEMM=0 \
VLLM_USE_FLASHINFER_SAMPLER=0 \
VLLM_USE_AOT_COMPILE=0 \
VLLM_USE_MEGA_AOT_ARTIFACT=0 \
VLLM_FORCE_AOT_LOAD=0 \
VLLM_TRITON_FORCE_FIRST_CONFIG=1 \
FLASH_ATTENTION_TRITON_AMD_ENABLE=TRUE \
OMP_NUM_THREADS=8 \
TOKENIZERS_PARALLELISM=false \
VLLM_WORKER_SHUTDOWN_TIMEOUT_SECONDS=30 \
TORCHINDUCTOR_BUNDLE_TRITON_INTO_FX_GRAPH_CACHE=0 \
TORCHINDUCTOR_CACHE_DIR=/home/faisal/.cache/vserve/instance-1/torchinductor \
TRITON_CACHE_DIR=/home/faisal/.cache/vserve/instance-1/triton \
/home/faisal/venvs/vllm-rocm-0.28.0/bin/vllm \
serve \
/sync/Models/hf/Qwen3.8/Qwen3.8-27B \
--served-model-name linuxai-01/Qwen3.8-27B \
--host 0.0.0.0 \
--port 8000 \
--tensor-parallel-size 4 \
--dtype float16 \
--kv-cache-dtype auto \
--attention-backend TRITON_ATTN \
--gpu-memory-utilization 0.92 \
--max-model-len 262144 \
--max-num-batched-tokens 8192 \
--max-num-seqs 1 \
--enable-chunked-prefill \
--enable-prefix-caching \
--skip-mm-profiling \
--shutdown-timeout 60 \
--override-generation-config '{"max_new_tokens":8192}' \
--generation-config auto \
--enable-auto-tool-choice \
--tool-call-parser qwen3_coder \
--reasoning-parser qwen3 \
--chat-template /sync/Models/hf/Qwen3.8/Qwen3.8-27B/chat_template.jinja \
--default-chat-template-kwargs '{"preserve_thinking":true}' \
--language-model-only \
--limit-mm-per-prompt.image 0 \
--limit-mm-per-prompt.video 0 \
--compilation-config '{"cudagraph_capture_sizes":[1,2,4,8,16,32]}'
