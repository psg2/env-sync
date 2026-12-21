/** `2026-12-21-032019`, UTC. Seconds matter: two syncs in one minute must not share a backup name. */
export function backupTimestamp(now = new Date()): string {
	return now.toISOString().replace(/[:.]/g, "").replace("T", "-").slice(0, 17);
}
