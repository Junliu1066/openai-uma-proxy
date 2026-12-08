import assert from 'node:assert/strict';
import test from 'node:test';
import { quotaHeadroom, depletionMs } from './quota-headroom.mjs';
import { quotaWarning } from './web/dashboard.js';

const now = 100_000;
const entry = (primary, secondary) => ({ at: now, value: { primary, secondary } });
test('uses the tighter quota window and preserves zero as distinct from unknown', () => {
  assert.equal(quotaHeadroom(entry({ usedPercent: 10 }, { usedPercent: 95 }), now), 5);
  assert.equal(quotaHeadroom(entry({ usedPercent: 100 }), now), 0);
  assert.equal(quotaHeadroom(entry({}), now), null);
});
test('old, future, failed or reset samples do not influence routing', () => {
  const sample = entry({ usedPercent: 10 });
  assert.equal(quotaHeadroom(sample, now + 60_000), null);
  assert.equal(quotaHeadroom(sample, now - 1), null);
  assert.equal(quotaHeadroom({ at: now, value: { ...sample.value, stale: true } }, now), null);
  assert.equal(quotaHeadroom(entry({ usedPercent: 100, resetAt: new Date(now).toISOString() }), now), null);
});

test('warning includes exactly 20% remaining, excludes expired and unknown windows', () => {
  assert.equal(quotaWarning({usedPercent:80}), true);
  assert.equal(quotaWarning({usedPercent:79.9}), false);
  assert.equal(quotaWarning({usedPercent:100}), true);
  assert.equal(quotaWarning({usedPercent:99,resetAt:new Date(now).toISOString()},now), false);
  assert.equal(quotaWarning(null), false);
});

test('forecast uses the limiting window, stops at reset and rejects stale or mismatched samples', () => {
  const sample = reset => {
    const w = usedPercent => ({usedPercent,resetAt:new Date(now+reset).toISOString()});
    return {...entry(w(20),w(98)),previous:{...entry(w(19),w(94)),at:now-30000}};
  };
  assert.equal(depletionMs(sample(60000),now),15000);
  assert.equal(depletionMs(sample(10000),now),Infinity);
  assert.equal(depletionMs(sample(120000),now+60000),Infinity);
  const changed=sample(60000);
  changed.previous.value.secondary.resetAt=new Date(now+90000).toISOString();
  assert.equal(depletionMs(changed,now),Infinity);
});
