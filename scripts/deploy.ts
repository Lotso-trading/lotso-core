#!/usr/bin/env -S deno run -A
/**
 * Script de déploiement cross-platform (Windows, macOS, Linux) vers Hetzner.
 * Empaquette uniquement les fichiers requis par docker-compose.yml et les
 * Dockerfiles dans une archive .tar.gz en mémoire puis l'extrait via OpenSSH.
 */

import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
    buildSshBaseArgs,
    CLI_BLUE,
    CLI_BOLD,
    CLI_GREEN,
    CLI_NC,
    CLI_RED,
    CLI_YELLOW,
    type DeployConfig,
    ensureSshAvailable,
    loadDeployConfig,
    printSshFailureHint,
    quoteRemotePath,
    runSshCommand,
    statOrNull,
    type ValidatedHetznerConfig,
    validateHetznerConfig,
} from "./lib/hetzner-ssh.ts";

interface CliOptions {
    readonly dryRun: boolean;
    readonly runUp: boolean;
}

interface SyncFileEntry {
    readonly fullPath: string;
    readonly archivePath: string;
    readonly size: number;
    readonly mode: number;
    readonly mtimeSec: number;
}

const SYNC_PATHS = [
    "docker-compose.yml",
    ".dockerignore",
    "packages/shared/deno.json",
    "packages/shared/src",
    "services/api/Dockerfile",
    "services/api/deno.json",
    "services/api/src",
    "services/bot/Dockerfile",
    "services/bot/deno.json",
    "services/bot/src",
    "services/dashboard/Dockerfile",
    "services/dashboard/nginx.conf",
    "services/dashboard/dist",
] as const;

/**
 * Sous-dossiers synchronisés nettoyés sur la cible avant extraction
 * (reproduit `rsync --delete` sans toucher `.env` ni les overrides serveur).
 */
const SYNC_DIRS_TO_CLEAN = [
    "packages/shared/src",
    "services/api/src",
    "services/bot/src",
    "services/dashboard/dist",
] as const;

const EXCLUDED_EXACT_NAMES = new Set([
    "node_modules",
    ".git",
    ".env",
    ".DS_Store",
    ".deno",
    "coverage",
    "tests",
    "SPEC.md",
]);

function printUsage(exitCode: number): never {
    console.log(`${CLI_BOLD}Usage:${CLI_NC} deno task deploy [-- options] (ou deno run -A scripts/deploy.ts [options])

${CLI_BOLD}Description:${CLI_NC}
  Synchronise les fichiers utiles au déploiement Docker vers le serveur Hetzner
  (sans .env, .git, node_modules, docker-compose.override.yml ni fichiers locaux).
  Fonctionne nativement sous Windows, macOS et Linux avec OpenSSH uniquement.
  La configuration est lue depuis .env.deploy (voir .env.deploy.example) et peut
  être surchargée par variables d'environnement (DEPLOY_HOST, DEPLOY_PATH,
  DEPLOY_PORT, DEPLOY_SSH_KEY).

${CLI_BOLD}Options:${CLI_NC}
  -u, --up       Lance 'docker compose up -d --build' sur le serveur après la copie
  -n, --dry-run  Simule le transfert sans rien modifier sur le serveur
  -h, --help     Affiche cette aide

${CLI_BOLD}Exemples:${CLI_NC}
  .\\scripts\\deploy.cmd --dry-run
  .\\scripts\\deploy.cmd
  .\\scripts\\deploy.cmd --up
  deno task deploy:dry
  deno task deploy
  deno task deploy:up`);
    Deno.exit(exitCode);
}

function parseArgs(args: readonly string[]): CliOptions {
    let dryRun = false;
    let runUp = false;

    for (const arg of args) {
        switch (arg) {
            case "-u":
            case "--up":
                runUp = true;
                break;
            case "-n":
            case "--dry-run":
                dryRun = true;
                break;
            case "-h":
            case "--help":
                printUsage(0);
                break;
            default:
                console.error(`${CLI_RED}Option inconnue : ${arg}${CLI_NC}`);
                printUsage(1);
        }
    }

    return { dryRun, runUp };
}

