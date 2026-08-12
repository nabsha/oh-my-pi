/**
 * Trusted registry for OMP-managed child sessions (e.g. Yarraway activity
 * runs). `ManagedSessionHost` owns exactly the four operations the trusted
 * extension facade needs to create, activate, inspect, and tear down a
 * managed session — nothing else is public.
 *
 * Activation (`deliverManagedSessionBinding`) runs a single, atomic
 * prepare/commit/rollback transaction through an injected
 * `ManagedSessionActivationAdapter`: protected binding install, initial
 * context injection, Hub registration, agent-loop creation, and first-turn
 * scheduling. Every stage stages one public effect and returns a matching
 * rollback; a session is published `active` only once all five stages
 * commit, and any failure unwinds every already-committed stage before the
 * session is left dormant again. Repeated delivery for an already-active
 * owner is a successful no-op; delivery for an unknown session or a
 * non-owning attempt is rejected without touching any state.
 *
 * `ManagedSessionHost` never imports or constructs `AgentSession` directly —
 * the adapter (real wiring lands with the Hub/runner integration; tests
 * inject fakes/spies here) owns that. Without a configured
 * `activationAdapter`, `deliverManagedSessionBinding` rejects as not
 * implemented, matching the dormant-only posture callers must fall back to.
 */

import { SessionManager } from "./session-manager";
import { FileSessionStorage, type SessionStorage } from "./session-storage";

/** Managed-session kinds recognized by the host. */
export type ManagedSessionKind = "yarraway-activity";

/** Coarse lifecycle state of a managed session as seen from the outside. */
export type ManagedSessionState = "dormant" | "active" | "absent";

export interface CreateManagedSessionOptions {
	parentSessionRef: string;
	attemptId: string;
	kind: ManagedSessionKind;
	dormant: true;
}

export interface DeliverManagedSessionBindingOptions {
	sessionRef: string;
	attemptId: string;
	privateBinding: Uint8Array;
	initialContext: string;
}

/**
 * Per-session lifecycle handle. Real Hub/runner wiring routes prompt / focus
 * / agent-loop-start / tool-execution calls through this interface and
 * awaits `terminate()` to know the child loop has settled.
 * `ManagedSessionHost` never invokes `prompt`/`focus`/`start`/`tool` itself
 * — it only holds the handle (built by `createLifecycle` while dormant, or
 * returned by the activation adapter's `createAgentLoop` stage once active)
 * and awaits `terminate()` from `terminateManagedSession()`.
 */
export interface ManagedSessionLifecycle {
	prompt(): Promise<never>;
	focus(): Promise<never>;
	start(): Promise<never>;
	tool(): Promise<never>;
	/** Awaited exactly once by `terminateManagedSession()`. */
	terminate(): Promise<void>;
}

function dormantRejection(operation: string): Promise<never> {
	return Promise.reject(
		new Error(`managed session is dormant: ${operation} is unavailable until activation lands`),
	);
}

/**
 * Default lifecycle used by every managed session until it activates (or for
 * the whole of its life if it never does). Every gated operation rejects;
 * there is no live loop to await on termination.
 */
export class DormantManagedSessionLifecycle implements ManagedSessionLifecycle {
	prompt(): Promise<never> {
		return dormantRejection("prompt delivery");
	}
	focus(): Promise<never> {
		return dormantRejection("focus");
	}
	start(): Promise<never> {
		return dormantRejection("agent-loop start");
	}
	tool(): Promise<never> {
		return dormantRejection("tool execution");
	}
	async terminate(): Promise<void> {
		// No live loop exists yet; nothing to settle.
	}
}

/**
 * Everything a `ManagedSessionActivationAdapter` stage needs to stage its
 * effect. The same context instance is passed to all five stages of one
 * activation attempt, so an adapter may correlate them (e.g. by
 * `sessionRef`) without `ManagedSessionHost` knowing anything about what
 * each stage does internally — including whether/when it constructs a real
 * `AgentSession`.
 */
