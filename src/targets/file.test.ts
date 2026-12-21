import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { FileTarget, ResolvedVar } from "../types";
import { formatEnvLine, syncFile } from "./file";

const TMP = join(import.meta.dirname ?? ".", ".tmp-test-file");

function setup() {
	rmSync(TMP, { recursive: true, force: true });
	mkdirSync(TMP, { recursive: true });
}

function teardown() {
	rmSync(TMP, { recursive: true, force: true });
}

describe("syncFile", () => {
	test("writes env file", async () => {
		setup();

		const target: FileTarget = {
			type: "file",
			path: ".env.local",
			groups: ["dev"],
			backup: false,
		};

		const vars: ResolvedVar[] = [
			{ key: "PORT", value: "3000", source: "3000" },
			{ key: "DB", value: "postgres://localhost", source: "postgres://localhost" },
		];

		await syncFile("local", target, vars, TMP, { dryRun: false });

		const content = readFileSync(join(TMP, ".env.local"), "utf-8");
		expect(content).toBe("PORT=3000\nDB=postgres://localhost\n");

		teardown();
	});

	test("backs up existing file", async () => {
		setup();
		const envPath = join(TMP, ".env");
		writeFileSync(envPath, "OLD=value\n");

		const target: FileTarget = {
			type: "file",
			path: ".env",
			groups: [],
			backup: true,
		};

		const vars: ResolvedVar[] = [{ key: "NEW", value: "val", source: "val" }];

		await syncFile("local", target, vars, TMP, { dryRun: false });

		// Original overwritten
		expect(readFileSync(envPath, "utf-8")).toBe("NEW=val\n");

		// Backup created
		const entries = readdirSync(TMP).filter((f) => f.startsWith(".env.bkp."));
		expect(entries.length).toBeGreaterThan(0);

		teardown();
	});

	test("dry run does not write", async () => {
		setup();

		const target: FileTarget = {
			type: "file",
			path: ".env.local",
			groups: [],
		};

		const vars: ResolvedVar[] = [{ key: "X", value: "1", source: "1" }];

		await syncFile("local", target, vars, TMP, { dryRun: true });

		expect(existsSync(join(TMP, ".env.local"))).toBe(false);

		teardown();
	});

	test("leaves the env file and its backup readable by the owner only, even over a wider file", async () => {
		setup();
		const envPath = join(TMP, ".env");
		writeFileSync(envPath, "OLD=value\n");
		chmodSync(envPath, 0o644);

		const target: FileTarget = { type: "file", path: ".env", groups: [], backup: true };
		await syncFile("local", target, [{ key: "NEW", value: "val", source: "val" }], TMP, {
			dryRun: false,
		});

		const backup = readdirSync(TMP).find((f) => f.startsWith(".env.bkp."));
		expect(statSync(envPath).mode & 0o777).toBe(0o600);
		expect(statSync(join(TMP, backup ?? "")).mode & 0o777).toBe(0o600);

		teardown();
	});
});

describe("formatEnvLine", () => {
	test.each([
		["plain", "postgres://u:p@host/db?sslmode=require", "K=postgres://u:p@host/db?sslmode=require"],
		["empty", "", "K="],
		["inner quotes stay bare", '{"a":"b"}', 'K={"a":"b"}'],
		["hash would start a comment", "pa#ss", 'K="pa#ss"'],
		["newlines", "line1\nline2", 'K="line1\\nline2"'],
		["trailing space", "value ", 'K="value "'],
		["double quote and hash", 'a"#b', "K='a\"#b'"],
		["literal backslash-n next to a hash", "a\\n#b", "K='a\\n#b'"],
	])("%s", (_name, value, line) => {
		expect(formatEnvLine("K", value)).toBe(line);
	});
});
