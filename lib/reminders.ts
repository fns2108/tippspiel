import "server-only";
import { and, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { games, picks, syncState, users } from "@/lib/db/schema";
import {
  RECAP_MESSAGE,
  appUrl,
  ntfyServer,
  recapTitle,
  sendNtfy,
  sendNtfyFile,
  slotMessage,
} from "@/lib/ntfy";
import { SERVER_TZ, formatTime } from "@/lib/format";
import { planReminderSlots, recapInstant } from "@/lib/schedule";
import { loadShareCard } from "@/lib/share-card";
import { loadFonts, renderShareCard } from "@/lib/share-image";
import { getCurrentWeekOrdinal, getWeekGames } from "@/lib/queries";
import { currentSeason, weekRef } from "@/lib/nfl/season";

export type ReminderReport = {
  configured: boolean;
  /** Why not, when `configured` is false. */
  reason: string | null;
  /** Members with a topic, i.e. who could receive anything at all. */
  considered: number;
  sent: number;
  /** Already sent earlier, or nothing outstanding for them. */
  skipped: number;
  errors: string[];
};

/** Stamped on every run, so a pinger that has gone quiet can be seen. */
const RUN_KEY = "cron:last";
/** Stamped by the page-view trigger, which is what rations it. */
const TICK_KEY = "cron:tick";
/** How often a page view may set the job going. */
export const TICK_MINUTES = 10;

/**
 * Sends whatever is due right now.
 *
 * The schedule lives in lib/schedule.ts and is expressed as "due at", so this
 * has no cadence of its own: call it often and each reminder goes out once,
 * shortly after it was due. Every message is claimed in `sync_state` before it
 * is sent, so a second call — or two overlapping ones — cannot repeat it, and a
 * late run only delays a reminder rather than losing it.
 *
 * The window is not open forever, though: a reminder is dropped once its games
 * have kicked off, because by then there is nothing left to pick. That is what
 * makes it worth calling this from more than one place — see `tickReminders`.
 */
export async function sendPickReminders(now: Date = new Date()): Promise<ReminderReport> {
  const report: ReminderReport = {
    configured: true,
    reason: null,
    considered: 0,
    sent: 0,
    skipped: 0,
    errors: [],
  };

  await stamp(RUN_KEY, now);

  const season = currentSeason(now);
  const ordinal = await getCurrentWeekOrdinal(season);
  if (ordinal === null) return report;

  const ref = weekRef(ordinal);
  const site = appUrl();

  const [weekGames, members] = await Promise.all([
    getWeekGames(season, ordinal, now),
    db
      .select({ id: users.id, username: users.username, topic: users.ntfyTopic })
      .from(users)
      .where(isNotNull(users.ntfyTopic)),
  ]);

  report.considered = members.length;
  if (members.length === 0 || weekGames.length === 0) return report;

  const mine = await db
    .select({ userId: picks.userId, gameId: picks.gameId })
    .from(picks)
    .innerJoin(games, eq(games.id, picks.gameId))
    .where(
      and(
        eq(games.season, season),
        eq(games.seasonType, ref.seasonType),
        eq(games.week, ref.week),
      ),
    );
  const picked = new Set(mine.map((p) => `${p.userId}:${p.gameId}`));

  const kickoffById = new Map(weekGames.map((g) => [g.id, g.kickoff]));
  const matchup = new Map(
    weekGames.map((g) => [g.id, `${g.away.abbrev} ${g.neutralSite ? "vs" : "@"} ${g.home.abbrev}`]),
  );
  const slots = planReminderSlots(
    weekGames.map((g) => ({ id: g.id, kickoff: g.kickoff })),
    SERVER_TZ,
  );

  for (const slot of slots) {
    if (slot.at > now) continue;

    // A game that has already kicked off can no longer be picked, so it is not
    // worth reminding about even if the slot is only now being processed.
    const stillOpen = slot.gameIds.filter((id) => (kickoffById.get(id) ?? now) > now);
    if (stillOpen.length === 0) continue;

    for (const member of members) {
      const missing = stillOpen.filter((id) => !picked.has(`${member.id}:${id}`));
      if (missing.length === 0) continue;

      const claimed = await claim(`remind:${member.id}:${slot.id}`, now);
      if (!claimed) {
        report.skipped++;
        continue;
      }

      const result = await sendNtfy(
        slotMessage({
          topic: member.topic!,
          games: missing.map((id) => matchup.get(id) ?? "—"),
          appUrl: site,
        }),
      );

      if (result.ok) report.sent++;
      else report.errors.push(`${member.username}: ${result.error}`);
    }
  }

  await sendWeekRecap({ season, ordinal, now, members, weekGames, site, report });
  return report;
}

/**
 * Claims a one-off job. Returns false if someone already did it.
 *
 * The whole schedule is driven by "is it due yet", so every message would go
 * out again on the next ping without this.
 */
async function claim(key: string, now: Date): Promise<boolean> {
  const rows = await db
    .insert(syncState)
    .values({ key, lastSyncedAt: now })
    .onConflictDoNothing()
    .returning({ key: syncState.key });
  return rows.length > 0;
}

/** Records when something last happened, overwriting the previous time. */
async function stamp(key: string, now: Date): Promise<void> {
  await db
    .insert(syncState)
    .values({ key, lastSyncedAt: now })
    .onConflictDoUpdate({ target: syncState.key, set: { lastSyncedAt: now } });
}

/**
 * The same job, set going by a page view.
 *
 * The schedule needs someone to ask "what is due?" every so often, and that
 * someone is a cron service on the open internet, which can stop paying us any
 * attention without telling anyone. The GitHub workflow this started with did
 * exactly that — asked for every fifteen minutes, actually ran two or three
 * times a day — and a reminder that is only looked at after kickoff is a
 * reminder nobody gets.
 *
 * So every page anyone opens is a second chance. It costs a page view nothing —
 * the work runs after the response — and the ten-minute stamp means traffic
 * cannot turn it into a stampede. The claims already make repeats impossible,
 * so more callers only ever means better timing.
 */
export async function tickReminders(now: Date = new Date()): Promise<void> {
  // Otherwise `npm run dev` against the real database messages real phones.
  if (process.env.NODE_ENV === "development") return;

  try {
    const rows = await db
      .insert(syncState)
      .values({ key: TICK_KEY, lastSyncedAt: now })
      .onConflictDoUpdate({
        target: syncState.key,
        set: { lastSyncedAt: now },
        setWhere: lt(syncState.lastSyncedAt, new Date(now.getTime() - TICK_MINUTES * 60_000)),
      })
      .returning({ key: syncState.key });

    if (rows.length === 0) return;
    await sendPickReminders(now);
  } catch {
    // Opening a page must never fail over a notification.
  }
}

/** The week's picture, the morning after the last game. */
async function sendWeekRecap(input: {
  season: number;
  ordinal: number;
  now: Date;
  members: { id: string; username: string; topic: string | null }[];
  weekGames: { kickoff: Date; status: string }[];
  site: string | null;
  report: ReminderReport;
}): Promise<void> {
  const { season, ordinal, now, members, weekGames, site, report } = input;

  const complete = weekGames.length > 0 && weekGames.every((g) => g.status === "post");
  if (!complete) return;

  const last = weekGames.reduce((a, b) => (a.kickoff > b.kickoff ? a : b)).kickoff;
  if (recapInstant(last, SERVER_TZ) > now) return;

  /**
   * Who is still owed it, before anything is drawn.
   *
   * The claim alone would be enough to stop a second copy being sent, but it is
   * taken after the drawing, and the drawing is the expensive part — so once the
   * week was finished every single run redrew the card only to throw it away.
   * The claims are still what decides, below; this only avoids the work.
   */
  const key = (id: string) => `recap:${season}:${ordinal}:${id}`;
  const done = new Set(
    (
      await db
        .select({ key: syncState.key })
        .from(syncState)
        .where(inArray(syncState.key, members.map((m) => key(m.id))))
    ).map((r) => r.key),
  );

  const pending = members.filter((m) => !done.has(key(m.id)));
  report.skipped += members.length - pending.length;
  if (pending.length === 0) return;

  // Drawn once and sent to everyone: rendering is the expensive part.
  const card = await loadShareCard(season, ordinal);
  const title = recapTitle(card.ref.label);
  const png = Buffer.from(await renderShareCard(card, await loadFonts()).arrayBuffer());

  for (const member of pending) {
    const claimed = await claim(key(member.id), now);
    if (!claimed) {
      report.skipped++;
      continue;
    }

    const result = await sendNtfyFile({
      topic: member.topic!,
      bytes: png,
      filename: `tippspiel-woche-${ordinal}-${season}.png`,
      title,
      message: RECAP_MESSAGE,
      ...(site ? { click: `${site}/share/${ordinal}` } : {}),
    });

    if (result.ok) report.sent++;
    else report.errors.push(`${member.username}: ${result.error}`);
  }
}

export type TestReminderReport = {
  configured: boolean;
  reason: string | null;
  sent: number;
  errors: string[];
};

/** The kinds of message the pool sends, so each can be checked on a real phone. */
export const TEST_KINDS = ["plain", "weekday", "sunday-early", "sunday-late", "recap"] as const;
export type TestKind = (typeof TEST_KINDS)[number];

/**
 * Sends one message of a given kind to a single member, right now.
 *
 * Ignores both gates the real job depends on — the time of day and the
 * once-per-slot stamp — because those are what make it impossible to check on
 * demand. Nothing is stamped, so a test never consumes a real reminder.
 */
export async function sendTestReminder(
  userId: string,
  kind: TestKind = "plain",
): Promise<TestReminderReport> {
  const report: TestReminderReport = { configured: true, reason: null, sent: 0, errors: [] };

  const [row] = await db
    .select({ topic: users.ntfyTopic })
    .from(users)
    .where(eq(users.id, userId));

  if (!row?.topic) {
    report.configured = false;
    report.reason =
      "Für dich ist kein ntfy-Topic hinterlegt. Trag es auf deiner Profilseite ein.";
    return report;
  }

  const topic = row.topic;
  const site = appUrl();
  const season = currentSeason();
  const ordinal = (await getCurrentWeekOrdinal(season)) ?? 1;

  if (kind === "recap") {
    const card = await loadShareCard(season, ordinal);
    const png = Buffer.from(await renderShareCard(card, await loadFonts()).arrayBuffer());
    const result = await sendNtfyFile({
      topic,
      bytes: png,
      filename: `tippspiel-woche-${ordinal}-${season}.png`,
      title: recapTitle(card.ref.label),
      message: RECAP_MESSAGE,
      ...(site ? { click: `${site}/share/${ordinal}` } : {}),
    });
    if (result.ok) report.sent++;
    else report.errors.push(result.error);
    return report;
  }

  if (kind === "plain") {
    const result = await sendNtfy({
      topic,
      title: "Test",
      message: "Erinnerungen funktionieren",
      ...(site ? { click: `${site}/picks` } : {}),
    });
    if (result.ok) report.sent++;
    else report.errors.push(result.error);
    return report;
  }

  // A reminder, with real fixtures from the current week where there are any.
  const weekGames = await getWeekGames(season, ordinal);
  const sample = weekGames
    .slice(0, kind === "sunday-early" ? 4 : 2)
    .map((g) => `${g.away.abbrev} ${g.neutralSite ? "vs" : "@"} ${g.home.abbrev}`);

  const result = await sendNtfy(
    slotMessage({
      topic,
      games: sample.length > 0 ? sample : ["KC @ BUF", "PHI @ DAL"],
      appUrl: site,
    }),
  );
  if (result.ok) report.sent++;
  else report.errors.push(result.error);
  return report;
}

/** What the real job would do right now, without doing it. */
export async function previewReminders(now: Date = new Date()): Promise<{
  configured: boolean;
  reason: string | null;
  server: string;
  /** When the job last looked — null if it never has. */
  lastRun: Date | null;
  season: number;
  ordinal: number | null;
  slots: { label: string; at: Date; games: number; open: boolean; due: boolean }[];
  members: { username: string; hasTopic: boolean }[];
}> {
  const season = currentSeason(now);
  const ordinal = await getCurrentWeekOrdinal(season);

  const [members, [run]] = await Promise.all([
    db
      .select({ username: users.username, hasTopic: sql<boolean>`${users.ntfyTopic} is not null` })
      .from(users)
      .orderBy(users.usernameLower),
    db.select({ at: syncState.lastSyncedAt }).from(syncState).where(eq(syncState.key, RUN_KEY)),
  ]);

  const anyTopics = members.some((m) => m.hasTopic);
  const base = {
    // ntfy needs no server-side keys; the only prerequisite is a subscriber.
    configured: anyTopics,
    reason: anyTopics
      ? null
      : "Noch niemand hat ein ntfy-Topic hinterlegt. Das geht auf der eigenen Profilseite.",
    server: ntfyServer(),
    lastRun: run?.at ?? null,
    season,
    ordinal,
    members,
  };
  if (ordinal === null) return { ...base, slots: [] };

  const weekGames = await getWeekGames(season, ordinal, now);
  const slots = planReminderSlots(
    weekGames.map((g) => ({ id: g.id, kickoff: g.kickoff })),
    SERVER_TZ,
  );
  const kickoffById = new Map(weekGames.map((g) => [g.id, g.kickoff]));

  return {
    ...base,
    slots: slots.map((slot) => ({
      label: `${slot.dayLabel}, ${formatTime(slot.at, SERVER_TZ)}`,
      at: slot.at,
      games: slot.gameIds.length,
      open: slot.gameIds.some((id) => (kickoffById.get(id) ?? now) > now),
      due: slot.at <= now,
    })),
  };
}
