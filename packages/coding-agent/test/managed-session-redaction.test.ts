import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, PROTECTED_BINDING_RESTORE_FAILED_NOTICE } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	type ManagedSessionActivationAdapter,
	type ManagedSessionActivationContext,
	type ManagedSessionActivationStageResult,
	ManagedSessionHost,
	type ManagedSessionLifecycle,
} from "@oh-my-pi/pi-coding-agent/session/managed-session-host";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

/** Distinctive, non-guessable byte marker so a search for it in disk/export output cannot false-positive on unrelated data. */
const privateBinding = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x13, 0x37, 0x42, 0x99, 0xc0, 0xff, 0xee, 0x01]);
const privateBindingBase64 = Buffer.from(privateBinding).toString("base64");
const initialContext = "PLAIN-INITIAL-CONTEXT-MARKER-9c21";

async function stageAndActivate(
	host: Pick<ManagedSessionHost, "stageManagedSessionBinding" | "activateManagedSession">,
	options: Parameters<ManagedSessionHost["stageManagedSessionBinding"]>[0],
): Promise<void> {
	await host.stageManagedSessionBinding(options);
	await host.activateManagedSession(options.sessionRef, options.attemptId);
}

const disposeAfter: AgentSession[] = [];
const authStoragesToClose: AuthStorage[] = [];

afterEach(async () => {
	for (const session of disposeAfter.splice(0)) {
		await session.dispose().catch(() => {});
	}
	for (const authStorage of authStoragesToClose.splice(0)) {
		authStorage.close();
	}
});

/** Real `ModelRegistry` backed by a real (file-backed) `AuthStorage` — `AgentSession`'s constructor dereferences `modelRegistry.authStorage` while syncing its session id, so this cannot be a partial/undefined stand-in. */
async function createModelRegistry(tempDir: TempDir): Promise<ModelRegistry> {
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	authStoragesToClose.push(authStorage);
	return new ModelRegistry(authStorage);
}

/**
 * Realistic activation adapter: constructs a genuine `AgentSession` bound to
 * the managed child's own `SessionManager` (and a real `ModelRegistry`) and
 * installs the protected binding onto it via the new WeakMap-backed
 * primitive, so the redaction assertions below exercise the real surfaces
 * (JSONL, export, message array, thrown errors) rather than a synthetic
 * stand-in.
 */
class RealAdapter implements ManagedSessionActivationAdapter {
	readonly sessions = new Map<string, AgentSession>();
	readonly hubRows = new Map<string, { ownerRef: string }>();
	installFailure: Error | undefined;
	registerFailure: Error | undefined;
	/**
	 * Staged (not yet durably written) initial-context text per session,
	 * installed by `injectInitialContext` and only persisted to the real
	 * `SessionManager` by `scheduleFirstTurn` (the final stage). Deferring the
	 * actual append means a failure at any stage in between never reaches
	 * disk — there is no generic "undo a specific past append" primitive on
	 * `SessionManager` to roll a durable write back with, so this adapter
	 * simply never commits it until every other stage has already committed.
	 */
	readonly #stagedContext = new Map<string, string>();

	constructor(private readonly modelRegistry: ModelRegistry) {}

	async installProtectedBinding(ctx: ManagedSessionActivationContext): Promise<ManagedSessionActivationStageResult> {
		if (this.installFailure) throw this.installFailure;
		const session = new AgentSession({
			agent: new Agent({}),
			sessionManager: ctx.childManager,
			settings: Settings.isolated(),
			modelRegistry: this.modelRegistry,
		});
		session.installProtectedBinding(ctx.privateBinding);
		this.sessions.set(ctx.sessionRef, session);
		return {
			value: undefined,
			rollback: async () => {
				session.clearProtectedBinding();
				await session.dispose();
				this.sessions.delete(ctx.sessionRef);
			},
		};
	}

