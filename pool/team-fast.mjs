import { teamIdentity } from './account-identity.mjs';
import { teamFastStore } from './health-store.mjs';

export function setTeamFast(root, accounts, enabled) {
  const eligible = accounts.flatMap(({ id }) => {
    const identity = teamIdentity(root, id);
    return identity ? [{ id, owner: identity.owner }] : [];
  });
  teamFastStore(root).change(() => enabled ? eligible : []);
  return { enabled, configured: eligible.length };
}

export function teamFastBody(root, id, owner, body) {
  try {
    // Respect explicit per-request tiers (including the client's opt-out).
    // Insert a field without reserializing tools, prompts or large integers.
    const json = JSON.parse(body);
    if (!json || Array.isArray(json) || typeof json !== 'object' || Object.hasOwn(json, 'service_tier')) return body;
    const enabled = teamFastStore(root).read({ create: false });
    if (!enabled.some(row => row.id === id && row.owner === owner) || teamIdentity(root, id)?.owner !== owner) return body;
    const last = body.lastIndexOf(0x7d); // Final structural } of a verified JSON object.
    const field = Buffer.from(`${Object.keys(json).length ? ',' : ''}"service_tier":"priority"`);
    return Buffer.concat([body.subarray(0, last), field, body.subarray(last)]);
  } catch { return body; } // Unreadable preference never enables a different tier.
}
