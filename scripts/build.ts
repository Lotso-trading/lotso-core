#!/usr/bin/env -S deno run -A
/**
 * Script de build unifié pour les projets du workspace (`shared`, `api`, `bot`, `dashboard`).
 * Incrémente le numéro `build` dans `<projet>/deno.json` puis exécute le build ou la vérification locale.
 */

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatBuildVersion } from "@lotso-trading/shared";
import { copySharedToNodeModules, findTargetDirs } from "./copy-shared.ts";

export type ProjectKey = "shared" | "api" | "bot" | "dashboard";

export interface ProjectConfig {
    readonly key: ProjectKey;
    readonly relDir: string;
    readonly label: string;
    readonly denoTask: string;
}

export interface ParsedBuildArgs {
    readonly targets: readonly ProjectKey[];
    readonly noBump: boolean;
    readonly help: boolean;
}

export interface BumpBuildResult {
    readonly nextJson: string;
    readonly version: string;
    readonly previousBuild: string;
    readonly nextBuild: string;
}

export const ALL_PROJECT_KEYS: readonly ProjectKey[] = ["shared", "api", "bot", "dashboard"];

export const PROJECTS: Record<ProjectKey, ProjectConfig> = {
    shared: {
        key: "shared",
        relDir: "packages/shared",
        label: "@lotso-trading/shared",
        denoTask: "build:npm",
    },
    api: {
        key: "api",
        relDir: "services/api",
        label: "@lotso-trading/api",
        denoTask: "check",
    },
    bot: {
        key: "bot",
        relDir: "services/bot",
        label: "@lotso-trading/bot",
        denoTask: "check",
    },
    dashboard: {
        key: "dashboard",
        relDir: "services/dashboard",
        label: "@lotso-trading/dashboard",
        denoTask: "build",
    },
};

const ROOT_DIR = fileURLToPath(new URL("../", import.meta.url));

const useColors = !Deno.noColor && Deno.stdout.isTerminal();
const RED = useColors ? "\x1b[0;31m" : "";
const GREEN = useColors ? "\x1b[0;32m" : "";
const YELLOW = useColors ? "\x1b[1;33m" : "";
const BLUE = useColors ? "\x1b[0;34m" : "";
const BOLD = useColors ? "\x1b[1m" : "";
const NC = useColors ? "\x1b[0m" : "";

function printUsage(exitCode: number): never {
    console.log(`${BOLD}Usage:${NC} deno task build [projet...] [options]

${BOLD}Description:${NC}
  Incrémente le champ "build" dans le deno.json du ou des projets ciblés,
  puis compile/vérifie leurs artefacts locaux sans lancer Docker.

${BOLD}Projets disponibles:${NC}
  shared     Compile packages/shared (build:npm + copie node_modules si présent)
  api        Vérifie les types TypeScript de services/api
  bot        Vérifie les types TypeScript de services/bot
  dashboard  Compile services/dashboard/dist via Vite
  all        Exécute tous les projets ci-dessus dans l'ordre (défaut si omis)

${BOLD}Options:${NC}
  --no-bump  Compile/vérifie sans incrémenter le numéro de build
  -h, --help Affiche cette aide

${BOLD}Exemples:${NC}
  deno task build
  deno task build dashboard
  deno task build api bot`);
    Deno.exit(exitCode);
}

