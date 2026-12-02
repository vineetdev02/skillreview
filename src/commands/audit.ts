import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { scanAgentLayer, USER_INCLUDE, type AgentScan } from "../agent/scan.js";
import { ConfigParseError } from "../config/jsonc.js";
import { clientFor, parseConfig } from "../config/parse.js";
import { discover, labelFor, type DiscoveredFile } from "../discover.js";
import { cloneRemote, looksRemote, parseRemote, type Clone } from "../github.js";
import { renderJson } from "../render/json.js";
import { renderMarkdown } from "../render/markdown.js";
import { renderTerminal } from "../render/terminal.js";
import { agentIsEmpty, type AgentSummary, type Report, type SourceSummary } from "../report.js";
import { auditServer, LEVEL_ORDER, sortFindings, summarise, type Finding, type Level, type ServerAudit } from "../signals.js";
import { getBool, getString, type ParsedArgs, UsageError } from "../args.js";

export const EXIT = { ok: 0, findings: 1, usage: 2, failed: 3 } as const;

export class SkillreviewError extends Error {}

export const AUDIT_FLAGS = {
  config: "string",
  project: "boolean",
  markdown: "boolean",
  json: "boolean",
  all: "boolean",
  check: "boolean",
  "fail-on": "string",
  ignore: "string",
  color: "boolean",
} as const;

const LEVELS: Level[] = ["high", "warn", "info"];

export async function auditCommand(args: ParsedArgs, version: string): Promise<number> {
  if (args.positionals.length > 1) {
    throw new UsageError(`Expected at most one path, got ${args.positionals.length}.`);
  }

  const failOn = parseLevel(getString(args, "fail-on") ?? "high");
  const ignore = new Set(
    (getString(args, "ignore") ?? "")
      .split(",")
      .map((rule) => rule.trim())
      .filter(Boolean),
  );

  // A folder is scanned whole; a file is read as one MCP config, as in mcpreview 0.1;
  // github:owner/repo is fetched into a temporary folder, scanned, and deleted.
  const cwd = process.cwd();
  const positional = args.positionals[0];
  let explicit = getString(args, "config");
  let root = cwd;
  let clone: Clone | undefined;
  const notes: string[] = [];
  if (explicit === undefined && positional !== undefined && looksRemote(positional)) {
    const target = parseRemote(positional);
    if (!target) throw new UsageError(`Expected github:owner/repo or github:owner/repo@ref, got "${positional}".`);
    try {
      clone = await cloneRemote(target);
    } catch (error) {
      throw new SkillreviewError((error as Error).message);
    }
    root = clone.dir;
    notes.push(`Reviewed ${target.label} at commit ${clone.commit.slice(0, 12)}.`);
  } else if (explicit === undefined && positional !== undefined) {
    const target = resolve(cwd, positional);
    const stats = await stat(target).catch(() => undefined);
    if (stats?.isDirectory()) root = target;
    else explicit = positional;
  }
  // A repository fetched from GitHub is somebody else's project: the user's own files are not part of it.
  const projectOnly = getBool(args, "project") || clone !== undefined;
  try {
    return await review(args, version, { cwd, root, projectOnly, notes, failOn, ignore, ...(explicit !== undefined ? { explicit } : {}) });
  } finally {
    await clone?.remove();
  }
}

interface Target {
  cwd: string;
  root: string;
  explicit?: string;
  projectOnly: boolean;
  notes: string[];
  failOn: Level;
  ignore: Set<string>;
}

