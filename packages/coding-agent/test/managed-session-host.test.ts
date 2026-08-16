import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import {
	DormantManagedSessionLifecycle,
	ManagedSessionHost,
	type ManagedSessionLifecycle,
} from "@oh-my-pi/pi-coding-agent/session/managed-session-host";
import { TempDir } from "@oh-my-pi/pi-utils";

function createHost(tempDir: TempDir, createLifecycle?: () => ManagedSessionLifecycle): ManagedSessionHost {
	return new ManagedSessionHost({
		cwd: tempDir.path(),
		sessionDir: tempDir.join("sessions"),
		createLifecycle,
	});
}

/** Every `.jsonl` line in the child session directory, parsed as JSON. */
function readChildSessionEntries(tempDir: TempDir): unknown[] {
	const sessionDir = tempDir.join("sessions");
	const files = fs.readdirSync(sessionDir).filter(name => name.endsWith(".jsonl"));
	expect(files).toHaveLength(1);
	const raw = fs.readFileSync(`${sessionDir}/${files[0]}`, "utf8");
	return raw
		.split("\n")
		.filter(line => line.length > 0)
		.map(line => JSON.parse(line));
}

function readChildSessionRawText(tempDir: TempDir): string {
	const sessionDir = tempDir.join("sessions");
	const files = fs.readdirSync(sessionDir).filter(name => name.endsWith(".jsonl"));
	expect(files).toHaveLength(1);
	return fs.readFileSync(`${sessionDir}/${files[0]}`, "utf8");
}

/** Narrows a parsed JSONL entry to a message entry without an unchecked cast. */
function isMessageEntry(entry: unknown): entry is { type: "message" } {
	if (typeof entry !== "object" || entry === null || !("type" in entry)) return false;
	return entry.type === "message";
}

