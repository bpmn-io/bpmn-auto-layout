import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { layoutProcess } from "../dist/index.js";
import {
	METRIC_KEYS,
	evaluateMetrics,
	hasBandADefect,
} from "../test/metrics/evaluateMetrics.js";
import { resolveFixturePath } from "./benchmark-fixture.js";
import {
	type DiDifference,
	type DiSnapshot,
	diffDi,
	fingerprintDi,
	readDiSnapshot,
} from "./xml-order-di.js";
import {
	createXmlOrderVariants,
	reorderFlowElements,
} from "./xml-order-variants.js";

type MetricValues = NonNullable<
	Awaited<ReturnType<typeof evaluateMetrics>>["current"]
>;
type FixtureStatus = "invariant" | "order-dependent" | "defect";
type LayoutGroup = {
	defects: string[];
	difference: DiDifference | null;
	fingerprint: string;
	metrics: MetricValues | null;
	snapshot: DiSnapshot;
	variants: string[];
	xml: string;
};
type FixtureReport = {
	errors: Array<{ message: string; variant: string }>;
	fixture: string;
	layouts: LayoutGroup[];
	notes: string[];
	orders: number;
	status: FixtureStatus;
};

const DEFAULT_ORDERS = 20;
const DEFAULT_SEED = 0x5eed;
const USAGE = [
	"Usage: npm run test:xml-order -- <fixture...> [options]",
	"       npm run test:xml-order -- --all [options]",
	"",
	"Options:",
	`  --orders <n>   orders per fixture, including authored, id-ascending, and reversed (default ${DEFAULT_ORDERS})`,
	`  --seed <n>     seed for the shuffled orders (default 0x${DEFAULT_SEED.toString(16)})`,
	"  --details      print layout differences in --all mode",
	"  --json <path>  write a machine-readable report",
].join("\n");

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDirectory = resolve(projectRoot, "test", "fixtures");
const options = parseArguments(process.argv.slice(2));
const fixtures = options.all ? await listNormalFixtures() : options.fixtures;
const variants = createXmlOrderVariants(options.orders, options.seed);
const showDetails = options.details || !options.all;
const reports: FixtureReport[] = [];

console.log(
	`XML-order stress test: ${fixtures.length} fixture(s), ${variants.length} orders each, seed 0x${(options.seed >>> 0).toString(16)}`,
);

for (const fixture of fixtures) {
	const report = await checkFixture(fixture);

	reports.push(report);
	printReport(report, showDetails);
}

printSummary(reports);

if (options.json) {
	const jsonPath = resolve(process.cwd(), options.json);

	await mkdir(dirname(jsonPath), { recursive: true });
	await writeFile(
		jsonPath,
		JSON.stringify(
			{
				orders: variants.length,
				seed: options.seed >>> 0,
				fixtures: reports.map(toJsonReport),
			},
			null,
			2,
		) + "\n",
		"utf8",
	);
	console.log(`Report written to ${jsonPath}`);
}

if (reports.some((report) => report.status !== "invariant")) {
	process.exitCode = 1;
}

