import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ResolvedVar, VercelTarget } from "../types";
import { syncVercel } from "./vercel";

const TMP = join(import.meta.dirname ?? ".", ".tmp-test-vercel");
const HOME = join(TMP, "home");
const PROJECT = join(TMP, "project");
const XDG = join(HOME, "xdg");
const AUTH_FILE = join(XDG, "com.vercel.cli", "auth.json");

interface CapturedRequest {
	method: string;
	url: string;
	headers: Record<string, string>;
	body?: Record<string, unknown>;
}

type Responder = (
	method: string,
	pathname: string,
	url: URL,
) => { status: number; body?: unknown } | undefined;

const originalFetch = globalThis.fetch;
const originalHome = process.env.HOME;
const originalXdg = process.env.XDG_CONFIG_HOME;
const originalVercelToken = process.env.VERCEL_TOKEN;
let requests: CapturedRequest[];

/** Installs a fetch mock that records every request and dispatches on method + pathname. */
function installFetch(respond: Responder): void {
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		const headers = Object.fromEntries(new Headers(init?.headers).entries());
		const body =
			init?.body instanceof URLSearchParams
				? Object.fromEntries(init.body)
				: init?.body
					? (JSON.parse(String(init.body)) as Record<string, unknown>)
					: undefined;
		requests.push({ method, url: url.toString(), headers, body });

		const result = respond(method, url.pathname, url);
		if (!result) return new Response(JSON.stringify({}), { status: 200 });
		return new Response(result.body !== undefined ? JSON.stringify(result.body) : "", {
			status: result.status,
		});
	}) as typeof fetch;
}

/** Default responder: empty existing env list, everything else succeeds. */
function defaultResponder(
	method: string,
	pathname: string,
): { status: number; body?: unknown } | undefined {
	if (method === "GET" && /\/env$/.test(pathname)) {
		return { status: 200, body: { envs: [] } };
	}
	return { status: 200, body: {} };
}

beforeEach(() => {
	rmSync(TMP, { recursive: true, force: true });
	// The target reads the CLI token from the standard auth store and the
	// project id from `.vercel/project.json`; both are relocated into TMP.
	// XDG_CONFIG_HOME is honoured on every OS, so the test does not depend
	// on the macOS or Linux default path.
	mkdirSync(join(XDG, "com.vercel.cli"), { recursive: true });
	writeFileSync(AUTH_FILE, JSON.stringify({ token: "test-token" }));
	process.env.XDG_CONFIG_HOME = XDG;
	mkdirSync(join(PROJECT, ".vercel"), { recursive: true });
	writeFileSync(
		join(PROJECT, ".vercel", "project.json"),
		JSON.stringify({ projectId: "prj_test", orgId: "team_test", projectName: "app" }),
	);
	// The target honors HOME at call time, which keeps the real auth store
	// out of the picture.
	process.env.HOME = HOME;
	delete process.env.VERCEL_TOKEN;

	requests = [];
	installFetch(defaultResponder);
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	process.env.HOME = originalHome;
	if (originalXdg === undefined) {
		delete process.env.XDG_CONFIG_HOME;
	} else {
		process.env.XDG_CONFIG_HOME = originalXdg;
	}
	if (originalVercelToken === undefined) {
		delete process.env.VERCEL_TOKEN;
	} else {
		process.env.VERCEL_TOKEN = originalVercelToken;
	}
	rmSync(TMP, { recursive: true, force: true });
});

