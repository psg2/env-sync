import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { diff } from "./diff";
import { sync } from "./sync";
import type { Config } from "./types";

interface FakeVar {
	id: string;
	key: string;
	value: string;
	type: string;
	target?: string[];
	gitBranch?: string;
	updatedAt: number;
}

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 0, 10, 12);

let dir: string;
let vercel: FakeVar[];
let hiddenProduction: number;
let now: number;
let writes: string[];
let output: string[];

/** Behaves like the real API: sensitive values never come back, and the listing only has ciphertext. */
const fakeVercel: typeof fetch = async (input, init) => {
	const { pathname } = new URL(String(input));
	const method = init?.method ?? "GET";
	const body = init?.body ? JSON.parse(String(init.body)) : undefined;
	const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
	const id = pathname.match(/\/env\/(.+)$/)?.[1];
	const found = vercel.find((e) => e.id === id);
	if (method !== "GET") writes.push(`${method} ${pathname}`);

	if (method === "GET" && !id) {
		const envs = vercel.map((e) => ({
			...e,
			value: e.type === "sensitive" ? "" : e.type === "plain" ? e.value : `eyJ-${e.id}`,
			decrypted: false,
		}));
		return reply({ envs, hiddenProductionEnvCount: hiddenProduction });
	}
	if (method === "POST") {
		vercel.push({ ...body, id: `env_${vercel.length}_${body.key}`, updatedAt: ++now });
		return reply({ created: {} }, 201);
	}
	if (!found) return reply({ error: { code: "not_found" } }, 404);
	if (method === "GET") {
		return found.type === "sensitive"
			? reply({ ...found, value: "", decrypted: false })
			: reply({ ...found, decrypted: true });
	}
	if (method === "PATCH") Object.assign(found, body, { updatedAt: ++now });
	if (method === "DELETE") vercel = vercel.filter((e) => e.id !== id);
	return reply({});
};

/** Items as `op` would serve them; every field of an item shares its `updated_at`. */
function setItems(items: Record<string, { updatedAt: number; fields: Record<string, string> }>) {
	const cases: string[] = [];
	const seds: string[] = [];
	for (const [item, { updatedAt, fields }] of Object.entries(items)) {
		cases.push(`${item}) echo '{"updated_at":"${new Date(updatedAt).toISOString()}"}'; exit 0;;`);
		for (const [field, value] of Object.entries(fields)) {
			seds.push(`-e 's|{{ op://Vault/${item}/${field} }}|${value}|'`);
			cases.push(`op://Vault/${item}/${field}) echo '${value}'; exit 0;;`);
		}
	}
	const op = join(dir, "bin", "op");
	writeFileSync(
		op,
		`#!/bin/sh
if [ "$1" = inject ]; then
	out=$(sed ${seds.join(" ")})
	case "$out" in *"{{ op://"*) exit 1;; esac
	echo "$out"; exit 0
fi
[ "$1" = item ] && shift
case "$2" in
${cases.join("\n")}
esac
echo "not found" >&2; exit 1
`,
	);
	chmodSync(op, 0o755);
}

function config(vars: Record<string, string>, environments = ["production"]): Config {
	return {
		groups: { g: vars },
		targets: {
			prod: { type: "vercel", environments, groups: ["g"] },
			local: { type: "file", path: ".env.local", groups: ["g"] },
		},
	};
}

function entry(key: string, value: string, over: Partial<FakeVar> = {}): FakeVar {
	return {
		id: `id_${key}`,
		key,
		value,
		type: "encrypted",
		target: ["production"],
		updatedAt: T0,
		...over,
	};
}

async function runDiff(c: Config) {
	output = [];
	const ok = await diff(c, { configDir: dir });
	return { ok, text: output.join("\n") };
}

const push = (c: Config) => sync(c, { targets: ["prod"], configDir: dir });
/** The report line that starts with `mark` and names `key`. */
const line = (text: string, mark: string, key: string) =>
	text.split("\n").find((l) => l.trim().startsWith(`${mark} ${key}`));

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "env-sync-diff-"));
	mkdirSync(join(dir, "bin"));
	mkdirSync(join(dir, ".vercel"));
	writeFileSync(join(dir, ".vercel/project.json"), '{"projectId":"prj_1","orgId":"team_1"}');
	vi.stubEnv("PATH", `${join(dir, "bin")}${delimiter}${process.env.PATH}`);
	vi.stubEnv("XDG_STATE_HOME", join(dir, "state"));
	vi.stubEnv("VERCEL_TOKEN", "test-token");
	vi.stubGlobal("fetch", fakeVercel);
	for (const method of ["log", "warn", "error"] as const) {
		vi.spyOn(console, method).mockImplementation((...args) => {
			output.push(args.join(" "));
		});
	}
	vercel = [];
	hiddenProduction = 0;
	now = T0;
	writes = [];
	output = [];
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(dir, { recursive: true, force: true });
});

