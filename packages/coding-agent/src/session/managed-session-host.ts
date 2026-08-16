/**
 * Trusted registry for OMP-managed child sessions. A trusted extension creates
 * a dormant child, stages its private authority, then activates it. Binding
 * bytes never leave memory or enter the child transcript/sidecar.
 */

import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { SessionManager } from "./session-manager";
import { FileSessionStorage, type SessionStorage } from "./session-storage";

/** Managed-session kinds recognized by the host. */
export type ManagedSessionKind = "yarraway-activity";

/** Coarse lifecycle state exposed only to the owning trusted extension. */
export type ManagedSessionState = "dormant" | "staged" | "active" | "absent";

export interface CreateManagedSessionOptions {
	parentSessionRef: string;
	attemptId: string;
	kind: ManagedSessionKind;
	/** Working directory for this child. */
	cwd: string;
	dormant: true;
	activityLabel?: string;
}

export interface StageManagedSessionBindingOptions {
	sessionRef: string;
	attemptId: string;
	privateBinding: Uint8Array;
	initialContext: string;
}

export type ManagedSessionDeliveryMode = "steer" | "followUp";

export interface ManagedSessionMessageOptions {
	sessionRef: string;
	attemptId: string;
	content: string;
	deliverAs: ManagedSessionDeliveryMode;
	/** Stable identity used to deduplicate durable delivery retries. */
	deliveryId?: string;
}

export interface ManagedSessionParentNotificationOptions {
	childSessionRef: string;
	attemptId: string;
	content: string;
	/** Stable identity used to deduplicate durable delivery retries. */
	deliveryId?: string;
}

/**
 * Per-session lifecycle handle. Real Hub/runner wiring routes message /
 * focus / agent-loop-start / tool-execution calls through this interface and
 * awaits `terminate()` to know the child loop has settled.
 * `ManagedSessionHost` never invokes `focus`/`start`/`tool` itself — it only
 * holds the handle (built by `createLifecycle` while dormant, or returned by
 * the activation adapter's `createAgentLoop` stage once active) and awaits
 * `terminate()` from `terminateManagedSession()`.
 */
export interface ManagedSessionLifecycle {
	sendMessage(
		content: string,
		options?: { deliverAs?: ManagedSessionDeliveryMode; deliveryId?: string },
	): Promise<void>;
	focus(): Promise<never>;
	start(): Promise<never>;
	tool(): Promise<never>;
	/** Awaited exactly once by `terminateManagedSession()`. */
	terminate(): Promise<void>;
}

function dormantRejection(operation: string): Promise<never> {
	return Promise.reject(new Error(`managed session is dormant: ${operation} is unavailable until activation lands`));
}

/**
 * Default lifecycle used by every managed session until it activates (or for
 * the whole of its life if it never does). Every gated operation rejects;
 * there is no live loop to await on termination.
 */
