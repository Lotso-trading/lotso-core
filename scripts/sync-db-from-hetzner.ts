#!/usr/bin/env -S deno run -A
/**
 * Rapatrie la base MongoDB de semi-prod (serveur Hetzner via SSH) vers le
 * conteneur MongoDB Docker local (`polymarket-mongodb`).
 */

import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
    buildSshBaseArgs,
    CLI_BLUE,
    CLI_BOLD,
    CLI_GREEN,
    CLI_NC,
    CLI_RED,
    CLI_YELLOW,
    ensureSshAvailable,
    loadDeployConfig,
    parseEnvFile,
    printSshFailureHint,
    quoteRemotePath,
    statOrNull,
    validateHetznerConfig,
} from "./lib/hetzner-ssh.ts";

export interface SyncDbOptions {
    readonly dryRun: boolean;
    readonly noBackup: boolean;
    readonly keepBotRunning: boolean;
    readonly fromFile?: string;
}

export interface CollectionCount {
    readonly name: string;
    readonly count: number;
}

export interface MongoSnapshotSummary {
    readonly db: string;
    readonly collections: readonly CollectionCount[];
}

const LOCAL_MONGO_CONTAINER = "polymarket-mongodb";
const decoder = new TextDecoder();

function printUsage(exitCode: number): never {
    console.log(`${CLI_BOLD}Usage:${CLI_NC} deno task db:pull-semiprod [-- options]

${CLI_BOLD}Description:${CLI_NC}
  Extrait un dump compressé (.archive.gz) de la base MongoDB de semi-prod sur
  Hetzner via SSH, sauvegarde la base locale actuelle dans backups/, arrête le
  conteneur polymarket-bot local et restaure intégralement les collections (--drop).

${CLI_BOLD}Options:${CLI_NC}
  -n, --dry-run          Vérifie SSH et affiche les collections distantes vs locales sans écriture
      --no-backup        Ne sauvegarde pas la base locale avant --drop
      --keep-bot-running Laisse le conteneur polymarket-bot actif après l'import
      --from-file <path> Restaure directement une archive locale .archive.gz existante
  -h, --help             Affiche cette aide`);
    Deno.exit(exitCode);
}

export function parseSyncDbArgs(args: readonly string[]): SyncDbOptions {
    let dryRun = false;
    let noBackup = false;
    let keepBotRunning = false;
    let fromFile: string | undefined;

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        switch (arg) {
            case "--":
                break;
            case "-n":
            case "--dry-run":
                dryRun = true;
                break;
            case "--no-backup":
                noBackup = true;
                break;
            case "--keep-bot-running":
                keepBotRunning = true;
                break;
            case "--from-file": {
                const nextArg = args[i + 1];
                if (!nextArg || nextArg.startsWith("-")) {
                    throw new Error("L'option --from-file requiert un chemin de fichier.");
                }
                fromFile = nextArg;
                i++;
                break;
            }
            case "-h":
            case "--help":
                printUsage(0);
                break;
            default:
                throw new Error(`Option inconnue : ${arg}`);
        }
    }

    return { dryRun, noBackup, keepBotRunning, fromFile };
}

export function formatTimestampForFilename(date: Date = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return [
        date.getFullYear(),
        pad(date.getMonth() + 1),
        pad(date.getDate()),
        "-",
        pad(date.getHours()),
        pad(date.getMinutes()),
        pad(date.getSeconds()),
    ].join("");
}

