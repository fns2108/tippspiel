import type { PickRejection } from "@/lib/pick-rules";

/**
 * Who gets which number when a whole week is reordered.
 *
 * Pulled out of the transaction in lib/ranks.ts so it can be tested without a
 * database. The interesting part is not the arithmetic but the refusal: the
 * list arrives from a page that was rendered at some earlier moment, and a
 * kickoff since then changes which numbers are still free. Dealing out the rest
 * of such a list looks like it worked and quietly stores something else than
 * the member is looking at.
 */

export type ReorderRow = {
  id: string;
  kickoff: Date;
  /** This member's rank on it, or null — and null when they have not picked it. */
  rank: number | null;
  picked: boolean;
};

export type ReorderPlan =
  | { ok: false; error: PickRejection }
  | { ok: true; assignments: { gameId: string; rank: number }[] };

/**
 * `submitted` is the member's open, picked games, most confident first.
 *
 * It has to be exactly that set. A missing entry would let the game left out
 * keep a number that this list also hands to someone else, and an extra one is
 * a game that has kicked off since the page was drawn — both end with the
 * member holding a number twice, which no column constraint can catch because
 * the rule spans rows.
 */
export function planReorder(
  week: ReorderRow[],
  submitted: string[],
  now: Date = new Date(),
): ReorderPlan {
  const open = week.filter((r) => r.picked && r.kickoff.getTime() > now.getTime());

  const listed = new Set(submitted);
  const matches =
    submitted.length === open.length &&
    listed.size === submitted.length &&
    open.every((r) => listed.has(r.id));
  if (!matches) return { ok: false, error: "REORDER_STALE" };

  // A game that has kicked off keeps the number it was picked with, so that
  // number is spent and the rest slot in around it.
  const spent = new Set(
    week
      .filter((r) => r.picked && r.kickoff.getTime() <= now.getTime())
      .map((r) => r.rank)
      .filter((r): r is number => r !== null),
  );

  const available: number[] = [];
  for (let n = week.length; n >= 1; n--) if (!spent.has(n)) available.push(n);

  const assignments: { gameId: string; rank: number }[] = [];
  for (const [i, gameId] of submitted.entries()) {
    const rank = available[i];
    if (rank === undefined) break; // only reachable if stored ranks are corrupt
    assignments.push({ gameId, rank });
  }

  return { ok: true, assignments };
}
