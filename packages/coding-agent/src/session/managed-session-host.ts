/**
 * Dormant-only registry for OMP-managed child sessions (e.g. Yarraway
 * activity runs). `ManagedSessionHost` owns exactly the four operations the
 * trusted extension facade needs to create, gate, inspect, and tear down a
 * managed session — nothing else is public.
 *
 * Out of scope for this task (later work): activating a managed session
 * (wiring a live `AgentSession` loop to it), Hub transport, and runner
 * integration. Every session created here stays dormant for its entire
 * lifetime; `deliverManagedSessionBinding` always rejects.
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
 * Per-session lifecycle handle. Future Hub/runner wiring (out of scope here)
 * routes real prompt / focus / agent-loop-start / tool-execution calls
 * through this interface and awaits `terminate()` to know the child loop has
 * settled. `ManagedSessionHost` never invokes `prompt`/`focus`/`start`/`tool`
 * itself in this task — it only constructs the handle (via an injected
 * factory) and awaits `terminate()` from `terminateManagedSession()`.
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
 * Default lifecycle used by every managed session unless the host is
 * constructed with a `createLifecycle` override. Every managed session is
 * dormant for the whole of this task (activation is out of scope), so every
 * gated operation rejects; there is no live loop to await on termination.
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

export interface ManagedSessionHostOptions {
	/** cwd stored in each child session's header. */
	cwd: string;
	/** Directory each child session file is written under; defaults to the cwd-derived session dir. */
	sessionDir?: string;
	storage?: SessionStorage;
	/** Produces the lifecycle handle for a newly created managed session. Defaults to {@link DormantManagedSessionLifecycle}. */
	createLifecycle?: () => ManagedSessionLifecycle;
}

interface ManagedSessionRecord {
	readonly sessionRef: string;
	readonly parentSessionRef: string;
	readonly attemptId: string;
	readonly childManager: SessionManager;
	readonly lifecycle: ManagedSessionLifecycle;
	dormant: boolean;
	/** Set once termination starts; concurrent/repeat callers await this instead of re-invoking the lifecycle. */
	terminating?: Promise<void>;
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
	readonly #sessions = new Map<string, ManagedSessionRecord>();
	/** attemptId -> sessionRef, enforcing one managed session per attempt. */
	readonly #attempts = new Map<string, string>();

	constructor(options: ManagedSessionHostOptions) {
		this.#cwd = options.cwd;
		this.#sessionDir = options.sessionDir;
		this.#storage = options.storage ?? new FileSessionStorage();
		this.#createLifecycle = options.createLifecycle ?? (() => new DormantManagedSessionLifecycle());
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
	 * Not implemented in this task: activation (handing the child its private
	 * binding and initial context) lands with the Hub/runner wiring. Always
	 * rejects without touching the child session's persisted entries.
	 */
	async deliverManagedSessionBinding(_options: DeliverManagedSessionBindingOptions): Promise<void> {
		throw new Error("deliverManagedSessionBinding is not implemented in this task");
	}

	/** `dormant`/`active` for a session owned by `attemptId`; `absent` if unknown, terminated, or owned by a different attempt. */
	async managedSessionState(sessionRef: string, attemptId: string): Promise<ManagedSessionState> {
		const record = this.#sessions.get(sessionRef);
		if (!record || record.attemptId !== attemptId) return "absent";
		return record.dormant ? "dormant" : "active";
	}

	/** Idempotent: settles once, awaiting the injected lifecycle's loop-settlement before returning; repeat/concurrent calls await the same settlement. */
	async terminateManagedSession(sessionRef: string): Promise<void> {
		const record = this.#sessions.get(sessionRef);
		if (!record) return;
		if (!record.terminating) {
			record.terminating = record.lifecycle.terminate().finally(() => {
				this.#sessions.delete(sessionRef);
				this.#attempts.delete(record.attemptId);
			});
		}
		await record.terminating;
	}
}
