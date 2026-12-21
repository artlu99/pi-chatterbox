import { test } from "node:test";
import assert from "node:assert/strict";
import { allowlist, idList } from "../../src/transport/allow.js";

test("allowlist: trims and drops blanks — and a channel that names no user does not start, saying where to find one", () => {
	assert.deepEqual([...allowlist([" a ", "", "b"], "T", "T_ALLOWED_USER_IDS", "T user ids", "Find it in settings.")], ["a", "b"]);
	assert.throws(
		() => allowlist([" ", ""], "T", "T_ALLOWED_USER_IDS", "T user ids", "Find it in settings."),
		/T: T_ALLOWED_USER_IDS is empty\. The agent can run shell commands on this machine, so only the T user ids listed there may talk to it\. Find it in settings\./,
	);
});

test("idList: commas or whitespace separate ids, and nothing is an empty list", () => {
	assert.deepEqual(idList("a, b\tc\nd  e"), ["a", "b", "c", "d", "e"]);
	assert.deepEqual(idList(undefined), []);
});
