import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

// paths.ts resolves dataDir at module-import time, so the isolated AETHER_DIR must be in place
// before the (single) import of the built module. One shared tmp data dir for the whole file.
const isolatedData = await mkdtemp(join(tmpdir(), "aether-evolution-test-"));
process.env.AETHER_DIR = join(isolatedData, "data");
const { appendEvolutionTurnSample, readRecentEvolutionSamples, scanEvolutionAnomalies } = await import("../dist/evolution-ops.js");

const metricsPath = () => join(isolatedData, "data", "traces", "turn-metrics.jsonl");

function sample(overrides = {}) {
	return {
		at: "2026-12-06T16:03:14.615Z",
		sessionId: "s1",
		worker: true,
		outcome: "completed",
		setupMs: 20,
		totalMs: 30_000,
		toolCalls: 2,
		modelMs: 10_000,
		preCallMs: null,
		...overrides,
	};
}

test("evolution sampler writes compact jsonl and exposes it back through the reader", async () => {
	appendEvolutionTurnSample(sample({ totalMs: 1_000 }));
	const raw = await readFile(metricsPath(), "utf8");
	assert.match(raw, /"totalMs":1000/);
	assert.equal(readRecentEvolutionSamples().length, 1);
	const dirMode = (await stat(join(isolatedData, "data", "traces"))).mode & 0o777;
	assert.equal(dirMode, 0o700);
});

test("scan stays silent on healthy traffic, thin windows, and cancelled turns", () => {
	assert.deepEqual(scanEvolutionAnomalies([]), []);
	assert.deepEqual(scanEvolutionAnomalies([sample({ totalMs: 400_000, modelMs: 300_000 })]), [], "a single slow turn must not raise a proposal");
	const healthy = Array.from({ length: 6 }, () => sample({}));
	assert.deepEqual(scanEvolutionAnomalies(healthy), []);
	const cancelled = Array.from({ length: 6 }, () => sample({ outcome: "cancelled", totalMs: 500_000, modelMs: 400_000, setupMs: 20_000 }));
	assert.deepEqual(scanEvolutionAnomalies(cancelled), []);
});

test("provider stall, turn overhead, and setup regression each raise exactly one per-day card", () => {
	const now = new Date("2026-12-06T16:00:00Z");
	const stalledProvider = Array.from({ length: 5 }, (_, i) => sample({
		at: `2026-12-06T1${i}:00:00.000Z`,
		totalMs: 200_000,
		modelMs: 150_000,
		toolCalls: 0,
	}));
	const providerProposals = scanEvolutionAnomalies(stalledProvider, now);
	assert.equal(providerProposals.filter((p) => p.rule === "provider_stall").length, 1);
	assert.equal(providerProposals[0].id, "card-evo-provider-stall-2026-12-06");
	assert.equal(providerProposals[0].riskClass, "observation");
	assert.ok(providerProposals[0].evidence.length > 0);
	// Next day must raise a fresh card, not be suppressed by the old id.
	assert.equal(scanEvolutionAnomalies(stalledProvider, new Date("2026-12-07T16:00:00Z"))[0].id, "card-evo-provider-stall-2026-12-07");

	const heavyTools = Array.from({ length: 5 }, (_, i) => sample({
		at: `2026-12-06T1${i}:00:00.000Z`,
		totalMs: 300_000,
		modelMs: 30_000,
		toolCalls: 12,
	}));
	const overheadProposals = scanEvolutionAnomalies(heavyTools, now);
	assert.equal(overheadProposals.filter((p) => p.rule === "turn_overhead").length, 1);
	assert.equal(overheadProposals[0].riskClass, "narrow_lane");

	const slowSetup = Array.from({ length: 6 }, (_, i) => sample({
		at: `2026-12-06T1${i}:00:00.000Z`,
		totalMs: 40_000,
		modelMs: 20_000,
		setupMs: 12_000,
	}));
	const setupProposals = scanEvolutionAnomalies(slowSetup, now);
	assert.equal(setupProposals.filter((p) => p.rule === "setup_regression").length, 1);
});

test("malformed metric lines are skipped, not fatal", async () => {
	appendEvolutionTurnSample(sample({ totalMs: 2_000 }));
	await writeFile(metricsPath(), "not-json\n{\"totalMs\":\"oops\"}\n", "utf8");
	appendEvolutionTurnSample(sample({ totalMs: 3_000 }));
	const samples = readRecentEvolutionSamples();
	assert.equal(samples.length, 1);
	assert.equal(samples[0].totalMs, 3_000);
});
