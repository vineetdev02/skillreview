import { basename, extname } from "node:path";

/**
 * What a file is, decided by its bytes and never by its name alone.
 *
 * Trail of Bits got past every skill scanner in June 2026 with files the scanners chose not
 * to look at: a `.pyc` whose bytecode differed from the source beside it, a `.docx` that was
 * a ZIP carrying a shell script, a hidden file. So there are exactly three outcomes here, and
 * the third is never a quiet one:
 *
 * - `text`: decoded, and every rule reads it.
 * - `asset`: an image, a font, media or OS litter. Counted, not read, not a finding.
 * - `uninspected`: anything else that cannot be read as text. Reported, with the reason.
 *
 * A file that only *looks* binary to a naive reader is not allowed to slip through either:
 * UTF-16 is decoded, with or without a byte-order mark, because saving a SKILL.md as UTF-16
 * is the cheapest way to blind a UTF-8-only scanner.
 */

export type TextEncoding = "utf-8" | "utf-16le" | "utf-16be";

export type AssetType = "image" | "font" | "media" | "os-metadata";

export type UninspectedReason =
  /** Native code: ELF, Mach-O, PE, or a binary with the executable bit. */
  | "executable"
  /** Compiled code that can differ from the source beside it: .pyc, .class, .wasm, .jar. */
  | "compiled"
  /** Archives, including ZIP-based Office documents. */
  | "archive"
  /** Formats that carry text a reviewer cannot see in a diff: PDF, OLE Office files. */
  | "document"
  /** Anything else that is not text. */
  | "binary"
  | "too-large"
  | "unreadable";

export type Classification =
  | { kind: "text"; text: string; encoding: TextEncoding; bom: boolean }
  | { kind: "asset"; type: AssetType; label: string }
  | { kind: "uninspected"; reason: UninspectedReason; label: string };

/** Files over this are not read. They are reported as too large, never skipped. */
export const MAX_TEXT_BYTES = 5 * 1024 * 1024;

/** Extensions that are compiled code whatever their bytes look like. */
const COMPILED_EXTENSIONS: Record<string, string> = {
  ".pyc": "Python bytecode",
  ".pyo": "Python bytecode",
  ".class": "Java bytecode",
  ".jar": "Java archive",
  ".wasm": "WebAssembly",
  ".so": "shared library",
  ".dylib": "shared library",
  ".dll": "Windows library",
  ".node": "Node.js native addon",
  ".o": "object file",
  ".a": "static library",
};

const OFFICE_ZIP: Record<string, string> = {
  ".docx": "Word document (a ZIP archive)",
  ".docm": "macro-enabled Word document (a ZIP archive)",
  ".xlsx": "Excel workbook (a ZIP archive)",
  ".xlsm": "macro-enabled Excel workbook (a ZIP archive)",
  ".pptx": "PowerPoint deck (a ZIP archive)",
  ".pptm": "macro-enabled PowerPoint deck (a ZIP archive)",
  ".odt": "OpenDocument text (a ZIP archive)",
  ".ods": "OpenDocument spreadsheet (a ZIP archive)",
  ".odp": "OpenDocument presentation (a ZIP archive)",
};

export interface ClassifyOptions {
  /** The file has an executable bit set (POSIX only). */
  executableBit?: boolean;
}

/**
 * The order is the security property:
 *
 * 1. **Strong magic** first: native code, bytecode, ZIP, gzip and the like. Every one of these
 *    signatures holds a NUL or a byte that cannot start valid text, so no text file matches
 *    by accident, and no binary escapes into the text path by decoding as UTF-16 garbage.
 * 2. **Text** next. Anything that decodes is read, whatever its name or extension says.
 * 3. **Weak magic** last: images, fonts, PDFs, "ID3", "OTTO". These are printable prefixes a
 *    text file can start with, and an asset is not read. Checked before text, they would let
 *    a SKILL.md that opens with "ID3" be filed as audio and skip every rule. After text, a
 *    file only becomes an asset when it is not text.
 */
export function classify(name: string, data: Uint8Array, options: ClassifyOptions = {}): Classification {
  const ext = extname(name).toLowerCase();

  const strong = sniffStrong(data, ext, name);
  if (strong) return strong;

  const text = decodeText(data);
  if (text) return text;

  const compiled = COMPILED_EXTENSIONS[ext];
  if (compiled) return { kind: "uninspected", reason: "compiled", label: compiled };

  const weak = sniffWeak(data, ext);
  if (weak) return weak;

  // The executable bit alone does not make a program: without an ELF, Mach-O or PE header
  // (sniffed above) the kernel will not run it. Checkouts from Windows set the bit on
  // everything, SQLite's -wal and -shm files included, so it changes the label only.
  return {
    kind: "uninspected",
    reason: "binary",
    label: options.executableBit ? "binary file, executable bit set but no executable format" : "binary file",
  };
}