export function resolveProjectKey(rawArg: string): ProjectKey | null {
    const normalized = rawArg
        .trim()
        .replaceAll("\\", "/")
        .replace(/^\.\//, "")
        .replace(/\/+$/, "")
        .toLowerCase();

    switch (normalized) {
        case "shared":
        case "packages/shared":
            return "shared";
        case "api":
        case "services/api":
            return "api";
        case "bot":
        case "services/bot":
            return "bot";
        case "dashboard":
        case "services/dashboard":
            return "dashboard";
        default:
            return null;
    }
}

export function parseBuildArgs(args: readonly string[]): ParsedBuildArgs {
    let noBump = false;
    let help = false;
    const requested: ProjectKey[] = [];
    let includeAll = false;

    for (const arg of args) {
        if (arg === "-h" || arg === "--help") {
            help = true;
            continue;
        }
        if (arg === "--no-bump") {
            noBump = true;
            continue;
        }
        if (arg.startsWith("-")) {
            throw new Error(`Option inconnue : ${arg}`);
        }
        if (arg.trim().toLowerCase() === "all") {
            includeAll = true;
            continue;
        }
        const resolved = resolveProjectKey(arg);
        if (!resolved) {
            throw new Error(
                `Projet introuvable : '${arg}'. Cibles valides : ${ALL_PROJECT_KEYS.join(", ")}, all`
            );
        }
        if (!requested.includes(resolved)) {
            requested.push(resolved);
        }
    }

    const targets = includeAll || requested.length === 0 ? [...ALL_PROJECT_KEYS] : requested;

    return { targets, noBump, help };
}

export function bumpDenoJsonBuild(rawJson: string): BumpBuildResult {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    const version =
        typeof parsed.version === "string" && parsed.version.trim().length > 0
            ? parsed.version.trim()
            : "1.0.0";
    const previousRaw =
        typeof parsed.build === "string" || typeof parsed.build === "number"
            ? String(parsed.build).trim()
            : "0";
    const previousNum = Number.parseInt(previousRaw, 10);
    const safePrev = Number.isFinite(previousNum) && previousNum >= 0 ? previousNum : 0;
    const nextBuild = String(safePrev + 1);
    const eol = rawJson.includes("\r\n") ? "\r\n" : "\n";

    // Remplacement chirurgical pour préserver le formatage Biome existant (tableaux compacts, etc.)
    const existingBuildRe = /^([ \t]*"build"\s*:\s*)(?:"[^"]*"|\d+)(\s*,?)/m;
    if (existingBuildRe.test(rawJson)) {
        const nextJson = rawJson.replace(existingBuildRe, `$1"${nextBuild}"$2`);
        return { nextJson, version, previousBuild: previousRaw, nextBuild };
    }

    const versionLineRe = /^([ \t]*)("version"\s*:\s*"[^"]*")(\s*,?)/m;
    const versionMatch = versionLineRe.exec(rawJson);
    if (versionMatch) {
        const indent = versionMatch[1] ?? "    ";
        const versionEntry = versionMatch[2] ?? `"version": "${version}"`;
        const hadComma = (versionMatch[3] ?? "").includes(",");
        const replacement = hadComma
            ? `${indent}${versionEntry},${eol}${indent}"build": "${nextBuild}",`
            : `${indent}${versionEntry},${eol}${indent}"build": "${nextBuild}"`;
        const nextJson = rawJson.replace(versionLineRe, replacement);
        return { nextJson, version, previousBuild: previousRaw, nextBuild };
    }

    const updated = { ...parsed, build: nextBuild };
    return {
        nextJson: `${JSON.stringify(updated, null, 4)}\n`,
        version,
        previousBuild: previousRaw,
        nextBuild,
    };
}

async function runDenoTask(cwd: string, taskName: string): Promise<void> {
    const cmd = new Deno.Command(Deno.execPath(), {
        args: ["task", taskName],
        cwd,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
    });
    const status = await cmd.spawn().status;
    if (!status.success) {
        throw new Error(`Échec de 'deno task ${taskName}' dans ${cwd} (code ${status.code})`);
    }
}

async function buildProject(
    project: ProjectConfig,
    noBump: boolean
): Promise<{ key: ProjectKey; displayVersion: string }> {
    const projectDir = join(ROOT_DIR, project.relDir);
    const denoJsonPath = join(projectDir, "deno.json");
    const rawJson = await Deno.readTextFile(denoJsonPath);

    let versionDisplay: string;
    if (noBump) {
        const parsed = JSON.parse(rawJson) as { version?: string; build?: string | number };
        versionDisplay = formatBuildVersion(parsed.version || "1.0.0", parsed.build);
        console.log(`${BLUE}▶ [${project.key}] Build sans incrément : v${versionDisplay}${NC}`);
    } else {
        const bumped = bumpDenoJsonBuild(rawJson);
        await Deno.writeTextFile(denoJsonPath, bumped.nextJson);
        versionDisplay = formatBuildVersion(bumped.version, bumped.nextBuild);
        console.log(
            `${BLUE}▶ [${project.key}] Version build mise à jour : ${BOLD}v${versionDisplay}${NC}`
        );
    }

    await runDenoTask(projectDir, project.denoTask);

    if (project.key === "shared") {
        const nodeModulesTargets = await findTargetDirs();
        if (nodeModulesTargets.length > 0) {
            await copySharedToNodeModules();
        } else {
            console.log(
                `${YELLOW}ℹ️  Import source workspace actif : aucun node_modules/@lotso-trading/shared à copier.${NC}`
            );
        }
    }

    console.log(`${GREEN}✅ [${project.key}] Terminé (v${versionDisplay})${NC}\n`);
    return { key: project.key, displayVersion: `v${versionDisplay}` };
}

async function main(): Promise<void> {
    let parsedArgs: ParsedBuildArgs;
    try {
        parsedArgs = parseBuildArgs(Deno.args);
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${RED}❌ ${msg}${NC}`);
        printUsage(1);
    }

    if (parsedArgs.help) {
        printUsage(0);
    }

    const summary: Array<{ key: ProjectKey; displayVersion: string }> = [];
    for (const key of parsedArgs.targets) {
        const result = await buildProject(PROJECTS[key], parsedArgs.noBump);
        summary.push(result);
    }

    console.log(`${BOLD}📦 Résumé des builds :${NC}`);
    for (const item of summary) {
        console.log(`   • ${item.key.padEnd(10)} → ${GREEN}${item.displayVersion}${NC}`);
    }
}

if (import.meta.main) {
    main().catch((err: unknown) => {
        console.error(`${RED}❌ Erreur build:${NC}`, err instanceof Error ? err.message : err);
        Deno.exit(1);
    });
}
