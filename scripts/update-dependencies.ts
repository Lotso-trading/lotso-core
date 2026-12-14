#!/usr/bin/env -S deno run -A --node-modules-dir=none
/**
 * Script: update-dependencies.ts
 * Description: Met à jour les dépendances npm dans les workspaces Deno
 *              en appliquant un délai de sécurité (cooldown de 7 jours par défaut)
 *              pour se prémunir contre les attaques de chaîne d'approvisionnement.
 *              Supporte le mode --dev pour mettre à jour @lotso-trading/shared
 *              vers sa dernière version dev sur l'ensemble des services.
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
    captureCommandWithCandidates,
    discoverWorkspaceProjects,
    getExecutableCandidates,
    normalizeProjectInput,
    runInheritedWithCandidates,
    statOrNull,
} from "./lib/cli.ts";

const GITHUB_REGISTRY = "https://npm.pkg.github.com";
const SHARED_PACKAGE = "@lotso-trading/shared";

export interface UpdateDepsOptions {
    readonly cooldownDays: number;
    readonly target: string;
    readonly dryRun: boolean;
    readonly project: string;
    readonly devMode: boolean;
    readonly help: boolean;
}

export interface UpdateSharedResult {
    readonly nextJson: string;
    readonly updated: boolean;
}

function printUsage(exitCode: number): never {
    console.log(`${CLI_BOLD}Usage:${CLI_NC} deno task update:deps [-- options] [projet]

${CLI_BOLD}Description:${CLI_NC}
  Recherche et met à jour les dépendances déclarées dans les fichiers deno.json
  (packages/*/deno.json et services/*/deno.json) via npm-check-updates (ncu),
  en appliquant un cooldown de sécurité (par défaut 7 jours) pour bloquer
  les versions trop récentes potentiellement compromises.

  En mode ${CLI_BOLD}--dev${CLI_NC}, met à jour le package ${CLI_BOLD}@lotso-trading/shared${CLI_NC}
  vers la dernière version dev (tag 'dev' ou dernière pre-release) sur tous les services.

${CLI_BOLD}Options:${CLI_NC}
  -d, --dev               Met à jour @lotso-trading/shared vers la dernière version dev sur tous les services
  -c, --cooldown <jours>  Délai de quarantaine en jours (défaut: 7)
  -n, --dry-run           Vérifie les mises à jour sans modifier les fichiers
  -t, --target <cible>    Stratégie semver (latest, minor, patch, etc. défaut: latest)
  -p, --project <nom>     Cible un projet spécifique (ex: api, bot, dashboard, shared)
  -h, --help              Affiche cette aide

${CLI_BOLD}Exemples:${CLI_NC}
  deno task update:deps                  # Met à jour tous les projets avec cooldown 7j
  deno task update:dev                   # Met à jour @lotso-trading/shared vers la dernière version dev
  deno task update:check                 # Inspecte les mises à jour disponibles sans modifier
  deno task update:deps -- --cooldown 14 # Applique un cooldown de 14 jours
  deno task update:deps -- api           # Met à jour uniquement services/api`);
    Deno.exit(exitCode);
}

function parseCooldownDays(raw: string): number {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
        throw new Error(`Valeur de cooldown invalide : '${raw}' (entier >= 0 attendu)`);
    }
    return Number.parseInt(trimmed, 10);
}

function takeOptionValue(args: readonly string[], index: number, flag: string): string {
    const value = args[index + 1];
    if (value === undefined || value.startsWith("-")) {
        throw new Error(`L'option ${flag} requiert une valeur.`);
    }
    return value;
}

/** Analyse les arguments CLI et les variables d'environnement par défaut. */
export function parseUpdateDepsArgs(
    args: readonly string[],
    envDefaults: { readonly cooldownDays?: string; readonly target?: string } = {}
): UpdateDepsOptions {
    let cooldownDays = parseCooldownDays(envDefaults.cooldownDays?.trim() || "7");
    let target = envDefaults.target?.trim() || "latest";
    let dryRun = false;
    let project = "";
    let devMode = false;
    let help = false;

    for (let i = 0; i < args.length; i++) {
        const arg = args[i] ?? "";

        if (arg === "--") {
            continue;
        }
        if (arg === "-d" || arg === "--dev" || arg === "dev") {
            devMode = true;
            continue;
        }
        if (arg === "-n" || arg === "--dry-run") {
            dryRun = true;
            continue;
        }
        if (arg === "-h" || arg === "--help") {
            help = true;
            continue;
        }
        if (arg === "-c" || arg === "--cooldown") {
            cooldownDays = parseCooldownDays(takeOptionValue(args, i, arg));
            i++;
            continue;
        }
        if (arg.startsWith("--cooldown=")) {
            cooldownDays = parseCooldownDays(arg.slice("--cooldown=".length));
            continue;
        }
        if (arg === "-t" || arg === "--target") {
            target = takeOptionValue(args, i, arg);
            i++;
            continue;
        }
        if (arg.startsWith("--target=")) {
            const val = arg.slice("--target=".length).trim();
            if (!val) throw new Error("L'option --target= requiert une valeur.");
            target = val;
            continue;
        }
        if (arg === "-p" || arg === "--project") {
            project = takeOptionValue(args, i, arg);
            i++;
            continue;
        }
        if (arg.startsWith("--project=")) {
            const val = arg.slice("--project=".length).trim();
            if (!val) throw new Error("L'option --project= requiert une valeur.");
            project = val;
            continue;
        }
        if (arg.startsWith("-")) {
            throw new Error(`Option inconnue : ${arg}`);
        }
        if (!project) {
            project = arg;
            continue;
        }
        throw new Error(`Option ou argument inattendu : ${arg}`);
    }

    return { cooldownDays, target, dryRun, project, devMode, help };
}