/* ------------------------------------------------------------------ */
/* Magic bytes.                                                       */
/* ------------------------------------------------------------------ */

const startsWith = (data: Uint8Array, bytes: readonly number[], offset = 0): boolean =>
  data.length >= offset + bytes.length && bytes.every((b, i) => data[offset + i] === b);

const ascii = (text: string): number[] => [...text].map((ch) => ch.charCodeAt(0));

const uninspected = (reason: UninspectedReason, label: string): Classification => ({ kind: "uninspected", reason, label });
const asset = (type: AssetType, label: string): Classification => ({ kind: "asset", type, label });

/** Signatures no text file can start with. */
function sniffStrong(data: Uint8Array, ext: string, name: string): Classification | undefined {
  // Native code.
  if (startsWith(data, [0x7f, 0x45, 0x4c, 0x46])) {
    return uninspected(COMPILED_EXTENSIONS[ext] ? "compiled" : "executable", COMPILED_EXTENSIONS[ext] ?? "ELF executable");
  }
  for (const machO of [
    [0xfe, 0xed, 0xfa, 0xce],
    [0xfe, 0xed, 0xfa, 0xcf],
    [0xce, 0xfa, 0xed, 0xfe],
    [0xcf, 0xfa, 0xed, 0xfe],
  ]) {
    if (startsWith(data, machO)) return uninspected("executable", "Mach-O executable");
  }
  // Shared by Mach-O universal binaries and Java class files; both are code nobody can review.
  if (startsWith(data, [0xca, 0xfe, 0xba, 0xbe])) {
    return uninspected("compiled", ext === ".class" ? "Java bytecode" : "Mach-O universal binary or Java bytecode");
  }
  if (isPortableExecutable(data)) return uninspected("executable", "Windows executable (PE)");
  if (startsWith(data, [0x00, 0x61, 0x73, 0x6d])) return uninspected("compiled", "WebAssembly");

  // Archives. A ZIP is named for what it pretends to be, because that is what the reader sees.
  if (startsWith(data, [0x50, 0x4b, 0x03, 0x04]) || startsWith(data, [0x50, 0x4b, 0x05, 0x06]) || startsWith(data, [0x50, 0x4b, 0x07, 0x08])) {
    if (ext === ".jar") return uninspected("compiled", "Java archive");
    return uninspected("archive", OFFICE_ZIP[ext] ?? "ZIP archive");
  }
  if (startsWith(data, [0x1f, 0x8b])) return uninspected("archive", "gzip archive");
  if (startsWith(data, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) return uninspected("archive", "xz archive");
  if (startsWith(data, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return uninspected("archive", "7-Zip archive");
  if (startsWith(data, [0x28, 0xb5, 0x2f, 0xfd])) return uninspected("archive", "zstd archive");
  if (startsWith(data, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return basename(name).toLowerCase() === "thumbs.db"
      ? asset("os-metadata", "Windows thumbnail cache")
      : uninspected("document", "legacy Office document (OLE), which can carry macros");
  }
  return undefined;
}

/** Printable signatures: only consulted for files that did not decode as text. */
function sniffWeak(data: Uint8Array, ext: string): Classification | undefined {
  if (startsWith(data, ascii("BZh"))) return uninspected("archive", "bzip2 archive");
  if (startsWith(data, ascii("Rar!"))) return uninspected("archive", "RAR archive");
  if (startsWith(data, ascii("ustar"), 257)) return uninspected("archive", "tar archive");

  // Documents whose text no diff shows.
  if (startsWith(data, ascii("%PDF"))) return uninspected("document", "PDF document");

  // Assets: counted, not read.
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47])) return asset("image", "PNG image");
  if (startsWith(data, [0xff, 0xd8, 0xff])) return asset("image", "JPEG image");
  if (startsWith(data, ascii("GIF8"))) return asset("image", "GIF image");
  if (startsWith(data, ascii("RIFF")) && startsWith(data, ascii("WEBP"), 8)) return asset("image", "WebP image");
  if (startsWith(data, ascii("RIFF")) && startsWith(data, ascii("WAVE"), 8)) return asset("media", "WAV audio");
  if (startsWith(data, [0x49, 0x49, 0x2a, 0x00]) || startsWith(data, [0x4d, 0x4d, 0x00, 0x2a])) return asset("image", "TIFF image");
  if (ext === ".ico" && startsWith(data, [0x00, 0x00, 0x01, 0x00])) return asset("image", "icon");
  if (ext === ".bmp" && startsWith(data, ascii("BM"))) return asset("image", "BMP image");
  if (startsWith(data, ascii("ftyp"), 4)) {
    const brand = String.fromCharCode(...data.subarray(8, 12));
    if (/^(?:avif|avis|heic|heix|mif1|msf1)$/.test(brand)) return asset("image", "HEIF/AVIF image");
    return asset("media", "MP4/QuickTime media");
  }
  if (startsWith(data, ascii("ID3")) || startsWith(data, [0xff, 0xfb])) return asset("media", "MP3 audio");
  if (startsWith(data, ascii("OggS"))) return asset("media", "Ogg media");
  if (startsWith(data, ascii("fLaC"))) return asset("media", "FLAC audio");
  if (startsWith(data, ascii("wOFF")) || startsWith(data, ascii("wOF2"))) return asset("font", "web font");
  if (startsWith(data, ascii("OTTO")) || startsWith(data, ascii("ttcf"))) return asset("font", "OpenType font");
  if ((ext === ".ttf" || ext === ".otf") && startsWith(data, [0x00, 0x01, 0x00, 0x00])) return asset("font", "TrueType font");
  if (startsWith(data, ascii("Bud1"), 4)) return asset("os-metadata", "macOS folder metadata (.DS_Store)");

  return undefined;
}

/** "MZ" alone is two letters a text file can start with; a PE also has "PE\0\0" where e_lfanew points. */
function isPortableExecutable(data: Uint8Array): boolean {
  if (!startsWith(data, [0x4d, 0x5a]) || data.length < 0x40) return false;
  const offset = (data[0x3c] as number) | ((data[0x3d] as number) << 8) | ((data[0x3e] as number) << 16);
  return startsWith(data, [0x50, 0x45, 0x00, 0x00], offset);
}

/* ------------------------------------------------------------------ */
/* Text.                                                              */
/* ------------------------------------------------------------------ */

type Text = Extract<Classification, { kind: "text" }>;

/**
 * Decodes UTF-8 or UTF-16, or returns undefined for anything that is not text.
 *
 * The byte-order mark is kept in the decoded string (`ignoreBOM: true`), so the Unicode rule
 * can tell a BOM at the start of a file, which is ordinary, from one in the middle of a line,
 * which is a zero-width character.
 */
export function decodeText(data: Uint8Array): Text | undefined {
  if (startsWith(data, [0xef, 0xbb, 0xbf])) return decode(data, "utf-8", true);
  if (startsWith(data, [0xff, 0xfe])) return decode(data, "utf-16le", true);
  if (startsWith(data, [0xfe, 0xff])) return decode(data, "utf-16be", true);

  const utf16 = sniffUtf16(data);
  if (utf16) return decode(data, utf16, false);

  // A NUL counts as a control character, so a blob of them fails the ratio below. A stray one
  // does not make a file binary: ruflo's TypeScript joins keys with a literal NUL, and refusing
  // that file reported 8 KB of readable source as a binary disguised as text.
  const text = decode(data, "utf-8", false);
  if (!text) return undefined;
  return controlRatio(text.text) > 0.01 ? undefined : text;
}

function decode(data: Uint8Array, encoding: TextEncoding, bom: boolean): Text | undefined {
  try {
    const text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(data);
    return { kind: "text", text, encoding, bom };
  } catch {
    return undefined;
  }
}

/**
 * UTF-16 without a byte-order mark: mostly-ASCII text puts a zero in every other byte. Nine
 * in ten is a deliberately loose bar; a false guess costs nothing, because the fatal decode
 * that follows rejects anything that is not valid UTF-16, and the file falls through to the
 * UTF-8 check and from there to "not inspected".
 */
function sniffUtf16(data: Uint8Array): TextEncoding | undefined {
  if (data.length < 4 || data.length % 2 !== 0) return undefined;
  let evenZero = 0;
  let oddZero = 0;
  for (let i = 0; i < data.length; i += 2) {
    if (data[i] === 0) evenZero++;
    if (data[i + 1] === 0) oddZero++;
  }
  const units = data.length / 2;
  if (oddZero / units >= 0.9 && evenZero / units < 0.1) return "utf-16le";
  if (evenZero / units >= 0.9 && oddZero / units < 0.1) return "utf-16be";
  return undefined;
}

/** Share of C0 controls other than tab, newlines, form feed, vertical tab and ESC. */
function controlRatio(text: string): number {
  if (text.length === 0) return 0;
  let controls = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d && c !== 0x0c && c !== 0x0b && c !== 0x1b) controls++;
  }
  return controls / text.length;
}
