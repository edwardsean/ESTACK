import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { STEP_EVIDENCE } from "../src/types";

interface Words { version: number; steps: Record<string, string>[]; gates: (Record<string, string> & { owner: boolean })[] }
const read = (dir: string) => JSON.parse(readFileSync(join(import.meta.dirname, "../..", dir, "harness.json"), "utf8")) as Words;

// The words a program shows for the steps and gates (the studio's harness page). It ships inside the plugin folder.
describe("harness.json", () => {
  const w = read("core");

  test("has every step of a feature in its order, between the question and the server", () => {
    expect(w.version).toBe(1);
    expect(w.steps.map((s) => s.id)).toEqual(["ask", "plan", "reuse_check", "implement", "test", "verify", "review", "pr", "live"]);
    for (const s of w.steps.slice(1, -1)) expect(Object.keys(STEP_EVIDENCE)).toContain(s.id);
  });

  test("has the four gates of the engine and the owner's three, each before a step", () => {
    expect(w.gates.map((g) => [g.id, g.owner])).toEqual([["plan", true], ["edit", false], ["check", false], ["review", false], ["push", false], ["merge", true], ["release", true]]);
    for (const g of w.gates) expect(w.steps.map((s) => s.id)).toContain(g.before);
  });

  test("is short and plain", () => {
    for (const [name, ...lines] of [...w.steps.map((s) => [s.name, s.does, s.more]), ...w.gates.map((g) => [g.name, g.stops, g.blind])]) {
      expect(name.length, name).toBeLessThanOrEqual(34);
      for (const l of lines) { expect(l.length, l).toBeLessThanOrEqual(110); expect(l, l).not.toMatch(/[\u2013\u2014;]/); }
    }
  });

  test("the plugin folder carries the same file", () => expect(read("adapters/claude-code")).toEqual(w));
});
