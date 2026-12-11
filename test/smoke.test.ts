import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import test, { before, type TestContext } from "node:test";

import extension, {
  demoProfile,
  pmExpectedError,
  isPmCliExpectedError,
  resolveSdkTarget,
  resolveVersion,
  runPm,
  blueprint,
  derivedCapabilities,
  manifestMirror,
  synthesizedManifest,
  readRootJson,
} from "../index.ts";

import {
  createExtensionTestHarness,
  assertExtensionManifestMatchesBlueprint,
  assertExtensionBlueprint,
  assertProjectProfile,
  type ExtensionTestHarness,
} from "@unbrained/pm-cli/sdk/testing";

import {
  lintExtensionBlueprint,
  deriveExtensionCapabilities,
  collectUsedExtensionCapabilities,
  describeExtensionBlueprint,
  describeProjectProfile,
  lintProjectProfile,
} from "@unbrained/pm-cli/sdk/authoring";

import type {
  AfterCommandHookContext,
  BeforeCommandHookContext,
  ItemDocument,
  ItemMetadata,
  OnIndexHookContext,
  OnReadHookContext,
  OnWriteHookContext,
  PreflightOverrideContext,
  PmSettings,
  RendererOverrideContext,
  SearchProviderQueryContext,
} from "@unbrained/pm-cli/sdk";

/**
 * Stand-in for the host-supplied `PmSettings` carried on search-provider and
 * vector-store-adapter contexts.
 *
 * `PmSettings` is the ~23-field nested workspace-configuration record the host
 * reads from `settings.json`. The SDK exports it as a type only — there is no
 * public factory or test fixture — so a fully-formed literal would be ~60 lines
 * that break on every settings addition upstream.
 *
 * Neither the provider nor the adapter under test reads any settings field, so
 * the single cast is confined to this fixture rather than smuggled into each
 * call site with `as never`. That distinction matters: a per-call-site cast also
 * disables checking of the fields the code *does* read, which is precisely how
 * the vector-store adapter previously drifted to a fabricated `{id, text}` /
 * `{query}` contract while still compiling. Every contract field these
 * operations actually consume — `documents`, `query`, `points`, `vector`,
 * `ids`, `limit` — stays fully type-checked.
 */
const HOST_SETTINGS = {} as PmSettings;

/**
 * Build the minimal {@link ItemDocument} the prefix search provider consumes.
 *
 * The provider reads only `metadata.id`, but `ItemMetadata` is the full item
 * record (title, type, status, timestamps, and the rest). As with
 * {@link HOST_SETTINGS}, the cast is isolated here rather than applied to the
 * whole context at the call site — so `documents`, `query`, `tokens` and the
 * other {@link SearchProviderQueryContext} fields stay contract-checked.
 */
const itemDocument = (id: string): ItemDocument => ({
  metadata: { id } as ItemMetadata,
  body: "",
});

/** Manifest capabilities this reference extension declares, granted to the SDK host harness. */
const CAPABILITIES = [
  "commands", "renderers", "hooks", "schema", "importers",
  "search", "parser", "preflight", "services",
] as const;

const MANIFEST = JSON.parse(
  readFileSync(new URL("../manifest.json", import.meta.url), "utf-8"),
) as { version: string; capabilities: string[] };

// ---------------------------------------------------------------------------
// Harness fixture — activate through the SDK's real host engine, not a stub.
// A stub accepts whatever the extension registers; the real harness enforces
// the same manifest-capability governance the CLI does, so a registration
// this package is not entitled to fails here instead of at install time.
// ---------------------------------------------------------------------------

let harness: ExtensionTestHarness;

// Built in `before` rather than inside the activation test: every later test
// reads `harness`, so assigning it from within a test would make the whole
// suite depend on execution order and fail with "Cannot read properties of
// undefined" if that one test failed or the runner used concurrency.
before(async () => {
  harness = await createExtensionTestHarness(extension, {
    name: "pm-ts-starter",
    capabilities: CAPABILITIES,
  });
});

test("extension activates cleanly through the real SDK harness", () => {
  assert.deepEqual(harness.activation.failed, [], "activation must not fail");
});

// ---------------------------------------------------------------------------
// Module shape + version alignment
// ---------------------------------------------------------------------------

test("extension module has required shape", () => {
  assert.ok(extension, "module should export a default value");
  assert.strictEqual(typeof extension, "object", "extension should be an object");
  assert.ok("activate" in extension, "extension should have an activate method");
  assert.strictEqual(typeof extension.activate, "function", "activate should be a function");
  // composeExtensionPackage sets manifest on the module
  assert.ok("manifest" in extension, "extension should have a manifest mirror");
  assert.strictEqual(extension.manifest?.name, "pm-ts-starter");
});

test("package, manifest, and runtime versions stay aligned", () => {
  const packageVersion = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
  ).version;
  assert.strictEqual(MANIFEST.version, packageVersion);
  assert.strictEqual(synthesizedManifest.version, packageVersion);
  assert.strictEqual(manifestMirror.version, packageVersion);
});

// ---------------------------------------------------------------------------
// Blueprint lint + capability reconciliation
// ---------------------------------------------------------------------------

test("blueprint passes lintExtensionBlueprint with no error-severity findings", () => {
  const result = lintExtensionBlueprint(blueprint, {
    declaredCapabilities: MANIFEST.capabilities,
  });
  assert.ok(result.ok, `blueprint lint must pass: ${JSON.stringify(result.findings)}`);
  const errors = result.findings.filter((f) => f.severity === "error");
  assert.deepEqual(errors, [], "no error-severity findings");
});

test("assertExtensionBlueprint does not throw for a clean blueprint", () => {
  // This is the throwing CI guard — if it doesn't throw, the blueprint is clean.
  const result = assertExtensionBlueprint(blueprint, {
    declaredCapabilities: MANIFEST.capabilities,
  });
  assert.ok(result.ok);
});

test("deriveExtensionCapabilities returns all 9 capabilities", () => {
  const caps = deriveExtensionCapabilities(blueprint);
  assert.deepStrictEqual(caps.sort(), [...CAPABILITIES].sort());
});

test("manifest capabilities match the blueprint (assertExtensionManifestMatchesBlueprint)", () => {
  // This strictly asserts no drift in either direction.
  const match = assertExtensionManifestMatchesBlueprint(
    { capabilities: MANIFEST.capabilities },
    blueprint,
  );
  assert.deepEqual(match.missing, [], "no missing capabilities");
  assert.deepEqual(match.unused, [], "no unused capabilities");
});

test("collectUsedExtensionCapabilities agrees with deriveExtensionCapabilities", () => {
  // reconcileExtensionCapabilityUsage is the runtime counterpart; we verify
  // the static derivation matches the runtime collection from the activation.
  const used = collectUsedExtensionCapabilities(harness.activation);
  assert.deepStrictEqual(
    [...used].sort(),
    derivedCapabilities.slice().sort(),
    "static derivation must match runtime collection",
  );
});

