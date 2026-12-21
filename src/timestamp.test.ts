import { expect, test } from "vitest";
import { backupTimestamp } from "./timestamp";

test("two backups taken seconds apart get different names", () => {
	const first = backupTimestamp(new Date("2026-12-21T03:20:19.000Z"));
	const second = backupTimestamp(new Date("2026-12-21T03:20:45.000Z"));

	expect(first).toBe("2026-12-21-032019");
	expect(second).not.toBe(first);
});
