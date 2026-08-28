import { ConfigParseError } from "../config/jsonc.js";
import { parseConfig } from "../config/parse.js";
import { discover, labelFor } from "../discover.js";
import { renderJson } from "../render/json.js";
import { renderMarkdown } from "../render/markdown.js";
import { renderTerminal } from "../render/terminal.js";
import type { Report, SourceSummary } from "../report.js";
import { auditServer, LEVEL_ORDER, sortFindings, summarise, type Finding, type Level, type ServerAudit } from "../signals.js";
import { getBool, getString, type ParsedArgs, UsageError } from "../args.js";

export const EXIT = { ok: 0, findings: 1, usage: 2, failed: 3 } as const;

export class McpreviewError extends Error {}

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

  const explicit = getString(args, "config") ?? args.positionals[0];
  const cwd = process.cwd();

  const found = await discover({
    cwd,
    projectOnly: getBool(args, "project"),
    ...(explicit !== undefined ? { explicit } : {}),
  });

  const notes: string[] = [];

  if (explicit !== undefined && found.files.length === 0 && found.unreadable.length === 0) {
    throw new McpreviewError(`No config found at ${explicit}.`);
  }

  for (const failure of found.unreadable) {
    // An unreadable file is never treated as an empty one: that would report
    // a config full of servers as clean.
    notes.push(`Could not read ${labelFor(failure.path, cwd)} (${failure.reason}). It was not audited.`);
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

  if (found.files.length === 0 && explicit === undefined) {
    notes.push(`Looked in ${found.searched.length} standard locations and found no MCP config.`);
  } else if (audits.length === 0 && found.files.length > 0) {
    // "No servers" and "no config" are different answers, and a reader has to
    // be able to tell which one they got — otherwise a tool that looked in the
    // wrong place is indistinguishable from a machine with nothing configured.
    const read = found.files.map((file) => file.source.label).join(", ");
    notes.push(`Read ${read} — ${found.files.length === 1 ? "it declares" : "they declare"} no MCP servers.`);
  }

  const findings = sortFindings(audits.flatMap((audit) => audit.findings)).filter(
    (finding) => !ignore.has(finding.rule),
  );

  const report: Report = {
    version,
    sources,
    audits,
    findings,
    summary: summarise(audits),
    notes,
  };

  const options = { all: getBool(args, "all") };
  if (getBool(args, "json")) process.stdout.write(renderJson(report));
  else if (getBool(args, "markdown")) process.stdout.write(renderMarkdown(report, options));
  else process.stdout.write(renderTerminal(report, options));

  if (!getBool(args, "check")) return EXIT.ok;
  return gates(findings, failOn) ? EXIT.findings : EXIT.ok;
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
