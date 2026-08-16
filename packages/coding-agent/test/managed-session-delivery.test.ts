import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import {
	type ManagedSessionActivationAdapter,
	type ManagedSessionActivationContext,
	type ManagedSessionActivationStageResult,
	ManagedSessionHost,
	type ManagedSessionLifecycle,
} from "@oh-my-pi/pi-coding-agent/session/managed-session-host";
import { FileSessionStorage, type WriteTextAtomicOptions } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

type StageName =
	| "installProtectedBinding"
	| "injectInitialContext"
	| "registerWithHub"
	| "createAgentLoop"
	| "scheduleFirstTurn";

const ALL_STAGES: StageName[] = [
	"installProtectedBinding",
	"injectInitialContext",
	"registerWithHub",
	"createAgentLoop",
	"scheduleFirstTurn",
];

function noopLifecycle(): ManagedSessionLifecycle {
	return {
		sendMessage: () => Promise.reject(new Error("unused")),
		focus: () => Promise.reject(new Error("unused")),
		start: () => Promise.reject(new Error("unused")),
		tool: () => Promise.reject(new Error("unused")),
		terminate: async () => {},
	};
}

/** Records every commit/rollback call per stage/sessionRef so tests can assert exactly what ran and what was undone. */
class FakeAdapter implements ManagedSessionActivationAdapter {
	readonly commits: StageName[] = [];
	readonly rollbacks: StageName[] = [];
	readonly hubRows = new Set<string>();
	readonly messages: Array<{ content: string; deliverAs: "steer" | "followUp" | undefined }> = [];
	installedBinding: Uint8Array | undefined;
	readonly lifecycle: ManagedSessionLifecycle = {
		sendMessage: async (content, options) => {
			this.messages.push({ content, deliverAs: options?.deliverAs });
		},
		focus: () => Promise.reject(new Error("unused")),
		start: () => Promise.reject(new Error("unused")),
		tool: () => Promise.reject(new Error("unused")),
		terminate: async () => {},
	};
	firstTurnScheduleCount = 0;
	/** Stage name -> error to throw on the NEXT call to that stage (single-shot). */
	failNext = new Map<StageName, Error>();
	/** Stage name -> gate installed by `blockStage()`; `run()` marks entry then awaits the gate before proceeding. */
	#gates = new Map<StageName, { gate: Promise<void>; markEntered: () => void }>();

	/**
	 * Makes the NEXT call to `stage` block until `release()` is called.
	 * `entered` resolves once the stage has actually been invoked (and is now
	 * parked on the gate), so callers can deterministically sequence a
	 * concurrent `terminateManagedSession()` against a specific in-flight stage.
	 */
	blockStage(stage: StageName): { entered: Promise<void>; release: () => void } {
		let markEntered!: () => void;
		const entered = new Promise<void>(resolve => {
			markEntered = resolve;
		});
		let release!: () => void;
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		this.#gates.set(stage, { gate, markEntered });
		return { entered, release };
	}

	private async run<T>(stage: StageName, value: T): Promise<ManagedSessionActivationStageResult<T>> {
		const gate = this.#gates.get(stage);
		if (gate) {
			this.#gates.delete(stage);
			gate.markEntered();
			await gate.gate;
		}
		const failure = this.failNext.get(stage);
		if (failure) {
			this.failNext.delete(stage);
			throw failure;
		}
		this.commits.push(stage);
		return {
			value,
			rollback: async () => {
				this.rollbacks.push(stage);
			},
		};
	}
	async installProtectedBinding(ctx: ManagedSessionActivationContext) {
		this.installedBinding = ctx.privateBinding;
		return this.run("installProtectedBinding", undefined);
	}

	async injectInitialContext(_ctx: ManagedSessionActivationContext) {
		return this.run("injectInitialContext", undefined);
	}

