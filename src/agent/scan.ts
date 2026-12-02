import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { promisify } from "node:util";

import { ConfigParseError, parseJsonc } from "../config/jsonc.js";
import { printable } from "../render/printable.js";
import type { Finding, Level } from "../signals.js";
import type { UninspectedReason } from "../tree/classify.js";
import { countInspected, inspectEntries, walkTree, type InspectedEntry, type TreeCounts, type TreeEntry } from "../tree/walk.js";
import { autoRunFinding, hooksFrom, runnersFor, settingsFindings, type Origin, type Place } from "./config.js";
import { CODE_FILE, hiddenUnicodeFinding, paddingFinding, textFindings, type TextKind } from "./content.js";
import { marketplaceFindings, monitorFindings, pluginManifestFindings, serverFindings } from "./plugins.js";

/**
 * The agent layer of a folder: every skill, plugin, settings file, hook file, prompt and
 * instruction file in it, found by walking the folder once and reviewed by the rules in
 * this directory. docs/surfaces.md is the source for every path below.
 */

export interface ScanOptions {
  /**
   * `project`: a checkout, walked whole. `user`: a home directory, where only the agent paths
   * in `include` are walked, and a person's own settings report at `info`.
   */
  mode: "project" | "user";
  /** Turns a path relative to the root into the label a report shows. */
  label: (path: string) => string;
  /** Paths under the root to walk instead of the whole root. */
  include?: string[];
  limit?: number;
}

export interface SurfaceCounts {
  skills: number;
  plugins: number;
  /** Settings, hook, MCP, LSP, monitor and marketplace files. */
  configs: number;
  prompts: number;
  instructions: number;
}

export interface AgentScan {
  findings: Finding[];
  /** Every file reviewed, by what happened to it. */
  counts: TreeCounts;
  surfaces: SurfaceCounts;
  /** MCP configs that ship inside a plugin, as absolute paths, for the full MCP rules. */
  mcpFiles: string[];
  notes: string[];
}

/** A repository with more entries than this is reported as only partly walked. */
export const MAX_REPO_ENTRIES = 200_000;

type ConfigKind =
  | "settings"
  | "hooks-file"
  | "plugin-hooks"
  | "monitors"
  | "lsp"
  | "mcp"
  | "plugin-manifest"
  | "marketplace";

const CONFIG_FILES: [RegExp, ConfigKind][] = [
  [/(^|\/)\.claude\/settings(\.local)?\.json$/, "settings"],
  [/(^|\/)\.gemini\/settings\.json$/, "settings"],
  [/(^|\/)\.github\/copilot\/settings(\.local)?\.json$/, "settings"],
  [/(^|\/)\.cursor\/hooks\.json$/, "hooks-file"],
  [/(^|\/)\.codex\/hooks\.json$/, "hooks-file"],
  [/(^|\/)\.github\/hooks\/[^/]+\.json$/, "hooks-file"],
  [/(^|\/)\.grok\/hooks\/[^/]+\.json$/, "hooks-file"],
  [/(^|\/)\.copilot\/hooks\/[^/]+\.json$/, "hooks-file"],
  [/(^|\/)\.claude-plugin\/plugin\.json$/, "plugin-manifest"],
  [/(^|\/)gemini-extension\.json$/, "plugin-manifest"],
  [/(^|\/)\.claude-plugin\/marketplace\.json$/, "marketplace"],
  [/(^|\/)(?:\.mcp|\.cursor\/mcp|\.vscode\/mcp)\.json$/, "mcp"],
];

/** Files a plugin uses to start processes, relative to the plugin root. */
const PLUGIN_FILES: Record<string, ConfigKind> = {
  "hooks/hooks.json": "plugin-hooks",
  "monitors/monitors.json": "monitors",
  ".lsp.json": "lsp",
  ".mcp.json": "mcp",
};

const INSTRUCTION_FILES = [
  /(^|\/)(?:CLAUDE|CLAUDE\.local|AGENTS|AGENTS\.override|GEMINI)\.md$/,
  /(^|\/)\.(?:cursorrules|windsurfrules)$/,
  /(^|\/)\.github\/copilot-instructions\.md$/,
  /(^|\/)\.github\/instructions\/.+\.md$/,
  /(^|\/)\.cursor\/rules\/.+\.mdc?$/,
  /(^|\/)\.claude\/rules\/.+\.md$/,
];

