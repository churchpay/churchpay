import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReviewCommand } from "../lib/review-command";

const id = "5f467e20-f292-4e18-b4a9-0626d3f22ad7";
test("review CLI requires an exact payment UUID and an explicit release reason", () => {
  assert.deepEqual(parseReviewCommand(["list", "demo"]), {
    command: "list",
    domain: "demo",
  });
  assert.deepEqual(parseReviewCommand(["recheck", id]), {
    command: "recheck",
    id,
  });
  assert.deepEqual(
    parseReviewCommand(["release", id, "--reason", "Balance refunded"]),
    { command: "release", id, reason: "Balance refunded" },
  );
  for (const args of [
    [],
    ["release", id],
    ["release", id, "--force"],
    ["release", id, "--reason", ""],
    ["release", "demo", "--reason", "Checked"],
    ["list", "../other"],
    ["recheck", id, "--force"],
  ])
    assert.throws(() => parseReviewCommand(args));
});