	async injectInitialContext(ctx: ManagedSessionActivationContext): Promise<ManagedSessionActivationStageResult> {
		const session = this.sessions.get(ctx.sessionRef);
		if (!session) throw new Error("installProtectedBinding must run before injectInitialContext");
		this.#stagedContext.set(ctx.sessionRef, ctx.initialContext);
		return {
			value: undefined,
			rollback: async () => {
				this.#stagedContext.delete(ctx.sessionRef);
			},
		};
	}

	async registerWithHub(
		ctx: ManagedSessionActivationContext,
	): Promise<ManagedSessionActivationStageResult<{ ownerRef: string }>> {
		if (this.registerFailure) throw this.registerFailure;
		const ownerRef = `hub-owner-${ctx.sessionRef}`;
		this.hubRows.set(ctx.sessionRef, { ownerRef });
		return {
			value: { ownerRef },
			rollback: async () => {
				this.hubRows.delete(ctx.sessionRef);
			},
		};
	}

	async createAgentLoop(
		ctx: ManagedSessionActivationContext,
	): Promise<ManagedSessionActivationStageResult<ManagedSessionLifecycle>> {
		const session = this.sessions.get(ctx.sessionRef);
		if (!session) throw new Error("installProtectedBinding must run before createAgentLoop");
		const lifecycle: ManagedSessionLifecycle = {
			sendMessage: () => Promise.reject(new Error("unused in this test")),
			focus: () => Promise.reject(new Error("unused in this test")),
			start: () => Promise.reject(new Error("unused in this test")),
			tool: () => Promise.reject(new Error("unused in this test")),
			terminate: async () => {},
		};
		return { value: lifecycle, rollback: async () => {} };
	}

	async scheduleFirstTurn(
		ctx: ManagedSessionActivationContext,
		_lifecycle: ManagedSessionLifecycle,
	): Promise<ManagedSessionActivationStageResult> {
		const session = this.sessions.get(ctx.sessionRef);
		if (!session) throw new Error("installProtectedBinding must run before scheduleFirstTurn");
		const staged = this.#stagedContext.get(ctx.sessionRef);
		if (staged !== undefined) {
			session.sessionManager.appendCustomMessageEntry("managed-session-initial-context", staged, false);
			this.#stagedContext.delete(ctx.sessionRef);
		}
		// "Scheduling" only — never actually runs a turn (no model/network in this test).
		return { value: undefined, rollback: async () => {} };
	}
}

function createHost(tempDir: TempDir, adapter: ManagedSessionActivationAdapter): ManagedSessionHost {
	return new ManagedSessionHost({
		cwd: tempDir.path(),
		sessionDir: tempDir.join("sessions"),
		activationAdapter: adapter,
	});
}

function readChildSessionRawText(tempDir: TempDir): string {
	const sessionDir = tempDir.join("sessions");
	const files = fs.readdirSync(sessionDir).filter(name => name.endsWith(".jsonl"));
	expect(files).toHaveLength(1);
	return fs.readFileSync(`${sessionDir}/${files[0]}`, "utf8");
}

