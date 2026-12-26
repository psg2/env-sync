import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { saveFingerprints } from "../fingerprints";
import { backupTimestamp } from "../timestamp";
import type { ResolvedVar, SyncResult, VercelTarget } from "../types";

// ── Why we don't use the Vercel CLI at all ──────────────────────────────────
// Vercel CLI 51.x has an "agent mode" that activates when invoked from a
// non-TTY subprocess (which env-sync always is). In that mode
// `vercel env add NAME preview --value V --yes` returns a structured JSON
// hint on stdout —
//   { "status": "action_required", "reason": "git_branch_required", ... }
// — but the process **exits 0**. So env-sync's previous exit-code check
// happily logged ✓ for every var while nothing actually persisted on
// Vercel. Confirmed via `vercel env ls` on a project where prod had been
// populated weeks earlier and a fresh `env-sync preview` reported 21/21
// success but added 0/21 vars.
//
// Every operation (backup, write, redeploy) therefore goes through the REST
// API. The CLI is only used indirectly: `vercel login` populates the auth
// store we read the token from and `vercel link` writes .vercel/project.json.

export interface VercelEnvVar {
	id: string;
	key: string;
	target: string[];
	gitBranch?: string;
	value?: string;
	type?: string;
	/** False when `value` is ciphertext. */
	decrypted?: boolean;
	/** Unix milliseconds. */
	updatedAt?: number;
}

interface VercelDeployment {
	uid: string;
	name: string;
	url: string;
}

interface AuthConfig {
	token?: string;
	refreshToken?: string;
	/** Unix seconds. */
	expiresAt?: number;
	[key: string]: unknown;
}

function readAuthConfig(path: string): AuthConfig | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as AuthConfig;
	} catch {
		return undefined;
	}
}

// The OAuth client and endpoint the Vercel CLI itself refreshes with
// (VERCEL_CLI_CLIENT_ID in the `vercel` package, token_endpoint of
// https://vercel.com/.well-known/openid-configuration).
const VERCEL_CLI_CLIENT_ID = "cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp";
const VERCEL_TOKEN_ENDPOINT = "https://api.vercel.com/login/oauth/token";
// A sync makes many calls; a token about to expire would die midway.
const EXPIRY_MARGIN_SECONDS = 5 * 60;

/**
 * The CLI's access token from `vercel login` lives about an hour and only the
 * CLI refreshes it, when it runs. Refresh it here the same way, and write the
 * new tokens back: the refresh token rotates, so keeping the old one would log
 * the CLI out.
 */
async function readToken(path: string): Promise<string | undefined> {
	const config = readAuthConfig(path);
	if (!config?.token) return undefined;
	const now = Math.floor(Date.now() / 1000);
	if (typeof config.expiresAt !== "number" || config.expiresAt > now + EXPIRY_MARGIN_SECONDS) {
		return config.token;
	}
	if (!config.refreshToken) {
		throw new Error(`Vercel login in ${path} expired. Run \`vercel login\` again.`);
	}

	const res = await fetch(VERCEL_TOKEN_ENDPOINT, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: VERCEL_CLI_CLIENT_ID,
			grant_type: "refresh_token",
			refresh_token: config.refreshToken,
		}),
	});
	const tokens = (await res.json().catch(() => ({}))) as {
		access_token?: string;
		expires_in?: number;
		refresh_token?: string;
	};
	if (!res.ok || !tokens.access_token || typeof tokens.expires_in !== "number") {
		throw new Error(
			`Vercel login in ${path} expired and could not be refreshed (${res.status}). Run \`vercel login\` again.`,
		);
	}

	const refreshed: AuthConfig = {
		...config,
		token: tokens.access_token,
		expiresAt: now + tokens.expires_in,
		refreshToken: tokens.refresh_token ?? config.refreshToken,
	};
	const tmp = `${path}.${process.pid}.tmp`;
	// "wx" refuses a file or symlink already at the temp path.
	writeFileSync(tmp, `${JSON.stringify(refreshed, null, 2)}\n`, { mode: 0o600, flag: "wx" });
	renameSync(tmp, path);
	return refreshed.token;
}

