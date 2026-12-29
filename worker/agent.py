"""
Worker Agent for AI Badgr Inference Platform.

This script:
1. Registers with the control plane on startup
2. Subscribes to Redis pub/sub for instant job notifications (no polling delay)
3. Runs inference and submits results
"""
import json
import os
import sys
import time
import uuid
import requests
import redis
from pathlib import Path
from typing import Optional
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry
from dotenv import load_dotenv

# Load environment variables
load_dotenv()

# Configuration
WORKER_ID = os.getenv("WORKER_ID", str(uuid.uuid4()))
API_BASE_URL = os.getenv("API_BASE_URL", "http://localhost:8000")
REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379/0")
HEARTBEAT_INTERVAL = int(os.getenv("HEARTBEAT_INTERVAL", "30"))  # seconds

# Validate API_BASE_URL - warn if using incorrect domain
if "gpu.ai" in API_BASE_URL:
    print(f"⚠️  WARNING: API_BASE_URL contains 'gpu.ai' - did you mean 'aibadgr.com'?")
    print(f"   Current: {API_BASE_URL}")
    print(f"   Expected: {API_BASE_URL.replace('gpu.ai', 'aibadgr.com')}")

# Note: POLL_INTERVAL no longer used - workers use pub/sub for instant notifications

# GPU info (will be populated on startup)
GPU_INFO = os.getenv("GPU_INFO", "Unknown GPU")

# Model configuration
# If MODEL_NAME is "dummy", "auto", or not set, it will be auto-selected based on GPU
MODEL_NAME = os.getenv("MODEL_NAME", "auto")  # "auto" = auto-select based on GPU, "dummy" = no model, or specific model name

# HTTP Session with connection pooling and retry logic
_session = None


def get_http_session() -> requests.Session:
    """
    Get or create a persistent HTTP session with connection pooling and retry logic.
    
    This helps prevent connection timeout errors by:
    - Reusing connections via connection pooling
    - Automatically retrying on connection failures
    - Using exponential backoff for retries
    """
    global _session
    if _session is None:
        _session = requests.Session()
        token_file = os.environ.get("BADGR_WORKER_TOKEN_FILE")
        if token_file:
            _session.headers["X-Badgr-Worker-Token"] = Path(token_file).read_text().strip()
        
        # Configure retry strategy
        # Retry on connection errors, read timeouts, and specific HTTP status codes
        retry_strategy = Retry(
            total=5,  # Increased from 3 to 5 retries
            backoff_factor=2,  # Increased from 1 to 2 (wait 2s, 4s, 8s, 16s, 32s between retries)
            status_forcelist=[429, 500, 502, 503, 504],  # Retry on these HTTP status codes
            allowed_methods=["GET", "POST"],  # Retry on these methods
            raise_on_status=False,  # Don't raise exception, let caller handle
        )
        
        # Configure HTTP adapter with connection pooling
        adapter = HTTPAdapter(
            max_retries=retry_strategy,
            pool_connections=10,  # Number of connection pools to cache
            pool_maxsize=20,  # Maximum number of connections to save in the pool
        )
        
        # Mount adapter for both http and https
        _session.mount("http://", adapter)
        _session.mount("https://", adapter)
    
    return _session


def get_gpu_info() -> str:
    """Get GPU information from the system."""
    try:
        import torch
        if torch.cuda.is_available():
            gpu_name = torch.cuda.get_device_name(0)
            gpu_memory = torch.cuda.get_device_properties(0).total_memory / (1024**3)
            return f"{gpu_name} ({gpu_memory:.1f}GB)"
        else:
            return "No CUDA GPU available"
    except ImportError:
        return GPU_INFO


def get_gpu_memory_gb() -> float:
    """Get GPU memory in GB. Returns 0 if GPU not available."""
    try:
        import torch
        if torch.cuda.is_available():
            return torch.cuda.get_device_properties(0).total_memory / (1024**3)
        return 0.0
    except:
        return 0.0


