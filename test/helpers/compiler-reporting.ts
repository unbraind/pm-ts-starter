/** Run directly so the parent can verify the reporter and the worker's natural exit. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import "../sdk-contracts-support.ts";

process.stdout.write("compiler fixture ready\n");
test("first compiler case", () => {});

test("next synchronous compiler case", () => {
  // Model a synchronous compiler call. The parent releases it only after the
  // first pass reaches the reporter, and kills the fixture if reporting stalls.
  const acknowledgment = process.argv[2];
  assert.ok(acknowledgment, "expected the parent reporter's acknowledgment path");
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(acknowledgment)) Atomics.wait(sleeper, 0, 0, 25);
});