test("describeExtensionBlueprint produces a non-empty surface summary", () => {
  const summary = describeExtensionBlueprint(blueprint);
  assert.ok(summary.capabilities.length > 0, "should have capabilities");
  assert.ok(summary.commands.length > 0, "should have commands");
  assert.ok(summary.hooks.length > 0, "should have hooks");
});

// ---------------------------------------------------------------------------
// Per-capability registration assertions (assertRegistered*)
// ---------------------------------------------------------------------------

test("registers every command via assertRegisteredCommandContract", () => {
  const expectedCommands = [
    "hello",
    "ts-starter info",
    "ts-starter plan-demo",
    "ts-starter context-demo",
    "ts-starter search-demo",
    "ts-starter history-compact-demo",
    "ts-starter setup",
  ];
  for (const cmd of expectedCommands) {
    harness.assertCommandContract({ command: cmd });
  }
});

test("registers a command override for 'list' via assertRegisteredCommandOverride", () => {
  harness.assertCommandOverride({ command: "list" });
});

test("registers flags for 'list' via assertRegisteredFlags", () => {
  harness.assertFlags({ targetCommand: "list", flags: ["--ts-starter-tag"] });
});

test("registers item field 'ts_starter_ref' via assertRegisteredItemField", () => {
  harness.assertItemField({ field: "ts_starter_ref", type: "string" });
});

test("registers item type 'Spike' via assertRegisteredItemType", () => {
  harness.assertItemType({ itemType: "Spike" });
});

test("registers migration 'ts-starter-noop' via assertRegisteredMigration", () => {
  harness.assertMigration({ migration: "ts-starter-noop" });
});

test("registers project profile 'ts_starter_demo' via assertRegisteredProfile", () => {
  harness.assertProfile({ profile: demoProfile.name });
});

test("registers all five hook kinds via assertRegisteredHook", () => {
  harness.assertHook({ kind: "before_command" });
  harness.assertHook({ kind: "after_command" });
  harness.assertHook({ kind: "on_write" });
  harness.assertHook({ kind: "on_read" });
  harness.assertHook({ kind: "on_index" });
});

test("registers importer 'ts-starter-demo' via assertRegisteredImporter", () => {
  harness.assertImporter({ importer: "ts-starter-demo" });
});

test("registers exporter 'ts-starter-demo' via assertRegisteredExporter", () => {
  harness.assertExporter({ exporter: "ts-starter-demo" });
});

test("registers renderer override for 'json' via assertRegisteredRendererOverride", () => {
  harness.assertRendererOverride({ format: "json" });
});

test("registers search provider 'ts-starter-prefix' via assertRegisteredSearchProvider", () => {
  harness.assertSearchProvider({ provider: "ts-starter-prefix" });
});

test("registers vector store adapter 'ts-starter-memory' via assertRegisteredVectorStoreAdapter", () => {
  harness.assertVectorStoreAdapter({ adapter: "ts-starter-memory" });
});

test("registers parser override for 'list' via assertRegisteredParserOverride", () => {
  harness.assertParserOverride({ command: "list" });
});

test("registers preflight override via assertRegisteredPreflightOverride", () => {
  harness.assertPreflightOverride();
});

test("registers service override for 'output_format' via assertRegisteredServiceOverride", () => {
  harness.assertServiceOverride({ service: "output_format" });
});

test("assertExtensionCapabilityUsage: no declared-but-unused capabilities", () => {
  const usage = harness.assertCapabilityUsage({
    declared: CAPABILITIES,
    extensionName: "pm-ts-starter",
  });
  assert.deepEqual(usage.unused, [], "no unused capabilities");
});

// ---------------------------------------------------------------------------
// Per-capability invocation tests (runRegistered*ForTest)
// ---------------------------------------------------------------------------

/**
 * Read the `greeting` field out of a `hello` command result.
 *
 * Command handlers return a bare object, not a string — the CLI silently
 * no-ops `api.registerRenderer` for command stdout (pm-cli#560), so handlers
 * must hand back structured data. Stringifying the result yields
 * "[object Object]", which makes a `assert.match` pass or fail for the wrong
 * reason, so pull the field out explicitly instead.
 */
function greetingOf(result: unknown): string {
  assert.ok(
    result !== null && typeof result === "object" && "greeting" in result,
    "hello must return an object carrying a greeting field",
  );
  const { greeting } = result as { greeting: unknown };
  assert.equal(typeof greeting, "string", "greeting must be a string");
  return greeting as string;
}

test("hello command resolves name from --name, positional, and default", async () => {
  // --name flag wins
  let result = await harness.runCommand({ command: "hello", options: { name: "Flag" }, args: ["Ignored"] });
  assert.match(greetingOf(result.result), /Flag/);

  // positional fallback
  result = await harness.runCommand({ command: "hello", options: {}, args: ["Positional"] });
  assert.match(greetingOf(result.result), /Positional/);

  // default
  result = await harness.runCommand({ command: "hello", options: {}, args: [] });
  assert.match(greetingOf(result.result), /pm-cli/);

  // loud
  result = await harness.runCommand({ command: "hello", options: { loud: true }, args: [] });
  const greeting = greetingOf(result.result);
  assert.equal(greeting, greeting.toUpperCase(), "loud should uppercase");
});

test("hello throws a typed expected error for an empty name", async () => {
  await assert.rejects(
    () => harness.runCommand({ command: "hello", options: { name: "   " }, args: [] }),
    (err: unknown) => isPmCliExpectedError(err) && /empty/.test((err as Error).message),
  );
});

test("search-demo throws a typed expected error when no query is given", async () => {
  await assert.rejects(
    () => harness.runCommand({ command: "ts-starter search-demo", options: {}, args: [] }),
    (err: unknown) => isPmCliExpectedError(err) && /query/.test((err as Error).message),
  );
});

test("setup command is non-interactive without --interactive and safe without a TTY", async () => {
  const result = await harness.runCommand({ command: "ts-starter setup", options: {}, args: [] });
  const payload = result.result as { interactive_requested: boolean; interactive_run: boolean; capabilities: unknown[] };
  assert.strictEqual(payload.interactive_requested, false);
  assert.strictEqual(payload.interactive_run, false);
  assert.ok(Array.isArray(payload.capabilities));

  const resultInteractive = await harness.runCommand({
    command: "ts-starter setup",
    options: { interactive: true },
    args: [],
  });
  const payloadInteractive = resultInteractive.result as { interactive_requested: boolean; interactive_run: boolean };
  assert.strictEqual(payloadInteractive.interactive_requested, true);
  assert.strictEqual(payloadInteractive.interactive_run, false);
});

test("search provider filters ctx.documents and returns SearchProviderHit shape", async () => {
  const result = await harness.runSearchProvider({
    provider: "ts-starter-prefix",
    operation: "query",
    context: {
      query: "keep-",
      mode: "keyword",
      tokens: ["keep-"],
      options: {},
      settings: HOST_SETTINGS,
      documents: [itemDocument("keep-1"), itemDocument("drop-1"), itemDocument("keep-2")],
    },
  });

  const hits: Array<{ id: string; score: number }> = Array.isArray(result)
    ? result
    : ((result as { hits?: Array<{ id: string; score: number }> })?.hits ?? []);
  assert.deepEqual(hits.map((hit) => hit.id), ["keep-1", "keep-2"]);
  assert.ok(hits.every((hit) => typeof hit.score === "number"), "every hit needs a numeric score");
});

