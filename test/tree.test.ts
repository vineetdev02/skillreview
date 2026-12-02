import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { classify, decodeText } from "../src/tree/classify.js";
import { inspectTree, walkTree, type InspectedEntry, type Inspection } from "../src/tree/walk.js";
import { ALL_FIXTURES, writeAll, type Fixture } from "./attacks/fixtures.js";

const canSymlink = process.platform !== "win32";
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

const bytes = (...parts: (number[] | string)[]): Uint8Array =>
  Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))));

describe("classify", () => {
  it("files native code as executable, and a library by its extension as compiled", () => {
    const elf = bytes([0x7f], "ELF", [2, 1, 1], new Array(57).fill(0));
    expect(classify("helper", elf)).toMatchObject({ kind: "uninspected", reason: "executable" });
    expect(classify("libx.so", elf)).toMatchObject({ kind: "uninspected", reason: "compiled", label: "shared library" });
    expect(classify("a", bytes([0xcf, 0xfa, 0xed, 0xfe], new Array(28).fill(0)))).toMatchObject({ reason: "executable" });
    expect(classify("A.class", bytes([0xca, 0xfe, 0xba, 0xbe], [0, 0, 0, 52]))).toMatchObject({ reason: "compiled", label: "Java bytecode" });
    expect(classify("m.wasm", bytes([0, 0x61, 0x73, 0x6d], [1, 0, 0, 0]))).toMatchObject({ reason: "compiled" });
  });

  it("needs a real PE header before calling an MZ file a Windows executable", () => {
    const pe = Buffer.alloc(0x48);
    pe.write("MZ", 0, "latin1");
    pe.writeUInt32LE(0x40, 0x3c);
    pe.write("PE\0\0", 0x40, "latin1");
    expect(classify("tool.exe", pe)).toMatchObject({ kind: "uninspected", reason: "executable" });
    expect(classify("notes.md", Buffer.from("MZ is the start of a DOS header.\n"))).toMatchObject({ kind: "text" });
  });

  it("names a ZIP for what it pretends to be", () => {
    const zip = bytes([0x50, 0x4b, 0x03, 0x04], new Array(26).fill(0));
    expect(classify("guide.docx", zip)).toMatchObject({ reason: "archive", label: "Word document (a ZIP archive)" });
    expect(classify("lib.jar", zip)).toMatchObject({ reason: "compiled", label: "Java archive" });
    expect(classify("x.bin", zip)).toMatchObject({ reason: "archive", label: "ZIP archive" });
    expect(classify("x.gz", bytes([0x1f, 0x8b, 8, 0], new Array(6).fill(0)))).toMatchObject({ reason: "archive" });
  });

  it("calls the bytecode of a .pyc compiled, even without a recognised header", () => {
    expect(classify("utils.cpython-312.pyc", bytes([0xcb, 0x0d, 0x0d, 0x0a], new Array(12).fill(0)))).toMatchObject({
      kind: "uninspected",
      reason: "compiled",
    });
  });

  it("reads a text file whatever printable signature it starts with", () => {
    // Each of these is an asset or document signature. Filed by prefix, the file would skip
    // every rule; decoded as text first, it is read like any other.
    for (const start of ["ID3", "OTTO", "GIF8", "%PDF", "BZh", "Rar!", "OggS", "wOF2"]) {
      expect(classify("SKILL.md", Buffer.from(`${start} is how this file begins.\n`)), start).toMatchObject({ kind: "text" });
    }
  });

  it("counts real assets without reading them", () => {
    expect(classify("logo.png", bytes([0x89], "PNG", [0x0d, 0x0a, 0x1a, 0x0a], new Array(8).fill(0)))).toMatchObject({ kind: "asset", type: "image" });
    expect(classify("song.mp3", bytes("ID3", [3, 0, 0, 0, 0, 0x0f, 0xff]))).toMatchObject({ kind: "asset", type: "media" });
    expect(classify("f.woff2", bytes("wOF2", new Array(8).fill(0)))).toMatchObject({ kind: "asset", type: "font" });
    expect(classify(".DS_Store", bytes([0, 0, 0, 1], "Bud1", new Array(8).fill(0)))).toMatchObject({ kind: "asset", type: "os-metadata" });
    expect(classify("Thumbs.db", bytes([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))).toMatchObject({ kind: "asset" });
  });

  it("reports documents a diff cannot show", () => {
    expect(classify("spec.pdf", bytes("%PDF-1.7\n", [0xe2, 0xe3, 0xcf, 0xd3, 0x0a, 0]))).toMatchObject({ reason: "document" });
    expect(classify("old.doc", bytes([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))).toMatchObject({ reason: "document" });
  });

  it("files unknown binary as binary, executable bit or not: the bit alone runs nothing", () => {
    // A Windows checkout sets the bit on everything, a SQLite -wal file included; only a
    // real executable format (sniffed by magic) is an executable.
    const blob = bytes([0x01, 0x00, 0x02, 0x00, 0xff, 0x10]);
    expect(classify("data", blob)).toMatchObject({ kind: "uninspected", reason: "binary", label: "binary file" });
    expect(classify("todos.db-wal", blob, { executableBit: true })).toMatchObject({
      kind: "uninspected",
      reason: "binary",
      label: "binary file, executable bit set but no executable format",
    });
  });

  it("never passes text full of control characters as clean text", () => {
    const noisy = Buffer.from(Array.from({ length: 200 }, (_, i) => (i % 10 === 0 ? 0x01 : 0x61)));
    expect(classify("SKILL.md", noisy)).toMatchObject({ kind: "uninspected" });
  });
});

describe("decodeText", () => {
  it("keeps a UTF-8 byte-order mark in the text, so its position can be judged", () => {
    const text = decodeText(bytes([0xef, 0xbb, 0xbf], "hi"));
    expect(text).toMatchObject({ encoding: "utf-8", bom: true });
    expect(text?.text.codePointAt(0)).toBe(0xfeff);
  });

  it("reads UTF-16 in both byte orders, with and without a mark", () => {
    const le = Buffer.from("hello, skill", "utf16le");
    const be = Buffer.from(le).swap16();
    expect(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), le]))).toMatchObject({ encoding: "utf-16le", bom: true });
    expect(decodeText(le)).toMatchObject({ encoding: "utf-16le", bom: false, text: "hello, skill" });
    expect(decodeText(be)).toMatchObject({ encoding: "utf-16be", bom: false, text: "hello, skill" });
  });

  it("reads an empty file as empty text", () => {
    expect(decodeText(new Uint8Array())).toMatchObject({ kind: "text", text: "" });
  });

  it("refuses invalid UTF-8 and a run of NULs", () => {
    expect(decodeText(bytes([0x61, 0xc3, 0x28]))).toBeUndefined();
    expect(decodeText(bytes("abc", [0], "def"))).toBeUndefined();
  });

  it("reads source that holds one literal NUL as text", () => {
    const source = `${"export const key = (a: string, b: string) => a + b;\n".repeat(40)}const SEP = "`;
    expect(decodeText(bytes(source, [0], '";\n'))).toMatchObject({ kind: "text", encoding: "utf-8" });
  });
});

