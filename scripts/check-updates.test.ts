import { deepStrictEqual } from "node:assert/strict";
import { buildCheckUpdateArgs } from "./check-updates.ts";

Deno.test("buildCheckUpdateArgs - préfixe --dry-run et ignore le séparateur --", () => {
    deepStrictEqual(buildCheckUpdateArgs([]), ["--dry-run"]);
    deepStrictEqual(buildCheckUpdateArgs(["--", "api", "--cooldown", "14"]), [
        "--dry-run",
        "api",
        "--cooldown",
        "14",
    ]);
});
