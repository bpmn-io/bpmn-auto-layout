import { is } from '../../../di/DiUtil.js';
import { scorePlacementCandidate } from '../optimization/LayoutScoring.js';
import { commitPlacementCandidate } from '../optimization/PlacementCandidate.js';
import { selectReplayOption } from './optimizePrimaryPaths.js';

import type {
  BpmnElement,
  ProcessLayoutContext,
  RankAssignment,
  SemanticPolicy
} from '../../Types.js';
import type { PlacementCandidate } from '../optimization/PlacementCandidate.js';
import type { LayoutScore } from '../optimization/LayoutScoring.js';

const MAX_STACK_GROUP_SIZE = 4;
const MAX_STACK_CANDIDATES = 24;

type StackGroup = {
  key: string;
  members: BpmnElement[];
};
type StackOption = {
  key: string;
  overrides: Map<BpmnElement, number>;
  result: {
    candidate: PlacementCandidate;
    policy: SemanticPolicy;
    ranks: RankAssignment;
    score: LayoutScore;
  };
};

/**
 * Nodes that share a rank, band, and component stack vertically. Which node
 * takes the band position is a real layout choice, so every order of each
 * stack is replayed and scored instead of following declaration order.
 */
export function optimizeStackOrder(
    context: ProcessLayoutContext
): ProcessLayoutContext {
  const { policy, ranks } = context.semantics;

  if (!policy || !ranks) {
    return context;
  }

  const groups = collectStackGroups(context.graph.nodes, policy, ranks)
    .filter(group => {
      return group.members.some(member => !context.options.stackOrderOverrides.has(member));
    });

  if (!groups.length) {
    return context;
  }

  let decided = new Map(context.options.stackOrderOverrides);
  let winner: StackOption | null = null;
  const jointCount = groups.reduce((count, group) => count * factorial(group.members.length), 1);
  const batches = jointCount <= MAX_STACK_CANDIDATES ? [ groups ] : groups.map(group => [ group ]);

  for (const batch of batches) {
    const options = enumerateOrders(batch)
      .map(orders => evaluateStackOrder(context, decided, batch, orders))
      .filter((option): option is StackOption => !!option);
    const best = selectReplayOption(options, (a, b) => compareKeys(a.key, b.key));

    if (!best) {
      continue;
    }

    decided = best.overrides;
    winner = best;
  }

  if (!winner) {
    return context;
  }

  commitPlacementCandidate(context.layout, winner.result.candidate);

  return {
    ...context,
    options: {
      ...context.options,
      stackOrderOverrides: decided
    },
    semantics: {
      policy: winner.result.policy,
      ranks: winner.result.ranks
    }
  };
}

function collectStackGroups(
    nodes: BpmnElement[],
    policy: SemanticPolicy,
    ranks: RankAssignment
): StackGroup[] {
  const byKey = new Map<string, { rank: number; band: number; members: BpmnElement[] }>();

  for (const node of nodes) {
    const rank = ranks.rank.get(node);

    if (rank === undefined || is(node, 'bpmn:BoundaryEvent')) {
      continue;
    }

    const band = policy.bands.get(node) || 0;
    const key = `${policy.components.get(node)}:${rank}:${band}`;
    const group = byKey.get(key) || { rank, band, members: [] };

    group.members.push(node);
    byKey.set(key, group);
  }

  return [ ...byKey.values() ]
    .filter(group => group.members.length > 1 && group.members.length <= MAX_STACK_GROUP_SIZE)
    .map(group => {
      const members = [ ...group.members ].sort((a, b) => compareKeys(a.id || '', b.id || ''));

      return {
        rank: group.rank,
        band: group.band,
        group: {
          key: members.map(member => member.id || '').join(','),
          members
        }
      };
    })
    .sort((a, b) => a.rank - b.rank || a.band - b.band || compareKeys(a.group.key, b.group.key))
    .map(({ group }) => group);
}

function enumerateOrders(groups: StackGroup[]): BpmnElement[][][] {
  return groups.reduce<BpmnElement[][][]>((combinations, group) => {
    return combinations.flatMap(combination => {
      return permutations(group.members).map(order => [ ...combination, order ]);
    });
  }, [ [] ]);
}

function evaluateStackOrder(
    context: ProcessLayoutContext,
    decided: Map<BpmnElement, number>,
    groups: StackGroup[],
    orders: BpmnElement[][]
): StackOption | null {
  const overrides = new Map(decided);

  groups.forEach((_, groupIndex) => {
    orders[groupIndex].forEach((member, position) => overrides.set(member, position));
  });

  const result = context.options.layoutScope(context.scope, {
    expandedIds: context.options.expandedIds,
    participantProcess: context.options.participantProcess,
    messageFlowEndpointDirections: context.options.messageFlowEndpointDirections,
    optimizePrimaryPaths: context.options.optimizePrimaryPaths,
    primaryEdgeOverrides: context.options.primaryEdgeOverrides,
    stackOrderOverrides: overrides,
    spineSeedOverride: context.options.spineSeedOverride,
    sourceSideOverrides: context.options.sourceSideOverrides,
    finishLayout: false
  });
  const { policy, ranks } = result.semantics;

  if (!policy || !ranks) {
    return null;
  }

  const key = orders.map(order => order.map(member => member.id || '').join(',')).join('|');
  const candidate: PlacementCandidate = {
    layout: result.layout,
    moveKey: `stack-${key}`,
    displacement: 0
  };

  return {
    key,
    overrides,
    result: {
      candidate,
      policy,
      ranks,
      score: scorePlacementCandidate(candidate, policy)
    }
  };
}

function permutations<Item>(items: Item[]): Item[][] {
  if (items.length <= 1) {
    return [ items ];
  }

  return items.flatMap((item, index) => {
    const rest = [ ...items.slice(0, index), ...items.slice(index + 1) ];

    return permutations(rest).map(order => [ item, ...order ]);
  });
}

function factorial(value: number): number {
  return value <= 1 ? 1 : value * factorial(value - 1);
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
