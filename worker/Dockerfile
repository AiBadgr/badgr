# AI Badgr Worker - User-Friendly Docker Image
# 
# This worker connects your GPU to the AI Badgr network
# Works on: NVIDIA GPUs (CUDA), CPUs, Apple Silicon (arm64, CPU)
# AMD GPUs are not supported: this image installs the CUDA build of PyTorch,
# so on AMD hardware the worker falls back to CPU.
# Published for linux/amd64 and linux/arm64 by the publish-docker-images CI
# workflow (scripts/ci/publish_docker_image.sh aibadgr-worker).
#
# Common issues and solutions:
# - "Connection refused": Check API_BASE_URL is set to https://aibadgr.com/api
# - "Worker already registered": Use a unique WORKER_ID (your username)
# - "Out of memory": Model too large for your GPU, will automatically fall back to CPU
# - "Can't download model": Check internet connection and firewall settings
#
# For help: https://aibadgr.com/supply or email support@aibadgr.com

FROM python:3.11-slim

# Set environment variables
ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1

# Install Python and dependencies
RUN apt-get update && apt-get install -y \
    python3 \
    python3-pip \
    python3-venv \
    git \
    curl \
    procps \
    && rm -rf /var/lib/apt/lists/*

# Create symlinks for python
RUN ln -sf /usr/bin/python3 /usr/bin/python

# Set working directory
WORKDIR /app

# Copy ONLY requirements.txt first (for better layer caching)
# This layer will be cached unless requirements.txt changes
COPY requirements.txt .

# Install dependencies (this layer will be cached if requirements.txt doesn't change)
# Using --no-cache-dir to reduce image size, but layer will still cache if requirements.txt unchanged
RUN pip install --no-cache-dir -r requirements.txt

# Copy application code LAST (changes most frequently, so this invalidates cache last)
# Since build context is ./worker, we only need to copy agent.py
COPY agent.py ./

# Create a startup script with user-friendly error handling
RUN echo '#!/bin/bash\n\
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"\n\
echo "🚀 AI Badgr Worker Starting..."\n\
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"\n\
echo ""\n\
echo "📋 Configuration:"\n\
echo "   Worker ID: ${WORKER_ID:-NOT SET}"\n\
echo "   API URL: ${API_BASE_URL:-NOT SET}"\n\
echo "   Model: ${MODEL_NAME:-auto}"\n\
echo ""\n\
\n\
# Check required environment variables\n\
if [ -z "$WORKER_ID" ]; then\n\
    echo "❌ ERROR: WORKER_ID not set!"\n\
    echo ""\n\
    echo "Solution: Add -e WORKER_ID=your-username to your docker run command"\n\
    echo "Example: docker run -e WORKER_ID=myusername ..."\n\
    echo ""\n\
    exit 1\n\
fi\n\
\n\
if [ -z "$API_BASE_URL" ]; then\n\
    echo "⚠️  WARNING: API_BASE_URL not set, using default"\n\
    export API_BASE_URL="https://aibadgr.com/api"\n\
fi\n\
\n\
# Check if we can reach the API\n\
echo "🔍 Checking connection to API..."\n\
if ! curl -f -s -o /dev/null -w "" --connect-timeout 10 "${API_BASE_URL}/health" 2>/dev/null; then\n\
    echo "⚠️  WARNING: Cannot reach API at ${API_BASE_URL}"\n\
    echo "   This might be normal if the API is temporarily down"\n\
    echo "   The worker will retry automatically"\n\
    echo ""\n\
fi\n\
\n\
echo "✅ Configuration looks good!"\n\
echo ""\n\
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"\n\
echo ""\n\
\n\
# Run the worker with helpful error handling\n\
python agent.py 2>&1 | while IFS= read -r line; do\n\
    echo "$line"\n\
    # Detect common errors and provide helpful hints\n\
    if echo "$line" | grep -q "Connection refused"; then\n\
        echo ""\n\
        echo "💡 TIP: Connection refused usually means:"\n\
        echo "   1. Wrong API_BASE_URL (should be https://aibadgr.com/api)"\n\
        echo "   2. Firewall blocking outbound connections"\n\
        echo "   3. API server is temporarily down"\n\
        echo ""\n\
    elif echo "$line" | grep -q "CUDA out of memory"; then\n\
        echo ""\n\
        echo "💡 TIP: Out of memory - trying CPU fallback..."\n\
        echo "   Your GPU doesnt have enough memory for this model"\n\
        echo "   The worker will automatically use CPU instead"\n\
        echo ""\n\
    elif echo "$line" | grep -q "Already registered"; then\n\
        echo ""\n\
        echo "💡 TIP: Worker ID already in use"\n\
        echo "   Each worker needs a unique WORKER_ID"\n\
        echo "   Either use a different ID or stop the other worker"\n\
        echo ""\n\
    fi\n\
done\n\
' > /app/start.sh && chmod +x /app/start.sh

# Set default environment variables with user-friendly defaults
ENV WORKER_ID=""
ENV API_BASE_URL="https://aibadgr.com/api"
ENV MODEL_NAME="auto"
ENV POLL_INTERVAL="5"
ENV HEARTBEAT_INTERVAL="30"

# Health check to verify worker is running
HEALTHCHECK --interval=60s --timeout=10s --start-period=30s --retries=3 \
    CMD pgrep -f "python.*agent.py" > /dev/null || exit 1

# Run the worker with our user-friendly startup script
ENTRYPOINT ["/app/start.sh"]