export class DormantManagedSessionLifecycle implements ManagedSessionLifecycle {
	sendMessage(_content: string, _options?: { deliverAs?: ManagedSessionDeliveryMode }): Promise<never> {
		return dormantRejection("message delivery");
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
	readonly trustedExtensionPaths: readonly string[];
	readonly host: ManagedSessionHost;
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
 * Everything a {@link ManagedSessionRestoreAdapter} needs to attempt trusted-
 * owner authority restoration for one persisted `active` managed session
 * rebuilt after a process restart. `ownerRef` is the same non-secret value
 * staged by the original activation transaction's Hub-registration stage —
 * never the raw binding bytes, which are never persisted.
 */
export interface ManagedSessionRestoreContext {
	readonly sessionRef: string;
	readonly parentSessionRef: string;
	readonly attemptId: string;
	readonly ownerRef: string;
	readonly childManager: SessionManager;
	readonly trustedExtensionPaths: readonly string[];
}

/**
 * Trusted-extension resume hook invoked once per persisted-`active` managed
 * session during {@link ManagedSessionHost.restoreFromDisk}. Returns the
 * reconstructed live lifecycle on success. A thrown error or an `undefined`
 * return are treated identically by the host: authority could not be
 * restored, so the session is parked (non-runnable) with an actionable
 * notice rather than silently resuming or silently vanishing from the
 * roster. `ManagedSessionHost` never constructs `AgentSession` itself; this
 * adapter (like `ManagedSessionActivationAdapter`) owns that.
 */
export interface ManagedSessionRestoreAdapter {
	restoreAuthority(ctx: ManagedSessionRestoreContext): Promise<ManagedSessionLifecycle | undefined>;
}

/** Deterministic, non-secret notice recorded when restart reconstruction cannot restore a session's authority. */
export const MANAGED_SESSION_RESTORE_FAILED_NOTICE =
	"managed session authority could not be restored on restart; re-delivery from the owning extension is required";

/** Roster-facing coarse state of one managed session, live or historical. */
export type ManagedSessionRosterState = "dormant" | "staged" | "active" | "parked" | "terminated";

/**
 * Non-secret snapshot of one managed session for Hub projection. Never
 * carries binding bytes or any other private authority material — exactly
 * the owner/session/parent/label/state metadata the Hub roster and restart
 * reconstruction need.
 */
export interface ManagedSessionSnapshot {
	readonly sessionRef: string;
	readonly parentSessionRef: string;
	readonly attemptId: string;
	readonly kind: ManagedSessionKind;
	readonly cwd: string;
	readonly activityLabel: string;
	readonly trustedExtensionPaths: readonly string[];
	readonly sessionFile: string | null;
	readonly createdAt: number;
	readonly lastActivity: number;
	readonly state: ManagedSessionRosterState;
	/** Non-secret owner reference recorded once the session has activated. */
	readonly ownerRef?: string;
	/** Deterministic, non-secret notice; set exactly when `state === "parked"`. */
	readonly notice?: string;
}

/** On-disk non-secret metadata used to rediscover a managed child. */
interface ManagedSessionSidecar {
	readonly sessionRef: string;
	readonly parentSessionRef: string;
	readonly attemptId: string;
	readonly kind: ManagedSessionKind;
	readonly cwd: string;
	readonly activityLabel: string;
	readonly trustedExtensionPaths: readonly string[];
	readonly sessionFile: string;
	readonly createdAt: number;
	lastActivity: number;
	state: "dormant" | "staged" | "activating" | "active" | "terminated";
	ownerRef?: string;
}
function sidecarPath(sessionFile: string): string {
	return `${sessionFile}.managed.json`;
}

async function writeSidecar(sidecar: ManagedSessionSidecar): Promise<void> {
	await fsp.writeFile(sidecarPath(sidecar.sessionFile), `${JSON.stringify(sidecar, null, 2)}\n`, "utf8");
}

function isSidecarState(value: unknown): value is ManagedSessionSidecar["state"] {
	return value === "dormant" || value === "staged" || value === "activating" || value === "active" || value === "terminated";
}

/** Parses and validates a sidecar file; malformed/foreign JSON is treated as absent rather than trusted. */
async function readSidecar(sessionFile: string): Promise<ManagedSessionSidecar | undefined> {
	let text: string;
	try {
		text = await fsp.readFile(sidecarPath(sessionFile), "utf8");
	} catch {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	const candidate = parsed as Partial<ManagedSessionSidecar>;
	if (
		typeof candidate.sessionRef !== "string" ||
		typeof candidate.parentSessionRef !== "string" ||
		typeof candidate.attemptId !== "string" ||
		candidate.kind !== "yarraway-activity" ||
		typeof candidate.cwd !== "string" ||
		typeof candidate.activityLabel !== "string" ||
		(candidate.trustedExtensionPaths !== undefined &&
			(!Array.isArray(candidate.trustedExtensionPaths) ||
				candidate.trustedExtensionPaths.some(path => typeof path !== "string"))) ||
		typeof candidate.sessionFile !== "string" ||
		typeof candidate.createdAt !== "number" ||
		typeof candidate.lastActivity !== "number" ||
		!isSidecarState(candidate.state) ||
		(candidate.ownerRef !== undefined && typeof candidate.ownerRef !== "string")
	) {
		return undefined;
	}
	return {
		...candidate,
		trustedExtensionPaths: [...(candidate.trustedExtensionPaths ?? [])],
	} as ManagedSessionSidecar;
}

/**
 * Directory-scan counterpart to `registerPersistedSubagents`: discovers every
 * managed-session sidecar under `dir` (live or not) so historical rows —
 * including sessions terminated while still dormant — remain part of the
 * discoverable persisted roster. This is the "established persisted-history
 * policy" Task 1's deferred advisory pointed at: an empty dormant child
 * transcript is never deleted ad hoc; it is retained and surfaced here like
 * any other parked/terminated persisted session.
 */
export async function scanPersistedManagedSessions(
	cwd: string,
	sessionDir?: string,
	storage: SessionStorage = new FileSessionStorage(),
): Promise<ManagedSessionSnapshot[]> {
	const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd, undefined, storage);
	let entries: string[];
	try {
		entries = (await fsp.readdir(dir)).filter(name => name.endsWith(".managed.json"));
	} catch {
		return [];
	}
	const results: ManagedSessionSnapshot[] = [];
	for (const name of entries) {
		const sessionFile = path.join(dir, name.slice(0, -".managed.json".length));
		const sidecar = await readSidecar(sessionFile);
		if (!sidecar) continue;
		results.push({
			sessionRef: sidecar.sessionRef,
			parentSessionRef: sidecar.parentSessionRef,
			attemptId: sidecar.attemptId,
			kind: sidecar.kind,
			activityLabel: sidecar.activityLabel,
			trustedExtensionPaths: [...sidecar.trustedExtensionPaths],
			cwd: sidecar.cwd,
			sessionFile: sidecar.sessionFile,
			createdAt: sidecar.createdAt,
			lastActivity: sidecar.lastActivity,
			state: sidecar.state === "activating" ? "staged" : sidecar.state,
			ownerRef: sidecar.ownerRef,
		});
	}
	return results;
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
	/** Default cwd used when a child creation request does not supply one. */
	cwd: string;
	sessionDir?: string;
	storage?: SessionStorage;
	createLifecycle?: () => ManagedSessionLifecycle;
	activationAdapter?: ManagedSessionActivationAdapter;
	restoreAdapter?: ManagedSessionRestoreAdapter;
	deliverParentMessage?: (parentSessionRef: string, content: string, deliveryId?: string) => Promise<void>;
	trustedExtensionPaths?: readonly string[];
}

interface ManagedSessionRecord {
	readonly sessionRef: string;
	readonly parentSessionRef: string;
	readonly attemptId: string;
	readonly kind: ManagedSessionKind;
	readonly childManager: SessionManager;
	/** Extension-supplied non-secret label; stable roster display name for the lifetime of the session. */
	readonly cwd: string;
	readonly activityLabel: string;
	readonly trustedExtensionPaths: readonly string[];
	readonly createdAt: number;
	lastActivity: number;
	lifecycle: ManagedSessionLifecycle;
	dormant: boolean;
	staged?: StageManagedSessionBindingOptions;
	staging?: Promise<void>;
	stagedBindingRollback?: () => Promise<void>;
	/** Non-secret owner reference recorded once the session has activated; never the raw binding bytes. */
	ownerRef?: string;
	activating?: Promise<void>;
	terminating?: Promise<void>;
	terminationRequested?: boolean;
	parkedByHub?: boolean;
	notice?: string;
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
	readonly #restoreAdapter: ManagedSessionRestoreAdapter | undefined;
	readonly #deliverParentMessage:
		| ((parentSessionRef: string, content: string, deliveryId?: string) => Promise<void>)
		| undefined;
	readonly #trustedExtensionPaths: readonly string[];
	readonly #sessions = new Map<string, ManagedSessionRecord>();
	/** attemptId -> sessionRef, enforcing one managed session per attempt. */
	readonly #attempts = new Map<string, string>();
	readonly #listeners = new Set<() => void>();

	constructor(options: ManagedSessionHostOptions) {
		this.#cwd = options.cwd;
		this.#sessionDir = options.sessionDir;
		this.#storage = options.storage ?? new FileSessionStorage();
		this.#createLifecycle = options.createLifecycle ?? (() => new DormantManagedSessionLifecycle());
		this.#activationAdapter = options.activationAdapter;
		this.#restoreAdapter = options.restoreAdapter;
		this.#deliverParentMessage = options.deliverParentMessage;
		this.#trustedExtensionPaths = [...(options.trustedExtensionPaths ?? [])];
	}

	/** Subscribes to roster-affecting changes (create/activate/park/resume/terminate/restore); returns an unsubscribe function. */
	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emitChange(): void {
		for (const listener of this.#listeners) listener();
	}

	/** Returns the child session's on-disk file, throwing if it is unexpectedly absent — the sidecar contract requires the child to be persisted before record publication. */
	#requireSessionFile(record: ManagedSessionRecord): string {
		const sessionFile = record.childManager.getSessionFile();
		if (sessionFile === undefined) {
			throw new Error(`managed session ${record.sessionRef} has no session file on disk before publication`);
		}
		return sessionFile;
	}
	#sidecarOf(record: ManagedSessionRecord, state: ManagedSessionSidecar["state"]): ManagedSessionSidecar {
		return {
			sessionRef: record.sessionRef,
			parentSessionRef: record.parentSessionRef,
			attemptId: record.attemptId,
			kind: record.kind,
			cwd: record.cwd,
			activityLabel: record.activityLabel,
			trustedExtensionPaths: [...record.trustedExtensionPaths],
			sessionFile: this.#requireSessionFile(record),
			createdAt: record.createdAt,
			lastActivity: record.lastActivity,
			state,
			ownerRef: record.ownerRef,
		};
	}

	/** Non-secret, non-live snapshot of every currently registered managed session (optionally filtered to one parent). Sourced only from `owner/session/parent/label/state` metadata — never binding bytes. */
	listSessions(parentSessionRef?: string): ManagedSessionSnapshot[] {
		const snapshots: ManagedSessionSnapshot[] = [];
		for (const record of this.#sessions.values()) {
			if (parentSessionRef !== undefined && record.parentSessionRef !== parentSessionRef) continue;
			snapshots.push({
				sessionRef: record.sessionRef,
				parentSessionRef: record.parentSessionRef,
				attemptId: record.attemptId,
				kind: record.kind,
				cwd: record.cwd,
				trustedExtensionPaths: [...record.trustedExtensionPaths],
				activityLabel: record.activityLabel,
				sessionFile: record.childManager.getSessionFile() ?? null,
				createdAt: record.createdAt,
				lastActivity: record.lastActivity,
				state: record.parkedByHub ? "parked" : record.staged ? "staged" : record.dormant ? "dormant" : "active",
				ownerRef: record.ownerRef,
				notice: record.notice,
			});
		}
		return snapshots;
	}

	/**
	 * Terminated managed sessions discoverable only through their on-disk
	 * sidecar — settled termination evicts them from {@link listSessions}'s
	 * live map, but the sidecar (and the child session transcript it points
	 * at) is never deleted, so history remains discoverable here exactly
	 * like `registerPersistedSubagents` does for ordinary subagents.
	 * Excludes any `sessionRef` currently live (defensive; termination and
	 * the sidecar write settle together, so this should not normally
	 * overlap in practice).
	 */
	async listPersistedHistory(): Promise<ManagedSessionSnapshot[]> {
		const persisted = await scanPersistedManagedSessions(this.#cwd, this.#sessionDir, this.#storage);
		return persisted.filter(snapshot => snapshot.state === "terminated" && !this.#sessions.has(snapshot.sessionRef));
	}

	/**
	 * Hub-side visibility toggle: hides a managed row from live-interactive
	 * roster actions without touching its lifecycle, loop, or the extension
	 * that owns it. Not a Yarraway lifecycle transition — purely local
	 * bookkeeping the Hub uses to gate its own controls.
	 */
	parkManagedSession(sessionRef: string): void {
		const record = this.#sessions.get(sessionRef);
		if (!record || record.parkedByHub) return;
		record.parkedByHub = true;
		this.#emitChange();
	}

	/** Inverse of {@link parkManagedSession}. */
	resumeManagedSession(sessionRef: string): void {
		const record = this.#sessions.get(sessionRef);
		if (!record || !record.parkedByHub) return;
		record.parkedByHub = false;
		record.notice = undefined;
		this.#emitChange();
	}

	/**
	 * Routes a message to the session's lifecycle. Ownership is exact, while
	 * dormant and restored-parked lifecycles reject delivery themselves.
	 */
	async sendManagedSessionMessage(options: ManagedSessionMessageOptions): Promise<void> {
		const record = this.#sessions.get(options.sessionRef);
		if (!record || record.attemptId !== options.attemptId) {
			throw new Error(`no managed session ${options.sessionRef} owned by attempt ${options.attemptId}`);
		}
		if (record.parkedByHub) {
			throw new Error(`managed session ${options.sessionRef} is parked`);
		}
		await record.lifecycle.sendMessage(options.content, {
			deliverAs: options.deliverAs,
			deliveryId: options.deliveryId,
		});
	}

	/**
	 * Delivers a child notification only to its recorded parent, never to a
	 * caller-provided destination.
	 */
	async notifyManagedSessionParent(options: ManagedSessionParentNotificationOptions): Promise<void> {
		const record = this.#sessions.get(options.childSessionRef);
		if (!record || record.attemptId !== options.attemptId) {
			throw new Error(`no managed session ${options.childSessionRef} owned by attempt ${options.attemptId}`);
		}
		if (record.dormant || record.parkedByHub) {
			throw new Error(`managed session ${options.childSessionRef} is not active`);
		}
		if (!this.#deliverParentMessage) {
			throw new Error(
				"notifyManagedSessionParent is not implemented: construct ManagedSessionHost with deliverParentMessage",
			);
		}
		await this.#deliverParentMessage(record.parentSessionRef, options.content, options.deliveryId);
	}

	/**
	 * Rebuilds the live registry from disk after a process restart, using
	 * only the persisted `{owner, session, parent, label, state}` sidecar
	 * metadata (never binding bytes, which are never written to disk).
	 * Persisted `dormant` sessions come back dormant, unchanged. Persisted
	 * `active` sessions require the trusted `restoreAdapter` to restore
	 * authority; a missing adapter, a thrown error, or an `undefined`
	 * return all park the row (non-runnable) with
	 * {@link MANAGED_SESSION_RESTORE_FAILED_NOTICE} instead of silently
	 * resuming it or dropping it from the roster. Terminated sessions are
	 * never reloaded live — they remain discoverable only through
	 * {@link scanPersistedManagedSessions}.
	 */
	async restoreFromDisk(): Promise<void> {
		const sidecars = await scanPersistedManagedSessions(this.#cwd, this.#sessionDir, this.#storage);
		for (const snapshot of sidecars) {
			if (snapshot.state === "terminated" || this.#sessions.has(snapshot.sessionRef)) continue;
			if (snapshot.sessionFile === null) continue;
			const childManager = await SessionManager.open(snapshot.sessionFile, this.#sessionDir, this.#storage);
			const record: ManagedSessionRecord = {
				sessionRef: snapshot.sessionRef,
				trustedExtensionPaths: [...snapshot.trustedExtensionPaths],
				parentSessionRef: snapshot.parentSessionRef,
				attemptId: snapshot.attemptId,
				kind: snapshot.kind,
				childManager,
				cwd: snapshot.cwd,
				activityLabel: snapshot.activityLabel,
				createdAt: snapshot.createdAt,
				lastActivity: snapshot.lastActivity,
				lifecycle: this.#createLifecycle(),
				dormant: true,
				ownerRef: snapshot.ownerRef,
			};
			if (snapshot.state === "active") {
				const restored = snapshot.ownerRef
					? await this.#restoreAdapter
							?.restoreAuthority({
								sessionRef: snapshot.sessionRef,
								parentSessionRef: snapshot.parentSessionRef,
								trustedExtensionPaths: [...snapshot.trustedExtensionPaths],
								attemptId: snapshot.attemptId,
								ownerRef: snapshot.ownerRef,
								childManager,
							})
							.catch(() => undefined)
					: undefined;
				if (restored) {
					record.lifecycle = restored;
					record.dormant = false;
				} else {
					record.parkedByHub = true;
					record.notice = MANAGED_SESSION_RESTORE_FAILED_NOTICE;
				}
			}
			this.#sessions.set(snapshot.sessionRef, record);
			this.#attempts.set(snapshot.attemptId, snapshot.sessionRef);
		}
		this.#emitChange();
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
			childManager = SessionManager.create(options.cwd, this.#sessionDir, this.#storage);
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

		const now = Date.now();
		const record: ManagedSessionRecord = {
			sessionRef,
			parentSessionRef: options.parentSessionRef,
			attemptId: options.attemptId,
			kind: options.kind,
			childManager,
			cwd: options.cwd,
			activityLabel: options.activityLabel ?? options.attemptId,
			trustedExtensionPaths: [...this.#trustedExtensionPaths],
			createdAt: now,
			lastActivity: now,
			lifecycle: this.#createLifecycle(),
			dormant: options.dormant,
		};
		this.#sessions.set(sessionRef, record);
		try {
			await writeSidecar(this.#sidecarOf(record, "dormant"));
		} catch (error) {
			this.#sessions.delete(sessionRef);
			this.#attempts.delete(options.attemptId);
			const sessionFile = childManager.getSessionFile();
			if (sessionFile) await childManager.dropSession(sessionFile).catch(() => {});
			throw error;
		}
		this.#emitChange();
		return { sessionRef };
	}

	/** Installs only private authority and persists the resulting staged boundary. */
	async stageManagedSessionBinding(options: StageManagedSessionBindingOptions): Promise<void> {
		const adapter = this.#activationAdapter;
		if (!adapter)
			throw new Error(
				"stageManagedSessionBinding is not implemented: construct ManagedSessionHost with an activationAdapter",
			);
		const record = this.#sessions.get(options.sessionRef);
		if (!record || record.attemptId !== options.attemptId || record.terminating) {
			throw new Error(`no dormant managed session ${options.sessionRef} owned by attempt ${options.attemptId}`);
		}
		if (!record.dormant || record.staged) return;
		if (!record.staging) {
			const staged: StageManagedSessionBindingOptions = {
				...options,
				privateBinding: options.privateBinding.slice(),
			};
			record.staging = (async () => {
				const ctx: ManagedSessionActivationContext = {
					sessionRef: record.sessionRef,
					attemptId: record.attemptId,
					parentSessionRef: record.parentSessionRef,
					childManager: record.childManager,
					privateBinding: staged.privateBinding,
					initialContext: staged.initialContext,
					trustedExtensionPaths: [...record.trustedExtensionPaths],
					host: this,
				};
				const binding = await adapter.installProtectedBinding(ctx);
				try {
					if (record.terminationRequested) {
						throw new Error(`managed session ${record.sessionRef} termination requested during binding staging`);
					}
					await writeSidecar(this.#sidecarOf(record, "staged"));
					if (record.terminationRequested) {
						throw new Error(`managed session ${record.sessionRef} termination requested during binding staging`);
					}
					record.staged = staged;
					record.stagedBindingRollback = binding.rollback;
					this.#emitChange();
				} catch (error) {
					record.staged = undefined;
					record.stagedBindingRollback = undefined;
					await binding.rollback().catch(() => {});
					throw error;
				}
			})().finally(() => {
				record.staging = undefined;
			});
		}
		await record.staging;
	}

	/** Activates a previously staged child without re-installing its binding. */
	async activateManagedSession(sessionRef: string, attemptId: string): Promise<void> {
		const adapter = this.#activationAdapter;
		if (!adapter) throw new Error("activateManagedSession requires an activationAdapter");
		const record = this.#sessions.get(sessionRef);
		if (!record || record.attemptId !== attemptId || record.terminating) {
			throw new Error(`no managed session ${sessionRef} owned by attempt ${attemptId}`);
		}
		if (!record.dormant) return;
		if (!record.staged) throw new Error(`managed session ${sessionRef} is not staged`);
		if (!record.activating) {
			record.activating = this.#activate(record, adapter).finally(() => {
				record.activating = undefined;
			});
		}
		await record.activating;
	}

	async #activate(record: ManagedSessionRecord, adapter: ManagedSessionActivationAdapter): Promise<void> {
		const staged = record.staged;
		if (!staged) throw new Error(`managed session ${record.sessionRef} is not staged`);
		const ctx: ManagedSessionActivationContext = {
			sessionRef: record.sessionRef,
			attemptId: record.attemptId,
			trustedExtensionPaths: [...record.trustedExtensionPaths],
			host: this,
			parentSessionRef: record.parentSessionRef,
			childManager: record.childManager,
			privateBinding: staged.privateBinding,
			initialContext: staged.initialContext,
		};
		const rollbacks: Array<() => Promise<void>> = [];
		let activationSidecarPublished = false;
		try {
			const context = await adapter.injectInitialContext(ctx);
			rollbacks.push(context.rollback);
			const hub = await adapter.registerWithHub(ctx);
			rollbacks.push(hub.rollback);
			const loop = await adapter.createAgentLoop(ctx);
			rollbacks.push(loop.rollback);
			if (record.terminationRequested)
				throw new Error(`managed session ${record.sessionRef} termination requested during activation`);
			await writeSidecar({
				...this.#sidecarOf(record, "activating"),
				ownerRef: hub.value.ownerRef,
			});
			activationSidecarPublished = true;
			if (record.terminationRequested)
				throw new Error(`managed session ${record.sessionRef} termination requested during activation`);
			const turn = await adapter.scheduleFirstTurn(ctx, loop.value);
			rollbacks.push(turn.rollback);
			await writeSidecar({
				...this.#sidecarOf(record, "active"),
				ownerRef: hub.value.ownerRef,
			});
			record.lifecycle = loop.value;
			record.parkedByHub = undefined;
			record.notice = undefined;
			record.ownerRef = hub.value.ownerRef;
			record.dormant = false;
			record.staged = undefined;
			record.stagedBindingRollback = undefined;
			this.#emitChange();
		} catch (error) {
			if (activationSidecarPublished) await writeSidecar(this.#sidecarOf(record, "staged")).catch(() => {});
			for (const rollback of rollbacks.reverse()) await rollback().catch(() => {});
			throw error;
		}
	}

	/** Resolves the host-owned child for one durable launch attempt, including after restart. */
	async managedSessionForAttempt(
		attemptId: string,
	): Promise<{ sessionRef: string; state: ManagedSessionState } | undefined> {
		const sessionRef = this.#attempts.get(attemptId);
		if (sessionRef === undefined) return undefined;
		return { sessionRef, state: await this.managedSessionState(sessionRef, attemptId) };
	}

	/** `dormant`/`staged`/`active` for an owned session; `absent` otherwise. */
	async managedSessionState(sessionRef: string, attemptId: string): Promise<ManagedSessionState> {
		const record = this.#sessions.get(sessionRef);
		if (!record || record.attemptId !== attemptId) return "absent";
		return record.dormant ? (record.staged ? "staged" : "dormant") : "active";
	}

	/** Idempotently terminates a child after all in-flight activation work settles. */
	async terminateManagedSession(sessionRef: string): Promise<void> {
		const record = this.#sessions.get(sessionRef);
		if (!record) return;
		if (!record.terminating) {
			record.terminationRequested = true;
			record.terminating = (async () => {
				await record.staging?.catch(() => {});
				await record.activating?.catch(() => {});
				await record.stagedBindingRollback?.().catch(() => {});
				await record.lifecycle.terminate();
				await writeSidecar(this.#sidecarOf(record, "terminated"));
				this.#sessions.delete(sessionRef);
				this.#attempts.delete(record.attemptId);
				this.#emitChange();
			})();
		}
		await record.terminating;
	}
}
