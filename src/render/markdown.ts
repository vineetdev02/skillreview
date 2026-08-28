import { CLIENT_LABELS, collapse, type RenderOptions, type Report } from "../report.js";
import type { Level } from "../signals.js";

const MARK: Record<Level, string> = { high: "🔴", warn: "🟡", info: "⚪" };
const LEVEL_TITLE: Record<Level, string> = {
  high: "Worth fixing",
  warn: "Worth a look",
  info: "For information",
};

/**
 * The pull request comment. It carries an HTML marker so a workflow can use
 * `gh pr comment --edit-last` to replace its own previous comment rather than
 * stacking one per push — the convention the other packages here already use.
 */
export function renderMarkdown(report: Report, options: RenderOptions): string {
  const lines: string[] = ["<!-- mcpreview -->", "## mcpreview", ""];

  if (report.summary.servers === 0) {
    lines.push("No MCP servers configured.", "");
    lines.push(...notes(report));
    return `${lines.join("\n")}\n`;
  }

  lines.push(summaryLine(report), "");

  if (report.findings.length === 0) {
    lines.push("✅ **Nothing worth a second look.**", "");
    lines.push(...notes(report));
    return `${lines.join("\n")}\n`;
  }

  const { shown, hidden } = collapse(report.findings, options);
  let currentLevel: Level | undefined;

  for (const finding of shown) {
    if (finding.level !== currentLevel) {
      currentLevel = finding.level;
      lines.push(`### ${MARK[finding.level]} ${LEVEL_TITLE[finding.level]}`, "");
    }
    lines.push(`- **${escape(finding.server)}** — ${escape(finding.title)}`);
    if (finding.detail) lines.push(`  ${escape(finding.detail)}`);
    lines.push(`  <sub>\`${escape(finding.source)}\` · \`${finding.rule}\`</sub>`);
  }

  for (const [group, count] of hidden) {
    lines.push("", `<sub>… and ${count} more ${group.replace(/-/g, " ")}.</sub>`);
  }

  lines.push("", "<details><summary>Where these came from</summary>", "");
  lines.push("| config | client | servers |", "| --- | --- | --- |");
  for (const source of report.sources) {
    lines.push(`| \`${escape(source.label)}\` | ${CLIENT_LABELS[source.client]} | ${source.servers} |`);
  }
  lines.push("", "</details>", "");
  lines.push(...notes(report));

  return `${lines.join("\n")}\n`;
}

function summaryLine(report: Report): string {
  const { summary } = report;
  const counted = [
    summary.counts.high > 0 ? `**${summary.counts.high} worth fixing**` : "",
    summary.counts.warn > 0 ? `${summary.counts.warn} worth a look` : "",
    summary.counts.info > 0 ? `${summary.counts.info} informational` : "",
  ].filter(Boolean);

  const scanned = `${summary.servers} server${summary.servers === 1 ? "" : "s"} across ${report.sources.length} config${report.sources.length === 1 ? "" : "s"}`;
  return counted.length > 0 ? `${scanned} — ${counted.join(", ")}.` : `${scanned}.`;
}

function notes(report: Report): string[] {
  if (report.notes.length === 0) return [];
  return [...report.notes.map((note) => `<sub>${escape(note)}</sub>`), ""];
}

/** Keeps a package name with underscores from turning into italics. */
function escape(text: string): string {
  return text.replace(/([\\`*_{}[\]<>|])/g, "\\$1");
}
