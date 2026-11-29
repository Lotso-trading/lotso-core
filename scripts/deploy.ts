#!/usr/bin/env -S deno run -A
/**
 * Script de déploiement cross-platform (Windows, macOS, Linux) vers Hetzner.
 * Empaquette uniquement les fichiers requis par docker-compose.yml et les
 * Dockerfiles dans une archive .tar.gz en mémoire puis l'extrait via OpenSSH.
 */

import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

interface CliOptions {
    readonly dryRun: boolean;
    readonly runUp: boolean;
}

interface DeployConfig {
    readonly host: string;
    readonly path: string;
    readonly port: string;
    readonly sshKey: string;
}

interface ValidatedConfig {
    readonly host: string;
    readonly cleanPath: string;
    readonly port: string;
    readonly sshKey: string;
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

const useColors = !Deno.noColor && Deno.stdout.isTerminal();
const RED = useColors ? "\x1b[0;31m" : "";
const GREEN = useColors ? "\x1b[0;32m" : "";
const YELLOW = useColors ? "\x1b[1;33m" : "";
const BLUE = useColors ? "\x1b[0;34m" : "";
const BOLD = useColors ? "\x1b[1m" : "";
const NC = useColors ? "\x1b[0m" : "";

const encoder = new TextEncoder();

function printUsage(exitCode: number): never {
    console.log(`${BOLD}Usage:${NC} deno task deploy [-- options] (ou deno run -A scripts/deploy.ts [options])

${BOLD}Description:${NC}
  Synchronise les fichiers utiles au déploiement Docker vers le serveur Hetzner
  (sans .env, .git, node_modules, docker-compose.override.yml ni fichiers locaux).
  Fonctionne nativement sous Windows, macOS et Linux avec OpenSSH uniquement.
  La configuration est lue depuis .env.deploy (voir .env.deploy.example) et peut
  être surchargée par variables d'environnement (DEPLOY_HOST, DEPLOY_PATH,
  DEPLOY_PORT, DEPLOY_SSH_KEY).

${BOLD}Options:${NC}
  -u, --up       Lance 'docker compose up -d --build' sur le serveur après la copie
  -n, --dry-run  Simule le transfert sans rien modifier sur le serveur
  -h, --help     Affiche cette aide

${BOLD}Exemples:${NC}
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
                console.error(`${RED}Option inconnue : ${arg}${NC}`);
                printUsage(1);
        }
    }

    return { dryRun, runUp };
}

function getHomeDir(): string {
    return (
        Deno.env.get("HOME") ||
        Deno.env.get("USERPROFILE") ||
        `${Deno.env.get("HOMEDRIVE") ?? ""}${Deno.env.get("HOMEPATH") ?? ""}`
    );
}

function expandTilde(inputPath: string): string {
    if (!inputPath) return "";
    const homeDir = getHomeDir();
    if (!homeDir) return inputPath;

    if (inputPath === "~") return homeDir;
    if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
        return join(homeDir, inputPath.slice(2));
    }
    return inputPath;
}

function stripEnvQuotes(rawValue: string): string {
    const trimmed = rawValue.trim();
    if (trimmed.length >= 2) {
        const first = trimmed[0];
        const last = trimmed[trimmed.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
            return trimmed.slice(1, -1);
        }
    }
    const inlineCommentIndex = trimmed.indexOf(" #");
    return (inlineCommentIndex >= 0 ? trimmed.slice(0, inlineCommentIndex) : trimmed).trim();
}

async function parseEnvFile(filePath: string): Promise<Record<string, string>> {
    const values: Record<string, string> = {};
    try {
        const content = await Deno.readTextFile(filePath);
        for (const rawLine of content.split(/\r?\n/)) {
            let line = rawLine.trim();
            if (!line || line.startsWith("#")) continue;
            if (line.startsWith("export ")) {
                line = line.slice("export ".length).trim();
            }
            const eqIndex = line.indexOf("=");
            if (eqIndex <= 0) continue;
            const key = line.slice(0, eqIndex).trim();
            const value = stripEnvQuotes(line.slice(eqIndex + 1));
            values[key] = value;
        }
    } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) {
            throw error;
        }
    }
    return values;
}

async function loadDeployConfig(rootDir: string): Promise<DeployConfig> {
    const envFromFile = await parseEnvFile(join(rootDir, ".env.deploy"));

    const pick = (name: string): string => {
        const fromEnv = Deno.env.get(name)?.trim();
        if (fromEnv) return fromEnv;
        return envFromFile[name]?.trim() ?? "";
    };

    return {
        host: pick("DEPLOY_HOST"),
        path: pick("DEPLOY_PATH"),
        port: pick("DEPLOY_PORT"),
        sshKey: expandTilde(pick("DEPLOY_SSH_KEY")),
    };
}

async function statOrNull(targetPath: string): Promise<Deno.FileInfo | null> {
    try {
        return await Deno.stat(targetPath);
    } catch (error) {
        if (error instanceof Deno.errors.NotFound) {
            return null;
        }
        throw error;
    }
}

function printMissingSshKeyHelp(sshKeyPath: string): void {
    console.error(`${RED}❌ Clé SSH introuvable : '${sshKeyPath}'${NC}`);
    console.error(
        `   Sous Windows, Termius stocke ses clés dans son agent interne isolé et ne les expose pas à OpenSSH (${YELLOW}ssh.exe${NC}).`
    );
    console.error("   Deux options pour configurer l'accès :");
    console.error(
        `   1. Créez une clé dédiée Windows puis autorisez-la depuis votre session Termius sur le serveur :`
    );
    console.error(`      ${YELLOW}ssh-keygen -t ed25519 -f "$HOME\\.ssh\\hetzner_key"${NC}`);
    console.error(
        `      (Copiez ensuite le contenu de ${YELLOW}.pub${NC} dans ${YELLOW}~/.ssh/authorized_keys${NC} sur le serveur via Termius)`
    );
    console.error(
        `   2. Ou commentez ${YELLOW}DEPLOY_SSH_KEY${NC} dans ${YELLOW}.env.deploy${NC} pour utiliser ${YELLOW}ssh-agent${NC}, ${YELLOW}~/.ssh/config${NC} ou l'auth interactive.`
    );
}

async function validateConfig(rootDir: string, config: DeployConfig): Promise<ValidatedConfig> {
    if (!config.host || !config.path) {
        console.error(
            `${RED}❌ Configuration de déploiement incomplète (DEPLOY_HOST et DEPLOY_PATH requis).${NC}`
        );
        console.error(
            `   Copiez ${YELLOW}.env.deploy.example${NC} vers ${YELLOW}.env.deploy${NC} et renseignez votre serveur Hetzner.`
        );
        Deno.exit(1);
    }

    if (config.port) {
        const portNum = Number(config.port);
        if (!/^\d+$/.test(config.port) || portNum < 1 || portNum > 65535) {
            console.error(
                `${RED}❌ DEPLOY_PORT invalide : '${config.port}' (un numéro de port entre 1 et 65535 est attendu).${NC}`
            );
            Deno.exit(1);
        }
    }

    if (config.sshKey) {
        try {
            const keyStat = await statOrNull(config.sshKey);
            if (!keyStat?.isFile) {
                printMissingSshKeyHelp(config.sshKey);
                Deno.exit(1);
            }
        } catch (error) {
            if (error instanceof Deno.errors.PermissionDenied) {
                console.error(
                    `${RED}❌ Accès refusé lors de la lecture de la clé SSH : '${config.sshKey}'${NC}`
                );
                console.error(
                    `   Vérifiez les permissions du fichier ou commentez ${YELLOW}DEPLOY_SSH_KEY${NC} dans ${YELLOW}.env.deploy${NC}.`
                );
                Deno.exit(1);
            }
            throw error;
        }
    }

    let cleanPath = config.path.replaceAll("\\", "/");
    while (cleanPath.endsWith("/")) {
        cleanPath = cleanPath.slice(0, -1);
    }

    if (!cleanPath || cleanPath === "." || cleanPath === "..") {
        console.error(`${RED}❌ DEPLOY_PATH invalide ou dangereux : '${config.path}'${NC}`);
        Deno.exit(1);
    }

    const distStat = await statOrNull(join(rootDir, "services/dashboard/dist"));
    if (!distStat?.isDirectory) {
        console.error(
            `${RED}❌ services/dashboard/dist introuvable (requis par services/dashboard/Dockerfile).${NC}`
        );
        console.error(
            `   Compilez d'abord le dashboard : ${YELLOW}deno task --cwd services/dashboard build${NC}`
        );
        Deno.exit(1);
    }

    for (const relPath of SYNC_PATHS) {
        const entryStat = await statOrNull(join(rootDir, relPath));
        if (!entryStat) {
            console.error(`${RED}❌ Fichier ou dossier requis introuvable : '${relPath}'${NC}`);
            Deno.exit(1);
        }
    }

    return {
        host: config.host,
        cleanPath,
        port: config.port,
        sshKey: config.sshKey,
    };
}

async function ensureSshAvailable(): Promise<void> {
    try {
        const cmd = new Deno.Command("ssh", {
            args: ["-V"],
            stdin: "null",
            stdout: "null",
            stderr: "null",
        });
        await cmd.output();
    } catch (error) {
        if (error instanceof Deno.errors.NotFound) {
            console.error(`${RED}❌ Commande requise introuvable : ssh${NC}`);
            console.error(
                `   Sous Windows, activez la fonctionnalité facultative ${YELLOW}Client OpenSSH${NC} (ou vérifiez C:\\Windows\\System32\\OpenSSH\\).`
            );
            Deno.exit(1);
        }
        throw error;
    }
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

function writeAscii(buf: Uint8Array, offset: number, text: string, maxLen: number): void {
    const bytes = encoder.encode(text);
    buf.set(bytes.subarray(0, maxLen), offset);
}

function writeOctal(buf: Uint8Array, offset: number, value: number, width: number): void {
    const digits = Math.max(0, Math.floor(value)).toString(8).padStart(width - 1, "0");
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

function quotePosixLiteral(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`;
}

function quoteRemotePath(cleanPath: string): string {
    if (cleanPath === "~") return '"$HOME"';
    if (cleanPath.startsWith("~/")) {
        return `"$HOME"/${quotePosixLiteral(cleanPath.slice(2))}`;
    }
    return quotePosixLiteral(cleanPath);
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

function buildSshBaseArgs(config: ValidatedConfig): string[] {
    const args: string[] = [];
    if (config.port) {
        args.push("-p", config.port);
    }
    if (config.sshKey) {
        args.push("-i", config.sshKey);
    }
    return args;
}

async function runSshCommand(options: {
    sshBaseArgs: readonly string[];
    host: string;
    remoteCommand: string;
    stdinPayload?: Uint8Array;
}): Promise<number> {
    const hasPayload = options.stdinPayload !== undefined;
    const cmd = new Deno.Command("ssh", {
        args: [...options.sshBaseArgs, options.host, options.remoteCommand],
        stdin: hasPayload ? "piped" : "inherit",
        stdout: "inherit",
        stderr: "inherit",
    });

    const child = cmd.spawn();

    if (options.stdinPayload) {
        const writer = child.stdin.getWriter();
        await writer.write(options.stdinPayload);
        await writer.close();
    }

    const status = await child.status;
    return status.code;
}

function printSshFailureHint(usedExplicitKey: boolean): void {
    console.error(`\n${RED}❌ Échec de la connexion ou de la commande SSH.${NC}`);
    console.error("   Vérifications utiles sous Windows :");
    console.error(`   • Tunnel VPN / WireGuard actif si l'IP est privée (ex: ${YELLOW}10.0.0.1${NC}).`);
    if (!usedExplicitKey) {
        console.error(
            `   • Clé SSH Windows : Termius garde ses clés en interne et ne les partage pas avec ${YELLOW}ssh.exe${NC}.`
        );
        console.error(
            `     Vérifiez ${YELLOW}ssh-add -l${NC} ou autorisez une clé Windows (${YELLOW}ssh-keygen -t ed25519${NC}) dans ${YELLOW}~/.ssh/authorized_keys${NC} via Termius.`
        );
    }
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
    const config = await validateConfig(rootDir, rawConfig);
    await ensureSshAvailable();

    const files = await collectSyncFiles(rootDir);
    const totalRawBytes = files.reduce((sum, file) => sum + file.size, 0);
    const sshBaseArgs = buildSshBaseArgs(config);

    console.log(`${BLUE}${BOLD}🚀 Déploiement vers Hetzner${NC}`);
    console.log(`   • Cible : ${BOLD}${config.host}:${config.cleanPath}/${NC}`);
    if (config.port) {
        console.log(`   • Port  : ${config.port}`);
    }
    console.log(
        `   • Auth  : ${config.sshKey ? config.sshKey : "ssh-agent / ~/.ssh/config / interactif"}`
    );
    console.log(`   • Files : ${files.length} fichier(s) (${formatSize(totalRawBytes)})`);
    if (options.dryRun) {
        console.log(`   • Mode  : ${YELLOW}Simulation (dry-run)${NC}`);
    }
    console.log("");

    if (options.dryRun) {
        for (const file of files) {
            console.log(`   ${file.archivePath}`);
        }
        console.log(
            `\n${YELLOW}ℹ️  Simulation terminée (aucune modification effectuée sur le serveur).${NC}`
        );
        if (options.runUp) {
            const remoteDir = quoteRemotePath(config.cleanPath);
            const remoteUpCmd = `cd ${remoteDir} && docker compose up -d --build`;
            const previewArgs = sshBaseArgs.map((arg) => (arg.includes(" ") ? `"${arg}"` : arg));
            const previewSsh = ["ssh", ...previewArgs, config.host].join(" ");
            console.log("   Commande distante qui serait exécutée :");
            console.log(`   ${BLUE}${previewSsh} "${remoteUpCmd}"${NC}`);
        }
        return;
    }

    console.log(`${BLUE}📦 Préparation de l'archive compressée...${NC}`);
    const archiveBytes = await buildTarGz(files);
    console.log(
        `   • Archive prête : ${formatSize(archiveBytes.byteLength)} (${files.length} fichier(s))\n`
    );

    console.log(`${BLUE}📤 Préparation du dossier cible sur ${config.host}...${NC}`);
    const mkdirExitCode = await runSshCommand({
        sshBaseArgs,
        host: config.host,
        remoteCommand: `mkdir -p ${quoteRemotePath(config.cleanPath)}`,
    });

    if (mkdirExitCode !== 0) {
        printSshFailureHint(Boolean(config.sshKey));
        Deno.exit(mkdirExitCode);
    }

    console.log(`${BLUE}📤 Transfert et synchronisation sur ${config.host}...${NC}`);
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

    console.log(`\n${GREEN}✅ Fichiers synchronisés sur ${config.host}:${config.cleanPath}/${NC}`);

    if (options.runUp) {
        console.log(
            `\n${BLUE}${BOLD}🐳 Reconstruction et redémarrage des conteneurs sur Hetzner...${NC}`
        );
        const remoteDir = quoteRemotePath(config.cleanPath);
        const upExitCode = await runSshCommand({
            sshBaseArgs,
            host: config.host,
            remoteCommand: `cd ${remoteDir} && docker compose up -d --build`,
        });

        if (upExitCode !== 0) {
            console.error(`\n${RED}❌ Échec de 'docker compose up -d --build' sur Hetzner.${NC}`);
            Deno.exit(upExitCode);
        }

        console.log(`\n${GREEN}✅ Stack Docker mise à jour et redémarrée sur Hetzner.${NC}`);
    }
}

if (import.meta.main) {
    await main();
}
