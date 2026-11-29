import { spawnSync } from "node:child_process";
import { constants, accessSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const localConfig = fileURLToPath(new URL("../../../../.fund-agent-eval.local.json", import.meta.url));
const executableName = process.platform === "win32" ? "dsh.exe" : "dsh";

function probe(path: string): string | undefined {
  try {
    if (!statSync(path).isFile()) return;
    accessSync(path, constants.X_OK);
  } catch {
    return;
  }
  const result = spawnSync(path, ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true });
  if (result.status === 0 && /^v?\d+\.\d+\.\d+/m.test(result.stdout ?? "")) return path;
}

function locateExplicit(input: string): string | undefined {
  const path = resolve(input.startsWith("~/") ? join(homedir(), input.slice(2)) : input);
  return probe(path) ?? probe(join(path, "bin", executableName)) ?? probe(join(path, executableName));
}

function readConfiguredPath(file: string): string | undefined {
  try {
    const config = JSON.parse(readFileSync(file, "utf8")) as { dsh?: unknown };
    return typeof config.dsh === "string" ? config.dsh : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("Cannot read local DSH config " + file, { cause: error });
  }
}

export async function resolveDsh(explicit?: string, configFile = localConfig): Promise<string> {
  const configured = explicit ?? readConfiguredPath(configFile);
  const configuredBinary = configured ? locateExplicit(configured) : undefined;
  if (configuredBinary) return configuredBinary;
  if (!explicit) {
    for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
      const candidate = probe(resolve(directory, executableName));
      if (candidate) return candidate;
    }
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Error("DSH executable not found. Pass --dsh /absolute/path/to/dsh.");
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    for (;;) {
      const input = (await prompt.question("Path to DSH executable (empty to cancel): ")).trim();
      if (!input) throw new Error("DSH setup cancelled.");
      const binary = locateExplicit(input);
      if (binary) {
        writeFileSync(configFile, JSON.stringify({ dsh: binary }, null, 2) + "\n", { mode: 0o600 });
        return binary;
      }
      console.error("The path did not provide a working DSH executable.");
    }
  } finally {
    prompt.close();
  }
}
