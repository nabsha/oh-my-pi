/**
 * Behavior coverage for Task 3: managed sessions projected into the Agent
 * Hub roster and persistence layer. Exercises every brief bullet against
 * the real `ManagedSessionHost` + `AgentHubOverlayComponent` pair (no
 * partial `AgentSession` mocks) — a fake `ManagedSessionActivationAdapter`
 * is the only test double, matching the seam `ManagedSessionHost` itself
 * defines for this purpose.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentHubOverlayComponent } from "@oh-my-pi/pi-coding-agent/modes/components/agent-hub";
import type { AgentTranscriptViewer } from "@oh-my-pi/pi-coding-agent/modes/components/agent-transcript-viewer";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/modes/session-observer-registry";
import { initTheme } from "@oh-my-pi/pi-coding-agent/modes/theme/theme";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	MANAGED_SESSION_RESTORE_FAILED_NOTICE,
	type ManagedSessionActivationAdapter,
	ManagedSessionHost,
} from "@oh-my-pi/pi-coding-agent/session/managed-session-host";
import { TempDir } from "@oh-my-pi/pi-utils";

const PARENT_ID = MAIN_AGENT_ID;

async function stageAndActivate(
	host: Pick<ManagedSessionHost, "stageManagedSessionBinding" | "activateManagedSession">,
	options: Parameters<ManagedSessionHost["stageManagedSessionBinding"]>[0],
): Promise<void> {
	await host.stageManagedSessionBinding(options);
	await host.activateManagedSession(options.sessionRef, options.attemptId);
}

/** Activation adapter whose five stages all commit trivially, publishing the session `active` with a fixed `ownerRef`. */
function fakeActivationAdapter(
	sendMessage: (content: string, options?: { deliverAs?: "steer" | "followUp" }) => Promise<void> = () =>
		Promise.reject(new Error("unused")),
): ManagedSessionActivationAdapter {
	const noRollback = async () => {};
	return {
		installProtectedBinding: async () => ({ value: undefined, rollback: noRollback }),
		injectInitialContext: async () => ({ value: undefined, rollback: noRollback }),
		registerWithHub: async () => ({ value: { ownerRef: "owner-1" }, rollback: noRollback }),
		createAgentLoop: async () => ({
			value: {
				sendMessage,
				focus: () => Promise.reject(new Error("unused")),
				start: () => Promise.reject(new Error("unused")),
				tool: () => Promise.reject(new Error("unused")),
				terminate: async () => {},
			},
			rollback: noRollback,
		}),
		scheduleFirstTurn: async () => ({ value: undefined, rollback: noRollback }),
	};
}

function createHost(tempDir: TempDir, activationAdapter?: ManagedSessionActivationAdapter): ManagedSessionHost {
	return new ManagedSessionHost({
		cwd: tempDir.path(),
		sessionDir: tempDir.join("sessions"),
		activationAdapter,
	});
}

/** Builds a hub with Main pre-registered and the given managed-session host wired in, mirroring `makeHub` in agent-hub-activate.test.ts. `ui` lets a test capture the fullscreen transcript viewer `openChat` shows, mirroring the `ui.showOverlay` capture convention in agent-hub-activate.test.ts. */
function makeHub(
	managedSessions: ManagedSessionHost,
	focusAgent?: (id: string) => Promise<void>,
	ui?: { showOverlay: (component: unknown) => { hide: () => void }; setFocus: (target: unknown) => void },
	onRender?: () => void,
) {
	const registry = new AgentRegistry();
	registry.register({
		id: PARENT_ID,
		displayName: "Main",
		kind: "sub",
		parentId: "Main",
		session: { subscribe: () => () => {} } as never,
		sessionFile: null,
		status: "running",
	});
	let renderRequested = 0;
	const focusCalls: string[] = [];
	const hub = new AgentHubOverlayComponent({
		registry,
		settings: Settings.isolated(),
		observers: new SessionObserverRegistry(),
		hubKeys: [],
		onDone: () => {},
		requestRender: () => {
			renderRequested += 1;
			onRender?.();
		},
		irc: new IrcBus(),
		managedSessions,
		ui: ui as never,
		focusAgent:
			focusAgent ??
			(async (id: string) => {
				focusCalls.push(id);
			}),
	});
	return { hub, registry, focusCalls, renderRequested: () => renderRequested };
}

beforeEach(async () => {
	initTheme();
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	resetSettingsForTest();
});

