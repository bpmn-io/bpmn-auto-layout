import { is } from '../../../di/DiUtil.js';
import { compareScores } from '../../geometry/index.js';
import {
  introducesHardDefect,
  scorePlacementCandidate
} from '../optimization/LayoutScoring.js';
import {
  commitPlacementCandidate,
  createBaselineCandidate
} from '../optimization/PlacementCandidate.js';
import type {
  BpmnElement,
  ProcessLayoutContext,
  RankAssignment,
  SemanticPolicy
} from '../../Types.js';
import type { ModdleElement } from 'moddle';
import type {
  BpmnFlowNode,
  BpmnSequenceFlow
} from '../../../moddle-types/bpmn.js';
import type { PlacementCandidate } from '../optimization/PlacementCandidate.js';
import type { LayoutScore } from '../optimization/LayoutScoring.js';

const MAX_PRIMARY_PATH_CANDIDATES = 16;
const VISUAL_DEFECT_COUNT = 8;

type FlowNode = ModdleElement<BpmnFlowNode>;
type FlowEdge = ModdleElement<BpmnSequenceFlow> & {
  sourceRef: FlowNode;
  targetRef: FlowNode;
};
type PrimaryPathDecision = {
  candidates: FlowEdge[];
  current: FlowEdge | null;
  gateway: FlowNode;
};

export type PrimaryEdgeOptions = {
  candidates: BpmnElement[];
  source: BpmnElement;
};
type EvaluatedCandidate = {
  candidate: PlacementCandidate;
  policy: SemanticPolicy;
  ranks: RankAssignment;
  score: LayoutScore;
};
type PrimaryPathOption = {
  edge: FlowEdge;
  result: EvaluatedCandidate;
};

export function optimizePrimaryPaths(
    context: ProcessLayoutContext
): ProcessLayoutContext {
  const policy = context.semantics.policy;
  const ranks = context.semantics.ranks;

  if (!policy || !ranks) {
    return context;
  }

  const baseline = createBaselineCandidate(context.layout);
  const baselineScore = scorePlacementCandidate(baseline, policy);
  let current: EvaluatedCandidate = {
    candidate: baseline,
    policy,
    ranks,
    score: baselineScore
  };
  const overrides = new Map(context.options.primaryEdgeOverrides);
  let evaluated = 0;

  for (const decision of collectPrimaryPathDecisions(policy, ranks, true)) {
    if (evaluated >= MAX_PRIMARY_PATH_CANDIDATES) {
      break;
    }

    // a caller (the collaboration replay) already decided this gateway
    if (context.options.primaryEdgeOverrides.has(decision.gateway)) {
      continue;
    }

    const options: PrimaryPathOption[] = [];

    for (const edge of decision.candidates) {
      if (evaluated >= MAX_PRIMARY_PATH_CANDIDATES) {
        break;
      }

      const candidate = evaluatePrimaryPathCandidate(
        context,
        overrides,
        decision.gateway,
        edge
      );

      if (!candidate) {
        continue;
      }

      evaluated++;
      options.push({ edge, result: candidate });
    }

    const winner = selectPrimaryPathOption(options);

    if (!winner) {
      continue;
    }

    for (const option of options) {
      context.options.primaryPathDiagnostics.push({
        gatewayId: decision.gateway.id,
        edgeId: option.edge.id,
        score: option.result.score.vector,
        status: option === winner
          ? 'accepted'
          : introducesHardDefect(option.result.score, winner.result.score)
            ? 'rejected-hard-defect'
            : 'rejected-quality'
      });
    }

    overrides.set(decision.gateway, winner.edge);
    current = winner.result;
  }

  if (current.candidate !== baseline) {
    commitPlacementCandidate(context.layout, current.candidate);

    return {
      ...context,
      options: {
        ...context.options,
        primaryEdgeOverrides: overrides
      },
      semantics: {
        policy: current.policy,
        ranks: current.ranks
      }
    };
  }

  return {
    ...context,
    options: {
      ...context.options,
      primaryEdgeOverrides: overrides
    }
  };
}

export function collectPrimaryEdgeOptions(
    policy: SemanticPolicy
): PrimaryEdgeOptions[] {
  return collectPrimaryPathDecisions(policy, undefined, true, true).map((decision) => ({
    candidates: [ ...decision.candidates ].sort((a, b) => {
      return (a.id || '').localeCompare(b.id || '');
    }),
    source: decision.gateway
  }));
}

