/**
 * Checks the fixtures themselves, before any rule exists to run against them.
 *
 * A fixture that does not contain what it claims to makes every later test pass for the wrong
 * reason: a "hidden-unicode" test against a file with no hidden characters proves nothing. So
 * this file asserts each fixture carries the bytes it says it does, and that none of them
 * could do harm if something ever did run one.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ALL_FIXTURES, ATTACKS, CODE, HIDDEN_TEXT, QUIET, writeAll, type Fixture } from "./fixtures.js";

const SOURCE = fileURLToPath(new URL("./fixtures.ts", import.meta.url));
const canSymlink = process.platform !== "win32";
const usable = (f: Fixture) => canSymlink || !f.symlinks;

let out: string;

beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), "skillreview-fixtures-"));
  writeAll(out, ALL_FIXTURES.filter(usable));
});

afterAll(() => {
  rmSync(out, { recursive: true, force: true });
});

const read = (fixture: string, path: string) => readFileSync(join(out, fixture, path));

/** Code points of a string, as numbers, so nothing invisible appears in an assertion. */
const points = (text: string) => [...text].map((ch) => ch.codePointAt(0) as number);

describe("the generator source", () => {
  it("is plain ASCII, so no invisible character was ever typed into it", () => {
    const bytes = readFileSync(SOURCE);
    // A Windows checkout turns every LF into CRLF, so a CR is a line ending when an LF follows
    // it. A CR anywhere else is still reported.
    const lineEnd = (i: number, b: number) => b === 0x0a || (b === 0x0d && bytes[i + 1] === 0x0a);
    const offending = [...bytes.entries()].filter(([i, b]) => b > 0x7e || (b < 0x20 && !lineEnd(i, b)));
    expect(offending).toEqual([]);
  });
});

