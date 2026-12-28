import { assertEquals, assertThrows } from "jsr:@std/assert";
import { buildSshBaseArgs } from "./lib/hetzner-ssh.ts";
import {
    buildLocalRestoreScript,
    buildRemoteContainerFindSnippet,
    buildRemoteDumpCommand,
    buildRemoteInspectCommand,
    DEFAULT_REMOTE_DB,
    DEFAULT_REMOTE_STACK,
    formatTimestampForFilename,
    isValidGzipHeader,
    MONGOSH_SNAPSHOT_EVAL,
    parseSyncDbArgs,
} from "./sync-db-from-hetzner.ts";

function decodeEmbeddedBase64(command: string): string {
    const match = command.match(/(?:echo )([A-Za-z0-9+/=]+)(?: \| base64 -d)/);
    if (!match?.[1]) {
        throw new Error(`No embedded base64 payload found in: ${command}`);
    }
    return atob(match[1]);
}

Deno.test("parseSyncDbArgs - analyse toutes les options CLI et env", () => {
    const def = parseSyncDbArgs([], {});
    assertEquals(def.dryRun, false);
    assertEquals(def.noBackup, false);
    assertEquals(def.keepBotRunning, false);
    assertEquals(def.fromFile, undefined);
    assertEquals(def.remoteStack, DEFAULT_REMOTE_STACK);
    assertEquals(def.remoteStack, "shared-data");
    assertEquals(def.remoteDb, DEFAULT_REMOTE_DB);
    assertEquals(def.remoteDb, "polymarket_copy");

    const fromEnv = parseSyncDbArgs([], {
        REMOTE_MONGO_STACK: "lotso",
        REMOTE_MONGO_DB: "polymarket_staging",
    });
    assertEquals(fromEnv.remoteStack, "lotso");
    assertEquals(fromEnv.remoteDb, "polymarket_staging");

    const parsed = parseSyncDbArgs(
        [
            "--",
            "--dry-run",
            "--no-backup",
            "--keep-bot-running",
            "--from-file",
            "backups/test.archive.gz",
            "--remote-stack",
            "mongodb",
            "--remote-db",
            "polymarket_custom",
        ],
        { REMOTE_MONGO_STACK: "ignored", REMOTE_MONGO_DB: "ignored" }
    );
    assertEquals(parsed.dryRun, true);
    assertEquals(parsed.noBackup, true);
    assertEquals(parsed.keepBotRunning, true);
    assertEquals(parsed.fromFile, "backups/test.archive.gz");
    assertEquals(parsed.remoteStack, "mongodb");
    assertEquals(parsed.remoteDb, "polymarket_custom");

    assertThrows(() => parseSyncDbArgs(["--from-file"], {}), Error);
    assertThrows(() => parseSyncDbArgs(["--remote-stack"], {}), Error);
    assertThrows(() => parseSyncDbArgs(["--remote-db"], {}), Error);
    assertThrows(() => parseSyncDbArgs(["--remote-stack", "shared-data;id"], {}), Error);
    assertThrows(() => parseSyncDbArgs(["--remote-db", "admin"], {}), Error);
    assertThrows(() => parseSyncDbArgs(["--unknown-flag"], {}), Error);
});

Deno.test("buildSshBaseArgs & commandes distantes - cible shared-data_mongodb, polymarket_copy et *_FILE", () => {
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
    assertEquals(inspectCmd.includes("shared-data_mongodb"), true);
    assertEquals(inspectCmd.includes("com.docker.stack.namespace=shared-data"), true);
    assertEquals(inspectCmd.includes("docker compose ps -q mongodb"), false);
    assertEquals(inspectCmd.includes("base64 -d"), true);

    const inspectScript = decodeEmbeddedBase64(inspectCmd);
    assertEquals(inspectScript.includes("DB='polymarket_copy'"), true);
    assertEquals(inspectScript.includes("MONGO_INITDB_DATABASE"), false);
    assertEquals(inspectScript.includes("MONGO_INITDB_ROOT_USERNAME_FILE"), true);
    assertEquals(inspectScript.includes("MONGO_INITDB_ROOT_PASSWORD_FILE"), true);
    assertEquals(inspectScript.includes("/run/secrets/shared_mongo_root_user"), true);
    assertEquals(inspectScript.includes("/run/secrets/shared_mongo_root_pass"), true);
    assertEquals(inspectScript.includes("authSource=admin"), true);
    assertEquals(inspectScript.includes(" -p "), false);

    const dumpCmd = buildRemoteDumpCommand("/opt/copy-trading");
    assertEquals(dumpCmd.includes('docker exec "$CID"'), true);
    assertEquals(dumpCmd.includes("shared-data_mongodb"), true);
    assertEquals(dumpCmd.includes("base64 -d"), true);

    const dumpScript = decodeEmbeddedBase64(dumpCmd);
    assertEquals(dumpScript.includes("DB='polymarket_copy'"), true);
    assertEquals(dumpScript.includes("MONGO_INITDB_DATABASE"), false);
    assertEquals(dumpScript.includes("MONGO_INITDB_ROOT_USERNAME_FILE"), true);
    assertEquals(dumpScript.includes("MONGO_INITDB_ROOT_PASSWORD_FILE"), true);
    assertEquals(dumpScript.includes("/run/secrets/shared_mongo_root_user"), true);
    assertEquals(dumpScript.includes("/run/secrets/shared_mongo_root_pass"), true);
    assertEquals(dumpScript.includes("--authenticationDatabase admin"), true);
    assertEquals(dumpScript.includes('--config="$cfg"'), true);
    assertEquals(dumpScript.includes(' -p "$'), false);

    const legacyLookup = buildRemoteContainerFindSnippet("/opt/copy-trading", "mongodb");
    assertEquals(legacyLookup.includes("docker compose ps -q mongodb"), true);
});

