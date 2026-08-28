import { CLIENT_LABELS, collapse, type RenderOptions, type Report } from "../report.js";
import type { Finding, Level } from "../signals.js";
import { c, terminalWidth } from "./ansi.js";

const MARK: Record<Level, string> = { high: "✗", warn: "!", info: "·" };
const PAINT: Record<Level, (text: string) => string> = { high: c.red, warn: c.yellow, info: c.gray };

export function renderTerminal(report: Report, options: RenderOptions): string {
  const width = terminalWidth();
  const lines: string[] = ["", header(report), ""];

  if (report.summary.servers === 0) {
    lines.push(`  ${c.dim("No MCP servers configured.")}`);
    lines.push(...noteLines(report));
    lines.push("");
    return `${lines.join("\n")}\n`;
  }

  lines.push(...sourceBlock(report));

  if (report.findings.length === 0) {
    lines.push("", `  ${c.green("✓")} ${c.bold("Nothing worth a second look.")}`);
    lines.push(...noteLines(report));
    lines.push("");
    return `${lines.join("\n")}\n`;
  }

  const { shown, hidden } = collapse(report.findings, options);
  let currentLevel: Level | undefined;

  for (const finding of shown) {
    if (finding.level !== currentLevel) {
      currentLevel = finding.level;
      lines.push("", `  ${PAINT[finding.level](c.bold(LEVEL_TITLE[finding.level]))}`);
    }
    lines.push(...findingLines(finding, width));
  }

  for (const [group, count] of hidden) {
    lines.push("", `  ${c.dim(`… and ${count} more ${group.replace(/-/g, " ")} — run with --all`)}`);
  }

  lines.push("", `  ${tally(report)}`);
  lines.push(...noteLines(report));
  lines.push("");
  return `${lines.join("\n")}\n`;
}

const LEVEL_TITLE: Record<Level, string> = {
  high: "Worth fixing",
  warn: "Worth a look",
  info: "For information",
};

function header(report: Report): string {
  const { summary } = report;
  const parts = [`${summary.servers} ${plural(summary.servers, "server")}`];
  if (summary.npm > 0) parts.push(`${summary.npm} npm`);
  if (summary.remote > 0) parts.push(`${summary.remote} remote`);
  if (summary.unresolved > 0) parts.push(`${summary.unresolved} not audited`);
  return `${c.bold("mcpreview")}  ${c.dim(parts.join(" · "))}`;
}

function sourceBlock(report: Report): string[] {
  const pad = Math.max(...report.sources.map((source) => source.label.length));
  return report.sources.map(
    (source) =>
      `  ${c.cyan(source.label.padEnd(pad))}  ${c.dim(`${CLIENT_LABELS[source.client]} · ${source.servers} ${plural(source.servers, "server")}`)}`,
  );
}

function findingLines(finding: Finding, width: number): string[] {
  // A package name is long and a scoped one is longer, so the title has to
  // wrap like the detail does — an overflowing first line is what makes a
  // report look broken in a narrow terminal.
  const lead = `    ${PAINT[finding.level](MARK[finding.level])} ${c.bold(finding.server)}  `;
  const [first, ...rest] = wrap(finding.title, width - 8 - finding.server.length);
  const lines = [`${lead}${first ?? ""}`];
  for (const line of rest) lines.push(`      ${line}`);

  if (finding.detail) {
    for (const line of wrap(finding.detail, width - 8)) lines.push(`      ${c.dim(line)}`);
  }
  lines.push(`      ${c.gray(`${finding.source} · ${finding.rule}`)}`);
  return lines;
}

function tally(report: Report): string {
  const { counts } = report.summary;
  const parts: string[] = [];
  if (counts.high > 0) parts.push(c.red(`${counts.high} worth fixing`));
  if (counts.warn > 0) parts.push(c.yellow(`${counts.warn} worth a look`));
  if (counts.info > 0) parts.push(c.gray(`${counts.info} informational`));
  return parts.join(c.dim(" · "));
}

function noteLines(report: Report): string[] {
  return report.notes.flatMap((note) => ["", c.dim(`  ${note}`)]);
}

function wrap(text: string, width: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line.length > 0 && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line.length === 0 ? word : `${line} ${word}`;
    }
  }
  if (line.length > 0) lines.push(line);
  return lines;
}

function plural(count: number, word: string): string {
  return count === 1 ? word : `${word}s`;
}