	async registerWithHub(ctx: ManagedSessionActivationContext) {
		const result = await this.run("registerWithHub", { ownerRef: `owner-${ctx.sessionRef}` });
		if (this.commits[this.commits.length - 1] === "registerWithHub") this.hubRows.add(ctx.sessionRef);
		return {
			...result,
			rollback: async () => {
				this.hubRows.delete(ctx.sessionRef);
				this.rollbacks.push("registerWithHub");
			},
		};
	}

	async createAgentLoop(_ctx: ManagedSessionActivationContext) {
		return this.run("createAgentLoop", this.lifecycle);
	}

	async scheduleFirstTurn(_ctx: ManagedSessionActivationContext, _lifecycle: ManagedSessionLifecycle) {
		const result = await this.run("scheduleFirstTurn", undefined);
		this.firstTurnScheduleCount++;
		return result;
	}
}

class SidecarBlockingStorage extends FileSessionStorage {
	blockNextSidecar = true;

	override async writeTextAtomic(
		filePath: string,
		content: string,
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		await super.writeTextAtomic(filePath, content, options);
		if (this.blockNextSidecar && filePath.endsWith(".jsonl")) {
			this.blockNextSidecar = false;
			fs.mkdirSync(`${filePath}.managed.json`);
		}
	}
}

function createHost(
	tempDir: TempDir,
	adapter?: ManagedSessionActivationAdapter,
	deliverParentMessage?: (parentSessionRef: string, content: string) => Promise<void>,
): ManagedSessionHost {
	return new ManagedSessionHost({
		cwd: tempDir.path(),
		sessionDir: tempDir.join("sessions"),
		activationAdapter: adapter,
		deliverParentMessage,
	});
}

async function stageAndActivate(
	host: ManagedSessionHost,
	options: Parameters<ManagedSessionHost["stageManagedSessionBinding"]>[0],
): Promise<void> {
	await host.stageManagedSessionBinding(options);
	await host.activateManagedSession(options.sessionRef, options.attemptId);
}

async function createDormantSession(host: ManagedSessionHost, attemptId: string, parentSessionRef = "parent-1") {
	return host.createManagedSession({
		parentSessionRef,
		attemptId,
		kind: "yarraway-activity",
		cwd: ".",
		dormant: true,
	});
}

const privateBinding = new Uint8Array([1, 2, 3, 4]);
const initialContext = "initial context payload";

