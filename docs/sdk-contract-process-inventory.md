# Subprocess and output boundary inventory

## Checker runtime

| Boundary | Configuration and environment | Output interpretation |
| --- | --- | --- |
| Consumer compiler API | Own installed typescript module in a 90-second, 8-MiB child with private HOME/cache/temp; Node/TS/npm injection removed. Config parsing follows extends, programs are fresh, noEmit is enabled, active trace/profile writers are disabled and writeFile throws. | Structured Diagnostic and resolvedModule objects use an exclusive checker-owned JSON file; stdout is discarded and no compiler text is interpreted. |

Installed names and symlinks remain authoritative; only the selected SDK is replaced.
External installed links remain read-only inputs and canonical dependency roots are
visited once. Non-dependency links escaping the copy are refused. Every loaded
file uses its own nearest named package metadata; distinct SDK roots are refused
as unsupported_project_shape / multiple_sdk_copies. The remedy lists relative roots
and requires deduping to the selected SDK. No local-package inventory or inherited
outer-package identity is used. Native SDK-specifier resolutions include redirects.
Compiler inputs and caches are preserved. There is no emit, incremental builder,
installation, reinstallation, package-manager linking or lifecycle-script subprocess.
Resolved reference edges are refused before Program creation, naming both configs.
Check separate roots or flatten references; cached declarations can hide bound drift.
SDK-specifier targets come from Program resolution caches, preserving each usage mode. Each bound uses independent storage. API-incompatible compilers
receive compiler_unavailable or compiler_api_unavailable without a binary fallback.

## Other shipped runtime and repository tooling

These are existing caller/workspace operations. They do not receive consumer
configuration and cannot populate the SDK contract matrix. Their caller-owned
workspace environments are intentional; the checker confinement claim applies to
the checker children enumerated above.

| Boundary | Configuration and environment | Output interpretation |
| --- | --- | --- |
| `index.ts`: `runPm` | Caller-selected tracker and argument arrays invoke the host pm CLI; no consumer npmrc or SDK compiler config is involved. | Status plus captured streams feed existing demos; JSON demos parse JSON, context demos return text. These streams are never read by the contract checker. |
| `scripts/coverage-gate.ts`: compiler inspection | Trusted workspace or test-injected compiler command, fixed showConfig flags. | JSON emit paths only; failure refuses the coverage check, never SDK diagnostics. |
| `scripts/coverage-gate.ts`: test runner | Trusted workspace/test runner, controlled Node test flags, clean test-context environment and UTC. | Status, unchanged native coverage thresholds and freshly generated native JSON coverage records determine coverage; inherited streams report tests. Consumer text cannot set compiler result codes. |
| `scripts/prepare-merge-driver.ts`: installer | Fixed Node runtime plus the resolved repository-pinned pm-ops installer; intended workspace Git configuration changes. | Inherited streams, completion status only. |
| `scripts/verify-release-changelog-date.ts`: launcher for `pm-ops/release-changelog-date` | The shared verifier chooses the repository generator and passes argument arrays and fixed Git ls-files selectors. | A generated Markdown heading and enumerated tracked filenames are read as release evidence; neither stream has SDK diagnostic authority. |
| `package.json`: production audit launcher | Trusted npm selection, ignore-scripts, explicit null userconfig and filtered allow-scripts setting. Intended repository audit rather than consumer compilation. | Streams inherited, status only. |
| `package.json` scripts and CI workflow shell commands | Repository-owned npm/Bun/build/lint/changelog/test commands operate on the checked-out package; no consumer project configuration is used as command text. | Gate statuses, build drift and assertion receipts; SDK matrix codes come from structured consumer API diagnostics. |

## Test-only subprocesses

Tests provision exact public SDK/compiler packages, run plain tsc, instrumented
compiler API programs (which record the checker's own Program, not an independent
one) and real cache-warming CLI builds, exercise isolated PM trackers, and host
a synthetic authenticated registry. Generated dependency properties use at most
two workers. Diagnostic oracles consume objects rather than rendered headers.
Test-owned API modules may write explicit private receipts without changing config.

Consumer acceptance belongs to the installed graph being checked. Generated npm
and Bun projects use separate directories and complete all build, contract,
CLI JSON/TOON and SDK checks in each project. Packed consumers retain separate
npm/Bun installations at both SDK bounds; a complete receipt matrix requires SDK
reads, no-git reads, CLI JSON/TOON and both refusal representations in all four.
CI finishes the npm gate, replaces its dependency tree with a fresh Bun install,
and runs the Bun gate only after that installation succeeds.

Path-transport audit (authored modules, scripts, tests and emitted starter code):

| Boundary | Lossless representation |
| --- | --- |
| Consumer resolved inputs and missing declarations | Compiler program source names and resolvedModule identities serialized as JSON; canonicalize both isolation operands identically. |
| Diagnostic file locations | Diagnostic.file.fileName and positions from the compiler API, serialized as JSON; no header recognition or line splitting. |
| Coverage presence | Native test-coverage events serialized by a JSON reporter, canonicalized against the actual required sources. All reported source paths must resolve; unrelated subprocesses do not receive coverage settings. |
| Tracked release-verifier inputs | `git ls-files -z`, NUL-separated without trimming. |
| Backend generator and merge-driver launcher | In-memory file maps and argument arrays; no file identities recovered from formatted command output. The launcher retains the pinned pm-ops template. |
| Test executable and npm archive paths | JSON stdout, including `npm pack --json`. |
| Test receipts | JSON/JSONL strings escape embedded path delimiters before framing. |
| Remaining newline/whitespace parsers | Source-content audits, INI syntax, release headings, identity records, option/version labels and messages; none supplies filesystem path identity. Path-component splitting uses the platform separator. |

There are no separate generator templates in this package. Build output is regenerated from the audited authored modules. The consumer compiler API supplies diagnostics and resolution identities directly; no textual diagnostic parser remains. Package ownership comes from each loaded file's nearest named package.json, read as JSON metadata, never from path text.