def auto_select_model_by_gpu() -> str:
    """
    Auto-select model based on GPU memory.
    Returns Hugging Face model name.
    
    - 16GB+ GPU → Llama 3.1 8B (Premium tier, $0.60/$1.20)
    - 10-16GB GPU → Mistral 7B (Standard tier, $0.30/$0.60)
    - 6-10GB GPU → Ministral 3B (Budget tier, $0.10/$0.15) NEW!
    - <6GB GPU → Phi-3.5 Mini (Basic tier, $0.15/$0.20)
    - No GPU → Phi-3.5 Mini (Basic tier, CPU mode)
    """
    gpu_memory = get_gpu_memory_gb()
    
    if gpu_memory >= 16:
        return "meta-llama/Llama-3.1-8B-Instruct"  # Premium tier
    elif gpu_memory >= 10:
        return "mistralai/Mistral-7B-Instruct-v0.3"  # Standard tier
    elif gpu_memory >= 6:
        return "mistralai/Ministral-3B-Instruct"  # Budget tier (NEW - Dec 2025)
    else:
        return "microsoft/Phi-3.5-mini-instruct"  # Basic tier


def log(message: str):
    """Simple logging function."""
    timestamp = time.strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{timestamp}] [Worker {WORKER_ID[:8]}] {message}")


# Model loading (lazy initialization)
_model = None
_tokenizer = None


def load_model():
    """Load the LLM model (called once at startup if not dummy mode)."""
    global _model, _tokenizer
    
    if MODEL_NAME == "dummy":
        log("Running in dummy mode - no model loaded")
        return
    
    log(f"Loading model: {MODEL_NAME}")
    log("This may take several minutes on first run (downloading model files)...")
    
    try:
        from transformers import AutoModelForCausalLM, AutoTokenizer
        import torch
        
        log("Transformers library loaded, detecting device...")
        
        # Detect device (GPU or CPU)
        if torch.cuda.is_available():
            device = "cuda"
            log("Using GPU (CUDA available)")
            # Try to use 4-bit quantization for GPU (optional, saves memory)
            try:
                from transformers import BitsAndBytesConfig
                log("Loading tokenizer...")
                _tokenizer = AutoTokenizer.from_pretrained(MODEL_NAME)
                log("Loading model with 4-bit quantization...")
                quantization_config = BitsAndBytesConfig(
                    load_in_4bit=True,
                    bnb_4bit_compute_dtype=torch.float16,
                    bnb_4bit_use_double_quant=True,
                    bnb_4bit_quant_type="nf4",
                )
                _model = AutoModelForCausalLM.from_pretrained(
                    MODEL_NAME,
                    quantization_config=quantization_config,
                    device_map="auto",
                    trust_remote_code=True,
                )
            except ImportError:
                # bitsandbytes not available, load normally
                log("bitsandbytes not available, loading without quantization")
                log("Loading tokenizer...")
                _tokenizer = AutoTokenizer.from_pretrained(MODEL_NAME)
                log("Loading model (this may take several minutes)...")
                _model = AutoModelForCausalLM.from_pretrained(
                    MODEL_NAME,
                    device_map="auto",
                    trust_remote_code=True,
                )
        else:
            # CPU-only mode
            device = "cpu"
            log("Using CPU (no GPU available)")
            log("Loading tokenizer...")
            _tokenizer = AutoTokenizer.from_pretrained(MODEL_NAME)
            log("Loading model to CPU (this may take several minutes)...")
            _model = AutoModelForCausalLM.from_pretrained(
                MODEL_NAME,
                device_map="cpu",
                trust_remote_code=True,
            )
            # Move model to CPU explicitly
            _model = _model.to("cpu")
        
        log(f"Model loaded successfully: {MODEL_NAME} on {device}")
        
    except Exception as e:
        # Never fall back to dummy mode: an echoed prompt would be submitted as a successful paid job.
        log(f"Error loading model: {e}")
        raise


def run_model(prompt: str, max_tokens: int = 256, temperature: Optional[float] = None, top_p: Optional[float] = None) -> str:
    """
    Run inference on the prompt using the loaded model.
    
    For dummy mode, returns 'echo: ' + prompt.
    For real mode, generates text using the LLM.
    
    Args:
        prompt: The prompt to generate from
        max_tokens: Maximum tokens to generate
        temperature: Temperature parameter (optional, defaults to 0.7)
        top_p: Top-p (nucleus sampling) parameter (optional, defaults to 0.95)
    """
    if MODEL_NAME == "dummy":
        # Dummy mode, only when asked for by name - just echo the prompt
        return f"echo: {prompt}"
    if _model is None:
        raise RuntimeError("No model is loaded")
    
    try:
        import torch
        
        # Tokenize input
        inputs = _tokenizer(prompt, return_tensors="pt").to(_model.device)
        
        # Use provided parameters or defaults
        gen_temperature = temperature if temperature is not None else 0.7
        gen_top_p = top_p if top_p is not None else 0.95
        
        # Generate
        with torch.no_grad():
            outputs = _model.generate(
                **inputs,
                max_new_tokens=max_tokens,
                do_sample=True,
                temperature=gen_temperature,
                top_p=gen_top_p,
                pad_token_id=_tokenizer.eos_token_id,
            )
        
        # Decode output
        generated_text = _tokenizer.decode(outputs[0], skip_special_tokens=True)
        
        # Remove the input prompt from the output
        if generated_text.startswith(prompt):
            generated_text = generated_text[len(prompt):].strip()
        
        return generated_text
        
    except Exception as e:
        log(f"Error during inference: {e}")
        raise


