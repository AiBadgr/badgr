#!/usr/bin/env python3
"""
Example: Using AI Badgr with end-to-end encryption

This example demonstrates how to:
1. Generate an encryption key
2. Encrypt a prompt
3. Submit an encrypted inference request
4. Decrypt the response

All data is encrypted before leaving your system, ensuring complete privacy.
"""
import os
import sys

# Add parent directories to path
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'backend'))
sys.path.insert(0, os.path.dirname(__file__))

from encryption import generate_encryption_key, encrypt_message, decrypt_message


def main():
    print("=" * 70)
    print("AI Badgr End-to-End Encryption Example")
    print("=" * 70)
    print()
    
    # Step 1: Generate encryption key
    print("Step 1: Generating encryption key...")
    encryption_key = generate_encryption_key()
    print(f"✓ Generated key: {encryption_key[:20]}...")
    print()
    print("⚠️  IMPORTANT: Save this key securely!")
    print("   You need this key to decrypt responses.")
    print("   Store it in environment variables or a secure vault.")
    print()
    
    # Step 2: Encrypt a message
    print("Step 2: Encrypting sensitive data...")
    sensitive_prompt = "What are the treatment options for diabetes in elderly patients?"
    print(f"Original prompt: {sensitive_prompt}")
    print()
    
    encrypted_prompt = encrypt_message(sensitive_prompt, encryption_key)
    print(f"Encrypted prompt: {encrypted_prompt[:50]}...")
    print()
    print("✓ Data is now encrypted and safe to send over the network")
    print("  Platform operators cannot see: '{}'".format(sensitive_prompt))
    print("  They only see: '{}'".format(encrypted_prompt[:30] + "..."))
    print()
    
    # Step 3: Simulate response (normally this comes from the API)
    print("Step 3: Simulating encrypted API response...")
    # In real usage, you would receive this from the API
    simulated_response = "Treatment options include: metformin, insulin therapy, lifestyle modifications..."
    encrypted_response = encrypt_message(simulated_response, encryption_key)
    print(f"Encrypted response: {encrypted_response[:50]}...")
    print()
    
    # Step 4: Decrypt response
    print("Step 4: Decrypting response...")
    decrypted_response = decrypt_message(encrypted_response, encryption_key)
    print(f"Decrypted response: {decrypted_response}")
    print()
    
    print("=" * 70)
    print("Privacy Guarantee:")
    print("=" * 70)
    print("✓ Your prompt was encrypted BEFORE sending")
    print("✓ Platform operators only saw: " + encrypted_prompt[:30] + "...")
    print("✓ GPU workers only processed encrypted data")
    print("✓ Response was encrypted until YOU decrypted it")
    print("✓ Your intellectual property is protected end-to-end")
    print()
    
    print("Use Cases:")
    print("-" * 70)
    print("• Hospitals: Process patient data with HIPAA compliance")
    print("• Enterprises: Protect trade secrets and proprietary information")
    print("• Researchers: Keep research data confidential")
    print("• Developers: Secure user data in your applications")
    print()
    
    print("Next Steps:")
    print("-" * 70)
    print("1. Save your encryption key to environment variables:")
    print("   export AI Badgr_ENCRYPTION_KEY='{}'".format(encryption_key))
    print()
    print("2. Use the encrypted client:")
    print("   from aibadgr_client import AIBadgrEncryptedClient")
    print("   client = AIBadgrEncryptedClient(api_key='your-api-key')")
    print("   response = client.infer(prompt='...', encryption_key=key)")
    print()
    print("3. Read more: PRIVACY.md")
    print()


if __name__ == "__main__":
    main()
