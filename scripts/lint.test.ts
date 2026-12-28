import { deepStrictEqual, equal, rejects, throws } from "node:assert/strict";
import { join } from "node:path";
import { parseLintArgs, resolveBiomeCandidates, resolveLintTargets } from "./lint.ts";

Deno.test("parseLintArgs - gère options, séparateur -- et cibles multiples", () => {
    const def = parseLintArgs([]);
    deepStrictEqual(def, { fix: false, help: false, targets: [] });

    const fixed = parseLintArgs(["--", "--fix", "api", "shared"]);
    deepStrictEqual(fixed, { fix: true, help: false, targets: ["api", "shared"] });

    const writeAlias = parseLintArgs(["--write", "-h"]);
    deepStrictEqual(writeAlias, { fix: true, help: true, targets: [] });

    throws(() => parseLintArgs(["--unknown-flag"]), Error, "Option inconnue");
});

Deno.test("resolveLintTargets - découvre et résout les projets dans packages/ et services/", async () => {
    const tmpRoot = await Deno.makeTempDir();
    try {
        await Deno.mkdir(join(tmpRoot, "packages/shared"), { recursive: true });
        await Deno.writeTextFile(join(tmpRoot, "packages/shared/deno.json"), "{}");
        await Deno.mkdir(join(tmpRoot, "packages/no-config"), { recursive: true });

        await Deno.mkdir(join(tmpRoot, "services/bot"), { recursive: true });
        await Deno.writeTextFile(join(tmpRoot, "services/bot/deno.json"), "{}");
        await Deno.mkdir(join(tmpRoot, "services/api"), { recursive: true });
        await Deno.writeTextFile(join(tmpRoot, "services/api/deno.json"), "{}");

        const all = await resolveLintTargets(tmpRoot, []);
        deepStrictEqual(all, ["packages/shared", "services/api", "services/bot"]);

        const targeted = await resolveLintTargets(tmpRoot, [
            "api",
            "services\\bot\\",
            "./packages/shared/",
            "services/api",
        ]);
        deepStrictEqual(targeted, ["services/api", "services/bot", "packages/shared"]);

        await rejects(
            () => resolveLintTargets(tmpRoot, ["inexistant"]),
            Error,
            "Projet introuvable"
        );
    } finally {
        await Deno.remove(tmpRoot, { recursive: true });
    }
});

Deno.test("resolveBiomeCandidates - choisit le binaire local sous POSIX et deno npm: sinon", async () => {
    const tmpRoot = await Deno.makeTempDir();
    try {
        const winCandidates = await resolveBiomeCandidates(tmpRoot, "windows");
        equal(winCandidates.length, 1);
        equal(winCandidates[0]?.bin, Deno.execPath());
        deepStrictEqual(winCandidates[0]?.baseArgs, ["run", "-A", "npm:@biomejs/biome"]);

        const binDir = join(tmpRoot, "node_modules/.bin");
        await Deno.mkdir(binDir, { recursive: true });
        const localBiome = join(binDir, "biome");
        await Deno.writeTextFile(localBiome, "#!/usr/bin/env node\n");
        if (Deno.build.os !== "windows") {
            await Deno.chmod(localBiome, 0o755);
        }

        const posixCandidates = await resolveBiomeCandidates(tmpRoot, "linux");
        equal(posixCandidates.length, 2);
        equal(posixCandidates[0]?.bin, localBiome);
        equal(posixCandidates[1]?.bin, Deno.execPath());
    } finally {
        await Deno.remove(tmpRoot, { recursive: true });
    }
});
