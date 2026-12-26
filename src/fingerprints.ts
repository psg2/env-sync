import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Vercel never returns the value of a sensitive variable, so `env-sync diff`
 * could not tell whether it is current. Each push leaves a keyed hash of what it
 * wrote here, on this machine only: a hash stored on Vercel (in the variable's
 * comment, say) would let anyone who can see the project test guesses of a secret.
 */
interface Store {
	/** Random per machine, hex. */
	key: string;
	/** Project ID → Vercel variable ID → what the last push left there. */
	projects: Record<string, Record<string, Fingerprint>>;
}

interface Fingerprint {
	hash: string;
	/** Vercel's `updatedAt` right after the push; another one means a later edit. */
	updatedAt: number;
}

export interface StoredVar {
	id: string;
	updatedAt?: number;
}

/** "unknown": never pushed from this machine. "edited": changed on Vercel after that push. */
export type FingerprintMatch = "same" | "different" | "edited" | "unknown";

function storePath(): string {
	const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	return join(state, "env-sync", "vercel.json");
}

function load(): Store | undefined {
	try {
		const store = JSON.parse(readFileSync(storePath(), "utf8")) as Store;
		return store.key && store.projects ? store : undefined;
	} catch {
		return undefined;
	}
}

function hash(key: string, id: string, value: string): string {
	// The ID keeps two variables with the same value from sharing a hash.
	return createHmac("sha256", Buffer.from(key, "hex")).update(`${id}\0${value}`).digest("hex");
}

/** Record what was just pushed, dropping the entries of variables that no longer exist. */
export function saveFingerprints(
	projectId: string,
	pushed: { entry: StoredVar; value: string }[],
	currentIds: string[],
): void {
	const store = load() ?? { key: randomBytes(32).toString("hex"), projects: {} };
	const ids = new Set(currentIds);
	const entries = Object.fromEntries(
		Object.entries(store.projects[projectId] ?? {}).filter(([id]) => ids.has(id)),
	);
	for (const { entry, value } of pushed) {
		if (entry.updatedAt === undefined) continue;
		entries[entry.id] = {
			hash: hash(store.key, entry.id, value),
			updatedAt: entry.updatedAt,
		};
	}
	store.projects[projectId] = entries;

	const path = storePath();
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, path);
}

/** Looks up fingerprints of one project; reads the store once. */
export function fingerprintMatcher(
	projectId: string,
): (entry: StoredVar, value: string) => FingerprintMatch {
	const store = load();
	return (entry, value) => {
		const saved = store?.projects[projectId]?.[entry.id];
		if (!store || !saved) return "unknown";
		if (saved.updatedAt !== entry.updatedAt) return "edited";
		return saved.hash === hash(store.key, entry.id, value) ? "same" : "different";
	};
}
