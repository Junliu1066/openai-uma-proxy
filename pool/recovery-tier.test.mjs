import test from 'node:test';
import assert from 'node:assert/strict';
import { createQualityProbe } from './quality.mjs';

const id = 'team-a', model = 'gpt-6.2-sol';
for (const enabled of [true, false]) {
  test(`恢复请求与预留预算使用相同档位，Team 加速 ${enabled}`, async () => {
    let reserved, sent;
    const probe = createQualityProbe({
      accounts: () => [{ id, port: 18401, enabled: true }],
      backendKey: () => 'local-test', capture: () => ({ owner: 'same' }), now: () => 1000,
      recoveryBody: enabled ? (account, owner, body) => {
        assert.equal(account, id);
        assert.equal(owner, 'same');
        return Buffer.from(JSON.stringify({ ...JSON.parse(body), service_tier: 'priority' }));
      } : undefined,
      reserveProbe({ body }) { reserved = body; return () => {}; },
      async fetchImpl(url, { body }) {
        sent = body;
        const error = { code: 'server_is_overloaded', headers: { 'retry-after': '325' } };
        return new Response(JSON.stringify({ error }), { status: 502 });
      },
    });
    const result = await probe({ id, model, input: '2+3?' });
    assert.equal(sent, reserved);
    assert.equal(JSON.parse(sent).service_tier, enabled ? 'priority' : undefined);
    assert.equal(result.failure.reason, 'overload');
    assert.equal(result.failure.until, 326000);
  });
}
