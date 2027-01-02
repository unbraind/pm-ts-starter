import { createHash } from "node:crypto";
/**
 * Coverage gate for the package test suite.
 *
 * Runs `node --test` with the runtime's built-in V8 coverage against the
 * TypeScript sources directly (Node executes `.ts` natively, so the reported
 * line numbers are the ones an author edits, not compiled output), enforces a
 * per-dimension threshold, and reconciles the reported file list against the
 * files actually on disk.
 *
 * That last step is the reason this script exists rather than a bare
 * `node --test --test-coverage-lines=...` invocation. Node only reports files
 * that were loaded during the run: a source module with no test at all is
 * omitted from the report entirely rather than reported at zero. The published
 * percentage is therefore computed over the tested subset, and a package can
 * satisfy a 100% threshold while an entire module goes unexercised. Comparing
 * the report against a directory walk turns that silent omission into a failure
 * naming the missing files, so the threshold cannot be passed by narrowing what
 * the suite touches.
 *
 * Configuration lives in `package.json` under `coverageGate` so the numbers the
 * gate enforces are visible in the same file that declares the scripts, and a
 * threshold change shows up in review as a deliberate diff.
 *
 * The gate logic lives in {@link runCoverageGate}, which accepts a root
 * directory and returns an exit code. When the file is executed directly (`node
 * scripts/coverage-gate.ts`) the module-level guard calls that function with the
 * script's own parent directory and forwards the result to `process.exit`.
 * Tests import the function and drive it against purpose-built fixture projects
 * so the gate is measured by the very coverage it enforces.
 *
 * @example
 * ```bash
 * node scripts/coverage-gate.ts
 * ```
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isMainInvocation } from "./main-invocation.ts";

/**
 * Minimum acceptable percentage for each coverage dimension Node reports.
 *
 * Statement coverage is not independently measured by this Node reporter.
 * Passing these three metrics does not establish statement coverage.
 */
interface CoverageThresholds {
  /** Minimum percentage of executable lines that must be covered. */
  readonly lines: number;
  /** Minimum percentage of branch arms that must be taken. */
  readonly branches: number;
  /** Minimum percentage of declared functions that must be invoked. */
  readonly functions: number;
}

/** The `coverageGate` block read from `package.json`. */
interface CoverageGateConfig {
  /**
   * Source locations the gate requires to appear in the report. Each entry is
   * either a directory, walked recursively for `.ts` files, or a single file.
   *
   * Prefer a directory — including `"."` for a package whose entrypoint sits at
   * the repository root. A directory is enumerated at run time, so a source file
   * added later is required automatically. An explicit file list freezes the
   * required set at the moment it was written, and a new untested module simply
   * never enters it, which is the same blind spot this gate exists to close.
   */
  readonly sources: readonly string[];
  /**
   * Directory names skipped while walking, on top of {@link DEFAULT_SKIP_DIRS}.
   * Needed only for a source tree with a non-standard non-source directory.
   */
  readonly skipDirs?: readonly string[];
  /** Test file arguments handed to `node --test`. */
  readonly tests: readonly string[];
  /** Threshold enforced on the aggregate report. */
  readonly thresholds: CoverageThresholds;
  /**
   * Source files exempt from the presence check, each of which must be
   * type-only. A module that erases to nothing emits no coverage counters, so
   * requiring it in the report would make the gate unsatisfiable.
   */
  readonly ignore?: readonly string[];
}

/** Shape of the `package.json` fields this script reads. */
interface PackageManifest {
  readonly coverageGate?: CoverageGateConfig;
}

/** One external command and any arguments that must precede gate-owned flags. */
interface CommandInvocation {
  readonly executable: string;
  readonly args: readonly string[];
  readonly shell?: boolean;
}

/**
 * How many test files run at the same time. A runner of GitHub does nothing else, so each core gets a file. Anywhere else
 * it is one, because a property test alone starts two compilers. PM_TEST_CONCURRENCY sets another number.
 */
export function testConcurrency(env: NodeJS.ProcessEnv = process.env, cores: number = availableParallelism()): number {
  const asked = Number(env.PM_TEST_CONCURRENCY);
  if (Number.isInteger(asked) && asked > 0) return asked;
  return env.RUNNER_ENVIRONMENT === "github-hosted" ? cores : 1;
}