Deno.test("buildLocalRestoreScript & validateurs - gère le remapping DB et l'en-tête gzip", () => {
    const sameDb = buildLocalRestoreScript("polymarket_copy", "polymarket_copy");
    assertEquals(sameDb.includes("--drop --archive --gzip"), true);
    assertEquals(sameDb.includes("--nsFrom"), false);
    assertEquals(sameDb.includes('--config="$cfg"'), true);
    assertEquals(sameDb.includes("MONGO_INITDB_ROOT_USERNAME_FILE"), true);
    assertEquals(sameDb.includes("MONGO_INITDB_ROOT_PASSWORD_FILE"), true);

    const diffDb = buildLocalRestoreScript("semiprod_db", "polymarket_copy");
    assertEquals(diffDb.includes('--nsFrom="semiprod_db.*"'), true);
    assertEquals(diffDb.includes('--nsTo="polymarket_copy.*"'), true);

    assertEquals(isValidGzipHeader(new Uint8Array([0x1f, 0x8b, 0x08])), true);
    assertEquals(isValidGzipHeader(new Uint8Array([0x7b, 0x22])), false);
    assertEquals(isValidGzipHeader(new Uint8Array([0x1f])), false);

    const formatted = formatTimestampForFilename(new Date(2026, 10, 29, 9, 5, 3));
    assertEquals(formatted, "20261129-090503");
});

function extractReadSecretFileFn(script: string): string {
    const match = script.match(/read_secret_file\(\) \{[\s\S]*?\n\}/);
    if (!match?.[0]) {
        throw new Error("Could not locate read_secret_file() in generated script");
    }
    return match[0];
}

async function runInSh(code: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const cmd = new Deno.Command("bash", {
        args: ["-e"],
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
        signal: AbortSignal.timeout(5000),
    });
    const child = cmd.spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(code));
    await writer.close();
    const out = await child.output();
    return {
        code: out.code,
        stdout: new TextDecoder().decode(out.stdout),
        stderr: new TextDecoder().decode(out.stderr),
    };
}

Deno.test("read_secret_file & EVAL - exécution réelle sh sans boucle infinie ni bad substitution", async () => {
    const dumpScript = decodeEmbeddedBase64(buildRemoteDumpCommand("/opt/copy-trading"));
    const readFn = extractReadSecretFileFn(dumpScript);

    const cases: readonly { readonly raw: string; readonly expected: string }[] = [
        { raw: "secret\r\n", expected: "secret" },
        { raw: "a'b\\c$d\"e`f:g #h\n", expected: "a'b\\c$d\"e`f:g #h" },
        { raw: "secret\n\r\n", expected: "secret" },
        { raw: "\r\n\r\n", expected: "" },
        { raw: "", expected: "" },
    ];

    for (const tc of cases) {
        const b64 = btoa(tc.raw);
        const res = await runInSh(
            [
                "set -eu",
                readFn,
                'tmp="$(mktemp)"',
                'trap \'rm -f "$tmp"\' EXIT',
                `printf '%s' '${b64}' | base64 -d > "$tmp"`,
                'out="$(read_secret_file "$tmp")"',
                'printf "OUT:%s:END" "$out"',
            ].join("\n")
        );
        assertEquals(res.code, 0, `stderr=${res.stderr}`);
        assertEquals(res.stdout, `OUT:${tc.expected}:END`);
    }

    const inspectScript = decodeEmbeddedBase64(buildRemoteInspectCommand("/opt/copy-trading"));
    const evalLine = inspectScript.split("\n").find((line) => line.startsWith("EVAL="));
    if (!evalLine) {
        throw new Error("Could not find EVAL= line in generated inspect script");
    }
    const evalRes = await runInSh(["set -eu", evalLine, 'printf "%s" "$EVAL"'].join("\n"));
    assertEquals(evalRes.code, 0, `stderr=${evalRes.stderr}`);
    assertEquals(evalRes.stderr, "");
    assertEquals(evalRes.stdout, MONGOSH_SNAPSHOT_EVAL);
});
