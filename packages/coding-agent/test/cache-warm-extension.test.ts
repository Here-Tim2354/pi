import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type Usage,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cacheWarmExtension from "../../../.pi/extensions-src/cache-warm.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { CacheWarmingDecisionEvent } from "../src/core/cache-warmer.ts";
import { loadExtensions } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionActions, ExtensionContextActions } from "../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { type Settings, SettingsManager } from "../src/core/settings-manager.ts";
import { createInMemoryModelRegistry, createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";

const extensionPath = fileURLToPath(new URL("../../../.pi/extensions-src/cache-warm.ts", import.meta.url));

const jiaqingArgon: Model<"google-generative-ai"> = {
	id: "gemini-4-argon",
	name: "Gemini 4 Argon",
	api: "google-generative-ai",
	provider: "jiaqing",
	baseUrl: "https://capture.invalid/v1beta",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
	promptCache: { short: 300 },
	contextWindow: 600_000,
	maxTokens: 65_536,
};

const jiaqingCarbon: Model<"google-generative-ai"> = {
	...jiaqingArgon,
	id: "gemini-4-carbon",
	name: "Gemini 4 Carbon",
};

const codexSol: Model<"openai-codex-responses"> = {
	id: "gpt-6.1-sol",
	name: "GPT 6.1 Sol",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://capture.invalid/codex",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
	promptCache: { short: 86_400 },
	contextWindow: 400_000,
	maxTokens: 64_000,
};

const warmUsage: Usage = {
	input: 0,
	output: 1,
	cacheRead: 180_000,
	cacheWrite: 0,
	totalTokens: 180_001,
	cost: { input: 0, output: 0.00001, cacheRead: 0.018, cacheWrite: 0, total: 0.01801 },
};

function assistantMessage(model: Model<Api>, promptTokens: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 1,
			cacheRead: promptTokens,
			cacheWrite: 0,
			totalTokens: promptTokens + 1,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("cache-warm extension", () => {
	let tempDir: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-cache-warm-ext-"));
		cwd = join(tempDir, "project");
		agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		vi.useRealTimers();
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("applies ordered settings.json rules only to matching idle models and preserves core decisions elsewhere", async () => {
		const loaded = await loadExtensions([extensionPath], process.cwd());
		expect(loaded.errors).toEqual([]);

		const sessionManager = SessionManager.inMemory();
		const modelRegistry = await createInMemoryModelRegistry(AuthStorage.inMemory());
		const runner = new ExtensionRunner(
			loaded.extensions,
			loaded.runtime,
			process.cwd(),
			sessionManager,
			modelRegistry,
		);

		let currentModel: Model<Api> | undefined = jiaqingArgon;
		let idle = true;
		let settings: Record<string, unknown> = {
			cacheWarm: {
				rules: [
					{ match: "jiaqing/gemini-4-carbon", minIdlePromptTokens: 200_000, maxIdleWarms: 2 },
					{ match: "jiaqing/*", minIdlePromptTokens: 150_000, maxIdleWarms: 5 },
				],
			},
		};

		const actions: ExtensionActions = {
			sendMessage: () => {},
			sendUserMessage: () => {},
			appendEntry: () => {},
			appendUsage: () => {},
			setSessionName: () => {},
			getSessionName: () => undefined,
			setLabel: () => {},
			getActiveTools: () => [],
			getAllTools: () => [],
			getSettings: () => settings as Settings,
			setActiveTools: () => {},
			refreshTools: () => {},
			getCommands: () => [],
			setModel: async () => false,
			getThinkingLevel: () => "medium",
			setThinkingLevel: () => {},
		};
		const contextActions: ExtensionContextActions = {
			getModel: () => currentModel,
			getScopedModels: () => [],
			isIdle: () => idle,
			isProjectTrusted: () => true,
			getSignal: () => undefined,
			abort: () => {},
			hasPendingMessages: () => false,
			shutdown: () => {},
			getContextUsage: () => undefined,
			compact: () => {},
			getSystemPrompt: () => "",
		};
		runner.bindCore(actions, contextActions);

		const idleEvent: CacheWarmingDecisionEvent = {
			type: "cache_warming_decision",
			warmCost: 0.018,
			missCost: 0.342,
			continuationProbability: 0.15,
			action: "stop",
		};

		// Exact 149,999 / 150,000 / 150,001 boundary checks on jiaqing/gemini-4-argon.
		sessionManager.appendMessage(assistantMessage(jiaqingArgon, 149_999));
		expect(await runner.emitCacheWarmingDecision({ ...idleEvent, action: "warm" })).toBe("stop");

		// While streaming (!isIdle), extension does not override Pi's own decision.
		idle = false;
		expect(await runner.emitCacheWarmingDecision({ ...idleEvent, action: "warm" })).toBe("warm");
		expect(await runner.emitCacheWarmingDecision({ ...idleEvent, action: "stop" })).toBe("stop");
		idle = true;

		sessionManager.appendMessage(assistantMessage(jiaqingArgon, 150_000));
		expect(await runner.emitCacheWarmingDecision(idleEvent)).toBe("warm");

		sessionManager.appendMessage(assistantMessage(jiaqingArgon, 150_001));
		expect(await runner.emitCacheWarmingDecision({ ...idleEvent, missCost: 0.01, warmCost: 0.02 })).toBe("stop");

		for (let index = 0; index < 5; index++) {
			expect(await runner.emitCacheWarmingDecision(idleEvent)).toBe("warm");
			sessionManager.appendUsage("cache_warm", jiaqingArgon.provider, jiaqingArgon.id, warmUsage);
		}
		expect(await runner.emitCacheWarmingDecision(idleEvent)).toBe("stop");

		// Specific rule listed earlier overrides wildcard rule for jiaqing/gemini-4-carbon.
		currentModel = jiaqingCarbon;
		sessionManager.appendMessage(assistantMessage(jiaqingCarbon, 180_000));
		expect(await runner.emitCacheWarmingDecision({ ...idleEvent, action: "warm" })).toBe("stop");
		sessionManager.appendMessage(assistantMessage(jiaqingCarbon, 200_000));
		expect(await runner.emitCacheWarmingDecision(idleEvent)).toBe("warm");
		sessionManager.appendUsage("cache_warm", jiaqingCarbon.provider, jiaqingCarbon.id, warmUsage);
		expect(await runner.emitCacheWarmingDecision(idleEvent)).toBe("warm");
		sessionManager.appendUsage("cache_warm", jiaqingCarbon.provider, jiaqingCarbon.id, warmUsage);
		expect(await runner.emitCacheWarmingDecision(idleEvent)).toBe("stop");

		// Compaction acts as a barrier until a post-compaction assistant response exists.
		sessionManager.appendMessage(assistantMessage(jiaqingArgon, 220_000));
		currentModel = jiaqingArgon;
		sessionManager.appendCompaction("compacted", null, 220_000);
		expect(await runner.emitCacheWarmingDecision({ ...idleEvent, action: "warm" })).toBe("stop");

		// Unmatched models (e.g. openai-codex/gpt-6.1-sol) pass through untouched.
		currentModel = codexSol;
		sessionManager.appendMessage(assistantMessage(codexSol, 80_000));
		expect(await runner.emitCacheWarmingDecision({ ...idleEvent, action: "warm" })).toBe("warm");
		expect(await runner.emitCacheWarmingDecision({ ...idleEvent, action: "stop" })).toBe("stop");

		// Empty or missing cacheWarm settings also leave core decisions untouched.
		settings = {};
		currentModel = jiaqingArgon;
		sessionManager.appendMessage(assistantMessage(jiaqingArgon, 180_000));
		expect(await runner.emitCacheWarmingDecision({ ...idleEvent, action: "stop" })).toBe("stop");
	});

	it("warms matching 150K+ idle prompts up to 5 times end-to-end and stops early on cache miss", async () => {
		vi.useFakeTimers();
		const settingsManager = SettingsManager.inMemory({
			cacheWarming: "idle",
			cacheWarm: {
				rules: [{ match: "jiaqing/*", minIdlePromptTokens: 150_000, maxIdleWarms: 5 }],
			},
		} as Partial<Settings>);
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			extensionFactories: [
				cacheWarmExtension,
				(pi) => {
					pi.on("turn_end", () => undefined);
					pi.on("agent_before_settle", () => undefined);
				},
			],
		});
		await resourceLoader.reload();

		const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
		await authStorage.modify(jiaqingArgon.provider, async () => ({ type: "api_key", key: "test-api-key" }));
		const modelRegistry = await createModelRegistry(authStorage, join(agentDir, "models.json"));
		let calls = 0;
		let missNextWarm = false;
		modelRegistry.registerProvider(jiaqingArgon.provider, {
			api: jiaqingArgon.api,
			streamSimple: () => {
				calls++;
				const stream = createAssistantMessageEventStream();
				if (missNextWarm) {
					const missed = assistantMessage(jiaqingArgon, 0);
					missed.usage = {
						input: 180_000,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 180_001,
						cost: { input: 0.36, output: 0.00001, cacheRead: 0, cacheWrite: 0, total: 0.36001 },
					};
					stream.end(missed);
					return stream;
				}
				stream.end(assistantMessage(jiaqingArgon, 180_000));
				return stream;
			},
		});

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: jiaqingArgon,
			modelRuntime: getModelRuntime(modelRegistry),
			settingsManager,
			sessionManager: SessionManager.inMemory(cwd),
			resourceLoader,
		});
		try {
			await session.prompt("initial prompt");
			expect(calls).toBe(1);

			for (let warm = 1; warm <= 5; warm++) {
				await vi.advanceTimersByTimeAsync(270_000);
				expect(calls).toBe(1 + warm);
			}
			await vi.advanceTimersByTimeAsync(270_000);
			expect(calls).toBe(6);
			expect(session.cacheWarmingStatus?.state).toBe("inactive");

			await session.prompt("follow-up prompt");
			expect(calls).toBe(7);
			missNextWarm = true;
			await vi.advanceTimersByTimeAsync(270_000);
			expect(calls).toBe(8);
			expect(session.cacheWarmingStatus).toMatchObject({
				state: "inactive",
				reason: "cache refresh missed",
			});
			await vi.advanceTimersByTimeAsync(270_000);
			expect(calls).toBe(8);
		} finally {
			session.dispose();
			modelRegistry.unregisterProvider(jiaqingArgon.provider);
		}
	});
});
