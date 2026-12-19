import { randomBytes } from 'node:crypto';
import { teamIdentity } from '../pool/account-identity.mjs';
import { tagPolicy } from '../pool/tags.mjs';
import { readTags } from '../pool/tags-catalog.mjs';
import { createTeamBenchmark } from './team-benchmark.mjs';
import { answer, qualityModel, requiredQualityModel } from './quality.mjs';
import { loopbackRequest } from './local-io.mjs';

// Only a live opt-in scheduler can mint these ephemeral internal keys. They
// never touch disk and are distinguishable from manual diagnostic probes.
export function startBenchmark({ root, accounts, now, busy, manager, health, port, schedule, event }) {
  const keys = new Map();
  function candidates() {
    const members = new Set(readTags(root).filter(t => t.name === '降智').flatMap(t => t.members));
    const policy = tagPolicy(root, now).snapshot();
    return accounts().flatMap(row => {
      const { id } = row;
      if (!members.has(id) || !row.environment || !manager.ready(row) || busy(id) || !policy.allows(id) ||
          !health.allowed(id, requiredQualityModel)) return [];
      const identity = teamIdentity(root, id);
      return identity?.subject ? [{ id, ...identity }] : [];
    });
  }
  function authorize(key, path) {
    const selected = keys.get(key);
    if (!selected || !['/v1/models', '/v1/responses'].includes(path)) return;
    return candidates().find(r => r.id === selected.id && r.owner === selected.owner)?.id;
  }
  async function prepare(selected, cancel) {
    const key = 'quality.' + randomBytes(32).toString('hex');
    keys.set(key, selected);
    const close = () => keys.delete(key);
    try {
      const { status, models } = await manager.readModels(port, key, false, cancel);
      const model = status === 200 && qualityModel(models);
      if (model && !cancel.aborted) {
        const send = (body, timeout) => loopbackRequest(port, '/v1/responses', { key, body, timeout, cancel });
        return { close, send: input => answer(send, model, input, 90_000, 2048) };
      }
    } catch { /* A catalog failure is not a scored question. */ }
    close();
  }
  const runner = createTeamBenchmark({ root, candidates, prepare, now, schedule,
    onError: () => event('team-benchmark-storage-failed') });
  return { authorize, isBenchmark: (key, id) => keys.get(key)?.id === id, close: runner.close };
}