/** Injectable process and filesystem boundaries used by deterministic tests. */
interface CoverageGateRuntime {
  readonly shard?: string;
  readonly output?: string;
  readonly merge?: readonly string[];
  readonly runner?: CommandInvocation;
  readonly compiler?: CommandInvocation;
  readonly sourceCollector?: (rootDir: string, target: string, skipDirs: Set<string>) => string[];
}

/** Compiler paths used to locate a source file's emitted output. */
interface TsConfig {
  readonly compilerOptions?: { readonly outDir?: string; readonly rootDir?: string };
}

/**
 * Error thrown by helper functions to signal a gate failure with a diagnostic
 * message. {@link runCoverageGate} catches it, prints the message to stderr, and
 * returns exit code 1 — keeping the helpers free of `process.exit` so they can
 * be called from tests without terminating the test process.
 */
class CoverageGateFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoverageGateFailure";
  }
}

/**
 * Directories never treated as source, so that `sources: ["."]` works for a
 * package whose entrypoint sits at the repository root.
 *
 * These hold tests, build output, tooling and installed dependencies. None of
 * them contain shipped source, and several would otherwise make the required
 * set unsatisfiable — a test file cannot appear in its own coverage report.
 */
const DEFAULT_SKIP_DIRS: readonly string[] = [
  "node_modules",
  "dist",
  "dist-test",
  "coverage",
  "test",
  "tests",
  "scripts",
  "public",
  ".agents",
  ".git",
  ".github",
];

/**
 * Resolves the compiler's effective output paths.
 *
 * Asks `tsc --showConfig` rather than parsing `tsconfig.json` directly: the file
 * may be JSONC and may inherit `outDir`/`rootDir` through an `extends` chain, so
 * a raw `JSON.parse` can either throw on a valid config or silently read the
 * wrong paths.
 *
 * Fails closed if the compiler cannot be reached. This feeds the check that
 * decides whether an exempted module is genuinely type-only, and guessing the
 * emit layout there could clear an executable module by looking at the wrong
 * file — the one outcome this gate must never produce. A package that cannot
 * run its own compiler has a problem worth stopping for.
 */
function resolveEmitPaths(rootDir: string, command?: CommandInvocation): { outDir: string; rootDir: string } {
  // Call `tsc` directly rather than `npx tsc`: the gate always runs through
  // `npm run coverage`, which prepends `node_modules/.bin` to PATH, so the
  // compiler is already reachable. `npx` in a directory without a local
  // TypeScript install instead runs a stub that exits non-zero, which would
  // make every `ignore` entry fail in a fixture or a clean checkout.
  const compiler = command ?? { executable: "tsc", args: [], shell: process.platform === "win32" };
  const shown = spawnSync(compiler.executable, [...compiler.args, "--showConfig", "-p", "tsconfig.json"], {
    cwd: rootDir,
    encoding: "utf8",
    shell: compiler.shell ?? false,
  });
  if (shown.error || shown.status !== 0 || !shown.stdout) {
    throw new CoverageGateFailure(
      [
        "coverage-gate: could not resolve the effective tsconfig via `tsc --showConfig`,",
        "so the emit layout is unknown and `coverageGate.ignore` entries cannot be verified",
        "as type-only. Refusing to guess.",
        shown.stderr?.trim() ? `\n${shown.stderr.trim()}` : "",
      ].join("\n"),
    );
  }
  const parsed = JSON.parse(shown.stdout) as TsConfig;
  return {
    outDir: parsed.compilerOptions?.outDir ?? "dist",
    rootDir: parsed.compilerOptions?.rootDir ?? ".",
  };
}

/**
 * Collects every TypeScript source file at a configured location.
 *
 * A file entry resolves to itself; a directory entry is walked recursively with
 * {@link DEFAULT_SKIP_DIRS} pruned. Declaration files are skipped either way:
 * they carry no runtime code and so can never appear in a coverage report.
 *
 * @param rootDir - Absolute path to the package root, used for relative paths.
 * @param target - Absolute path to a source file or directory.
 * @param skipDirs - Directory names to prune during the walk.
 * @returns Repository-relative POSIX paths, in directory order.
 */
