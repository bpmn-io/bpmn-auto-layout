import { BpmnModdle } from "bpmn-moddle";

import { isBpmnType } from "../lib/layout/bpmn/Types.js";

import type { BpmnElement, BpmnElementFor } from "../lib/layout/bpmn/Types.js";
import type { BpmnLaneSet } from "../lib/moddle-types/bpmn.js";
import type { ModdleElement } from "moddle";

type FlowElementsScope =
	| BpmnElementFor<"bpmn:Process">
	| BpmnElementFor<"bpmn:SubProcess">;

export type XmlOrderVariant = {
	name: string;
	reorder: <Element extends BpmnElement>(elements: Element[]) => Element[];
};

export const XML_ORDER_CORE_VARIANTS: readonly XmlOrderVariant[] = [
	{
		name: "authored",
		reorder: (elements) => elements,
	},
	{
		name: "id-ascending",
		reorder: (elements) =>
			[...elements].sort((a, b) => {
				return (a.id || "").localeCompare(b.id || "");
			}),
	},
	{
		name: "reversed",
		reorder: (elements) => [...elements].reverse(),
	},
];

export const XML_ORDER_VARIANTS: readonly XmlOrderVariant[] = [
	...XML_ORDER_CORE_VARIANTS,
	...[0x1357_9bdf, 0x2468_ace0, 0x5eed_1234].map(createSeededXmlOrderVariant),
];

/**
 * Shuffles every reordered collection independently. The result depends only
 * on the seed and the collection contents, never on the incoming order.
 */
export function createSeededXmlOrderVariant(seed: number): XmlOrderVariant {
	const normalizedSeed = seed >>> 0;

	return {
		name: `seed-${normalizedSeed.toString(16).padStart(8, "0")}`,
		reorder: (elements) => {
			const shuffled = [...elements].sort((a, b) => {
				return elementKey(a).localeCompare(elementKey(b));
			});
			const random = createRandom(
				hashString(shuffled.map(elementKey).join("\n"), normalizedSeed),
			);

			for (let index = shuffled.length - 1; index > 0; index--) {
				const target = Math.floor(random() * (index + 1));

				[shuffled[index], shuffled[target]] = [
					shuffled[target],
					shuffled[index],
				];
			}

			return shuffled;
		},
	};
}

/**
 * Returns the core variants followed by seeded shuffles, `count` in total.
 * The same `count` and `seed` always produce the same variants.
 */
export function createXmlOrderVariants(
	count: number,
	seed: number,
): XmlOrderVariant[] {
	if (!Number.isInteger(count) || count < XML_ORDER_CORE_VARIANTS.length) {
		throw new Error(
			`Order count must be an integer of at least ${XML_ORDER_CORE_VARIANTS.length}.`,
		);
	}

	const random = createRandom(seed >>> 0);
	const variants = [...XML_ORDER_CORE_VARIANTS];
	const seeds = new Set<number>();

	while (variants.length < count) {
		const variantSeed = Math.floor(random() * 0x1_0000_0000) >>> 0;

		if (!seeds.has(variantSeed)) {
			seeds.add(variantSeed);
			variants.push(createSeededXmlOrderVariant(variantSeed));
		}
	}

	return variants;
}

export async function reorderFlowElements(
	xml: string,
	variant: XmlOrderVariant,
): Promise<string> {
	if (variant.name === "authored") {
		return xml;
	}

	const moddle = new BpmnModdle();
	const { rootElement } = await moddle.fromXML(xml);
	const definitions = rootElement as BpmnElementFor<"bpmn:Definitions">;

	definitions.rootElements = variant.reorder(definitions.rootElements || []);

	for (const root of definitions.rootElements) {
		if (isFlowElementsScope(root)) {
			reorderScope(root, variant);
		} else if (isBpmnType(root, "bpmn:Collaboration")) {
			root.participants = variant.reorder(root.participants || []);
			root.messageFlows = variant.reorder(root.messageFlows || []);
			root.artifacts = variant.reorder(root.artifacts || []);
		}
	}

	return (await moddle.toXML(definitions, { format: true })).xml;
}

function reorderScope(
	scope: FlowElementsScope,
	variant: XmlOrderVariant,
): void {
	const elements = scope.flowElements || [];

	scope.flowElements = variant.reorder(elements);
	scope.artifacts = variant.reorder(scope.artifacts || []);
	reorderLaneMembership(scope, variant);

	for (const element of elements) {
		if (isBpmnType(element, "bpmn:FlowNode")) {
			element.incoming = variant.reorder(element.incoming || []);
			element.outgoing = variant.reorder(element.outgoing || []);
		}
		if (isBpmnType(element, "bpmn:Activity")) {
			element.dataInputAssociations = variant.reorder(
				element.dataInputAssociations || [],
			);
			element.dataOutputAssociations = variant.reorder(
				element.dataOutputAssociations || [],
			);
		}
		if (isBpmnType(element, "bpmn:SubProcess")) {
			reorderScope(element, variant);
		}
	}
}

function reorderLaneMembership(
	scope: FlowElementsScope,
	variant: XmlOrderVariant,
): void {
	if (!isBpmnType(scope, "bpmn:Process")) {
		return;
	}

	for (const laneSet of scope.laneSets || []) {
		reorderLaneSetMembership(laneSet, variant);
	}
}

function reorderLaneSetMembership(
	laneSet: ModdleElement<BpmnLaneSet>,
	variant: XmlOrderVariant,
): void {
	for (const lane of laneSet.lanes || []) {
		lane.flowNodeRef = variant.reorder(lane.flowNodeRef || []);

		if (lane.childLaneSet) {
			reorderLaneSetMembership(lane.childLaneSet, variant);
		}
	}
}

function hashString(value: string, seed: number): number {
	let hash = (seed ^ 0x811c_9dc5) >>> 0;

	for (let index = 0; index < value.length; index++) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 0x0100_0193) >>> 0;
	}

	return hash;
}

// mulberry32: small, fast, and well distributed for test shuffles.
function createRandom(seed: number): () => number {
	let state = seed >>> 0;

	return () => {
		state = (state + 0x6d2b_79f5) >>> 0;

		let value = state;

		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);

		return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000;
	};
}

function elementKey(element: BpmnElement): string {
	return `${element.id || ""}:${element.$type}`;
}

function isFlowElementsScope(
	element: BpmnElement,
): element is FlowElementsScope {
	return (
		isBpmnType(element, "bpmn:Process") ||
		isBpmnType(element, "bpmn:SubProcess")
	);
}
