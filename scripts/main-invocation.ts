/** Shared entry-point guard for the template's importable launchers. */
import { realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Identify direct file invocations, including symlinked launchers. Resolve both
 * paths because Node's preserve-symlinks flags can leave a symlink in the URL.
 *
 * @param argv - The process argv to inspect.
 * @param moduleUrl - The `import.meta.url` of the module that might be main.
 * @returns True when both identify the same existing file. Missing entries,
 *          stdin, and path or URL resolution failures return false.
 */
export function isMainInvocation(argv: readonly string[], moduleUrl: string): boolean {
  const entry = argv[1];
  if (entry === undefined || entry === "-") return false;
  try {
    const entryPath = realpathSync(entry);
    return entryPath === realpathSync(fileURLToPath(moduleUrl)) && statSync(entryPath).isFile();
  } catch {
    return false;
  }
}