/** Extrait la dernière version contenant 'develop' depuis la sortie JSON de `npm view versions --json`. */
export function extractLatestDevelopVersion(versionsJsonRaw: string): string | null {
    const trimmed = versionsJsonRaw.trim();
    if (!trimmed) return null;

    const parsed = JSON.parse(trimmed) as unknown;
    const list = Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === "string")
        : typeof parsed === "string"
          ? [parsed]
          : [];

    const developVersions = list.filter((version) => version.includes("develop"));
    return developVersions[developVersions.length - 1] ?? null;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Met à jour chirurgicalement `@lotso-trading/shared` dans un fichier deno.json en préservant son formatage. */
export function updateSharedImportInDenoJson(
    rawJson: string,
    newVersion: string
): UpdateSharedResult {
    const parsed = JSON.parse(rawJson) as { imports?: Record<string, unknown> };
    const nextSpecifier = `npm:${SHARED_PACKAGE}@${newVersion}`;
    const currentValue = parsed.imports?.[SHARED_PACKAGE];

    if (!parsed.imports || typeof currentValue !== "string") {
        return { nextJson: rawJson, updated: false };
    }

    const importEntryRe = new RegExp(
        `("${escapeRegExp(SHARED_PACKAGE)}"\\s*:\\s*)"${escapeRegExp(currentValue)}"`
    );
    if (importEntryRe.test(rawJson)) {
        const nextJson = rawJson.replace(importEntryRe, `$1"${nextSpecifier}"`);
        return { nextJson, updated: true };
    }

    parsed.imports[SHARED_PACKAGE] = nextSpecifier;
    return { nextJson: `${JSON.stringify(parsed, null, 4)}\n`, updated: true };
}

/** Résout les fichiers deno.json ciblés en mode --dev. */
export async function resolveDevTargetFiles(rootDir: string, project: string): Promise<string[]> {
    if (project) {
        const normalized = normalizeProjectInput(project);
        const directStat = await statOrNull(join(rootDir, normalized));
        if (directStat?.isFile) {
            return [normalized];
        }

        const serviceName = normalized.startsWith("services/")
            ? normalized.slice("services/".length)
            : normalized;
        const serviceDenoJson = `services/${serviceName}/deno.json`;
        const svcStat = await statOrNull(join(rootDir, serviceDenoJson));
        if (svcStat?.isFile) {
            return [serviceDenoJson];
        }

        throw new Error(`Service introuvable pour la mise à jour de shared : '${project}'`);
    }

    const services = await discoverWorkspaceProjects(rootDir, ["services"]);
    const targets = services.map((serviceDir) => `${serviceDir}/deno.json`);
    const rootDenoJson = await statOrNull(join(rootDir, "deno.json"));
    if (rootDenoJson?.isFile) {
        targets.push("deno.json");
    }
    return targets;
}