def get_supported_models() -> list:
    """
    Determine which model tiers this worker supports based on MODEL_NAME.
    
    Returns a list of supported tier names.
    """
    model_name_lower = MODEL_NAME.lower()
    
    if "phi" in model_name_lower:
        return ["basic"]
    elif "mistral" in model_name_lower:
        return ["standard"]
    elif "llama" in model_name_lower:
        return ["premium"]
    else:
        return ["basic"]


def register_worker() -> bool:
    """Register this worker with the control plane."""
    try:
        gpu_info = get_gpu_info()
        supported_models = get_supported_models()
        
        # Determine model name for pricing
        model_name = None
        if MODEL_NAME and MODEL_NAME != "dummy" and MODEL_NAME != "auto":
            # Extract short model name from HuggingFace path
            model_lower = MODEL_NAME.lower()
            if "phi-3" in model_lower or "phi3" in model_lower or "phi-3.5" in model_lower:
                model_name = "phi-3-mini"
            elif "ministral" in model_lower and "3b" in model_lower:
                model_name = "ministral-3b"  # NEW: Budget tier
            elif "mistral" in model_lower and "7b" in model_lower:
                model_name = "mistral-7b"
            elif "llama" in model_lower and ("3" in model_lower or "3.1" in model_lower or "8b" in model_lower):
                model_name = "llama-3-8b-instruct"
        
        payload = {
            "worker_id": WORKER_ID,
            "gpu_info": gpu_info,
            "supported_models": supported_models,
        }
        if model_name:
            payload["model_name"] = model_name
        
        session = get_http_session()
        # Use tuple for timeout: (connect_timeout, read_timeout)
        # This allows separate control over connection and read timeouts
        response = session.post(
            f"{API_BASE_URL}/worker/register",
            json=payload,
            timeout=(10, 60),  # 10s connection timeout, 60s read timeout
        )
        
        if response.status_code == 200:
            log(f"Registered successfully with GPU: {gpu_info}, supporting tiers: {supported_models}")
            return True
        else:
            # Try to extract error message from response
            error_detail = "Unknown error"
            try:
                error_data = response.json()
                if "detail" in error_data:
                    error_detail = error_data["detail"]
                elif "message" in error_data:
                    error_detail = error_data["message"]
            except:
                error_detail = response.text[:200] if response.text else "No error details"
            
            log(f"Registration failed: {response.status_code} - {error_detail}")
            if response.status_code == 503:
                log("ERROR: Backend cannot connect to Redis. Please check Redis is running and accessible.")
            elif response.status_code == 500:
                log("ERROR: Backend internal error. Check backend logs for details.")
            return False
            
    except Exception as e:
        log(f"Error registering worker: {e}")
        return False


def connect_dir() -> Path:
    return Path(os.environ.get("BADGR_CONNECT_DIR") or Path.home() / ".badgr" / "connect")


def admission_blocked() -> bool:
    return (connect_dir() / "admission.block").exists()


def write_connect_state(job_id: Optional[str] = None) -> None:
    # Legacy workers can still run without a Connect directory. A read-only
    # mount supports admission protection without publishing local status.
    if not WORKER_ID or any(not (c.isascii() and (c.isalnum() or c in "_-")) for c in WORKER_ID):
        return
    directory = Path(os.environ.get("BADGR_WORKER_STATUS_DIR") or connect_dir())
    pending = directory / f".supplier-{WORKER_ID}.{os.getpid()}.tmp"
    try:
        pending.write_text(json.dumps({
            "worker_id": WORKER_ID,
            "updated": time.time(),
            "job_id": job_id,
        }), encoding="utf-8")
        pending.replace(directory / f"supplier-{WORKER_ID}.json")
    except OSError:
        pass


