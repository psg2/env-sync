import { randomUUID } from "node:crypto";
import { exec } from "./exec";
import type { Config, ResolvedVar } from "./types";

/**
 * Collect all variables for a set of groups.
 * Values starting with `op://` are 1Password references.
 * Everything else is a plain value.
 * First group wins on key conflicts.
 */
export function collectVars(config: Config, groupNames: string[]): ResolvedVar[] {
	const vars: ResolvedVar[] = [];
	const seen = new Set<string>();

	for (const name of groupNames) {
		const group = config.groups[name];
		if (!group) continue;

		for (const [key, value] of Object.entries(group)) {
			if (seen.has(key)) continue;
			seen.add(key);
			vars.push({ key, value, source: value });
		}
	}

	return vars;
}

/**
 * Resolve 1Password references in a list of vars.
 * Plain values pass through unchanged.
 */
export async function resolveSecrets(
	vars: ResolvedVar[],
	opts: { dryRun?: boolean; opAccount?: string },
): Promise<{ resolved: ResolvedVar[]; errors: string[] }> {
	if (opts.dryRun) {
		return {
			resolved: vars.map((v) => ({
				...v,
				value: v.value.startsWith("op://") ? `<secret:${v.key}>` : v.value,
			})),
			errors: [],
		};
	}

	const resolved: ResolvedVar[] = [];
	const errors: string[] = [];

	const opVars = vars.filter((v) => v.value.startsWith("op://"));
	const plainVars = vars.filter((v) => !v.value.startsWith("op://"));

	for (const v of plainVars) {
		resolved.push(v);
	}

	if (opVars.length > 0) {
		const results = await resolveOpReferences(opVars, opts.opAccount);
		for (const r of results) {
			if (r.error) {
				errors.push(r.error);
			} else {
				resolved.push(r.var);
			}
		}
	}

	return { resolved, errors };
}

interface OpResult {
	var: ResolvedVar;
	error?: string;
}

async function resolveOpReferences(vars: ResolvedVar[], account?: string): Promise<OpResult[]> {
	const accountArgs = account ? ["--account", account] : [];
	// One `op inject` resolves every reference in a single 1Password call. Each
	// value sits between random boundary lines, so a value with newlines (a PEM
	// key) or one that looks like KEY=value can't be mistaken for another var.
	const boundary = `--env-sync-${randomUUID()}--`;
	const template = vars.map((v, i) => `${boundary}${i}\n{{ ${v.value} }}\n`).join("");

	try {
		const { exitCode, stdout } = await exec("op", ["inject", ...accountArgs], { input: template });

		if (exitCode !== 0) {
			return resolveOpReferencesIndividually(vars, accountArgs);
		}

		const values = new Map<number, string>();
		for (const chunk of stdout.split(boundary).slice(1)) {
			const nl = chunk.indexOf("\n");
			if (nl === -1) continue;
			values.set(Number(chunk.slice(0, nl)), chunk.slice(nl + 1).replace(/\r?\n$/, ""));
		}

		return vars.map((v, i) => {
			const value = values.get(i);
			return value === undefined
				? { var: v, error: `Failed to resolve ${v.key} (${v.value})` }
				: { var: { ...v, value } };
		});
	} catch {
		return resolveOpReferencesIndividually(vars, accountArgs);
	}
}

async function resolveOpReferencesIndividually(
	vars: ResolvedVar[],
	accountArgs: string[],
): Promise<OpResult[]> {
	const results: OpResult[] = [];

	for (const v of vars) {
		try {
			const { exitCode, stdout, stderr } = await exec("op", ["read", v.value, ...accountArgs]);

			if (exitCode !== 0) {
				results.push({
					var: v,
					error: `Failed to resolve ${v.key} from 1Password: ${stderr.trim()}`,
				});
			} else {
				results.push({
					var: { ...v, value: stdout.replace(/\r?\n$/, "") },
				});
			}
		} catch (err) {
			results.push({
				var: v,
				error: `Failed to resolve ${v.key}: ${err}`,
			});
		}
	}

	return results;
}
