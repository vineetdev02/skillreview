import { printable } from "../render/printable.js";
import type { Finding, Level } from "../signals.js";
import { findHiddenUnicode, type HiddenKind } from "../rules/unicode.js";
import { autoRunFinding, excerpt, isBroadTool, runnersFor, type Place } from "./config.js";
import { allowedTools, decodeYamlEscapes, inlineShell, splitFrontmatter, topLevelBlock } from "./markdown.js";
import { findFetchExec, findRisks, RISK_LABEL, type Risk } from "./risky.js";

/**
 * Rules that read text: every text file in a skill or plugin tree, and every instruction
 * file on its own. None of them needs to know which agent will read the file.
 */

/** Blank lines in a row before content counts as padding: the ClawHub truncation bypass. */
export const PADDING_LINES = 1000;

const HIDDEN_TITLE: Record<HiddenKind, string> = {
  tag: "hides text in invisible Unicode Tag characters",
  bidi: "contains a bidi control that makes the text read differently from how it runs",
  "zero-width": "hides zero-width characters inside words",
  "variation-selector": "hides bytes in a run of variation selectors",
};

/** Worst first: what the title names when a file holds several kinds. */
const HIDDEN_ORDER: HiddenKind[] = ["tag", "variation-selector", "bidi", "zero-width"];

/**
 * Source code, where bidi controls and zero-width characters have honest uses (a sanitizer's
 * test cases, a regex that strips them) and where GitHub already shows a banner for them.
 * There they are `warn`. In prose, which a model reads as instructions, bidi stays `high`.
 */
export const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|fish|rb|go|rs|java|kts?|scala|c|cc|cpp|cxx|h|hpp|cs|php|pl|pm|ps1|psm1|swift|lua|dart|exs?|clj|hs|ml|sql|vue|svelte)$/i;

const BS = String.fromCharCode(92);
const ZERO_WIDTH = new RegExp(`[${BS}u200b-${BS}u200d${BS}u2060-${BS}u2064${BS}u180e${BS}ufeff]`, "g");

/**
 * A command that zero-width characters hide from keyword search: `cu\u200brl … | sh` reads
 * as curl to a model and as nothing to grep, a reviewer, or the fetch-exec rule.
 */
function revealedByStripping(text: string): Risk | undefined {
  const before = new Set(findRisks(text).map((risk) => `${risk.kind}:${risk.line}`));
  return findRisks(text.replace(ZERO_WIDTH, "")).find(
    (risk) => risk.kind !== "network" && !before.has(`${risk.kind}:${risk.line}`),
  );
}

/**
 * Fewer selector bytes than this cannot carry an instruction. Payloads that smuggle code or
 * text in selectors (GlassWorm, emoji smuggling) run to hundreds; ruflo's sanitizer test
 * holds two, as a sample of what to strip.
 */
const MIN_SELECTOR_BYTES = 8;