export function isValidGzipHeader(bytes: Uint8Array): boolean {
    return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export function buildRemoteContainerFindSnippet(remotePath: string): string {
    const quotedDir = quoteRemotePath(remotePath);
    return [
        `cd ${quotedDir} 2>/dev/null || true`,
        `CID=$(docker compose ps -q mongodb 2>/dev/null | head -n1 || true)`,
        `if [ -z "$CID" ]; then CID=$(docker ps --filter "name=mongodb" --filter "status=running" --format "{{.ID}}" | head -n1); fi`,
        `if [ -z "$CID" ]; then echo "Aucun conteneur MongoDB actif trouvé sur Hetzner" >&2; exit 1; fi`,
    ].join("; ");
}

const MONGOSH_SNAPSHOT_EVAL =
    "const dbName = db.getName(); const cols = db.getCollectionNames().sort().map((n) => ({ name: n, count: db.getCollection(n).countDocuments() })); print(JSON.stringify({ db: dbName, collections: cols }));";

function buildContainerMongoShellScript(params: {
    readonly binary: "mongosh" | "mongodump" | "mongorestore";
    readonly dbInitLine?: string;
    readonly extraLines?: readonly string[];
    readonly toolArgs: string;
}): string {
    const authFlags =
        '-u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin';
    const lines: string[] = [];

    if (params.dbInitLine) {
        lines.push(params.dbInitLine);
        lines.push('if [ -z "$DB" ]; then DB="polymarket_copy"; fi');
    }
    if (params.extraLines) {
        lines.push(...params.extraLines);
    }

    lines.push(
        'if [ -n "$MONGO_INITDB_ROOT_USERNAME" ] && [ -n "$MONGO_INITDB_ROOT_PASSWORD" ]; then'
    );
    lines.push(`  exec ${params.binary} --quiet ${authFlags} ${params.toolArgs}`);
    lines.push("else");
    lines.push(`  exec ${params.binary} --quiet ${params.toolArgs}`);
    lines.push("fi");
    return lines.join("\n");
}

function buildInspectShellScript(dbInitLine: string): string {
    return buildContainerMongoShellScript({
        binary: "mongosh",
        dbInitLine,
        extraLines: [`EVAL=${JSON.stringify(MONGOSH_SNAPSHOT_EVAL)}`],
        toolArgs: '"$DB" --eval "$EVAL"',
    });
}

export function buildRemoteInspectCommand(remotePath: string): string {
    const findCid = buildRemoteContainerFindSnippet(remotePath);
    const encodedScript = btoa(buildInspectShellScript('DB="$MONGO_INITDB_DATABASE"'));
    return `${findCid}; echo ${encodedScript} | base64 -d | docker exec -i "$CID" sh -e`;
}

export function buildRemoteDumpCommand(remotePath: string): string {
    const findCid = buildRemoteContainerFindSnippet(remotePath);
    const innerScript = buildContainerMongoShellScript({
        binary: "mongodump",
        dbInitLine: 'DB="$MONGO_INITDB_DATABASE"',
        toolArgs: '--db "$DB" --archive --gzip',
    });
    const encodedScript = btoa(innerScript);
    return `${findCid}; docker exec "$CID" sh -ec "$(echo ${encodedScript} | base64 -d)"`;
}

export function buildLocalDumpScript(localDb: string): string {
    return buildContainerMongoShellScript({
        binary: "mongodump",
        dbInitLine: `DB=${JSON.stringify(localDb)}`,
        toolArgs: '--db "$DB" --archive --gzip',
    });
}

export function buildLocalRestoreScript(remoteDb: string, localDb: string): string {
    const nsArgs =
        remoteDb && localDb && remoteDb !== localDb
            ? `--nsFrom=${JSON.stringify(`${remoteDb}.*`)} --nsTo=${JSON.stringify(`${localDb}.*`)} `
            : "";

    return buildContainerMongoShellScript({
        binary: "mongorestore",
        toolArgs: `${nsArgs}--drop --archive --gzip`,
    });
}

async function runLocalCommand(args: readonly string[], cwd: string): Promise<number> {
    const cmd = new Deno.Command(args[0] ?? "", {
        args: args.slice(1),
        cwd,
        stdin: "null",
        stdout: "inherit",
        stderr: "inherit",
    });
    const status = await cmd.output();
    return status.code;
}

async function captureCommandStdout(
    bin: string,
    args: readonly string[],
    cwd: string
): Promise<{ code: number; stdout: string; stderr: string }> {
    const cmd = new Deno.Command(bin, {
        args: [...args],
        cwd,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
    });
    const output = await cmd.output();
    return {
        code: output.code,
        stdout: decoder.decode(output.stdout),
        stderr: decoder.decode(output.stderr),
    };
}

async function ensureLocalMongoHealthy(rootDir: string): Promise<void> {
    const upCode = await runLocalCommand(["docker", "compose", "up", "-d", "mongodb"], rootDir);
    if (upCode !== 0) {
        throw new Error("Impossible de démarrer le conteneur MongoDB local.");
    }

    for (let attempt = 0; attempt < 20; attempt++) {
        const res = await captureCommandStdout(
            "docker",
            ["inspect", "--format", "{{.State.Health.Status}}", LOCAL_MONGO_CONTAINER],
            rootDir
        );
        if (res.code === 0 && res.stdout.trim() === "healthy") {
            return;
        }
        await new Promise((r) => setTimeout(r, 1000));
    }

    throw new Error(`Le conteneur ${LOCAL_MONGO_CONTAINER} n'est pas devenu healthy à temps.`);
}

function parseSnapshotJsonOutput(stdout: string, sourceLabel: string): MongoSnapshotSummary {
    const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith("{") && l.endsWith("}"));
    const jsonLine = lines[lines.length - 1];
    if (!jsonLine) {
        throw new Error(`Réponse mongosh ${sourceLabel} inattendue : ${stdout}`);
    }
    return JSON.parse(jsonLine) as MongoSnapshotSummary;
}

