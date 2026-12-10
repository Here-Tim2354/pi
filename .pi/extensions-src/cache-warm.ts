import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

interface CacheWarmRule {
	match: string;
	minIdlePromptTokens: number;
	maxIdleWarms: number;
}

function matchesModelPattern(pattern: string, modelKey: string): boolean {
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
	return new RegExp(`^${escaped}$`).test(modelKey);
}

function findMatchingRule(settings: unknown, modelKey: string): CacheWarmRule | undefined {
	if (typeof settings !== "object" || settings === null) return undefined;
	const cacheWarm = (settings as { cacheWarm?: unknown }).cacheWarm;
	if (typeof cacheWarm !== "object" || cacheWarm === null) return undefined;
	const rules = (cacheWarm as { rules?: unknown }).rules;
	if (!Array.isArray(rules)) return undefined;
	for (const raw of rules) {
		if (typeof raw !== "object" || raw === null) continue;
		const { match, minIdlePromptTokens, maxIdleWarms } = raw as Record<string, unknown>;
		if (
			typeof match === "string" &&
			match.length > 0 &&
			typeof minIdlePromptTokens === "number" &&
			Number.isFinite(minIdlePromptTokens) &&
			minIdlePromptTokens >= 0 &&
			typeof maxIdleWarms === "number" &&
			Number.isInteger(maxIdleWarms) &&
			maxIdleWarms >= 0 &&
			matchesModelPattern(match, modelKey)
		) {
			return { match, minIdlePromptTokens, maxIdleWarms };
		}
	}
	return undefined;
}

function readIdleWarmState(entries: SessionEntry[]): { promptTokens: number; warmCount: number } {
	let warmCount = 0;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type === "usage" && entry.kind === "cache_warm") {
			warmCount++;
			continue;
		}
		if (entry.type === "compaction" || entry.type === "branch_summary") {
			return { promptTokens: 0, warmCount };
		}
		if (entry.type === "message" && entry.message.role === "assistant") {
			const { input, cacheRead, cacheWrite } = entry.message.usage;
			return { promptTokens: input + cacheRead + cacheWrite, warmCount };
		}
	}
	return { promptTokens: 0, warmCount };
}

export default function (pi: ExtensionAPI): void {
	pi.on("cache_warming_decision", (event, ctx) => {
		if (!ctx.isIdle() || !ctx.model) return;
		const rule = findMatchingRule(pi.getSettings(), `${ctx.model.provider}/${ctx.model.id}`);
		if (!rule) return;
		if (event.missCost <= event.warmCost) return { action: "stop" };
		const { promptTokens, warmCount } = readIdleWarmState(ctx.sessionManager.getBranch());
		return {
			action: promptTokens >= rule.minIdlePromptTokens && warmCount < rule.maxIdleWarms ? "warm" : "stop",
		};
	});
}
