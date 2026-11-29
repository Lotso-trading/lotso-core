import { assertEquals, assertThrows } from "jsr:@std/assert";
import { ALL_PROJECT_KEYS, bumpDenoJsonBuild, parseBuildArgs, resolveProjectKey } from "./build.ts";

Deno.test("resolveProjectKey - reconnait les alias courts et chemins complets", () => {
    assertEquals(resolveProjectKey("api"), "api");
    assertEquals(resolveProjectKey("services/api"), "api");
    assertEquals(resolveProjectKey("./services/bot/"), "bot");
    assertEquals(resolveProjectKey("dashboard"), "dashboard");
    assertEquals(resolveProjectKey("packages\\shared"), "shared");
    assertEquals(resolveProjectKey("unknown"), null);
});

Deno.test("parseBuildArgs - sélectionne tous les projets par défaut et gère --no-bump", () => {
    const defaultParsed = parseBuildArgs([]);
    assertEquals(defaultParsed.targets, [...ALL_PROJECT_KEYS]);
    assertEquals(defaultParsed.noBump, false);
    assertEquals(defaultParsed.help, false);

    const singleParsed = parseBuildArgs(["dashboard", "--no-bump"]);
    assertEquals(singleParsed.targets, ["dashboard"]);
    assertEquals(singleParsed.noBump, true);

    const multiParsed = parseBuildArgs(["shared", "api", "shared"]);
    assertEquals(multiParsed.targets, ["shared", "api"]);

    assertThrows(() => parseBuildArgs(["inexistant"]), Error, "Projet introuvable");
    assertThrows(() => parseBuildArgs(["--bad-flag"]), Error, "Option inconnue");
});

Deno.test("bumpDenoJsonBuild - incrémente ou initialise le champ build juste après version", () => {
    const withoutBuild = JSON.stringify(
        {
            name: "@lotso-trading/api",
            version: "1.0.0",
            exports: "./src/main.ts",
        },
        null,
        4
    );
    const initialized = bumpDenoJsonBuild(withoutBuild);
    assertEquals(initialized.previousBuild, "0");
    assertEquals(initialized.nextBuild, "1");
    const initKeys = Object.keys(JSON.parse(initialized.nextJson) as Record<string, unknown>);
    assertEquals(initKeys, ["name", "version", "build", "exports"]);

    const withBuild = [
        "{",
        '    "name": "@lotso-trading/dashboard",',
        '    "version": "1.0.0",',
        '    "build": "7",',
        '    "compilerOptions": {',
        '        "lib": ["dom", "dom.iterable", "esnext"]',
        "    }",
        "}",
        "",
    ].join("\n");
    const incremented = bumpDenoJsonBuild(withBuild);
    assertEquals(incremented.previousBuild, "7");
    assertEquals(incremented.nextBuild, "8");
    const parsedIncremented = JSON.parse(incremented.nextJson) as { build: string };
    assertEquals(parsedIncremented.build, "8");
    assertEquals(incremented.nextJson.includes('["dom", "dom.iterable", "esnext"]'), true);
});