test("vector store adapter upsert + query + delete round-trip", async () => {
  // The host embeds: `upsert` receives points that already carry `vector`, and
  // `query` receives a pre-embedded `vector` — never raw text. These contexts
  // are therefore passed uncast, so any drift between the adapter and the real
  // VectorStore*Context contracts fails the build instead of silently passing.
  const upserted = await harness.runVectorStoreAdapter({
    adapter: "ts-starter-memory",
    operation: "upsert",
    context: {
      points: [
        { id: "vec-1", vector: [1, 0, 0], payload: { title: "hello world" } },
        { id: "vec-2", vector: [0, 1, 0] },
      ],
      settings: HOST_SETTINGS,
    },
  });
  assert.deepStrictEqual(upserted, { upserted: 2 });

  const hits = await harness.runVectorStoreAdapter({
    adapter: "ts-starter-memory",
    operation: "query",
    context: { vector: [1, 0, 0], limit: 5, settings: HOST_SETTINGS },
  });
  assert.strictEqual(hits[0]?.id, "vec-1", "nearest neighbour of [1,0,0] is vec-1");
  assert.strictEqual(hits[0]?.score, 1);
  assert.deepStrictEqual(hits[0]?.payload, { title: "hello world" });
  assert.strictEqual(hits.length, 2, "limit of 5 returns both stored points");

  // `limit` must be honoured, not ignored.
  const limited = await harness.runVectorStoreAdapter({
    adapter: "ts-starter-memory",
    operation: "query",
    context: { vector: [1, 0, 0], limit: 1, settings: HOST_SETTINGS },
  });
  assert.strictEqual(limited.length, 1);

  const deleted = await harness.runVectorStoreAdapter({
    adapter: "ts-starter-memory",
    operation: "delete",
    context: { ids: ["vec-1", "missing-id"], settings: HOST_SETTINGS },
  });
  assert.deepStrictEqual(deleted, { deleted: 1 }, "only ids actually present count as deleted");

  const afterDelete = await harness.runVectorStoreAdapter({
    adapter: "ts-starter-memory",
    operation: "query",
    context: { vector: [1, 0, 0], limit: 5, settings: HOST_SETTINGS },
  });
  assert.deepStrictEqual(afterDelete.map((hit) => hit.id), ["vec-2"]);
});

test("exporter returns ts_starter marker", async () => {
  const result = await harness.runExporter({ exporter: "ts-starter-demo" });
  const payload = result.result as { ts_starter?: boolean };
  assert.ok(payload.ts_starter, "exporter should return ts_starter marker");
});

test("importer returns imported: 0", async () => {
  const result = await harness.runImporter({ importer: "ts-starter-demo" });
  const payload = result.result as { imported?: number };
  assert.strictEqual(payload.imported, 0);
});

test("renderer override reshapes ts_starter payload and passes through others", async () => {
  // Our payload on a command we own → reshaped
  const ours = await harness.runRendererOverride({
    format: "json",
    command: "ts-starter-demo export",
    result: { ts_starter: true, exported: 0 },
  });
  assert.ok(ours.overridden, "renderer should handle our payload");
  assert.match(String(ours.rendered), /pm-ts-starter/);

  // Non-our payload → not handled (falls through to native)
  const other = await harness.runRendererOverride({
    format: "json",
    command: "list",
    result: { other: true },
  });
  assert.ok(!other.overridden, "renderer should NOT handle unrelated payloads");
});

test("renderer override declares non-empty ownership so it cannot claim every command", () => {
  const registered = harness.assertRendererOverride({ format: "json" });

  // An override registered without ownership is treated by the host as owning
  // every command, which is what makes an unscoped renderer able to replace all
  // --json output. Assert the declaration exists rather than trusting the
  // callback's internal guard.
  // Asserted as an exact set, not a prefix pattern. A prefix check would let
  // the extension quietly widen its claim to any ts-starter path later, which
  // is the drift this ownership declaration exists to prevent. The set is one
  // command because demoExporter is the only handler emitting a ts_starter
  // payload; demoImporter returns { imported: 0 } and listCommandOverride
  // passes ctx.result through untouched.
  assert.deepStrictEqual(registered.commands, ["ts-starter-demo export"]);
  assert.strictEqual(typeof registered.resultDiscriminator, "function");
});

test("renderer resultDiscriminator accepts only this extension's payload shape", () => {
  const { resultDiscriminator } = harness.assertRendererOverride({ format: "json" });
  assert.ok(resultDiscriminator, "renderer must declare a result discriminator");

  assert.strictEqual(resultDiscriminator({ ts_starter: true }), true);
  assert.strictEqual(resultDiscriminator({ other: true }), false, "foreign object");
  assert.strictEqual(resultDiscriminator(null), false, "null is typeof object");
  assert.strictEqual(resultDiscriminator("ts_starter"), false, "non-object");
});

test("renderer callback still declines a foreign payload when invoked directly", () => {
  // The host filters on resultDiscriminator before calling run, so this arm is
  // unreachable through runRendererOverride. Exercise it directly: the callback
  // must stay correct on its own, because returning a rendered string for a
  // payload that is not ours is exactly how a renderer override corrupts
  // unrelated command output.
  const { run } = harness.assertRendererOverride({ format: "json" });

  assert.strictEqual(run({ result: { other: true } } as RendererOverrideContext), null);
  assert.match(
    String(run({ result: { ts_starter: true, exported: 0 } } as RendererOverrideContext)),
    /pm-ts-starter/,
  );
});

test("renderer override declines a command it does not own even for our own payload", async () => {
  // Ownership is enforced by the host ahead of the callback, so a payload this
  // extension would otherwise reshape must still fall through on a foreign
  // command. This is the property that keeps sibling extensions from
  // colliding on the shared json renderer surface.
  const foreign = await harness.runRendererOverride({
    format: "json",
    command: "context-pack",
    result: { ts_starter: true, exported: 0 },
  });
  assert.ok(!foreign.overridden, "renderer must not run on an unowned command");
});

test("parser override for 'list' returns empty delta (pass-through)", async () => {
  const result = await harness.runParserOverride({
    command: "list",
    args: ["--json"],
    options: {},
    global: { json: true, quiet: true, noPager: true },
    pm_root: "",
  });
  assert.ok(result.overridden, "parser override should fire");
});

/**
 * Runs the pass-through preflight override with a fully-formed decision and
 * returns whether the override fired, so the plain and verbose suites assert
 * the identical contract.
 *
 * @returns Whether the preflight override reported itself as handled.
 */
async function runPassThroughPreflightOverride(): Promise<boolean> {
  // PreflightOverrideContext extends CommandHandlerContext, so `command`,
  // `args`, `options`, `global` and `pm_root` are all required — omitting
  // `command` fails deep inside the runner with an opaque "Cannot read
  // properties of undefined (reading 'trim')" rather than a named-field error.
  // Pass a fully-formed context rather than casting.
  const result = await harness.runPreflightOverride({
    command: "list",
    args: [],
    options: {},
    global: {},
    pm_root: ".",
    decision: {
      enforce_item_format_gate: true,
      run_preflight_item_format_sync: false,
      run_extension_migrations: true,
      enforce_mandatory_migration_gate: false,
    },
  });
  return result.overridden;
}

