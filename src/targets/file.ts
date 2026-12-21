import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { backupTimestamp } from "../timestamp";
import type { FileTarget, ResolvedVar, SyncResult } from "../types";

/**
 * Bare `KEY=value` is kept whenever a dotenv parser reads it back unchanged.
 * A value with a newline, a `#`, a leading quote or outer whitespace would be
 * cut or altered, so it is quoted: double quotes with newlines as `\n` (which dotenv
 * expands), or single quotes when the value itself holds a double quote or a
 * literal backslash-n that must not be expanded.
 */
export function formatEnvLine(key: string, value: string): string {
	if (!/[\n\r#]|^\s|\s$|^["'`]/.test(value)) return `${key}=${value}`;
	if (!value.includes('"') && !/\\[nr]/.test(value)) {
		return `${key}="${value.replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
	}
	if (!value.includes("'")) return `${key}='${value}'`;
	if (!value.includes("`")) return `${key}=\`${value}\``;
	throw new Error(`${key}: value mixes all three quote characters and can't be written to .env`);
}

export async function syncFile(
	name: string,
	target: FileTarget,
	vars: ResolvedVar[],
	configDir: string,
	opts: { dryRun?: boolean },
): Promise<SyncResult> {
	const outPath = resolve(configDir, target.path);
	const errors: string[] = [];

	if (opts.dryRun) {
		console.log(`  Would write ${vars.length} vars to ${outPath}`);
		return { target: name, type: "file", vars: vars.length, errors };
	}

	const lines: string[] = [];
	for (const v of vars) {
		try {
			lines.push(formatEnvLine(v.key, v.value));
		} catch (err) {
			errors.push(`  ✗ ${err instanceof Error ? err.message : err}`);
		}
	}

	if (target.backup !== false && existsSync(outPath)) {
		const suffix = `.bkp.${backupTimestamp()}`;
		copyFileSync(outPath, `${outPath}${suffix}`);
		chmodSync(`${outPath}${suffix}`, 0o600);
		console.log(`  Backed up ${target.path} → ${target.path}${suffix}`);
	}

	mkdirSync(dirname(outPath), { recursive: true });

	// The file holds resolved secrets: owner-only, also when it already existed
	// with wider permissions (writeFileSync's mode only applies on creation).
	writeFileSync(outPath, `${lines.join("\n")}\n`, { encoding: "utf-8", mode: 0o600 });
	chmodSync(outPath, 0o600);
	console.log(`  ✓ Wrote ${lines.length} vars to ${target.path}`);

	return { target: name, type: "file", vars: vars.length, errors };
}