/** Résout les fichiers deno.json ciblés en mode standard (ncu). */
export async function resolveStandardPackageFiles(
    rootDir: string,
    project: string
): Promise<string[]> {
    if (project) {
        const normalized = normalizeProjectInput(project);
        const directStat = await statOrNull(join(rootDir, normalized));
        if (directStat?.isFile) {
            return [normalized];
        }

        const pkgStat = await statOrNull(join(rootDir, "packages", normalized, "deno.json"));
        if (pkgStat?.isFile) {
            return [`packages/${normalized}/deno.json`];
        }

        const svcStat = await statOrNull(join(rootDir, "services", normalized, "deno.json"));
        if (svcStat?.isFile) {
            return [`services/${normalized}/deno.json`];
        }

        const nestedDenoStat = await statOrNull(join(rootDir, normalized, "deno.json"));
        if (nestedDenoStat?.isFile) {
            return [`${normalized}/deno.json`];
        }

        throw new Error(`Projet introuvable : '${project}'`);
    }

    const projects = await discoverWorkspaceProjects(rootDir);
    return projects.map((proj) => `${proj}/deno.json`);
}

function getNpmCandidates(): CommandCandidate[] {
    return getExecutableCandidates("npm").map((bin) => ({ bin }));
}

function getNcuCandidates(): CommandCandidate[] {
    return [
        ...getExecutableCandidates("npx").map((bin) => ({
            bin,
            baseArgs: ["-y", "npm-check-updates@latest"],
        })),
        {
            bin: Deno.execPath(),
            baseArgs: ["run", "-A", "npm:npm-check-updates@latest"],
        },
    ];
}

async function fetchNpmView(args: readonly string[], rootDir: string): Promise<string> {
    const res = await captureCommandWithCandidates(
        getNpmCandidates(),
        ["view", SHARED_PACKAGE, ...args, `--registry=${GITHUB_REGISTRY}`],
        rootDir
    );
    if (res.code !== 0) {
        return "";
    }
    return res.stdout.trim();
}

async function resolveLatestDevVersion(rootDir: string): Promise<string> {
    const devTag = await fetchNpmView(["dist-tags.dev"], rootDir);
    if (devTag) return devTag;

    const versionsRaw = await fetchNpmView(["versions", "--json"], rootDir);
    if (versionsRaw) {
        try {
            const devVersion = extractLatestDevelopVersion(versionsRaw);
            if (devVersion) return devVersion;
        } catch {
            // Ignore les sorties non-JSON et continue vers dist-tags.latest
        }
    }

    const latestTag = await fetchNpmView(["dist-tags.latest"], rootDir);
    if (latestTag) return latestTag;

    throw new Error(
        `Impossible de déterminer la version dev de ${SHARED_PACKAGE} sur GitHub Packages.`
    );
}

async function syncDenoLockfile(rootDir: string): Promise<void> {
    console.log(`\n${CLI_BLUE}🔄 Synchronisation du fichier lock Deno (deno install)...${CLI_NC}`);
    const code = await runInheritedWithCandidates(
        [{ bin: Deno.execPath(), baseArgs: ["install"] }],
        [],
        rootDir
    );
    if (code !== 0) {
        throw new Error(`Échec de 'deno install' (code ${code}).`);
    }
    console.log(`${CLI_GREEN}✅ Dépendances et deno.lock synchronisés avec succès.${CLI_NC}`);
}