async function getLocalMongoSnapshot(
    rootDir: string,
    localDb: string
): Promise<MongoSnapshotSummary> {
    const script = buildInspectShellScript(`DB=${JSON.stringify(localDb)}`);

    const res = await captureCommandStdout(
        "docker",
        ["exec", LOCAL_MONGO_CONTAINER, "sh", "-ec", script],
        rootDir
    );
    if (res.code !== 0) {
        throw new Error(`Erreur inspection MongoDB local : ${res.stderr.trim()}`);
    }

    return parseSnapshotJsonOutput(res.stdout, "locale");
}

async function getRemoteMongoSnapshot(
    sshBaseArgs: readonly string[],
    host: string,
    remotePath: string,
    rootDir: string
): Promise<MongoSnapshotSummary> {
    const cmd = buildRemoteInspectCommand(remotePath);
    const res = await captureCommandStdout("ssh", [...sshBaseArgs, host, cmd], rootDir);
    if (res.code !== 0) {
        if (res.stderr.trim()) {
            console.error(res.stderr.trim());
        }
        throw new Error("Impossible d'inspecter le conteneur MongoDB distant sur Hetzner.");
    }

    return parseSnapshotJsonOutput(res.stdout, "distante");
}

async function streamCommandStdoutToFile(
    bin: string,
    args: readonly string[],
    cwd: string,
    targetFile: string
): Promise<number> {
    const file = await Deno.open(targetFile, { write: true, create: true, truncate: true });
    let closed = false;
    try {
        const child = new Deno.Command(bin, {
            args: [...args],
            cwd,
            stdin: "null",
            stdout: "piped",
            stderr: "inherit",
        }).spawn();

        await child.stdout.pipeTo(file.writable);
        closed = true;
        const status = await child.status;
        return status.code;
    } finally {
        if (!closed) {
            file.close();
        }
    }
}

async function verifyArchiveFile(archivePath: string): Promise<number> {
    const info = await statOrNull(archivePath);
    if (!info?.isFile || info.size < 20) {
        throw new Error(`Archive MongoDB invalide ou vide : ${archivePath}`);
    }
    const fh = await Deno.open(archivePath, { read: true });
    try {
        const header = new Uint8Array(2);
        const read = await fh.read(header);
        if (read !== 2 || !isValidGzipHeader(header)) {
            throw new Error(`En-tête gzip (.archive.gz) invalide pour : ${archivePath}`);
        }
    } finally {
        fh.close();
    }
    return info.size;
}