// Symlinks, /proc/self/cwd and, on macOS, a path in another letter case would
// otherwise pass a lexical check; the native call returns the on-disk case.
function realPath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return resolve(path);
	}
}

function isInside(parent: string, child: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function getVercelAuthToken(configDir: string, globalConfig?: string): Promise<string> {
	const fromEnv = process.env.VERCEL_TOKEN;
	if (fromEnv) return fromEnv;

	if (globalConfig) {
		// A token file inside the repo would let a cloned repo send your 1Password
		// secrets to its own Vercel account, so only paths in your home or absolute
		// paths outside the project count. No fallback to the default store
		// either: it may hold another account's token.
		const dir = globalConfig.startsWith("~/")
			? resolve(homedir(), globalConfig.slice(2))
			: globalConfig;
		if (!isAbsolute(dir) || isInside(realPath(configDir), realPath(dir))) {
			throw new Error(
				`globalConfig '${globalConfig}' must be a ~/ or absolute path outside the project.`,
			);
		}
		const token = await readToken(resolve(dir, "auth.json"));
		if (token) return token;
		throw new Error(
			`Vercel token not found in ${dir}/auth.json. Set VERCEL_TOKEN, or run \`vercel login --global-config ${globalConfig}\`.`,
		);
	}

	// Standard locations per OS — same paths the Vercel CLI uses to
	// store the token after `vercel login`.
	const home = homedir();
	const candidates = [
		// macOS
		`${home}/Library/Application Support/com.vercel.cli/auth.json`,
		// Linux (XDG default)
		`${home}/.local/share/com.vercel.cli/auth.json`,
		// Linux (XDG_CONFIG_HOME)
		process.env.XDG_CONFIG_HOME
			? `${process.env.XDG_CONFIG_HOME}/com.vercel.cli/auth.json`
			: undefined,
		// Windows
		process.env.APPDATA ? `${process.env.APPDATA}/com.vercel.cli/auth.json` : undefined,
	].filter(Boolean) as string[];

	for (const path of candidates) {
		const token = await readToken(path);
		if (token) return token;
	}

	throw new Error(
		"Vercel token not found. Set VERCEL_TOKEN, or run `vercel login` so the token is available in the CLI auth store.",
	);
}

function getProjectInfo(
	configDir: string,
	override?: string,
): { projectId: string; teamId: string } {
	const path = resolve(configDir, ".vercel/project.json");
	if (!existsSync(path)) {
		throw new Error(`.vercel/project.json not found at ${configDir}. Run \`vercel link\` first.`);
	}
	const data = JSON.parse(readFileSync(path, "utf8")) as {
		projectId: string;
		orgId: string;
		projectName?: string;
	};
	if (override && data.projectName !== override) {
		// Sanity check — env-sync.yaml's `project:` should match if set.
		// We don't fail hard, just log: the user might have intentionally
		// scoped to a different linked project.
		console.warn(
			`  ⚠ Configured project '${override}' differs from .vercel/project.json '${data.projectName}'. Using linked project.`,
		);
	}
	return { projectId: data.projectId, teamId: data.orgId };
}

export interface VercelClient {
	projectId: string;
	teamId: string;
	token: string;
}

async function vercelApi(
	client: VercelClient,
	method: string,
	endpoint: string,
	body?: unknown,
): Promise<{ ok: boolean; status: number; body: unknown }> {
	const url = `https://api.vercel.com${endpoint}${endpoint.includes("?") ? "&" : "?"}teamId=${encodeURIComponent(client.teamId)}`;
	const headers: Record<string, string> = {
		Authorization: `Bearer ${client.token}`,
	};
	if (body !== undefined) headers["Content-Type"] = "application/json";

	const res = await fetch(url, {
		method,
		headers,
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const text = await res.text();
	let parsed: unknown;
	try {
		parsed = text ? JSON.parse(text) : undefined;
	} catch {
		parsed = text;
	}
	return { ok: res.ok, status: res.status, body: parsed };
}

/** Throws when there is no usable token or the folder isn't linked to a project. */
export async function connectVercel(
	configDir: string,
	target: VercelTarget,
): Promise<VercelClient> {
	const token = await getVercelAuthToken(configDir, target.globalConfig);
	return { token, ...getProjectInfo(configDir, target.project) };
}

/** Values are not usable from here: see `readEnvValue`. */
export async function listEnvVars(
	client: VercelClient,
): Promise<{ envs: VercelEnvVar[]; hiddenProduction: number }> {
	const res = await vercelApi(client, "GET", `/v10/projects/${client.projectId}/env`);
	if (!res.ok) {
		throw new Error(`Failed to list env vars: ${res.status} ${JSON.stringify(res.body)}`);
	}
	const body = res.body as {
		envs?: (Omit<VercelEnvVar, "target"> & { target?: string | string[] })[];
		hiddenProductionEnvCount?: number;
	};
	return {
		// A variable that lives only in custom environments has no target.
		envs: (body.envs ?? []).map((e) => ({ ...e, target: [e.target ?? []].flat() })),
		hiddenProduction: body.hiddenProductionEnvCount ?? 0,
	};
}

/**
 * The entry a push to `env` replaces. Branch-specific entries don't count: they
 * coexist with the one for the whole environment.
 */
export function findEnvVar(
	envs: VercelEnvVar[],
	key: string,
	env: string,
): VercelEnvVar | undefined {
	return envs.find((e) => e.key === key && e.target.includes(env) && !e.gitBranch);
}

export function isReadable(entry: VercelEnvVar): boolean {
	return entry.type === "encrypted" || entry.type === "plain";
}

/**
 * The listing returns `encrypted` values as ciphertext (API v9 and later ignore
 * its `decrypt` parameter), so each one has to be read by ID.
 */
export async function readEnvValue(client: VercelClient, entry: VercelEnvVar): Promise<string> {
	if (entry.type === "plain" && entry.value !== undefined) return entry.value;
	const res = await vercelApi(client, "GET", `/v1/projects/${client.projectId}/env/${entry.id}`);
	const body = res.body as VercelEnvVar | undefined;
	if (!res.ok || body?.value === undefined || body.decrypted === false) {
		throw new Error(`Could not read ${entry.key} from Vercel (${res.status})`);
	}
	return body.value;
}

async function deleteEnvVar(client: VercelClient, envId: string): Promise<void> {
	const res = await vercelApi(client, "DELETE", `/v9/projects/${client.projectId}/env/${envId}`);
	if (!res.ok) {
		throw new Error(`Delete env var ${envId} failed: ${res.status} ${JSON.stringify(res.body)}`);
	}
}

async function editEnvVar(
	client: VercelClient,
	envId: string,
	fields: { value?: string; target?: string[] },
): Promise<void> {
	const res = await vercelApi(
		client,
		"PATCH",
		`/v9/projects/${client.projectId}/env/${envId}`,
		fields,
	);
	if (!res.ok) {
		throw new Error(`Edit env var ${envId} failed: ${res.status} ${JSON.stringify(res.body)}`);
	}
}

type VercelEnvType = "sensitive" | "encrypted";

/**
 * A value that came from a 1Password reference is a secret by definition, so
 * it is stored as a Vercel "sensitive" variable: the value can never be read
 * back through the dashboard, CLI or API. Literal values in env-sync.yaml
 * (URLs, feature flags) stay "encrypted", Vercel's default readable type,
 * so they remain inspectable and diffable.
 */
export function vercelEnvType(v: ResolvedVar): VercelEnvType {
	return v.source.startsWith("op://") ? "sensitive" : "encrypted";
}

async function createEnvVar(
	client: VercelClient,
	payload: { key: string; value: string; target: string[]; type: VercelEnvType },
): Promise<void> {
	const res = await vercelApi(client, "POST", `/v10/projects/${client.projectId}/env`, {
		key: payload.key,
		value: payload.value,
		target: payload.target,
		type: payload.type,
	});
	if (!res.ok) {
		throw new Error(
			`Create env var ${payload.key} failed: ${res.status} ${JSON.stringify(res.body)}`,
		);
	}
	// The endpoint accepts batches, so per-variable errors arrive inside a
	// 201 response rather than as a non-2xx status.
	const { failed } = res.body as { failed?: { error: { code?: string; message?: string } }[] };
	if (failed && failed.length > 0) {
		const reason = failed[0].error.message ?? failed[0].error.code ?? JSON.stringify(failed[0]);
		throw new Error(`Create env var ${payload.key} failed: ${reason}`);
	}
}

/**
 * Put the new value in `env`, leaving the other environments of a shared entry
 * alone. The old entry is edited in place where possible: deleting it first
 * would leave the variable missing if the write then failed.
 */
async function replaceEnvVar(
	client: VercelClient,
	current: VercelEnvVar | undefined,
	v: ResolvedVar,
	env: string,
): Promise<void> {
	const type = vercelEnvType(v);
	const others = current?.target.filter((t) => t !== env) ?? [];

	if (current && others.length === 0 && current.type === type) {
		await editEnvVar(client, current.id, { value: v.value });
		return;
	}

	// Vercel refuses two entries for the same key and environment, so the old one
	// has to let go of `env` before the new one is created.
	if (current && others.length > 0) await editEnvVar(client, current.id, { target: others });
	else if (current) await deleteEnvVar(client, current.id);

	try {
		await createEnvVar(client, { key: v.key, value: v.value, target: [env], type });
	} catch (err) {
		if (current && others.length > 0) {
			await editEnvVar(client, current.id, { target: current.target });
		}
		throw err;
	}
}

export async function syncVercel(
	name: string,
	target: VercelTarget,
	vars: ResolvedVar[],
	configDir: string,
	opts: { dryRun?: boolean },
): Promise<SyncResult> {
	const errors: string[] = [];
	const envLabel = target.environments.join(", ");

	if (opts.dryRun) {
		console.log(`  Would back up and push ${vars.length} vars to Vercel [${envLabel}]`);
		return { target: name, type: "vercel", vars: vars.length, errors };
	}

	let client: VercelClient;
	try {
		client = await connectVercel(configDir, target);
	} catch (err) {
		errors.push(`  ✗ Vercel API setup: ${err instanceof Error ? err.message : err}`);
		return { target: name, type: "vercel", vars: vars.length, errors };
	}

	// One round-trip to find existing entries that match key+target so we
	// can replace them (the Vercel API rejects POST when an exact
	// (key, target) overlap already exists).
	let existing: VercelEnvVar[];
	try {
		existing = (await listEnvVars(client)).envs;
	} catch (err) {
		errors.push(`  ✗ List env failed: ${err instanceof Error ? err.message : err}`);
		return { target: name, type: "vercel", vars: vars.length, errors };
	}

	// Back up current env vars before overwriting.
	for (const env of target.environments) {
		await backupVercelEnv(client, env, existing, configDir);
	}

	const pushed: { v: ResolvedVar; env: string }[] = [];
	for (const v of vars) {
		for (const env of target.environments) {
			try {
				const conflict = findEnvVar(existing, v.key, env);
				await replaceEnvVar(client, conflict, v, env);
				if (conflict) {
					// The entry may still cover other environments of this target.
					const others = conflict.target.filter((t) => t !== env);
					existing = existing.flatMap((e) =>
						e.id !== conflict.id ? [e] : others.length > 0 ? [{ ...e, target: others }] : [],
					);
				}
				pushed.push({ v, env });
				console.log(`  ✓ ${v.key} [${env}]`);
			} catch (err) {
				errors.push(`  ✗ ${v.key} [${env}]: ${err instanceof Error ? err.message : err}`);
			}
		}
	}

	if (pushed.length > 0) await rememberPushed(client, pushed);

	const succeeded = vars.length * target.environments.length - errors.length;
	console.log(
		`  Done: ${succeeded}/${vars.length * target.environments.length} vars pushed to Vercel [${envLabel}]`,
	);

	if (target.redeploy && errors.length === 0) {
		for (const env of target.environments) {
			await redeployVercel(client, env, errors);
		}
	}

	return { target: name, type: "vercel", vars: vars.length, errors };
}

/** Lets a later `env-sync diff` compare the sensitive values, which Vercel won't return. */
async function rememberPushed(
	client: VercelClient,
	pushed: { v: ResolvedVar; env: string }[],
): Promise<void> {
	try {
		const { envs } = await listEnvVars(client);
		saveFingerprints(
			client.projectId,
			pushed.flatMap(({ v, env }) => {
				const entry = findEnvVar(envs, v.key, env);
				return entry?.type === "sensitive" ? [{ entry, value: v.value }] : [];
			}),
			envs.map((e) => e.id),
		);
	} catch (err) {
		console.warn(
			`  ⚠ Pushed, but 'env-sync diff' will only have dates to compare: ${err instanceof Error ? err.message : err}`,
		);
	}
}

/**
 * Redeploy the latest ready deployment of an environment, the same way
 * `vercel redeploy` does: POST /v13/deployments with the source deployment id
 * and `meta.action = "redeploy"`. Preview deployments have no `target`.
 */
async function redeployVercel(client: VercelClient, env: string, errors: string[]): Promise<void> {
	if (env === "development") {
		console.log("  Skipping redeploy [development]: environment has no deployments");
		return;
	}

	console.log(`  Triggering redeploy [${env}]...`);

	try {
		const query = new URLSearchParams({
			projectId: client.projectId,
			target: env,
			state: "READY",
			limit: "1",
		});
		const listRes = await vercelApi(client, "GET", `/v6/deployments?${query}`);
		if (!listRes.ok) {
			errors.push(
				`  ✗ Could not list deployments [${env}]: ${listRes.status} ${JSON.stringify(listRes.body)}`,
			);
			return;
		}

		const { deployments } = listRes.body as { deployments?: VercelDeployment[] };
		const latest = deployments?.[0];
		if (!latest) {
			errors.push(`  ✗ No deployments found for [${env}]`);
			return;
		}

		const redeployRes = await vercelApi(client, "POST", "/v13/deployments?forceNew=1", {
			deploymentId: latest.uid,
			name: latest.name,
			target: env === "production" ? "production" : undefined,
			meta: { action: "redeploy" },
		});
		if (!redeployRes.ok) {
			errors.push(
				`  ✗ Redeploy failed [${env}]: ${redeployRes.status} ${JSON.stringify(redeployRes.body)}`,
			);
			return;
		}

		const created = redeployRes.body as { url?: string };
		console.log(`  ✓ Redeploy triggered [${env}]${created.url ? ` → https://${created.url}` : ""}`);
	} catch (err) {
		errors.push(`  ✗ Redeploy failed [${env}]: ${err instanceof Error ? err.message : err}`);
	}
}

/** Same line format as `vercel env pull` (KEY="value", newlines escaped) */
function escapeEnvValue(value: string): string {
	return value.replace(/\n/g, "\\n").replace(/\r/g, "\\r");
}

/**
 * Write a `.env`-style snapshot of the environment's current variables.
 * Sensitive variables are write-only on Vercel, so only their key and type
 * are recorded; the file is a record of what was there, not a restore point
 * for secrets.
 */
async function backupVercelEnv(
	client: VercelClient,
	env: string,
	existing: VercelEnvVar[],
	configDir: string,
): Promise<void> {
	const backupDir = resolve(configDir, ".env-sync-backups");
	if (!existsSync(backupDir)) {
		mkdirSync(backupDir, { recursive: true });
	}

	const timestamp = backupTimestamp();
	const backupFile = resolve(backupDir, `vercel-${env}.${timestamp}.env`);

	const entries = existing
		.filter((e) => e.target.includes(env) && !e.gitBranch)
		.sort((a, b) => a.key.localeCompare(b.key));

	const lines = await Promise.all(
		entries.map(async (e) => {
			if (!isReadable(e)) return `# ${e.key} (${e.type ?? "unknown"}: value not readable via API)`;
			try {
				return `${e.key}="${escapeEnvValue(await readEnvValue(client, e))}"`;
			} catch (err) {
				console.warn(`  ⚠ Not in the backup: ${err instanceof Error ? err.message : err}`);
				return `# ${e.key} (could not be read)`;
			}
		}),
	);
	lines.unshift(`# Created by env-sync — Vercel [${env}] backup`);

	try {
		writeFileSync(backupFile, `${lines.join("\n")}\n`, { encoding: "utf-8", mode: 0o600 });
		console.log(`  Backed up Vercel [${env}] → .env-sync-backups/vercel-${env}.${timestamp}.env`);
	} catch (err) {
		console.warn(
			`  ⚠ Could not back up Vercel [${env}]: ${err instanceof Error ? err.message : err}`,
		);
	}
}
