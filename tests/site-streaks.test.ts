import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

type Entry = { date: string; entry: { platforms: Record<string, { status: string }> } };
type Streak = {
  status: string;
  days: number;
  since: string;
  coversWindow: boolean;
  windowDays: number;
  previousStatus: string | null;
};
type StreaksModule = {
  formatStreakDate(date: unknown): string;
  computeStreak(entries: unknown, platformId: string): Streak | null;
  describeStreak(streak: Streak | null): string | null;
};

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// site/streaks.js is a browser module with no type declarations; load it by URL.
const streaks = (await import(
  pathToFileURL(path.join(REPO_ROOT, "site", "streaks.js")).href
)) as StreaksModule;

function days(windowsStatuses: string[], startDay = 2): Entry[] {
  return windowsStatuses.map((status, i) => ({
    date: `2026-12-${String(startDay + i).padStart(2, "0")}`,
    entry: { platforms: { ubuntu: { status: "passed" }, windows: { status } } },
  }));
}

const describeWindows = (entries: Entry[]) =>
  streaks.describeStreak(streaks.computeStreak(entries, "windows"));

describe("site streak helpers", () => {
  it("formats UTC dates without time zone shifts", () => {
    assert.equal(streaks.formatStreakDate("2026-12-02"), "Dec 2");
    assert.equal(streaks.formatStreakDate("2026-01-31"), "Jan 31");
    assert.equal(streaks.formatStreakDate("not-a-date"), "not-a-date");
  });

  it("measures the run that ends at the newest snapshot, in any input order", () => {
    const entries = days(["passed", "failed", "failed", "failed"]).reverse();
    assert.deepEqual(streaks.computeStreak(entries, "windows"), {
      status: "failed",
      days: 3,
      since: "2026-12-03",
      coversWindow: false,
      windowDays: 4,
      previousStatus: "passed",
    });
    assert.equal(streaks.computeStreak(entries, "ubuntu")?.coversWindow, true);
  });

  it("describes failures, infra errors, and recoveries", () => {
    assert.equal(describeWindows(days(["passed", "failed", "failed"])), "Failing since Dec 3");
    assert.equal(describeWindows(days(["passed", "passed", "failed"])), "Failing since the latest run");
    assert.equal(describeWindows(days(Array(7).fill("failed"))), "Failing for all 7 recorded days");
    assert.equal(describeWindows(days(["passed", "infra_error", "infra_error"])), "Infra error since Dec 3");
    assert.equal(describeWindows(days(["failed", "failed", "passed"])), "Passing again since Dec 4");
  });

  it("stays quiet when there is nothing to add", () => {
    assert.equal(describeWindows(days(["passed", "passed", "passed"])), null);
    assert.equal(describeWindows(days(["failed"])), null);
    assert.equal(describeWindows([]), null);
    assert.equal(streaks.computeStreak(undefined, "windows"), null);
    assert.equal(streaks.describeStreak(null), null);
  });

  it("skips snapshots without a usable status for the platform", () => {
    const entries: unknown[] = [
      ...days(["passed", "failed"]),
      { date: "2026-12-04", entry: { platforms: { ubuntu: { status: "passed" } } } },
      { date: "2026-12-05", entry: { platforms: { windows: { status: "exploded" } } } },
      null,
    ];
    assert.equal(streaks.describeStreak(streaks.computeStreak(entries, "windows")), "Failing since the latest run");
  });
});
