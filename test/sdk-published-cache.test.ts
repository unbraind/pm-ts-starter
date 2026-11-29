/** SDK contract harness regressions for worker exit, reporter progress and cached registry installs. */
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { INSTALL_TIMEOUT_MS } from "./dependency-fixtures.ts";
import { testTimeout } from "./support/depth.ts";
import { publishedSdks } from "./sdk-contracts-support.ts";

test("compiler cases report progress between synchronous calls and exit after the last pass", async t => {
  // A directly invoked node:test file owns its reporter and all fixture handles.
  // A nested runner must not inherit the parent worker's IPC reporter protocol.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const root = mkdtempSync(join(tmpdir(), "sdk-reporter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const acknowledgment = join(root, "reported");
  const child = childProcess.spawn(process.execPath, [
    "--test-reporter=tap", join(import.meta.dirname, "helpers/compiler-reporting.ts"), acknowledgment,
  ], {
    env: { ...env, TMPDIR: root, TMP: root, TEMP: root }, stdio: ["ignore", "pipe", "inherit"],
    timeout: testTimeout(INSTALL_TIMEOUT_MS + 30_000), killSignal: "SIGKILL",
  });
  const closed = once(child, "close");
  const output = createInterface({ input: child.stdout });
  let watchdog: NodeJS.Timeout | undefined;
  let lastPassed = false;
  output.on("line", line => {
    if (line === "compiler fixture ready") watchdog = setTimeout(() => child.kill("SIGKILL"), testTimeout(5_000));
    if (line === "ok 1 - first compiler case") writeFileSync(acknowledgment, "");
    if (line === "ok 2 - next synchronous compiler case") lastPassed = true;
  });
  try {
    assert.deepEqual(await closed, [0, null], lastPassed ? "fixture retained a handle after its last pass" : "fixture stalled before reporting both passes");
    assert.ok(watchdog && lastPassed, "both cases must run");
  } finally {
    clearTimeout(watchdog);
    output.close();
  }
});

test("published SDK cache cleans a partial install and retries both endpoints", t => {
  const prefixes: string[] = [];
  const probe = t.mock.method(childProcess, "spawnSync", (_command: string, args: string[]) => {
    const prefix = args[args.indexOf("--prefix") + 1]!;
    prefixes.push(prefix);
    mkdirSync(prefix, { recursive: true });
    writeFileSync(join(prefix, "partial"), "install started");
    return { status: prefixes.length === 2 ? 1 : 0, stderr: "synthetic install failure", stdout: "" };
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => publishedSdks(), /synthetic install failure/);
    assert.equal(prefixes.length, 2);
    const failedRoot = dirname(prefixes[0]!);
    assert.equal(existsSync(failedRoot), false, "failed root and first endpoint must be removed");
    const complete = publishedSdks();
    assert.equal(prefixes.length, 4, "retry must install both endpoints");
    assert.notEqual(complete.root, failedRoot);
    assert.ok(existsSync(join(complete.root, "minimum", "partial")));
    assert.ok(existsSync(join(complete.root, "current", "partial")));
    assert.equal(publishedSdks(), complete);
    assert.equal(prefixes.length, 4, "only a completed cache may be reused");
  } finally { probe.mock.restore(); syncBuiltinESMExports(); }
});
