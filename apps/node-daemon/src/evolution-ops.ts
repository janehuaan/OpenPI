import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./paths.js";

/**
 * Self-evolution signal layer (see docs/self-evolution-adr.md).
 *
 * Two halves that must never be coupled:
 * - `appendEvolutionTurnSample` runs inside every pi turn (main process and worker children). It is
 *   file-only, allocation-free beyond one JSON line, and must never touch SQLite: the worker must
 *   not become a second SQLite writer.
 * - `runEvolutionScan` runs only in the daemon main process on a timer. It reads the metric file,
 *   applies threshold rules, and turns systemic anomalies into `evolution_proposal` action cards.
 *   The proposal is the only product of a signal: signals can never directly produce a change.
 */

export type EvolutionTurnSample = {
	at: string;
	sessionId: string | null;
	worker: boolean;
	outcome: string;
	setupMs: number | null;
	totalMs: number;
	toolCalls: number;
	/** Sum of provider call durations within the turn. */
	modelMs: number | null;
	/** Cumulative non-provider time since the first model call (journal, tools, dispatch). */
	preCallMs: number | null;
};

const METRICS_DIR = () => join(dataDir, "traces");
const metricsPath = () => join(METRICS_DIR(), "turn-metrics.jsonl");
const METRICS_MAX_BYTES = 4 * 1024 * 1024;

export function appendEvolutionTurnSample(entry: EvolutionTurnSample): void {
	try {
		const dir = METRICS_DIR();
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
		const path = metricsPath();
		try {
			if (statSync(path).size > METRICS_MAX_BYTES) renameSync(path, `${path}.old`);
		} catch { /* rotation is best-effort */ }
		appendFileSync(path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
	} catch { /* sampling must never affect a turn */ }
}

export function readRecentEvolutionSamples(maxLines = 400): EvolutionTurnSample[] {
	try {
		const path = metricsPath();
		if (!existsSync(path)) return [];
		const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "");
		const tail = lines.slice(-maxLines);
		const samples: EvolutionTurnSample[] = [];
		for (const line of tail) {
			try {
				const parsed = JSON.parse(line) as EvolutionTurnSample;
				if (typeof parsed.totalMs !== "number") continue;
				samples.push(parsed);
			} catch { /* skip malformed lines */ }
		}
		return samples;
	} catch {
		return [];
	}
}

export type EvolutionProposal = {
	id: string;
	title: string;
	summary: string;
	source: "telemetry";
	rule: string;
	evidence: Record<string, unknown>[];
	hypothesis: string;
	expectedEffect: string;
	suggestedFiles: string[];
	verification: string;
	riskClass: "observation" | "narrow_lane" | "code_change";
};

const nonModelMs = (sample: EvolutionTurnSample): number => Math.max(0, sample.totalMs - (sample.modelMs ?? 0));

