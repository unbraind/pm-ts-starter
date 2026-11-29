/** SDK contract harness regressions for worker exit, reporter progress and cached registry installs. */
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { INSTALL_TIMEOUT_MS } from "./dependency-fixtures.ts";
import { testTimeout } from "./support/depth.ts";
import { publishedSdks } from "./sdk-contracts-support.ts";

/** Exercise consecutive synchronous cases in a process that must exit naturally. */
async function assertCompilerReporting(t: TestContext, mode: "contract" | "standalone"): Promise<void> {
  // A directly invoked node:test file owns its reporter and all fixture handles.
  // A nested runner must not inherit the parent worker's IPC reporter protocol.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const root = mkdtempSync(join(tmpdir(), "sdk-reporter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = join(root, "compiler.mjs");
  const support = new URL("./sdk-contracts-support.ts", import.meta.url).href;
  const setup = new URL("./helpers/compiler-reporting.ts", import.meta.url).href;
  writeFileSync(fixture, `
import { existsSync } from "node:fs";
import test from "node:test";
${mode === "contract" ? "import " + JSON.stringify(support) + ";" : ""}
const sleeper = new Int32Array(new SharedArrayBuffer(4));
process.stdout.write("compiler fixture ready\\n");
for (let index = 1; index <= 3; index++) {
  test("compiler case " + index, () => {
    // The parent acknowledges each result after seeing it on the TAP stream.
    while (index > 1 && !existsSync("reported-" + (index - 1))) Atomics.wait(sleeper, 0, 0, 25);
  });
}
`);
  const child = childProcess.spawn(process.execPath, [
    "--test-reporter=tap", ...mode === "standalone" ? ["--import", setup] : [], fixture,
  ], {
    cwd: root, env: { ...env, TMPDIR: root, TMP: root, TEMP: root }, stdio: ["ignore", "pipe", "inherit"],
    timeout: testTimeout(INSTALL_TIMEOUT_MS + 30_000), killSignal: "SIGKILL",
  });
  const closed = once(child, "close");
  const output = createInterface({ input: child.stdout });
  let watchdog: NodeJS.Timeout | undefined;
  const reported: number[] = [];
  output.on("line", line => {
    const result = /^ok ([1-3]) - compiler case \1$/.exec(line);
    if (result) {
      reported.push(Number(result[1]));
      writeFileSync(join(root, "reported-" + result[1]), "");
    }
    if (line === "compiler fixture ready" || result) {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => child.kill("SIGKILL"), testTimeout(5_000));
    }
  });
  try {
    const outcome = await closed;
    assert.deepEqual(outcome, [0, null], reported.length === 3
      ? "fixture retained a handle after its last pass"
      : `fixture stalled after reporting ${reported.length} of 3 passes`);
    assert.deepEqual(reported, [1, 2, 3], "all cases must report in order");
  } finally {
    clearTimeout(watchdog);
    output.close();
  }
}

test("compiler cases report progress between synchronous calls and exit after the last pass", async t => {
  await assertCompilerReporting(t, "contract");
});

test("standalone compiler cases can preload reporter setup and exit without SDK fixtures", async t => {
  await assertCompilerReporting(t, "standalone");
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