describe("ManagedSessionHost", () => {
	it("returns a stable opaque reference and persists an empty child session", async () => {
		using tempDir = TempDir.createSync("@omp-managed-session-create-");
		const host = createHost(tempDir);

		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: "parent-session-1",
			attemptId: "attempt-1",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});

		expect(typeof sessionRef).toBe("string");
		expect(sessionRef.length).toBeGreaterThan(0);

		// Stable: repeated lookups against the same ref/attempt keep agreeing.
		await expect(host.managedSessionState(sessionRef, "attempt-1")).resolves.toBe("dormant");
		await expect(host.managedSessionState(sessionRef, "attempt-1")).resolves.toBe("dormant");

		// Persisted: exactly one child session file exists on disk, header-only.
		const entries = readChildSessionEntries(tempDir);
		expect(entries.length).toBeGreaterThan(0);
		const messageEntries = entries.filter(isMessageEntry);
		expect(messageEntries).toHaveLength(0);
	});

	it("does not let the same attemptId own two sessions", async () => {
		using tempDir = TempDir.createSync("@omp-managed-session-attempt-");
		const host = createHost(tempDir);

		await host.createManagedSession({
			parentSessionRef: "parent-session-1",
			attemptId: "attempt-shared",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});

		await expect(
			host.createManagedSession({
				parentSessionRef: "parent-session-2",
				attemptId: "attempt-shared",
				kind: "yarraway-activity",
				cwd: tempDir.path(),
				dormant: true,
			}),
		).rejects.toThrow(/attempt-shared/);
	});

	it("under concurrent creation for the same attemptId, exactly one call succeeds and no orphan ownership remains", async () => {
		using tempDir = TempDir.createSync("@omp-managed-session-race-");
		const host = createHost(tempDir);

		const results = await Promise.allSettled([
			host.createManagedSession({
				parentSessionRef: "parent-a",
				attemptId: "attempt-race",
				kind: "yarraway-activity",
				cwd: tempDir.path(),
				dormant: true,
			}),
			host.createManagedSession({
				parentSessionRef: "parent-b",
				attemptId: "attempt-race",
				kind: "yarraway-activity",
				cwd: tempDir.path(),
				dormant: true,
			}),
		]);

		const fulfilled = results.filter(
			(result): result is PromiseFulfilledResult<{ sessionRef: string }> => result.status === "fulfilled",
		);
		const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
		expect(fulfilled).toHaveLength(1);
		expect(rejected).toHaveLength(1);

		const winnerRef = fulfilled[0].value.sessionRef;
		// The loser's rejection names the exact winning ref — proving the
		// registry holds a single, consistent reservation rather than two
		// half-committed ones.
		expect(String(rejected[0].reason)).toContain(winnerRef);
		await expect(host.managedSessionState(winnerRef, "attempt-race")).resolves.toBe("dormant");

		// No orphan ownership survives the race: terminating the winner fully
		// releases attempt-race, and it can be reused immediately.
		await host.terminateManagedSession(winnerRef);
		await expect(
			host.createManagedSession({
				parentSessionRef: "parent-c",
				attemptId: "attempt-race",
				kind: "yarraway-activity",
				cwd: tempDir.path(),
				dormant: true,
			}),
		).resolves.toEqual({ sessionRef: expect.any(String) });
	});

	it("rejects prompt delivery, focus, agent-loop start, and tool execution while dormant", async () => {
		const lifecycle = new DormantManagedSessionLifecycle();

		await expect(lifecycle.sendMessage("hello", { deliverAs: "steer" })).rejects.toThrow(/dormant/);
		await expect(lifecycle.focus()).rejects.toThrow(/dormant/);
		await expect(lifecycle.start()).rejects.toThrow(/dormant/);
		await expect(lifecycle.tool()).rejects.toThrow(/dormant/);
	});

	it("reports dormant for the owning attempt and absent for a wrong attempt or unknown ref", async () => {
		using tempDir = TempDir.createSync("@omp-managed-session-state-");
		const host = createHost(tempDir);

		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: "parent-session-1",
			attemptId: "attempt-owner",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});

		await expect(host.managedSessionState(sessionRef, "attempt-owner")).resolves.toBe("dormant");
		await expect(host.managedSessionState(sessionRef, "attempt-imposter")).resolves.toBe("absent");
		await expect(host.managedSessionState("msess_does-not-exist", "attempt-owner")).resolves.toBe("absent");
	});

	it("terminates idempotently and returns only once the injected loop has settled", async () => {
		using tempDir = TempDir.createSync("@omp-managed-session-terminate-");
		let terminateCalls = 0;
		const settle = Promise.withResolvers<void>();
		let settledBeforeReturn = false;

		const host = createHost(tempDir, () => ({
			sendMessage: () => Promise.reject(new Error("unused")),
			focus: () => Promise.reject(new Error("unused")),
			start: () => Promise.reject(new Error("unused")),
			tool: () => Promise.reject(new Error("unused")),
			terminate: async () => {
				terminateCalls += 1;
				await settle.promise;
				settledBeforeReturn = true;
			},
		}));

		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: "parent-session-1",
			attemptId: "attempt-terminate",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});

		const firstTermination = host.terminateManagedSession(sessionRef);
		const secondTermination = host.terminateManagedSession(sessionRef);

		// Neither call has resolved yet: the injected loop hasn't settled.
		expect(settledBeforeReturn).toBe(false);

		settle.resolve();
		await Promise.all([firstTermination, secondTermination]);

		expect(settledBeforeReturn).toBe(true);
		expect(terminateCalls).toBe(1);
		await expect(host.managedSessionState(sessionRef, "attempt-terminate")).resolves.toBe("absent");

		// Idempotent: terminating an already-terminated (now-absent) ref is a safe no-op.
		await expect(host.terminateManagedSession(sessionRef)).resolves.toBeUndefined();
		expect(terminateCalls).toBe(1);
	});

	it("rejects binding delivery as not implemented without persisting the private bytes", async () => {
		using tempDir = TempDir.createSync("@omp-managed-session-binding-");
		const host = createHost(tempDir);

		const { sessionRef } = await host.createManagedSession({
			parentSessionRef: "parent-session-1",
			attemptId: "attempt-binding",
			kind: "yarraway-activity",
			cwd: tempDir.path(),
			dormant: true,
		});

		const before = readChildSessionRawText(tempDir);

		const privateBinding = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x13, 0x37, 0x42, 0x99]);
		const privateBindingBase64 = Buffer.from(privateBinding).toString("base64");
		const initialContext = "SECRET-INITIAL-CONTEXT-MARKER-4f8c";

		await expect(
			host.stageManagedSessionBinding({
				sessionRef,
				attemptId: "attempt-binding",
				privateBinding,
				initialContext,
			}),
		).rejects.toThrow(/not implemented/);

		const after = readChildSessionRawText(tempDir);
		expect(after).toBe(before);
		expect(after).not.toContain(privateBindingBase64);
		expect(after).not.toContain(initialContext);

		const entries = readChildSessionEntries(tempDir);
		const messageEntries = entries.filter(isMessageEntry);
		expect(messageEntries).toHaveLength(0);
	});
});