async function validateDeployFiles(
    rootDir: string,
    rawConfig: DeployConfig
): Promise<ValidatedHetznerConfig> {
    const validated = await validateHetznerConfig(rawConfig);

    const distStat = await statOrNull(join(rootDir, "services/dashboard/dist"));
    if (!distStat?.isDirectory) {
        console.error(
            `${CLI_RED}❌ services/dashboard/dist introuvable (requis par services/dashboard/Dockerfile).${CLI_NC}`
        );
        console.error(
            `   Compilez d'abord le dashboard : ${CLI_YELLOW}deno task --cwd services/dashboard build${CLI_NC}`
        );
        Deno.exit(1);
    }

    for (const relPath of SYNC_PATHS) {
        const entryStat = await statOrNull(join(rootDir, relPath));
        if (!entryStat) {
            console.error(
                `${CLI_RED}❌ Fichier ou dossier requis introuvable : '${relPath}'${CLI_NC}`
            );
            Deno.exit(1);
        }
    }

    return validated;
}

function isExcludedName(name: string): boolean {
    if (EXCLUDED_EXACT_NAMES.has(name)) return true;
    if (name.startsWith(".env.")) return true;
    if (name.endsWith(".log")) return true;
    return false;
}

async function walkSyncPath(
    rootDir: string,
    posixRelPath: string,
    collected: SyncFileEntry[]
): Promise<void> {
    const fullPath = resolve(rootDir, posixRelPath);
    const stat = await Deno.stat(fullPath);

    if (stat.isFile) {
        const isExec =
            Deno.build.os !== "windows" && stat.mode !== null && (stat.mode & 0o111) !== 0;
        const mtimeMs = stat.mtime ? stat.mtime.getTime() : Date.now();
        collected.push({
            fullPath,
            archivePath: posixRelPath,
            size: stat.size,
            mode: isExec ? 0o755 : 0o644,
            mtimeSec: Math.floor(mtimeMs / 1000),
        });
        return;
    }

    if (stat.isDirectory) {
        for await (const entry of Deno.readDir(fullPath)) {
            if (isExcludedName(entry.name)) continue;
            await walkSyncPath(rootDir, `${posixRelPath}/${entry.name}`, collected);
        }
    }
}

/** Collecte les fichiers éligibles au déploiement selon la liste blanche et les exclusions. */
export async function collectSyncFiles(rootDir: string): Promise<SyncFileEntry[]> {
    const collected: SyncFileEntry[] = [];
    for (const relPath of SYNC_PATHS) {
        await walkSyncPath(rootDir, relPath, collected);
    }
    collected.sort((a, b) => a.archivePath.localeCompare(b.archivePath));
    return collected;
}

const encoder = new TextEncoder();

function writeAscii(buf: Uint8Array, offset: number, text: string, maxLen: number): void {
    const bytes = encoder.encode(text);
    buf.set(bytes.subarray(0, maxLen), offset);
}

function writeOctal(buf: Uint8Array, offset: number, value: number, width: number): void {
    const digits = Math.max(0, Math.floor(value))
        .toString(8)
        .padStart(width - 1, "0");
    writeAscii(buf, offset, digits.slice(-(width - 1)), width - 1);
    buf[offset + width - 1] = 0;
}

function splitUstarPath(posixPath: string): { prefix: string; name: string } | null {
    const fullBytes = encoder.encode(posixPath);
    if (fullBytes.length <= 100) {
        return { prefix: "", name: posixPath };
    }
    if (fullBytes.length > 256) {
        return null;
    }

    let slashIndex = posixPath.indexOf("/");
    while (slashIndex !== -1) {
        const prefix = posixPath.slice(0, slashIndex);
        const name = posixPath.slice(slashIndex + 1);
        if (
            encoder.encode(prefix).length <= 155 &&
            name.length > 0 &&
            encoder.encode(name).length <= 100
        ) {
            return { prefix, name };
        }
        slashIndex = posixPath.indexOf("/", slashIndex + 1);
    }

    return null;
}