describe("ManagedSessionHost activation transaction", () => {
	it("rolls back attempt ownership and the child file when dormant-sidecar publication fails", async () => {
		using tempDir = TempDir.createSync("@omp-create-sidecar-failure-");
		const storage = new SidecarBlockingStorage();
		const host = new ManagedSessionHost({
			cwd: tempDir.path(),
			sessionDir: tempDir.join("sessions"),
			storage,
		});

		await expect(createDormantSession(host, "attempt-create-publication")).rejects.toThrow();
		expect(host.listSessions()).toHaveLength(0);
		expect(fs.readdirSync(tempDir.join("sessions")).filter(name => name.endsWith(".jsonl"))).toHaveLength(0);

		await expect(createDormantSession(host, "attempt-create-publication")).resolves.toHaveProperty("sessionRef");
	});

	it("rejects delivery as not implemented when no activationAdapter is configured", async () => {
		using tempDir = TempDir.createSync("@omp-activation-no-adapter-");
		const host = createHost(tempDir);
		const { sessionRef } = await createDormantSession(host, "attempt-none");

		await expect(
			stageAndActivate(host, { sessionRef, attemptId: "attempt-none", privateBinding, initialContext }),
		).rejects.toThrow(/not implemented/);
		await expect(host.managedSessionState(sessionRef, "attempt-none")).resolves.toBe("dormant");
	});

	it("reports a durably staged binding through the roster snapshot", async () => {
		using tempDir = TempDir.createSync("@omp-activation-staged-roster-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-staged-roster");


		await host.stageManagedSessionBinding({
			sessionRef,
			attemptId: "attempt-staged-roster",
			privateBinding,
			initialContext,
		});

		expect(host.listSessions().find(session => session.sessionRef === sessionRef)?.state).toBe("staged");
	});
	it("owns a copy of staged binding bytes before invoking the activation adapter", async () => {
		using tempDir = TempDir.createSync("@omp-activation-binding-copy-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-binding-copy");
		const callerBinding = new Uint8Array([9, 8, 7, 6]);
		await host.stageManagedSessionBinding({
			sessionRef,
			attemptId: "attempt-binding-copy",
			privateBinding: callerBinding,
			initialContext,
		});

		callerBinding.fill(0);

		expect(adapter.installedBinding).toEqual(new Uint8Array([9, 8, 7, 6]));
	});

	it("rolls back authority when staged-sidecar publication fails and permits retry", async () => {
		using tempDir = TempDir.createSync("@omp-activation-stage-publish-failure-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-stage-publish-failure");
		const sessionFile = host.listSessions().find(session => session.sessionRef === sessionRef)?.sessionFile;
		if (!sessionFile) throw new Error("expected managed child session file");
		const sidecar = `${sessionFile}.managed.json`;
		fs.rmSync(sidecar);
		fs.mkdirSync(sidecar);

		await expect(
			host.stageManagedSessionBinding({
				sessionRef,
				attemptId: "attempt-stage-publish-failure",
				privateBinding,
				initialContext,
			}),
		).rejects.toThrow();
		expect(adapter.rollbacks).toEqual(["installProtectedBinding"]);
		await expect(host.managedSessionState(sessionRef, "attempt-stage-publish-failure")).resolves.toBe("dormant");

		fs.rmSync(sidecar, { recursive: true });
		await host.stageManagedSessionBinding({
			sessionRef,
			attemptId: "attempt-stage-publish-failure",
			privateBinding,
			initialContext,
		});
		expect(adapter.commits.filter(stage => stage === "installProtectedBinding")).toHaveLength(2);
		await expect(host.managedSessionState(sessionRef, "attempt-stage-publish-failure")).resolves.toBe("staged");
	});

	it("restores an interrupted activation as dormant without invoking active authority restore", async () => {
		using tempDir = TempDir.createSync("@omp-activation-interrupted-restore-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-interrupted-restore");
		await host.stageManagedSessionBinding({
			sessionRef,
			attemptId: "attempt-interrupted-restore",
			privateBinding,
			initialContext,
		});
		const sessionFile = host.listSessions().find(session => session.sessionRef === sessionRef)?.sessionFile;
		if (!sessionFile) throw new Error("expected managed child session file");
		const sidecar = `${sessionFile}.managed.json`;
		const persisted = JSON.parse(fs.readFileSync(sidecar, "utf8")) as Record<string, unknown>;
		fs.writeFileSync(sidecar, `${JSON.stringify({ ...persisted, state: "activating" }, null, 2)}\n`);
		let restoreCalls = 0;
		const restoredHost = new ManagedSessionHost({
			cwd: tempDir.path(),
			sessionDir: tempDir.join("sessions"),
			restoreAdapter: {
				restoreAuthority: async () => {
					restoreCalls++;
					return noopLifecycle();
				},
			},
		});

		await restoredHost.restoreFromDisk();

		expect(restoreCalls).toBe(0);
		await expect(restoredHost.managedSessionState(sessionRef, "attempt-interrupted-restore")).resolves.toBe("dormant");
	});

	it("waits for in-flight binding staging and rolls it back before termination settles", async () => {
		using tempDir = TempDir.createSync("@omp-activation-terminate-staging-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-terminate-staging");
		const blocked = adapter.blockStage("installProtectedBinding");
		const staging = host.stageManagedSessionBinding({
			sessionRef,
			attemptId: "attempt-terminate-staging",
			privateBinding,
			initialContext,
		});
		await blocked.entered;

		const terminating = host.terminateManagedSession(sessionRef);
		blocked.release();
		const [stageResult] = await Promise.allSettled([staging, terminating]);

		expect(stageResult?.status).toBe("rejected");
		expect(adapter.rollbacks).toContain("installProtectedBinding");
		await expect(host.managedSessionState(sessionRef, "attempt-terminate-staging")).resolves.toBe("absent");
	});

	it("does not schedule work when active-sidecar publication fails and permits activation retry", async () => {
		using tempDir = TempDir.createSync("@omp-activation-active-publish-failure-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-active-publish-failure");
		await host.stageManagedSessionBinding({
			sessionRef,
			attemptId: "attempt-active-publish-failure",
			privateBinding,
			initialContext,
		});
		const sessionFile = host.listSessions().find(session => session.sessionRef === sessionRef)?.sessionFile;
		if (!sessionFile) throw new Error("expected managed child session file");
		const sidecar = `${sessionFile}.managed.json`;
		fs.rmSync(sidecar);
		fs.mkdirSync(sidecar);

		await expect(host.activateManagedSession(sessionRef, "attempt-active-publish-failure")).rejects.toThrow();
		await expect(host.managedSessionState(sessionRef, "attempt-active-publish-failure")).resolves.toBe("staged");
		expect(adapter.firstTurnScheduleCount).toBe(0);
		expect(adapter.rollbacks).toEqual(["createAgentLoop", "registerWithHub", "injectInitialContext"]);

		fs.rmSync(sidecar, { recursive: true });
		await host.activateManagedSession(sessionRef, "attempt-active-publish-failure");
		await expect(host.managedSessionState(sessionRef, "attempt-active-publish-failure")).resolves.toBe("active");
		expect(adapter.firstTurnScheduleCount).toBe(1);
	});

	it("publishes active only after all five stages commit", async () => {
		using tempDir = TempDir.createSync("@omp-activation-success-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-success");

		await stageAndActivate(host, {
			sessionRef,
			attemptId: "attempt-success",
			privateBinding,
			initialContext,
		});

		expect(adapter.commits).toEqual(ALL_STAGES);
		expect(adapter.rollbacks).toHaveLength(0);
		await expect(host.managedSessionState(sessionRef, "attempt-success")).resolves.toBe("active");
	});
	it("forwards active lifecycle content and delivery mode", async () => {
		using tempDir = TempDir.createSync("@omp-delivery-forward-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-forward");
		await stageAndActivate(host, { sessionRef, attemptId: "attempt-forward", privateBinding, initialContext });

		await host.sendManagedSessionMessage({
			sessionRef,
			attemptId: "attempt-forward",
			content: "steer payload",
			deliverAs: "steer",
		});
		await host.sendManagedSessionMessage({
			sessionRef,
			attemptId: "attempt-forward",
			content: "follow-up payload",
			deliverAs: "followUp",
		});
		expect(adapter.messages).toEqual([
			{ content: "steer payload", deliverAs: "steer" },
			{ content: "follow-up payload", deliverAs: "followUp" },
		]);
	});

	it("rejects dormant delivery and wrong attempts", async () => {
		using tempDir = TempDir.createSync("@omp-delivery-dormant-");
		const host = createHost(tempDir);
		const { sessionRef } = await createDormantSession(host, "attempt-dormant");
		await expect(
			host.sendManagedSessionMessage({
				sessionRef,
				attemptId: "attempt-dormant",
				content: "blocked",
				deliverAs: "steer",
			}),
		).rejects.toThrow(/message delivery/);
		await expect(
			host.sendManagedSessionMessage({
				sessionRef,
				attemptId: "attempt-impostor",
				content: "blocked",
				deliverAs: "steer",
			}),
		).rejects.toThrow(/no managed session/);
	});

	it("routes parent notifications only to the recorded parent", async () => {
		using tempDir = TempDir.createSync("@omp-parent-notify-");
		const adapter = new FakeAdapter();
		const deliveries: Array<[string, string]> = [];
		const host = createHost(tempDir, adapter, async (parent, content) => {
			deliveries.push([parent, content]);
		});
		const { sessionRef } = await createDormantSession(host, "attempt-parent", "parent-recorded");
		await stageAndActivate(host, { sessionRef, attemptId: "attempt-parent", privateBinding, initialContext });

		await host.notifyManagedSessionParent({
			childSessionRef: sessionRef,
			attemptId: "attempt-parent",
			content: "parent payload",
		});
		expect(deliveries).toEqual([["parent-recorded", "parent payload"]]);
		await expect(
			host.notifyManagedSessionParent({
				childSessionRef: sessionRef,
				attemptId: "attempt-impostor",
				content: "rejected",
			}),
		).rejects.toThrow(/no managed session/);
		expect(deliveries).toHaveLength(1);
	});

	for (const failingStage of ALL_STAGES) {
		it(`stage "${failingStage}" failing restores the pre-activation staged boundary`, async () => {
			using tempDir = TempDir.createSync(`@omp-activation-fail-${failingStage}-`);
			const adapter = new FakeAdapter();
			adapter.failNext.set(failingStage, new Error(`injected failure at ${failingStage}`));
			const host = createHost(tempDir, adapter);
			const { sessionRef } = await createDormantSession(host, `attempt-fail-${failingStage}`);

			await expect(
				stageAndActivate(host, {
					sessionRef,
					attemptId: `attempt-fail-${failingStage}`,
					privateBinding,
					initialContext,
				}),
			).rejects.toThrow(new RegExp(`injected failure at ${failingStage}`));

			// Nothing beyond (and including) the failing stage committed.
			const failingIndex = ALL_STAGES.indexOf(failingStage);
			expect(adapter.commits).toEqual(ALL_STAGES.slice(0, failingIndex));
			// Only effects committed after protected-binding staging roll back.
			expect(adapter.rollbacks).toEqual([...ALL_STAGES.slice(1, failingIndex)].reverse());
			// No Hub row survives a rolled-back registerWithHub commit.
			expect(adapter.hubRows.has(sessionRef)).toBe(false);
			// No first turn was scheduled.
			expect(adapter.firstTurnScheduleCount).toBe(0);
			// A failed binding install leaves the child dormant; later-stage failure preserves staging.
			await expect(host.managedSessionState(sessionRef, `attempt-fail-${failingStage}`)).resolves.toBe(
				failingStage === "installProtectedBinding" ? "dormant" : "staged",
			);
		});
	}

	it("repeated delivery for one (sessionRef, attemptId) after success is a successful no-op", async () => {
		using tempDir = TempDir.createSync("@omp-activation-repeat-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-repeat");

		await stageAndActivate(host, {
			sessionRef,
			attemptId: "attempt-repeat",
			privateBinding,
			initialContext,
		});
		expect(adapter.firstTurnScheduleCount).toBe(1);

		// Second delivery for the same owner: no error, no re-run of any stage.
		await expect(
			stageAndActivate(host, { sessionRef, attemptId: "attempt-repeat", privateBinding, initialContext }),
		).resolves.toBeUndefined();
		expect(adapter.commits).toEqual(ALL_STAGES); // unchanged — stages ran exactly once
		expect(adapter.firstTurnScheduleCount).toBe(1); // exactly one first turn ever scheduled
		await expect(host.managedSessionState(sessionRef, "attempt-repeat")).resolves.toBe("active");
	});

	it("concurrent delivery calls for the same owner await one transaction and schedule exactly one first turn", async () => {
		using tempDir = TempDir.createSync("@omp-activation-concurrent-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-concurrent");

		const [first, second] = await Promise.all([
			stageAndActivate(host, {
				sessionRef,
				attemptId: "attempt-concurrent",
				privateBinding,
				initialContext,
			}),
			stageAndActivate(host, {
				sessionRef,
				attemptId: "attempt-concurrent",
				privateBinding,
				initialContext,
			}),
		]);
		expect(first).toBeUndefined();
		expect(second).toBeUndefined();
		expect(adapter.firstTurnScheduleCount).toBe(1);
		expect(adapter.commits).toEqual(ALL_STAGES);
	});

	it("a stale/non-owning attempt cannot activate a session it does not own", async () => {
		using tempDir = TempDir.createSync("@omp-activation-stale-attempt-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-real-owner");

		await expect(
			stageAndActivate(host, {
				sessionRef,
				attemptId: "attempt-impostor",
				privateBinding,
				initialContext,
			}),
		).rejects.toThrow(/no dormant managed session/);

		expect(adapter.commits).toHaveLength(0);
		await expect(host.managedSessionState(sessionRef, "attempt-real-owner")).resolves.toBe("dormant");
	});

	it("a stale attempt cannot activate a reused session reference after the original was terminated", async () => {
		using tempDir = TempDir.createSync("@omp-activation-stale-reuse-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);

		const { sessionRef: staleSessionRef } = await createDormantSession(host, "attempt-reused");
		await host.terminateManagedSession(staleSessionRef);

		// attemptId is now free and reused for a brand-new session/sessionRef.
		const { sessionRef: freshSessionRef } = await createDormantSession(host, "attempt-reused", "parent-2");
		expect(freshSessionRef).not.toBe(staleSessionRef);

		// A delayed/stale delivery replaying the ORIGINAL (now-terminated) sessionRef must not
		// silently land on the new session that happens to share the attemptId.
		await expect(
			stageAndActivate(host, {
				sessionRef: staleSessionRef,
				attemptId: "attempt-reused",
				privateBinding,
				initialContext,
			}),
		).rejects.toThrow(/no dormant managed session/);

		expect(adapter.commits).toHaveLength(0);
		await expect(host.managedSessionState(freshSessionRef, "attempt-reused")).resolves.toBe("dormant");
	});

	it("rejects delivery for an unknown sessionRef without staging anything", async () => {
		using tempDir = TempDir.createSync("@omp-activation-unknown-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);

		await expect(
			stageAndActivate(host, {
				sessionRef: "msess_does-not-exist",
				attemptId: "attempt-x",
				privateBinding,
				initialContext,
			}),
		).rejects.toThrow(/no dormant managed session/);
		expect(adapter.commits).toHaveLength(0);
	});

	it("terminate() racing an in-flight activation aborts the transaction, rolls back every committed stage, and evicts only after settlement", async () => {
		using tempDir = TempDir.createSync("@omp-activation-terminate-race-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-race");

		// Block stage 4 (createAgentLoop) so we can land terminate() squarely
		// between it committing and stage 5 (scheduleFirstTurn) starting.
		const { entered, release } = adapter.blockStage("createAgentLoop");

		const deliverPromise = stageAndActivate(host, {
			sessionRef,
			attemptId: "attempt-race",
			privateBinding,
			initialContext,
		});
		await entered; // createAgentLoop has been invoked and is now parked on the gate.

		// Mid-transaction: the record must still read dormant, never active.
		await expect(host.managedSessionState(sessionRef, "attempt-race")).resolves.toBe("staged");

		const terminatePromise = host.terminateManagedSession(sessionRef);
		release(); // Let the blocked createAgentLoop stage commit; the next stage-boundary check then aborts.

		await expect(deliverPromise).rejects.toThrow(/termination requested/);
		await terminatePromise; // Must resolve cleanly — no hang, no unterminated orphan loop.

		// No active orphan: the record is gone, not stuck "active" and unreachable.
		await expect(host.managedSessionState(sessionRef, "attempt-race")).resolves.toBe("absent");
		// Stage 5 (the first turn) never ran.
		expect(adapter.firstTurnScheduleCount).toBe(0);
		// The Hub row staged by stage 3 was rolled back.
		expect(adapter.hubRows.has(sessionRef)).toBe(false);
		// Exactly the four stages before the abort point committed, and every one
		// of them was rolled back, most-recently-committed first.
		expect(adapter.commits).toEqual([
			"installProtectedBinding",
			"injectInitialContext",
			"registerWithHub",
			"createAgentLoop",
		]);
		expect(adapter.rollbacks).toEqual([
			"createAgentLoop",
			"registerWithHub",
			"injectInitialContext",
			"installProtectedBinding",
		]);
	});
});
