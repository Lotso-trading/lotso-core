import { join } from "node:path";

export interface DeployConfig {
    readonly host: string;
    readonly path: string;
    readonly port: string;
    readonly sshKey: string;
}

export interface ValidatedHetznerConfig {
    readonly host: string;
    readonly cleanPath: string;
    readonly port: string;
    readonly sshKey: string;
}

export interface SshCommandOptions {
    readonly sshBaseArgs: readonly string[];
    readonly host: string;
    readonly remoteCommand: string;
    readonly stdinPayload?: Uint8Array;
}

const useColors = !Deno.noColor && Deno.stdout.isTerminal();
export const CLI_RED = useColors ? "\x1b[0;31m" : "";
export const CLI_GREEN = useColors ? "\x1b[0;32m" : "";
export const CLI_YELLOW = useColors ? "\x1b[1;33m" : "";
export const CLI_BLUE = useColors ? "\x1b[0;34m" : "";
export const CLI_BOLD = useColors ? "\x1b[1m" : "";
export const CLI_NC = useColors ? "\x1b[0m" : "";

function getHomeDir(): string {
    return (
        Deno.env.get("HOME") ||
        Deno.env.get("USERPROFILE") ||
        `${Deno.env.get("HOMEDRIVE") ?? ""}${Deno.env.get("HOMEPATH") ?? ""}`
    );
}

export function expandTilde(inputPath: string): string {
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

export async function parseEnvFile(filePath: string): Promise<Record<string, string>> {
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

export async function statOrNull(targetPath: string): Promise<Deno.FileInfo | null> {
    try {
        return await Deno.stat(targetPath);
    } catch (error) {
        if (error instanceof Deno.errors.NotFound) {
            return null;
        }
        throw error;
    }
}

export async function loadDeployConfig(rootDir: string): Promise<DeployConfig> {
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

export function printMissingSshKeyHelp(sshKeyPath: string): void {
    console.error(`${CLI_RED}❌ Clé SSH introuvable : '${sshKeyPath}'${CLI_NC}`);
    console.error(
        `   Sous Windows, Termius stocke ses clés dans son agent interne isolé et ne les expose pas à OpenSSH (${CLI_YELLOW}ssh.exe${CLI_NC}).`
    );
    console.error("   Deux options pour configurer l'accès :");
    console.error(
        "   1. Créez une clé dédiée Windows puis autorisez-la depuis votre session Termius sur le serveur :"
    );
    console.error(
        `      ${CLI_YELLOW}ssh-keygen -t ed25519 -f "$HOME\\.ssh\\hetzner_key"${CLI_NC}`
    );
    console.error(
        `      (Copiez ensuite le contenu de ${CLI_YELLOW}.pub${CLI_NC} dans ${CLI_YELLOW}~/.ssh/authorized_keys${CLI_NC} sur le serveur via Termius)`
    );
    console.error(
        `   2. Ou commentez ${CLI_YELLOW}DEPLOY_SSH_KEY${CLI_NC} dans ${CLI_YELLOW}.env.deploy${CLI_NC} pour utiliser ${CLI_YELLOW}ssh-agent${CLI_NC}, ${CLI_YELLOW}~/.ssh/config${CLI_NC} ou l'auth interactive.`
    );
}

export async function validateHetznerConfig(config: DeployConfig): Promise<ValidatedHetznerConfig> {
    if (!config.host || !config.path) {
        console.error(
            `${CLI_RED}❌ Configuration de déploiement incomplète (DEPLOY_HOST et DEPLOY_PATH requis).${CLI_NC}`
        );
        console.error(
            `   Copiez ${CLI_YELLOW}.env.deploy.example${CLI_NC} vers ${CLI_YELLOW}.env.deploy${CLI_NC} et renseignez votre serveur Hetzner.`
        );
        Deno.exit(1);
    }

    if (config.port) {
        const portNum = Number(config.port);
        if (!/^\d+$/.test(config.port) || portNum < 1 || portNum > 65535) {
            console.error(
                `${CLI_RED}❌ DEPLOY_PORT invalide : '${config.port}' (un numéro de port entre 1 et 65535 est attendu).${CLI_NC}`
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
                    `${CLI_RED}❌ Accès refusé lors de la lecture de la clé SSH : '${config.sshKey}'${CLI_NC}`
                );
                console.error(
                    `   Vérifiez les permissions du fichier ou commentez ${CLI_YELLOW}DEPLOY_SSH_KEY${CLI_NC} dans ${CLI_YELLOW}.env.deploy${CLI_NC}.`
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
        console.error(`${CLI_RED}❌ DEPLOY_PATH invalide ou dangereux : '${config.path}'${CLI_NC}`);
        Deno.exit(1);
    }

    return {
        host: config.host,
        cleanPath,
        port: config.port,
        sshKey: config.sshKey,
    };
}

export async function ensureSshAvailable(): Promise<void> {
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
            console.error(`${CLI_RED}❌ Commande requise introuvable : ssh${CLI_NC}`);
            console.error(
                `   Sous Windows, activez la fonctionnalité facultative ${CLI_YELLOW}Client OpenSSH${CLI_NC} (ou vérifiez C:\\Windows\\System32\\OpenSSH\\).`
            );
            Deno.exit(1);
        }
        throw error;
    }
}

export function quotePosixLiteral(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`;
}

export function quoteRemotePath(cleanPath: string): string {
    if (cleanPath === "~") return '"$HOME"';
    if (cleanPath.startsWith("~/")) {
        return `"$HOME"/${quotePosixLiteral(cleanPath.slice(2))}`;
    }
    return quotePosixLiteral(cleanPath);
}

export function buildSshBaseArgs(
    config: ValidatedHetznerConfig,
    options?: { readonly acceptNewHostKey?: boolean }
): string[] {
    const args: string[] = [];
    if (options?.acceptNewHostKey) {
        args.push("-o", "StrictHostKeyChecking=accept-new");
    }
    if (config.port) {
        args.push("-p", config.port);
    }
    if (config.sshKey) {
        args.push("-i", config.sshKey);
    }
    return args;
}

export function printSshFailureHint(usedExplicitKey: boolean): void {
    console.error(`\n${CLI_RED}❌ Échec de la connexion ou de la commande SSH.${CLI_NC}`);
    console.error("   Vérifications utiles sous Windows :");
    console.error(
        `   • Tunnel VPN / WireGuard actif si l'IP est privée (ex: ${CLI_YELLOW}10.0.0.1${CLI_NC}).`
    );
    if (!usedExplicitKey) {
        console.error(
            `   • Clé SSH Windows : Termius garde ses clés en interne et ne les partage pas avec ${CLI_YELLOW}ssh.exe${CLI_NC}.`
        );
        console.error(
            `     Vérifiez ${CLI_YELLOW}ssh-add -l${CLI_NC} ou autorisez une clé Windows (${CLI_YELLOW}ssh-keygen -t ed25519${CLI_NC}) dans ${CLI_YELLOW}~/.ssh/authorized_keys${CLI_NC} via Termius.`
        );
    }
}

export async function runSshCommand(options: SshCommandOptions): Promise<number> {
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
