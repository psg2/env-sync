import { exec } from "./exec";
import { type FingerprintMatch, fingerprintMatcher } from "./fingerprints";
import { collectVars, resolveSecrets } from "./resolver";
import {
	connectVercel,
	findEnvVar,
	isReadable,
	listEnvVars,
	readEnvValue,
	type VercelClient,
	type VercelEnvVar,
	vercelEnvType,
} from "./targets/vercel";
import type { Config, ResolvedVar, VercelTarget } from "./types";

export interface DiffOptions {
	/** Only compare these targets (undefined = every Vercel target) */
	targets?: string[];
	/** 1Password user ID passed to `op --account` (undefined = op's default) */
	opAccount?: string;
	/** Directory the config file lives in */
	configDir: string;
}

type Status = "new" | "changed" | "unsure" | "probably-same" | "same" | "error";

interface Finding {
	key: string;
	status: Status;
	note?: string;
}

const MARKS = { new: "+", changed: "~", unsure: "?", error: "✗" } as const;

/** The Vercel targets a diff covers: the ones asked for, or all of them. */
export function diffTargets(config: Config, requested?: string[]): string[] {
	const all = Object.keys(config.targets).filter((n) => config.targets[n].type === "vercel");
	if (!requested) {
		if (all.length === 0) throw new Error("No Vercel target to compare in this config");
		return all;
	}
	for (const name of requested) {
		if (!all.includes(name)) {
			const why =
				name in config.targets
					? `'${name}' is a ${config.targets[name].type} target; diff only compares Vercel`
					: `Unknown target '${name}'`;
			throw new Error(`${why}. Available: ${all.join(", ")}`);
		}
	}
	return requested;
}

/**
 * Print what a sync would change on Vercel, by name only: no value is ever
 * printed. Returns false when something could not be compared because of an error.
 */
export async function diff(config: Config, opts: DiffOptions): Promise<boolean> {
	let ok = true;
	for (const name of diffTargets(config, opts.targets)) {
		const target = config.targets[name] as VercelTarget;
		console.log(`\n→ ${name} (vercel → ${target.environments.join(", ")})`);
		try {
			if (!(await diffTarget(config, target, opts))) ok = false;
		} catch (err) {
			console.error(`  ✗ ${message(err)}`);
			ok = false;
		}
	}
	return ok;
}

async function diffTarget(
	config: Config,
	target: VercelTarget,
	opts: DiffOptions,
): Promise<boolean> {
	const client = await connectVercel(opts.configDir, target);
	const { envs, hiddenProduction } = await listEnvVars(client);

	const wanted = collectVars(config, target.groups);
	const { resolved, errors } = await resolveSecrets(wanted, { opAccount: opts.opAccount });
	for (const e of errors) console.error(`  ✗ ${e}`);
	const values = new Map(resolved.map((v) => [v.key, v]));

	const compare = comparer(client, itemDates(opts.opAccount));
	let ok = errors.length === 0;

	for (const env of target.environments) {
		if (env === "production" && hiddenProduction > 0) {
			console.warn(
				`  ⚠ Your Vercel role hides ${hiddenProduction} production variable(s); they show as new here`,
			);
		}
		const findings = await Promise.all(
			wanted.map(async ({ key }): Promise<Finding> => {
				const v = values.get(key);
				if (!v) return { key, status: "error", note: "not resolved from 1Password" };
				try {
					return { key, ...(await compare(v, findEnvVar(envs, key, env))) };
				} catch (err) {
					return { key, status: "error", note: message(err) };
				}
			}),
		);
		if (findings.some((f) => f.status === "error")) ok = false;

		const keys = new Set(wanted.map((v) => v.key));
		const extra = envs
			.filter((e) => e.target.includes(env) && !e.gitBranch && !keys.has(e.key))
			.map((e) => e.key);
		report(env, findings, extra);
	}
	return ok;
}

