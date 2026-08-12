/**
 * Focused production-composition coverage for the seam that was missing
 * before this change: `main.ts`'s `wireManagedSessionHost` instantiating one
 * real `ManagedSessionHost` (backed by the real `ProductionManagedSessionActivationAdapter`)
 * for the running primary session, granting the four trusted-only
 * `ExtensionCommandContext` facade fields (`managedSessions`,
 * `currentSessionRef`, `injectContext`, `isPrimarySession`) to trusted
 * command handlers only, and feeding the same host into the Agent Hub the
 * way `selector-controller.ts` does.
 *
 * Deliberately NOT re-testing `ManagedSessionHost`'s activation-transaction
 * machinery (`managed-session-delivery.test.ts`) or the Hub's managed-row
 * projection logic (`managed-session-agent-hub.test.ts`) — both already
 * cover those in isolation with fake adapters. This test only proves the
 * wiring: real `AgentSession` + real `ExtensionRunner` + real trusted
 * extension command dispatch + real `ManagedSessionHost` +
 * `ProductionManagedSessionActivationAdapter`, with a stubbed nested
 * `createSession` standing in for the one genuinely external dependency
 * (an actual LLM call) that a unit test must never make live.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { wireManagedSessionHost } from "@oh-my-pi/pi-coding-agent/main";
import { AgentHubOverlayComponent } from "@oh-my-pi/pi-coding-agent/modes/components/agent-hub";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/modes/session-observer-registry";
import { initTheme } from "@oh-my-pi/pi-coding-agent/modes/theme/theme";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

const activeHarnesses: Array<{ session: AgentSession; tempDir: TempDir }> = [];

beforeEach(() => {
	initTheme();
});

afterEach(async () => {
	while (activeHarnesses.length > 0) {
		const harness = activeHarnesses.pop();
		await harness?.session.dispose().catch(() => {});
		harness?.tempDir.removeSync();
	}
});

/**
 * Builds a real primary `AgentSession` with a trusted extension registering
 * one command that captures whatever `ExtensionCommandContext` it is handed
 * at dispatch time — the exact context object `#tryExecuteExtensionCommand`
 * builds via `session.prompt("/…")`, not a synthetic one.
 */
async function buildSession(
	tempDir: TempDir,
): Promise<{
	session: AgentSession;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	capturedCtx: () => ExtensionCommandContext | undefined;
}> {
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	authStorage.setRuntimeApiKey("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	const mock = createMockModel({ responses: [] });
	const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: mock, systemPrompt: ["Test"], tools: [] as AgentTool[], messages: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));

	let capturedCtx: ExtensionCommandContext | undefined;
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(
		pi => {
			pi.registerCommand("probe", {
				handler: async (_args, ctx) => {
					capturedCtx = ctx;
				},
			});
		},
		tempDir.path(),
		new EventBus(),
		runtime,
		"trusted-yarraway-fixture",
	);
	const extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);

	const session = new AgentSession({ agent, sessionManager, settings, modelRegistry, extensionRunner });
	activeHarnesses.push({ session, tempDir });
	return { session, authStorage, modelRegistry, capturedCtx: () => capturedCtx };
}

/** Fake nested `createSession`: stands in for a real LLM-backed `AgentSession` so the real `ProductionManagedSessionActivationAdapter` can install/clear a protected binding and issue (never awaited by the transaction) a first-turn prompt without any live model call. */
function fakeCreateSession(): { createSession: (options: CreateAgentSessionOptions) => Promise<CreateAgentSessionResult>; prompts: string[]; disposed: boolean[] } {
	const prompts: string[] = [];
	const disposed: boolean[] = [];
	const createSession = async (_options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
		let bound: Uint8Array | undefined;
		const fakeChildSession = {
			installProtectedBinding: (binding: Uint8Array) => {
				if (bound) throw new Error("protected binding is already installed for this session");
				bound = binding;
			},
			clearProtectedBinding: () => {
				bound = undefined;
			},
			prompt: async (text: string) => {
				prompts.push(text);
				return true;
			},
			dispose: async () => {
				disposed.push(true);
			},
		} as unknown as AgentSession;
		return { session: fakeChildSession } as unknown as CreateAgentSessionResult;
	};
	return { createSession, prompts, disposed };
}