def send_heartbeat(paused: bool = False) -> bool:
    """Send heartbeat to the control plane."""
    try:
        session = get_http_session()
        # Use tuple for timeout: (connect_timeout, read_timeout)
        response = session.post(
            f"{API_BASE_URL}/worker/heartbeat",
            json={"worker_id": WORKER_ID, "paused_by_device_protection": paused},
            timeout=(10, 30),  # 10s connection timeout, 30s read timeout
        )
        if response.status_code == 200:
            return True
        elif response.status_code == 404:
            # Worker not found - try to re-register
            log("Worker not found during heartbeat, attempting to re-register...")
            return register_worker()
        else:
            log(f"Error sending heartbeat: {response.status_code}")
            return False
    except requests.exceptions.ConnectTimeout as e:
        log(f"Connection timeout sending heartbeat to {API_BASE_URL}: {e}")
        log("Check if backend server is running and network is accessible")
        return False
    except requests.exceptions.ReadTimeout as e:
        log(f"Read timeout sending heartbeat to {API_BASE_URL}: {e}")
        log("Backend server may be slow or overloaded")
        return False
    except requests.exceptions.ConnectionError as e:
        log(f"Connection error sending heartbeat to {API_BASE_URL}: {e}")
        log("Cannot connect to backend server - check network connectivity and server status")
        return False
    except Exception as e:
        log(f"Error sending heartbeat: {e}")
        return False


def fetch_job() -> dict:
    """Fetch next available job from the control plane."""
    if admission_blocked():
        return {}
    try:
        session = get_http_session()
        # Use tuple for timeout: (connect_timeout, read_timeout)
        response = session.post(
            f"{API_BASE_URL}/worker/fetch-job",
            json={"worker_id": WORKER_ID},
            timeout=(10, 60),  # 10s connection timeout, 60s read timeout
        )
        
        if response.status_code == 200:
            return response.json()
        elif response.status_code == 404:
            # Worker not found - try to re-register
            log("Worker not found in backend, attempting to re-register...")
            if register_worker():
                log("Re-registration successful, retrying job fetch...")
                # Retry once after re-registration
                if admission_blocked():
                    return {}
                retry_response = session.post(
                    f"{API_BASE_URL}/worker/fetch-job",
                    json={"worker_id": WORKER_ID},
                    timeout=(10, 60),
                )
                if retry_response.status_code == 200:
                    return retry_response.json()
                else:
                    log(f"Error fetching job after re-registration: {retry_response.status_code}")
                    return {}
            else:
                log("Re-registration failed, will retry on next poll")
                return {}
        else:
            log(f"Error fetching job: {response.status_code} - {response.text[:200] if hasattr(response, 'text') else 'No response text'}")
            return {}
            
    except requests.exceptions.ConnectTimeout as e:
        log(f"Connection timeout fetching job from {API_BASE_URL}: {e}")
        log("Check if backend server is running and network is accessible")
        return {}
    except requests.exceptions.ReadTimeout as e:
        log(f"Read timeout fetching job from {API_BASE_URL}: {e}")
        log("Backend server may be slow or overloaded - this is normal if no jobs are available")
        return {}
    except requests.exceptions.ConnectionError as e:
        log(f"Connection error fetching job from {API_BASE_URL}: {e}")
        log("Cannot connect to backend server - check network connectivity and server status")
        return {}
    except Exception as e:
        log(f"Error fetching job: {e}")
        return {}


