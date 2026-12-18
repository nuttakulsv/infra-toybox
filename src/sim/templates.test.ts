import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEMPLATES } from './templates.ts';
import { simulate, type Graph, type SimResult } from './engine.ts';
import { KIND } from './catalog.ts';

function assertFiniteStats(graph: Graph, result: SimResult) {
  for (const { id } of graph.nodes) {
    const stats = result.nodes[id];
    assert.ok(stats, `${id} has no simulation stats`);
    assert.ok(Number.isFinite(stats.latency), `${id} has invalid latency: ${stats.latency}`);
    assert.ok(Number.isFinite(stats.success), `${id} has invalid success: ${stats.success}`);
  }
  assert.ok(Number.isFinite(result.total.errorRate));
  assert.ok(Number.isFinite(result.total.latency));
}

test('template IDs are unique', () => {
  assert.equal(TEMPLATES.length, 12);
  assert.equal(new Set(TEMPLATES.map((template) => template.id)).size, TEMPLATES.length);
});

for (const template of TEMPLATES) {
  test(`${template.id} builds a valid graph`, () => {
    const graph = template.build();
    const { nodes, edges } = graph;
    assert.ok(nodes.length > 0 && edges.length > 0);

    const ids = [...nodes.map((node) => node.id), ...edges.map((edge) => edge.id)];
    assert.equal(new Set(ids).size, ids.length);
    const nodeIds = new Set(nodes.map((node) => node.id));
    for (const edge of edges) {
      assert.ok(nodeIds.has(edge.source), `${edge.id} has a missing source`);
      assert.ok(nodeIds.has(edge.target), `${edge.id} has a missing target`);
    }

    for (const [i, node] of nodes.entries()) {
      assert.equal(node.type, KIND[node.data.kind].role === 'group' ? 'box' : 'toy');
      const { x, y } = node.position;
      const { width, height } = node.style ?? { width: 200, height: 120 };
      if (node.parentId !== undefined) {
        const parent = nodes.slice(0, i).find((candidate) => candidate.id === node.parentId);
        assert.ok(parent, `${node.id} must follow its parent`);
        assert.equal(parent.type, 'box');
        assert.ok(parent.style);
        assert.ok(x >= 40 && y >= 50, `${node.id} overlaps its parent's padding or header`);
        assert.ok(x + width + 40 <= parent.style.width && y + height + 40 <= parent.style.height,
          `${node.id} extends outside its parent`);
      } else {
        assert.ok(x >= 0 && y >= 0 && x + width <= 1800 && y + height <= 1000,
          `${node.id} extends outside the template layout`);
      }

      for (const sibling of nodes.slice(i + 1)) {
        if (sibling.parentId !== node.parentId) continue;
        const other = sibling.style ?? { width: 200, height: 120 };
        assert.ok(
          x + width <= sibling.position.x || sibling.position.x + other.width <= x ||
          y + height <= sibling.position.y || sibling.position.y + other.height <= y,
          `${node.id} overlaps ${sibling.id}`,
        );
      }
    }

    assertFiniteStats(graph, simulate(graph));
  });
}

test('zone-outage is healthy until a zone goes down', () => {
  const template = TEMPLATES.find((template) => template.id === 'zone-outage');
  assert.ok(template);
  const graph = template.build();
  const healthy = simulate(graph);
  assert.ok(healthy.total.errorRate < 0.01, `errors ${healthy.total.errorRate}`);
  const zones = graph.nodes.filter((node) => node.data.kind === 'zone');
  assert.equal(zones.length, 2);
  for (const host of graph.nodes.filter((node) => node.data.kind === 'k8s-node')) {
    const stats = healthy.groups[host.id];
    assert.ok(Math.abs(stats.cpu / stats.cpuCap - 0.6) < 0.05, `${host.id} should be about 60% busy`);
  }
  zones[0].data.down = true;
  const outage = simulate(graph);
  assertFiniteStats(graph, outage);
  assert.ok(outage.total.errorRate > healthy.total.errorRate);
});