async function checkFixture(fixtureArgument: string): Promise<FixtureReport> {
	const { fixturePath, fixtureRelativePath } =
		await resolveFixturePath(fixtureArgument);

	if (fixtureRelativePath.split(/[/\\]/)[0] === "failures") {
		throw new Error("Failure fixtures do not produce XML-order layout output.");
	}

	const fixture = basename(fixtureRelativePath, ".bpmn");
	const fixtureXml = await readFile(fixturePath, "utf8");
	const groups = new Map<string, LayoutGroup>();
	const errors: FixtureReport["errors"] = [];
	const missingDiByVariant = new Map<string, string>();

	for (const variant of variants) {
		try {
			const xml = await reorderFlowElements(fixtureXml, variant);
			const result = await layoutProcess(xml);
			const snapshot = await readDiSnapshot(result.xml);
			const fingerprint = fingerprintDi(snapshot);
			const group = groups.get(fingerprint);

			missingDiByVariant.set(
				variant.name,
				result.warnings
					.filter((warning) => warning.code === "DI_NOT_CREATED")
					.map((warning) => warning.elementId ?? "?")
					.sort()
					.join(", "),
			);

			if (group) {
				group.variants.push(variant.name);
			} else {
				groups.set(fingerprint, {
					defects: [],
					difference: null,
					fingerprint,
					metrics: null,
					snapshot,
					variants: [variant.name],
					xml: result.xml,
				});
			}
		} catch (error) {
			errors.push({
				message: error instanceof Error ? error.message : String(error),
				variant: variant.name,
			});
		}
	}

	const layouts = [...groups.values()];
	const reference = layouts[0];
	const missingDiSets = new Set(missingDiByVariant.values());
	const notes: string[] = [];

	if (missingDiSets.size > 1) {
		for (const [variant, missing] of missingDiByVariant) {
			if (missing) {
				errors.push({ message: `omitted expected DI: ${missing}`, variant });
			}
		}
	} else {
		const [missing] = missingDiSets;

		if (missing) {
			notes.push(`omits DI in every order: ${missing}`);
		}
	}

	for (const layout of layouts) {
		const metrics = await evaluateMetrics(layout.xml);

		layout.metrics = metrics.current;

		if (metrics.error) {
			layout.defects.push(`metrics failed: ${metrics.error}`);
		} else if (hasBandADefect(metrics)) {
			layout.defects.push("Band-A geometry defect");
		}
		if (reference && layout !== reference) {
			layout.difference = diffDi(reference.snapshot, layout.snapshot);
		}
	}

	const status: FixtureStatus =
		errors.length || layouts.some((layout) => layout.defects.length)
			? "defect"
			: layouts.length > 1
				? "order-dependent"
				: "invariant";

	return { errors, fixture, layouts, notes, orders: variants.length, status };
}

function printReport(report: FixtureReport, details: boolean): void {
	const label = report.status === "invariant" ? "PASS" : "FAIL";
	const layoutCount = report.layouts.length;

	console.log(
		`${label}  ${report.fixture}: ${layoutCount} distinct layout${layoutCount === 1 ? "" : "s"} across ${report.orders} orders${report.status === "defect" ? " (defects)" : ""}`,
	);

	for (const error of report.errors) {
		console.log(`        error in ${error.variant}: ${error.message}`);
	}
	for (const note of report.notes) {
		console.log(`        note: ${note}`);
	}

	if (!details || report.status === "invariant") {
		return;
	}

	const referenceMetrics = report.layouts[0]?.metrics ?? null;

	report.layouts.forEach((layout, index) => {
		console.log(
			`        layout ${index + 1}: ${layout.variants.length} order(s) (${formatVariants(layout.variants)})`,
		);
		console.log(`          ${formatMetrics(layout.metrics)}`);

		for (const defect of layout.defects) {
			console.log(`          DEFECT: ${defect}`);
		}

		if (layout.difference) {
			const delta = formatDelta(layout.metrics, referenceMetrics);
			const { changedEdges, changedLabels, movedShapes, resizedShapes } =
				layout.difference;

			console.log(`          vs layout 1: ${delta}`);
			console.log(
				`          ${movedShapes.length} moved shapes, ${resizedShapes.length} resized shapes, ${changedEdges.length} changed edges, ${changedLabels.length} changed labels`,
			);
			printList("moved", movedShapes);
			printList("resized", resizedShapes);
			printList("edges", changedEdges);
		}
	});
}

function printSummary(allReports: FixtureReport[]): void {
	const count = (status: FixtureStatus) =>
		allReports.filter((report) => report.status === status).length;

	console.log("");
	console.log(
		`Summary: ${count("invariant")} invariant, ${count("order-dependent")} order-dependent, ${count("defect")} with defects or errors (of ${allReports.length})`,
	);

	const failing = allReports
		.filter((report) => report.status !== "invariant")
		.sort((a, b) => {
			return (
				b.layouts.length - a.layouts.length ||
				a.fixture.localeCompare(b.fixture)
			);
		});

	if (failing.length < 2) {
		return;
	}

	console.log("");
	console.log("  layouts  crossings  bends    fixture");

	for (const report of failing) {
		console.log(
			`  ${String(report.layouts.length).padStart(7)}  ${formatRange(report, "crossings").padEnd(9)}  ${formatRange(report, "bendCount").padEnd(7)}  ${report.fixture}${report.status === "defect" ? " (defects)" : ""}`,
		);
	}
}