def submit_result(job_id: str, result: str, success: bool = True, error: str = None) -> bool:
    """Submit job result to the control plane."""
    try:
        # Determine model name for pricing
        model_name = None
        if MODEL_NAME and MODEL_NAME != "dummy" and MODEL_NAME != "auto":
            # Extract short model name from HuggingFace path
            model_lower = MODEL_NAME.lower()
            if "phi-3" in model_lower or "phi3" in model_lower or "phi-3.5" in model_lower:
                model_name = "phi-3-mini"
            elif "ministral" in model_lower and "3b" in model_lower:
                model_name = "ministral-3b"  # NEW: Budget tier
            elif "mistral" in model_lower and "7b" in model_lower:
                model_name = "mistral-7b"
            elif "llama" in model_lower and ("3" in model_lower or "3.1" in model_lower or "8b" in model_lower):
                model_name = "llama-3-8b-instruct"
        
        payload = {
            "worker_id": WORKER_ID,
            "job_id": job_id,
            "result": result,
            "success": success,
        }
        if model_name:
            payload["model"] = model_name
        if error:
            payload["error"] = error
        
        session = get_http_session()
        # Use tuple for timeout: (connect_timeout, read_timeout)
        response = session.post(
            f"{API_BASE_URL}/worker/submit-result",
            json=payload,
            timeout=(10, 60),  # 10s connection timeout, 60s read timeout
        )
        
        if response.status_code == 200:
            return True
        else:
            log(f"Error submitting result: {response.status_code} - {response.text}")
            return False
            
    except requests.exceptions.ConnectTimeout as e:
        log(f"Connection timeout submitting result to {API_BASE_URL}: {e}")
        log("Check if backend server is running and network is accessible")
        return False
    except requests.exceptions.ReadTimeout as e:
        log(f"Read timeout submitting result to {API_BASE_URL}: {e}")
        log("Backend server may be slow or overloaded")
        return False
    except requests.exceptions.ConnectionError as e:
        log(f"Connection error submitting result to {API_BASE_URL}: {e}")
        log("Cannot connect to backend server - check network connectivity and server status")
        return False
    except Exception as e:
        log(f"Error submitting result: {e}")
        return False


def check_backend_connectivity() -> bool:
    """Check if backend server is reachable."""
    try:
        session = get_http_session()
        # Try a simple GET request to the root or health endpoint
        # Use a short timeout for the connectivity check
        response = session.get(
            f"{API_BASE_URL}/",
            timeout=(5, 10),  # 5s connection, 10s read
        )
        return True
    except requests.exceptions.ConnectTimeout:
        log(f"WARNING: Cannot connect to backend at {API_BASE_URL} (connection timeout)")
        log("This may indicate:")
        log("  - Backend server is not running")
        log("  - Network connectivity issues")
        log("  - Firewall blocking connections")
        log("  - Incorrect API_BASE_URL")
        return False
    except requests.exceptions.ConnectionError as e:
        log(f"WARNING: Cannot connect to backend at {API_BASE_URL}: {e}")
        log("This may indicate:")
        log("  - Backend server is not running")
        log("  - Network connectivity issues")
        log("  - Firewall blocking connections")
        log("  - Incorrect API_BASE_URL")
        return False
    except Exception as e:
        # If we get any response (even 404), the server is reachable
        log(f"Backend connectivity check: {e} (server appears reachable)")
        return True


def run_accepted_job(job_id: str, job: dict) -> None:
    prompt = job["prompt"]
    max_tokens = int(job.get("max_tokens", 256)) if isinstance(job.get("max_tokens"), (str, int)) else 256

    # Read temperature and top_p from job data if present
    temperature = None
    if "temperature" in job:
        try:
            temperature = float(job["temperature"])
        except (ValueError, TypeError):
            pass

    top_p = None
    if "top_p" in job:
        try:
            top_p = float(job["top_p"])
        except (ValueError, TypeError):
            pass

    log(f"Processing job {job_id[:8]}...")
    if temperature is not None:
        log(f"Temperature: {temperature}")
    if top_p is not None:
        log(f"Top-p: {top_p}")

    try:
        result = run_model(prompt, max_tokens, temperature=temperature, top_p=top_p)
        log(f"Generated {len(result)} characters")

        if submit_result(job_id, result):
            log(f"Job {job_id[:8]} completed successfully")
        else:
            log(f"Failed to submit result for job {job_id[:8]}")

    except Exception as e:
        error_msg = str(e)
        log(f"Error processing job {job_id[:8]}: {error_msg}")
        submit_result(job_id, "", success=False, error=error_msg)