export interface ManagedSessionActivationContext {
	readonly sessionRef: string;
	readonly attemptId: string;
	readonly parentSessionRef: string;
	readonly childManager: SessionManager;
	readonly privateBinding: Uint8Array;
	readonly initialContext: string;
}

/** Result of one staged activation effect: the stage's value plus the rollback that undoes exactly that effect. */
export interface ManagedSessionActivationStageResult<T = void> {
	readonly value: T;
	/**
	 * Undoes exactly this stage's effect. Invoked in reverse (most-recently
	 * committed first) if any later stage fails. Must be safe to await even
	 * if the forward effect only partially applied, and must not throw for
	 * expected best-effort-cleanup failures — `ManagedSessionHost` awaits and
	 * swallows rollback errors so one can never mask the original failure or
	 * abort unwinding earlier stages.
	 */
	readonly rollback: () => Promise<void>;
}

/**
 * Single injected seam between the generic activation transaction
 * (`ManagedSessionHost`) and the concrete effects of each of the five
 * activation stages. `ManagedSessionHost` runs the five stages in order,
 * unwinds on the first failure, and publishes `active` only once every
 * stage has committed. Tests inject fakes with per-stage spies and
 * deferred/injected failures; real Hub/runner wiring lands as a real
 * adapter implementation later.
 */
export interface ManagedSessionActivationAdapter {
	/** Stage 1: install the protected authority binding. */
	installProtectedBinding(ctx: ManagedSessionActivationContext): Promise<ManagedSessionActivationStageResult>;
	/** Stage 2: inject the initial context. */
	injectInitialContext(ctx: ManagedSessionActivationContext): Promise<ManagedSessionActivationStageResult>;
	/** Stage 3: register the session with the Agent Hub; returns the non-secret owner reference recorded for resume. */
	registerWithHub(
		ctx: ManagedSessionActivationContext,
	): Promise<ManagedSessionActivationStageResult<{ ownerRef: string }>>;
	/** Stage 4: create the live agent loop, replacing the dormant lifecycle. */
	createAgentLoop(
		ctx: ManagedSessionActivationContext,
	): Promise<ManagedSessionActivationStageResult<ManagedSessionLifecycle>>;
	/** Stage 5: schedule the first turn against the loop created in stage 4. */
	scheduleFirstTurn(
		ctx: ManagedSessionActivationContext,
		lifecycle: ManagedSessionLifecycle,
	): Promise<ManagedSessionActivationStageResult>;
}

export interface ManagedSessionHostOptions {
	/** cwd stored in each child session's header. */
	cwd: string;
	/** Directory each child session file is written under; defaults to the cwd-derived session dir. */
	sessionDir?: string;
	storage?: SessionStorage;
	/** Produces the dormant-lifecycle handle for a newly created managed session. Defaults to {@link DormantManagedSessionLifecycle}. */
	createLifecycle?: () => ManagedSessionLifecycle;
	/** Runs the five-stage activation transaction for `deliverManagedSessionBinding`. Without one, delivery always rejects as not implemented. */
	activationAdapter?: ManagedSessionActivationAdapter;
}

interface ManagedSessionRecord {
	readonly sessionRef: string;
	readonly parentSessionRef: string;
	readonly attemptId: string;
	readonly childManager: SessionManager;
	lifecycle: ManagedSessionLifecycle;
	dormant: boolean;
	/** Non-secret owner reference recorded by the Hub-registration stage once active; used by future resume/restart reconstruction. Never the raw binding bytes. */
	ownerRef?: string;
	/** Set while an activation transaction is in flight; concurrent/repeat callers await this instead of re-running the transaction. */
	activating?: Promise<void>;
	/** Set once termination starts; concurrent/repeat callers await this instead of re-invoking the lifecycle. */
	terminating?: Promise<void>;
	/** Set by `terminateManagedSession()` when it observes an in-flight `activating` transaction; `#activate` checks this at every stage boundary and aborts (rolling back everything already committed) instead of publishing `active` or scheduling the first turn. */
	terminationRequested?: boolean;
}

/**
 * Runtime-owned registry of managed child sessions. Constructed once by the
 * host process and threaded into the trusted extension facade
 * (`ExtensionCommandContext.managedSessions`) by future wiring.
 */