/** Captures console.log/warn/error output for the duration of `fn`, restoring the originals afterward even if `fn` throws. */
async function captureLogs(fn: () => Promise<void>): Promise<string[]> {
	const captured: string[] = [];
	const original = { log: console.log, warn: console.warn, error: console.error };
	const spy =
		(sink: (...args: unknown[]) => void) =>
		(...args: unknown[]) => {
			captured.push(args.map(a => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(" "));
			sink(...args);
		};
	console.log = spy(original.log);
	console.warn = spy(original.warn);
	console.error = spy(original.error);
	try {
		await fn();
	} finally {
		console.log = original.log;
		console.warn = original.warn;
		console.error = original.error;
	}
	return captured;
}

describe("managed-session activation redaction", () => {
	it("never writes the protected binding (raw or base64) to the child JSONL, even though the initial context legitimately is", async () => {
		using tempDir = TempDir.createSync("@omp-redaction-jsonl-");
		const adapter = new RealAdapter(await createModelRegistry(tempDir));
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: "parent-1",
			attemptId: "attempt-jsonl",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});

		await stageAndActivate(host, {
			sessionRef,
			attemptId: "attempt-jsonl",
			privateBinding,
			initialContext,
		});
		disposeAfter.push(adapter.sessions.get(sessionRef)!);

		const raw = readChildSessionRawText(tempDir);
		expect(raw).not.toContain(privateBindingBase64);
		expect(raw).not.toContain(Buffer.from(privateBinding).toString("hex"));
		// The (non-secret) initial context IS legitimately persisted by stage 2.
		expect(raw).toContain(initialContext);
	});

	it("never writes the protected binding into the exported HTML transcript", async () => {
		using tempDir = TempDir.createSync("@omp-redaction-export-");
		const adapter = new RealAdapter(await createModelRegistry(tempDir));
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: "parent-1",
			attemptId: "attempt-export",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});
		await stageAndActivate(host, {
			sessionRef,
			attemptId: "attempt-export",
			privateBinding,
			initialContext,
		});
		const session = adapter.sessions.get(sessionRef)!;
		disposeAfter.push(session);

		const outputPath = tempDir.join("export.html");
		await session.exportToHtml(outputPath);
		const html = fs.readFileSync(outputPath, "utf8");
		expect(html).not.toContain(privateBindingBase64);
		expect(html).not.toContain(Buffer.from(privateBinding).toString("hex"));
	});

	it("never surfaces the protected binding through AgentSession.messages", async () => {
		using tempDir = TempDir.createSync("@omp-redaction-messages-");
		const adapter = new RealAdapter(await createModelRegistry(tempDir));
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: "parent-1",
			attemptId: "attempt-messages",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});
		await stageAndActivate(host, {
			sessionRef,
			attemptId: "attempt-messages",
			privateBinding,
			initialContext,
		});
		const session = adapter.sessions.get(sessionRef)!;
		disposeAfter.push(session);

		expect(session.hasProtectedBinding()).toBe(true);
		const serializedMessages = JSON.stringify(session.messages);
		expect(serializedMessages).not.toContain(privateBindingBase64);
		expect(serializedMessages).not.toContain(Buffer.from(privateBinding).toString("hex"));
	});

	it("exposes no accessor that returns the raw protected binding bytes", async () => {
		using tempDir = TempDir.createSync("@omp-redaction-accessor-");
		const adapter = new RealAdapter(await createModelRegistry(tempDir));
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: "parent-1",
			attemptId: "attempt-accessor",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});
		await stageAndActivate(host, {
			sessionRef,
			attemptId: "attempt-accessor",
			privateBinding,
			initialContext,
		});
		const session = adapter.sessions.get(sessionRef)!;
		disposeAfter.push(session);

		// Only presence, never bytes, is observable.
		expect(session.hasProtectedBinding()).toBe(true);
		expect((session as unknown as Record<string, unknown>).getProtectedBinding).toBeUndefined();
		expect((session as unknown as Record<string, unknown>).protectedBinding).toBeUndefined();

		// No enumerable own property on the instance holds the bytes (the
		// WeakMap lives at module scope, keyed by `this`, never copied onto
		// the instance itself).
		for (const key of Object.getOwnPropertyNames(session)) {
			const value = (session as unknown as Record<string, unknown>)[key];
			if (value instanceof Uint8Array) {
				expect(Buffer.from(value).toString("base64")).not.toBe(privateBindingBase64);
			}
		}
	});

	it("never leaks the protected binding through a thrown activation error or a rejected double-install", async () => {
		using tempDir = TempDir.createSync("@omp-redaction-errors-");
		const modelRegistry = await createModelRegistry(tempDir);
		const adapter = new RealAdapter(modelRegistry);
		adapter.installFailure = new Error(
			`stage failed while handling attempt for binding of length ${privateBinding.byteLength}`,
		);
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: "parent-1",
			attemptId: "attempt-errors",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});

		let caught: unknown;
		try {
			await stageAndActivate(host, {
				sessionRef,
				attemptId: "attempt-errors",
				privateBinding,
				initialContext,
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(Error);
		const message = String((caught as Error).message);
		expect(message).not.toContain(privateBindingBase64);
		expect(message).not.toContain(Buffer.from(privateBinding).toString("hex"));

		// A direct double-install on a bare (but fully real — not mocked) AgentSession
		// also never echoes the bytes. Its own real, file-backed SessionManager, since
		// activation above failed before ever constructing one for `sessionRef`.
		const bareManager = SessionManager.create(
			tempDir.path(),
			tempDir.join("bare-sessions"),
			new FileSessionStorage(),
		);
		await bareManager.ensureOnDisk();
		const bareSession = new AgentSession({
			agent: new Agent({}),
			sessionManager: bareManager,
			settings: Settings.isolated(),
			modelRegistry,
		});
		disposeAfter.push(bareSession);
		bareSession.installProtectedBinding(privateBinding);
		let installError: unknown;
		try {
			bareSession.installProtectedBinding(privateBinding);
		} catch (error) {
			installError = error;
		}
		expect(installError).toBeInstanceOf(Error);
		expect(String((installError as Error).message)).not.toContain(privateBindingBase64);
	});

	it("never writes the protected binding to captured console output during a successful or a failing activation", async () => {
		using tempDir = TempDir.createSync("@omp-redaction-logs-success-");
		const adapter = new RealAdapter(await createModelRegistry(tempDir));
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: "parent-1",
			attemptId: "attempt-logs",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});

		const successLogs = await captureLogs(async () => {
			await stageAndActivate(host, {
				sessionRef,
				attemptId: "attempt-logs",
				privateBinding,
				initialContext,
			});
		});
		disposeAfter.push(adapter.sessions.get(sessionRef)!);
		for (const line of successLogs) {
			expect(line).not.toContain(privateBindingBase64);
		}

		using tempDir2 = TempDir.createSync("@omp-redaction-logs-failure-");
		const failingAdapter = new RealAdapter(await createModelRegistry(tempDir2));
		failingAdapter.installFailure = new Error("injected install failure");
		const failingHost = createHost(tempDir2, failingAdapter);
		const { sessionRef: failingRef } = await failingHost.createManagedSession({
			parentSessionRef: "parent-1",
			attemptId: "attempt-logs-fail",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});
		const failureLogs = await captureLogs(async () => {
			await stageAndActivate(failingHost, {
				sessionRef: failingRef,
				attemptId: "attempt-logs-fail",
				privateBinding,
				initialContext,
			}).catch(() => {});
		});
		for (const line of failureLogs) {
			expect(line).not.toContain(privateBindingBase64);
		}
	});

	it("never records the protected binding in staged Hub metadata", async () => {
		using tempDir = TempDir.createSync("@omp-redaction-hub-");
		const adapter = new RealAdapter(await createModelRegistry(tempDir));
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: "parent-1",
			attemptId: "attempt-hub",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});
		await stageAndActivate(host, { sessionRef, attemptId: "attempt-hub", privateBinding, initialContext });
		disposeAfter.push(adapter.sessions.get(sessionRef)!);

		const hubRow = adapter.hubRows.get(sessionRef);
		expect(hubRow).toBeDefined();
		const serializedHubRow = JSON.stringify(hubRow);
		expect(serializedHubRow).not.toContain(privateBindingBase64);
		expect(serializedHubRow).not.toContain(Buffer.from(privateBinding).toString("hex"));
		// The owner reference is a non-secret handle derived only from the sessionRef.
		expect(hubRow?.ownerRef).toBe(`hub-owner-${sessionRef}`);
	});

	it("never leaks the initial context to disk when a later stage fails after injectInitialContext already staged it", async () => {
		using tempDir = TempDir.createSync("@omp-redaction-later-stage-");
		const adapter = new RealAdapter(await createModelRegistry(tempDir));
		adapter.registerFailure = new Error("injected registerWithHub failure");
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: "parent-1",
			attemptId: "attempt-later-stage",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});

		await expect(
			stageAndActivate(host, {
				sessionRef,
				attemptId: "attempt-later-stage",
				privateBinding,
				initialContext,
			}),
		).rejects.toThrow(/injected registerWithHub failure/);

		// The failed activation rolls context back before it reaches JSONL. The
		// private binding remains staged in memory for a retry, never serialized.
		const raw = readChildSessionRawText(tempDir);
		expect(raw).not.toContain(initialContext);
		expect(raw).not.toContain(privateBindingBase64);
		expect(raw).not.toContain(Buffer.from(privateBinding).toString("hex"));
		expect(adapter.sessions.has(sessionRef)).toBe(true);
		await expect(host.managedSessionState(sessionRef, "attempt-later-stage")).resolves.toBe("staged");
	});

	it("restoreProtectedBinding rehydrates authority from an owner-only reference, is idempotent, and never re-invokes restore once installed", async () => {
		using tempDir = TempDir.createSync("@omp-redaction-restore-success-");
		const modelRegistry = await createModelRegistry(tempDir);
		const sessionManager = SessionManager.create(
			tempDir.path(),
			tempDir.join("restore-sessions"),
			new FileSessionStorage(),
		);
		await sessionManager.ensureOnDisk();
		const session = new AgentSession({
			agent: new Agent({}),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
		});
		disposeAfter.push(session);

		let restoreCalls = 0;
		const restore = async (ownerRef: string) => {
			restoreCalls += 1;
			expect(ownerRef).toBe("owner-ref-1");
			return privateBinding;
		};

		expect(session.hasProtectedBinding()).toBe(false);
		await expect(session.restoreProtectedBinding("owner-ref-1", restore)).resolves.toBe(true);
		expect(session.hasProtectedBinding()).toBe(true);
		expect(session.protectedBindingNotice).toBeUndefined();
		expect(restoreCalls).toBe(1);

		// Idempotent: a session that already has a binding installed short-circuits to
		// `true` without invoking `restore` again - repeated/duplicate restoration
		// delivery for one owner never re-touches the private bytes.
		await expect(session.restoreProtectedBinding("owner-ref-1", restore)).resolves.toBe(true);
		expect(restoreCalls).toBe(1);

		expect(JSON.stringify(session.messages)).not.toContain(privateBindingBase64);
	});

	it("restoreProtectedBinding keeps the session non-runnable with a deterministic notice on a throw, an undefined result, or an empty buffer", async () => {
		using tempDir = TempDir.createSync("@omp-redaction-restore-failure-");
		const modelRegistry = await createModelRegistry(tempDir);

		const makeBareSession = () => {
			const sessionManager = SessionManager.create(
				tempDir.path(),
				tempDir.join(`restore-fail-${Math.random()}`),
				new FileSessionStorage(),
			);
			const session = new AgentSession({
				agent: new Agent({}),
				sessionManager,
				settings: Settings.isolated(),
				modelRegistry,
			});
			disposeAfter.push(session);
			return session;
		};

		const throwingRestore = async () => {
			throw new Error(`restore backend unreachable, binding length was ${privateBinding.byteLength}`);
		};
		const undefinedRestore = async () => undefined;
		const emptyRestore = async () => new Uint8Array(0);

		for (const restore of [throwingRestore, undefinedRestore, emptyRestore]) {
			const session = makeBareSession();
			await expect(session.restoreProtectedBinding("owner-ref-missing", restore)).resolves.toBe(false);
			expect(session.hasProtectedBinding()).toBe(false);
			expect(session.protectedBindingNotice).toBe(PROTECTED_BINDING_RESTORE_FAILED_NOTICE);
			expect(session.protectedBindingNotice).not.toContain(privateBindingBase64);
		}
	});

	it("installProtectedBinding rejects an empty binding during activation, leaving the session dormant with no committed stages", async () => {
		using tempDir = TempDir.createSync("@omp-redaction-empty-binding-");
		const adapter = new RealAdapter(await createModelRegistry(tempDir));
		const host = createHost(tempDir, adapter);
		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: "parent-1",
			attemptId: "attempt-empty",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});

		await expect(
			stageAndActivate(host, {
				sessionRef,
				attemptId: "attempt-empty",
				privateBinding: new Uint8Array(0),
				initialContext,
			}),
		).rejects.toThrow(/protected binding must not be empty/);

		// Stage 1 threw before ever committing - no later stage ran at all.
		await expect(host.managedSessionState(sessionRef, "attempt-empty")).resolves.toBe("dormant");
		expect(adapter.hubRows.has(sessionRef)).toBe(false);
		const raw = readChildSessionRawText(tempDir);
		expect(raw).not.toContain(initialContext);
	});

	it("restoreProtectedBinding shares one restoration and one install across concurrent callers on the same session", async () => {
		using tempDir = TempDir.createSync("@omp-redaction-restore-concurrent-");
		const modelRegistry = await createModelRegistry(tempDir);
		const sessionManager = SessionManager.create(
			tempDir.path(),
			tempDir.join("restore-concurrent-sessions"),
			new FileSessionStorage(),
		);
		await sessionManager.ensureOnDisk();
		const session = new AgentSession({
			agent: new Agent({}),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
		});
		disposeAfter.push(session);

		let restoreCalls = 0;
		const deferred = Promise.withResolvers<Uint8Array | undefined>();
		const restore = async () => {
			restoreCalls += 1;
			return deferred.promise;
		};

		// Two concurrent callers, neither awaited before the second is issued.
		const p1 = session.restoreProtectedBinding("owner-ref-concurrent", restore);
		const p2 = session.restoreProtectedBinding("owner-ref-concurrent", restore);

		deferred.resolve(privateBinding);
		const [r1, r2] = await Promise.all([p1, p2]);

		expect(r1).toBe(true);
		expect(r2).toBe(true);
		expect(restoreCalls).toBe(1);
		expect(session.hasProtectedBinding()).toBe(true);
		expect(JSON.stringify(session.messages)).not.toContain(privateBindingBase64);
	});

	it("clearProtectedBinding invalidates a stale in-flight restoreProtectedBinding via a generation token", async () => {
		using tempDir = TempDir.createSync("@omp-redaction-restore-clear-race-");
		const modelRegistry = await createModelRegistry(tempDir);
		const sessionManager = SessionManager.create(
			tempDir.path(),
			tempDir.join("restore-clear-race-sessions"),
			new FileSessionStorage(),
		);
		await sessionManager.ensureOnDisk();
		const session = new AgentSession({
			agent: new Agent({}),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
		});
		disposeAfter.push(session);

		const deferred = Promise.withResolvers<Uint8Array | undefined>();
		const restore = async () => deferred.promise;

		const pendingRestore = session.restoreProtectedBinding("owner-ref-clear-race", restore);
		// The owner explicitly revokes authority while the restore is still in flight.
		session.clearProtectedBinding();
		// The stale restore now resolves with otherwise-valid bytes - too late.
		deferred.resolve(privateBinding);

		await expect(pendingRestore).resolves.toBe(false);
		expect(session.hasProtectedBinding()).toBe(false);
		expect(session.protectedBindingNotice).toBe(PROTECTED_BINDING_RESTORE_FAILED_NOTICE);
	});
});
