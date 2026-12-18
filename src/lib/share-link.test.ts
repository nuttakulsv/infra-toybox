import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeDesign } from '../sim/design.ts';
import { TEMPLATES } from '../sim/templates.ts';
import { packDesign, unpackDesign } from './share-link.ts';

test('a design survives the trip through a link, and the link stays short enough to paste', async () => {
  for (const t of TEMPLATES) {
    const design = { title: t.title, ...t.build() };
    const link = await packDesign(design);
    assert.match(link, /^[A-Za-z0-9_-]+$/, 'URL-safe without escaping');
    assert.ok(link.length < 16000, `${t.id}: ${link.length} characters`);
    assert.deepEqual(sanitizeDesign(await unpackDesign(link)), sanitizeDesign(design));
  }
});

test('a broken or oversized link is refused instead of loaded', async () => {
  await assert.rejects(unpackDesign('not base64 at all!'));
  await assert.rejects(unpackDesign((await packDesign({ title: 'x' })).slice(0, -6) + 'AAAAAA'));
  // a few kilobytes that inflate to megabytes (made by hand: packDesign refuses to make one)
  const zipped = new Blob([JSON.stringify({ title: 'x', pad: '0'.repeat(4 * 1024 * 1024) })]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const bomb = Buffer.from(await new Response(zipped).arrayBuffer()).toString('base64url');
  assert.ok(bomb.length < 20000);
  await assert.rejects(unpackDesign(bomb), /too large/);
});

test('a design too big to open again is refused when the link is made, not when it is clicked', async () => {
  const nodes = Array.from({ length: 5000 }, (_, i) => ({ id: `node-with-a-long-id-${i}`, type: 'toy', position: { x: i, y: i }, data: { kind: 'go', name: `service number ${i} with a long name` } }));
  assert.ok(JSON.stringify(nodes).length > 512 * 1024);
  await assert.rejects(packDesign({ title: 'big', nodes, edges: [] }), /too large/);
});
