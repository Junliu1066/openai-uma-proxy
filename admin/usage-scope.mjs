import { createHmac, randomBytes } from 'node:crypto';

// A console restart invalidates open views. Never send the routing identity.
const secret = randomBytes(32);
export function usageScope(owner) {
  return owner ? createHmac('sha256', secret).update(owner).digest('base64url') : undefined;
}
