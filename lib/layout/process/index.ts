import { createLayout } from '../geometry/index.js';
import { analyzeSemantics } from './steps/analyzeSemantics.js';
import { extractElements } from './steps/extractElements.js';
import { layoutChildScopes } from './steps/layoutChildScopes.js';
import { optimizeFlowNodeLayout } from './steps/optimizeFlowNodeLayout.js';
import { optimizeEventBasedGatewayJunctions } from './steps/optimizeEventBasedGatewayJunctions.js';
import { optimizePrimaryPaths } from './steps/optimizePrimaryPaths.js';
import { optimizeSourceSides } from './steps/optimizeSourceSides.js';
import { optimizeSpineSeed } from './steps/optimizeSpineSeed.js';
import { optimizeStackOrder } from './steps/optimizeStackOrder.js';
import { placeArtifacts } from './steps/placeArtifacts.js';
import { placeEventSubProcesses } from './steps/placeEventSubProcesses.js';
import { placeExpandedChildren } from './steps/placeExpandedChildren.js';
import { placeFlowNodes } from './steps/placeFlowNodes.js';
import { placeGroups } from './steps/placeGroups.js';
import { routeSequenceFlows } from './steps/routeSequenceFlows.js';
import { validateScope } from './steps/validateScope.js';

import type {
  BpmnElement,
  ProcessLayoutContext,
  ProcessLayoutOptions,
  ProcessLayoutResult,
  ProcessLayoutStep
} from '../Types.js';

type ProcessLayoutContextOptions =
  & Pick<ProcessLayoutOptions, 'layoutScope'>
  & Partial<Omit<ProcessLayoutOptions, 'layoutScope'>>;

const PROCESS_LAYOUT_STEPS: readonly ProcessLayoutStep[] = Object.freeze([
  extractElements,
  layoutChildScopes,
  validateScope,
  analyzeSemantics,
  placeFlowNodes,
  placeExpandedChildren,
  routeSequenceFlows,
  optimizeFlowNodeLayout,
  optimizeEventBasedGatewayJunctions,
  optimizeSpineSeed,
  optimizeSourceSides,
  optimizeStackOrder,
  optimizePrimaryPaths,
  placeEventSubProcesses,
  placeArtifacts,
  placeGroups
]);

// steps that run once on the selected layout; replays skip them so a
// committed replay is not finished twice
const FINISHING_STEPS: readonly ProcessLayoutStep[] = Object.freeze([
  placeEventSubProcesses,
  placeArtifacts,
  placeGroups
]);

/**
 * Lay out one process or sub-process through its fixed lifecycle.
 */
export function layoutProcessScope(
    scope: BpmnElement,
    options: Partial<ProcessLayoutOptions> = {}
): ProcessLayoutResult {
  const layoutScope = (
      childScope: BpmnElement,
      childOptions: Partial<ProcessLayoutOptions> = {}
  ) => {
    return layoutProcessScope(childScope, childOptions);
  };
  const context = createProcessLayoutContext(scope, {
    ...options,
    layoutScope
  });
  const steps = PROCESS_LAYOUT_STEPS.filter(step => {
    return (context.options.optimizePrimaryPaths || step !== optimizePrimaryPaths) &&
      (context.options.finishLayout || !FINISHING_STEPS.includes(step));
  });
  const completed = steps.reduce((current, runStep) => {
    return runStep(current);
  }, context);

  return {
    primaryPathDiagnostics: completed.options.primaryPathDiagnostics,
    layout: completed.layout,
    semantics: completed.semantics,
    warnings: completed.warnings,
    decisions: {
      primaryEdgeOverrides: completed.options.primaryEdgeOverrides,
      stackOrderOverrides: completed.options.stackOrderOverrides,
      sourceSideOverrides: completed.options.sourceSideOverrides
    }
  };
}

export { getParticipantContainerBounds } from './placement/ParticipantBounds.js';

function createProcessLayoutContext(
    scope: BpmnElement,
    {
      expandedIds = new Set<string>(),
      participantProcess = false,
      messageFlowEndpointDirections = new Map<BpmnElement, Set<string>>(),
      primaryEdgeOverrides = new Map<BpmnElement, BpmnElement>(),
      optimizePrimaryPaths = true,
      stackOrderOverrides = new Map<BpmnElement, number>(),
      spineSeedOverride = null,
      sourceSideOverrides = new Map<BpmnElement, number>(),
      finishLayout = true,
      primaryPathDiagnostics = [],
      layoutScope
    }: ProcessLayoutContextOptions
): ProcessLayoutContext {
  return {
    scope,
    options: {
      expandedIds,
      participantProcess,
      messageFlowEndpointDirections,
      primaryEdgeOverrides,
      optimizePrimaryPaths,
      stackOrderOverrides,
      spineSeedOverride,
      sourceSideOverrides,
      finishLayout,
      primaryPathDiagnostics,
      layoutScope
    },
    elements: {
      groups: [],
      sequenceFlows: [],
      associations: []
    },
    graph: {
      nodes: [],
      edges: [],
      boundaryEdges: []
    },
    semantics: {
      policy: null,
      ranks: null
    },
    placement: {
      records: [],
      recordsByElement: new Map()
    },
    layout: createLayout(scope),
    warnings: []
  };
}
