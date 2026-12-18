import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ipKey, limiter } from './ratelimit.ts';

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

test('IPv6 clients are counted per /64, IPv4 per address', () => {
  assert.equal(ipKey('203.0.113.7'), '203.0.113.7');
  assert.equal(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(ipKey('2001:DB8:1:2::99'), '2001:db8:1:2::/64'); // same /64, other host
  assert.equal(ipKey('2001:0db8:0001:0002:0:0:0:1'), '2001:db8:1:2::/64'); // leading zeros
  assert.equal(ipKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(ipKey('::1'), '0:0:0:0::/64');
  assert.equal(ipKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.equal(ipKey('::ffff:198.51.100.4'), '198.51.100.4');
  assert.notEqual(ipKey('2001:db8:1:2::1'), ipKey('2001:db8:1:3::1'));
});
