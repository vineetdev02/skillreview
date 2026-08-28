import { readFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { clientFor } from "./config/parse.js";
import type { ConfigSource } from "./config/types.js";

export interface DiscoveredFile {
  source: ConfigSource;
  text: string;
}

export interface DiscoverOptions {
  cwd: string;
  /** Skip the per-user files and read only what is in the project. */
  projectOnly: boolean;
  /** An explicit path, which overrides discovery entirely. */
  explicit?: string;
}

/**
 * Where each client keeps its config.
 *
 * There is no standard location and no registry of them; every client picked
 * its own. Assuming one path is how a tool reports "no servers configured" to
 * somebody with nine of them, so all of these are checked and the ones that do
 * not exist are simply skipped.
 */
export function projectPaths(cwd: string): string[] {
  return [
    join(cwd, ".mcp.json"),
    join(cwd, ".cursor", "mcp.json"),
    join(cwd, ".vscode", "mcp.json"),
    join(cwd, ".windsurf", "mcp.json"),
  ];
}

export function userPaths(home = homedir()): string[] {
  const paths = [
    join(home, ".claude.json"),
    join(home, ".cursor", "mcp.json"),
    join(home, ".codeium", "windsurf", "mcp_config.json"),
  ];

  if (platform() === "darwin") {
    paths.push(
      join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
      join(home, "Library", "Application Support", "Code", "User", "mcp.json"),
    );
  } else if (platform() === "win32") {
    const appData = process.env["APPDATA"] ?? join(home, "AppData", "Roaming");
    paths.push(
      join(appData, "Claude", "claude_desktop_config.json"),
      join(appData, "Code", "User", "mcp.json"),
    );
  } else {
    const configHome = process.env["XDG_CONFIG_HOME"] ?? join(home, ".config");
    paths.push(
      join(configHome, "Claude", "claude_desktop_config.json"),
      join(configHome, "Code", "User", "mcp.json"),
    );
  }

  return paths;
}

export interface DiscoveryResult {
  files: DiscoveredFile[];
  /** Everything that was looked at, so "nothing found" can say where it looked. */
  searched: string[];
  /** Files that exist but could not be read. Never silently dropped. */
  unreadable: { path: string; reason: string }[];
}

export async function discover(options: DiscoverOptions): Promise<DiscoveryResult> {
  const searched = options.explicit
    ? [resolve(options.cwd, options.explicit)]
    : [...projectPaths(options.cwd), ...(options.projectOnly ? [] : userPaths())];

  const files: DiscoveredFile[] = [];
  const unreadable: { path: string; reason: string }[] = [];

  for (const path of searched) {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A file that is not there is the normal case for every client the user
      // does not run, so only a real failure is worth reporting.
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") continue;
      unreadable.push({ path, reason: code ?? (error as Error).message });
      continue;
    }

    if (text.trim().length === 0) continue;

    files.push({
      source: { path, label: labelFor(path, options.cwd), client: clientFor(path) },
      text,
    });
  }

  return { files, searched, unreadable };
}

/**
 * A path inside the project is shown relative to it; anything else keeps its
 * absolute form with the home directory shortened, so a report can be pasted
 * into a pull request without leaking a username.
 */
export function labelFor(path: string, cwd: string, home = homedir()): string {
  const inside = relative(cwd, path);
  if (inside.length > 0 && !inside.startsWith("..") && !isAbsolute(inside)) {
    return inside.split(sep).join("/");
  }
  if (home.length > 0 && path.startsWith(home + sep)) {
    return `~/${path.slice(home.length + 1).split(sep).join("/")}`;
  }
  return path.split(sep).join("/");
}
