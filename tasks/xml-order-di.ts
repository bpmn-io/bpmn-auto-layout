import { BpmnModdle } from "bpmn-moddle";

import { isBpmndiType } from "../lib/layout/bpmn/Types.js";

export type Bounds = {
	x: number;
	y: number;
	width: number;
	height: number;
};
export type Waypoint = {
	x: number;
	y: number;
};
export type DiSnapshot = {
	edges: Map<string, Waypoint[]>;
	labels: Map<string, Bounds>;
	planes: Map<string, string>;
	shapes: Map<string, Bounds>;
	shapeFlags: Map<string, string>;
};
export type DiDifference = {
	changedEdges: string[];
	changedLabels: string[];
	movedShapes: string[];
	resizedShapes: string[];
};

/**
 * Reads the layout-relevant DI of generated BPMN, keyed by semantic element ID
 * so that it is independent of DI declaration order.
 */
export async function readDiSnapshot(xml: string): Promise<DiSnapshot> {
	const { rootElement } = await new BpmnModdle().fromXML(xml);
	const snapshot: DiSnapshot = {
		edges: new Map(),
		labels: new Map(),
		planes: new Map(),
		shapes: new Map(),
		shapeFlags: new Map(),
	};

	for (const diagram of rootElement.diagrams || []) {
		const plane = diagram.plane;
		const planeId = plane?.bpmnElement?.id ?? "";

		for (const element of plane?.planeElement || []) {
			if (
				!isBpmndiType(element, "bpmndi:BPMNShape") &&
				!isBpmndiType(element, "bpmndi:BPMNEdge")
			) {
				continue;
			}

			const id = element.bpmnElement?.id;

			if (typeof id !== "string") {
				continue;
			}

			snapshot.planes.set(id, planeId);

			if (
				isBpmndiType(element, "bpmndi:BPMNShape") &&
				hasBounds(element.bounds)
			) {
				snapshot.shapes.set(id, element.bounds);
				snapshot.shapeFlags.set(
					id,
					`expanded=${element.isExpanded ?? ""},horizontal=${element.isHorizontal ?? ""}`,
				);
			} else if (
				isBpmndiType(element, "bpmndi:BPMNEdge") &&
				hasWaypoints(element.waypoint)
			) {
				snapshot.edges.set(id, element.waypoint);
			}

			const labelBounds = element.label?.bounds;

			if (hasBounds(labelBounds)) {
				snapshot.labels.set(id, labelBounds);
			}
		}
	}

	return snapshot;
}

/**
 * Serializes a snapshot canonically. Two layouts are identical exactly when
 * their fingerprints are equal.
 */
export function fingerprintDi(snapshot: DiSnapshot): string {
	const entries = [
		...[...snapshot.shapes].map(([id, bounds]) => {
			return `shape ${id} ${formatBounds(bounds)} ${snapshot.shapeFlags.get(id)}`;
		}),
		...[...snapshot.edges].map(([id, waypoints]) => {
			return `edge ${id} ${waypoints.map((point) => `${point.x},${point.y}`).join(" ")}`;
		}),
		...[...snapshot.labels].map(([id, bounds]) => {
			return `label ${id} ${formatBounds(bounds)}`;
		}),
		...[...snapshot.planes].map(([id, planeId]) => {
			return `plane ${id} ${planeId}`;
		}),
	];

	return entries.sort().join("\n");
}

export function diffDi(
	reference: DiSnapshot,
	variant: DiSnapshot,
): DiDifference {
	const changedEdges: string[] = [];
	const changedLabels: string[] = [];
	const movedShapes: string[] = [];
	const resizedShapes: string[] = [];

	for (const id of unionKeys(reference.shapes, variant.shapes)) {
		const referenceBounds = reference.shapes.get(id);
		const variantBounds = variant.shapes.get(id);

		if (!referenceBounds || !variantBounds) {
			movedShapes.push(`${id} (${referenceBounds ? "missing" : "added"})`);
			continue;
		}

		if (
			referenceBounds.x !== variantBounds.x ||
			referenceBounds.y !== variantBounds.y ||
			reference.planes.get(id) !== variant.planes.get(id)
		) {
			movedShapes.push(
				`${id} (${formatShapeMovement(referenceBounds, variantBounds)})`,
			);
		}
		if (
			referenceBounds.width !== variantBounds.width ||
			referenceBounds.height !== variantBounds.height ||
			reference.shapeFlags.get(id) !== variant.shapeFlags.get(id)
		) {
			resizedShapes.push(
				`${id} (${formatShapeResize(referenceBounds, variantBounds)})`,
			);
		}
	}

	for (const id of unionKeys(reference.edges, variant.edges)) {
		const referenceWaypoints = reference.edges.get(id);
		const variantWaypoints = variant.edges.get(id);

		if (
			!referenceWaypoints ||
			!variantWaypoints ||
			!equalWaypoints(referenceWaypoints, variantWaypoints)
		) {
			changedEdges.push(id);
		}
	}

	for (const id of unionKeys(reference.labels, variant.labels)) {
		const referenceBounds = reference.labels.get(id);
		const variantBounds = variant.labels.get(id);

		if (
			!referenceBounds ||
			!variantBounds ||
			formatBounds(referenceBounds) !== formatBounds(variantBounds)
		) {
			changedLabels.push(id);
		}
	}

	return { changedEdges, changedLabels, movedShapes, resizedShapes };
}

function unionKeys<Value>(
	first: Map<string, Value>,
	second: Map<string, Value>,
): string[] {
	return [...new Set([...first.keys(), ...second.keys()])].sort();
}

function formatBounds(bounds: Bounds): string {
	return `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
}

function formatShapeMovement(reference: Bounds, variant: Bounds): string {
	return `dx=${variant.x - reference.x}, dy=${variant.y - reference.y}`;
}

function formatShapeResize(reference: Bounds, variant: Bounds): string {
	return `dw=${variant.width - reference.width}, dh=${variant.height - reference.height}`;
}

function equalWaypoints(first: Waypoint[], second: Waypoint[]): boolean {
	return (
		first.length === second.length &&
		first.every((point, index) => {
			const other = second[index];

			return point.x === other.x && point.y === other.y;
		})
	);
}

function hasBounds(value: unknown): value is Bounds {
	return (
		!!value &&
		typeof value === "object" &&
		"x" in value &&
		"y" in value &&
		"width" in value &&
		"height" in value &&
		typeof value.x === "number" &&
		typeof value.y === "number" &&
		typeof value.width === "number" &&
		typeof value.height === "number"
	);
}

function hasWaypoints(value: unknown): value is Waypoint[] {
	return (
		Array.isArray(value) &&
		value.every((point) => {
			return (
				!!point &&
				typeof point === "object" &&
				"x" in point &&
				"y" in point &&
				typeof point.x === "number" &&
				typeof point.y === "number"
			);
		})
	);
}
