import assert from "node:assert/strict";
import { test } from "vitest";

test("lean context is opt-in and only enabled by an explicit true", async () => {
	const { shouldUseLeanContext } = await import("../dist/agent/pi.js");
	assert.equal(shouldUseLeanContext({}), false);
	assert.equal(shouldUseLeanContext({ leanContext: false }), false);
	assert.equal(shouldUseLeanContext({ leanContext: "true" }), false);
	assert.equal(shouldUseLeanContext({ leanContext: true }), true);
});