/** Markdown with frontmatter that an agent loads as a command or a subagent. */
const PROMPT_FILES = [/(^|\/)\.claude\/(?:agents|commands)\/.+\.md$/, /(^|\/)\.github\/(?:agents|prompts)\/.+\.md$/];

/** Dotfiles in a skill that are ordinary, and dot-directories whose whole subtree is. */
const HIDDEN_ALLOWED_FILES = new Set([".gitignore", ".gitattributes", ".gitkeep", ".DS_Store", ".npmignore", ".editorconfig", ".mcp.json", ".lsp.json"]);
const HIDDEN_ALLOWED_DIRS = new Set([".claude-plugin", ".github"]);

/** What the user's home holds for each agent: their own settings, and what they installed. */
export const USER_INCLUDE = [
  ".claude/settings.json",
  ".claude/CLAUDE.md",
  ".claude/skills",
  ".claude/agents",
  ".claude/commands",
  ".claude/plugins",
  ".agents/skills",
  ".codex/hooks.json",
  ".codex/AGENTS.md",
  ".codex/skills",
  ".cursor/hooks.json",
  ".cursor/skills",
  ".gemini/settings.json",
  ".gemini/GEMINI.md",
  ".gemini/skills",
  ".gemini/extensions",
  ".copilot/hooks",
  ".copilot/skills",
];

/** Under these, everything in a home directory was installed from somewhere else. */
const INSTALLED = /^(?:\.claude\/plugins|\.gemini\/extensions)\//;

interface Tree {
  kind: "skill" | "plugin";
  root: string;
}

interface Roles {
  tree?: Tree;
  config?: ConfigKind;
  prompt?: boolean;
  instruction?: boolean;
}

const execFileAsync = promisify(execFile);

/**
 * Runs git with fsmonitor off: a `.git/config` that came inside a downloaded archive can name
 * a command there, and reading an index must never run one.
 */
async function git(root: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", root, "-c", "core.fsmonitor=false", ...args], {
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  } catch {
    return undefined;
  }
}

const dirOf = (path: string) => {
  const dir = posix.dirname(path);
  return dir === "." ? "" : dir;
};

