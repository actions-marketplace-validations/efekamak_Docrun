// Pure helpers that turn the recent history snapshots into short "since when"
// notes for each platform. No DOM access here so the logic can be unit tested
// under Node.

const PLATFORM_STATUSES = new Set(["passed", "failed", "infra_error", "not_run"]);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const NOT_PASSING_LABELS = {
  failed: "Failing",
  infra_error: "Infra error",
  not_run: "Not run",
};

/** Formats a YYYY-MM-DD UTC date as "Dec 3"; returns the input when it is not a date. */
export function formatStreakDate(date) {
  const match = typeof date === "string" ? DATE_REGEX.exec(date) : null;
  if (!match) return String(date ?? "");
  const month = MONTHS[Number(match[2]) - 1];
  return month ? `${month} ${Number(match[3])}` : date;
}

function platformStatus(item, platformId) {
  const status = item?.entry?.platforms?.[platformId]?.status;
  return PLATFORM_STATUSES.has(status) ? status : null;
}

/**
 * Finds the run of consecutive snapshots, ending at the newest one, that share
 * the newest status on one platform. `entries` is [{ date, entry }] in any
 * order, as built from history.json. Returns null when there is no usable data.
 */
export function computeStreak(entries, platformId) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter((item) => item && typeof item.date === "string" && platformStatus(item, platformId))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (list.length === 0) return null;

  const status = platformStatus(list[list.length - 1], platformId);
  let start = list.length - 1;
  while (start > 0 && platformStatus(list[start - 1], platformId) === status) {
    start -= 1;
  }

  return {
    status,
    days: list.length - start,
    since: list[start].date,
    coversWindow: start === 0,
    windowDays: list.length,
    previousStatus: start > 0 ? platformStatus(list[start - 1], platformId) : null,
  };
}

/**
 * Short note for a platform cell, or null when there is nothing worth saying
 * (a long passing run, or a single snapshot with no earlier context).
 */
export function describeStreak(streak) {
  if (!streak || streak.windowDays < 2) return null;

  if (streak.status === "passed") {
    if (streak.coversWindow) return null;
    return `Passing again since ${formatStreakDate(streak.since)}`;
  }

  const label = NOT_PASSING_LABELS[streak.status];
  if (!label) return null;
  if (streak.coversWindow) {
    return `${label} for all ${streak.windowDays} recorded days`;
  }
  if (streak.days === 1) {
    return `${label} since the latest run`;
  }
  return `${label} since ${formatStreakDate(streak.since)}`;
}
