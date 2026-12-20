#!/usr/bin/env -S deno run -A --node-modules-dir=none
/**
 * Script: check-updates.ts
 * Description: Lance update-dependencies.ts en mode dry-run (lecture seule).
 */

import { runUpdateDependencies } from "./update-dependencies.ts";

/** Construit les arguments en injectant systématiquement --dry-run. */
export function buildCheckUpdateArgs(args: readonly string[]): string[] {
    return ["--dry-run", ...args.filter((arg) => arg !== "--")];
}

if (import.meta.main) {
    const exitCode = await runUpdateDependencies(buildCheckUpdateArgs(Deno.args));
    Deno.exit(exitCode);
}
