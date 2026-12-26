import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");

const PERSONAL = {
	url: "https://my.1password.com",
	email: "me@example.com",
	user_uuid: "USERPERSONAL",
	account_uuid: "ACCTPERSONAL",
};
const WORK = {
	url: "https://work.1password.com",
	email: "me@work.com",
	user_uuid: "USERWORK",
	account_uuid: "ACCTWORK",
};
const FAMILY = { ...PERSONAL, email: "family@example.com", user_uuid: "USERFAMILY" };

let dir: string;

/** An `op` whose secrets name the account that served them; its default is "default". */
function setup(opts: { accounts: object[]; account?: string }): void {
	mkdirSync(join(dir, "bin"));
	writeFileSync(join(dir, "accounts.json"), JSON.stringify(opts.accounts));
	const op = join(dir, "bin", "op");
	writeFileSync(
		op,
		`#!/bin/sh
if [ "$1" = "account" ]; then cat "${dir}/accounts.json"; exit 0; fi
if [ "$1" = "--version" ]; then exit 0; fi
cmd="$1"; ref="$2"; account=default
while [ $# -gt 0 ]; do
	if [ "$1" = "--account" ]; then account="$2"; fi
	shift
done
if [ "$cmd" = "inject" ]; then
	input=$(cat)
	if echo "$input" | grep -q missing; then exit 1; fi
	echo "$input" | sed "s|{{ op://.* }}|from-$account|"
	exit 0
fi
case "$ref" in *missing*) echo "not found" >&2; exit 1 ;; esac
echo "from-$account"
`,
	);
	chmodSync(op, 0o755);
	writeFileSync(
		join(dir, "env-sync.yaml"),
		`${opts.account === undefined ? "" : `account: ${opts.account}\n`}groups:
  secrets:
    SECRET: op://Vault/item/SECRET
  partial:
    GOOD: op://Vault/item/GOOD
    BAD: op://Vault/item/missing
targets:
  local: { type: file, path: .env.local, groups: [secrets] }
  partial: { type: file, path: .env.partial, groups: [partial] }
`,
	);
}

function run(args: string[], env: Record<string, string> = {}) {
	const { OP_ACCOUNT, OP_SERVICE_ACCOUNT_TOKEN, OP_CONNECT_HOST, ...base } = process.env;
	const r = spawnSync(
		process.execPath,
		["--import", "tsx", join(ROOT, "src/cli.ts"), "-c", join(dir, "env-sync.yaml"), ...args],
		{
			cwd: ROOT,
			encoding: "utf-8",
			env: { ...base, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`, ...env },
		},
	);
	return { status: r.status, output: r.stdout + r.stderr };
}

const envFile = (name = ".env.local") => readFileSync(join(dir, name), "utf-8");

describe("choosing the 1Password account", () => {
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "env-sync-cli-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test.each([
		"work.1password.com",
		"https://work.1password.com/",
		"Me@Work.com",
		"USERWORK",
		"ACCTWORK",
	])("reads secrets from the config's account given as %s", (account) => {
		setup({ accounts: [PERSONAL, WORK], account });
		expect(run(["local"]).status).toBe(0);
		expect(envFile()).toContain("SECRET=from-USERWORK");
	});

	test("--account overrides the config", () => {
		setup({ accounts: [PERSONAL, WORK], account: "work.1password.com" });
		expect(run(["local", "--account", "my.1password.com"]).status).toBe(0);
		expect(envFile()).toContain("SECRET=from-USERPERSONAL");
	});

	test("keeps the account when one missing secret forces reading one by one", () => {
		setup({ accounts: [PERSONAL, WORK], account: "work.1password.com" });
		run(["partial"]);
		expect(envFile(".env.partial")).toContain("GOOD=from-USERWORK");
	});

	test("an unknown account stops before writing and lists the available ones", () => {
		setup({ accounts: [PERSONAL, WORK], account: "typo.1password.com" });
		const { status, output } = run(["local"]);
		expect(status).toBe(1);
		expect(output).toContain("me@example.com");
		expect(output).toContain("me@work.com");
		expect(existsSync(join(dir, ".env.local"))).toBe(false);
	});

	test("a sign-in address shared by two users is refused, and the email settles it", () => {
		setup({ accounts: [PERSONAL, FAMILY], account: "my.1password.com" });
		expect(run(["local"]).status).toBe(1);
		expect(existsSync(join(dir, ".env.local"))).toBe(false);

		expect(run(["local", "--account", "family@example.com"]).status).toBe(0);
		expect(envFile()).toContain("SECRET=from-USERFAMILY");
	});

	test("warns when several accounts exist and none was chosen, but still syncs", () => {
		setup({ accounts: [PERSONAL, WORK] });
		const { status, output } = run(["local"]);
		expect(status).toBe(0);
		expect(output).toContain("none chosen");
		expect(envFile()).toContain("SECRET=from-default");
	});

	test.each([
		["a single account", [PERSONAL], {}],
		["OP_ACCOUNT set", [PERSONAL, WORK], { OP_ACCOUNT: "work.1password.com" }],
	])("does not warn with %s", (_name, accounts, env) => {
		setup({ accounts });
		expect(run(["local"], env as Record<string, string>).output).not.toContain("none chosen");
	});

	test("a service account ignores the configured account", () => {
		setup({ accounts: [], account: "work.1password.com" });
		expect(run(["local"], { OP_SERVICE_ACCOUNT_TOKEN: "ops_x" }).status).toBe(0);
		expect(envFile()).toContain("SECRET=from-default");
	});

	test("an empty account in the config is an error, not op's default", () => {
		setup({ accounts: [PERSONAL, WORK], account: "" });
		expect(run(["local"]).status).toBe(1);
		expect(existsSync(join(dir, ".env.local"))).toBe(false);
	});
});