test("preflight override returns pass-through decision", async () => {
  assert.ok(await runPassThroughPreflightOverride(), "preflight override should fire");
});

test("service override for 'output_format' declines and leaves the host envelope untouched", async () => {
  // The host decides an override "claimed" the payload by reference identity:
  // returning `ctx.payload` itself reads as declining and yields `handled: false`
  // (unbraind/pm-cli#741), so the host falls through to its native formatter and
  // the printed output is the real command payload — not the internal
  // `{global, format, options, result}` envelope.
  //
  // The override under test is a reference demonstration that contributes
  // nothing to output formatting, so it MUST decline. Asserting against the
  // real registered override (runRegisteredServiceOverrideForTest via the SDK
  // harness) — not a hand-rolled `api` double — is what guards this: a double
  // would assert against itself and silently re-ship the bug, which is how the
  // prior "claims the payload" test passed while every `pm` command broke.
  const envelope = { global: { json: true }, format: "json", options: {}, result: { items: [] } };
  const result = await harness.runServiceOverride({
    service: "output_format",
    payload: envelope,
  });
  assert.strictEqual(result.handled, false, "override must decline, not claim, the output_format payload");
  assert.deepStrictEqual(result.result, envelope, "decline must leave the host envelope untouched");
});

test("command override for 'list' returns result unchanged", async () => {
  const result = await harness.runCommandOverride({
    command: "list",
    args: [],
    options: {},
    pm_root: ".",
    result: { items: [] },
  });
  assert.ok(result.overridden, "command override should fire");
  assert.deepStrictEqual(result.result, { items: [] });
});

test("migration 'ts-starter-noop' runs without error", async () => {
  // The no-op migration returns undefined (no explicit return), so there is no
  // return value worth asserting; what matters is that the runner resolves
  // rather than rejects.
  await assert.doesNotReject(() => harness.runMigration({ migration: "ts-starter-noop" }));
});

// ---------------------------------------------------------------------------
// Project profile validation
// ---------------------------------------------------------------------------

test("demo profile passes assertProjectProfile with no error-severity findings", () => {
  const report = assertProjectProfile(demoProfile);
  assert.ok(report.ok, `profile lint must pass: ${JSON.stringify(report.findings)}`);
  const errors = report.findings.filter((f) => f.severity === "error");
  assert.deepEqual(errors, [], "no error-severity profile findings");
});

test("describeProjectProfile produces a non-empty description", () => {
  const desc = describeProjectProfile(demoProfile);
  assert.ok(desc.name, "should have a name");
  assert.ok(desc.title, "should have a title");
});

test("lintProjectProfile on the demo profile produces no errors", () => {
  const report = lintProjectProfile(demoProfile);
  assert.ok(report.ok, `profile lint must pass: ${JSON.stringify(report.findings)}`);
});

// ---------------------------------------------------------------------------
// pmExpectedError helper tests
// ---------------------------------------------------------------------------

test("pmExpectedError builds a PmCliExpectedError-shaped error", () => {
  const err = pmExpectedError("demo failure", {
    exitCode: 3,
    context: { feature: "plan", why: "no plan found", hint: "run `pm plan create` first" },
  });
  assert.strictEqual(err.name, "PmCliError");
  assert.strictEqual(err.exitCode, 3);
  assert.strictEqual(err.message, "demo failure");
  assert.strictEqual(err.context.code, "plan");
  assert.strictEqual(err.context.why, "no plan found");
  assert.deepStrictEqual(err.context.nextSteps, ["run `pm plan create` first"]);
  assert.ok(err.context.recovery);
  assert.strictEqual(err.context.recovery?.attempted_command, "plan");
  assert.ok(isPmCliExpectedError(err), "isPmCliExpectedError should recognise the built error");
  assert.ok(!isPmCliExpectedError(new Error("plain")), "plain errors should not match");
});

// ---------------------------------------------------------------------------
// pm read buffer overrun test
// ---------------------------------------------------------------------------

test("runPm names a read-buffer overrun instead of failing silently", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-ts-starter-buffer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pmRoot = join(dir, ".agents", "pm");
  try {
    execFileSync("pm", ["init", "--workspace", dir, "--defaults", "--author", "test"], { cwd: dir, stdio: "ignore" });
    execFileSync("pm", ["create", "--pm-path", pmRoot, "--type", "Issue", "--title", "Buffer probe item", "--author", "test"], { cwd: dir, stdio: "ignore" });
  } catch {
    t.skip("pm CLI unavailable");
    return;
  }

  const originalCap = process.env.PM_JSON_MAX_BUFFER;
  process.env.PM_JSON_MAX_BUFFER = "64";
  try {
    // `list --all` rather than the deprecated `list-all` alias: newer pm CLI
    // releases print a deprecation warning on stderr for the alias, and runPm
    // surfaces non-empty stderr verbatim, which would mask the read-buffer
    // overrun this test exists to observe.
    const run = runPm(pmRoot, ["list", "--all", "--json"]);
    assert.strictEqual(run.ok, false, "an overrun must not report success");
    assert.match(
      run.stderr,
      /read buffer/,
      `overrun must be named, not silent; saw: ${run.stderr || "(empty stderr)"}`,
    );
  } finally {
    if (originalCap === undefined) delete process.env.PM_JSON_MAX_BUFFER;
    else process.env.PM_JSON_MAX_BUFFER = originalCap;
  }
});
// ---------------------------------------------------------------------------
// Root-file resolution must work from both module layouts: as source at the
// package root, and compiled into dist/ one level below it. Getting the order
// wrong is silent — the wrong package.json parses fine and only the values are
// wrong — so both layouts are asserted against a synthetic tree rather than
// against this repository, whose own parent happens to have no package.json.
// ---------------------------------------------------------------------------

test("readRootJson prefers the package's own directory over an enclosing package", () => {
  const enclosing = mkdtempSync(join(tmpdir(), "pm-ts-starter-root-"));
  const pkgRoot = join(enclosing, "pkg");
  mkdirSync(join(pkgRoot, "dist"), { recursive: true });
  writeFileSync(join(enclosing, "package.json"), JSON.stringify({ name: "enclosing" }));
  writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ name: "the-package" }));

  const fromSource = readRootJson("package.json", pkgRoot) as { name?: string } | undefined;
  assert.strictEqual(
    fromSource?.name,
    "the-package",
    "running as source, the module must read its own package.json, not the one enclosing the checkout",
  );

  const fromDist = readRootJson("package.json", join(pkgRoot, "dist")) as { name?: string } | undefined;
  assert.strictEqual(
    fromDist?.name,
    "the-package",
    "published in dist/, the module must still find the package root one level up",
  );
});