async function runDevMode(rootDir: string, options: UpdateDepsOptions): Promise<void> {
    console.log(
        `${CLI_BLUE}${CLI_BOLD}📦 Mode DEV activé : Recherche de la dernière version dev de ${SHARED_PACKAGE}...${CLI_NC}`
    );

    const latestDev = await resolveLatestDevVersion(rootDir);
    console.log(
        `   • Dernière version dev détectée : ${CLI_GREEN}${CLI_BOLD}${latestDev}${CLI_NC}`
    );
    console.log(
        options.dryRun
            ? `   • Mode                          : ${CLI_BLUE}Lecture seule (Dry-Run)${CLI_NC}`
            : `   • Mode                          : ${CLI_GREEN}Mise à jour en place${CLI_NC}`
    );

    const targetServices = await resolveDevTargetFiles(rootDir, options.project);
    console.log(`   • Fichiers ciblés               : ${targetServices.join(" ")}\n`);

    for (const svcFile of targetServices) {
        const fullPath = join(rootDir, svcFile);
        if (!(await statOrNull(fullPath))?.isFile) continue;

        console.log(`${CLI_BLUE}▶ Traitement de : ${svcFile}${CLI_NC}`);
        if (options.dryRun) {
            console.log(
                `  ${CLI_YELLOW}→ Mettrait à jour ${SHARED_PACKAGE} vers npm:${SHARED_PACKAGE}@${latestDev}${CLI_NC}`
            );
            continue;
        }

        const rawJson = await Deno.readTextFile(fullPath);
        const result = updateSharedImportInDenoJson(rawJson, latestDev);
        if (result.updated) {
            await Deno.writeTextFile(fullPath, result.nextJson);
            console.log(`  ${CLI_GREEN}✓ ${SHARED_PACKAGE} mis à jour vers v${latestDev}${CLI_NC}`);
        } else {
            console.log(
                `  ${CLI_YELLOW}ℹ️  ${SHARED_PACKAGE} absent de imports dans ${svcFile}${CLI_NC}`
            );
        }
    }

    if (!options.dryRun) {
        await syncDenoLockfile(rootDir);
        console.log(
            `\n${CLI_GREEN}🎉 Version dev de shared déployée avec succès sur tous les services ciblés !${CLI_NC}`
        );
    } else {
        console.log(
            `\n${CLI_GREEN}ℹ️  Mode lecture seule terminé. Relancez sans --dry-run pour appliquer.${CLI_NC}`
        );
    }
}

async function runStandardMode(rootDir: string, options: UpdateDepsOptions): Promise<void> {
    console.log(
        `${CLI_BLUE}${CLI_BOLD}🛡️  Vérification des dépendances (Sécurité Chaîne d'Approvisionnement)${CLI_NC}`
    );
    console.log(
        `   • Cooldown de sécurité : ${CLI_YELLOW}${options.cooldownDays} jours${CLI_NC} (les paquets publiés il y a moins de ${options.cooldownDays}j sont ignorés)`
    );
    console.log(`   • Cible semver          : ${CLI_YELLOW}${options.target}${CLI_NC}`);
    console.log(
        options.dryRun
            ? `   • Mode                  : ${CLI_BLUE}Lecture seule (Dry-Run)${CLI_NC}`
            : `   • Mode                  : ${CLI_GREEN}Mise à jour en place (-u)${CLI_NC}`
    );

    const packageFiles = await resolveStandardPackageFiles(rootDir, options.project);
    console.log(`   • Fichiers ciblés       : ${packageFiles.join(" ")}\n`);

    const ncuArgs = [
        "--packageManager",
        "deno",
        "--target",
        options.target,
        "--cooldown",
        String(options.cooldownDays),
        "--format",
        "cooldown",
        ...(options.dryRun ? [] : ["-u"]),
    ];

    const ncuCandidates = getNcuCandidates();
    for (const targetFile of packageFiles) {
        console.log(`${CLI_BLUE}▶ Analyse de : ${targetFile}${CLI_NC}`);
        const code = await runInheritedWithCandidates(
            ncuCandidates,
            ["--packageFile", targetFile, ...ncuArgs],
            rootDir
        );
        if (code !== 0) {
            throw new Error(`Échec de npm-check-updates sur ${targetFile} (code ${code}).`);
        }
    }

    if (!options.dryRun) {
        await syncDenoLockfile(rootDir);
    } else {
        console.log(
            `\n${CLI_GREEN}ℹ️  Mode lecture seule terminé. Pour appliquer les mises à jour, relancez sans --dry-run ou via 'make update'.${CLI_NC}`
        );
    }
}

/** Point d'entrée réutilisable pour update-dependencies.ts et check-updates.ts. */
export async function runUpdateDependencies(args: readonly string[]): Promise<number> {
    let options: UpdateDepsOptions;
    try {
        options = parseUpdateDepsArgs(args, {
            cooldownDays: Deno.env.get("COOLDOWN_DAYS"),
            target: Deno.env.get("TARGET"),
        });
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error(`${CLI_RED}${msg}${CLI_NC}`);
        printUsage(1);
    }

    if (options.help) {
        printUsage(0);
    }

    const rootDir = resolve(fileURLToPath(new URL("../", import.meta.url)));

    try {
        if (options.devMode) {
            await runDevMode(rootDir, options);
        } else {
            await runStandardMode(rootDir, options);
        }
        return 0;
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error(`${CLI_RED}❌ ${msg}${CLI_NC}`);
        return 1;
    }
}

if (import.meta.main) {
    const exitCode = await runUpdateDependencies(Deno.args);
    Deno.exit(exitCode);
}
