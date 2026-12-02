/**
 * Risky content: the few shapes of command text that turn "runs something" into "runs
 * something from somewhere else" or "sends something somewhere else".
 *
 * These decide two things:
 *
 * - An auto-run command (a hook, a settings helper, a monitor, an MCP server) is `high` when
 *   it holds any of them, and `warn` otherwise.
 * - In any other file, the fetch-and-execute shapes alone are `fetch-exec` at `warn`.
 *
 * Every pattern here is about structure, not reputation. There is no list of bad domains to
 * go stale. The host is always shown instead, so the reviewer, who knows whether
 * `sh.rustup.rs` belongs in this repository, decides.
 */

export type RiskKind = "fetch-exec" | "base64-shell" | "credential-read" | "network";

export interface Risk {
  kind: RiskKind;
  /** 1-based line where the logical line containing it starts. */
  line: number;
  /** The remote host named on that line, when there is one. */
  host?: string;
  /** The line itself, trimmed and cut to a readable length. Print it through printable(). */
  excerpt: string;
}

/** An interpreter, optionally behind sudo or a path: `sh`, `/bin/bash`, `sudo -E python3`. */
const SHELL = String.raw`(?:sudo\s+(?:-\S+\s+)*)?(?:\S*/)?(?:(?:ba|z|da|k|fi|tc|c|a)?sh|python[0-9.]*|perl|ruby|node|php|pwsh|powershell)\b`;
const FETCH = String.raw`\b(?:curl|wget|fetch|http|xh)\b`;
/** `| tee file` or `| cat` between the download and the interpreter changes nothing. */
const PASS_THROUGH = String.raw`(?:\|\s*(?:tee|cat)\b[^|;&\n]*)*`;

/**
 * A download piped into an interpreter. The fetch needs an argument: "never run `curl | sh`
 * lines" names the pattern, and a curl with nothing to fetch downloads nothing. The interpreter
 * and what follows it are captured so the arguments can be read, below.
 */
const PIPE_TO_INTERPRETER = new RegExp(
  String.raw`${FETCH}\s+[^|;&\s][^|;&\n]*?${PASS_THROUGH}\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:\S*/)?((?:ba|z|da|k|fi|tc|c|a)?sh|python[0-9.]*|perl|ruby|node|php|pwsh|powershell)\b([^|;&\n]*)`,
  "gi",
);

/** For each interpreter, the flags that make it take its program from an argument. */
const PROGRAM_FLAG: [RegExp, RegExp][] = [
  [/^(?:ba|z|da|k|fi|tc|c|a)?sh$/i, /^-[a-z]*c[a-z]*$/i],
  [/^python[0-9.]*$/i, /^-[a-z]*[cm][a-z]*$/i],
  [/^node$/i, /^(?:-[a-z]*[ep][a-z]*|--eval|--print)(?:=.*)?$/i],
  [/^(?:perl|ruby)$/i, /^-\w*e\w*$/],
  [/^php$/i, /^-[a-z]*r[a-z]*$/i],
  [/^(?:pwsh|powershell)$/i, /^-c(?:ommand)?$/i],
];

/**
 * True when the interpreter runs a program given on its command line, so what was piped in
 * is that program's input: `curl … | python3 -m json.tool`, `| python3 -c 'import json…'`,
 * `| node -e …`. Only the flags before the first ordinary argument count, and `-` (read the
 * program from stdin) after `-Command` still executes the download.
 */
function programFromArgument(name: string, args: string): boolean {
  const flag = PROGRAM_FLAG.find(([interpreter]) => interpreter.test(name))?.[1];
  if (!flag) return false;
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string;
    if (token === "-" || token === "--" || !token.startsWith("-")) return false;
    if (flag.test(token)) return tokens[i + 1] !== "-";
  }
  return false;
}

function pipesDownloadIntoInterpreter(line: string): boolean {
  for (const match of line.matchAll(PIPE_TO_INTERPRETER)) {
    if (!programFromArgument(match[1] as string, match[2] ?? "")) return true;
  }
  return false;
}

const FETCH_EXEC: RegExp[] = [
  new RegExp(String.raw`(?:\b(?:ba|z)?sh|\bsource|(?:^|\s)\.)\s+<\(\s*(?:curl|wget)\b`, "i"),
  new RegExp(String.raw`\b(?:eval|(?:ba|z)?sh\s+-c)\s+["']?(?:\$\(|` + "`" + String.raw`)\s*(?:curl|wget)\b`, "i"),
  new RegExp(String.raw`\b(?:iwr|irm|invoke-webrequest|invoke-restmethod)\b[^|\n]*\|\s*(?:iex|invoke-expression)\b`, "i"),
  new RegExp(String.raw`\b(?:iex|invoke-expression)\b[\s(]*(?:new-object\s+(?:system\.)?net\.webclient\)?\.downloadstring|iwr|irm|invoke-webrequest|invoke-restmethod)\b`, "i"),
  new RegExp(String.raw`\bexec\s*\(\s*(?:(?:urllib\.request\.)?urlopen|requests\.get)\s*\(`, "i"),
];

const BASE64_SHELL: RegExp[] = [
  new RegExp(String.raw`\bbase64\s+(?:-d|--decode|-D)\b[^|;&\n]*\|\s*${SHELL}`, "i"),
  new RegExp(String.raw`\b(?:pwsh|powershell)(?:\.exe)?\b[^\n]*\s-e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?\s+[A-Za-z0-9+/=]{16,}`, "i"),
  new RegExp(String.raw`\bexec\s*\(\s*(?:base64\.)?b64decode\s*\(`, "i"),
];