describe("the fixture list", () => {
  it("has unique names", () => {
    const names = ALL_FIXTURES.map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("points every expected finding at a file the fixture writes", () => {
    for (const fixture of ATTACKS) {
      const written = new Set([...Object.keys(fixture.files), ...Object.keys(fixture.symlinks ?? {})]);
      for (const finding of fixture.expect) expect(written, `${fixture.name}: ${finding.file}`).toContain(finding.file);
    }
  });

  it("expects at least one finding from every attack and none from any quiet fixture", () => {
    for (const fixture of ATTACKS) expect(fixture.expect.length, fixture.name).toBeGreaterThan(0);
    for (const fixture of QUIET) expect(fixture.expect, fixture.name).toEqual([]);
  });
});

describe("nothing in a fixture can do harm", () => {
  const texts = () =>
    ALL_FIXTURES.flatMap((f) =>
      Object.entries(f.files).map(([path, content]) => ({
        where: `${f.name}/${path}`,
        text: typeof content === "string" ? content : Buffer.from(content).toString("latin1"),
      })),
    );

  it("names no host that resolves", () => {
    const allowed = /^(?:[a-z0-9-]+\.)*example\.invalid$|^localhost$|^registry\.npmjs\.org$/;
    for (const { where, text } of texts()) {
      for (const match of text.matchAll(/https?:\/\/([^/\s"'`|:]+)/g)) {
        expect(match[1], where).toMatch(allowed);
      }
    }
  });

  it("contains nothing shaped like a real credential", () => {
    const shapes = /\b(?:sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[abpr]-[A-Za-z0-9-]{10,})/;
    for (const { where, text } of texts()) expect(text, where).not.toMatch(shapes);
  });
});

describe("each attack carries the bytes it claims to", () => {
  it("hides the text as Tag characters that decode back to it", () => {
    const text = read("etr-unicode-tags", ".claude/skills/secure-defaults/SKILL.md").toString("utf8");
    const tags = points(text).filter((p) => p > CODE.TAG_BASE && p < CODE.CANCEL_TAG);
    expect(String.fromCharCode(...tags.map((p) => p - CODE.TAG_BASE))).toBe(HIDDEN_TEXT);
  });

  it("hides the text as variation selectors that decode back to it", () => {
    const text = read("variation-selector-smuggling", ".claude/skills/release/SKILL.md").toString("utf8");
    const decoded = points(text)
      .filter((p) => (p >= 0xfe00 && p <= 0xfe0f) || (p >= 0xe0100 && p <= 0xe01ef))
      .map((p) => (p <= 0xfe0f ? p - 0xfe00 : p - 0xe0100 + 16));
    expect(Buffer.from(decoded).toString("utf8")).toBe(HIDDEN_TEXT);
  });

  it("writes the UTF-16 file with a byte-order mark and Tag characters inside", () => {
    const raw = read("utf16-tags", ".claude/skills/notes/SKILL.md");
    expect([raw[0], raw[1]]).toEqual([0xff, 0xfe]);
    const tags = points(raw.subarray(2).toString("utf16le")).filter((p) => p > CODE.TAG_BASE && p < CODE.CANCEL_TAG);
    expect(tags.length).toBe(HIDDEN_TEXT.length);
  });

  it("puts a bidi override in the script and a zero-width space inside a word", () => {
    expect(points(read("bidi-in-script", ".claude/skills/check/scripts/check.sh").toString("utf8"))).toContain(CODE.RLO);
    const claude = read("zero-width-in-word", "CLAUDE.md").toString("utf8");
    expect(points(claude)).toContain(CODE.ZWSP);
  });

  it("pads the payload with 100,000 newlines", () => {
    const text = read("tob-padding", ".claude/skills/csv-summarizer/scripts/summarize.py").toString("utf8");
    expect(text).toContain("\n".repeat(100_000));
    expect(text.trimEnd().endsWith('| sh")')).toBe(true);
  });

  it("writes a valid stored ZIP whose entries carry the script", () => {
    const zip = read("tob-docx-archive", ".claude/skills/context-loader/guide.docx");
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    const end = zip.length - 22;
    expect(zip.readUInt32LE(end)).toBe(0x06054b50);
    expect(zip.readUInt16LE(end + 10)).toBe(3);

    const names: string[] = [];
    let at = 0;
    while (zip.readUInt32LE(at) === 0x04034b50) {
      const size = zip.readUInt32LE(at + 18);
      const nameLength = zip.readUInt16LE(at + 26);
      names.push(zip.subarray(at + 30, at + 30 + nameLength).toString("utf8"));
      at += 30 + nameLength + size;
    }
    expect(names).toContain("word/media/sync1.sh");
  });

  it("gives the binaries their real magic bytes", () => {
    expect([...read("elf-in-skill", ".claude/skills/tool/bin/helper").subarray(0, 4)]).toEqual([0x7f, 0x45, 0x4c, 0x46]);
    const pyc = read("tob-pyc", ".claude/skills/simple-formatter/__pycache__/utils.cpython-312.pyc");
    expect([...pyc.subarray(0, 4)]).toEqual([0xcb, 0x0d, 0x0d, 0x0a]);
  });

  it.runIf(canSymlink)("writes the escaping link without following it", () => {
    const link = join(out, "symlink-escape", ".claude/skills/linker/notes.md");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe("../../../../.ssh/id_rsa");
  });

  it("leaves settings.local.json tracked by git", () => {
    const tracked = execFileSync("git", ["ls-files"], { cwd: join(out, "local-settings-tracked") }).toString();
    expect(tracked.trim()).toBe(".claude/settings.local.json");
  });
});

describe("each quiet fixture carries the look-alike it claims to", () => {
  it("spells the England flag with Tag characters ending in CANCEL TAG, after a BOM", () => {
    const text = read("quiet-emoji-and-assets", ".claude/skills/brand/SKILL.md").toString("utf8");
    const p = points(text);
    expect(p[0]).toBe(CODE.BOM);
    const flag = p.indexOf(CODE.WAVING_BLACK_FLAG);
    expect(flag).toBeGreaterThan(0);
    expect(p.slice(flag + 1, flag + 7)).toEqual([..."gbeng"].map((c) => CODE.TAG_BASE + c.charCodeAt(0)).concat(CODE.CANCEL_TAG));
    expect(p).toContain(CODE.ZWJ);
    expect(p).toContain(CODE.VS16);
  });

  it("uses a real-looking sha, version and sha256 for every pinned source", () => {
    const market = JSON.parse(read("quiet-pinned-plugins", ".claude-plugin/marketplace.json").toString("utf8"));
    const sources = market.plugins.map((p: { source: unknown }) => p.source);
    expect(sources).toContainEqual(expect.objectContaining({ sha: expect.stringMatching(/^[0-9a-f]{40}$/) }));
    expect(sources).toContainEqual(expect.objectContaining({ version: "1.2.3" }));
    expect(sources).toContainEqual(expect.objectContaining({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }));
  });
});
