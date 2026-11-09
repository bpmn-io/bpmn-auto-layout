import { is } from '../../../di/DiUtil.js';
import { scorePlacementCandidate } from '../optimization/LayoutScoring.js';
import { commitPlacementCandidate } from '../optimization/PlacementCandidate.js';
import { selectReplayOption } from './optimizePrimaryPaths.js';

import type {
  BpmnElement,
  ProcessLayoutContext,
  ProcessLayoutResult,
  RankAssignment,
  SemanticPolicy
} from '../../Types.js';
import type { PlacementCandidate } from '../optimization/PlacementCandidate.js';
import type { LayoutScore } from '../optimization/LayoutScoring.js';

const MAX_SEED_CANDIDATES = 6;

type SeedOption = {
  seed: BpmnElement;
  replay: ProcessLayoutResult;
  result: {
    candidate: PlacementCandidate;
    policy: SemanticPolicy;
    ranks: RankAssignment;
    score: LayoutScore;
  };
};

/**
 * The spine grows from one seed. With several start events, or several source
 * nodes and no start event, which one seeds the spine is a real layout choice,
 * so each candidate is replayed (with its own stack and primary path choices)
 * and scored instead of following declaration order.
 */
export function optimizeSpineSeed(
    context: ProcessLayoutContext
): ProcessLayoutContext {
  if (context.options.spineSeedOverride || !context.semantics.policy) {
    return context;
  }

  const seeds = collectSeedCandidates(context);

  // beyond the bound the declared start keeps seeding the spine
  if (seeds.length < 2 || seeds.length > MAX_SEED_CANDIDATES) {
    return context;
  }

  const options = seeds
    .map(seed => evaluateSeed(context, seed))
    .filter((option): option is SeedOption => !!option);
  const winner = selectReplayOption(options, (a, b) => compareKeys(a.seed.id || '', b.seed.id || ''));

  if (!winner) {
    return context;
  }

  commitPlacementCandidate(context.layout, winner.result.candidate);
  context.options.primaryPathDiagnostics.push(...winner.replay.primaryPathDiagnostics);

  return {
    ...context,
    options: {
      ...context.options,
      spineSeedOverride: winner.seed,
      primaryEdgeOverrides: winner.replay.decisions?.primaryEdgeOverrides || context.options.primaryEdgeOverrides,
      stackOrderOverrides: winner.replay.decisions?.stackOrderOverrides || context.options.stackOrderOverrides,
      sourceSideOverrides: winner.replay.decisions?.sourceSideOverrides || context.options.sourceSideOverrides
    },
    semantics: {
      policy: winner.result.policy,
      ranks: winner.result.ranks
    }
  };
}

function collectSeedCandidates(context: ProcessLayoutContext): BpmnElement[] {
  const nodes = context.graph.nodes.filter(node => !is(node, 'bpmn:BoundaryEvent'));
  const starts = nodes.filter(node => is(node, 'bpmn:StartEvent'));

  if (starts.length) {
    return starts;
  }

  const targets = new Set(context.graph.edges.flatMap(edge => {
    return is(edge, 'bpmn:SequenceFlow') && edge.targetRef ? [ edge.targetRef ] : [];
  }));

  return nodes.filter(node => !targets.has(node));
}

function evaluateSeed(
    context: ProcessLayoutContext,
    seed: BpmnElement
): SeedOption | null {
  const replay = context.options.layoutScope(context.scope, {
    expandedIds: context.options.expandedIds,
    participantProcess: context.options.participantProcess,
    messageFlowEndpointDirections: context.options.messageFlowEndpointDirections,
    optimizePrimaryPaths: context.options.optimizePrimaryPaths,
    primaryEdgeOverrides: context.options.primaryEdgeOverrides,
    stackOrderOverrides: context.options.stackOrderOverrides,
    spineSeedOverride: seed,
    sourceSideOverrides: context.options.sourceSideOverrides,
    finishLayout: false
  });
  const { policy, ranks } = replay.semantics;

  if (!policy || !ranks) {
    return null;
  }

  const candidate: PlacementCandidate = {
    layout: replay.layout,
    moveKey: `seed-${seed.id || ''}`,
    displacement: 0
  };

  return {
    seed,
    replay,
    result: {
      candidate,
      policy,
      ranks,
      score: scorePlacementCandidate(candidate, policy)
    }
  };
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