export class ManagedSessionHost {
	readonly #cwd: string;
	readonly #sessionDir: string | undefined;
	readonly #storage: SessionStorage;
	readonly #createLifecycle: () => ManagedSessionLifecycle;
	readonly #activationAdapter: ManagedSessionActivationAdapter | undefined;
	readonly #sessions = new Map<string, ManagedSessionRecord>();
	/** attemptId -> sessionRef, enforcing one managed session per attempt. */
	readonly #attempts = new Map<string, string>();

	constructor(options: ManagedSessionHostOptions) {
		this.#cwd = options.cwd;
		this.#sessionDir = options.sessionDir;
		this.#storage = options.storage ?? new FileSessionStorage();
		this.#createLifecycle = options.createLifecycle ?? (() => new DormantManagedSessionLifecycle());
		this.#activationAdapter = options.activationAdapter;
	}

	/** Create a dormant managed session owning a fresh, empty, persisted child session. */
	async createManagedSession(options: CreateManagedSessionOptions): Promise<{ sessionRef: string }> {
		const existingOwner = this.#attempts.get(options.attemptId);
		if (existingOwner !== undefined) {
			throw new Error(`attempt ${options.attemptId} already owns managed session ${existingOwner}`);
		}

		// Reserve the attemptId synchronously — before any `await` — so that two
		// concurrent createManagedSession() calls for the same attemptId can't
		// both pass the check above before either reservation lands (TOCTOU).
		const sessionRef = `msess_${crypto.randomUUID()}`;
		this.#attempts.set(options.attemptId, sessionRef);

		let childManager: SessionManager | undefined;
		try {
			childManager = SessionManager.create(this.#cwd, this.#sessionDir, this.#storage);
			// SessionManager.create() is lazy: the header isn't written until the
			// first mutation or an explicit materialize call. Force it onto disk now
			// so "persists an empty child session" holds the instant this resolves.
			await childManager.ensureOnDisk();
		} catch (error) {
			// Roll back the reservation and any partially materialized file so a
			// failed create doesn't leak registry ownership or an orphan session file.
			this.#attempts.delete(options.attemptId);
			const sessionFile = childManager?.getSessionFile();
			if (childManager && sessionFile) await childManager.dropSession(sessionFile).catch(() => {});
			throw error;
		}

		this.#sessions.set(sessionRef, {
			sessionRef,
			parentSessionRef: options.parentSessionRef,
			attemptId: options.attemptId,
			childManager,
			lifecycle: this.#createLifecycle(),
			dormant: options.dormant,
		});
		return { sessionRef };
	}

	/**
	 * Runs the five-stage activation transaction (protected binding install,
	 * initial context injection, Hub registration, agent-loop creation,
	 * first-turn scheduling) through the configured `activationAdapter`.
	 * Publishes `active` only once every stage commits; any stage failure
	 * unwinds every already-committed stage and leaves the session dormant.
	 *
	 * Rejects without staging anything if: no `activationAdapter` is
	 * configured, `sessionRef` is unknown, `attemptId` does not own it, or
	 * the session is mid-termination. Repeated delivery for an
	 * already-active owner is a successful no-op; concurrent/repeat delivery
	 * while a transaction is in flight awaits and reflects that same
	 * transaction's outcome instead of starting a second one.
	 */
	async deliverManagedSessionBinding(options: DeliverManagedSessionBindingOptions): Promise<void> {
		const adapter = this.#activationAdapter;
		if (!adapter) {
			throw new Error(
				"deliverManagedSessionBinding is not implemented: construct ManagedSessionHost with an activationAdapter",
			);
		}
		const record = this.#sessions.get(options.sessionRef);
		if (!record || record.attemptId !== options.attemptId || record.terminating) {
			throw new Error(`no dormant managed session ${options.sessionRef} owned by attempt ${options.attemptId}`);
		}
		if (!record.dormant) return; // Already active: repeated delivery for the owning attempt is a no-op.
		if (!record.activating) {
			record.activating = this.#activate(record, adapter, options).finally(() => {
				record.activating = undefined;
			});
		}
		await record.activating;
	}

	async #activate(
		record: ManagedSessionRecord,
		adapter: ManagedSessionActivationAdapter,
		options: DeliverManagedSessionBindingOptions,
	): Promise<void> {
		const ctx: ManagedSessionActivationContext = {
			sessionRef: record.sessionRef,
			attemptId: record.attemptId,
			parentSessionRef: record.parentSessionRef,
			childManager: record.childManager,
			privateBinding: options.privateBinding,
			initialContext: options.initialContext,
		};
		const rollbacks: Array<() => Promise<void>> = [];
		// Checked before every stage invocation and once more right before the
		// final publish. `terminateManagedSession()` sets `terminationRequested`
		// when it observes this transaction in flight; this guard is what turns
		// that request into "no new stage commits and everything already
		// committed unwinds" instead of racing a live loop past termination.
		const ensureNotTerminating = () => {
			if (record.terminationRequested) {
				throw new Error(`managed session ${record.sessionRef} termination requested during activation`);
			}
		};
		try {
			ensureNotTerminating();
			const binding = await adapter.installProtectedBinding(ctx);
			rollbacks.push(binding.rollback);

			ensureNotTerminating();
			const context = await adapter.injectInitialContext(ctx);
			rollbacks.push(context.rollback);

			ensureNotTerminating();
			const hub = await adapter.registerWithHub(ctx);
			rollbacks.push(hub.rollback);

			ensureNotTerminating();
			const loop = await adapter.createAgentLoop(ctx);
			rollbacks.push(loop.rollback);

			ensureNotTerminating();
			const turn = await adapter.scheduleFirstTurn(ctx, loop.value);
			rollbacks.push(turn.rollback);

			// Publish `active` only now that every staged effect has committed
			// AND no termination request landed while the last stage was in flight.
			ensureNotTerminating();
			record.lifecycle = loop.value;
			record.ownerRef = hub.value.ownerRef;
			record.dormant = false;
		} catch (error) {
			// Unwind whichever effects committed, most-recently-committed first.
			// `record` itself was never mutated above, so once every rollback has
			// run the session is exactly as if activation never started.
			// Rollback failures are best-effort: swallow them so one can't mask
			// the original failure or abort unwinding the remaining stages.
			for (const rollback of rollbacks.reverse()) {
				await rollback().catch(() => {});
			}
			throw error;
		}
	}

	/** `dormant`/`active` for a session owned by `attemptId`; `absent` if unknown, terminated, or owned by a different attempt. */
	async managedSessionState(sessionRef: string, attemptId: string): Promise<ManagedSessionState> {
		const record = this.#sessions.get(sessionRef);
		if (!record || record.attemptId !== attemptId) return "absent";
		return record.dormant ? "dormant" : "active";
	}

	/**
	 * Idempotent: settles once, awaiting the injected lifecycle's
	 * loop-settlement before returning; repeat/concurrent calls await the
	 * same settlement.
	 *
	 * If an activation transaction is in flight (`record.activating`), first
	 * requests it abort (`terminationRequested`) and awaits its settlement —
	 * so `#activate` either rolls back everything it staged (session never
	 * left dormant) or, if it already published `active` before the request
	 * landed, this proceeds to terminate that real, fully-committed loop.
	 * Either way `record.lifecycle` and `record.dormant` are fully settled
	 * before this reads/terminates them, and the record is evicted only
	 * after that termination itself resolves — never a live, un-terminated,
	 * unregistered orphan.
	 */
	async terminateManagedSession(sessionRef: string): Promise<void> {
		const record = this.#sessions.get(sessionRef);
		if (!record) return;
		if (record.activating) {
			record.terminationRequested = true;
			await record.activating.catch(() => {});
		}
		if (!record.terminating) {
			record.terminating = record.lifecycle.terminate().finally(() => {
				this.#sessions.delete(sessionRef);
				this.#attempts.delete(record.attemptId);
			});
		}
		await record.terminating;
	}
}
