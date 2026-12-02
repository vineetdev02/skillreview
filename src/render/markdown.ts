import { agentIsEmpty, agentLines, CLIENT_LABELS, collapse, where, type RenderOptions, type Report } from "../report.js";
import type { Level } from "../signals.js";
import { printable } from "./printable.js";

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
  const lines: string[] = ["<!-- skillreview -->", "## skillreview", ""];

  if (report.summary.servers === 0 && agentIsEmpty(report.agent)) {
    lines.push("No MCP servers configured, and no agent files found.", "");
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
      if (currentLevel !== undefined) lines.push("");
      currentLevel = finding.level;
      lines.push(`### ${MARK[finding.level]} ${LEVEL_TITLE[finding.level]}`, "");
    }
    lines.push(`- **${escape(finding.subject)}** — ${escape(finding.title)}`);
    if (finding.evidence) lines.push(`  ${code(finding.evidence)}`);
    if (finding.detail) lines.push(`  ${escape(finding.detail)}`);
    lines.push(`  <sub>${code(where(finding))} · \`${finding.rule}\`</sub>`);
  }

  for (const [group, count] of hidden) {
    lines.push("", `<sub>… and ${count} more ${group.replace(/-/g, " ")}.</sub>`);
  }

  lines.push("", "<details><summary>Where these came from</summary>", "");
  if (report.sources.length > 0) {
    lines.push("| config | client | servers |", "| --- | --- | --- |");
    for (const source of report.sources) {
      lines.push(`| ${code(source.label, true)} | ${CLIENT_LABELS[source.client]} | ${source.servers} |`);
    }
    lines.push("");
  }
  const agent = agentLines(report.agent);
  if (agent) lines.push(`Agent layer: ${escape(agent[0])}. ${escape(agent[1])}.`, "");
  lines.push("</details>", "");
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

  const agent = agentLines(report.agent);
  const servers = summary.servers > 0 || !agent ? `${summary.servers} MCP server${summary.servers === 1 ? "" : "s"} across ${report.sources.length} config${report.sources.length === 1 ? "" : "s"}` : "";
  const scanned = [servers, agent?.[0]].filter(Boolean).join("; ");
  return counted.length > 0 ? `${scanned} — ${counted.join(", ")}.` : `${scanned}.`;
}

function notes(report: Report): string[] {
  if (report.notes.length === 0) return [];
  return [...report.notes.map((note) => `<sub>${escape(note)}</sub>`), ""];
}

/*
 * escape() and code() are lockreview's text() and code() from lockreview/src/render/markdown.ts,
 * unchanged but for the name: a skill, a hook command and a plugin name are written by whoever
 * opened the pull request, which is the case those two were built and tested for.
 */

/**
 * Text from somewhere else, made inert in a comment: markdown punctuation escaped, HTML and
 * entities spelled out, and `@name` and `#123` broken with a zero-width space so they
 * neither notify anyone nor link anywhere. `#` runs before `@`, because the entity the
 * `@` rule writes contains `#8`.
 */
function escape(value: string): string {
  return printable(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\`*_[\]~|]/g, "\\$&")
    .replace(/#(?=\d)/g, "#&#8203;")
    .replace(/(?<![\w`])@(?=[\w-])/g, "@&#8203;");
}

/**
 * A code span that cannot be broken out of: the fence is one backtick longer than any run
 * inside. Inside a table a `|` still ends the cell, so it is escaped there.
 */
function code(value: string, inTable = false): string {
  const content = printable(value);
  const longest = Math.max(0, ...[...content.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  const padded = content.startsWith("`") || content.endsWith("`") ? ` ${content} ` : content;
  return `${fence}${inTable ? padded.replace(/\|/g, "\\|") : padded}${fence}`;
}
