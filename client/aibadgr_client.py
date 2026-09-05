"""
Python client library for AI Badgr with end-to-end encryption.

This client automatically encrypts prompts before sending to the API
and decrypts responses when received, ensuring complete data privacy.

Usage:
    from aibadgr_client import AIBadgrEncryptedClient

    client = AIBadgrEncryptedClient(api_key="your-api-key")
    
    # Generate and save encryption key
    key = client.generate_key()
    
    # Make encrypted inference
    response = client.infer(
        prompt="What is AI?",
        encryption_key=key,
        max_tokens=256,
        tier="basic"
    )
    
    print(response["result"])  # Automatically decrypted
"""
import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'backend'))

import requests
import time
from typing import Optional, Dict, Any
from encryption import (
    generate_encryption_key,
    encrypt_message,
    decrypt_message,
    validate_encryption_key
)


class AIBadgrEncryptedClient:
    """Client for AI Badgr API with end-to-end encryption support."""
    
    def __init__(self, api_key: str, base_url: str = "https://aibadgr.com"):
        """
        Initialize the encrypted client.
        
        Args:
            api_key: Your AI Badgr API key
            base_url: API base URL (default: https://aibadgr.com)
        """
        self.api_key = api_key
        self.base_url = base_url.rstrip('/')
        self.session = requests.Session()
        self.session.headers.update({
            'x-api-key': api_key,
            'Content-Type': 'application/json'
        })
    
    def generate_key(self) -> str:
        """
        Generate a new encryption key.
        
        Store this key securely! You'll need it to decrypt responses.
        
        Returns:
            Base64-encoded 256-bit encryption key
        """
        return generate_encryption_key()
    
    def infer(
        self,
        prompt: str,
        encryption_key: str,
        max_tokens: int = 256,
        tier: str = "basic",
        timeout: int = 300
    ) -> Dict[str, Any]:
        """
        Submit an encrypted inference request and wait for result.
        
        The prompt is encrypted before sending, and the response is
        automatically decrypted before returning.
        
        Args:
            prompt: Your prompt (will be encrypted)
            encryption_key: Your encryption key
            max_tokens: Maximum tokens to generate
            tier: Model tier ("basic", "standard", or "premium")
            timeout: Maximum seconds to wait for result
            
        Returns:
            Dictionary with:
                - result: Decrypted AI response
                - job_id: Job ID
                - status: Job status
                
        Raises:
            ValueError: If encryption key is invalid
            requests.HTTPError: If API request fails
            TimeoutError: If result not ready within timeout
        """
        # Validate encryption key
        if not validate_encryption_key(encryption_key):
            raise ValueError("Invalid encryption key. Must be 32-byte base64-encoded string.")
        
        # Encrypt the prompt
        encrypted_prompt = encrypt_message(prompt, encryption_key)
        
        # Submit inference request with encrypted prompt
        response = self.session.post(
            f"{self.base_url}/infer",
            json={
                "prompt": encrypted_prompt,
                "max_tokens": max_tokens,
                "tier": tier
            },
            headers={"X-Encryption": "aes-256-gcm"}  # Signal encryption mode
        )
        response.raise_for_status()
        
        result = response.json()
        job_id = result["job_id"]
        
        # Poll for result
        start_time = time.time()
        while True:
            if time.time() - start_time > timeout:
                raise TimeoutError(f"Job {job_id} did not complete within {timeout} seconds")
            
            # Get job result
            result_response = self.session.get(f"{self.base_url}/result/{job_id}")
            result_response.raise_for_status()
            
            result_data = result_response.json()
            status = result_data["status"]
            
            if status == "completed":
                # Decrypt the result
                encrypted_result = result_data["result"]
                decrypted_result = decrypt_message(encrypted_result, encryption_key)
                
                return {
                    "result": decrypted_result,
                    "job_id": job_id,
                    "status": status
                }
            elif status == "failed":
                error = result_data.get("error", "Unknown error")
                raise RuntimeError(f"Job {job_id} failed: {error}")
            
            # Wait before polling again
            time.sleep(2)
    
    def infer_openai_compatible(
        self,
        messages: list,
        encryption_key: str,
        model: str = "gpt-3.5-turbo",
        max_tokens: int = 256
    ) -> Dict[str, Any]:
        """
        OpenAI-compatible chat completions with encryption.
        
        Args:
            messages: List of message dicts with 'role' and 'content'
            encryption_key: Your encryption key
            model: Model name (maps to AI Badgr tier)
            max_tokens: Maximum tokens to generate
            
        Returns:
            OpenAI-compatible response with decrypted content
        """
        # Validate encryption key
        if not validate_encryption_key(encryption_key):
            raise ValueError("Invalid encryption key")
        
        # Encrypt all message contents
        encrypted_messages = []
        for msg in messages:
            encrypted_messages.append({
                "role": msg["role"],
                "content": encrypt_message(msg["content"], encryption_key)
            })
        
        # Submit request
        response = self.session.post(
            f"{self.base_url}/v1/chat/completions",
            json={
                "model": model,
                "messages": encrypted_messages,
                "max_tokens": max_tokens
            },
            headers={"X-Encryption": "aes-256-gcm"}
        )
        response.raise_for_status()
        
        result = response.json()
        
        # Decrypt response
        encrypted_content = result["choices"][0]["message"]["content"]
        decrypted_content = decrypt_message(encrypted_content, encryption_key)
        
        # Update response with decrypted content
        result["choices"][0]["message"]["content"] = decrypted_content
        
        return result
    
    def validate_key(self, encryption_key: str) -> bool:
        """
        Validate an encryption key.
        
        Args:
            encryption_key: Key to validate
            
        Returns:
            True if key is valid
        """
        return validate_encryption_key(encryption_key)


# Example usage
if __name__ == "__main__":
    import os
    
    # Get API key from environment (supports both new and legacy variable names)
    api_key = os.getenv("AIBADGR_API_KEY") or os.getenv("GPUAI_API_KEY", "your-api-key")
    
    # Initialize client
    client = AIBadgrEncryptedClient(api_key=api_key)
    
    # Generate encryption key
    encryption_key = client.generate_key()
    print(f"Generated encryption key: {encryption_key}")
    print("\n⚠️  IMPORTANT: Save this key securely! You cannot decrypt responses without it.\n")
    
    # Make encrypted inference request
    print("Submitting encrypted inference request...")
    response = client.infer(
        prompt="What is the capital of France?",
        encryption_key=encryption_key,
        max_tokens=100,
        tier="basic"
    )
    
    print(f"Result: {response['result']}")
    print(f"Job ID: {response['job_id']}")

# Backward compatibility aliases for existing users
GPUAIEncryptedClient = AIBadgrEncryptedClient  # Legacy class name for backward compatibility

__all__ = ['AIBadgrEncryptedClient', 'GPUAIEncryptedClient']