describe("managed sessions in the Agent Hub", () => {
	it("appears beneath the parent session with its stable activity label", async () => {
		using tempDir = TempDir.createSync("@omp-managed-hub-roster-");
		const host = createHost(tempDir);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: PARENT_ID,
			attemptId: "attempt-roster",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
			activityLabel: "Deploy staging",
		});

		const { hub, registry } = makeHub(host);
		hub.dispose();

		const ref = registry.get(sessionRef);
		expect(ref).toBeDefined();
		expect(ref?.parentId).toBe(PARENT_ID);
		expect(ref?.displayName).toBe("Deploy staging");
		expect(ref?.kind).toBe("sub");
	});

	it("exposes transcript/tool activity and focus, steer, park, resume, terminate controls", async () => {
		using tempDir = TempDir.createSync("@omp-managed-hub-controls-");
		const adapter = fakeActivationAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: PARENT_ID,
			attemptId: "attempt-controls",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
			activityLabel: "Run migration",
		});
		await stageAndActivate(host, {
			sessionRef,
			attemptId: "attempt-controls",
			privateBinding: new Uint8Array([1, 2, 3]),
			initialContext: "go",
		});

		const { hub, registry } = makeHub(host);

		// Activity: a non-empty, work-aware activity gist is projected onto the row.
		const ref = registry.get(sessionRef);
		expect(ref?.activity).toBeTruthy();
		// Status: `active` has no observer-measured runtime, so it projects as `idle`, not `running`.
		expect(ref?.status).toBe("idle");

		// Steer: covered end-to-end via the real editor/submit UI path in
		// "routes an editor submit on a managed row through ManagedSessionHost.steerManagedSession" below —
		// calling the Hub method directly here would only prove the private
		// helper works, not that the viewer actually reaches it.

		// Park / resume: Hub-local visibility toggle, round-trips through the host.
		host.parkManagedSession(sessionRef);
		expect(host.listSessions().find(s => s.sessionRef === sessionRef)?.state).toBe("parked");
		host.resumeManagedSession(sessionRef);
		expect(host.listSessions().find(s => s.sessionRef === sessionRef)?.state).toBe("active");

		// Terminate: live control surface accepts the id; host settles it.
		await host.terminateManagedSession(sessionRef);
		expect(host.listSessions().some(session => session.sessionRef === sessionRef)).toBe(false);
		hub.dispose();
	});

	it("routes an editor submit on a managed row through ManagedSessionHost.steerManagedSession", async () => {
		using tempDir = TempDir.createSync("@omp-managed-hub-steer-ui-");
		const promptEntered = Promise.withResolvers<void>();
		const promptGate = Promise.withResolvers<never>();
		const adapter = fakeActivationAdapter(() => {
			promptEntered.resolve();
			return promptGate.promise;
		});
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: PARENT_ID,
			attemptId: "attempt-steer-ui",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
			activityLabel: "Deploy staging",
		});
		await stageAndActivate(host, {
			sessionRef,
			attemptId: "attempt-steer-ui",
			privateBinding: new Uint8Array([1, 2, 3]),
			initialContext: "go",
		});

		let viewer: AgentTranscriptViewer | undefined;
		let resolveNoticeRender = false;
		const noticeRendered = Promise.withResolvers<void>();
		const { hub } = makeHub(
			host,
			undefined,
			{
				showOverlay: component => {
					viewer = component as AgentTranscriptViewer;
					return { hide: () => {} };
				},
				setFocus: () => {},
			},
			() => {
				if (resolveNoticeRender && viewer && Bun.stripANSI(viewer.render(120).join("\n")).includes("unused")) {
					noticeRendered.resolve();
				}
			},
		);

		// Real UI path: open the managed row's chat view and submit through its
		// editor exactly as a user would — never call either steer method directly.
		hub.openChat(sessionRef);
		expect(viewer).toBeDefined();
		for (const ch of "resume the run") viewer!.handleInput(ch);
		viewer!.handleInput("\r");
		await promptEntered.promise;
		resolveNoticeRender = true;
		promptGate.reject(new Error("unused"));
		await noticeRendered.promise;

		// The prompt rejection can only surface here when the editor submission
		// reaches ManagedSessionHost rather than the generic lifecycle path.
		expect(Bun.stripANSI(viewer!.render(120).join("\n"))).toContain("unused");

		hub.dispose();
	});

	it("leaves project-main as the ambient editor after creation and activation", async () => {
		using tempDir = TempDir.createSync("@omp-managed-hub-ambient-");
		const adapter = fakeActivationAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: PARENT_ID,
			attemptId: "attempt-ambient",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});
		await stageAndActivate(host, {
			sessionRef,
			attemptId: "attempt-ambient",
			privateBinding: new Uint8Array([1, 2, 3]),
			initialContext: "go",
		});

		const { hub, focusCalls } = makeHub(host);

		// Select the managed row (below Main) and activate it with Enter — the
		// real key path a user takes, not a direct private-method call.
		hub.handleInput("j");
		hub.handleInput("\r");
		await Promise.resolve();

		// Activating the managed row must never call `focusAgent` — that would
		// steal the main view away from whatever the user is editing. project-main
		// stays the ambient editor; the managed session opens its own chat view instead.
		expect(focusCalls).toHaveLength(0);
		hub.dispose();
	});

	it("survives OMP restart and remains addressable", async () => {
		using tempDir = TempDir.createSync("@omp-managed-hub-restart-");
		const host1 = createHost(tempDir);
		const { sessionRef } = await host1.createManagedSession({
			parentSessionRef: PARENT_ID,
			attemptId: "attempt-restart",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
			activityLabel: "Restartable activity",
		});

		// Simulate process restart: a fresh host + fresh hub over the same session dir.
		const host2 = createHost(tempDir);
		await host2.restoreFromDisk();
		const { hub, registry } = makeHub(host2);
		hub.dispose();

		const ref = registry.get(sessionRef);
		expect(ref).toBeDefined();
		expect(ref?.displayName).toBe("Restartable activity");
		expect(ref?.parentId).toBe(PARENT_ID);
	});

	it("fails closed on restart: a persisted-active session without a restore adapter parks with an actionable notice", async () => {
		using tempDir = TempDir.createSync("@omp-managed-hub-failclosed-");
		const adapter = fakeActivationAdapter();
		const host1 = createHost(tempDir, adapter);
		const { sessionRef } = await host1.createManagedSession({
			parentSessionRef: PARENT_ID,
			attemptId: "attempt-failclosed",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});
		await stageAndActivate(host1, {
			sessionRef,
			attemptId: "attempt-failclosed",
			privateBinding: new Uint8Array([1, 2, 3]),
			initialContext: "go",
		});
		expect(host1.listSessions().find(s => s.sessionRef === sessionRef)?.state).toBe("active");

		// Restart with no restoreAdapter configured: authority can never be reconstructed.
		const host2 = createHost(tempDir);
		await host2.restoreFromDisk();

		const restored = host2.listSessions().find(s => s.sessionRef === sessionRef);
		expect(restored).toBeDefined();
		expect(restored?.state).toBe("parked");
		expect(restored?.notice).toBe(MANAGED_SESSION_RESTORE_FAILED_NOTICE);

		// Fail-closed, not silently active or silently dropped: the Hub row reflects the same parked+notice state, not a live one.
		const { hub, registry } = makeHub(host2);
		hub.dispose();
		const ref = registry.get(sessionRef);
		expect(ref?.status).not.toBe("running");
	});

	it("disappears from the live roster only after settled termination while persisted history remains discoverable", async () => {
		using tempDir = TempDir.createSync("@omp-managed-hub-history-");
		const host = createHost(tempDir);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: PARENT_ID,
			attemptId: "attempt-history",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
			activityLabel: "Retained activity",
		});

		const { hub, registry } = makeHub(host);
		expect(registry.get(sessionRef)).toBeDefined();

		// Settle termination while this same Hub instance is still live.
		await host.terminateManagedSession(sessionRef);
		expect(host.listSessions().find(s => s.sessionRef === sessionRef)).toBeUndefined();

		// The live row is gone from the host's live set, but the Hub still surfaces it — as history, not as an active row.
		const historicalRef = registry.get(sessionRef);
		expect(historicalRef).toBeDefined();
		expect(historicalRef?.status).not.toBe("running");
		expect(historicalRef?.status).not.toBe("idle");
		hub.dispose();

		// A brand-new process (fresh host + fresh hub) discovers the same terminated session from disk.
		const host2 = createHost(tempDir);
		await host2.restoreFromDisk();
		const { hub: hub2, registry: registry2 } = makeHub(host2);
		await hub2.managedHistoryReady;
		hub2.dispose();

		const persisted = registry2.get(sessionRef);
		expect(persisted).toBeDefined();
		expect(persisted?.displayName).toBe("Retained activity");
		expect(persisted?.status).not.toBe("running");

		// Never resurfaces as live via listSessions() on the fresh host either.
		expect(host2.listSessions().find(s => s.sessionRef === sessionRef)).toBeUndefined();
	});
});
