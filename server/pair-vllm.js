// Operator-only command. Never accept secrets in arguments or echo provider errors.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAiProviderService } from './ai-providers.js';

let service;
try {
  if (process.argv.length !== 4 || process.argv[2] !== '--data' || process.stdin.isTTY) {
    throw new Error();
  }
  service = createAiProviderService({directory:resolve(process.argv[3])});
  const models = await service.pairVllm(readFileSync(0, 'utf8').trim());
  console.log('vLLM Remote connected. Chat models found:', models.length);
} catch {
  console.error('Could not pair vLLM Remote. Check the endpoint, credential, master key and data directory.');
  process.exitCode = 1;
} finally {
  service?.close();
}
