import { assertEquals, assertThrows } from "jsr:@std/assert";
import { buildSshBaseArgs } from "./lib/hetzner-ssh.ts";
import {
    buildLocalRestoreScript,
    buildRemoteDumpCommand,
    buildRemoteInspectCommand,
    formatTimestampForFilename,
    isValidGzipHeader,
    parseSyncDbArgs,
} from "./sync-db-from-hetzner.ts";

Deno.test("parseSyncDbArgs - analyse toutes les options CLI", () => {
    const def = parseSyncDbArgs([]);
    assertEquals(def.dryRun, false);
    assertEquals(def.noBackup, false);
    assertEquals(def.keepBotRunning, false);
    assertEquals(def.fromFile, undefined);

    const parsed = parseSyncDbArgs([
        "--",
        "--dry-run",
        "--no-backup",
        "--keep-bot-running",
        "--from-file",
        "backups/test.archive.gz",
    ]);
    assertEquals(parsed.dryRun, true);
    assertEquals(parsed.noBackup, true);
    assertEquals(parsed.keepBotRunning, true);
    assertEquals(parsed.fromFile, "backups/test.archive.gz");

    assertThrows(() => parseSyncDbArgs(["--from-file"]), Error);
    assertThrows(() => parseSyncDbArgs(["--unknown-flag"]), Error);
});

Deno.test("buildSshBaseArgs & commandes distantes - construit des commandes sûres et échappées", () => {
    const sshArgs = buildSshBaseArgs(
        {
            host: "root@10.0.0.1",
            cleanPath: "/opt/copy-trading",
            port: "2222",
            sshKey: "C:\\Users\\test\\.ssh\\hetzner",
        },
        { acceptNewHostKey: true }
    );
    assertEquals(sshArgs, [
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-p",
        "2222",
        "-i",
        "C:\\Users\\test\\.ssh\\hetzner",
    ]);

    const inspectCmd = buildRemoteInspectCommand("/opt/copy-trading");
    assertEquals(inspectCmd.includes("'/opt/copy-trading'"), true);
    assertEquals(inspectCmd.includes("docker compose ps -q mongodb"), true);
    assertEquals(inspectCmd.includes("base64 -d"), true);

    const dumpCmd = buildRemoteDumpCommand("/opt/copy-trading");
    assertEquals(dumpCmd.includes('docker exec "$CID"'), true);
    assertEquals(dumpCmd.includes("base64 -d"), true);
});

Deno.test("buildLocalRestoreScript & validateurs - gère le remapping DB et l'en-tête gzip", () => {
    const sameDb = buildLocalRestoreScript("polymarket_copy", "polymarket_copy");
    assertEquals(sameDb.includes("--drop --archive --gzip"), true);
    assertEquals(sameDb.includes("--nsFrom"), false);

    const diffDb = buildLocalRestoreScript("semiprod_db", "polymarket_copy");
    assertEquals(diffDb.includes('--nsFrom="semiprod_db.*"'), true);
    assertEquals(diffDb.includes('--nsTo="polymarket_copy.*"'), true);

    assertEquals(isValidGzipHeader(new Uint8Array([0x1f, 0x8b, 0x08])), true);
    assertEquals(isValidGzipHeader(new Uint8Array([0x7b, 0x22])), false);
    assertEquals(isValidGzipHeader(new Uint8Array([0x1f])), false);

    const formatted = formatTimestampForFilename(new Date(2026, 10, 29, 9, 5, 3));
    assertEquals(formatted, "20261129-090503");
});