describe("diff", () => {
	test("sorts readable variables into new, changed, same and Vercel-only, writing nothing", async () => {
		vercel = [
			entry("SAME", "a"),
			entry("PLAIN", "p", { type: "plain" }),
			entry("CHANGED", "old-value"),
			entry("FROM_NEON", "x"),
			entry("BRANCH_ONLY", "b", { target: ["preview"], gitBranch: "feat" }),
			entry("CUSTOM_ENV", "c", { target: undefined }),
		];
		const { ok, text } = await runDiff(
			config({ SAME: "a", PLAIN: "p", CHANGED: "new-value", ADDED: "n" }),
		);

		expect(ok).toBe(true);
		expect(line(text, "+", "ADDED")).toBeDefined();
		expect(line(text, "~", "CHANGED")).toContain("value differs");
		expect(text).toContain("= 2 the same");
		expect(text).toMatch(/Only on Vercel.*: FROM_NEON$/m);
		expect(writes).toEqual([]);
	});

	test("after a push, tells exactly which secret of a shared item changed", async () => {
		const c = config({ A: "op://Vault/app/A", B: "op://Vault/app/B" });
		setItems({ app: { updatedAt: T0, fields: { A: "a1", B: "b1" } } });
		await push(c);
		expect((await runDiff(c)).text).toContain("= 2 the same");

		setItems({ app: { updatedAt: T0 + DAY, fields: { A: "a2", B: "b1" } } });
		const { text } = await runDiff(c);
		expect(line(text, "~", "A")).toContain("value differs");
		expect(text).toContain("= 1 the same");
	});

	test("does not trust the last push once the variable was edited on Vercel", async () => {
		const c = config({ A: "op://Vault/app/A" });
		setItems({ app: { updatedAt: T0, fields: { A: "a1" } } });
		await push(c);
		Object.assign(vercel[0], { value: "typed-in-dashboard", updatedAt: now + DAY });

		expect(line((await runDiff(c)).text, "?", "A")).toContain("edited on Vercel");
	});

	test("falls back to dates for secrets never pushed from this machine", async () => {
		vercel = [
			entry("STALE", "x", { type: "sensitive" }),
			entry("FRESH", "x", { type: "sensitive" }),
		];
		setItems({
			edited: { updatedAt: T0 + DAY, fields: { S: "x" } },
			untouched: { updatedAt: T0 - DAY, fields: { F: "x" } },
		});
		const { text } = await runDiff(
			config({ STALE: "op://Vault/edited/S", FRESH: "op://Vault/untouched/F" }),
		);
		expect(line(text, "?", "STALE")).toContain("probably out of date");
		expect(text).toMatch(/probably the same.*: FRESH$/m);
	});

	test("reports a secret still stored as readable, even with the right value", async () => {
		vercel = [entry("A", "a1")];
		setItems({ app: { updatedAt: T0, fields: { A: "a1" } } });
		const { text } = await runDiff(config({ A: "op://Vault/app/A" }));
		expect(line(text, "~", "A")).toContain("same value, becomes sensitive");
	});

	test("compares each environment of a target on its own", async () => {
		vercel = [entry("URL", "x", { target: ["preview"] })];
		const { text } = await runDiff(config({ URL: "x" }, ["preview", "production"]));
		const [preview, production] = text.split("[production]");
		expect(preview).toContain("= 1 the same");
		expect(line(production, "+", "URL")).toBeDefined();
	});

	test("an unresolved secret fails the run but the others are still compared", async () => {
		vercel = [entry("URL", "old")];
		setItems({ app: { updatedAt: T0, fields: {} } });
		const { ok, text } = await runDiff(config({ URL: "new", GONE: "op://Vault/app/GONE" }));
		expect(ok).toBe(false);
		expect(line(text, "✗", "GONE")).toBeDefined();
		expect(line(text, "~", "URL")).toBeDefined();
	});

	test("warns when the Vercel role hides production variables", async () => {
		hiddenProduction = 3;
		expect((await runDiff(config({ URL: "x" }))).text).toContain("hides 3 production");
	});

	test("prints no value and stores none on disk", async () => {
		const c = config({
			SECRET: "op://Vault/app/SECRET",
			OTHER: "op://Vault/app/OTHER",
			URL: "literal-new",
		});
		vercel = [entry("URL", "literal-old"), entry("OTHER", "readable-old")];
		setItems({ app: { updatedAt: T0, fields: { SECRET: "s3cr3t-one", OTHER: "s3cr3t-two" } } });
		const before = await runDiff(c);
		await push(c);
		setItems({ app: { updatedAt: T0, fields: { SECRET: "s3cr3t-new", OTHER: "s3cr3t-two" } } });
		const after = await runDiff(c);
		const stored = readFileSync(join(dir, "state/env-sync/vercel.json"), "utf8");

		for (const text of [before.text, after.text, stored]) {
			expect(text).not.toMatch(/s3cr3t|literal-|readable-old/);
		}
	});

	test("refuses a target that isn't on Vercel", async () => {
		await expect(diff(config({ A: "1" }), { targets: ["local"], configDir: dir })).rejects.toThrow(
			"diff only compares Vercel",
		);
	});
});