function collectSources(rootDir: string, target: string, skipDirs: Set<string>): string[] {
  if (!existsSync(target)) {
    throw new CoverageGateFailure(
      `coverage-gate: \`coverageGate.sources\` names ${relative(rootDir, target)}, which does not exist.`,
    );
  }
  if (!statSync(target).isDirectory()) {
    if (!target.endsWith(".ts") || target.endsWith(".d.ts")) {
      throw new CoverageGateFailure(
        `coverage-gate: \`coverageGate.sources\` names ${relative(rootDir, target)}, which is not a TypeScript source file. A declaration file or non-TypeScript entry can never appear in a coverage report, so requiring it would make the gate unsatisfiable.`,
      );
    }
    return [relative(rootDir, target).split(sep).join("/")];
  }
  const found: string[] = [];
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skipDirs.has(entry.name)) {
        found.push(...collectSources(rootDir, join(target, entry.name), skipDirs));
      }
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      found.push(relative(rootDir, join(target, entry.name)).split(sep).join("/"));
    }
  }
  return found;
}

/**
 * Runs the coverage gate against a package root.
 *
 * Reads `package.json#coverageGate`, walks the configured sources, runs the
 * test command with V8 coverage, parses native JSON reports, and reconciles the
 * reported files against the required set. Returns 0 when the gate passes and a
 * non-zero code when it fails — the same contract `process.exit` honoured in the
 * prior top-level script form, now callable from tests without terminating the
 * test process.
 *
 * @param rootDir - Absolute path to the package root to gate.
 * @param stdio - Stdio mode for the spawned test runner. Defaults to `"inherit"`
 *   so the real script streams test output. Tests pass `"ignore"` to suppress
 *   fixture output.
 * @param runtime - Optional command and source-walk boundaries used to drive
 *   process failures deterministically on every supported operating system.
 * @returns Exit code: 0 on success, 1 on a gate failure, or the test runner's
 *   non-zero status when the suite itself fails.
 */