async function restoreArchiveIntoLocalMongo(
    rootDir: string,
    archivePath: string,
    remoteDb: string,
    localDb: string
): Promise<void> {
    const restoreScript = buildLocalRestoreScript(remoteDb, localDb);
    const archiveBytes = await Deno.readFile(archivePath);

    const child = new Deno.Command("docker", {
        args: ["exec", "-i", LOCAL_MONGO_CONTAINER, "sh", "-ec", restoreScript],
        cwd: rootDir,
        stdin: "piped",
        stdout: "inherit",
        stderr: "inherit",
    }).spawn();

    await new Blob([archiveBytes]).stream().pipeTo(child.stdin);
    const status = await child.status;
    if (status.code !== 0) {
        throw new Error(`Échec de mongorestore local (code=${status.code}).`);
    }
}

function formatSizeMb(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function printSnapshotTable(title: string, snap: MongoSnapshotSummary): void {
    console.log(`   ${CLI_BOLD}${title}${CLI_NC} (base: ${snap.db})`);
    if (snap.collections.length === 0) {
        console.log("   • (aucune collection)");
        return;
    }
    for (const col of snap.collections) {
        console.log(`   • ${col.name.padEnd(18)} : ${col.count} document(s)`);
    }
}

async function main(): Promise<void> {
    const options = parseSyncDbArgs(Deno.args);
    const rootDir = resolve(fileURLToPath(new URL("../", import.meta.url)));

    const localEnv = await parseEnvFile(join(rootDir, ".env"));
    const localDb = localEnv.MONGO_INITDB_DATABASE?.trim() || "polymarket_copy";

    console.log(
        `${CLI_BLUE}${CLI_BOLD}🔄 Synchronisation MongoDB Semi-Prod -> Docker Local${CLI_NC}`
    );

    await ensureLocalMongoHealthy(rootDir);
    const localBefore = await getLocalMongoSnapshot(rootDir, localDb);
    printSnapshotTable("Base locale actuelle", localBefore);

    let remoteDb = localDb;
    let remoteSnapshot: MongoSnapshotSummary | null = null;
    let sshBaseArgs: string[] = [];
    let validatedHost = "";
    let validatedCleanPath = "";
    let usedExplicitKey = false;

    if (!options.fromFile) {
        await ensureSshAvailable();
        const rawConfig = await loadDeployConfig(rootDir);
        const config = await validateHetznerConfig(rawConfig);
        validatedHost = config.host;
        validatedCleanPath = config.cleanPath;
        usedExplicitKey = Boolean(config.sshKey);
        sshBaseArgs = buildSshBaseArgs(config, { acceptNewHostKey: true });

        console.log(
            `\n${CLI_BLUE}🔎 Inspection du MongoDB semi-prod (${validatedHost})...${CLI_NC}`
        );
        try {
            remoteSnapshot = await getRemoteMongoSnapshot(
                sshBaseArgs,
                validatedHost,
                validatedCleanPath,
                rootDir
            );
            remoteDb = remoteSnapshot.db;
            printSnapshotTable("Base semi-prod Hetzner", remoteSnapshot);
        } catch (err) {
            printSshFailureHint(usedExplicitKey);
            throw err;
        }
    } else {
        console.log(`\n${CLI_BLUE}📁 Mode fichier local : ${options.fromFile}${CLI_NC}`);
    }

    if (options.dryRun) {
        console.log(`\n${CLI_YELLOW}ℹ️  Dry-run terminé : aucune donnée locale modifiée.${CLI_NC}`);
        return;
    }

    const backupsDir = join(rootDir, "backups");
    await Deno.mkdir(backupsDir, { recursive: true });
    const ts = formatTimestampForFilename();

    if (!options.keepBotRunning) {
        console.log(`\n${CLI_BLUE}🛑 Arrêt du conteneur polymarket-bot local...${CLI_NC}`);
        const stopCode = await runLocalCommand(["docker", "compose", "stop", "bot"], rootDir);
        if (stopCode !== 0) {
            console.warn(
                `${CLI_YELLOW}⚠️  Impossible d'arrêter 'bot' (peut-être déjà arrêté).${CLI_NC}`
            );
        }
    }

    if (!options.noBackup) {
        const localBackupPath = join(backupsDir, `local-before-sync-${ts}.archive.gz`);
        console.log(`\n${CLI_BLUE}💾 Sauvegarde préalable locale -> ${localBackupPath}${CLI_NC}`);
        const dumpCode = await streamCommandStdoutToFile(
            "docker",
            ["exec", LOCAL_MONGO_CONTAINER, "sh", "-ec", buildLocalDumpScript(localDb)],
            rootDir,
            localBackupPath
        );
        if (dumpCode !== 0) {
            throw new Error(`Échec de la sauvegarde locale (code=${dumpCode}). Import annulé.`);
        }
        const backupSize = await verifyArchiveFile(localBackupPath);
        console.log(`   ${CLI_GREEN}✅ Backup local créé (${formatSizeMb(backupSize)})${CLI_NC}`);
    }

    const sourceArchivePath = options.fromFile
        ? resolve(rootDir, options.fromFile)
        : join(backupsDir, `semiprod-${ts}.archive.gz`);

    if (!options.fromFile) {
        console.log(
            `\n${CLI_BLUE}⬇️  Téléchargement du dump semi-prod -> ${sourceArchivePath}${CLI_NC}`
        );
        const remoteDumpCmd = buildRemoteDumpCommand(validatedCleanPath);
        const dumpExit = await streamCommandStdoutToFile(
            "ssh",
            [...sshBaseArgs, validatedHost, remoteDumpCmd],
            rootDir,
            sourceArchivePath
        );
        if (dumpExit !== 0) {
            printSshFailureHint(usedExplicitKey);
            throw new Error(`Échec du mongodump distant via SSH (code=${dumpExit}).`);
        }
    }

    const archiveSize = await verifyArchiveFile(sourceArchivePath);
    console.log(
        `   ${CLI_GREEN}✅ Archive semi-prod vérifiée (${formatSizeMb(archiveSize)})${CLI_NC}`
    );

    console.log(`\n${CLI_BLUE}📥 Restauration (--drop) dans ${LOCAL_MONGO_CONTAINER}...${CLI_NC}`);
    await restoreArchiveIntoLocalMongo(rootDir, sourceArchivePath, remoteDb, localDb);

    console.log(
        `\n${CLI_BLUE}🔁 Redémarrage de polymarket-api et contrôle de l'API/Dashboard...${CLI_NC}`
    );
    await runLocalCommand(["docker", "compose", "up", "-d", "api", "dashboard"], rootDir);
    await runLocalCommand(["docker", "compose", "restart", "api"], rootDir);

    const localAfter = await getLocalMongoSnapshot(rootDir, localDb);
    console.log("");
    printSnapshotTable("Base locale après import", localAfter);

    if (remoteSnapshot) {
        const afterMap = new Map(localAfter.collections.map((c) => [c.name, c.count]));
        const mismatches = remoteSnapshot.collections.filter(
            (rc) => (afterMap.get(rc.name) ?? 0) !== rc.count
        );
        if (mismatches.length > 0) {
            console.warn(
                `${CLI_YELLOW}⚠️  Différence détectée sur ${mismatches.map((m) => m.name).join(", ")} (normal si un index/écriture récente existait pendant le dump).${CLI_NC}`
            );
        }
    }

    console.log(
        `\n${CLI_GREEN}✅ Base semi-prod importée avec succès dans ${LOCAL_MONGO_CONTAINER} (${options.keepBotRunning ? "bot conservé actif" : "polymarket-bot maintenu arrêté"}).${CLI_NC}`
    );
}

if (import.meta.main) {
    main().catch((err: unknown) => {
        console.error(`${CLI_RED}❌ ${err instanceof Error ? err.message : String(err)}${CLI_NC}`);
        Deno.exit(1);
    });
}
