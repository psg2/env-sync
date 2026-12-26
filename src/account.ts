import { exec } from "./exec";

interface OpAccount {
	url: string;
	email: string;
	user_uuid: string;
	account_uuid: string;
	/** Only on accounts added with `op account add`, not on the desktop app's */
	shorthand?: string;
}

/**
 * Pick the 1Password account to resolve secrets with and return the user ID
 * `op --account` takes, or undefined to leave the choice to `op`.
 */
export async function selectOpAccount(wanted: string | undefined): Promise<string | undefined> {
	// A service account or Connect server is bound to one account already.
	if (process.env.OP_SERVICE_ACCOUNT_TOKEN || process.env.OP_CONNECT_HOST) return undefined;

	const accounts = await listOpAccounts();

	if (!wanted) {
		if (accounts.length > 1 && !process.env.OP_ACCOUNT) {
			console.warn(
				`⚠ ${accounts.length} 1Password accounts found and none chosen; op uses the last one you signed in to.\n  Set 'account' in env-sync.yaml or pass --account:\n${describe(accounts)}`,
			);
		}
		return undefined;
	}

	const name = normalize(wanted);
	const matches = accounts.filter((a) =>
		[a.url, a.email, a.user_uuid, a.account_uuid, a.shorthand].some(
			(id) => id !== undefined && normalize(id) === name,
		),
	);

	if (matches.length === 0) {
		throw new Error(
			accounts.length === 0
				? `1Password account '${wanted}' not found: op has no accounts. Run: op signin`
				: `1Password account '${wanted}' not found. Available:\n${describe(accounts)}`,
		);
	}
	if (matches.length > 1) {
		throw new Error(
			`1Password account '${wanted}' matches ${matches.length} accounts. Use the email or user ID instead:\n${describe(matches)}`,
		);
	}
	return matches[0].user_uuid;
}

async function listOpAccounts(): Promise<OpAccount[]> {
	const { exitCode, stdout, stderr } = await exec("op", ["account", "list", "--format", "json"]);
	if (exitCode !== 0) {
		throw new Error(`Could not list 1Password accounts: ${stderr.trim()}\nRun: op signin`);
	}
	return JSON.parse(stdout || "[]");
}

function normalize(id: string): string {
	return id
		.trim()
		.toLowerCase()
		.replace(/^https:\/\//, "")
		.replace(/\/$/, "");
}

function describe(accounts: OpAccount[]): string {
	return accounts.map((a) => `    ${normalize(a.url)}  ${a.email}  ${a.user_uuid}`).join("\n");
}
