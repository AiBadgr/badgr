/**
 * TypeScript/JavaScript client library for AI Badgr with end-to-end encryption.
 * 
 * This client automatically encrypts prompts before sending to the API
 * and decrypts responses when received, ensuring complete data privacy.
 * 
 * Usage:
 *   import { AIBadgrEncryptedClient } from './aibadgr-client';
 *
 *   const client = new AIBadgrEncryptedClient({ apiKey: 'your-api-key' });
 *   
 *   // Generate and save encryption key
 *   const key = client.generateKey();
 *   
 *   // Make encrypted inference
 *   const response = await client.infer({
 *     prompt: 'What is AI?',
 *     encryptionKey: key,
 *     maxTokens: 256,
 *     tier: 'basic'
 *   });
 *   
 *   console.log(response.result);  // Automatically decrypted
 */

import {
  generateKey,
  encryptMessage,
  decryptMessage,
  validateKey
} from './encryption';

interface ClientConfig {
  apiKey: string;
  baseUrl?: string;
}

interface InferRequest {
  prompt: string;
  encryptionKey: string;
  maxTokens?: number;
  tier?: 'basic' | 'standard' | 'premium';
  timeout?: number;
}

interface InferResponse {
  result: string;
  jobId: string;
  status: string;
}

interface OpenAIMessage {
  role: string;
  content: string;
}

interface OpenAIRequest {
  messages: OpenAIMessage[];
  encryptionKey: string;
  model?: string;
  maxTokens?: number;
}

/**
 * Client for AI Badgr API with end-to-end encryption support.
 */
export class AIBadgrEncryptedClient {
  private apiKey: string;
  private baseUrl: string;

  /**
   * Initialize the encrypted client.
   * 
   * @param config - Client configuration with API key and optional base URL
   */
  constructor(config: ClientConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl || 'https://aibadgr.com').replace(/\/$/, '');
  }

  /**
   * Generate a new encryption key.
   * 
   * Store this key securely! You'll need it to decrypt responses.
   * 
   * @returns Base64-encoded 256-bit encryption key
   */
  generateKey(): string {
    return generateKey();
  }

  /**
   * Submit an encrypted inference request and wait for result.
   * 
   * The prompt is encrypted before sending, and the response is
   * automatically decrypted before returning.
   * 
   * @param request - Inference request parameters
   * @returns Promise resolving to decrypted result
   * @throws Error if encryption key is invalid, API request fails, or timeout occurs
   */
  async infer(request: InferRequest): Promise<InferResponse> {
    const {
      prompt,
      encryptionKey,
      maxTokens = 256,
      tier = 'basic',
      timeout = 300
    } = request;

    // Validate encryption key
    if (!validateKey(encryptionKey)) {
      throw new Error('Invalid encryption key. Must be 32-byte base64-encoded string.');
    }

    // Encrypt the prompt
    const encryptedPrompt = await encryptMessage(prompt, encryptionKey);

    // Submit inference request with encrypted prompt
    const response = await fetch(`${this.baseUrl}/infer`, {
      method: 'POST',
      headers: {
        'x-api-key': this.apiKey,
        'Content-Type': 'application/json',
        'X-Encryption': 'aes-256-gcm'
      },
      body: JSON.stringify({
        prompt: encryptedPrompt,
        max_tokens: maxTokens,
        tier: tier
      })
    });

    if (!response.ok) {
      throw new Error(`API request failed: ${response.status} ${response.statusText}`);
    }

    const result = await response.json();
    const jobId = result.job_id;

    // Poll for result
    const startTime = Date.now();
    while (true) {
      if (Date.now() - startTime > timeout * 1000) {
        throw new Error(`Job ${jobId} did not complete within ${timeout} seconds`);
      }

      // Get job result
      const resultResponse = await fetch(`${this.baseUrl}/result/${jobId}`, {
        headers: {
          'x-api-key': this.apiKey
        }
      });

      if (!resultResponse.ok) {
        throw new Error(`Failed to get result: ${resultResponse.status}`);
      }

      const resultData = await resultResponse.json();
      const status = resultData.status;

      if (status === 'completed') {
        // Decrypt the result
        const encryptedResult = resultData.result;
        const decryptedResult = await decryptMessage(encryptedResult, encryptionKey);

        return {
          result: decryptedResult,
          jobId: jobId,
          status: status
        };
      } else if (status === 'failed') {
        const error = resultData.error || 'Unknown error';
        throw new Error(`Job ${jobId} failed: ${error}`);
      }

      // Wait before polling again
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  /**
   * OpenAI-compatible chat completions with encryption.
   * 
   * @param request - OpenAI-style request parameters
   * @returns Promise resolving to OpenAI-compatible response with decrypted content
   */
  async inferOpenAICompatible(request: OpenAIRequest): Promise<any> {
    const {
      messages,
      encryptionKey,
      model = 'gpt-3.5-turbo',
      maxTokens = 256
    } = request;

    // Validate encryption key
    if (!validateKey(encryptionKey)) {
      throw new Error('Invalid encryption key');
    }

    // Encrypt all message contents
    const encryptedMessages = await Promise.all(
      messages.map(async (msg) => ({
        role: msg.role,
        content: await encryptMessage(msg.content, encryptionKey)
      }))
    );

    // Submit request
    const response = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'x-api-key': this.apiKey,
        'Content-Type': 'application/json',
        'X-Encryption': 'aes-256-gcm'
      },
      body: JSON.stringify({
        model: model,
        messages: encryptedMessages,
        max_tokens: maxTokens
      })
    });

    if (!response.ok) {
      throw new Error(`API request failed: ${response.status}`);
    }

    const result = await response.json();

    // Decrypt response
    const encryptedContent = result.choices[0].message.content;
    const decryptedContent = await decryptMessage(encryptedContent, encryptionKey);

    // Update response with decrypted content
    result.choices[0].message.content = decryptedContent;

    return result;
  }

  /**
   * Validate an encryption key.
   * 
   * @param encryptionKey - Key to validate
   * @returns True if key is valid
   */
  validateKey(encryptionKey: string): boolean {
    return validateKey(encryptionKey);
  }
}

// Example usage (for documentation)
if (typeof window !== 'undefined') {
  // Browser example
  const example = async () => {
    const client = new AIBadgrEncryptedClient({
      apiKey: 'your-api-key'
    });

    const encryptionKey = client.generateKey();
    console.log('Generated encryption key:', encryptionKey);
    console.log('\n⚠️  IMPORTANT: Save this key securely!\n');

    const response = await client.infer({
      prompt: 'What is the capital of France?',
      encryptionKey: encryptionKey,
      maxTokens: 100,
      tier: 'basic'
    });

    console.log('Result:', response.result);
    console.log('Job ID:', response.jobId);
  };
}

// Backward compatibility alias for existing users
export const GPUAIEncryptedClient = AIBadgrEncryptedClient;