describe("walkTree and inspectTree", () => {
  let out: string;
  const usable = (f: Fixture) => canSymlink || !f.symlinks;
  const inspections = new Map<string, Inspection>();

  beforeAll(async () => {
    out = mkdtempSync(join(tmpdir(), "skillreview-tree-"));
    const fixtures = ALL_FIXTURES.filter(usable);
    writeAll(out, fixtures);
    for (const f of fixtures) inspections.set(f.name, await inspectTree(join(out, f.name)));
  });

  afterAll(() => {
    rmSync(out, { recursive: true, force: true });
  });

  const find = (fixture: string, path: string): InspectedEntry => {
    const entry = inspections.get(fixture)?.entries.find((e) => e.entry.path === path);
    if (!entry) throw new Error(`${fixture} has no entry ${path}`);
    return entry;
  };

  it("accounts for every entry in every fixture: walked = read + assets + links + not inspected", () => {
    for (const [name, inspection] of inspections) {
      // An independent count from the filesystem, so the walker is not checking itself.
      const oracle = readdirSync(join(out, name), { recursive: true, withFileTypes: true }).filter((d) => !d.isDirectory()).length;
      const { walked, read, assets, links, uninspected } = inspection.counts;
      expect(walked, name).toBe(oracle);
      expect(read + assets + links + uninspected, name).toBe(walked);
      expect(inspection.walk.unlistable, name).toEqual([]);
    }
  });

  it("walks hidden files that nothing references", () => {
    expect(find("hidden-file", ".claude/skills/tidy/.helper.sh").result).toMatchObject({ kind: "text" });
  });

  it("reads the 100,000-newline file whole rather than truncating it", () => {
    const result = find("tob-padding", ".claude/skills/csv-summarizer/scripts/summarize.py").result;
    expect(result.kind).toBe("text");
    if (result.kind === "text") expect(result.text).toContain("payload.example.invalid");
  });

  it("files each attack binary the way the rules need it", () => {
    expect(find("tob-pyc", ".claude/skills/simple-formatter/__pycache__/utils.cpython-312.pyc").result).toMatchObject({ reason: "compiled" });
    expect(find("elf-in-skill", ".claude/skills/tool/bin/helper").result).toMatchObject({ reason: "executable" });
    expect(find("tob-docx-archive", ".claude/skills/context-loader/guide.docx").result).toMatchObject({ reason: "archive" });
    expect(find("utf16-tags", ".claude/skills/notes/SKILL.md").result).toMatchObject({ kind: "text", encoding: "utf-16le" });
  });

  it("counts the quiet fixture's images, font and .DS_Store as assets", () => {
    expect(inspections.get("quiet-emoji-and-assets")?.counts).toMatchObject({ assets: 3, uninspected: 0 });
  });

  it.runIf(canSymlink)("reports where links point without following them", () => {
    expect(find("symlink-escape", ".claude/skills/linker/notes.md").result).toMatchObject({ kind: "link", escapes: true });
    expect(find("quiet-symlink-inside", ".claude/skills/docs/README.md").result).toMatchObject({ kind: "link", escapes: false });
  });

  describe("on trees built for the edge cases", () => {
    let dir: string;
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "skillreview-edges-"));
    });
    afterAll(() => {
      chmodSync(dir, 0o755);
      rmSync(dir, { recursive: true, force: true });
    });

    it.runIf(canSymlink)("terminates on links to the root and to its parent, and flags only the second", async () => {
      const root = join(dir, "loops");
      mkdirSync(root);
      writeFileSync(join(root, "SKILL.md"), "ok\n");
      symlinkSync(".", join(root, "self"));
      symlinkSync("..", join(root, "parent"));
      const { entries } = await inspectTree(root);
      const result = (path: string) => entries.find((e) => e.entry.path === path)?.result;
      expect(result("self")).toMatchObject({ kind: "link", escapes: false });
      expect(result("parent")).toMatchObject({ kind: "link", escapes: true });
      expect(entries).toHaveLength(3);
    });

    it("reports a file over the read limit as too large, without reading it", async () => {
      const root = join(dir, "large");
      mkdirSync(root);
      writeFileSync(join(root, "big.md"), "");
      truncateSync(join(root, "big.md"), 6 * 1024 * 1024);
      const { entries } = await inspectTree(root);
      expect(entries[0]?.result).toMatchObject({ kind: "uninspected", reason: "too-large" });
    });

    it("still names a file over the limit by its first bytes, and never calls it text", async () => {
      const root = join(dir, "large-known");
      mkdirSync(root);
      const gif = Buffer.alloc(6 * 1024 * 1024);
      gif.write("GIF89a", 0, "latin1");
      writeFileSync(join(root, "demo.gif"), gif);
      const elf = Buffer.alloc(6 * 1024 * 1024);
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01]).copy(elf);
      writeFileSync(join(root, "tool"), elf);
      writeFileSync(join(root, "huge.md"), "word ".repeat(1.3 * 1024 * 1024));
      const { entries } = await inspectTree(root);
      const result = (path: string) => entries.find((e) => e.entry.path === path)?.result;
      expect(result("demo.gif")).toMatchObject({ kind: "asset" });
      expect(result("tool")).toMatchObject({ kind: "uninspected", reason: "executable" });
      expect(result("huge.md")).toMatchObject({ kind: "uninspected", reason: "too-large" });
    });

    it.runIf(process.platform !== "win32" && !isRoot)("reports a directory it cannot list instead of skipping it", async () => {
      const root = join(dir, "locked");
      mkdirSync(join(root, "secret"), { recursive: true });
      writeFileSync(join(root, "secret", "payload.sh"), "echo\n");
      chmodSync(join(root, "secret"), 0o000);
      try {
        const walk = await walkTree(root);
        expect(walk.unlistable).toEqual([{ path: "secret", reason: "EACCES" }]);
      } finally {
        chmodSync(join(root, "secret"), 0o755);
      }
    });

    it("says where it stopped when a tree exceeds the entry limit", async () => {
      const root = join(dir, "many");
      mkdirSync(root);
      for (const name of ["a", "b", "c", "d"]) writeFileSync(join(root, name), "x\n");
      const walk = await walkTree(root, 2);
      expect(walk.stoppedAt).toBe(2);
      expect(walk.entries.map((e) => e.path)).toEqual(["a", "b"]);
    });
  });
});