function median(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * Threshold rules over the recent sample window. Each rule fires at most once per day (the card id
 * carries the UTC date) and each rule requires a minimum sample count so a single slow turn never
 * raises a proposal on its own.
 */
export function scanEvolutionAnomalies(samples: EvolutionTurnSample[], now = new Date()): EvolutionProposal[] {
	const proposals: EvolutionProposal[] = [];
	const day = now.toISOString().slice(0, 10);
	const recent = samples.filter((sample) => sample.outcome === "completed" && sample.totalMs >= 3_000);

	// Rule 1: provider stalls — model time dominates recent turns.
	const providerWindow = recent.slice(-8);
	if (providerWindow.length >= 4) {
		const modelMedian = median(providerWindow.map((sample) => sample.modelMs ?? 0));
		const modelMax = Math.max(...providerWindow.map((sample) => sample.modelMs ?? 0));
		if (modelMedian >= 60_000 && modelMax >= 90_000) {
			proposals.push({
				id: `card-evo-provider-stall-${day}`,
				title: "自我修复：模型调用持续停滞",
				summary: `最近 ${providerWindow.length} 轮模型段中位数 ${Math.round(modelMedian / 1000)}s、峰值 ${Math.round(modelMax / 1000)}s，上游通道疑似拥塞或缓存未命中。建议核查网关通道并评估 prompt 缓存命中路径。`,
				source: "telemetry",
				rule: "provider_stall",
				evidence: [
					{ window: providerWindow.length, modelMedianMs: Math.round(modelMedian), modelMaxMs: Math.round(modelMax) },
					...providerWindow.slice(-3).map((sample) => ({ at: sample.at, modelMs: sample.modelMs, totalMs: sample.totalMs, preCallMs: sample.preCallMs })),
				],
				hypothesis: "上游网关通道排队/重试，或大 prompt 反复全量 prefill（缓存未命中）",
				expectedEffect: "模型段中位数回落到 <15s；TTFT 恢复亚秒级",
				suggestedFiles: ["apps/node-daemon/src/agent/turn-audit.ts"],
				verification: "对比修复前后 24h 内 modelMedian（traces/turn-metrics.jsonl）",
				riskClass: "observation",
			});
		}
	}

	// Rule 2: turn overhead — non-provider time (tools, journal, dispatch) dominates.
	const overheadWindow = recent.slice(-8);
	if (overheadWindow.length >= 4) {
		const overheadMedian = median(overheadWindow.map(nonModelMs));
		const overheadMax = Math.max(...overheadWindow.map(nonModelMs));
		if (overheadMedian >= 45_000 && overheadMax >= 120_000) {
			proposals.push({
				id: `card-evo-turn-overhead-${day}`,
				title: "自我修复：轮内非模型开销持续偏高",
				summary: `最近 ${overheadWindow.length} 轮非模型段（工具执行 + journal + 调度）中位数 ${Math.round(overheadMedian / 1000)}s、峰值 ${Math.round(overheadMax / 1000)}s。建议为慢工具通道增加分段打点并复核超时预算。`,
				source: "telemetry",
				rule: "turn_overhead",
				evidence: [
					{ window: overheadWindow.length, overheadMedianMs: Math.round(overheadMedian), overheadMaxMs: Math.round(overheadMax) },
					...overheadWindow.slice(-3).map((sample) => ({ at: sample.at, toolCalls: sample.toolCalls, nonModelMs: Math.round(nonModelMs(sample)) })),
				],
				hypothesis: "个别工具（网络扫描/浏览器自动化）无预算约束地占据轮内时间",
				expectedEffect: "非模型段中位数回落到 <20s；慢工具可解释、可预算",
				suggestedFiles: ["apps/node-daemon/src/agent/turn-audit.ts", "apps/node-daemon/src/agent/activity.ts"],
				verification: "对比修复前后 24h 内 overheadMedian（traces/turn-metrics.jsonl）",
				riskClass: "narrow_lane",
			});
		}
	}

	// Rule 3: setup regression — sessions take too long to reach the first token.
	const setupWindow = recent.filter((sample) => sample.setupMs !== null).slice(-10);
	if (setupWindow.length >= 5) {
		const setupMedian = median(setupWindow.map((sample) => sample.setupMs ?? 0));
		if (setupMedian >= 8_000) {
			proposals.push({
				id: `card-evo-setup-regression-${day}`,
				title: "自我修复：会话就绪耗时回归",
				summary: `最近 ${setupWindow.length} 轮 turn 启动到首次模型调用的间隔中位数 ${Math.round(setupMedian / 1000)}s。建议核查 worker 池命中与 MCP 冷启动等待。`,
				source: "telemetry",
				rule: "setup_regression",
				evidence: [
					{ window: setupWindow.length, setupMedianMs: Math.round(setupMedian) },
					...setupWindow.slice(-3).map((sample) => ({ at: sample.at, setupMs: sample.setupMs, worker: sample.worker })),
				],
				hypothesis: "worker 池未命中或 MCP 冷启动占据就绪路径",
				expectedEffect: "就绪间隔中位数回落到 <3s",
				suggestedFiles: ["apps/node-daemon/src/agent/pi-worker-host.ts", "apps/node-daemon/src/agent/mcp-tools.ts"],
				verification: "对比修复前后 24h 内 setupMedian（traces/turn-metrics.jsonl）",
				riskClass: "observation",
			});
		}
	}

	return proposals;
}

/** Scan once, write proposal cards. Returns how many new/refreshed cards were raised. */
export async function runEvolutionScan(): Promise<number> {
	const proposals = scanEvolutionAnomalies(readRecentEvolutionSamples());
	if (proposals.length === 0) return 0;
	const { upsertProactiveActionCard } = await import("./storage.js");
	let raised = 0;
	for (const proposal of proposals) {
		const payload = {
			kind: "evolution_proposal" as const,
			proposal,
		};
		const ok = upsertProactiveActionCard({
			id: proposal.id,
			title: proposal.title,
			summary: proposal.summary,
			actionType: "evolution_proposal",
			payload,
			cooldownMs: 24 * 60 * 60 * 1000,
		});
		if (ok) raised += 1;
	}
	return raised;
}
