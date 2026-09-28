"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import { clearPick, clearRank, setPick, setRank, setRankOrder } from "@/app/actions/picks";
import { assignOrder, swapRank, type PickState } from "@/lib/rank-swap";

/**
 * One week's picks, held above the rows.
 *
 * Ranks cannot live in the row that shows them. Assigning a number another
 * game holds swaps the two, which changes two rows at once — a row that owns
 * its own state can only ever update itself, so the displaced game keeps
 * showing the number it no longer has until the next full page load. Holding
 * the whole week here is what makes the swap visible immediately, and it is
 * also what lets every row know which numbers are already spent.
 */

type Ctx = {
  gameCount: number;
  get: (gameId: string) => PickState | undefined;
  /** Numbers currently spent anywhere in the week. */
  taken: number[];
  pendingFor: (gameId: string) => boolean;
  errorFor: (gameId: string) => string | null;
  /** Why the last reorder was refused, which belongs to the list, not a row. */
  orderError: string | null;
  choose: (gameId: string, teamId: string) => void;
  rankAs: (gameId: string, rank: number | null) => void;
  /** Open, picked games from most confident to least. */
  reorder: (orderedOpenIds: string[]) => void;
};

const PicksContext = createContext<Ctx | null>(null);

export function usePicks(): Ctx {
  const ctx = useContext(PicksContext);
  if (!ctx) throw new Error("usePicks used outside PicksProvider");
  return ctx;
}

export function PicksProvider({
  initial,
  gameCount,
  lockedIds = [],
  children,
}: {
  initial: { gameId: string; teamId: string; rank: number | null }[];
  gameCount: number;
  /** Games already kicked off: their numbers are spent and cannot be dealt out. */
  lockedIds?: string[];
  children: React.ReactNode;
}) {
  const [state, setState] = useState<Map<string, PickState>>(
    () => new Map(initial.map((p) => [p.gameId, { teamId: p.teamId, rank: p.rank }])),
  );
  const [errors, setErrors] = useState<Map<string, string>>(new Map());
  const [orderError, setOrderError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [, startTransition] = useTransition();

  /**
   * Back in step with the server whenever it says something new.
   *
   * The state above starts as a copy of the server's and then runs ahead of it,
   * which is what makes a rank change feel instant. But the copy is never read
   * again: every write revalidates this page, so fresh numbers arrive as props
   * — and if the server stored something other than what was guessed, or
   * another tab changed something, the screen would otherwise keep the guess
   * until a full reload.
   *
   * Only applied when the incoming numbers actually differ from the ones last
   * taken from the server, and never while a write is in flight: that payload
   * was rendered before the write and would undo what is on screen.
   */
  const fromServer = useMemo(
    () => initial.map((p) => `${p.gameId}:${p.teamId}:${p.rank ?? ""}`).sort().join("|"),
    [initial],
  );
  const applied = useRef(fromServer);

  useEffect(() => {
    if (applied.current === fromServer || busy.size > 0) return;
    applied.current = fromServer;
    setState(new Map(initial.map((p) => [p.gameId, { teamId: p.teamId, rank: p.rank }])));
  }, [fromServer, busy, initial]);

  const mark = useCallback((ids: string[], on: boolean) => {
    setBusy((prev) => {
      const next = new Set(prev);
      for (const id of ids) (on ? next.add(id) : next.delete(id));
      return next;
    });
  }, []);

  const fail = useCallback((gameId: string, message: string) => {
    setErrors((prev) => new Map(prev).set(gameId, message));
  }, []);

  const clearError = useCallback((gameId: string) => {
    setErrors((prev) => {
      if (!prev.has(gameId)) return prev;
      const next = new Map(prev);
      next.delete(gameId);
      return next;
    });
  }, []);

  const choose = useCallback(
    (gameId: string, teamId: string) => {
      const before = state.get(gameId);
      // Tapping the current pick clears it, so a game can be left blank.
      const clearing = before?.teamId === teamId;

      setState((prev) => {
        const next = new Map(prev);
        if (clearing) next.delete(gameId);
        // The rank belongs to the game, so switching sides keeps it.
        else next.set(gameId, { teamId, rank: before?.rank ?? null });
        return next;
      });
      clearError(gameId);
      mark([gameId], true);

      startTransition(async () => {
        const result = clearing ? await clearPick(gameId) : await setPick(gameId, teamId);
        mark([gameId], false);
        if (!result.ok) {
          setState((prev) => {
            const next = new Map(prev);
            if (before) next.set(gameId, before);
            else next.delete(gameId);
            return next;
          });
          fail(gameId, result.error);
        }
      });
    },
    [state, clearError, fail, mark],
  );

  const rankAs = useCallback(
    (gameId: string, rank: number | null) => {
      const before = new Map(state);
      if (!state.has(gameId)) return;

      const { next, displaced } = swapRank(state, gameId, rank);
      setState(next);

      const touched = displaced ? [gameId, displaced] : [gameId];
      clearError(gameId);
      mark(touched, true);

      startTransition(async () => {
        const result = rank === null ? await clearRank(gameId) : await setRank(gameId, rank);
        mark(touched, false);
        if (!result.ok) {
          setState(before);
          fail(gameId, result.error);
        }
      });
    },
    [state, clearError, fail, mark],
  );

  const reorder = useCallback(
    (orderedOpenIds: string[]) => {
      const before = new Map(state);
      setState(assignOrder(state, orderedOpenIds, lockedIds, gameCount));
      setOrderError(null);
      mark(orderedOpenIds, true);

      startTransition(async () => {
        const result = await setRankOrder(orderedOpenIds);
        mark(orderedOpenIds, false);
        if (!result.ok) {
          // Back to the numbers that were there — which are the stored ones,
          // since nothing was written — and say why they moved back.
          setState(before);
          setOrderError(result.error);
        }
      });
    },
    [state, lockedIds, gameCount, mark],
  );

  const taken = useMemo(
    () =>
      [...state.values()]
        .map((p) => p.rank)
        .filter((r): r is number => r !== null)
        .sort((a, b) => a - b),
    [state],
  );

  const value = useMemo<Ctx>(
    () => ({
      gameCount,
      get: (gameId) => state.get(gameId),
      taken,
      pendingFor: (gameId) => busy.has(gameId),
      errorFor: (gameId) => errors.get(gameId) ?? null,
      orderError,
      choose,
      rankAs,
      reorder,
    }),
    [gameCount, state, taken, busy, errors, orderError, choose, rankAs, reorder],
  );

  return <PicksContext.Provider value={value}>{children}</PicksContext.Provider>;
}

export type { PickState };