function createUstarHeader(options: {
    name: string;
    prefix: string;
    mode: number;
    size: number;
    mtimeSec: number;
    typeflag: string;
}): Uint8Array {
    const header = new Uint8Array(512);
    writeAscii(header, 0, options.name, 100);
    writeOctal(header, 100, options.mode, 8);
    writeOctal(header, 108, 0, 8);
    writeOctal(header, 116, 0, 8);
    writeOctal(header, 124, options.size, 12);
    writeOctal(header, 136, options.mtimeSec, 12);
    header.fill(0x20, 148, 156);
    header[156] = options.typeflag.charCodeAt(0);
    writeAscii(header, 257, "ustar\0", 6);
    writeAscii(header, 263, "00", 2);
    if (options.prefix) {
        writeAscii(header, 345, options.prefix, 155);
    }

    let checksum = 0;
    for (const byte of header) {
        checksum += byte;
    }
    const chkStr = checksum.toString(8).padStart(6, "0");
    writeAscii(header, 148, chkStr, 6);
    header[154] = 0;
    header[155] = 0x20;

    return header;
}

function buildPaxPathRecord(posixPath: string): Uint8Array {
    const suffix = ` path=${posixPath}\n`;
    const suffixByteLen = encoder.encode(suffix).length;
    let totalLen = suffixByteLen + String(suffixByteLen).length;
    while (true) {
        const line = `${totalLen}${suffix}`;
        const byteLen = encoder.encode(line).length;
        if (byteLen === totalLen) {
            return encoder.encode(line);
        }
        totalLen = byteLen;
    }
}

function padTo512(chunks: Uint8Array[], dataLen: number): void {
    const remainder = dataLen % 512;
    if (remainder !== 0) {
        chunks.push(new Uint8Array(512 - remainder));
    }
}

