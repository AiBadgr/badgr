/**
 * End-to-end encryption utilities for AI Badgr (TypeScript/JavaScript)
 * 
 * Provides AES-256-GCM encryption for client-side data protection.
 * This ensures that:
 * - Platform operators cannot see user data
 * - GPU workers cannot see user data
 * - Infrastructure providers cannot see user data
 * 
 * Usage:
 *   import { generateKey, encryptMessage, decryptMessage } from './encryption';
 *   
 *   // Generate key
 *   const key = generateKey();
 *   
 *   // Encrypt
 *   const encrypted = await encryptMessage("Hello, world!", key);
 *   
 *   // Decrypt
 *   const plaintext = await decryptMessage(encrypted, key);
 */

/**
 * Generate a secure 256-bit encryption key.
 * 
 * @returns Base64-encoded 32-byte key suitable for AES-256
 */
export function generateKey(): string {
  // Generate 32 random bytes (256 bits)
  const keyBytes = new Uint8Array(32);
  crypto.getRandomValues(keyBytes);
  
  // Convert to base64
  return btoa(String.fromCharCode(...keyBytes));
}

/**
 * Encrypt a message using AES-256-GCM.
 * 
 * @param plaintext - The message to encrypt
 * @param key - Base64-encoded 32-byte encryption key
 * @returns Base64-encoded encrypted message (iv || ciphertext || tag)
 * @throws Error if encryption fails
 */
export async function encryptMessage(plaintext: string, key: string): Promise<string> {
  try {
    // Decode the key
    const keyBytes = base64ToBytes(key);
    
    // Validate key length (must be 32 bytes for AES-256)
    if (keyBytes.length !== 32) {
      throw new Error('Key must be 32 bytes (256 bits)');
    }
    
    // Generate a random 96-bit IV (12 bytes)
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    
    // Import the key
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      keyBytes,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );
    
    // Encrypt the plaintext
    const encoder = new TextEncoder();
    const plaintextBytes = encoder.encode(plaintext);
    
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv },
      cryptoKey,
      plaintextBytes
    );
    
    // Combine iv + ciphertext (ciphertext already includes auth tag)
    const encrypted = new Uint8Array(12 + ciphertext.byteLength);
    encrypted.set(iv, 0);
    encrypted.set(new Uint8Array(ciphertext), 12);
    
    // Return base64-encoded result
    return bytesToBase64(encrypted);
    
  } catch (error) {
    throw new Error(`Encryption failed: ${error}`);
  }
}

/**
 * Decrypt a message using AES-256-GCM.
 * 
 * @param encrypted - Base64-encoded encrypted message (iv || ciphertext || tag)
 * @param key - Base64-encoded 32-byte encryption key
 * @returns Decrypted plaintext message
 * @throws Error if decryption fails (wrong key, tampered data, etc.)
 */
export async function decryptMessage(encrypted: string, key: string): Promise<string> {
  try {
    // Decode the key
    const keyBytes = base64ToBytes(key);
    
    // Validate key length
    if (keyBytes.length !== 32) {
      throw new Error('Key must be 32 bytes (256 bits)');
    }
    
    // Decode encrypted message
    const encryptedBytes = base64ToBytes(encrypted);
    
    // Extract IV (first 12 bytes) and ciphertext
    const iv = encryptedBytes.slice(0, 12);
    const ciphertext = encryptedBytes.slice(12);
    
    // Import the key
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      keyBytes,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    
    // Decrypt and verify authentication tag
    const plaintextBytes = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv },
      cryptoKey,
      ciphertext
    );
    
    // Convert to string
    const decoder = new TextDecoder();
    return decoder.decode(plaintextBytes);
    
  } catch (error) {
    throw new Error(`Decryption failed: ${error}`);
  }
}

/**
 * Check if a message appears to be encrypted.
 * 
 * @param message - The message to check
 * @returns True if message appears to be base64-encoded encrypted data
 */
export function isEncrypted(message: string): boolean {
  try {
    // Try to decode as base64
    const decoded = base64ToBytes(message);
    
    // Encrypted messages should be at least IV (12) + min ciphertext (1) + tag (16) = 29 bytes
    if (decoded.length < 29) {
      return false;
    }
    
    // Should be valid base64
    return bytesToBase64(decoded) === message;
    
  } catch (error) {
    // base64 decode failed
    return false;
  }
}

/**
 * Validate that a key is properly formatted for AES-256.
 * 
 * @param key - Base64-encoded key to validate
 * @returns True if key is valid
 */
export function validateKey(key: string): boolean {
  try {
    const keyBytes = base64ToBytes(key);
    return keyBytes.length === 32;
  } catch (error) {
    // base64 decode failed or invalid key
    return false;
  }
}

/**
 * Helper: Convert base64 string to Uint8Array
 */
function base64ToBytes(base64: string): Uint8Array {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

/**
 * Helper: Convert Uint8Array to base64 string
 */
function bytesToBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}
