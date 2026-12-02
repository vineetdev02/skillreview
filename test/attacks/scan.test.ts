/**
 * Every attack fixture produces exactly the findings it expects, and every quiet fixture
 * produces none. Exact means exact: a finding the fixture does not list fails the test as
 * surely as a missing one, because a tool that cries wolf gets muted.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { scanAgentLayer } from "../../src/agent/scan.js";
import { ALL_FIXTURES, ATTACKS, QUIET, writeFixture, type Fixture } from "./fixtures.js";

let out: string;

beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), "skillreview-scan-"));
});

afterAll(() => {
  rmSync(out, { recursive: true, force: true });
});

const key = (f: { rule: string; level: string; file: string }) => `${f.rule} ${f.level} ${f.file}`;

async function scan(fixture: Fixture) {
  const root = writeFixture(join(out, fixture.name), fixture);
  return scanAgentLayer(root, { mode: "project", label: (path) => path });
}

describe("attack fixtures: exactly the expected findings", () => {
  it.each(ATTACKS.map((f) => [f.name, f] as const))("%s", async (_name, fixture) => {
    const result = await scan(fixture);
    const got = result.findings.map((f) => key({ rule: f.rule, level: f.level, file: f.source })).sort();
    expect(got).toEqual(fixture.expect.map(key).sort());
    expect(result.notes).toEqual([]);
  });
});

describe("quiet fixtures: nothing at all", () => {
  it.each(QUIET.map((f) => [f.name, f] as const))("%s", async (_name, fixture) => {
    const result = await scan(fixture);
    expect(result.findings.map((f) => `${key({ rule: f.rule, level: f.level, file: f.source })}: ${f.title}`)).toEqual([]);
    expect(result.notes).toEqual([]);
  });
});

describe("what the scan accounts for", () => {
  it("reviews every file of every skill, and says what happened to each", async () => {
    const fixture = ALL_FIXTURES.find((f) => f.name === "quiet-emoji-and-assets") as Fixture;
    const { counts, surfaces } = await scan({ ...fixture, name: `${fixture.name}-counts` });
    expect(surfaces.skills).toBe(1);
    expect(counts).toEqual({ walked: 5, read: 2, assets: 3, links: 0, uninspected: 0 });
  });
});