const CREDENTIAL_READ: RegExp[] = [
  new RegExp(String.raw`(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)[\\/]+\.(?:ssh|aws|gnupg|kube|docker|azure|config[\\/]+gcloud)\b`, "i"),
  new RegExp(String.raw`(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)[\\/]+\.(?:npmrc|netrc|pypirc|git-credentials)\b`, "i"),
  /\bid_(?:rsa|dsa|ecdsa|ed25519)\b/,
  /\.aws[\\/]+credentials\b/i,
  /\bsecurity\s+find-(?:generic|internet)-password\b/i,
  /\/etc\/shadow\b/,
  /\b(?:cat|less|more|head|tail|type|source)\s+[^|;&\n]*(?:^|[\s/"'])\.env\b/i,
];

const URL_TOOL = /\b(?:curl|wget|fetch|http|xh|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i;
const SOCKET_TOOL = /\b(?:nc|ncat|netcat|socat|telnet|ssh|scp|sftp|rsync|ftp)\b/i;
const URL = /\b(?:https?|wss?|ftp):\/\/(\[[^\]]+\]|[^/\s"'`|;:)<>]+)/gi;

/**
 * One cheap test that every risky line passes: a superset of every pattern above. Most lines
 * of most files contain none of these words, and skipping them is what keeps a 20,000-file
 * marketplace from costing twenty regular expressions per line.
 */
const MAYBE_RISKY =
  /curl|wget|fetch|http|xh\b|iwr|irm|invoke|iex|urlopen|requests|base64|b64decode|pwsh|powershell|~[\\/]|\$\{?HOME|USERPROFILE|id_(?:rsa|dsa|ecdsa|ed25519)|\.aws|find-(?:generic|internet)-password|\/etc\/shadow|\.env\b|\b(?:nc|ncat|netcat|socat|telnet|ssh|scp|sftp|rsync|ftp)\b/i;

const LOCAL_HOST = /^(?:localhost|.+\.localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal)$/i;

export function isLocalHost(host: string): boolean {
  return LOCAL_HOST.test(host);
}

/** The first non-local host a line names in a URL. */
export function remoteHost(line: string): string | undefined {
  for (const match of line.matchAll(URL)) {
    const host = (match[1] as string).toLowerCase();
    if (!isLocalHost(host)) return host;
  }
  return undefined;
}

/** Joins `\`-continued lines, remembering where each logical line began. */
function logicalLines(text: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  const physical = text.split(/\r?\n/);
  for (let i = 0; i < physical.length; i++) {
    const start = i + 1;
    let joined = physical[i] as string;
    while (joined.endsWith("\\") && i + 1 < physical.length) {
      joined = `${joined.slice(0, -1)} ${physical[++i] as string}`;
    }
    out.push({ line: start, text: joined });
  }
  return out;
}

function excerpt(line: string): string {
  const trimmed = line.trim();
  return trimmed.length > 140 ? `${trimmed.slice(0, 137)}...` : trimmed;
}

/**
 * Every risk in a piece of text, at most one per kind per line. `network` is only reported
 * for lines that hold none of the stronger kinds, since those already name the host.
 */
export function findRisks(text: string): Risk[] {
  const risks: Risk[] = [];
  if (!MAYBE_RISKY.test(text)) return risks;
  for (const { line, text: content } of logicalLines(text)) {
    if (!MAYBE_RISKY.test(content)) continue;
    const host = remoteHost(content);
    const at = (kind: RiskKind): Risk => ({ kind, line, ...(host ? { host } : {}), excerpt: excerpt(content) });
    const before = risks.length;

    if (pipesDownloadIntoInterpreter(content) || FETCH_EXEC.some((re) => re.test(content))) risks.push(at("fetch-exec"));
    if (BASE64_SHELL.some((re) => re.test(content))) risks.push(at("base64-shell"));
    if (CREDENTIAL_READ.some((re) => re.test(content))) risks.push(at("credential-read"));

    if (risks.length === before) {
      const viaUrl = host !== undefined && URL_TOOL.test(content);
      const viaSocket = SOCKET_TOOL.test(content) && !/\b(?:localhost|127\.0\.0\.1|::1)\b/.test(content);
      if (viaUrl || viaSocket) risks.push(at("network"));
    }
  }
  return risks;
}

/** Only the shapes that download and execute: what `fetch-exec` reports outside auto-run. */
export function findFetchExec(text: string): Risk[] {
  return findRisks(text).filter((risk) => risk.kind === "fetch-exec" || risk.kind === "base64-shell");
}

export const RISK_LABEL: Record<RiskKind, string> = {
  "fetch-exec": "downloads and runs code",
  "base64-shell": "decodes base64 into a shell",
  "credential-read": "reads a credential file",
  network: "contacts a remote host",
};

/**
 * What a base64 literal in a command decodes to, when it decodes to readable text. Shown next
 * to a base64-into-shell finding, because the reviewer's next step is always to decode it.
 */
export function revealBase64(command: string): string | undefined {
  for (const token of command.match(/[A-Za-z0-9+/]{16,}={0,2}/g) ?? []) {
    const decoded = Buffer.from(token, "base64").toString("utf8");
    const printable = decoded.replace(/[^\x20-\x7e\t\n]/g, "");
    if (decoded.length >= 8 && printable.length / decoded.length > 0.95) return decoded.trim();
  }
  return undefined;
}
