import { redirect } from "next/navigation";
import { after } from "next/server";
import { AppShell } from "@/components/app-shell";
import { getCurrentUser } from "@/lib/auth";
import { currentSeason } from "@/lib/nfl/season";
import { getCurrentWeekOrdinal } from "@/lib/queries";
import { tickReminders } from "@/lib/reminders";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  // A temporary password is good for exactly one thing: choosing a new one.
  if (user.mustChangePassword) redirect("/passwort");

  /**
   * Somebody has to ask "is a reminder due?", and the scheduled workflow that
   * was meant to do it hourly turns out to skip hours at a time. Any page view
   * asks too, after the response has been sent and at most every ten minutes —
   * so the question gets asked whenever the pool is awake, which is exactly
   * when a reminder still has time to be useful.
   */
  after(() => tickReminders());

  const season = currentSeason();
  const ordinal = (await getCurrentWeekOrdinal(season)) ?? 1;

  return (
    <AppShell
      username={user.username}
      isAdmin={user.isAdmin}
      season={season}
      ordinal={ordinal}
    >
      {children}
    </AppShell>
  );
}
