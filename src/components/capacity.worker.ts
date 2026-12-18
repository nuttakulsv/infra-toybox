import { findMax, upgradeIdeas, type Graph, type Live, type Upgrade } from '../sim/engine';

export type CapacityRequest = { revision: number; graph: Graph; live: Live };
export type CapacityReply = { revision: number; max: ReturnType<typeof findMax>; ideas?: Upgrade[] };

self.onmessage = (event: MessageEvent<CapacityRequest>) => {
  const { revision, graph, live } = event.data;
  const max = findMax(graph, live);
  if (max) self.postMessage({ revision, max } satisfies CapacityReply);
  const reply: CapacityReply = { revision, max, ideas: max ? upgradeIdeas(graph, live, max) : [] };
  self.postMessage(reply);
};