test("readRootJson does not fall through to the parent when its own file is malformed", () => {
  // A corrupt file at the package root must not be answered with the enclosing
  // package's data: that is the same silent-wrong-package failure the candidate
  // order prevents, reached by a different route.
  const enclosing = mkdtempSync(join(tmpdir(), "pm-ts-starter-corrupt-"));
  const pkgRoot = join(enclosing, "pkg");
  mkdirSync(pkgRoot, { recursive: true });
  writeFileSync(join(enclosing, "package.json"), JSON.stringify({ name: "enclosing" }));
  writeFileSync(join(pkgRoot, "package.json"), "{ this is not json");

  assert.strictEqual(readRootJson("package.json", pkgRoot), undefined);
});

test("readRootJson returns undefined when neither candidate is readable", () => {
  const empty = mkdtempSync(join(tmpdir(), "pm-ts-starter-noroot-"));
  assert.strictEqual(readRootJson("package.json", join(empty, "nested", "deeper")), undefined);
});

// ---------------------------------------------------------------------------
// pmExpectedError cause attachment
// ---------------------------------------------------------------------------

test("pmExpectedError attaches a cause when one is provided", () => {
  const cause = new Error("underlying problem");
  const err = pmExpectedError("wrapper message", { exitCode: 1, cause });
  assert.strictEqual(
    (err as Error & { cause?: unknown }).cause,
    cause,
    "the cause should be attached non-enumerably",
  );
});

// ---------------------------------------------------------------------------
// runPm non-ENOBUFS error (pm not on PATH)
// ---------------------------------------------------------------------------

test("runPm names a spawn failure when pm is not on PATH", () => {
  const savedPath = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    const run = runPm(".", ["list"]);
    assert.strictEqual(run.ok, false, "a missing pm binary must not report success");
    assert.match(run.stderr, /pm read failed/, `overrun must be named, not silent; saw: ${run.stderr}`);
  } finally {
    process.env.PATH = savedPath;
  }
});

// ---------------------------------------------------------------------------
// Demo command bodies + pmJson failure / parse-error / success paths
//
// pmJson is private, so it is exercised through the demo commands that call it.
// Each demo command shells out to `pm`; a non-existent pm root makes pm exit
// non-zero, which exercises the `!run.ok` arm. A fake `pm` that prints non-JSON
// and exits 0 exercises the JSON.parse catch arm. A real pm workspace exercises
// the success arm.
// ---------------------------------------------------------------------------

test("info command returns extension metadata", async () => {
  const result = await harness.runCommand({ command: "ts-starter info", options: {}, args: [] });
  const info = result.result as { name: string; version: string; sdk_target: string; capabilities: unknown[] };
  assert.strictEqual(info.name, "pm-ts-starter");
  assert.ok(typeof info.version === "string");
  assert.ok(typeof info.sdk_target === "string");
  assert.ok(Array.isArray(info.capabilities));
});

test("plan-demo requires an id before attempting a workspace read", async () => {
  for (const [options, args] of [[{}, []], [{ id: "   " }, []], [{}, ["\t"]]] as const) {
  await assert.rejects(
    () => harness.runCommand({ command: "ts-starter plan-demo", options, args: [...args], pmRoot: "/nonexistent-pm-root" }),
    (err: unknown) => isPmCliExpectedError(err) && (err as Error).message === "pm-ts-starter: plan-demo requires an --id (or positional plan id) argument.",
  );
  }
});

test("plan-demo with --id throws a typed expected error when pm exits non-zero", async () => {
  await assert.rejects(
    () => harness.runCommand({ command: "ts-starter plan-demo", options: { id: "some-plan" }, args: [], pmRoot: "/nonexistent-pm-root" }),
    (err: unknown) => isPmCliExpectedError(err) && /plan.*demo failed/.test((err as Error).message),
  );
});

test("context-demo non-json throws when pm exits non-zero", async () => {
  await assert.rejects(
    () => harness.runCommand({ command: "ts-starter context-demo", options: { format: "markdown" }, args: [], pmRoot: "/nonexistent-pm-root" }),
    (err: unknown) => isPmCliExpectedError(err) && /context demo failed/.test((err as Error).message),
  );
});

test("context-demo non-json with --depth throws when pm exits non-zero", async () => {
  await assert.rejects(
    () => harness.runCommand({ command: "ts-starter context-demo", options: { format: "markdown", depth: "brief" }, args: [], pmRoot: "/nonexistent-pm-root" }),
    (err: unknown) => isPmCliExpectedError(err) && /context demo failed/.test((err as Error).message),
  );
});

test("context-demo json throws when pm exits non-zero", async () => {
  await assert.rejects(
    () => harness.runCommand({ command: "ts-starter context-demo", options: { format: "json" }, args: [], pmRoot: "/nonexistent-pm-root" }),
    (err: unknown) => isPmCliExpectedError(err) && /context.*demo failed/.test((err as Error).message),
  );
});

test("search-demo with query throws when pm exits non-zero", async () => {
  await assert.rejects(
    () => harness.runCommand({ command: "ts-starter search-demo", options: { query: "test" }, args: [], pmRoot: "/nonexistent-pm-root" }),
    (err: unknown) => isPmCliExpectedError(err) && /search.*demo failed/.test((err as Error).message),
  );
});

test("history-compact-demo throws when no id is given", async () => {
  await assert.rejects(
    () => harness.runCommand({ command: "ts-starter history-compact-demo", options: {}, args: [] }),
    (err: unknown) => isPmCliExpectedError(err) && /--id/.test((err as Error).message),
  );
});

test("history-compact-demo with id throws when pm exits non-zero", async () => {
  await assert.rejects(
    () => harness.runCommand({ command: "ts-starter history-compact-demo", options: { id: "some-task" }, args: [], pmRoot: "/nonexistent-pm-root" }),
    (err: unknown) => isPmCliExpectedError(err) && /history-compact.*demo failed/.test((err as Error).message),
  );
});

/**
 * Creates a minimal pm workspace in a temp directory for integration tests that
 * need pm to exit 0 and return valid JSON. Returns the pm root path.
 */
function createPmWorkspace(dir: string): string | null {
  const pmRoot = join(dir, ".agents", "pm");
  try {
    execFileSync("pm", ["init", "--workspace", dir, "--defaults", "--author", "test"], { cwd: dir, stdio: "ignore" });
  } catch {
    return null;
  }
  return pmRoot;
}

/**
 * Creates a throwaway directory with cleanup registered on the test context
 * and initializes a minimal pm workspace inside it, for integration tests
 * that need pm to succeed.
 *
 * @param t - The test context whose `after` hook removes the directory.
 * @param prefix - The `mkdtemp` prefix for the temp directory.
 * @returns The workspace directory and its pm root, with a null pm root when
 *          the pm CLI is unavailable so the caller can skip.
 */
function setUpPmWorkspace(t: TestContext, prefix: string): { dir: string; pmRoot: string | null } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, pmRoot: createPmWorkspace(dir) };
}

/**
 * Installs a fake `pm` executable as the first `PATH` entry for the duration
 * of the callback, restoring `PATH` afterwards, so pmJson failure arms can be
 * exercised without a real pm.
 *
 * @param dir - Directory receiving the fake executable.
 * @param script - The shell script the fake `pm` runs.
 * @param body - The assertions to run while the fake `pm` shadows the real one.
 */