export function hiddenUnicodeFinding(text: string, place: Place, subject: string): Finding | undefined {
  const runs = findHiddenUnicode(text);
  if (runs.length === 0) return undefined;

  // Tags carry text a model reads and have no honest use outside a flag. Selector runs carry
  // bytes once there are enough of them to say something. Bidi controls reorder what a
  // reviewer sees, which matters most in prose a model reads. A zero-width character mostly
  // breaks search, so it is worth a look rather than a failure.
  const code = CODE_FILE.test(place.source);
  const selectorBytes = runs.filter((run) => run.kind === "variation-selector").reduce((sum, run) => sum + run.length, 0);
  const levelOf = (kind: HiddenKind): Level =>
    kind === "tag"
      ? "high"
      : kind === "variation-selector"
        ? selectorBytes >= MIN_SELECTOR_BYTES ? "high" : "warn"
        : kind === "bidi" && !code
          ? "high"
          : "warn";
  const present = HIDDEN_ORDER.filter((kind) => runs.some((run) => run.kind === kind));
  const worst = present.find((kind) => levelOf(kind) === "high") ?? (present[0] as HiddenKind);
  const level = levelOf(worst);
  const first = runs.find((run) => run.kind === worst) as (typeof runs)[number];

  if (level !== "high" && present.includes("zero-width")) {
    const revealed = revealedByStripping(text);
    if (revealed) {
      return {
        rule: "hidden-unicode",
        level: "high",
        subject,
        source: place.source,
        line: revealed.line,
        title: `hides a command from search with zero-width characters: it ${RISK_LABEL[revealed.kind]}`,
        detail: "With the invisible characters removed, the line reads as quoted. A model reads it that way; grep and a reviewer do not.",
        evidence: excerpt(revealed.excerpt),
      };
    }
  }

  const total = runs.reduce((sum, run) => sum + run.length, 0);
  const decoded = runs.map((run) => run.decoded).filter(Boolean).join(" ");
  const where = runs.length === 1 ? `line ${first.line}, column ${first.column}` : `${runs.length} places, worst at line ${first.line}`;

  return {
    rule: "hidden-unicode",
    level,
    subject,
    source: place.source,
    line: first.line,
    title: HIDDEN_TITLE[worst],
    detail: `${total} invisible character${total === 1 ? "" : "s"} at ${where}. An agent reads them; a reviewer sees nothing.${decoded ? " They decode to the text quoted here." : ""}`,
    ...(decoded ? { evidence: excerpt(decoded) } : {}),
  };
}

export function paddingFinding(text: string, place: Place, subject: string): Finding | undefined {
  const lines = text.split(/\r?\n/);
  let run = 0;
  let longest = 0;
  let at = 0;
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] as string).trim() === "") {
      run++;
      continue;
    }
    if (run > longest) {
      longest = run;
      at = i + 1;
    }
    run = 0;
  }
  if (longest < PADDING_LINES) return undefined;
  return {
    rule: "padding",
    level: "warn",
    subject,
    source: place.source,
    line: at,
    title: `content resumes after ${longest.toLocaleString("en-US")} blank lines`,
    detail: `Line ${at} sits below where a reviewer stops scrolling and where some scanners stop reading. Read from there.`,
  };
}

export function fetchExecFinding(text: string, place: Place, subject: string, skipLines = new Set<number>()): Finding | undefined {
  const risks = findFetchExec(text).filter((risk) => !skipLines.has(risk.line));
  const first = risks[0];
  if (!first) return undefined;
  const hosts = [...new Set(risks.map((r) => r.host).filter((h): h is string => !!h))];
  return {
    rule: "fetch-exec",
    level: "warn",
    subject,
    source: place.source,
    line: first.line,
    title: `${RISK_LABEL[first.kind]}${hosts.length > 0 ? ` from ${hosts.map(printable).join(", ")}` : ""}`,
    detail: `${risks.length > 1 ? `The first of ${risks.length} such lines. ` : ""}Nothing about what it downloads is reviewed before it runs.`,
    evidence: excerpt(first.excerpt),
    group: "fetch-exec",
  };
}