function formatRange(
	report: FixtureReport,
	key: (typeof METRIC_KEYS)[number],
): string {
	const values = report.layouts
		.map((layout) => layout.metrics?.[key])
		.filter((value): value is number => typeof value === "number");

	if (!values.length) {
		return "-";
	}

	const min = Math.min(...values);
	const max = Math.max(...values);

	return min === max ? String(min) : `${min}-${max}`;
}

function formatVariants(names: string[]): string {
	const shown = names.slice(0, 4).join(", ");

	return names.length > 4 ? `${shown}, +${names.length - 4} more` : shown;
}

function printList(label: string, values: string[]): void {
	if (!values.length) {
		return;
	}

	const shown = values.slice(0, 8).join(", ");

	console.log(
		`          ${label}: ${shown}${values.length > 8 ? `, +${values.length - 8} more` : ""}`,
	);
}

function formatMetrics(metrics: MetricValues | null): string {
	if (!metrics) {
		return "no metrics";
	}

	return METRIC_KEYS.map((key) => `${key}=${formatNumber(metrics[key])}`).join(
		", ",
	);
}

function formatDelta(
	metrics: MetricValues | null,
	reference: MetricValues | null,
): string {
	if (!metrics || !reference) {
		return "no metrics";
	}

	const changes = METRIC_KEYS.map(
		(key) => [key, metrics[key] - reference[key]] as const,
	)
		.filter(([, delta]) => delta !== 0)
		.map(
			([key, delta]) => `${key}=${delta > 0 ? "+" : ""}${formatNumber(delta)}`,
		);

	return changes.join(", ") || "no metric changes";
}

function formatNumber(value: number): string {
	return Number.isInteger(value) ? String(value) : value.toFixed(3);
}

function toJsonReport(report: FixtureReport) {
	return {
		errors: report.errors,
		fixture: report.fixture,
		notes: report.notes,
		orders: report.orders,
		status: report.status,
		layouts: report.layouts.map((layout) => ({
			defects: layout.defects,
			difference: layout.difference,
			metrics: layout.metrics,
			variants: layout.variants,
		})),
	};
}

async function listNormalFixtures(): Promise<string[]> {
	const entries = await readdir(fixturesDirectory, { withFileTypes: true });

	return entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".bpmn"))
		.map((entry) => entry.name.replace(/\.bpmn$/, ""))
		.sort();
}

function parseArguments(argumentsList: string[]) {
	const parsed = {
		all: false,
		details: false,
		fixtures: [] as string[],
		json: undefined as string | undefined,
		orders: DEFAULT_ORDERS,
		seed: DEFAULT_SEED,
	};

	for (let index = 0; index < argumentsList.length; index++) {
		const argument = argumentsList[index];

		if (argument === "--all") {
			parsed.all = true;
		} else if (argument === "--details") {
			parsed.details = true;
		} else if (argument === "--orders") {
			parsed.orders = parseInteger(argumentsList[++index], "--orders");
		} else if (argument === "--seed") {
			parsed.seed = parseInteger(argumentsList[++index], "--seed");
		} else if (argument === "--json") {
			parsed.json = requireValue(argumentsList[++index], "--json");
		} else if (argument.startsWith("--")) {
			throw new Error(`Unknown option ${argument}.\n\n${USAGE}`);
		} else {
			parsed.fixtures.push(argument);
		}
	}

	if (parsed.all === parsed.fixtures.length > 0) {
		throw new Error(USAGE);
	}

	return parsed;
}

function parseInteger(value: string | undefined, option: string): number {
	const parsed = Number(requireValue(value, option));

	if (!Number.isInteger(parsed) || parsed < 0) {
		throw new Error(`${option} expects a non-negative integer.`);
	}

	return parsed;
}

function requireValue(value: string | undefined, option: string): string {
	if (value === undefined) {
		throw new Error(`${option} expects a value.`);
	}

	return value;
}
