/**
 * Focused production-composition coverage for the trusted managed-session
 * facade, live child delivery, exact extension-source propagation, and Agent
 * Hub projection. Ordinary extension contexts remain untrusted and do not
 * receive managed-session fields.
 *
 * Deliberately NOT re-testing `ManagedSessionHost`'s activation-transaction
 * machinery or the Hub's managed-row projection logic — both have isolated
 * coverage. This test proves real AgentSession + ExtensionRunner + trusted
 * extension dispatch + ManagedSessionHost composition with a stubbed nested
 * `createSession` standing in for the external LLM dependency.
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

type ManagedSessionFacade = NonNullable<ExtensionCommandContext["managedSessions"]>;

async function stageAndActivate(
	host: Pick<ManagedSessionFacade, "stageManagedSessionBinding" | "activateManagedSession">,
	options: Parameters<ManagedSessionFacade["stageManagedSessionBinding"]>[0],
): Promise<void> {
	await host.stageManagedSessionBinding(options);
	await host.activateManagedSession(options.sessionRef, options.attemptId);
}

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
async function buildSession(tempDir: TempDir): Promise<{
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
function fakeCreateSession(): {
	createSession: (options: CreateAgentSessionOptions) => Promise<CreateAgentSessionResult>;
	prompts: string[];
	disposed: boolean[];
	options: CreateAgentSessionOptions[];
	childMessages: Array<{
		content: string;
		deliverAs?: "steer" | "followUp";
		durable?: boolean;
		deliveryId?: string;
	}>;
	grants: Array<{ host: unknown; isPrimarySession: boolean; currentSessionRef?: string }>;
} {
	const prompts: string[] = [];
	const disposed: boolean[] = [];
	const options: CreateAgentSessionOptions[] = [];
	const childMessages: Array<{
		content: string;
		deliverAs?: "steer" | "followUp";
		durable?: boolean;
		deliveryId?: string;
	}> = [];
	const grants: Array<{ host: unknown; isPrimarySession: boolean; currentSessionRef?: string }> = [];
	const createSession = async (createOptions: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
		options.push(createOptions);
		let bound: Uint8Array | undefined;
		const fakeChildSession = {
			installProtectedBinding: (binding: Uint8Array) => {
				if (bound) throw new Error("protected binding is already installed for this session");
				bound = binding;
			},
			clearProtectedBinding: () => {
				bound = undefined;
			},
			sendUserMessage: async (
				content: string,
				messageOptions?: {
					deliverAs?: "steer" | "followUp";
					durable?: boolean;
					deliveryId?: string;
				},
			) => {
				childMessages.push({
					content,
					deliverAs: messageOptions?.deliverAs,
					durable: messageOptions?.durable,
					deliveryId: messageOptions?.deliveryId,
				});
			},
			prompt: async (text: string) => {
				prompts.push(text);
				return true;
			},
			dispose: async () => {
				disposed.push(true);
			},
			extensionRunner: {
				grantManagedSessionAccess: (
					host: unknown,
					grantOptions: { isPrimarySession: boolean; currentSessionRef?: string },
				) => {
					grants.push({
						host,
						isPrimarySession: grantOptions.isPrimarySession,
						currentSessionRef: grantOptions.currentSessionRef,
					});
				},
			},
		} as unknown as AgentSession;
		return { session: fakeChildSession } as unknown as CreateAgentSessionResult;
	};
	return { createSession, prompts, disposed, options, childMessages, grants };
}

describe("production managed-session wiring (main.ts composition root)", () => {
	it("reports managed-session contract v2 on the extension factory API", async () => {
		let reportedVersion: number | undefined;
		await loadExtensionFromFactory(
			api => {
				reportedVersion = api.managedSessionApiVersion;
			},
			process.cwd(),
			new EventBus(),
			new ExtensionRuntime(),
		);
		expect(reportedVersion).toBe(2);
	});

	it("grants the trusted-only facade fields to a trusted extension's command context and none to an ordinary session", async () => {
		using trustedDir = TempDir.createSync("@omp-wiring-trusted-");
		using ordinaryDir = TempDir.createSync("@omp-wiring-ordinary-");

		const trusted = await buildSession(trustedDir);
		const { createSession } = fakeCreateSession();
		await wireManagedSessionHost(
			trusted.session,
			true,
			trusted.session.extensionRunner?.getExtensionPaths() ?? [],
			trustedDir.path(),
			trustedDir.join("sessions"),
			{
				createSession,
				authStorage: trusted.authStorage,
				modelRegistry: trusted.modelRegistry,
				settings: Settings.isolated(),
			},
		);
		expect(trusted.session.managedSessionHost).toBeDefined();

		await trusted.session.prompt("/probe");
		const trustedCtx = trusted.capturedCtx();
		expect(trustedCtx?.managedSessions).toBeDefined();
		expect(trustedCtx?.currentSessionRef).toBe(trusted.session.sessionManager.getSessionId());
		expect(trustedCtx?.isPrimarySession).toBe(true);
		expect(typeof trustedCtx?.getProtectedBinding).toBe("function");

		// Ordinary session: wireManagedSessionHost is a no-op for trusted=false,
		// so the extension runner is never granted a host and every one of the
		// four fields is structurally absent from the command context — not a
		// stubbed/empty facade, genuinely `undefined`.
		const ordinary = await buildSession(ordinaryDir);
		await wireManagedSessionHost(
			ordinary.session,
			false,
			ordinary.session.extensionRunner?.getExtensionPaths() ?? [],
			ordinaryDir.path(),
			ordinaryDir.join("sessions"),
			{
				createSession,
				authStorage: ordinary.authStorage,
				modelRegistry: ordinary.modelRegistry,
				settings: Settings.isolated(),
			},
		);
		expect(ordinary.session.managedSessionHost).toBeUndefined();

		await ordinary.session.prompt("/probe");
		const ordinaryCtx = ordinary.capturedCtx();
		expect(ordinaryCtx?.managedSessions).toBeUndefined();
		expect(ordinaryCtx?.currentSessionRef).toBeUndefined();
		expect(ordinaryCtx?.isPrimarySession).toBeUndefined();
		expect(ordinaryCtx?.getProtectedBinding).toBeUndefined();
	});

	it("owns installed protected binding bytes instead of retaining the caller's array", async () => {
		using tempDir = TempDir.createSync("@omp-wiring-binding-copy-");
		const trusted = await buildSession(tempDir);
		const { createSession } = fakeCreateSession();
		await wireManagedSessionHost(
			trusted.session,
			true,
			trusted.session.extensionRunner?.getExtensionPaths() ?? [],
			tempDir.path(),
			tempDir.join("sessions"),
			{
				createSession,
				authStorage: trusted.authStorage,
				modelRegistry: trusted.modelRegistry,
				settings: Settings.isolated(),
			},
		);
		const callerBinding = new Uint8Array([4, 3, 2, 1]);
		trusted.session.installProtectedBinding(callerBinding);

		callerBinding.fill(0);
		await trusted.session.prompt("/probe");

		expect(trusted.capturedCtx()?.getProtectedBinding?.()).toEqual(new Uint8Array([4, 3, 2, 1]));
	});

	it("marks a user-created successor session as non-primary for trusted extension commands", async () => {
		using tempDir = TempDir.createSync("@omp-wiring-successor-");
		const trusted = await buildSession(tempDir);
		const { createSession } = fakeCreateSession();
		await wireManagedSessionHost(
			trusted.session,
			true,
			trusted.session.extensionRunner?.getExtensionPaths() ?? [],
			tempDir.path(),
			tempDir.join("sessions"),
			{
				createSession,
				authStorage: trusted.authStorage,
				modelRegistry: trusted.modelRegistry,
				settings: Settings.isolated(),
			},
		);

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
		await wireManagedSessionHost(
			trusted.session,
			true,
			trusted.session.extensionRunner?.getExtensionPaths() ?? [],
			tempDir.path(),
			tempDir.join("sessions"),
			{
				createSession,
				authStorage: trusted.authStorage,
				modelRegistry: trusted.modelRegistry,
				settings: Settings.isolated(),
			},
		);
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

	it("persists a durable queued delivery before acknowledging it", async () => {
		using tempDir = TempDir.createSync("@omp-wiring-durable-delivery-");
		const { session } = await buildSession(tempDir);

		await session.sendUserMessage("durable managed delivery", { deliverAs: "followUp", durable: true });

		const sessionFile = session.sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("expected a persisted session file");
		expect(await Bun.file(sessionFile).text()).toContain("durable managed delivery");
		expect(session.getQueuedMessages().followUp).toEqual(["durable managed delivery"]);
	});

	it("deduplicates repeated durable managed delivery IDs", async () => {
		using tempDir = TempDir.createSync("@omp-wiring-durable-delivery-dedupe-");
		const { session } = await buildSession(tempDir);
		const options = { deliverAs: "followUp" as const, durable: true, deliveryId: "clarification:rec-question:answer" };

		await session.sendUserMessage("one durable answer", options);
		await session.sendUserMessage("one durable answer", options);

		const sessionFile = session.sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("expected a persisted session file");
		expect((await Bun.file(sessionFile).text()).match(/one durable answer/g)).toHaveLength(1);
		expect(session.getQueuedMessages().followUp).toEqual(["one durable answer"]);
	});

	it("creates a dormant child through the trusted facade, activates it via the real production adapter, and projects it into the same Agent Hub while the primary session stays current", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		using tempDir = TempDir.createSync("@omp-wiring-e2e-");

		const { session, authStorage, modelRegistry, capturedCtx } = await buildSession(tempDir);
		const nested = fakeCreateSession();
		await wireManagedSessionHost(
			session,
			true,
			session.extensionRunner?.getExtensionPaths() ?? [],
			tempDir.path(),
			tempDir.join("sessions"),
			{
				createSession: nested.createSession,
				authStorage,
				modelRegistry,
				settings: Settings.isolated(),
			},
		);
		const host = session.managedSessionHost;
		if (!host) throw new Error("expected managedSessionHost to be installed for a trusted session");
		const parentMessages: Array<{
			content: string;
			deliverAs?: "steer" | "followUp";
			durable?: boolean;
			deliveryId?: string;
		}> = [];
		session.sendUserMessage = async (content, options) => {
			if (typeof content !== "string") throw new Error("expected text parent notification");
			parentMessages.push({
				content,
				deliverAs: options?.deliverAs,
				durable: options?.durable,
				deliveryId: options?.deliveryId,
			});
		};

		await session.prompt("/probe");
		const ctx = capturedCtx();
		if (!ctx?.managedSessions) throw new Error("expected trusted command context to carry managedSessions facade");

		const primarySessionRefBeforeActivation = session.sessionManager.getSessionId();

		const { sessionRef } = await ctx.managedSessions.createManagedSession({
			parentSessionRef: primarySessionRefBeforeActivation,
			attemptId: "attempt-1",
			cwd: tempDir.path(),
			kind: "yarraway-activity",
			dormant: true,
		});
		await expect(ctx.managedSessions.managedSessionState(sessionRef, "attempt-1")).resolves.toBe("dormant");
		await stageAndActivate(ctx.managedSessions, {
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
		expect(nested.options[0]?.preloadedExtensionPaths).toEqual(session.extensionRunner?.getExtensionPaths() ?? []);
		expect(nested.grants).toHaveLength(1);
		expect(nested.grants[0]?.host).toBe(host);
		expect(nested.grants[0]?.isPrimarySession).toBe(false);
		expect(nested.grants[0]?.currentSessionRef).toBe(sessionRef);
		await ctx.managedSessions.sendManagedSessionMessage({
			sessionRef,
			attemptId: "attempt-1",
			content: "child steer",
			deliverAs: "steer",
			deliveryId: "delivery-steer",
		});
		await ctx.managedSessions.sendManagedSessionMessage({
			sessionRef,
			attemptId: "attempt-1",
			content: "child follow-up",
			deliverAs: "followUp",
			deliveryId: "delivery-follow-up",
		});
		expect(nested.childMessages).toEqual([
			{ content: "child steer", deliverAs: "steer", durable: true, deliveryId: "delivery-steer" },
			{
				content: "child follow-up",
				deliverAs: "followUp",
				durable: true,
				deliveryId: "delivery-follow-up",
			},
		]);
		await expect(
			ctx.managedSessions.notifyManagedSessionParent({
				childSessionRef: sessionRef,
				attemptId: "attempt-1",
				content: "forbidden primary notification",
				deliveryId: "delivery-forbidden",
			}),
		).rejects.toThrow("not permitted");
		await host.notifyManagedSessionParent({
			childSessionRef: sessionRef,
			attemptId: "attempt-1",
			content: "parent notification",
			deliveryId: "delivery-parent",
		});
		expect(parentMessages).toEqual([
			{ content: "parent notification", deliverAs: "steer", durable: true, deliveryId: "delivery-parent" },
		]);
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
