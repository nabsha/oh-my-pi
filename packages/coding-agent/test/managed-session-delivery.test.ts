import { describe, expect, it } from "bun:test";
import {
	type ManagedSessionActivationAdapter,
	type ManagedSessionActivationContext,
	type ManagedSessionActivationStageResult,
	ManagedSessionHost,
	type ManagedSessionLifecycle,
} from "@oh-my-pi/pi-coding-agent/session/managed-session-host";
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
		prompt: () => Promise.reject(new Error("unused")),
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

	async installProtectedBinding(_ctx: ManagedSessionActivationContext) {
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
		return this.run("createAgentLoop", noopLifecycle());
	}

	async scheduleFirstTurn(_ctx: ManagedSessionActivationContext, _lifecycle: ManagedSessionLifecycle) {
		const result = await this.run("scheduleFirstTurn", undefined);
		this.firstTurnScheduleCount += 1;
		return result;
	}
}

function createHost(tempDir: TempDir, adapter?: ManagedSessionActivationAdapter): ManagedSessionHost {
	return new ManagedSessionHost({
		cwd: tempDir.path(),
		sessionDir: tempDir.join("sessions"),
		activationAdapter: adapter,
	});
}

async function createDormantSession(host: ManagedSessionHost, attemptId: string, parentSessionRef = "parent-1") {
	return host.createManagedSession({ parentSessionRef, attemptId, kind: "yarraway-activity", dormant: true });
}

const privateBinding = new Uint8Array([1, 2, 3, 4]);
const initialContext = "initial context payload";

describe("ManagedSessionHost activation transaction", () => {
	it("rejects delivery as not implemented when no activationAdapter is configured", async () => {
		using tempDir = TempDir.createSync("@omp-activation-no-adapter-");
		const host = createHost(tempDir);
		const { sessionRef } = await createDormantSession(host, "attempt-none");

		await expect(
			host.deliverManagedSessionBinding({ sessionRef, attemptId: "attempt-none", privateBinding, initialContext }),
		).rejects.toThrow(/not implemented/);
		await expect(host.managedSessionState(sessionRef, "attempt-none")).resolves.toBe("dormant");
	});

	it("publishes active only after all five stages commit", async () => {
		using tempDir = TempDir.createSync("@omp-activation-success-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-success");

		await host.deliverManagedSessionBinding({
			sessionRef,
			attemptId: "attempt-success",
			privateBinding,
			initialContext,
		});

		expect(adapter.commits).toEqual(ALL_STAGES);
		expect(adapter.rollbacks).toHaveLength(0);
		await expect(host.managedSessionState(sessionRef, "attempt-success")).resolves.toBe("active");
	});

	for (const failingStage of ALL_STAGES) {
		it(`stage "${failingStage}" failing rolls back every already-committed stage and leaves the session dormant`, async () => {
			using tempDir = TempDir.createSync(`@omp-activation-fail-${failingStage}-`);
			const adapter = new FakeAdapter();
			adapter.failNext.set(failingStage, new Error(`injected failure at ${failingStage}`));
			const host = createHost(tempDir, adapter);
			const { sessionRef } = await createDormantSession(host, `attempt-fail-${failingStage}`);

			await expect(
				host.deliverManagedSessionBinding({
					sessionRef,
					attemptId: `attempt-fail-${failingStage}`,
					privateBinding,
					initialContext,
				}),
			).rejects.toThrow(new RegExp(`injected failure at ${failingStage}`));

			// Nothing beyond (and including) the failing stage committed.
			const failingIndex = ALL_STAGES.indexOf(failingStage);
			expect(adapter.commits).toEqual(ALL_STAGES.slice(0, failingIndex));
			// Every stage that DID commit was rolled back, most-recent first.
			expect(adapter.rollbacks).toEqual([...ALL_STAGES.slice(0, failingIndex)].reverse());
			// No Hub row survives a rolled-back registerWithHub commit.
			expect(adapter.hubRows.has(sessionRef)).toBe(false);
			// No first turn was scheduled.
			expect(adapter.firstTurnScheduleCount).toBe(0);
			// The session remains dormant, with no context/binding/loop published.
			await expect(host.managedSessionState(sessionRef, `attempt-fail-${failingStage}`)).resolves.toBe("dormant");
		});
	}

	it("repeated delivery for one (sessionRef, attemptId) after success is a successful no-op", async () => {
		using tempDir = TempDir.createSync("@omp-activation-repeat-");
		const adapter = new FakeAdapter();
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await createDormantSession(host, "attempt-repeat");

		await host.deliverManagedSessionBinding({
			sessionRef,
			attemptId: "attempt-repeat",
			privateBinding,
			initialContext,
		});
		expect(adapter.firstTurnScheduleCount).toBe(1);

		// Second delivery for the same owner: no error, no re-run of any stage.
		await expect(
			host.deliverManagedSessionBinding({ sessionRef, attemptId: "attempt-repeat", privateBinding, initialContext }),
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
			host.deliverManagedSessionBinding({
				sessionRef,
				attemptId: "attempt-concurrent",
				privateBinding,
				initialContext,
			}),
			host.deliverManagedSessionBinding({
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
			host.deliverManagedSessionBinding({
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
			host.deliverManagedSessionBinding({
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
			host.deliverManagedSessionBinding({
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

		const deliverPromise = host.deliverManagedSessionBinding({
			sessionRef,
			attemptId: "attempt-race",
			privateBinding,
			initialContext,
		});
		await entered; // createAgentLoop has been invoked and is now parked on the gate.

		// Mid-transaction: the record must still read dormant, never active.
		await expect(host.managedSessionState(sessionRef, "attempt-race")).resolves.toBe("dormant");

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
