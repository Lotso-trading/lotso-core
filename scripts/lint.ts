#!/usr/bin/env -S deno run -A --node-modules-dir=none
/**
 * Script: lint.ts
 * Description: Lance Biome linter & formatter sur tous les projets situés dans
 *              packages/ et services/, ou sur un ou plusieurs projets ciblés.
 */

import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
    CLI_BLUE,
    CLI_BOLD,
    CLI_GREEN,
    CLI_NC,
    CLI_RED,
    CLI_YELLOW,
    type CommandCandidate,
    discoverWorkspaceProjects,
    resolveWorkspaceProject,
    runInheritedWithCandidates,
    statOrNull,
} from "./lib/cli.ts";

export interface LintOptions {
    readonly fix: boolean;
    readonly help: boolean;
    readonly targets: readonly string[];
}

function printUsage(exitCode: number): never {
    console.log(`${CLI_BOLD}Usage:${CLI_NC} deno task lint [-- options] [nom_ou_chemin_projet...]

${CLI_BOLD}Description:${CLI_NC}
  Exécute Biome (linter, formatter, imports) sur chaque projet situé
  dans packages/ et services/, ou sur un projet spécifique.

${CLI_BOLD}Options:${CLI_NC}
  -f, --fix      Applique les corrections automatiques (--write)
  -h, --help     Affiche cette aide

${CLI_BOLD}Exemples:${CLI_NC}
  deno task lint                 # Vérifie tous les projets dans packages/ et services/
  deno task lint:fix             # Corrige automatiquement dans packages/ et services/
  deno task lint -- api          # Vérifie uniquement services/api
  deno task lint -- shared --fix # Corrige uniquement packages/shared`);
    Deno.exit(exitCode);
}

/** Analyse les arguments CLI du script lint. */
export function parseLintArgs(args: readonly string[]): LintOptions {
    let fix = false;
    let help = false;
    const targets: string[] = [];

    for (const arg of args) {
        switch (arg) {
            case "--":
                break;
            case "-f":
            case "--fix":
            case "--write":
                fix = true;
                break;
            case "-h":
            case "--help":
                help = true;
                break;
            default:
                if (arg.startsWith("-")) {
                    throw new Error(`Option inconnue : ${arg}`);
                }
                targets.push(arg);
                break;
        }
    }

    return { fix, help, targets };
}

/** Résout la liste des projets ciblés dans packages/ et services/. */
export async function resolveLintTargets(
    rootDir: string,
    rawTargets: readonly string[]
): Promise<string[]> {
    if (rawTargets.length === 0) {
        return await discoverWorkspaceProjects(rootDir);
    }

    const resolved: string[] = [];
    for (const target of rawTargets) {
        const project = await resolveWorkspaceProject(rootDir, target);
        if (!project) {
            throw new Error(
                `Projet introuvable : '${target}' (cherché dans packages/ et services/)`
            );
        }
        if (!resolved.includes(project)) {
            resolved.push(project);
        }
    }
    return resolved;
}

/** Construit les commandes Biome ordonnées par priorité (binaire local sous POSIX, sinon Deno npm:). */
export async function resolveBiomeCandidates(
    rootDir: string,
    os: typeof Deno.build.os = Deno.build.os
): Promise<CommandCandidate[]> {
    const candidates: CommandCandidate[] = [];

    if (os !== "windows") {
        const localBiome = join(rootDir, "node_modules", ".bin", "biome");
        const localStat = await statOrNull(localBiome);
        const hasExecBit =
            Deno.build.os === "windows" ||
            localStat?.mode === null ||
            ((localStat?.mode ?? 0) & 0o111) !== 0;
        if (localStat?.isFile && hasExecBit) {
            candidates.push({ bin: localBiome });
        }
    }

    candidates.push({
        bin: Deno.execPath(),
        baseArgs: ["run", "-A", "npm:@biomejs/biome"],
    });

    return candidates;
}

/** Point d'entrée principal du linter Biome sur le workspace. */
export async function runLint(args: readonly string[]): Promise<number> {
    let options: LintOptions;
    try {
        options = parseLintArgs(args);
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error(`${CLI_RED}${msg}${CLI_NC}`);
        printUsage(1);
    }

    if (options.help) {
        printUsage(0);
    }

    const rootDir = resolve(fileURLToPath(new URL("../", import.meta.url)));

    let projects: string[];
    try {
        projects = await resolveLintTargets(rootDir, options.targets);
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error(`${CLI_RED}${msg}${CLI_NC}`);
        return 1;
    }

    if (projects.length === 0) {
        console.error(`${CLI_YELLOW}Aucun projet trouvé dans packages/ et services/.${CLI_NC}`);
        return 0;
    }

    const biomeCandidates = await resolveBiomeCandidates(rootDir);
    const biomeArgs = options.fix ? ["check", "--write", "."] : ["check", "."];
    const actionLabel = options.fix ? "Vérification & Auto-Fix" : "Vérification";

    console.log(
        `${CLI_BLUE}${CLI_BOLD}🔍 Biome - ${actionLabel} sur les projets (packages & services)${CLI_NC}`
    );
    console.log(`   • Cibles : ${projects.join(" ")}\n`);

    let hasErrors = false;

    for (const proj of projects) {
        console.log(`${CLI_BLUE}▶ Projet : ${CLI_BOLD}${proj}${CLI_NC}`);
        const code = await runInheritedWithCandidates(
            biomeCandidates,
            biomeArgs,
            join(rootDir, proj)
        );
        if (code !== 0) {
            hasErrors = true;
        }
        console.log("");
    }

    if (hasErrors) {
        console.error(
            `${CLI_RED}❌ Des erreurs de linting/formatage ont été détectées dans un ou plusieurs projets.${CLI_NC}`
        );
        console.error(
            `   Pour corriger automatiquement, exécutez : ${CLI_YELLOW}deno task lint:fix${CLI_NC} (ou ${CLI_YELLOW}make lint-fix${CLI_NC})`
        );
        return 1;
    }

    console.log(
        `${CLI_GREEN}✅ Tous les projets dans packages et services sont conformes.${CLI_NC}`
    );
    return 0;
}

if (import.meta.main) {
    const exitCode = await runLint(Deno.args);
    Deno.exit(exitCode);
}
