import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planReorder, type ReorderRow } from "../lib/reorder.ts";

const NOW = new Date("2026-09-28T09:00:00Z");
const before = new Date("2026-09-28T00:20:00Z"); // kicked off
const after = new Date("2026-09-29T00:15:00Z"); // still to come

const row = (id: string, kickoff: Date, rank: number | null, picked = true): ReorderRow => ({
  id,
  kickoff,
  rank,
  picked,
});

/** The real shape of the reported case: one game left of sixteen. */
const week16 = (openRank: number, lockedFrom = 1): ReorderRow[] => {
  const rows = [row("mnf", after, openRank)];
  let n = lockedFrom;
  for (let i = 0; i < 15; i++) {
    if (n === openRank) n++;
    rows.push(row(`locked-${n}`, before, n));
    n++;
  }
  return rows;
};

describe("planning a reorder", () => {
  it("hands out the numbers the locked games have not spent", () => {
    const week = [row("a", after, 3), row("b", after, 2), row("c", before, 1)];
    const plan = planReorder(week, ["b", "a"], NOW);
    assert.ok(plan.ok);
    // 1 is frozen on the game that kicked off, so 3 and 2 are what is left.
    assert.deepEqual(plan.assignments, [
      { gameId: "b", rank: 3 },
      { gameId: "a", rank: 2 },
    ]);
  });

  it("leaves a locked game's points exactly where they were", () => {
    const week = [row("a", after, 1), row("b", after, 2), row("c", before, 3)];
    const plan = planReorder(week, ["a", "b"], NOW);
    assert.ok(plan.ok);
    assert.deepEqual(
      plan.assignments.map((a) => a.rank),
      [2, 1],
    );
  });

  /**
   * The reported bug. The page was drawn while the Sunday nighter was still
   * open, so its list has two rows; by the time it is dropped that game holds
   * its 5 for good. Applying the rest would have put the Monday game on the
   * only free number and shown the member something else.
   */
  it("refuses a list drawn up before a kickoff", () => {
    const week = [row("mnf", after, 14), row("snf", before, 5)];
    const plan = planReorder(week, ["snf", "mnf"], NOW);
    assert.deepEqual(plan, { ok: false, error: "REORDER_STALE" });
  });

  it("refuses a list that leaves an open game out", () => {
    // Otherwise "a" is dealt the 2 that "b" is still holding.
    const week = [row("a", after, 3), row("b", after, 2)];
    assert.deepEqual(planReorder(week, ["a"], NOW), { ok: false, error: "REORDER_STALE" });
  });

  it("refuses the same game twice", () => {
    const week = [row("a", after, 2), row("b", after, 1)];
    assert.deepEqual(planReorder(week, ["a", "a"], NOW), { ok: false, error: "REORDER_STALE" });
  });

  it("refuses a game the member has not picked", () => {
    const week = [row("a", after, 2), row("b", after, null, false)];
    assert.deepEqual(planReorder(week, ["a", "b"], NOW), { ok: false, error: "REORDER_STALE" });
  });

  it("keeps the one open game of sixteen on the one free number", () => {
    const plan = planReorder(week16(14), ["mnf"], NOW);
    assert.ok(plan.ok);
    assert.deepEqual(plan.assignments, [{ gameId: "mnf", rank: 14 }]);
  });

  it("never deals out a number a locked game is holding", () => {
    for (const openRank of [1, 5, 14, 16]) {
      const week = week16(openRank);
      const plan = planReorder(week, ["mnf"], NOW);
      assert.ok(plan.ok);
      const frozen = new Set(week.filter((r) => r.id !== "mnf").map((r) => r.rank));
      assert.equal(frozen.has(plan.assignments[0]!.rank), false);
      assert.equal(plan.assignments[0]!.rank, openRank);
    }
  });

  it("says nothing to do when the member has no open picks left", () => {
    const week = [row("a", before, 1), row("b", before, 2)];
    const plan = planReorder(week, [], NOW);
    assert.ok(plan.ok);
    assert.deepEqual(plan.assignments, []);
  });
});