async function review(args: ParsedArgs, version: string, target: Target): Promise<number> {
  const { cwd, root, explicit, projectOnly, notes, failOn, ignore } = target;

  const found = await discover({
    cwd: root,
    projectOnly,
    ...(explicit !== undefined ? { explicit: resolve(cwd, explicit) } : {}),
  });

  const scans: AgentScan[] = [];
  if (explicit === undefined) {
    scans.push(await scanAgentLayer(root, { mode: "project", label: (path) => labelFor(join(root, path), root) }));
    const home = homedir();
    if (!projectOnly && resolve(home) !== root) {
      scans.push(
        await scanAgentLayer(home, {
          mode: "user",
          include: USER_INCLUDE,
          label: (path) => labelFor(join(home, path), root, home),
        }),
      );
    }
  }

  // A plugin's own .mcp.json gets the MCP rules too, alongside the configs discovery found.
  const seen = new Set(found.files.map((file) => file.source.path));
  for (const path of scans.flatMap((scan) => scan.mcpFiles)) {
    if (seen.has(path)) continue;
    seen.add(path);
    const text = await readFile(path, "utf8").catch(() => undefined);
    if (!text?.trim()) continue;
    const file: DiscoveredFile = { source: { path, label: labelFor(path, root), client: clientFor(path) }, text };
    found.files.push(file);
  }

  const agent = mergeScans(scans);

  if (explicit !== undefined && found.files.length === 0 && found.unreadable.length === 0) {
    throw new SkillreviewError(`No config found at ${explicit}.`);
  }

  for (const failure of found.unreadable) {
    // An unreadable file is never treated as an empty one: that would report
    // a config full of servers as clean.
    notes.push(`Could not read ${labelFor(failure.path, root)} (${failure.reason}). It was not audited.`);
  }

  const audits: ServerAudit[] = [];
  const sources: SourceSummary[] = [];

  for (const file of found.files) {
    let parsed;
    try {
      parsed = parseConfig(file.text, file.source);
    } catch (error) {
      if (error instanceof ConfigParseError) {
        notes.push(`${file.source.label} is not valid JSON and was not audited: ${error.message}`);
        continue;
      }
      throw error;
    }

    notes.push(...parsed.notes);
    if (parsed.servers.length === 0) continue;

    sources.push({ label: file.source.label, client: file.source.client, servers: parsed.servers.length });
    for (const entry of parsed.servers) audits.push(auditServer(entry));
  }

  notes.push(...scans.flatMap((scan) => scan.notes));

  if (found.files.length === 0 && explicit === undefined) {
    if (agentIsEmpty(agent)) {
      notes.push(
        `Looked in ${found.searched.length} standard MCP locations and walked the folder for skills, plugins, hooks, settings and instruction files. Found none.`,
      );
    }
  } else if (audits.length === 0 && found.files.length > 0) {
    // "No servers" and "no config" are different answers, and a reader has to
    // be able to tell which one they got — otherwise a tool that looked in the
    // wrong place is indistinguishable from a machine with nothing configured.
    const read = found.files.map((file) => file.source.label).join(", ");
    notes.push(`Read ${read} — ${found.files.length === 1 ? "it declares" : "they declare"} no MCP servers.`);
  }

  const all = sortFindings([...audits.flatMap((audit) => audit.findings), ...scans.flatMap((scan) => scan.findings)]);
  const findings = all.filter((finding) => !ignore.has(finding.rule));
  const summary = summarise(audits);
  summary.counts = { high: 0, warn: 0, info: 0 };
  for (const finding of all) summary.counts[finding.level] += 1;

  const report: Report = {
    version,
    sources,
    audits,
    findings,
    summary,
    agent,
    notes,
  };

  const options = { all: getBool(args, "all") };
  if (getBool(args, "json")) process.stdout.write(renderJson(report));
  else if (getBool(args, "markdown")) process.stdout.write(renderMarkdown(report, options));
  else process.stdout.write(renderTerminal(report, options));

  if (!getBool(args, "check")) return EXIT.ok;
  return gates(findings, failOn) ? EXIT.findings : EXIT.ok;
}

function mergeScans(scans: AgentScan[]): AgentSummary {
  const merged: AgentSummary = {
    surfaces: { skills: 0, plugins: 0, configs: 0, prompts: 0, instructions: 0 },
    files: { walked: 0, read: 0, assets: 0, links: 0, uninspected: 0 },
  };
  for (const scan of scans) {
    for (const key of Object.keys(merged.surfaces) as (keyof AgentSummary["surfaces"])[]) {
      merged.surfaces[key] += scan.surfaces[key];
    }
    for (const key of Object.keys(merged.files) as (keyof AgentSummary["files"])[]) merged.files[key] += scan.counts[key];
  }
  return merged;
}

function gates(findings: Finding[], failOn: Level): boolean {
  return findings.some((finding) => LEVEL_ORDER[finding.level] <= LEVEL_ORDER[failOn]);
}

function parseLevel(value: string): Level {
  const level = value.toLowerCase() as Level;
  if (!LEVELS.includes(level)) {
    throw new UsageError(`Option "--fail-on" expects one of ${LEVELS.join(", ")}, got "${value}".`);
  }
  return level;
}
