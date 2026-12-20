import { join } from "node:path";

const useColors = !Deno.noColor && Deno.stdout.isTerminal();
export const CLI_RED = useColors ? "\x1b[0;31m" : "";
export const CLI_GREEN = useColors ? "\x1b[0;32m" : "";
export const CLI_YELLOW = useColors ? "\x1b[1;33m" : "";
export const CLI_BLUE = useColors ? "\x1b[0;34m" : "";
export const CLI_BOLD = useColors ? "\x1b[1m" : "";
export const CLI_NC = useColors ? "\x1b[0m" : "";

export type WorkspaceGroup = "packages" | "services";

export const DEFAULT_WORKSPACE_GROUPS: readonly WorkspaceGroup[] = ["packages", "services"];

const decoder = new TextDecoder();

/** Retourne les métadonnées d'un chemin ou null s'il n'existe pas. */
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

/** Normalise un chemin ou alias de projet en format POSIX relatif. */
export function normalizeProjectInput(rawTarget: string): string {
    const trimmed = rawTarget.trim().replaceAll("\\", "/");
    if (trimmed === "." || trimmed === "./") return ".";
    return trimmed.replace(/^\.\//, "").replace(/\/+$/, "");
}

/** Liste les projets contenant un fichier deno.json dans les groupes du workspace. */
export async function discoverWorkspaceProjects(
    rootDir: string,
    groups: readonly WorkspaceGroup[] = DEFAULT_WORKSPACE_GROUPS
): Promise<string[]> {
    const projects: string[] = [];

    for (const group of groups) {
        const groupDir = join(rootDir, group);
        const groupStat = await statOrNull(groupDir);
        if (!groupStat?.isDirectory) continue;

        const names: string[] = [];
        for await (const entry of Deno.readDir(groupDir)) {
            if (!entry.isDirectory) continue;
            const denoJsonStat = await statOrNull(join(groupDir, entry.name, "deno.json"));
            if (denoJsonStat?.isFile) {
                names.push(entry.name);
            }
        }
        names.sort((a, b) => a.localeCompare(b));

        for (const name of names) {
            projects.push(`${group}/${name}`);
        }
    }

    return projects;
}

/** Résout un nom court ou chemin de projet vers son répertoire relatif contenant deno.json. */
export async function resolveWorkspaceProject(
    rootDir: string,
    rawTarget: string,
    groups: readonly WorkspaceGroup[] = DEFAULT_WORKSPACE_GROUPS
): Promise<string | null> {
    const normalized = normalizeProjectInput(rawTarget);
    if (!normalized) return null;

    const candidates = [normalized, ...groups.map((group) => `${group}/${normalized}`)];
    for (const candidate of candidates) {
        const dirStat = await statOrNull(join(rootDir, candidate));
        if (!dirStat?.isDirectory) continue;
        const denoJsonStat = await statOrNull(join(rootDir, candidate, "deno.json"));
        if (denoJsonStat?.isFile) {
            return candidate;
        }
    }

    return null;
}

/** Retourne les noms d'exécutable à tenter selon l'OS (gère .cmd sous Windows). */
export function getExecutableCandidates(
    baseName: string,
    os: typeof Deno.build.os = Deno.build.os
): string[] {
    if (
        os === "windows" &&
        !baseName.includes(".") &&
        !baseName.includes("\\") &&
        !baseName.includes("/")
    ) {
        return [baseName, `${baseName}.cmd`];
    }
    return [baseName];
}

export interface CommandCandidate {
    readonly bin: string;
    readonly baseArgs?: readonly string[];
}

export interface CapturedCommandResult {
    readonly code: number;
    readonly stdout: string;
    readonly stderr: string;
}

/** Exécute une commande en héritant des flux terminal avec repli entre candidats si introuvable. */
export async function runInheritedWithCandidates(
    candidates: readonly CommandCandidate[],
    args: readonly string[],
    cwd: string
): Promise<number> {
    for (const candidate of candidates) {
        try {
            const cmd = new Deno.Command(candidate.bin, {
                args: [...(candidate.baseArgs ?? []), ...args],
                cwd,
                stdin: "inherit",
                stdout: "inherit",
                stderr: "inherit",
            });
            const status = await cmd.spawn().status;
            return status.code;
        } catch (error) {
            if (error instanceof Deno.errors.NotFound) {
                continue;
            }
            throw error;
        }
    }

    const tried = candidates.map((c) => c.bin).join(", ");
    throw new Deno.errors.NotFound(`Aucune commande disponible parmi : ${tried}`);
}

/** Exécute une commande et capture stdout/stderr avec repli entre candidats si introuvable. */
export async function captureCommandWithCandidates(
    candidates: readonly CommandCandidate[],
    args: readonly string[],
    cwd: string
): Promise<CapturedCommandResult> {
    for (const candidate of candidates) {
        try {
            const cmd = new Deno.Command(candidate.bin, {
                args: [...(candidate.baseArgs ?? []), ...args],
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
        } catch (error) {
            if (error instanceof Deno.errors.NotFound) {
                continue;
            }
            throw error;
        }
    }

    const tried = candidates.map((c) => c.bin).join(", ");
    throw new Deno.errors.NotFound(`Aucune commande disponible parmi : ${tried}`);
}
