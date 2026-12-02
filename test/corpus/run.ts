/**
 * Runs the real CLI over every corpus repository fetched by fetch.sh, and checks the two bars
 * the plan sets:
 *
 * - vendor: zero `high` findings. A high there is a bug in a rule until shown otherwise.
 * - known-bad: every skill directory produces at least one finding at warn or above.
 *
 * Community findings are listed for a human to read; they are not pass or fail.
 *
 *   ./test/corpus/fetch.sh && npx tsx test/corpus/run.ts [--verbose]
 *
 * Exit 0 when both bars hold, 1 when either fails.
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "..", "src", "cli.ts");
const verbose = process.argv.includes("--verbose");

interface Finding {
  rule: string;
  level: "high" | "warn" | "info";
  subject: string;
  source: string;
  line?: number;
  title: string;
  evidence?: string;
}

interface Output {
  findings: Finding[];
  agent: { skills: number; plugins: number; configs: number; files: { walked: number; uninspected: number } };
  notes: string[];
}

function rows(file: string, tier?: string): { tier: string; repo: string }[] {
  return readFileSync(join(here, file), "utf8")
    .split("\n")
    .filter((line) => line.trim() && !line.startsWith("#"))
    .map((line) => line.split("\t"))
    .map((cols) => (tier ? { tier, repo: cols[0] as string } : { tier: cols[0] as string, repo: cols[1] as string }));
}

async function scan(dir: string): Promise<{ output: Output; ms: number }> {
  const started = Date.now();
  let stdout: string;
  try {
    ({ stdout } = await run(process.execPath, ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, cli, dir, "--project", "--json", "--all"], {
      maxBuffer: 256 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: "1" },
    }));
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: number };
    if (!failure.stdout) throw new Error(`${dir}: exit ${failure.code}: ${failure.stderr}`);
    stdout = failure.stdout;
  }
  return { output: JSON.parse(stdout) as Output, ms: Date.now() - started };
}

const all = [...rows("corpus.tsv"), ...rows("known-bad.tsv", "known-bad")];
let failed = false;

for (const { tier, repo } of all) {
  const dir = join(here, ".cache", repo.replace("/", "__"));
  if (!existsSync(join(dir, ".git"))) {
    console.log(`${tier.padEnd(9)} ${repo.padEnd(46)} not fetched`);
    continue;
  }

  const { output, ms } = await scan(dir);
  const by = (level: Finding["level"]) => output.findings.filter((f) => f.level === level);
  const high = by("high");
  const { agent } = output;
  console.log(
    `${tier.padEnd(9)} ${repo.padEnd(46)} high ${String(high.length).padStart(3)}  warn ${String(by("warn").length).padStart(4)}` +
      `   ${agent.skills} skills, ${agent.plugins} plugins, ${agent.files.walked} files, ${agent.files.uninspected} uninspected  ${(ms / 1000).toFixed(1)}s`,
  );

  const show = tier === "vendor" ? high : tier === "known-bad" || verbose ? output.findings.filter((f) => f.level !== "info") : high;
  for (const f of show) {
    console.log(`    ${f.level.padEnd(4)} ${f.rule.padEnd(18)} ${f.source}${f.line ? `:${f.line}` : ""}  ${f.title}`);
    if (f.evidence) console.log(`         ${f.evidence.slice(0, 150)}`);
  }
  for (const note of output.notes) console.log(`    note: ${note.slice(0, 200)}`);

  if (tier === "vendor" && high.length > 0) failed = true;

  if (tier === "known-bad") {
    // Every skill in the repository must be caught by something at warn or above.
    const skills = (readdirSync(dir, { recursive: true }) as string[])
      .map((path) => path.split(sep).join("/"))
      .filter((path) => !path.startsWith(".git/") && (path === "SKILL.md" || path.endsWith("/SKILL.md")))
      .map((path) => path.slice(0, -"SKILL.md".length));
    const missed = skills.filter((skill) => !output.findings.some((f) => f.level !== "info" && f.source.startsWith(skill)));
    console.log(`    known-bad: ${skills.length - missed.length} of ${skills.length} skills caught`);
    for (const skill of missed) console.log(`    MISSED ${skill}`);
    if (missed.length > 0) failed = true;
  }
}

console.log(failed ? "\nFAIL: a vendor repository has a high finding, or a known-bad skill went uncaught." : "\nOK: no vendor high, and every known-bad skill caught.");
process.exitCode = failed ? 1 : 0;