function collectPrimaryPathDecisions(
    policy: SemanticPolicy,
    ranks?: RankAssignment,
    includeReconverging = false,
    includeUnselected = false
): PrimaryPathDecision[] {
  const outgoing = new Map<FlowNode, FlowEdge[]>();

  for (const element of policy.graphEdges) {
    if (!isFlowEdge(element)) {
      continue;
    }

    if (!outgoing.has(element.sourceRef)) {
      outgoing.set(element.sourceRef, []);
    }

    getRequired(outgoing.get(element.sourceRef)).push(element);
  }

  const decisions: PrimaryPathDecision[] = [];

  for (const [ gateway, candidates ] of outgoing) {
    const current = selectedPrimaryEdge(policy, gateway);

    if (
      !isEligibleGateway(gateway, candidates, outgoing) ||
      candidates.length < 2 ||
      !current && !includeUnselected
    ) {
      continue;
    }

    function isEligibleGateway(
        gateway: FlowNode,
        candidates: FlowEdge[],
        outgoing: Map<FlowNode, FlowEdge[]>
    ): boolean {
      return (
        is(gateway, 'bpmn:InclusiveGateway') ||
        includeReconverging &&
        (
          is(gateway, 'bpmn:Gateway') ||
          hasReconvergingAlternatives(candidates, outgoing)
        )
      );
    }

    function hasReconvergingAlternatives(
        candidates: FlowEdge[],
        outgoing: Map<FlowNode, FlowEdge[]>
    ): boolean {
      const reachable = candidates.map((candidate) => {
        return reachableNodes(candidate.targetRef, outgoing);
      });

      const [ first, ...rest ] = reachable;

      return !!first && [ ...first ].some(node => {
        return rest.every(nodes => nodes.has(node));
      });
    }

    function reachableNodes(
        start: FlowNode,
        outgoing: Map<FlowNode, FlowEdge[]>
    ): Set<FlowNode> {
      const visited = new Set<FlowNode>();
      const pending = [ start ];

      while (pending.length) {
        const node = pending.shift();

        if (!node || visited.has(node)) {
          continue;
        }

        visited.add(node);

        for (const edge of outgoing.get(node) || []) {
          pending.push(edge.targetRef);
        }
      }

      return visited;
    }

    decisions.push({
      gateway,
      current,
      candidates: [ ...candidates ].sort(compareIds)
    });
  }

  return decisions.sort((a, b) => {
    return (ranks?.rank.get(a.gateway) ?? 0) - (ranks?.rank.get(b.gateway) ?? 0) ||
      compareIds(a.gateway, b.gateway);
  });
}

function evaluatePrimaryPathCandidate(
    context: ProcessLayoutContext,
    overrides: Map<BpmnElement, BpmnElement>,
    gateway: FlowNode,
    edge: FlowEdge
): EvaluatedCandidate | null {
  const primaryEdgeOverrides = new Map(overrides);

  primaryEdgeOverrides.set(gateway, edge);

  const result = context.options.layoutScope(context.scope, {
    expandedIds: context.options.expandedIds,
    participantProcess: context.options.participantProcess,
    messageFlowEndpointDirections:
      context.options.messageFlowEndpointDirections,
    optimizePrimaryPaths: false,
    primaryEdgeOverrides,
    stackOrderOverrides: context.options.stackOrderOverrides,
    spineSeedOverride: context.options.spineSeedOverride,
    sourceSideOverrides: context.options.sourceSideOverrides,
    finishLayout: false
  });
  const policy = result.semantics.policy;
  const ranks = result.semantics.ranks;

  if (!policy || !ranks) {
    return null;
  }

  const candidate: PlacementCandidate = {
    layout: result.layout,
    moveKey: `primary-${gateway.id}-${edge.id}`,
    displacement: 0
  };
  return {
    candidate,
    policy,
    ranks,
    score: scorePlacementCandidate(candidate, policy)
  };
}

/**
 * Ranks every option of one decision, including the current selection, so the
 * result does not depend on which edge XML order selected first. Visual defects
 * (hard defects, feedback approaches, shared flow segments, crossings) rank
 * first. Among the options
 * with the fewest visual defects, an option at least as good in both spine
 * balance and bends, and better in one, dominates. Footprint, then bends, then
 * length, then the remaining score, then edge IDs decide among undominated
 * options.
 */
function selectPrimaryPathOption(
    options: PrimaryPathOption[]
): PrimaryPathOption | null {
  return selectReplayOption(options, (a, b) => compareIds(a.edge, b.edge));
}

/**
 * Ranks the replayed options of one layout decision. Shared by every replay
 * decision so geometry, not declaration order, picks the winner; `compareTies`
 * only orders options whose scores are identical.
 */
export function selectReplayOption<Option extends { result: { score: LayoutScore } }>(
    options: Option[],
    compareTies: (a: Option, b: Option) => number
): Option | null {
  const visualDefects = (option: Option): number[] => {
    return option.result.score.vector.slice(0, VISUAL_DEFECT_COUNT);
  };
  const [ fewestDefects ] = options
    .map(visualDefects)
    .sort(compareScores);

  if (!fewestDefects) {
    return null;
  }

  const clean = options.filter(option => {
    return compareScores(visualDefects(option), fewestDefects) === 0;
  });
  const undominated = clean.filter(option => {
    return !clean.some(other => dominates(other.result.score, option.result.score));
  });

  return [ ...undominated ].sort((a, b) => {
    const scoreA = a.result.score;
    const scoreB = b.result.score;

    return scoreA.footprint - scoreB.footprint ||
      scoreA.bends - scoreB.bends ||
      scoreA.length - scoreB.length ||
      compareScores(scoreA.vector, scoreB.vector) ||
      compareTies(a, b);
  })[0] || null;
}

function dominates(scoreA: LayoutScore, scoreB: LayoutScore): boolean {
  return scoreA.spineLoadImbalance <= scoreB.spineLoadImbalance &&
    scoreA.bends <= scoreB.bends &&
    (
      scoreA.spineLoadImbalance < scoreB.spineLoadImbalance ||
      scoreA.bends < scoreB.bends
    );
}

function compareIds(a: BpmnElement, b: BpmnElement): number {
  const idA = a.id || '';
  const idB = b.id || '';

  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

function selectedPrimaryEdge(
    policy: SemanticPolicy,
    gateway: FlowNode
): FlowEdge | null {
  for (const edge of policy.spine) {
    if (isFlowEdge(edge) && edge.sourceRef === gateway) {
      return edge;
    }
  }

  return null;
}

function isFlowEdge(element: BpmnElement): element is FlowEdge {
  return (
    is(element, 'bpmn:SequenceFlow') &&
    is(element.sourceRef, 'bpmn:FlowNode') &&
    is(element.targetRef, 'bpmn:FlowNode')
  );
}

function getRequired<Value>(value: Value | undefined): Value {
  if (value === undefined) {
    throw new Error('Expected primary-path candidate value');
  }

  return value;
}