export function runCoverageGate(
  rootDir: string,
  stdio: "inherit" | "ignore" = "inherit",
  runtime: CoverageGateRuntime = {},
): number {
  rootDir = realpathSync(rootDir);
  const manifest = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")) as PackageManifest;
  const config = manifest.coverageGate;

  if (!config) {
    console.error("coverage-gate: package.json has no `coverageGate` block.");
    return 1;
  }

  const skipDirs = new Set([...DEFAULT_SKIP_DIRS, ...(config.skipDirs ?? [])]);

  let expected: string[];
  try {
    const sourceCollector = runtime.sourceCollector ?? collectSources;
    expected = config.sources.flatMap((source) => sourceCollector(rootDir, join(rootDir, source), skipDirs));
  } catch (err) {
    if (err instanceof CoverageGateFailure) {
      console.error(err.message);
      return 1;
    }
    throw err;
  }
  const exempt = new Set(config.ignore ?? []);
  const required = expected.filter((file) => !exempt.has(file));

  // Validate every `ignore` entry is under `sources` before resolving emit
  // paths. A stale `ignore` entry pointing at a file that was removed or never
  // existed is a configuration error that should be reported on its own, not
  // masked by a tsconfig-resolution failure that happens to fire first because
  // `ignore` is non-empty.
  for (const file of config.ignore ?? []) {
    if (!expected.includes(file)) {
      console.error(`coverage-gate: \`coverageGate.ignore\` names ${file}, which is not under \`sources\`.`);
      return 1;
    }
  }

  let emitPaths: { outDir: string; rootDir: string };
  try {
    emitPaths = (config.ignore ?? []).length > 0 ? resolveEmitPaths(rootDir, runtime.compiler) : { outDir: "dist", rootDir: "." };
  } catch (err) {
    if (err instanceof CoverageGateFailure) {
      console.error(err.message);
      return 1;
    }
    throw err;
  }

  // Rejects an `ignore` entry that still carries runtime code.
  //
  // The exemption exists for type-only modules, which erase to nothing and so
  // can never appear in a coverage report. Left untested, it is also the one
  // way to remove an executable module from both the measured set and the
  // required set — exactly the escape this gate exists to prevent. TypeScript
  // emits `export {};` and nothing else for a module that erases completely, so
  // the compiled output settles the question rather than the author's say-so.
  for (const file of config.ignore ?? []) {
    const emitted = join(
      rootDir,
      emitPaths.outDir,
      relative(join(rootDir, emitPaths.rootDir), join(rootDir, file)),
    ).replace(/\.ts$/, ".js");
    if (!existsSync(emitted)) {
      console.error(
        `coverage-gate: cannot verify that ignored file ${file} is type-only — no compiled output at ${relative(rootDir, emitted)}. Build before running the gate, or correct \`outDir\`/\`rootDir\`.`,
      );
      return 1;
    }
    // Block comments are stripped as well as line comments: tsc carries a
    // file-leading JSDoc into the emit, so a documented type-only module would
    // otherwise read as runtime code and be rejected for having a comment.
    const body = readFileSync(emitted, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/export\s*\{\s*\}\s*;?/g, "")
      .trim();
    if (body.length > 0) {
      console.error(
        `coverage-gate: \`coverageGate.ignore\` names ${file}, but it emits runtime code to ${relative(rootDir, emitted)}. Only type-only modules may be exempt; anything executable must be covered.`,
      );
      return 1;
    }
  }

  if (required.length === 0) {
    console.error("coverage-gate: source walk found no files; check `coverageGate.sources`.");
    return 1;
  }

  mkdirSync(join(rootDir, "coverage"), { recursive: true });
  // JSON coverage records preserve every path byte; an exclusive directory cannot reuse stale reports.
  const reportRoot = mkdtempSync(join(rootDir, "coverage", "json-")), reportPath = join(reportRoot, "summary.json");

  // Strip `NODE_TEST_CONTEXT` / `NODE_TEST_WORKER_ID`: when the gate is
  // driven from a test (this script's own test suite), the parent `node
  // --test` process sets these to coordinate with child test workers. A
  // child that inherits `NODE_TEST_CONTEXT` believes it is a recursive
  // `run()` call inside the parent's test file, skips running any test
  // files, exits 0, and writes no coverage report — so the gate fails with
  // "no coverage report was written" instead of measuring anything.
  const { NODE_TEST_CONTEXT: _dropCtx, NODE_TEST_WORKER_ID: _dropWid, ...cleanEnv } = process.env;

  const runner = runtime.runner ?? { executable: process.execPath, args: [] };
  const result = runtime.merge ? { status: 0, error: undefined } : spawnSync(
    runner.executable,
    [
      ...runner.args,
      "--test",
      `--test-concurrency=${testConcurrency()}`,
      "--experimental-test-coverage",
      ...(runtime.shard ? [`--test-shard=${runtime.shard}`] : []),
      // Scope the report to exactly the files the presence check requires.
      // Passing the enumerated paths rather than a directory glob keeps the two
      // in step by construction, and keeps test files and tooling out of the
      // percentages even when the source root is the repository root.
      ...required.map((file) => `--test-coverage-include=${file}`),
      `--test-coverage-lines=${runtime.shard ? 0 : config.thresholds.lines}`,
      `--test-coverage-branches=${runtime.shard ? 0 : config.thresholds.branches}`,
      `--test-coverage-functions=${runtime.shard ? 0 : config.thresholds.functions}`,
      "--test-reporter=spec",
      "--test-reporter-destination=stdout",
      // A file: URL, not a drive-letter path: the ESM loader resolves custom reporters and rejects bare Windows paths.
      `--test-reporter=${new URL("./coverage-json-reporter.ts", import.meta.url).href}`,
      `--test-reporter-destination=${reportPath}`,
      ...config.tests,
    ],
    {
      cwd: rootDir,
      stdio,
      shell: runner.shell ?? false,
      // Pin the timezone so the measurement is reproducible on any machine.
      // Code that branches on a timestamp's UTC offset takes different paths
      // under a local offset than under UTC, which moves the reported
      // percentage between a contributor's machine and CI. A threshold pinned
      // to one machine's number then fails on the other for reasons unrelated
      // to the change under review.
      env: { ...cleanEnv, TZ: "UTC", ...(runtime.shard ? { NODE_V8_COVERAGE: join(reportRoot, "raw") } : {}) },
    },
  );

  if (result.error) {
    rmSync(reportRoot, { recursive: true, force: true });
    console.error(`coverage-gate: failed to start the test runner: ${result.error.message}`);
    return 1;
  }

  // Surface a runner failure before touching the report at all. A failing
  // suite, an unmet threshold, or a test file that will not load can each leave
  // the JSON output absent or incomplete, and every diagnostic below would then
  // describe a coverage-configuration problem the author does not have —
  // burying the test failure they need to act on.
  if (result.status !== 0) {
    rmSync(reportRoot, { recursive: true, force: true });
    return result.status ?? 1;
  }

  if (runtime.shard) {
    const native = JSON.parse(readFileSync(reportPath, "utf8")) as NativeRecord[];
    const encodedSources = new Map(required.map(file => [
      pathToFileURL(join(rootDir, file)).href,
      file.split("/").map(encodeURIComponent).join("/"),
    ]));
    const raw = readdirSync(join(reportRoot, "raw")).filter(name => name.endsWith(".json")).flatMap(name => {
      const data = JSON.parse(readFileSync(join(reportRoot, "raw", name), "utf8")) as { result: RawScript[] };
      // Relocate the encoded path while retaining each module's original query and fragment.
      return data.result.flatMap(script => {
        const source = script.url.split(/[?#]/, 1)[0]!;
        const encodedSource = encodedSources.get(source);
        return encodedSource === undefined ? [] : [{ ...script, url: encodedSource + script.url.slice(source.length) }];
      });
    });
    // A successful tooling-only shard contributes no required-source hits.
    // Completeness, source presence and thresholds are enforced on the union.
    if (!native.length || !runtime.output) throw new Error("coverage-gate: missing shard report or output");
    const outputDir = resolve(rootDir, runtime.output);
    mkdirSync(outputDir, { recursive: true });
    const files = native.flatMap(record => record.summary.files).map(file => ({ ...file, path: relative(rootDir, file.path).split(sep).join("/") }));
    writeFileSync(join(outputDir, "hits.json"), JSON.stringify({ shard: runtime.shard, node: process.versions.node, digest: coverageDigest(rootDir, required), files, raw }));
    rmSync(reportRoot, { recursive: true, force: true });
    return 0;
  }
  if (runtime.merge) {
    try {
      const summary = mergeCoverageShards(rootDir, runtime.merge, required);
      writeFileSync(reportPath, JSON.stringify([{ summary }]));
      writeFileSync(join(rootDir, "coverage", "merged.json"), JSON.stringify(summary, null, 2));
      for (const [dimension, field] of [["lines", "coveredLinePercent"], ["branches", "coveredBranchPercent"], ["functions", "coveredFunctionPercent"]] as const) {
        const actual = summary.totals[field];
        console.log(`Merged coverage ${dimension}: ${actual}% (required ${config.thresholds[dimension]}%)`);
        if (actual < config.thresholds[dimension]) {
          const uncovered = summary.files.flatMap(file => file.branches.filter(branch => branch.count === 0)
            .map(branch => `  - uncovered branch at ${relative(rootDir, file.path).split(sep).join("/")}:${branch.line}`));
          throw new Error([`coverage-gate: merged ${dimension} below threshold`, ...uncovered].join("\n"));
        }
      }
    } catch (error) {
      console.error(error);
      rmSync(reportRoot, { recursive: true, force: true });
      return 1;
    }
  }

  /**
   * Compare real paths on both sides of the native JSON report; never trim or split paths.
   */
  const reported = new Set<string>();
  try {
    const reports = JSON.parse(readFileSync(reportPath, "utf8")) as {summary: {files: {path: string}[]}}[];
    if (!reports.length) throw new Error("missing report");
    for (const report of reports) for (const file of report.summary.files) reported.add(realpathSync(file.path));
  } catch {
    console.error(`coverage-gate: no coverage report was written to ${JSON.stringify(relative(rootDir, reportRoot))}, or its JSON file paths could not be resolved.`);
    return 1;
  } finally {
    rmSync(reportRoot, { recursive: true, force: true });
  }

  const missing = required.filter((file) => !reported.has(realpathSync(join(rootDir, file))));

  if (missing.length > 0) {
    console.error(
      [
        "",
        `coverage-gate: ${missing.length} source file(s) never loaded during the run and were`,
        "omitted from the coverage report, so the reported percentages exclude them entirely:",
        ...missing.map((file) => `  - ${file}`),
        "",
        "Import each file from a test (or exercise it through the CLI entrypoint under test).",
        "A file that is genuinely type-only belongs in `coverageGate.ignore` in package.json.",
        "",
      ].join("\n"),
    );
    return 1;
  }

  console.log(`\ncoverage-gate: ${required.length} source file(s) reported, thresholds met.`);
  return 0;
}

// ---------------------------------------------------------------------------
// Script entry point — run the gate when executed directly, not when imported.
// ---------------------------------------------------------------------------

const repoRoot = resolve(import.meta.dirname, "..");

/** Native records retain hit arrays as well as the original percentages. */
interface NativeRecord { summary: NativeSummary }
interface NativeSummary {
  files: { path: string; branches: { line: number; count: number }[]; [key: string]: unknown }[];
  totals: { coveredLinePercent: number; coveredBranchPercent: number; coveredFunctionPercent: number };
}
/** Offset ranges preserve distinct branches and functions defined on the same line. */
interface RawScript { url: string; [key: string]: unknown }

/** Reuse this Node version's own offset-aware union and source mapping, before percentages. */
export function mergeCoverageShards(rootDir: string, paths: readonly string[], required: readonly string[]): NativeSummary {
  const scratch = mkdtempSync(join(rootDir, "coverage", "merge-"));
  try {
    const shards = paths.map(path => JSON.parse(readFileSync(resolve(rootDir, path), "utf8")) as { shard: string; node: string; digest: string; raw: RawScript[] });
    const total = Number(shards[0]?.shard.split("/")[1]);
    if (!Number.isInteger(total) || total < 1 || shards.length !== total) throw new Error("coverage-gate: missing shards");
    const ordinals = new Set(shards.map(shard => shard.shard));
    for (let i = 1; i <= total; i++) if (!ordinals.has(`${i}/${total}`)) throw new Error("coverage-gate: duplicate or missing shard");
    for (const [index, shard] of shards.entries()) {
      if (shard.digest !== coverageDigest(rootDir, required)) throw new Error("coverage-gate: source mismatch");
      if (shard.node.split(".")[0] !== process.versions.node.split(".")[0]) throw new Error("coverage-gate: runtime mismatch");
      const result = shard.raw.map(script => {
        const encodedSource = script.url.split(/[?#]/, 1)[0]!;
        const source = decodeURIComponent(encodedSource);
        if (!required.includes(source)) throw new Error("coverage-gate: unexpected source in shard");
        return { ...script, url: pathToFileURL(join(rootDir, source)).href + script.url.slice(encodedSource.length) };
      });
      writeFileSync(join(scratch, `coverage-${index}-1000000000000-0.json`), JSON.stringify({ result }));
    }
    // Native summaries contain a record for every source line and can exceed
    // the child process's stdout buffer. Keep them with the merge scratch data.
    const summaryPath = join(scratch, "summary.json");
    const program = `
      const {writeFileSync} = require('node:fs');
      const {TestCoverage} = require('internal/test_runner/coverage');
      const [scratch, cwd, required, summaryPath] = process.argv.slice(1);
      const coverageIncludeGlobs = JSON.parse(required);
      const coverage = TestCoverage.length === 3
        ? new TestCoverage(scratch, undefined, {cwd, coverageIncludeGlobs, coverageExcludeGlobs: []})
        : new TestCoverage(scratch, undefined, cwd, [], coverageIncludeGlobs, false, {});
      writeFileSync(summaryPath, JSON.stringify(coverage.summary()));
    `;
    const result = spawnSync(process.execPath, ["--expose-internals", "-e", program, scratch, rootDir, JSON.stringify(required), summaryPath], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`coverage-gate: native merge failed: ${result.stderr}`);
    return JSON.parse(readFileSync(summaryPath, "utf8")) as NativeSummary;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Runs the coverage gate when the module is the process's main script, then
 * exits with the gate's code. When the module is imported (e.g. from the test
 * suite or stdin), the entry-point guard is false and the function returns without
 * calling `process.exit`, so tests can import and exercise every other path
 * without the module terminating the test process.
 *
 * The `rootDir` parameter defaults to the script's own parent directory (the
 * package root). Tests pass a fixture directory and mock `process.exit` so the
 * true branch — which is unreachable when the module is imported — is exercised
 * without killing the test runner.
 *
 * @param rootDir - Absolute path to the package root to gate. Defaults to the
 *   script's own parent directory.
 */
export function runScriptEntry(rootDir: string = repoRoot): void {
  if (isMainInvocation(process.argv, import.meta.url)) {
    const args = process.argv.slice(2);
    const merge = args.indexOf("--merge"), shard = args.indexOf("--shard"), output = args.indexOf("--output");
    for (const [flag, index] of [["--shard", shard], ["--output", output]] as const) {
      if (index >= 0 && (!args[index + 1] || args[index + 1]!.startsWith("--"))) throw new Error(`coverage-gate: ${flag} requires a value`);
    }
    if (shard >= 0 && output < 0) throw new Error("coverage-gate: --shard requires --output with a value");
    process.exit(runCoverageGate(rootDir, "inherit", {
      ...(merge >= 0 ? { merge: args.slice(merge + 1) } : {}),
      ...(shard >= 0 ? { shard: args[shard + 1], output: args[output + 1] } : {}),
    }));
  }
}

runScriptEntry();

/** Bind portable hits to the exact source bytes and thresholds of this checkout. */
function coverageDigest(root: string, sources: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(sources.map(file => [file, readFileSync(join(root,file),"utf8")])) + readFileSync(join(root,"package.json"),"utf8")).digest("hex");
}