describe("syncVercel", () => {
	test("stores 1Password-backed values as sensitive and literals as readable", async () => {
		const target: VercelTarget = {
			type: "vercel",
			environments: ["production"],
			groups: ["prod"],
		};
		const vars: ResolvedVar[] = [
			{ key: "API_KEY", value: "resolved-secret", source: "op://Production/app/API_KEY" },
			{ key: "APP_URL", value: "https://app.example.com", source: "https://app.example.com" },
		];

		const result = await syncVercel("production", target, vars, PROJECT, { dryRun: false });

		expect(result.errors).toEqual([]);
		const created = requests.filter((r) => r.method === "POST").map((r) => r.body);
		expect(created).toEqual([
			{ key: "API_KEY", value: "resolved-secret", target: ["production"], type: "sensitive" },
			{
				key: "APP_URL",
				value: "https://app.example.com",
				target: ["production"],
				type: "encrypted",
			},
		]);
	});

	test("uses VERCEL_TOKEN over the CLI auth store", async () => {
		process.env.VERCEL_TOKEN = "env-token";
		const target: VercelTarget = {
			type: "vercel",
			environments: ["production"],
			groups: ["prod"],
		};
		const vars: ResolvedVar[] = [
			{ key: "APP_URL", value: "https://app.example.com", source: "https://app.example.com" },
		];

		const result = await syncVercel("production", target, vars, PROJECT, { dryRun: false });

		expect(result.errors).toEqual([]);
		expect(requests.length).toBeGreaterThan(0);
		for (const r of requests) {
			expect(r.headers.authorization).toBe("Bearer env-token");
		}
	});

	test("reads the token from globalConfig instead of the default store", async () => {
		mkdirSync(join(HOME, ".config", "vercel-personal"), { recursive: true });
		writeFileSync(
			join(HOME, ".config", "vercel-personal", "auth.json"),
			JSON.stringify({ token: "personal-token" }),
		);
		const target: VercelTarget = {
			type: "vercel",
			environments: ["production"],
			groups: ["prod"],
			globalConfig: "~/.config/vercel-personal",
		};
		const vars: ResolvedVar[] = [
			{ key: "APP_URL", value: "https://app.example.com", source: "https://app.example.com" },
		];

		const result = await syncVercel("production", target, vars, PROJECT, { dryRun: false });

		expect(result.errors).toEqual([]);
		expect(requests.length).toBeGreaterThan(0);
		for (const r of requests) {
			expect(r.headers.authorization).toBe("Bearer personal-token");
		}
	});

	test("does not fall back to the default store when globalConfig has no token", async () => {
		const target: VercelTarget = {
			type: "vercel",
			environments: ["production"],
			groups: ["prod"],
			globalConfig: "~/.config/vercel-missing",
		};
		const vars: ResolvedVar[] = [
			{ key: "APP_URL", value: "https://app.example.com", source: "https://app.example.com" },
		];

		const result = await syncVercel("production", target, vars, PROJECT, { dryRun: false });

		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain(join(HOME, ".config", "vercel-missing", "auth.json"));
		expect(requests).toEqual([]);
	});

	test.each([
		"vercel-profile",
		"./.vercel-profile",
		join(PROJECT, "profile"),
		join(PROJECT, "..dir"),
		join(TMP, "link-to-project"),
	])("rejects globalConfig %s inside the project", async (globalConfig) => {
		mkdirSync(join(PROJECT, "vercel-profile"), { recursive: true });
		writeFileSync(join(PROJECT, "vercel-profile", "auth.json"), JSON.stringify({ token: "repo" }));
		symlinkSync(join(PROJECT, "vercel-profile"), join(TMP, "link-to-project"));
		const target: VercelTarget = {
			type: "vercel",
			environments: ["production"],
			groups: ["prod"],
			globalConfig,
		};
		const vars: ResolvedVar[] = [
			{ key: "APP_URL", value: "https://app.example.com", source: "https://app.example.com" },
		];

		const result = await syncVercel("production", target, vars, PROJECT, { dryRun: false });

		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain("outside the project");
		expect(requests).toEqual([]);
	});

	describe("replacing a variable that already exists", () => {
		interface Entry {
			id: string;
			key: string;
			value: string;
			type: string;
			target: string[];
		}
		let entries: Entry[];
		let failCreate: boolean;
		let failEdit: boolean;

		/** Project env API over `entries`, refusing two entries for one key and environment. */
		function envApi(method: string, pathname: string): { status: number; body?: unknown } {
			const body = requests.at(-1)?.body as Partial<Entry> | undefined;
			const id = pathname.split("/env/")[1];
			if (method === "GET") return { status: 200, body: { envs: structuredClone(entries) } };
			if (method === "DELETE") {
				entries = entries.filter((e) => e.id !== id);
				return { status: 200, body: {} };
			}
			if (method === "PATCH") {
				if (failEdit) return { status: 500, body: {} };
				entries = entries.map((e) => (e.id === id ? { ...e, ...body } : e));
				return { status: 200, body: {} };
			}
			const created = { id: `new-${entries.length}`, ...body } as Entry;
			const taken = entries.some(
				(e) => e.key === created.key && e.target.some((t) => created.target.includes(t)),
			);
			if (failCreate || taken) return { status: 400, body: {} };
			entries.push(created);
			return { status: 201, body: { created } };
		}

		const valueIn = (env: string) => entries.find((e) => e.target.includes(env))?.value;
		const push = (environments: VercelTarget["environments"]) =>
			syncVercel(
				"vercel",
				{ type: "vercel", environments, groups: ["g"] },
				[{ key: "API_KEY", value: "new", source: "op://Vault/app/API_KEY" }],
				PROJECT,
				{ dryRun: false },
			);

		beforeEach(() => {
			failCreate = false;
			failEdit = false;
			entries = [
				{ id: "old", key: "API_KEY", value: "old", type: "sensitive", target: ["production"] },
			];
			installFetch(envApi);
		});

		test("keeps the old value when the write fails", async () => {
			failCreate = true;
			failEdit = true;

			const result = await push(["production"]);

			expect(result.errors).toHaveLength(1);
			expect(valueIn("production")).toBe("old");
		});

		test("turns a readable entry into a sensitive one", async () => {
			entries[0].type = "encrypted";

			const result = await push(["production"]);

			expect(result.errors).toEqual([]);
			expect(entries).toMatchObject([{ value: "new", type: "sensitive", target: ["production"] }]);
		});

		test("leaves the other environments of a shared entry alone", async () => {
			entries[0].target = ["production", "preview"];

			const result = await push(["production"]);

			expect(result.errors).toEqual([]);
			expect(valueIn("production")).toBe("new");
			expect(valueIn("preview")).toBe("old");
		});

		test("updates every environment of a shared entry when all are pushed", async () => {
			entries[0].target = ["production", "preview"];

			const result = await push(["production", "preview"]);

			expect(result.errors).toEqual([]);
			expect(valueIn("production")).toBe("new");
			expect(valueIn("preview")).toBe("new");
		});

		test("gives a shared entry its environment back when the write fails", async () => {
			entries[0].target = ["production", "preview"];
			failCreate = true;

			const result = await push(["production"]);

			expect(result.errors).toHaveLength(1);
			expect(valueIn("production")).toBe("old");
			expect(valueIn("preview")).toBe("old");
		});
	});

	describe("an expired CLI login", () => {
		const PROFILE = join(HOME, ".config", "vercel-personal");
		const PROFILE_AUTH = join(PROFILE, "auth.json");
		const target: VercelTarget = {
			type: "vercel",
			environments: ["production"],
			groups: ["prod"],
			globalConfig: "~/.config/vercel-personal",
		};
		const vars: ResolvedVar[] = [
			{ key: "APP_URL", value: "https://app.example.com", source: "https://app.example.com" },
		];
		const past = () => Math.floor(Date.now() / 1000) - 60;

		beforeEach(() => {
			mkdirSync(PROFILE, { recursive: true });
		});

		test("is refreshed, used and saved back for the CLI", async () => {
			writeFileSync(
				PROFILE_AUTH,
				JSON.stringify({
					"// Note": "kept",
					token: "stale",
					refreshToken: "refresh-1",
					expiresAt: past(),
				}),
			);
			installFetch((method, pathname) => {
				if (pathname === "/login/oauth/token") {
					return {
						status: 200,
						body: {
							access_token: "fresh",
							token_type: "Bearer",
							expires_in: 3600,
							refresh_token: "refresh-2",
						},
					};
				}
				return defaultResponder(method, pathname);
			});

			const result = await syncVercel("production", target, vars, PROJECT, { dryRun: false });

			expect(result.errors).toEqual([]);
			const [refresh, ...api] = requests;
			expect(refresh.body).toMatchObject({
				grant_type: "refresh_token",
				refresh_token: "refresh-1",
			});
			expect(api.length).toBeGreaterThan(0);
			for (const r of api) expect(r.headers.authorization).toBe("Bearer fresh");
			const saved = JSON.parse(readFileSync(PROFILE_AUTH, "utf8"));
			expect(saved).toMatchObject({ "// Note": "kept", token: "fresh", refreshToken: "refresh-2" });
			expect(saved.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
		});

		test("is not refreshed while it is still valid", async () => {
			writeFileSync(
				PROFILE_AUTH,
				JSON.stringify({
					token: "valid",
					refreshToken: "refresh-1",
					expiresAt: Math.floor(Date.now() / 1000) + 3600,
				}),
			);

			const result = await syncVercel("production", target, vars, PROJECT, { dryRun: false });

			expect(result.errors).toEqual([]);
			expect(requests.some((r) => r.url.includes("/login/oauth/token"))).toBe(false);
			for (const r of requests) expect(r.headers.authorization).toBe("Bearer valid");
		});

		test("that can't be refreshed asks for a new login and pushes nothing", async () => {
			writeFileSync(
				PROFILE_AUTH,
				JSON.stringify({ token: "stale", refreshToken: "revoked", expiresAt: past() }),
			);
			installFetch((method, pathname) =>
				pathname === "/login/oauth/token"
					? { status: 400, body: { error: "invalid_grant" } }
					: defaultResponder(method, pathname),
			);

			const result = await syncVercel("production", target, vars, PROJECT, { dryRun: false });

			expect(result.errors).toHaveLength(1);
			expect(result.errors[0]).toContain("vercel login");
			expect(requests.map((r) => new URL(r.url).pathname)).toEqual(["/login/oauth/token"]);
			expect(JSON.parse(readFileSync(PROFILE_AUTH, "utf8")).refreshToken).toBe("revoked");
		});
	});

	test("reports a clear error when no token is available", async () => {
		rmSync(AUTH_FILE, { force: true });
		const target: VercelTarget = {
			type: "vercel",
			environments: ["production"],
			groups: ["prod"],
		};
		const vars: ResolvedVar[] = [
			{ key: "APP_URL", value: "https://app.example.com", source: "https://app.example.com" },
		];

		const result = await syncVercel("production", target, vars, PROJECT, { dryRun: false });

		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain("VERCEL_TOKEN");
		expect(requests).toEqual([]);
	});

	test("writes a backup of the environment before overwriting", async () => {
		installFetch((method, pathname) => {
			if (method === "GET" && /\/env$/.test(pathname)) {
				return {
					status: 200,
					body: {
						envs: [
							{
								id: "1",
								key: "APP_URL",
								type: "encrypted",
								value: "eyJ-ciphertext",
								decrypted: false,
								target: ["production"],
							},
							{ id: "2", key: "API_KEY", type: "sensitive", target: ["production"] },
							{
								id: "3",
								key: "PREVIEW_ONLY",
								type: "encrypted",
								value: "x",
								target: ["preview"],
							},
							{
								id: "4",
								key: "BRANCH_VAR",
								type: "encrypted",
								value: "y",
								target: ["production"],
								gitBranch: "feat",
							},
						],
					},
				};
			}
			if (method === "GET" && pathname.endsWith("/env/1")) {
				return {
					status: 200,
					body: { id: "1", key: "APP_URL", value: "https://app.example.com", decrypted: true },
				};
			}
			return { status: 200, body: {} };
		});

		const target: VercelTarget = {
			type: "vercel",
			environments: ["production"],
			groups: ["prod"],
		};
		const vars: ResolvedVar[] = [
			{ key: "APP_URL", value: "https://new.example.com", source: "https://new.example.com" },
		];

		const result = await syncVercel("production", target, vars, PROJECT, { dryRun: false });
		expect(result.errors).toEqual([]);

		const backupDir = join(PROJECT, ".env-sync-backups");
		const files = readdirSync(backupDir).filter((f) => /^vercel-production\..*\.env$/.test(f));
		expect(files).toHaveLength(1);
		const contents = readFileSync(join(backupDir, files[0] as string), "utf-8");

		expect(contents).toContain('APP_URL="https://app.example.com"');
		expect(contents).toContain("API_KEY");
		expect(contents).toContain("sensitive");
		expect(contents).not.toContain("PREVIEW_ONLY");
		expect(contents).not.toContain("BRANCH_VAR");

		const edits = requests.filter((r) => r.method === "PATCH");
		expect(edits).toMatchObject([{ body: { value: "https://new.example.com" } }]);
		expect(edits[0].url).toContain("/env/1");
	});

	test("redeploys the latest production deployment when redeploy is set", async () => {
		installFetch((method, pathname) => {
			if (method === "GET" && /\/env$/.test(pathname)) {
				return { status: 200, body: { envs: [] } };
			}
			if (method === "GET" && pathname.includes("/v6/deployments")) {
				return {
					status: 200,
					body: {
						deployments: [{ uid: "dpl_123", name: "app", url: "app-abc.vercel.app" }],
					},
				};
			}
			if (method === "POST" && pathname.includes("/v13/deployments")) {
				return { status: 200, body: { url: "app-new.vercel.app" } };
			}
			return { status: 200, body: {} };
		});

		const target: VercelTarget = {
			type: "vercel",
			environments: ["production"],
			groups: ["prod"],
			redeploy: true,
		};
		const vars: ResolvedVar[] = [
			{ key: "APP_URL", value: "https://app.example.com", source: "https://app.example.com" },
		];

		const result = await syncVercel("production", target, vars, PROJECT, { dryRun: false });
		expect(result.errors).toEqual([]);

		const redeployReq = requests.find(
			(r) => r.method === "POST" && r.url.includes("/v13/deployments"),
		);
		expect(redeployReq).toBeDefined();
		expect(redeployReq?.body).toMatchObject({
			deploymentId: "dpl_123",
			target: "production",
			meta: { action: "redeploy" },
		});

		const listReq = requests.find((r) => r.method === "GET" && r.url.includes("/v6/deployments"));
		expect(listReq?.url).toContain("target=production");
	});

	test("does not redeploy when a push failed", async () => {
		installFetch((method, pathname) => {
			if (method === "GET" && /\/env$/.test(pathname)) {
				return { status: 200, body: { envs: [] } };
			}
			if (method === "POST" && /\/env$/.test(pathname)) {
				return { status: 500, body: { error: "boom" } };
			}
			return { status: 200, body: {} };
		});

		const target: VercelTarget = {
			type: "vercel",
			environments: ["production"],
			groups: ["prod"],
			redeploy: true,
		};
		const vars: ResolvedVar[] = [
			{ key: "APP_URL", value: "https://app.example.com", source: "https://app.example.com" },
		];

		const result = await syncVercel("production", target, vars, PROJECT, { dryRun: false });
		expect(result.errors.length).toBeGreaterThan(0);

		const redeployReq = requests.find((r) => r.url.includes("/v13/deployments"));
		expect(redeployReq).toBeUndefined();
	});

	test("reports per-variable failures returned inside a 201 response", async () => {
		installFetch((method, pathname) => {
			if (method === "GET" && /\/env$/.test(pathname)) {
				return { status: 200, body: { envs: [] } };
			}
			if (method === "POST" && /\/env$/.test(pathname)) {
				return {
					status: 201,
					body: {
						created: [],
						failed: [{ error: { code: "ENV_CONFLICT", message: "already exists" } }],
					},
				};
			}
			return { status: 200, body: {} };
		});

		const target: VercelTarget = {
			type: "vercel",
			environments: ["production"],
			groups: ["prod"],
		};
		const vars: ResolvedVar[] = [
			{ key: "APP_URL", value: "https://app.example.com", source: "https://app.example.com" },
		];

		const result = await syncVercel("production", target, vars, PROJECT, { dryRun: false });

		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain("APP_URL");
		expect(result.errors[0]).toContain("already exists");
	});
});
