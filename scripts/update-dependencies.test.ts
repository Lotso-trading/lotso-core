import { deepStrictEqual, equal, rejects, throws } from "node:assert/strict";
import { join } from "node:path";
import { getExecutableCandidates } from "./lib/cli.ts";
import {
    extractLatestDevelopVersion,
    parseUpdateDepsArgs,
    resolveDevTargetFiles,
    resolveStandardPackageFiles,
    updateSharedImportInDenoJson,
} from "./update-dependencies.ts";

Deno.test("parseUpdateDepsArgs - respecte les défauts env et toutes les options CLI", () => {
    const def = parseUpdateDepsArgs([], {});
    deepStrictEqual(def, {
        cooldownDays: 7,
        target: "latest",
        dryRun: false,
        project: "",
        devMode: false,
        help: false,
    });

    const fromEnv = parseUpdateDepsArgs([], { cooldownDays: "14", target: "minor" });
    equal(fromEnv.cooldownDays, 14);
    equal(fromEnv.target, "minor");

    const custom = parseUpdateDepsArgs(
        ["--", "-d", "-n", "--cooldown", "3", "--target=patch", "-p", "api"],
        { cooldownDays: "14", target: "minor" }
    );
    deepStrictEqual(custom, {
        cooldownDays: 3,
        target: "patch",
        dryRun: true,
        project: "api",
        devMode: true,
        help: false,
    });

    const devPositional = parseUpdateDepsArgs(["dev", "bot"]);
    equal(devPositional.devMode, true);
    equal(devPositional.project, "bot");

    throws(() => parseUpdateDepsArgs(["--cooldown"]), Error);
    throws(() => parseUpdateDepsArgs(["--cooldown", "abc"]), Error);
    throws(() => parseUpdateDepsArgs(["--target", "-n"]), Error);
    throws(() => parseUpdateDepsArgs(["--unknown"]), Error);
    throws(() => parseUpdateDepsArgs(["api", "bot"]), Error);
});

Deno.test("extractLatestDevelopVersion - extrait la dernière version develop", () => {
    const jsonList = JSON.stringify([
        "1.0.0",
        "1.1.0-develop.1",
        "1.2.0",
        "1.2.1-develop.5",
        "1.2.1",
    ]);
    equal(extractLatestDevelopVersion(jsonList), "1.2.1-develop.5");
    equal(extractLatestDevelopVersion('"1.3.0-develop.2"'), "1.3.0-develop.2");
    equal(extractLatestDevelopVersion(JSON.stringify(["1.0.0", "1.1.0"])), null);
    equal(extractLatestDevelopVersion(""), null);
});

Deno.test("updateSharedImportInDenoJson - met à jour chirurgicalement sans casser le formatage", () => {
    const dashboardJson = [
        "{",
        '    "name": "@lotso-trading/dashboard",',
        '    "minimumDependencyAge": {',
        '        "exclude": ["npm:@lotso-trading/shared"]',
        "    },",
        '    "imports": {',
        '        "@lotso-trading/shared": "npm:@lotso-trading/shared@1.2.1",',
        '        "vue": "npm:vue@^3.5.47"',
        "    },",
        '    "compilerOptions": {',
        '        "lib": ["dom", "dom.iterable", "esnext"]',
        "    }",
        "}",
        "",
    ].join("\r\n");

    const res = updateSharedImportInDenoJson(dashboardJson, "1.3.0-develop.9");
    equal(res.updated, true);
    equal(res.nextJson.includes("\r\n"), true);
    equal(res.nextJson.includes('["dom", "dom.iterable", "esnext"]'), true);
    equal(res.nextJson.includes('"exclude": ["npm:@lotso-trading/shared"]'), true);

    const parsed = JSON.parse(res.nextJson) as { imports: Record<string, string> };
    equal(parsed.imports["@lotso-trading/shared"], "npm:@lotso-trading/shared@1.3.0-develop.9");

    const withoutShared = JSON.stringify({ name: "other", imports: { zod: "npm:zod@^4.0.0" } });
    const skipped = updateSharedImportInDenoJson(withoutShared, "1.3.0-develop.9");
    equal(skipped.updated, false);
    equal(skipped.nextJson, withoutShared);
});

Deno.test("resolveDevTargetFiles & resolveStandardPackageFiles - cible les bons deno.json", async () => {
    const tmpRoot = await Deno.makeTempDir();
    try {
        await Deno.writeTextFile(join(tmpRoot, "deno.json"), "{}");
        await Deno.mkdir(join(tmpRoot, "packages/shared"), { recursive: true });
        await Deno.writeTextFile(join(tmpRoot, "packages/shared/deno.json"), "{}");
        await Deno.mkdir(join(tmpRoot, "services/api"), { recursive: true });
        await Deno.writeTextFile(join(tmpRoot, "services/api/deno.json"), "{}");
        await Deno.mkdir(join(tmpRoot, "services/bot"), { recursive: true });
        await Deno.writeTextFile(join(tmpRoot, "services/bot/deno.json"), "{}");

        const devAll = await resolveDevTargetFiles(tmpRoot, "");
        deepStrictEqual(devAll, ["services/api/deno.json", "services/bot/deno.json", "deno.json"]);

        const devOne = await resolveDevTargetFiles(tmpRoot, "api");
        deepStrictEqual(devOne, ["services/api/deno.json"]);

        await rejects(() => resolveDevTargetFiles(tmpRoot, "unknown"), Error);

        const stdAll = await resolveStandardPackageFiles(tmpRoot, "");
        deepStrictEqual(stdAll, [
            "packages/shared/deno.json",
            "services/api/deno.json",
            "services/bot/deno.json",
        ]);

        deepStrictEqual(await resolveStandardPackageFiles(tmpRoot, "shared"), [
            "packages/shared/deno.json",
        ]);
        deepStrictEqual(await resolveStandardPackageFiles(tmpRoot, "services\\bot"), [
            "services/bot/deno.json",
        ]);
        deepStrictEqual(await resolveStandardPackageFiles(tmpRoot, "deno.json"), ["deno.json"]);

        await rejects(() => resolveStandardPackageFiles(tmpRoot, "missing"), Error);
    } finally {
        await Deno.remove(tmpRoot, { recursive: true });
    }
});

Deno.test("getExecutableCandidates - ajoute .cmd sous Windows pour les commandes nues", () => {
    deepStrictEqual(getExecutableCandidates("npm", "windows"), ["npm", "npm.cmd"]);
    deepStrictEqual(getExecutableCandidates("npm.exe", "windows"), ["npm.exe"]);
    deepStrictEqual(getExecutableCandidates("npm", "linux"), ["npm"]);
});
