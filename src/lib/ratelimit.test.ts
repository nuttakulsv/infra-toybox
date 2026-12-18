import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limiter } from './ratelimit.ts';

test('a refused client does not drain the global budget', () => {
  const allow = limiter();
  const t = 1_000_000;
  for (let i = 0; i < 1000; i++) allow([['spammer', 20], ['global', 300]], t);
  // the spammer got 20 through; everyone else still has 280 left
  let others = 0;
  for (let i = 0; i < 400; i++) if (allow([[`user${i}`, 20], ['global', 300]], t)) others++;
  assert.equal(others, 280);
});

test('window slides and keys are bounded', () => {
  const allow = limiter(60_000, 3);
  assert.equal(allow([['a', 1]], 0), true);
  assert.equal(allow([['a', 1]], 1000), false);
  assert.equal(allow([['a', 1]], 61_000), true);
  for (const k of ['b', 'c', 'd', 'e']) allow([[k, 1]], 61_000);
  assert.equal(allow([['a', 1]], 61_001), true, 'oldest key was evicted');
});