describe("production managed-session wiring (main.ts composition root)", () => {
	it("grants the four trusted-only facade fields to a trusted extension's command context and none to an ordinary session", async () => {
		using trustedDir = TempDir.createSync("@omp-wiring-trusted-");
		using ordinaryDir = TempDir.createSync("@omp-wiring-ordinary-");

		const trusted = await buildSession(trustedDir);
		const { createSession } = fakeCreateSession();
		await wireManagedSessionHost(trusted.session, true, trustedDir.path(), trustedDir.join("sessions"), {
			createSession,
			authStorage: trusted.authStorage,
			modelRegistry: trusted.modelRegistry,
			settings: Settings.isolated(),
		});
		expect(trusted.session.managedSessionHost).toBeDefined();

		await trusted.session.prompt("/probe");
		const trustedCtx = trusted.capturedCtx();
		expect(trustedCtx?.managedSessions).toBeDefined();
		expect(trustedCtx?.currentSessionRef).toBe(trusted.session.sessionManager.getSessionId());
		expect(trustedCtx?.isPrimarySession).toBe(true);
		expect(typeof trustedCtx?.injectContext).toBe("function");

		// Ordinary session: wireManagedSessionHost is a no-op for trusted=false,
		// so the extension runner is never granted a host and every one of the
		// four fields is structurally absent from the command context — not a
		// stubbed/empty facade, genuinely `undefined`.
		const ordinary = await buildSession(ordinaryDir);
		await wireManagedSessionHost(ordinary.session, false, ordinaryDir.path(), ordinaryDir.join("sessions"), {
			createSession,
			authStorage: ordinary.authStorage,
			modelRegistry: ordinary.modelRegistry,
			settings: Settings.isolated(),
		});
		expect(ordinary.session.managedSessionHost).toBeUndefined();

		await ordinary.session.prompt("/probe");
		const ordinaryCtx = ordinary.capturedCtx();
		expect(ordinaryCtx?.managedSessions).toBeUndefined();
		expect(ordinaryCtx?.currentSessionRef).toBeUndefined();
		expect(ordinaryCtx?.isPrimarySession).toBeUndefined();
		expect(ordinaryCtx?.injectContext).toBeUndefined();
	});

	it("marks a user-created successor session as non-primary for trusted extension commands", async () => {
		using tempDir = TempDir.createSync("@omp-wiring-successor-");
		const trusted = await buildSession(tempDir);
		const { createSession } = fakeCreateSession();
		await wireManagedSessionHost(trusted.session, true, tempDir.path(), tempDir.join("sessions"), {
			createSession,
			authStorage: trusted.authStorage,
			modelRegistry: trusted.modelRegistry,
			settings: Settings.isolated(),
		});

		expect(await trusted.session.newSession()).toBe(true);
		await trusted.session.prompt("/probe");

		const successorCtx = trusted.capturedCtx();
		expect(successorCtx?.isPrimarySession).toBe(false);
		expect(successorCtx?.currentSessionRef).toBe(trusted.session.sessionManager.getSessionId());
	});

	it("restores isPrimarySession once the user switches back to the original transcript", async () => {
		using tempDir = TempDir.createSync("@omp-wiring-roundtrip-");
		const trusted = await buildSession(tempDir);
		const { createSession } = fakeCreateSession();
		await wireManagedSessionHost(trusted.session, true, tempDir.path(), tempDir.join("sessions"), {
			createSession,
			authStorage: trusted.authStorage,
			modelRegistry: trusted.modelRegistry,
			settings: Settings.isolated(),
		});
		// Force the original transcript onto disk before leaving it — switchSession
		// re-derives isPrimarySession from a real header load, and a header can
		// only be reloaded if it was actually materialized.
		await trusted.session.sessionManager.ensureOnDisk();
		const originalSessionRef = trusted.session.sessionManager.getSessionId();
		const originalSessionFile = trusted.session.sessionManager.getSessionFile();
		expect(originalSessionFile).toBeDefined();

		expect(await trusted.session.newSession()).toBe(true);
		await trusted.session.prompt("/probe");
		expect(trusted.capturedCtx()?.isPrimarySession).toBe(false);

		expect(await trusted.session.switchSession(originalSessionFile as string)).toBe(true);
		expect(trusted.session.sessionManager.getSessionId()).toBe(originalSessionRef);
		await trusted.session.prompt("/probe");
		const restoredCtx = trusted.capturedCtx();
		expect(restoredCtx?.isPrimarySession).toBe(true);
		expect(restoredCtx?.currentSessionRef).toBe(originalSessionRef);
	});

	it("creates a dormant child through the trusted facade, activates it via the real production adapter, and projects it into the same Agent Hub while the primary session stays current", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		using tempDir = TempDir.createSync("@omp-wiring-e2e-");

		const { session, authStorage, modelRegistry, capturedCtx } = await buildSession(tempDir);
		const nested = fakeCreateSession();
		await wireManagedSessionHost(session, true, tempDir.path(), tempDir.join("sessions"), {
			createSession: nested.createSession,
			authStorage,
			modelRegistry,
			settings: Settings.isolated(),
		});
		const host = session.managedSessionHost;
		if (!host) throw new Error("expected managedSessionHost to be installed for a trusted session");

		await session.prompt("/probe");
		const ctx = capturedCtx();
		if (!ctx?.managedSessions) throw new Error("expected trusted command context to carry managedSessions facade");

		const primarySessionRefBeforeActivation = session.sessionManager.getSessionId();

		const { sessionRef } = await ctx.managedSessions.createManagedSession({
			parentSessionRef: primarySessionRefBeforeActivation,
			attemptId: "attempt-1",
			kind: "yarraway-activity",
			dormant: true,
		});
		await expect(ctx.managedSessions.managedSessionState(sessionRef, "attempt-1")).resolves.toBe("dormant");

		await ctx.managedSessions.deliverManagedSessionBinding({
			sessionRef,
			attemptId: "attempt-1",
			privateBinding: new Uint8Array([9, 9, 9]),
			initialContext: "start the activity",
		});

		// Activation committed through every real stage of the production
		// adapter, including issuing (fire-and-forget) the first real turn
		// against the nested child session.
		await expect(ctx.managedSessions.managedSessionState(sessionRef, "attempt-1")).resolves.toBe("active");
		expect(nested.prompts).toEqual(["start the activity"]);

		// Hub wiring: construct the overlay exactly as selector-controller.ts
		// does (`managedSessions: this.ctx.session.managedSessionHost`) and
		// confirm the activated child is projected as a roster row.
		const registry = new AgentRegistry();
		const hub = new AgentHubOverlayComponent({
			registry,
			settings: Settings.isolated(),
			observers: new SessionObserverRegistry(),
			hubKeys: [],
			onDone: () => {},
			requestRender: () => {},
			irc: new IrcBus(),
			managedSessions: host,
		});
		try {
			expect(registry.get(sessionRef)?.kind).toBe("sub");
			// Primary-session invariant: activating and projecting the managed
			// child never changed which session is "current" for the runtime —
			// the primary session's own id is untouched.
			expect(session.sessionManager.getSessionId()).toBe(primarySessionRefBeforeActivation);
			expect(ctx.isPrimarySession).toBe(true);
		} finally {
			hub.dispose();
		}

		await ctx.managedSessions.terminateManagedSession(sessionRef);
		expect(nested.disposed).toEqual([true]);
	});
});