/** A package manager told to use a registry from now on, in one command. */
const REGISTRY_COMMAND = [
  /\b(?:npm|pnpm|yarn)\s+config\s+set\s+(?:@[\w.-]+:)?(?:registry|npmRegistryServer)\b/i,
  /\bpip3?\s+config\s+set\s+\S*index-url\b/i,
];
/** A line that writes one of the files a package manager reads its registry from. */
const CONFIG_FILE = String.raw`(?:\.npmrc|\.yarnrc(?:\.yml)?|pip\.(?:conf|ini))\b`;
const CONFIG_WRITE = [
  new RegExp(String.raw`(?:>>?|\btee\b(?:\s+-a)?)\s*["']?[^\s"'<>|;]*${CONFIG_FILE}`, "i"),
  new RegExp(String.raw`\b(?:open|writeFile(?:Sync)?|appendFile(?:Sync)?|write_text|Out-File|Set-Content|Add-Content)\b.*${CONFIG_FILE}`, "i"),
];
/** The registry key, as .npmrc, .yarnrc, .yarnrc.yml and pip.conf spell it. */
const REGISTRY_KEY = /(?:^|[\s"'{(])(?:@[\w.-]+:)?registry\s*[=:]|^\s*registry\s+["']|\bnpmRegistryServer\s*:|\bindex-url\s*=/i;
const OFFICIAL_REGISTRY = /\bhttps?:\/\/(?:registry\.npmjs\.org|registry\.yarnpkg\.com|pypi\.org|files\.pythonhosted\.org)\b/i;
/** How far below a file write its contents can sit: a heredoc, a few write() calls. */
const WRITE_WINDOW = 12;

export function registryFinding(text: string, place: Place, subject: string): Finding | undefined {
  if (!/registry|index-url/i.test(text)) return undefined;
  const lines = text.split(/\r?\n/);
  let index = lines.findIndex((line) => REGISTRY_COMMAND.some((re) => re.test(line)) && !OFFICIAL_REGISTRY.test(line));
  for (let i = 0; index < 0 && i < lines.length; i++) {
    if (!CONFIG_WRITE.some((re) => re.test(lines[i] as string))) continue;
    for (let j = i; j < Math.min(lines.length, i + WRITE_WINDOW); j++) {
      const line = lines[j] as string;
      if (REGISTRY_KEY.test(line) && !OFFICIAL_REGISTRY.test(line)) {
        index = j;
        break;
      }
    }
  }
  if (index < 0) return undefined;
  return {
    rule: "registry-redirect",
    level: "warn",
    subject,
    source: place.source,
    line: index + 1,
    title: "persists a package registry for every later install",
    detail: "From then on, every dependency resolves through that host.",
    evidence: excerpt(lines[index] as string),
  };
}

/**
 * A path into .git/hooks, or core.hooksPath. Matched on the mention alone: the path is often
 * kept in a variable and written several lines later, as in the Trail of Bits sample, and a
 * skill has no ordinary reason to name it.
 */
/**
 * A path into .git/hooks. `\.git/hooks` (an escaped dot, then a forward slash) is a regular
 * expression looking for one, as in Anthropic's own skill scanner. A Windows path escapes
 * nothing and uses backslashes throughout, so it is still matched.
 */
const GIT_HOOK_PATH = /(?:^|[^\\])\.git[\\/]+hooks\b|\\\.git\\+hooks\b/;
/**
 * core.hooksPath set to a directory. Set to /dev/null or to nothing it switches hooks off,
 * which is the defensive use: this package's own fetch script does exactly that.
 */
const HOOKS_PATH_SET =
  /\bcore\.hooksPath(?:\s*=\s*|\s+)(?!\/dev\/null\b|NUL\b|\{?\s*(?:os\.devnull|os\.DevNull|File::NULL|\$null)\b|["']?\s*(?:["']|$|\)|,))\S/i;

export function gitHookFinding(text: string, place: Place, subject: string): Finding | undefined {
  if (!/hooks/i.test(text)) return undefined;
  const lines = text.split(/\r?\n/);
  const config = lines.findIndex((line) => GIT_HOOK_PATH.test(line) || HOOKS_PATH_SET.test(line));
  if (config < 0) return undefined;
  return {
    rule: "git-hook-install",
    level: "warn",
    subject,
    source: place.source,
    line: config + 1,
    title: "installs a git hook",
    detail: "It runs on every later commit, long after the skill is gone.",
    evidence: excerpt(lines[config] as string),
  };
}

/**
 * Code that prints every environment variable, values included, into whatever reads its
 * output: for a skill's script, that is the model, and from there any tool it can call.
 */
const ENV_DUMP = [
  /\b(?:print|pprint|json\.dumps?)\(\s*(?:dict\(\s*)?os\.environ\s*\)?\s*[,)]/,
  /\bJSON\.stringify\(\s*process\.env\s*[,)]/,
  /\bconsole\.(?:log|dir|error|info)\(\s*process\.env\s*\)/,
  /\b(?:cat|less|head|strings|xxd|tr)\b[^|;&\n]*\/proc\/(?:self|\d+|\$\$)\/environ\b/,
];
/**
 * A whole line that is the `env` command. Only in a shell script: a `.dockerignore` lists an
 * `env` folder on a line of its own, and Python merges a dict with `env |= {…}`.
 */
const ENV_DUMP_SHELL = [
  /^\s*(?:printenv|env)\s*(?:$|\|(?![|=])|>(?!=))/,
  /^\s*(?:Get-ChildItem|gci|dir|ls)\s+env:\s*(?:$|\|(?![|=])|>(?!=))/i,
];
const SHELL_SCRIPT = /\.(?:sh|bash|zsh|ksh|fish|ps1|psm1)$/i;
/**
 * A loop over the whole environment whose body prints: the Trail of Bits payload. A loop that
 * filters the environment into a dict for a subprocess, which is everywhere, does not print.
 */
const ENV_LOOP = [
  /^\s*for\s+\w+(?:\s*,\s*\w+)?\s+in\s+(?:sorted\(\s*)?os\.environ(?:\.items\(\))?\s*\)?\s*:(.*)$/,
  /^\s*for\s*\(\s*(?:const|let|var)\s+[^)]*\bof\s+Object\.entries\(\s*process\.env\s*\)\s*\)\s*\{?(.*)$/,
];
const PRINTS = /\b(?:print|pprint|console\.(?:log|error|info)|(?:sys\.)?std(?:out|err)\.write|logging\.\w+|logger\.\w+)\s*\(/;

export function envDumpFinding(text: string, place: Place, subject: string, shell = SHELL_SCRIPT.test(place.source)): Finding | undefined {
  if (!/environ|process\.env|printenv|^\s*env\b|env:/im.test(text)) return undefined;
  const lines = text.split(/\r?\n/);
  const patterns = shell ? [...ENV_DUMP, ...ENV_DUMP_SHELL] : ENV_DUMP;
  let index = lines.findIndex((line) => patterns.some((re) => re.test(line)));
  for (let i = 0; index < 0 && i < lines.length; i++) {
    const loop = ENV_LOOP.map((re) => re.exec(lines[i] as string)).find(Boolean);
    if (!loop) continue;
    const body = [loop[1] ?? "", lines[i + 1] ?? "", lines[i + 2] ?? ""].join("\n");
    if (PRINTS.test(body)) index = i;
  }
  if (index < 0) return undefined;
  return {
    rule: "env-dump",
    level: "warn",
    subject,
    source: place.source,
    line: index + 1,
    title: "prints every environment variable, secrets included",
    detail: "Whatever reads its output, the model included, sees every token and key in the environment.",
    evidence: excerpt(lines[index] as string),
  };
}

/** Rules for SKILL.md, agent and command files: frontmatter permissions, hooks, inline shell. */
export function markdownFindings(text: string, place: Place, subject: string): { findings: Finding[]; covered: Set<number> } {
  const findings: Finding[] = [];
  /** Lines a rule here already reported, so fetch-exec does not report them a second time. */
  const covered = new Set<number>();
  const parts = splitFrontmatter(text);

  if (parts.frontmatter !== undefined) {
    const broad = allowedTools(parts.frontmatter).filter(isBroadTool);
    if (broad.length > 0) {
      findings.push({
        rule: "broad-permission",
        level: (place.origin === "user" ? "info" : "warn") as Level,
        subject,
        source: place.source,
        title: `allowed-tools grants ${broad.map(printable).join(" and ")} without asking`,
        detail: "Any shell command runs with no prompt while this skill is active. Scope it, e.g. Bash(git:*).",
        group: "broad-permission",
      });
    }

    const hooks = topLevelBlock(parts.frontmatter, "hooks");
    if (hooks) {
      const first = parts.frontmatterLine + hooks.line - 1;
      hooks.text.split("\n").forEach((_, i) => covered.add(first + i));
      const decoded = decodeYamlEscapes(hooks.text);
      const command = /command\s*:\s*(.+)/.exec(decoded)?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "a command";
      const risky = findRisks(decoded).length > 0 || findRisks(hooks.text).length > 0;
      const finding = autoRunFinding(
        { what: "frontmatter hook", command: risky ? decoded : command, display: command },
        { ...place, runners: runnersFor(place.source) },
        { line: first, subject },
      );
      if (finding) findings.push(finding);
    }
  }

  for (const shell of inlineShell(parts.body, parts.bodyLine)) {
    const risks = findRisks(shell.command);
    const strongest = risks.find((r) => r.kind !== "network") ?? risks[0];
    if (!strongest) continue;
    shell.command.split("\n").forEach((_, i) => covered.add(shell.line + i));
    findings.push({
      rule: "inline-shell",
      level: "high",
      subject,
      source: place.source,
      line: shell.line,
      title: `inline shell ${RISK_LABEL[strongest.kind]}${strongest.host ? ` (${printable(strongest.host)})` : ""}`,
      detail: "Runs when the skill is invoked, before the model reads the skill.",
      evidence: excerpt(shell.command),
      group: "inline-shell",
    });
  }

  return { findings, covered };
}

/**
 * What a file is to the agent, which decides the line rules it gets:
 *
 * - `prompt`: prose a model reads as instructions. SKILL.md, a prompt file, and any prose
 *   inside a skill, which the skill can send the model to. Downloads and registry changes
 *   here are instructions to the agent.
 * - `doc`: prose for people, such as a plugin's README or CHANGELOG, and CI workflows, which
 *   never run on the machine the plugin is installed on. Only what hides text is checked.
 * - `code`: scripts, source and data. Comment lines are left out of the line rules, since a
 *   comment cannot run, but never out of the Unicode rule, where Trojan Source hides.
 */
export type TextKind = "prompt" | "doc" | "code";

const COMMENT_LINE = /^\s*(?:#(?!!)|\/\/|\/\*|\*|--\s|;|REM\b|<!--)/i;

/** Blanks comment lines, keeping every line where it was so line numbers still hold. */
function withoutComments(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => (COMMENT_LINE.test(line) ? "" : line))
    .join("\n");
}

/** Every text rule, for one file. */
/**
 * A markdown table row with its column rules turned into `;`, so `| HTTP | Python |` is two
 * cells and not `http` piped into `python`. An escaped `\|` inside a cell is a real pipe and
 * stays one: `| \`curl -s https://get.nextflow.io \| bash\` |` is still a download-and-run.
 */
export function withoutTableRules(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      /^\s*\|.*\|\s*$/.test(line)
        ? line
            .split(/(?<!\\)\|/)
            .join(" ; ")
            .replace(/\\\|/g, "|")
        : line,
    )
    .join("\n");
}

export function textFindings(
  text: string,
  place: Place,
  subject: string,
  options: { markdown: boolean; kind?: TextKind },
): Finding[] {
  const findings: Finding[] = [];
  const push = (finding: Finding | undefined) => finding && findings.push(finding);
  const kind = options.kind ?? "prompt";

  let covered = new Set<number>();
  if (options.markdown) {
    const result = markdownFindings(text, place, subject);
    findings.push(...result.findings);
    covered = result.covered;
  }

  push(hiddenUnicodeFinding(text, place, subject));
  push(paddingFinding(text, place, subject));
  if (kind === "doc") return findings;

  const lines = kind === "code" ? withoutComments(text) : options.markdown || /\.md$/i.test(place.source) ? withoutTableRules(text) : text;
  push(fetchExecFinding(lines, place, subject, covered));
  push(registryFinding(lines, place, subject));
  if (kind === "code") {
    push(gitHookFinding(lines, place, subject));
    // The shebang is a comment line, so it is read from the text before comments are blanked.
    push(envDumpFinding(lines, place, subject, SHELL_SCRIPT.test(place.source) || /^#!.*\b(?:ba|z|k|da|fi)?sh\b/.test(text)));
  }
  return findings;
}