def serve_jobs(pubsub) -> None:
    last_heartbeat = 0.0
    last_paused = None
    drain_queue = False
    log("Entering main pub/sub loop (instant job notifications)...")

    while True:
        paused = admission_blocked()
        current_time = time.time()
        if paused != last_paused or current_time - last_heartbeat >= HEARTBEAT_INTERVAL:
            if send_heartbeat(paused):
                last_heartbeat = current_time
                last_paused = paused
                write_connect_state()

        # Notifications received during pressure may correspond to queued
        # jobs after recovery. Drain through the same fetch endpoint.
        if paused or last_paused is True:
            drain_queue = True
            if pubsub is None:
                time.sleep(3)
            else:
                pubsub.get_message(timeout=1.0)
            continue
        if pubsub is not None and not drain_queue:
            message = pubsub.get_message(timeout=1.0)
            if not message or message["type"] != "message":
                continue

        job = fetch_job()
        job_id = job.get("job_id")
        if not job_id:
            drain_queue = admission_blocked()
            if pubsub is None:
                time.sleep(3)
            continue
        write_connect_state(job_id)
        try:
            run_accepted_job(job_id, job)
        finally:
            write_connect_state()


def main():
    """Main worker loop with Redis pub/sub for instant job notifications."""
    log("Starting worker agent...")
    log(f"API Base URL: {API_BASE_URL}")
    log(f"Redis URL: {REDIS_URL}")
    log(f"Worker ID: {WORKER_ID}")
    
    # Validate API URL
    if "gpu.ai" in API_BASE_URL:
        log("⚠️  WARNING: API_BASE_URL contains 'gpu.ai' - this is likely incorrect!")
        log(f"   Current URL: {API_BASE_URL}")
        log(f"   Correct URL should be: {API_BASE_URL.replace('gpu.ai', 'aibadgr.com')}")
        log("   Please set API_BASE_URL=https://aibadgr.com/api")
    
    # Check backend connectivity before proceeding
    log("Checking backend connectivity...")
    if not check_backend_connectivity():
        log("WARNING: Backend connectivity check failed, but continuing anyway...")
        log("Worker will attempt to register and may show connection errors")
        log(f"Verify the backend is accessible at: {API_BASE_URL}")
    else:
        log("Backend connectivity check passed")
    
    # Auto-select model based on GPU if MODEL_NAME is "auto" or not set
    # If MODEL_NAME is "dummy", keep it as dummy (for testing)
    global MODEL_NAME
    if MODEL_NAME == "dummy":
        log("Running in dummy mode (no model will be loaded)")
    elif not MODEL_NAME or MODEL_NAME == "auto":
        selected_model = auto_select_model_by_gpu()
        gpu_memory = get_gpu_memory_gb()
        if gpu_memory > 0:
            log(f"Auto-selected model based on GPU ({gpu_memory:.1f}GB): {selected_model}")
        else:
            log(f"Auto-selected model (no GPU detected, using CPU): {selected_model}")
        MODEL_NAME = selected_model
    else:
        log(f"Using specified model: {MODEL_NAME}")
    
    # Register with control plane FIRST (before model loading)
    # This ensures the worker shows up in the dashboard even if model loading takes time
    log("Registering with control plane...")
    max_retries = 5
    retry_delay = 5
    
    for i in range(max_retries):
        if register_worker():
            log("Successfully registered with control plane")
            break
        log(f"Retrying registration in {retry_delay} seconds... ({i+1}/{max_retries})")
        time.sleep(retry_delay)
    else:
        log("Failed to register after maximum retries. Exiting.")
        sys.exit(1)
    
    # Load model (if not dummy mode) - after registration so worker is visible
    log("Starting model loading...")
    try:
        load_model()
    except Exception:
        log("This device cannot run the model, so it will not take any jobs. Exiting.")
        sys.exit(1)
    
    if os.environ.get("BADGR_WORKER_TOKEN_FILE"):
        serve_jobs(None)
        return

    # Connect to Redis for pub/sub
    try:
        redis_client = redis.from_url(REDIS_URL, decode_responses=True)
        redis_client.ping()
        log("Connected to Redis successfully")
    except Exception as e:
        log(f"Failed to connect to Redis: {e}")
        log("Exiting...")
        sys.exit(1)
    
    # Determine which tiers this worker supports
    supported_models = get_supported_models()
    log(f"Worker supports tiers: {supported_models}")
    
    # Subscribe to job notifications for supported tiers
    pubsub = redis_client.pubsub()
    for tier in supported_models:
        channel = f"jobs:new:{tier}"
        pubsub.subscribe(channel)
        log(f"Subscribed to channel: {channel}")
    
    try:
        serve_jobs(pubsub)
    except KeyboardInterrupt:
        log("Shutting down worker agent...")
        pubsub.unsubscribe()
        pubsub.close()
        sys.exit(0)


if __name__ == "__main__":
    main()