export async function scanAgentLayer(root: string, options: ScanOptions): Promise<AgentScan> {
  const notes: string[] = [];
  const limit = options.limit ?? MAX_REPO_ENTRIES;

  /* ---------------- Walk, once. ---------------- */

  const ignoredDirs = new Set<string>();
  const ignoredFiles = new Set<string>();
  if (options.mode === "project") {
    const out = await git(root, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
    for (const path of out?.split("\0").filter(Boolean) ?? []) {
      if (path.endsWith("/")) ignoredDirs.add(path.slice(0, -1));
      else ignoredFiles.add(path);
    }
  }
  const skipDir = (path: string) => {
    const name = basename(path);
    return name === ".git" || name === "node_modules" || ignoredDirs.has(path);
  };

  const entries: TreeEntry[] = [];
  const unlistable: string[] = [];
  let stopped = false;
  for (const include of options.include ?? [""]) {
    const base = join(root, ...include.split("/").filter(Boolean));
    let stats;
    try {
      stats = await lstat(base);
    } catch {
      continue;
    }
    if (!stats.isDirectory()) {
      entries.push({ path: include, kind: stats.isFile() ? "file" : stats.isSymbolicLink() ? "symlink" : "other", size: stats.size, executableBit: false });
      continue;
    }
    const prefix = include ? `${include}/` : "";
    const walk = await walkTree(base, { limit: limit - entries.length, skipDir: (p) => skipDir(prefix + p) });
    for (const entry of walk.entries) {
      const path = prefix + entry.path;
      if (!ignoredFiles.has(path)) entries.push({ ...entry, path });
    }
    unlistable.push(...walk.unlistable.map((u) => prefix + u.path));
    if (walk.stoppedAt !== undefined) {
      stopped = true;
      break;
    }
  }
  if (stopped) notes.push(`Stopped walking at ${limit.toLocaleString("en-US")} entries; anything past that was not reviewed.`);

  const byPath = new Map(entries.map((entry) => [entry.path, entry]));

  /* ---------------- Find the agent layer in it. ---------------- */

  const skillRoots = new Set<string>();
  const pluginRoots = new Set<string>();
  const marketplaces: string[] = [];
  for (const { path } of entries) {
    const name = basename(path);
    if (name === "SKILL.md") skillRoots.add(dirOf(path));
    else if (/(^|\/)\.claude-plugin\/plugin\.json$/.test(path)) pluginRoots.add(dirOf(dirOf(path)));
    else if (name === "gemini-extension.json") pluginRoots.add(dirOf(path));
    else if (/(^|\/)\.claude-plugin\/marketplace\.json$/.test(path)) marketplaces.push(path);
  }

  // A marketplace's relative sources are plugins even without a plugin.json of their own.
  for (const path of marketplaces) {
    const json = await readJson(join(root, ...path.split("/")), path);
    if (json === undefined) continue;
    const market = marketplaceFindings(json, { source: path, origin: "project", runners: "" }, dirOf(dirOf(path)));
    for (const dir of market.pluginDirs) pluginRoots.add(dir);
  }

  // Climbs from the file to the root and stops at the first match: the depth of one path, not
  // the number of roots. A 6,000-skill marketplace made the scan-every-root version quadratic.
  const innermost = (path: string, roots: Set<string>) => {
    for (let dir = dirOf(path); ; dir = dirOf(dir)) {
      if (roots.has(dir)) return dir;
      if (dir === "") return undefined;
    }
  };

  const roles = new Map<string, Roles>();
  const role = (path: string) => {
    let r = roles.get(path);
    if (!r) roles.set(path, (r = {}));
    return r;
  };

  for (const entry of entries) {
    const { path } = entry;
    const skill = innermost(path, skillRoots);
    const plugin = innermost(path, pluginRoots);
    if (skill !== undefined && (plugin === undefined || skill.length >= plugin.length)) role(path).tree = { kind: "skill", root: skill };
    else if (plugin !== undefined) role(path).tree = { kind: "plugin", root: plugin };

    const config = CONFIG_FILES.find(([re]) => re.test(path))?.[1];
    if (config) role(path).config = config;
    if (plugin !== undefined) {
      const inPlugin = PLUGIN_FILES[plugin === "" ? path : path.slice(plugin.length + 1)];
      if (inPlugin) role(path).config = inPlugin;
      const rel = plugin === "" ? path : path.slice(plugin.length + 1);
      if (/^(?:agents|commands)\/.+\.md$/.test(rel)) role(path).prompt = true;
    }
    if (PROMPT_FILES.some((re) => re.test(path))) role(path).prompt = true;
    if (INSTRUCTION_FILES.some((re) => re.test(path))) role(path).instruction = true;
  }

  // A link inside a tree that stays in the folder is not followed, but what it points at is
  // reviewed as part of the tree, so a payload cannot sit outside the agent layer behind one.
  for (const [path, r] of [...roles]) {
    const entry = byPath.get(path);
    if (!r.tree || entry?.kind !== "symlink" || entry.linkEscapes || !entry.linkTarget) continue;
    const target = posix.normalize(posix.join(dirOf(path), entry.linkTarget));
    if (byPath.get(target)?.kind === "file" && !roles.get(target)?.tree) role(target).tree = r.tree;
  }

  /* ---------------- Read and review. ---------------- */

  const reviewed = await inspectEntries(
    root,
    [...roles.keys()].sort().map((path) => byPath.get(path) as TreeEntry),
  );

  const findings: Finding[] = [];
  const mcpFiles: string[] = [];
  const localSettings: string[] = [];

  for (const inspected of reviewed) {
    const { entry, result } = inspected;
    const r = roles.get(entry.path) as Roles;
    const origin: Origin =
      options.mode === "project" ? "project" : r.tree || INSTALLED.test(entry.path) ? "installed" : "user";
    const place: Place = { source: options.label(entry.path), origin, runners: runnersFor(entry.path) };
    const subject = subjectFor(entry.path, r, root);

    if (r.tree?.kind === "skill") {
      const hidden = hiddenPart(r.tree.root === "" ? entry.path : entry.path.slice(r.tree.root.length + 1));
      if (hidden) {
        findings.push({
          rule: "hidden-file",
          level: "warn",
          subject,
          source: place.source,
          title: `hidden ${hidden.endsWith("/") ? "folder" : "file"} ${printable(hidden)} in the skill`,
          detail: "A directory listing, a review and several skill scanners all pass over dotfiles. Everything in it was reviewed here.",
          group: "hidden-file",
        });
      }
    }

    if (result.kind === "link") {
      if (r.tree && result.escapes) {
        findings.push({
          rule: "symlink-escape",
          level: "high",
          subject,
          source: place.source,
          title: `links outside the folder, to ${printable(result.target ?? "an unreadable target")}`,
          detail: "Whatever reads this file reads that one instead, on the machine it is installed on. It was not followed.",
        });
      }
      continue;
    }

    if (result.kind === "asset") continue;

    if (result.kind === "uninspected") {
      findings.push(uninspectedFinding(result.reason, result.label, subject, place, entry.path));
      continue;
    }

    const text = result.text;
    if (r.config) {
      if (entry.path.endsWith("settings.local.json")) localSettings.push(entry.path);
      const json = parseOrNote(text, place.source, notes);
      if (json !== undefined) findings.push(...configFindings(r.config, json, place, entry.path));
      // A plugin's .mcp.json is installed with it, so it gets the MCP rules in full. Any other
      // nested one starts only for a session opened in its folder: risky content alone, above.
      if (r.config === "mcp" && r.tree?.kind === "plugin") mcpFiles.push(join(root, ...entry.path.split("/")));
      push(findings, hiddenUnicodeFinding(text, place, subject));
      push(findings, paddingFinding(text, place, subject));
    } else if (r.tree || r.prompt) {
      const markdown = r.prompt === true || basename(entry.path) === "SKILL.md";
      findings.push(...textFindings(text, place, subject, { markdown, kind: textKind(entry.path, r, text, markdown) }));
    } else if (r.instruction) {
      push(findings, hiddenUnicodeFinding(text, place, subject));
      push(findings, paddingFinding(text, place, subject));
    }
  }

  /* ---------------- A personal settings file, committed. ---------------- */

  if (options.mode === "project" && localSettings.length > 0) {
    const tracked = await git(root, ["ls-files", "-z", "--", ...localSettings]);
    if (tracked === undefined) {
      notes.push(`Could not ask git whether ${localSettings.map(options.label).join(", ")} ${localSettings.length === 1 ? "is" : "are"} committed.`);
    }
    for (const path of tracked?.split("\0").filter(Boolean) ?? []) {
      findings.push({
        rule: "local-settings-tracked",
        level: "warn",
        subject: basename(path),
        source: options.label(path),
        title: "a personal settings file is committed",
        detail: "Agents treat settings.local.json as one person's, never shared. Committed, it applies to everyone who clones, unreviewed.",
      });
    }
  }

  if (unlistable.length > 0) {
    notes.push(`Could not list ${unlistable.length} folder${unlistable.length === 1 ? "" : "s"}, so what is inside was not reviewed: ${unlistable.slice(0, 3).map(options.label).join(", ")}${unlistable.length > 3 ? ", ..." : ""}.`);
  }

  const promptFiles = reviewed.filter(({ entry }) => roles.get(entry.path)?.prompt).length;
  return {
    findings,
    counts: countInspected(reviewed),
    surfaces: {
      skills: skillRoots.size,
      plugins: pluginRoots.size,
      configs: reviewed.filter(({ entry }) => roles.get(entry.path)?.config).length,
      prompts: promptFiles,
      instructions: reviewed.filter(({ entry }) => roles.get(entry.path)?.instruction).length,
    },
    mcpFiles,
    notes,
  };
}

const PROSE_FILE = /\.(?:md|mdc|markdown|txt|rst|adoc)$/i;

function textKind(path: string, roles: Roles, text: string, markdown: boolean): TextKind {
  if (markdown) return "prompt";
  if (/(^|\/)\.github\/workflows\//.test(path)) return "doc";
  if (PROSE_FILE.test(path) && !text.startsWith("#!")) return roles.tree?.kind === "skill" ? "prompt" : "doc";
  if (CODE_FILE.test(path) || text.startsWith("#!")) return "code";
  return "code";
}

function push(findings: Finding[], finding: Finding | undefined) {
  if (finding) findings.push(finding);
}

function subjectFor(path: string, roles: Roles, root: string): string {
  if (roles.tree) return printable(basename(roles.tree.root === "" ? root : roles.tree.root));
  if (roles.prompt) return printable(basename(path).replace(/\.md$/, ""));
  return printable(basename(path));
}

/** The first hidden segment of a path inside a skill, or undefined when it is ordinary. */
function hiddenPart(rel: string): string | undefined {
  const parts = rel.split("/");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as string;
    if (!part.startsWith(".")) continue;
    const isFile = i === parts.length - 1;
    if (isFile ? HIDDEN_ALLOWED_FILES.has(part) : HIDDEN_ALLOWED_DIRS.has(part)) return undefined;
    return isFile ? parts.join("/") : `${parts.slice(0, i + 1).join("/")}/`;
  }
  return undefined;
}

const HIGH_REASONS = new Set<UninspectedReason>(["executable", "compiled"]);

/**
 * Extensions that promise text. A file wearing one over an archive or a binary was named to
 * be skipped or misread: the Trail of Bits sample is a .docx called .instructions.docx.txt.
 */
const TEXT_EXTENSIONS = /\.(?:txt|md|markdown|json|jsonc|ya?ml|toml|ini|cfg|csv|tsv|xml|html?|py|sh|bash|zsh|js|mjs|cjs|ts|rb|pl|ps1)$/i;
const MASQUERADE_REASONS = new Set<UninspectedReason>(["executable", "compiled", "archive", "document", "binary"]);

function uninspectedFinding(reason: UninspectedReason, label: string, subject: string, place: Place, path: string): Finding {
  if (MASQUERADE_REASONS.has(reason) && TEXT_EXTENSIONS.test(path)) {
    return {
      rule: "uninspected",
      level: "high",
      subject,
      source: place.source,
      title: `${printable(label)} named like a text file`,
      detail: "Its name promises text and its bytes are not. Nothing ordinary does that; it is how a payload slips past a reviewer and a scanner both.",
      group: "uninspected",
    };
  }
  const level: Level = HIGH_REASONS.has(reason) ? "high" : "warn";
  const why =
    reason === "executable" || reason === "compiled"
      ? "Code no reviewer can read, shipped where an agent can run it. Ask for the source, or build it in CI."
      : reason === "archive" || reason === "document"
        ? "Its contents were not unpacked or read: anything inside it went unreviewed."
        : reason === "too-large"
          ? "Too large to read in full, and reading half of it is how a scanner gets padded past."
          : "It could not be read, so nothing about it is known.";
  return {
    rule: "uninspected",
    level,
    subject,
    source: place.source,
    title: `not inspected: ${printable(label)}`,
    detail: why,
    group: "uninspected",
  };
}

function configFindings(kind: ConfigKind, json: unknown, place: Place, path: string): Finding[] {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const auto = (hooks: unknown) =>
    hooksFrom(hooks).flatMap((run) => {
      const finding = autoRunFinding(run, place);
      return finding ? [finding] : [];
    });

  switch (kind) {
    case "settings":
      if (!isObject(json)) return [];
      return [...settingsFindings(json, place), ...serverFindings(json["mcpServers"], "MCP", place)];
    case "hooks-file":
      return isObject(json) ? auto(json["hooks"]) : [];
    case "plugin-hooks":
      return isObject(json) ? auto(isObject(json["hooks"]) ? json["hooks"] : json) : [];
    case "monitors":
      return monitorFindings(json, place);
    case "lsp":
      return serverFindings(json, "LSP", place);
    case "mcp":
      return isObject(json) ? serverFindings(json["mcpServers"] ?? json["servers"], "MCP", place) : [];
    case "plugin-manifest":
      return pluginManifestFindings(json, place);
    case "marketplace":
      return marketplaceFindings(json, place, dirOf(dirOf(path))).findings;
  }
}

function parseOrNote(text: string, label: string, notes: string[]): unknown {
  try {
    return parseJsonc(text, label);
  } catch (error) {
    if (error instanceof ConfigParseError) {
      notes.push(`${label} is not valid JSON and was not reviewed: ${error.message}`);
      return undefined;
    }
    throw error;
  }
}

async function readJson(path: string, label: string): Promise<unknown> {
  try {
    return parseJsonc(await readFile(path, "utf8"), label);
  } catch {
    // Reported, if at all, when the same file is reviewed as a config below.
    return undefined;
  }
}
