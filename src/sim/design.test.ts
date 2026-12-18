import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeDesign } from './design.ts';
import { TEMPLATES } from './templates.ts';

test('templates survive sanitizing unchanged in shape', () => {
  for (const t of TEMPLATES) {
    const built = t.build();
    const d = sanitizeDesign({ title: t.title, ...built });
    assert.equal(d.nodes.length, built.nodes.length, t.id);
    assert.equal(d.edges.length, built.edges.length, t.id);
    assert.deepEqual(d.nodes.map((n) => n.parentId), built.nodes.map((n) => n.parentId), t.id);
  }
});

test('drops smuggled props and coerces bad values', () => {
  const d = sanitizeDesign({
    title: 'x',
    graph: {
      nodes: [
        { id: 'a', type: 'toy', position: { x: 0, y: 0 }, className: 'evil', style: { backgroundImage: 'url(https://evil.test/p)' }, hidden: true, data: { kind: 'go', name: 'api', replicas: -5, runtime: 'cobol', onClick: 'x', vCPU: 'lots' } },
        { id: 'h', type: 'toy', position: { x: 0, y: 0 }, style: { width: 400, height: 300, background: 'red' }, data: { kind: 'docker' } },
      ],
      edges: [{ id: 'e', source: 'a', target: 'h', animated: true, data: { calls: 1e9 } }],
    },
  });
  const [a, h] = d.nodes;
  assert.deepEqual(Object.keys(a).sort(), ['data', 'id', 'position', 'type']);
  assert.equal(a.data.replicas, 1); // clamped to the field minimum
  assert.equal(a.data.runtime, 'go'); // unknown runtime falls back to the default
  assert.equal(a.data.vCPU, 1);
  assert.equal('onClick' in a.data, false);
  assert.equal(h.type, 'box');
  assert.deepEqual(h.style, { width: 400, height: 300 });
  assert.deepEqual(d.edges[0], { id: 'e', source: 'a', target: 'h', type: 'flow', data: { calls: 1000, weight: 1 } });
});

test('rejects unknown kinds, dangling edges, and detaches parent loops', () => {
  const box = (id: string, parentId?: string) => ({ id, position: { x: 0, y: 0 }, parentId, data: { kind: 'zone' } });
  assert.throws(() => sanitizeDesign({ nodes: [{ id: 'a', position: { x: 0, y: 0 }, data: { kind: 'virus' } }], edges: [] }));
  assert.throws(() => sanitizeDesign({ nodes: [box('a')], edges: [{ id: 'e', source: 'a', target: 'nope' }] }));
  assert.throws(() => sanitizeDesign('nope'));
  for (const kind of ['constructor', '__proto__', 'toString']) assert.throws(() => sanitizeDesign({ nodes: [{ id: 'a', position: { x: 0, y: 0 }, data: { kind } }], edges: [] }), kind);
  const go = sanitizeDesign({ nodes: [{ id: 'a', position: { x: 0, y: 0 }, data: { kind: 'go', runtime: 'constructor' } }], edges: [] });
  assert.equal(go.nodes[0].data.runtime, 'go');
  const d = sanitizeDesign({ nodes: [box('a', 'b'), box('b', 'a')], edges: [] });
  assert.ok(d.nodes.some((n) => !n.parentId));
});

test('ids that are Object.prototype names are refused (they become object keys in the engine)', () => {
  const node = (id: string) => ({ id, position: { x: 0, y: 0 }, data: { kind: 'go' } });
  for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.throws(() => sanitizeDesign({ nodes: [node(id)], edges: [] }), /bad node/, id);
    assert.throws(() => sanitizeDesign({ nodes: [node('a'), node('b')], edges: [{ id, source: 'a', target: 'b' }] }), /bad edge/, id);
  }
  assert.equal({}.constructor, Object, 'nothing leaked onto Object.prototype');
});