/** Construit une archive .tar.gz POSIX (ustar/PAX) en mémoire pour les fichiers fournis. */
export async function buildTarGz(files: readonly SyncFileEntry[]): Promise<Uint8Array> {
    const tarChunks: Uint8Array[] = [];

    for (const file of files) {
        const content = await Deno.readFile(file.fullPath);
        const split = splitUstarPath(file.archivePath);

        if (split) {
            tarChunks.push(
                createUstarHeader({
                    name: split.name,
                    prefix: split.prefix,
                    mode: file.mode,
                    size: content.byteLength,
                    mtimeSec: file.mtimeSec,
                    typeflag: "0",
                })
            );
        } else {
            const paxData = buildPaxPathRecord(file.archivePath);
            const fallbackName = `PaxHeader/${file.archivePath.slice(-80)}`;
            tarChunks.push(
                createUstarHeader({
                    name: fallbackName,
                    prefix: "",
                    mode: 0o644,
                    size: paxData.byteLength,
                    mtimeSec: file.mtimeSec,
                    typeflag: "x",
                })
            );
            tarChunks.push(paxData);
            padTo512(tarChunks, paxData.byteLength);

            tarChunks.push(
                createUstarHeader({
                    name: file.archivePath.slice(-99),
                    prefix: "",
                    mode: file.mode,
                    size: content.byteLength,
                    mtimeSec: file.mtimeSec,
                    typeflag: "0",
                })
            );
        }

        tarChunks.push(content);
        padTo512(tarChunks, content.byteLength);
    }

    // Fin d'archive TAR standard : deux blocs de 512 octets à zéro
    tarChunks.push(new Uint8Array(1024));

    const totalLen = tarChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const tarBuffer = new Uint8Array(totalLen);
    let offset = 0;
    for (const chunk of tarChunks) {
        tarBuffer.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return new Uint8Array(gzipSync(tarBuffer));
}

function buildRemoteExtractCommand(cleanPath: string): string {
    const remoteDir = quoteRemotePath(cleanPath);
    const dirsToClean = SYNC_DIRS_TO_CLEAN.map((dir) =>
        quoteRemotePath(`${cleanPath}/${dir}`)
    ).join(" ");

    return [
        `mkdir -p ${remoteDir}`,
        `tmp=$(mktemp)`,
        `trap 'rm -f "$tmp"' EXIT`,
        `cat > "$tmp"`,
        `tar -tzf "$tmp" >/dev/null`,
        `rm -rf ${dirsToClean}`,
        `tar -xzf "$tmp" -C ${remoteDir}`,
    ].join(" && ");
}

function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function main(): Promise<void> {
    const options = parseArgs(Deno.args);
    const rootDir = resolve(fileURLToPath(new URL("../", import.meta.url)));

    const rawConfig = await loadDeployConfig(rootDir);
    const config = await validateDeployFiles(rootDir, rawConfig);
    await ensureSshAvailable();

    const files = await collectSyncFiles(rootDir);
    const totalRawBytes = files.reduce((sum, file) => sum + file.size, 0);
    const sshBaseArgs = buildSshBaseArgs(config);

    console.log(`${CLI_BLUE}${CLI_BOLD}🚀 Déploiement vers Hetzner${CLI_NC}`);
    console.log(`   • Cible : ${CLI_BOLD}${config.host}:${config.cleanPath}/${CLI_NC}`);
    if (config.port) {
        console.log(`   • Port  : ${config.port}`);
    }
    console.log(
        `   • Auth  : ${config.sshKey ? config.sshKey : "ssh-agent / ~/.ssh/config / interactif"}`
    );
    console.log(`   • Files : ${files.length} fichier(s) (${formatSize(totalRawBytes)})`);
    if (options.dryRun) {
        console.log(`   • Mode  : ${CLI_YELLOW}Simulation (dry-run)${CLI_NC}`);
    }
    console.log("");

    if (options.dryRun) {
        for (const file of files) {
            console.log(`   ${file.archivePath}`);
        }
        console.log(
            `\n${CLI_YELLOW}ℹ️  Simulation terminée (aucune modification effectuée sur le serveur).${CLI_NC}`
        );
        if (options.runUp) {
            const remoteDir = quoteRemotePath(config.cleanPath);
            const remoteUpCmd = `cd ${remoteDir} && docker compose up -d --build`;
            const previewArgs = sshBaseArgs.map((arg) => (arg.includes(" ") ? `"${arg}"` : arg));
            const previewSsh = ["ssh", ...previewArgs, config.host].join(" ");
            console.log("   Commande distante qui serait exécutée :");
            console.log(`   ${CLI_BLUE}${previewSsh} "${remoteUpCmd}"${CLI_NC}`);
        }
        return;
    }

    console.log(`${CLI_BLUE}📦 Préparation de l'archive compressée...${CLI_NC}`);
    const archiveBytes = await buildTarGz(files);
    console.log(
        `   • Archive prête : ${formatSize(archiveBytes.byteLength)} (${files.length} fichier(s))\n`
    );

    console.log(`${CLI_BLUE}📤 Préparation du dossier cible sur ${config.host}...${CLI_NC}`);
    const mkdirExitCode = await runSshCommand({
        sshBaseArgs,
        host: config.host,
        remoteCommand: `mkdir -p ${quoteRemotePath(config.cleanPath)}`,
    });

    if (mkdirExitCode !== 0) {
        printSshFailureHint(Boolean(config.sshKey));
        Deno.exit(mkdirExitCode);
    }

    console.log(`${CLI_BLUE}📤 Transfert et synchronisation sur ${config.host}...${CLI_NC}`);
    const extractExitCode = await runSshCommand({
        sshBaseArgs,
        host: config.host,
        remoteCommand: buildRemoteExtractCommand(config.cleanPath),
        stdinPayload: archiveBytes,
    });

    if (extractExitCode !== 0) {
        printSshFailureHint(Boolean(config.sshKey));
        Deno.exit(extractExitCode);
    }

    console.log(
        `\n${CLI_GREEN}✅ Fichiers synchronisés sur ${config.host}:${config.cleanPath}/${CLI_NC}`
    );

    if (options.runUp) {
        console.log(
            `\n${CLI_BLUE}${CLI_BOLD}🐳 Reconstruction et redémarrage des conteneurs sur Hetzner...${CLI_NC}`
        );
        const remoteDir = quoteRemotePath(config.cleanPath);
        const upExitCode = await runSshCommand({
            sshBaseArgs,
            host: config.host,
            remoteCommand: `cd ${remoteDir} && docker compose up -d --build`,
        });

        if (upExitCode !== 0) {
            console.error(
                `\n${CLI_RED}❌ Échec de 'docker compose up -d --build' sur Hetzner.${CLI_NC}`
            );
            Deno.exit(upExitCode);
        }

        console.log(
            `\n${CLI_GREEN}✅ Stack Docker mise à jour et redémarrée sur Hetzner.${CLI_NC}`
        );
    }
}

if (import.meta.main) {
    await main();
}