async function withFakePmOnPath(dir: string, script: string, body: () => Promise<void>): Promise<void> {
  const fakePm = join(dir, "pm");
  writeFileSync(fakePm, script);
  chmodSync(fakePm, 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${dir}:${savedPath}`;
  try {
    await body();
  } finally {
    process.env.PATH = savedPath;
  }
}

test("context-demo json returns parsed JSON when pm succeeds", async (t) => {
  const { dir, pmRoot } = setUpPmWorkspace(t, "pm-ts-starter-ctx-ok-");
  if (!pmRoot) { t.skip("pm CLI unavailable"); return; }

  const result = await harness.runCommand({ command: "ts-starter context-demo", options: { format: "json" }, args: [], pmRoot: dir });
  assert.ok(result.result, "context-demo json must return a truthy result on success");
});

test("context-demo non-json returns stdout when pm succeeds", async (t) => {
  const { dir, pmRoot } = setUpPmWorkspace(t, "pm-ts-starter-ctx-md-");
  if (!pmRoot) { t.skip("pm CLI unavailable"); return; }

  const result = await harness.runCommand({ command: "ts-starter context-demo", options: { format: "markdown" }, args: [], pmRoot: dir });
  const payload = result.result as { format: string; context: string };
  assert.strictEqual(payload.format, "markdown");
  assert.ok(typeof payload.context === "string");
});

test("pmJson throws on non-JSON pm output (exercised via search-demo)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-ts-starter-fakepm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  await withFakePmOnPath(dir, "#!/bin/sh\necho 'this is not json'\n", async () => {
    await assert.rejects(
      () => harness.runCommand({ command: "ts-starter search-demo", options: { query: "test" }, args: [], pmRoot: dir }),
      (err: unknown) => isPmCliExpectedError(err) && /non-JSON/.test((err as Error).message),
    );
  });
});

// ---------------------------------------------------------------------------
// Setup interactive mode — readline requires a TTY-flagged stdin with data.
// ---------------------------------------------------------------------------

/**
 * Replaces `process.stdin` / `process.stdout` with mock streams so the
 * interactive setup wizard can run inside a non-TTY test process.
 *
 * Lines are pushed with a small delay between them: readline consumes all
 * buffered data at once, so pushing every line synchronously makes it emit
 * every `line` event before the second `question` call is awaited — the
 * subsequent lines are lost. Staggering the pushes gives each `question` time
 * to register its listener before the next line arrives.
 *
 * @param input - Lines the mock stdin will emit, one per `question` prompt.
 * @returns A teardown function that restores the original streams.
 */
function mockStdio(input: string[]): () => void {
  const mockStdin = new Readable({ read() {} });
  (mockStdin as { isTTY?: boolean }).isTTY = true;
  if (input.length > 0) mockStdin.push(`${input[0]}\n`);
  for (let i = 1; i < input.length; i++) {
    setTimeout(() => mockStdin.push(`${input[i]}\n`), 50 * i);
  }
  const mockStdout = new Writable({ write(_chunk, _enc, cb) { cb(); } });

  const stdinDesc = Object.getOwnPropertyDescriptor(process, "stdin");
  const stdoutDesc = Object.getOwnPropertyDescriptor(process, "stdout");
  Object.defineProperty(process, "stdin", { value: mockStdin, configurable: true });
  Object.defineProperty(process, "stdout", { value: mockStdout, configurable: true });

  return () => {
    if (stdinDesc) Object.defineProperty(process, "stdin", stdinDesc);
    if (stdoutDesc) Object.defineProperty(process, "stdout", stdoutDesc);
  };
}

/**
 * Runs the interactive setup wizard against mock stdin and returns its result
 * payload, restoring the real stdio afterwards.
 *
 * @param input - Lines the mock stdin will emit, one per `question` prompt.
 * @returns The wizard's result payload.
 */
async function runSetupWizard(input: readonly string[]): Promise<{ interactive_run: boolean }> {
  const restore = mockStdio([...input]);
  try {
    const result = await harness.runCommand({ command: "ts-starter setup", options: { interactive: true }, args: [] });
    return result.result as { interactive_run: boolean };
  } finally {
    restore();
  }
}

test("setup interactive wizard completes with a custom name and verbose yes", async () => {
  const payload = await runSetupWizard(["my-extension", "y"]);
  assert.strictEqual(payload.interactive_run, true, "interactive mode should run when stdin is a TTY");
});

test("setup interactive wizard defaults name and declines verbose", async () => {
  const payload = await runSetupWizard(["", "n"]);
  assert.strictEqual(payload.interactive_run, true);
});

// ---------------------------------------------------------------------------
// Lifecycle hooks — invoked via harness.runHook to cover the verbose branches.
// ---------------------------------------------------------------------------

/** Minimal context for before_command hooks. */
const beforeCtx: BeforeCommandHookContext = {
  command: "list",
  args: [],
  options: {},
  pm_root: ".",
};

/**
 * Runs all five lifecycle-hook invocations and asserts each returns no
 * warnings, so the non-verbose and verbose suites assert the identical
 * contract instead of two drifting copies.
 *
 * @param totalItems - The `total_items` value reported to the `on_index` hook.
 */
async function assertAllHooksQuiet(totalItems: number): Promise<void> {
  const before = await harness.runHook({ kind: "before_command", context: beforeCtx });
  assert.deepEqual(before, []);

  const after = await harness.runHook({ kind: "after_command", context: { ...beforeCtx, ok: true } });
  assert.deepEqual(after, []);

  const onWrite = await harness.runHook({
    kind: "on_write",
    context: { path: "/test", scope: "project" as const, op: "create" },
  });
  assert.deepEqual(onWrite, []);

  const onRead = await harness.runHook({
    kind: "on_read",
    context: { path: "/test", scope: "project" as const },
  });
  assert.deepEqual(onRead, []);

  const onIndex = await harness.runHook({
    kind: "on_index",
    context: { mode: "full", total_items: totalItems },
  });
  assert.deepEqual(onIndex, []);
}

test("hooks fire without warnings in non-verbose mode", () => assertAllHooksQuiet(0));

test("hooks log without warnings in verbose mode", async () => {
  const savedVerbose = process.env.PM_TS_STARTER_VERBOSE;
  process.env.PM_TS_STARTER_VERBOSE = "1";
  try {
    await assertAllHooksQuiet(42);
  } finally {
    if (savedVerbose === undefined) delete process.env.PM_TS_STARTER_VERBOSE;
    else process.env.PM_TS_STARTER_VERBOSE = savedVerbose;
  }
});

test("afterCommand hook logs a hint in verbose mode on failure with error", async () => {
  const savedVerbose = process.env.PM_TS_STARTER_VERBOSE;
  process.env.PM_TS_STARTER_VERBOSE = "1";
  try {
    const warnings = await harness.runHook({
      kind: "after_command",
      context: { ...beforeCtx, ok: false, error: "something went wrong" },
    });
    assert.deepEqual(warnings, [], "a console.error in a hook is not a warning");
  } finally {
    if (savedVerbose === undefined) delete process.env.PM_TS_STARTER_VERBOSE;
    else process.env.PM_TS_STARTER_VERBOSE = savedVerbose;
  }
});

test("afterCommand hook skips hint in verbose mode on failure without error", async () => {
  const savedVerbose = process.env.PM_TS_STARTER_VERBOSE;
  process.env.PM_TS_STARTER_VERBOSE = "1";
  try {
    const warnings = await harness.runHook({
      kind: "after_command",
      context: { ...beforeCtx, ok: false },
    });
    assert.deepEqual(warnings, []);
  } finally {
    if (savedVerbose === undefined) delete process.env.PM_TS_STARTER_VERBOSE;
    else process.env.PM_TS_STARTER_VERBOSE = savedVerbose;
  }
});

// ---------------------------------------------------------------------------
// Verbose true-arm coverage for command override, importer, exporter, preflight
// ---------------------------------------------------------------------------

test("command override, importer, exporter, and preflight log in verbose mode", async () => {
  const savedVerbose = process.env.PM_TS_STARTER_VERBOSE;
  process.env.PM_TS_STARTER_VERBOSE = "1";
  try {
    const overrideResult = await harness.runCommandOverride({
      command: "list",
      args: [],
      options: {},
      pm_root: ".",
      result: { items: [] },
    });
    assert.ok(overrideResult.overridden);

    const importResult = await harness.runImporter({ importer: "ts-starter-demo" });
    assert.strictEqual((importResult.result as { imported: number }).imported, 0);

    const exportResult = await harness.runExporter({ exporter: "ts-starter-demo" });
    assert.ok((exportResult.result as { ts_starter: boolean }).ts_starter);

    const preflightResult = await runPassThroughPreflightOverride();
    assert.ok(preflightResult);
  } finally {
    if (savedVerbose === undefined) delete process.env.PM_TS_STARTER_VERBOSE;
    else process.env.PM_TS_STARTER_VERBOSE = savedVerbose;
  }
});

// ---------------------------------------------------------------------------
// Remaining branch coverage: version/sdk fallbacks, pm_root default, positional
// args, default format, empty-stderr pmJson, hook optional fields, search
// provider undefined query, dotProduct dimension mismatch, preflight no decision
// ---------------------------------------------------------------------------

test("resolveVersion returns the version string when manifest has one", () => {
  assert.strictEqual(resolveVersion({ version: "2026.8.5" }), "2026.8.5");
});

test("resolveVersion falls back to 0.0.0 for a missing or non-string version", () => {
  assert.strictEqual(resolveVersion(undefined), "0.0.0");
  assert.strictEqual(resolveVersion({ version: 42 }), "0.0.0");
  assert.strictEqual(resolveVersion({}), "0.0.0");
});

test("resolveSdkTarget strips the leading comparator and returns the version", () => {
  assert.strictEqual(resolveSdkTarget({ peerDependencies: { "@unbrained/pm-cli": ">=2026.7.29" } }), "2026.7.29");
  assert.strictEqual(resolveSdkTarget({ peerDependencies: { "@unbrained/pm-cli": "^2026.8.1" } }), "2026.8.1");
});

test("resolveSdkTarget falls back to unknown for a missing or non-string range", () => {
  assert.strictEqual(resolveSdkTarget(undefined), "unknown");
  assert.strictEqual(resolveSdkTarget({}), "unknown");
  assert.strictEqual(resolveSdkTarget({ peerDependencies: {} }), "unknown");
  assert.strictEqual(resolveSdkTarget({ peerDependencies: { "@unbrained/pm-cli": 123 } }), "unknown");
});

test("demo commands fall back to '.' for pm_root when it is undefined", async () => {
  // The harness always sets pm_root to "", never undefined. Call the handler
  // directly to exercise the `ctx.pm_root ?? "."` defensive default.
  const specs = [
    { command: "ts-starter plan-demo", options: { id: "test" }, args: [] },
    { command: "ts-starter context-demo", options: { format: "json" }, args: [] },
    { command: "ts-starter search-demo", options: { query: "test" }, args: [] },
    { command: "ts-starter history-compact-demo", options: { id: "test" }, args: [] },
  ];
  for (const { command, options, args } of specs) {
    const entry = harness.activation.commands.handlers.find((h) => h.command === command);
    assert.ok(entry, `${command} handler must be registered`);
    try {
      const result = await entry.run({
        command,
        args,
        options,
        global: {},
        pm_root: undefined as unknown as string,
      });
      assert.ok(result, `${command} should return a truthy result on success`);
    } catch (err) {
      assert.ok(isPmCliExpectedError(err), `${command} should throw a pmExpectedError on failure, got: ${(err as Error).message}`);
    }
  }
});

test("plan-demo resolves id from a positional argument", async () => {
  await assert.rejects(
    () => harness.runCommand({ command: "ts-starter plan-demo", options: {}, args: ["positional-plan"], pmRoot: "/nonexistent-pm-root" }),
    (err: unknown) => isPmCliExpectedError(err) && /plan.*demo failed/.test((err as Error).message),
  );
});

test("search-demo resolves query from a positional argument", async () => {
  await assert.rejects(
    () => harness.runCommand({ command: "ts-starter search-demo", options: {}, args: ["positional-query"], pmRoot: "/nonexistent-pm-root" }),
    (err: unknown) => isPmCliExpectedError(err) && /search.*demo failed/.test((err as Error).message),
  );
});

test("history-compact-demo resolves id from a positional argument", async () => {
  await assert.rejects(
    () => harness.runCommand({ command: "ts-starter history-compact-demo", options: {}, args: ["positional-task"], pmRoot: "/nonexistent-pm-root" }),
    (err: unknown) => isPmCliExpectedError(err) && /history-compact.*demo failed/.test((err as Error).message),
  );
});

test("context-demo defaults to json format when --format is omitted", async (t) => {
  const { dir, pmRoot } = setUpPmWorkspace(t, "pm-ts-starter-default-fmt-");
  if (!pmRoot) { t.skip("pm CLI unavailable"); return; }

  const result = await harness.runCommand({ command: "ts-starter context-demo", options: {}, args: [], pmRoot: dir });
  assert.ok(result.result, "context-demo with default json format must return a truthy result");
  const command = blueprint.commands?.find(entry => entry.name === "ts-starter context-demo");
  assert.ok(command?.run);
  const direct = await command.run({command:command.name,options:{},args:[],global:{},pm_root:dir});
  assert.ok(direct, "the authored command also defaults without host-injected options");
});

/** Exercise a silent failing CLI with an isolated harness workspace. */
async function withSilentFailingPm(t: TestContext, body: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pm-ts-starter-silent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await withFakePmOnPath(dir, "#!/bin/sh\nexit 1\n", () => body(dir));
}

test("pmJson failure with empty stderr uses the period fallback in the message", async (t) => {

  // A fake `pm` that exits 1 with no output — exercises the empty-detail
  // arms of the pmJson failure message and cause construction.
  await withSilentFailingPm(t, async dir => {
    await assert.rejects(
      () => harness.runCommand({ command: "ts-starter search-demo", options: { query: "test" }, args: [], pmRoot: dir }),
      (err: unknown) => {
        if (!isPmCliExpectedError(err)) return false;
        const msg = (err as Error).message;
        // detail is empty so the message ends with a period, not a colon.
        return /demo failed \(pm exited \d+\)\.$/.test(msg);
      },
    );
  });
});

test("context-demo non-json failure with empty stderr yields undefined why", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pm-context-failure-"));
  t.after(() => rmSync(directory, {recursive:true,force:true}));
  const command = blueprint.commands?.find(entry => entry.name === "ts-starter context-demo");
  assert.ok(command?.run);
  const run = command.run;
  for (const stderr of ["", "fixture failure"]) for (const root of [undefined, "."]) {
    const script = "#!/bin/sh\n" + (stderr ? "echo 'fixture failure' >&2\n" : "") + "exit 1\n";
    await withFakePmOnPath(directory, script, async () => {
      // Call the authored command so host option normalization cannot reroute this witness to JSON.
      await assert.rejects(async () => run({command:command.name,options:{format:"markdown"},args:[],global:{},pm_root:root as unknown as string}), (error: unknown) => {
        assert.ok(isPmCliExpectedError(error));
        assert.ok(error instanceof Error && /context demo failed/.test(error.message));
        assert.equal((error as Error & {context:{why?:string}}).context.why,stderr || undefined);
        return true;
      });
    });
  }
});

test("onWrite hook handles a context with missing op and path", async () => {
  const warnings = await harness.runHook({
    kind: "on_write",
    context: { scope: "project" } as OnWriteHookContext,
  });
  assert.deepEqual(warnings, []);
});

test("onWrite hook logs with missing op and path in verbose mode", async () => {
  const savedVerbose = process.env.PM_TS_STARTER_VERBOSE;
  process.env.PM_TS_STARTER_VERBOSE = "1";
  try {
    const warnings = await harness.runHook({
      kind: "on_write",
      context: { scope: "project" } as OnWriteHookContext,
    });
    assert.deepEqual(warnings, []);
  } finally {
    if (savedVerbose === undefined) delete process.env.PM_TS_STARTER_VERBOSE;
    else process.env.PM_TS_STARTER_VERBOSE = savedVerbose;
  }
});

test("onRead hook handles a context with missing path", async () => {
  const warnings = await harness.runHook({
    kind: "on_read",
    context: { scope: "project" } as OnReadHookContext,
  });
  assert.deepEqual(warnings, []);
});

test("onRead hook logs with missing path in verbose mode", async () => {
  const savedVerbose = process.env.PM_TS_STARTER_VERBOSE;
  process.env.PM_TS_STARTER_VERBOSE = "1";
  try {
    const warnings = await harness.runHook({
      kind: "on_read",
      context: { scope: "project" } as OnReadHookContext,
    });
    assert.deepEqual(warnings, []);
  } finally {
    if (savedVerbose === undefined) delete process.env.PM_TS_STARTER_VERBOSE;
    else process.env.PM_TS_STARTER_VERBOSE = savedVerbose;
  }
});

test("onIndex hook handles a context with missing total_items", async () => {
  const warnings = await harness.runHook({
    kind: "on_index",
    context: { mode: "full" } as OnIndexHookContext,
  });
  assert.deepEqual(warnings, []);
});

test("onIndex hook logs with missing total_items in verbose mode", async () => {
  const savedVerbose = process.env.PM_TS_STARTER_VERBOSE;
  process.env.PM_TS_STARTER_VERBOSE = "1";
  try {
    const warnings = await harness.runHook({
      kind: "on_index",
      context: { mode: "full" } as OnIndexHookContext,
    });
    assert.deepEqual(warnings, []);
  } finally {
    if (savedVerbose === undefined) delete process.env.PM_TS_STARTER_VERBOSE;
    else process.env.PM_TS_STARTER_VERBOSE = savedVerbose;
  }
});

test("search provider handles an undefined query", async () => {
  const result = await harness.runSearchProvider({
    provider: "ts-starter-prefix",
    operation: "query",
    context: {
      query: undefined,
      mode: "keyword",
      tokens: [],
      options: {},
      settings: HOST_SETTINGS,
      documents: [itemDocument("keep-1"), itemDocument("drop-1")],
    } as unknown as SearchProviderQueryContext,
  });
  const hits = Array.isArray(result) ? result : (result as { hits?: unknown[] })?.hits ?? [];
  // An undefined query falls back to "", and startsWith("") is true for every
  // document, so both should match.
  assert.strictEqual(hits.length, 2);
});

test("dotProduct handles dimension mismatch by treating missing components as zero", async () => {
  // Upsert a 3D point, then query with a 2D vector. The stored vector is
  // `left` in dotProduct, so its third component is iterated but the query
  // vector's third component is undefined — `right[2] ?? 0` must return 0.
  await harness.runVectorStoreAdapter({
    adapter: "ts-starter-memory",
    operation: "upsert",
    context: {
      points: [{ id: "dim-mismatch", vector: [1, 1, 1] }],
      settings: HOST_SETTINGS,
    },
  });

  const hits = await harness.runVectorStoreAdapter({
    adapter: "ts-starter-memory",
    operation: "query",
    context: { vector: [3, 4], limit: 5, settings: HOST_SETTINGS },
  });
  // dotProduct([1,1,1], [3,4,undefined]) = 1*3 + 1*4 + 1*0 = 7
  assert.strictEqual(hits[0]?.id, "dim-mismatch");
  assert.strictEqual(hits[0]?.score, 7);
});

test("preflight override falls back to defaults when decision is absent", async () => {
  const result = await harness.runPreflightOverride({
    command: "list",
    args: [],
    options: {},
    global: {},
    pm_root: ".",
  } as unknown as PreflightOverrideContext);
  assert.ok(result.overridden, "preflight override should fire even without a decision");
  const decision = result.decision;
  assert.strictEqual(decision.enforce_item_format_gate, true);
  assert.strictEqual(decision.run_preflight_item_format_sync, false);
  assert.strictEqual(decision.run_extension_migrations, true);
  assert.strictEqual(decision.enforce_mandatory_migration_gate, false);
});

test("preflight override logs with unknown workspace in verbose mode", async () => {
  const savedVerbose = process.env.PM_TS_STARTER_VERBOSE;
  process.env.PM_TS_STARTER_VERBOSE = "1";
  try {
    const result = await harness.runPreflightOverride({
      command: "list",
      args: [],
      options: {},
      global: {},
      pm_root: undefined as unknown as string,
      decision: {
        enforce_item_format_gate: true,
        run_preflight_item_format_sync: false,
        run_extension_migrations: true,
        enforce_mandatory_migration_gate: false,
      },
    } as unknown as PreflightOverrideContext);
    assert.ok(result.overridden);
  } finally {
    if (savedVerbose === undefined) delete process.env.PM_TS_STARTER_VERBOSE;
    else process.env.PM_TS_STARTER_VERBOSE = savedVerbose;
  }
});
