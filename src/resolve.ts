import { parseSpec, type PackageSpec } from "./spec.js";
import type { ServerEntry } from "./config/types.js";

/**
 * What a stdio server's command line actually starts.
 *
 * Only `npm` can be audited against a registry. Everything else is named
 * honestly and left alone — the rule carried over from `lockreview`, where
 * saying "unknown" beats guessing, and a rule that fires on things it cannot
 * check is how a tool gets muted.
 */
export type Resolution =
  | { kind: "npm"; spec: PackageSpec; runner: string }
  | { kind: "local"; path: string; runner: string }
  | { kind: "python"; name: string; runner: string }
  | { kind: "container"; image: string }
  | { kind: "binary"; command: string }
  | { kind: "none"; reason: string };

/** Runners that take an npm package as their first non-flag argument. */
const NPM_RUNNERS = new Set(["npx", "bunx", "pnpx"]);

/** `<tool> <subcommand>` pairs that mean the same thing. */
const NPM_SUBCOMMANDS: Record<string, string[]> = {
  npm: ["exec", "x"],
  pnpm: ["dlx", "exec"],
  yarn: ["dlx"],
  bun: ["x"],
};

const PYTHON_RUNNERS = new Set(["uvx", "pipx"]);

/** Flags a runner consumes itself, none of which take a value. */
const VALUELESS = new Set(["-y", "--yes", "-q", "--quiet", "--silent", "--no-install", "-s", "--prefer-offline", "--prefer-online", "--ignore-existing"]);

/** Flags whose *next* argument belongs to the runner, not the package. */
const TAKES_VALUE = new Set(["-p", "--package", "-c", "--call", "--node-options", "--userconfig", "--registry", "--shell"]);

export function resolveServer(entry: ServerEntry): Resolution {
  if (entry.transport !== "stdio") return { kind: "none", reason: "remote server" };

  const command = entry.command?.trim();
  if (!command) return { kind: "none", reason: "no command" };

  const args = entry.args ?? [];
  const base = basename(command);

  if (NPM_RUNNERS.has(base)) return fromNpmRunner(base, args);

  const subcommands = NPM_SUBCOMMANDS[base];
  if (subcommands && args.length > 0 && subcommands.includes(args[0] as string)) {
    return fromNpmRunner(`${base} ${args[0]}`, args.slice(1));
  }

  if (PYTHON_RUNNERS.has(base)) {
    const name = firstOperand(args);
    return name ? { kind: "python", name, runner: base } : { kind: "none", reason: "no package" };
  }

  if (base === "docker" || base === "podman") {
    const image = dockerImage(args);
    return image ? { kind: "container", image } : { kind: "none", reason: "no image" };
  }

  // `node ./server.js` and `python -m foo` are a project running its own code.
  // That is the normal case for a local server and is never a finding.
  if (base === "node" || base === "bun" || base === "deno" || base.startsWith("python")) {
    const operand = firstOperand(args);
    return operand
      ? { kind: "local", path: operand, runner: base }
      : { kind: "none", reason: "no entry point" };
  }

  // A path, absolute or relative, is a local binary.
  if (command.includes("/") || command.includes("\\")) {
    return { kind: "local", path: command, runner: base };
  }

  return { kind: "binary", command: base };
}

function fromNpmRunner(runner: string, args: string[]): Resolution {
  const operand = npmOperand(args);
  if (!operand) return { kind: "none", reason: "no package" };

  const spec = parseSpec(operand);
  if (!spec) return { kind: "none", reason: "unrecognised package reference" };
  // `npx ./local-server` is running a directory, not installing anything.
  if (spec.pinning === "other") return { kind: "local", path: operand, runner };

  return { kind: "npm", spec, runner };
}

/**
 * The package `npx` will install.
 *
 * `-p`/`--package` is the trap: `npx -p @scope/pkg some-binary` installs
 * `@scope/pkg` and runs `some-binary` out of it, so the first *operand* is a
 * binary name and reading it as the package audits something that does not
 * exist. When the flag is present its value is the answer.
 */
function npmOperand(args: string[]): string | undefined {
  let explicit: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] as string;

    if (token === "--") return explicit ?? args[index + 1];

    if (token.startsWith("-")) {
      const [name, inline] = splitOnce(token, "=");
      if (TAKES_VALUE.has(name)) {
        const value = inline ?? args[index + 1];
        if (inline === undefined) index += 1;
        if ((name === "-p" || name === "--package") && value) explicit = value;
        continue;
      }
      if (VALUELESS.has(name) || inline !== undefined) continue;
      // An unknown flag: assume it belongs to the runner and takes no value,
      // which is the common shape and cannot swallow the package name.
      continue;
    }

    if (explicit) return explicit;
    return token;
  }

  return explicit;
}

function firstOperand(args: string[]): string | undefined {
  for (const token of args) {
    if (!token.startsWith("-")) return token;
  }
  return undefined;
}

/** `docker run -i --rm -e KEY ghcr.io/x/y:1` — the image is the first operand after `run`. */
function dockerImage(args: string[]): string | undefined {
  const start = args[0] === "run" ? 1 : 0;
  const valued = new Set(["-e", "--env", "-v", "--volume", "--name", "-p", "--publish", "-w", "--workdir", "--network", "--user", "-u", "--mount", "--entrypoint"]);

  for (let index = start; index < args.length; index += 1) {
    const token = args[index] as string;
    if (token.startsWith("-")) {
      const [name, inline] = splitOnce(token, "=");
      if (valued.has(name) && inline === undefined) index += 1;
      continue;
    }
    return token;
  }
  return undefined;
}

function basename(command: string): string {
  const parts = command.replace(/\\/g, "/").split("/");
  return (parts[parts.length - 1] ?? command).replace(/\.(exe|cmd|bat)$/i, "");
}

function splitOnce(text: string, separator: string): [string, string | undefined] {
  const index = text.indexOf(separator);
  if (index === -1) return [text, undefined];
  return [text.slice(0, index), text.slice(index + 1)];
}
