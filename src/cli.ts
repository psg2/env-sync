import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { selectOpAccount } from "./account";
import { findConfigFile, loadConfig } from "./config";
import { diff, diffTargets } from "./diff";
import { exec } from "./exec";
import { sync } from "./sync";

const HELP = `env-sync — Declarative env var management

Resolves secrets from 1Password and pushes them to local files,
Vercel environments, or GitHub secrets. All driven by env-sync.yaml.

Usage:
  env-sync                       Sync all targets
  env-sync <target> [target...]  Sync specific targets
  env-sync diff [target...]      Show what a sync would change on Vercel (names only, never values)
  env-sync --dry-run             Preview without making changes
  env-sync --list                List all targets from config

Options:
  -c, --config <path>  Path to config file (default: search upward for env-sync.yaml)
  -a, --account <id>   1Password account: sign-in address, email or ID (overrides 'account' in config)
  -n, --dry-run        Preview what would happen without making changes
  -l, --list           List configured targets and groups
  -h, --help           Show this help
  -v, --version        Show version

Examples:
  env-sync                       # Sync everything
  env-sync local                 # Only the "local" target
  env-sync preview production    # Multiple specific targets
  env-sync diff vercel-prod      # Compare with Vercel production, changing nothing
  env-sync --dry-run vercel-prod # Preview vercel production sync
`;

interface CliOptions {
	configPath?: string;
	account?: string;
	/** `env-sync diff` instead of a sync */
	diff: boolean;
	targets: string[];
	dryRun: boolean;
	list: boolean;
}

function parseArgs(args: string[]): CliOptions {
	const opts: CliOptions = {
		diff: false,
		targets: [],
		dryRun: false,
		list: false,
	};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		switch (arg) {
			case "-c":
			case "--config":
				opts.configPath = args[++i];
				break;
			case "-a":
			case "--account":
				opts.account = args[++i];
				if (!opts.account || opts.account.startsWith("-")) {
					console.error(`${arg} needs a 1Password sign-in address, email or ID`);
					process.exit(1);
				}
				break;
			case "-n":
			case "--dry-run":
				opts.dryRun = true;
				break;
			case "-l":
			case "--list":
				opts.list = true;
				break;
			case "-h":
			case "--help":
				console.log(HELP);
				process.exit(0);
				break;
			case "-v":
			case "--version": {
				const pkgPath = resolve(import.meta.dirname ?? ".", "..", "package.json");
				const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
				console.log(`env-sync v${pkg.version}`);
				process.exit(0);
				break;
			}
			default:
				if (arg.startsWith("-")) {
					console.error(`Unknown option: ${arg}\nRun 'env-sync --help' for usage.`);
					process.exit(1);
				}
				if (arg === "diff" && !opts.diff && opts.targets.length === 0) opts.diff = true;
				else opts.targets.push(arg);
		}
	}

	return opts;
}

function listConfig(config: ReturnType<typeof loadConfig>["config"]): void {
	console.log("Groups:");
	for (const [name, group] of Object.entries(config.groups)) {
		const varCount = Object.keys(group).length;
		console.log(`  ${name} — ${varCount} vars`);
		for (const key of Object.keys(group)) {
			console.log(`    ${key}`);
		}
	}

	console.log("\nTargets:");
	for (const [name, target] of Object.entries(config.targets)) {
		const groups = target.groups.join(", ");
		switch (target.type) {
			case "file":
				console.log(`  ${name} (file → ${target.path}) — groups: [${groups}]`);
				break;
			case "vercel":
				console.log(`  ${name} (vercel → ${target.environments.join(", ")}) — groups: [${groups}]`);
				break;
			case "github":
				console.log(`  ${name} (github → ${target.secretType ?? "actions"}) — groups: [${groups}]`);
				break;
		}
	}
}

async function main(): Promise<void> {
	const opts = parseArgs(process.argv.slice(2));

	// Find and load config
	const configPath = opts.configPath ? resolve(opts.configPath) : findConfigFile();

	console.log(`Config: ${configPath}`);

	const { config, configDir } = loadConfig(configPath);

	if (opts.list) {
		listConfig(config);
		return;
	}

	if (opts.diff) {
		const targets = diffTargets(config, opts.targets.length > 0 ? opts.targets : undefined);
		const account = await checkPrerequisites(config, targets, opts.account ?? config.account);
		if (!(await diff(config, { targets, opAccount: account, configDir }))) process.exit(1);
		return;
	}

	// Check prerequisites
	const opAccount = await checkPrerequisites(config, opts.targets, opts.account ?? config.account);

	// Sync
	const label = opts.dryRun ? " (dry run)" : "";
	const targetLabel = opts.targets.length > 0 ? opts.targets.join(", ") : "all targets";
	console.log(`Syncing ${targetLabel}${label}...`);

	const results = await sync(config, {
		targets: opts.targets.length > 0 ? opts.targets : undefined,
		dryRun: opts.dryRun,
		opAccount,
		configDir,
	});

	// Summary
	console.log("\n─── Summary ───");
	let hasErrors = false;
	for (const r of results) {
		const status = r.errors.length > 0 ? "⚠" : "✓";
		if (r.errors.length > 0) hasErrors = true;
		console.log(`  ${status} ${r.target}: ${r.vars} vars (${r.type})`);
	}

	if (hasErrors) {
		process.exit(1);
	}
}

/** Returns the 1Password user ID to resolve secrets with, if one was chosen. */
async function checkPrerequisites(
	config: ReturnType<typeof loadConfig>["config"],
	targetFilter: string[],
	account: string | undefined,
): Promise<string | undefined> {
	const targets =
		targetFilter.length > 0
			? targetFilter.map((t) => config.targets[t]).filter(Boolean)
			: Object.values(config.targets);

	const needsOp = targets.some((t) =>
		t.groups.some((name) =>
			Object.values(config.groups[name] ?? {}).some((val) => val.startsWith("op://")),
		),
	);

	const needsGh = targets.some((t) => t.type === "github");

	// The Vercel target talks to the REST API directly and validates its own
	// auth, so only the 1Password and GitHub CLIs are checked here.
	if (needsOp)
		await assertCommand("op", "1Password CLI (https://developer.1password.com/docs/cli)");
	if (needsGh) await assertCommand("gh", "GitHub CLI (https://cli.github.com)");

	return needsOp ? selectOpAccount(account) : undefined;
}

async function assertCommand(cmd: string, description: string): Promise<void> {
	try {
		await exec(cmd, ["--version"]);
	} catch {
		console.error(`✗ ${cmd} not found. Install: ${description}`);
		process.exit(1);
	}
}

main().catch((err) => {
	console.error("Error:", err.message);
	process.exit(1);
});