function comparer(client: VercelClient, itemUpdatedAt: (ref: string) => Promise<Date | undefined>) {
	const fingerprint = fingerprintMatcher(client.projectId);

	return async (v: ResolvedVar, current?: VercelEnvVar): Promise<Omit<Finding, "key">> => {
		if (!current) return { status: "new", note: "not on Vercel" };

		const becomes =
			(current.type === "sensitive") === (vercelEnvType(v) === "sensitive")
				? undefined
				: `becomes ${vercelEnvType(v) === "sensitive" ? "sensitive" : "readable"}`;

		if (isReadable(current)) {
			const same = (await readEnvValue(client, current)) === v.value;
			if (same && !becomes) return { status: "same" };
			return {
				status: "changed",
				note: [same ? "same value" : "value differs", becomes].filter(Boolean).join(", "),
			};
		}

		const match = fingerprint(current, v.value);
		if (becomes) {
			return {
				status: "changed",
				note: `${match === "same" ? "same value" : match === "different" ? "value differs" : "value can't be read"}, ${becomes}`,
			};
		}
		if (match === "same") return { status: "same" };
		if (match === "different") return { status: "changed", note: "value differs" };
		return guessFromDates(match, current, await itemUpdatedAt(v.source));
	};
}

/**
 * Without a fingerprint only dates are left, and they are weak evidence: 1Password
 * dates the whole item, so editing any of its fields makes all of them look newer.
 */
function guessFromDates(
	match: FingerprintMatch,
	current: VercelEnvVar,
	itemDate: Date | undefined,
): Omit<Finding, "key"> {
	const onVercel = current.updatedAt === undefined ? undefined : new Date(current.updatedAt);
	if (match === "edited") {
		return {
			status: "unsure",
			note: `edited on Vercel (${formatDate(onVercel)}) after the last push from this machine`,
		};
	}
	if (!itemDate || !onVercel) {
		return { status: "unsure", note: "sensitive, and there are no dates to compare" };
	}
	return itemDate > onVercel
		? {
				status: "unsure",
				note: `probably out of date: 1Password item edited ${formatDate(itemDate)}, Vercel ${formatDate(onVercel)}`,
			}
		: { status: "probably-same" };
}

/** When the 1Password item behind a reference was last edited; one `op` call per item. */
function itemDates(account?: string): (ref: string) => Promise<Date | undefined> {
	const cache = new Map<string, Promise<Date | undefined>>();
	return (ref) => {
		const [vault, item] = ref.slice("op://".length).split("/");
		const id = `${vault}/${item}`;
		let date = cache.get(id);
		if (!date) {
			date = readItemDate(vault, item, account);
			cache.set(id, date);
		}
		return date;
	};
}

async function readItemDate(
	vault: string,
	item: string,
	account?: string,
): Promise<Date | undefined> {
	const args = ["item", "get", item, "--vault", vault, "--format", "json"];
	if (account) args.push("--account", account);
	const { exitCode, stdout } = await exec("op", args);
	if (exitCode !== 0) return undefined;
	try {
		const date = new Date((JSON.parse(stdout) as { updated_at: string }).updated_at);
		return Number.isNaN(date.getTime()) ? undefined : date;
	} catch {
		return undefined;
	}
}

function report(env: string, findings: Finding[], extra: string[]): void {
	console.log(`  [${env}]`);
	const width = Math.max(...findings.map((f) => f.key.length), 0);
	for (const status of ["new", "changed", "unsure", "error"] as const) {
		for (const f of findings.filter((x) => x.status === status)) {
			console.log(`    ${MARKS[status]} ${f.key.padEnd(width)}  ${f.note}`);
		}
	}
	const named = (status: Status) => findings.filter((f) => f.status === status).map((f) => f.key);
	const probably = named("probably-same");
	console.log(`    = ${named("same").length} the same`);
	if (probably.length > 0) {
		console.log(
			`    ≈ ${probably.length} probably the same (sensitive; 1Password item not edited since): ${probably.join(", ")}`,
		);
	}
	if (extra.length > 0) {
		console.log(`    Only on Vercel, a sync leaves them alone: ${extra.sort().join(", ")}`);
	}
}

/** `2026-12-26 17:05`, local time. */
function formatDate(date: Date | undefined): string {
	return date ? date.toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" }) : "?";
}

function message(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
