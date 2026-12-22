// CLI check test
// ==============
// `bun test cli-check.test.ts`. Runs no CLI and sends no notification.

import { expect, test } from "bun:test";
import { LABELS } from "../src/models/Pick.ts";
import { check, CLIS, verdict, type State, type Verdict } from "./cli-check.ts";

const HOUR = 3600e3;
const cli = [{ name: "Codex", bin: "codex", model: "gpt-6.2-sol" }];

// runs a check and says how many tests it ran and what it told the user
async function go(old: State, version: string, results: Verdict[], more: { now?: number; build?: string; force?: boolean } = {}) {
  const told: string[] = [];
  let runs = 0;
  const state = await check(cli, old, {
    now: 0, build: "b1", ...more,
    version: async () => version,
    smoke: async () => results[runs++],
    notify: (title) => { told.push(title); },
  });
  return { state, runs, told };
}

test("only a new version or a new build is tested", async () => {
  const first = await go({}, "1", [{ ok: true }]);
  expect([first.runs, first.told]).toEqual([1, []]);
  expect((await go(first.state, "1", [], { now: 99 * HOUR })).runs).toBe(0);
  expect((await go(first.state, "2", [{ ok: true }])).runs).toBe(1);
  expect((await go(first.state, "1", [{ ok: true }], { build: "b2" })).runs).toBe(1);
  expect((await go(first.state, "1", [{ ok: true }], { force: true })).runs).toBe(1);
  expect(await go(first.state, "", [])).toEqual({ state: first.state, runs: 0, told: [] });
});

test("a failure is retried, told once, tried again later, and its end is told", async () => {
  const bad = { ok: false, why: "no answer" };
  expect((await go({}, "1", [bad, { ok: true }])).told).toEqual([]);
  const failed = await go({}, "1", [bad, bad]);
  expect([failed.runs, failed.told]).toEqual([2, ["Unii has a problem with Codex"]]);
  expect((await go(failed.state, "1", [], { now: HOUR })).runs).toBe(0);
  const still = await go(failed.state, "1", [bad, bad], { now: 7 * HOUR });
  expect([still.runs, still.told]).toEqual([2, []]);
  expect((await go(still.state, "2", [{ ok: true }])).told).toEqual(["Unii works with Codex again"]);
});

test("a pass needs both turns, and a failure says why", () => {
  const turn = (pass: boolean) => JSON.stringify({ model: "m", turn: 1, pass });
  expect(verdict(turn(true) + "\n" + turn(true) + "\n")).toEqual({ ok: true });
  expect(verdict(turn(true)).ok).toBe(false);
  expect(verdict("")).toEqual({ ok: false, why: "no answer" });
  expect(verdict(turn(true) + "\n" + turn(false))).toEqual({ ok: false, why: "wrong answer" });
  expect(verdict(JSON.stringify({ request: "Codex command" }) + "\n" + turn(false)).why).toContain("Codex command");
  expect(verdict(JSON.stringify({ error: "Error: not logged in" })).why).toBe("sign in again");
});

test("every CLI is tested with a model Unii offers", () => {
  expect(CLIS.filter((c) => !LABELS.includes(c.model))).toEqual([]);
});
