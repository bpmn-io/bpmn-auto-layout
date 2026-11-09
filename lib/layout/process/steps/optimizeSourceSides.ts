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

// 0 shares the merge band, 1 reserves a band below it, -1 one above it
const SIDES = [ 0, 1, -1 ];
const MAX_JOINT_SOURCES = 2;
const MAX_SOURCES = 8;

type SideOption = {
  key: string;
  overrides: Map<BpmnElement, number>;
  replay: ProcessLayoutResult;
  result: {
    candidate: PlacementCandidate;
    policy: SemanticPolicy;
    ranks: RankAssignment;
    score: LayoutScore;
  };
};

/**
 * A component's later sources either share the band of the node their path
 * merges into or get their own band above or below it. Which one is a real
 * layout choice, so each is replayed (with its own stack and primary path
 * choices) and scored.
 */
export function optimizeSourceSides(
    context: ProcessLayoutContext
): ProcessLayoutContext {
  const { policy } = context.semantics;

  if (!policy) {
    return context;
  }

  const sources = [ ...(policy.secondarySources || []) ]
    .filter(source => !context.options.sourceSideOverrides.has(source))
    .sort((a, b) => compareKeys(a.id || '', b.id || ''));

  // beyond the bound later sources keep their merge band
  if (!sources.length || sources.length > MAX_SOURCES) {
    return context;
  }

  const batches = sources.length <= MAX_JOINT_SOURCES
    ? [ sources ]
    : sources.map(source => [ source ]);
  let decided = new Map(context.options.sourceSideOverrides);
  let winner: SideOption | null = null;

  for (const batch of batches) {
    const options = enumerateSides(batch)
      .map(sides => evaluateSides(context, decided, batch, sides))
      .filter((option): option is SideOption => !!option);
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
  context.options.primaryPathDiagnostics.push(...winner.replay.primaryPathDiagnostics);

  return {
    ...context,
    options: {
      ...context.options,
      sourceSideOverrides: decided,
      primaryEdgeOverrides: winner.replay.decisions?.primaryEdgeOverrides || context.options.primaryEdgeOverrides,
      stackOrderOverrides: winner.replay.decisions?.stackOrderOverrides || context.options.stackOrderOverrides
    },
    semantics: {
      policy: winner.result.policy,
      ranks: winner.result.ranks
    }
  };
}

function enumerateSides(sources: BpmnElement[]): number[][] {
  return sources.reduce<number[][]>((combinations) => {
    return combinations.flatMap(combination => SIDES.map(side => [ ...combination, side ]));
  }, [ [] ]);
}

function evaluateSides(
    context: ProcessLayoutContext,
    decided: Map<BpmnElement, number>,
    sources: BpmnElement[],
    sides: number[]
): SideOption | null {
  const overrides = new Map(decided);

  sources.forEach((source, index) => overrides.set(source, sides[index]));

  const replay = context.options.layoutScope(context.scope, {
    expandedIds: context.options.expandedIds,
    participantProcess: context.options.participantProcess,
    messageFlowEndpointDirections: context.options.messageFlowEndpointDirections,
    optimizePrimaryPaths: context.options.optimizePrimaryPaths,
    primaryEdgeOverrides: context.options.primaryEdgeOverrides,
    stackOrderOverrides: context.options.stackOrderOverrides,
    spineSeedOverride: context.options.spineSeedOverride,
    sourceSideOverrides: overrides,
    finishLayout: false
  });
  const { policy, ranks } = replay.semantics;

  if (!policy || !ranks) {
    return null;
  }

  // exact score ties keep the merge band, then below
  const key = sources.map((source, index) => `${ source.id || '' }:${ SIDES.indexOf(sides[index]) }`).join(',');
  const candidate: PlacementCandidate = {
    layout: replay.layout,
    moveKey: `source-side-${ key }`,
    displacement: 0
  };

  return {
    key,
    overrides,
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
