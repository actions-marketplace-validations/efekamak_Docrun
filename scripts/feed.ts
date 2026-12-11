import type { HistoryDocument } from "./history.js";
import { REQUIRED_PLATFORMS, type PlatformId, type PlatformTargetStatus } from "./status-v2.js";

export const SITE_URL = "https://efekamak.github.io/Docrun/";
export const FEED_URL = `${SITE_URL}feed.xml`;
export const MAX_FEED_ENTRIES = 50;

const FEED_ID = "tag:efekamak.github.io,2026:docrun:status-changes";
const SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const PLATFORM_LABELS: Record<PlatformId, string> = {
  ubuntu: "Ubuntu",
  windows: "Windows",
};

const STATUS_WORDS: Record<PlatformTargetStatus, string> = {
  passed: "passing",
  failed: "failing",
  infra_error: "infra error",
  not_run: "not run",
};

/** The parts of status.json the feed reads; an AggregateStatusDocument fits. */
export type FeedStatusInput = {
  generatedAt: string;
  targets: ReadonlyArray<{
    id: string;
    name: string;
    knownIssues?: ReadonlyArray<{ platform: PlatformId; summary: string; reproduced: boolean }>;
  }>;
};

export type FeedEntry = {
  id: string;
  title: string;
  link: string;
  updated: string;
  summary: string;
};

/**
 * One entry per target and platform whose status changed between two
 * consecutive history snapshots. Newest first, capped at MAX_FEED_ENTRIES.
 * History holds statuses and versions only, so entries never carry step output.
 */
export function collectStatusChanges(
  history: HistoryDocument | null,
  status: FeedStatusInput,
): FeedEntry[] {
  const days = [...(history?.days ?? [])].sort((a, b) => a.date.localeCompare(b.date));
  const names = new Map(status.targets.map((target) => [target.id, target.name]));
  const latestDate = days.at(-1)?.date ?? null;
  const knownIssues = new Map(
    status.targets.map((target) => [target.id, target.knownIssues ?? []]),
  );

  const entries: FeedEntry[] = [];
  for (let i = 1; i < days.length; i += 1) {
    const previous = days[i - 1];
    const current = days[i];
    const previousById = new Map(previous.targets.map((target) => [target.id, target]));

    for (const target of current.targets) {
      const before = previousById.get(target.id);
      if (!before || !SLUG_REGEX.test(target.id)) continue;
      const name = names.get(target.id) ?? target.id;

      for (const platform of REQUIRED_PLATFORMS) {
        const from = before.platforms[platform];
        const to = target.platforms[platform];
        if (from.status === to.status) continue;

        const platformLabel = PLATFORM_LABELS[platform];
        const verb = to.status === "passed" ? "passing again" : STATUS_WORDS[to.status];
        const sentences = [
          `${name} went from ${STATUS_WORDS[from.status]} to ${STATUS_WORDS[to.status]} on ${platformLabel} between the ${previous.date} and ${current.date} runs.`,
          `Resolved version: ${to.resolvedVersion ?? "unknown"}${
            from.resolvedVersion && from.resolvedVersion !== to.resolvedVersion
              ? ` (was ${from.resolvedVersion})`
              : ""
          }.`,
        ];
        if (current.date === latestDate && to.status === "failed") {
          const known = knownIssues
            .get(target.id)
            ?.find((issue) => issue.platform === platform && issue.reproduced);
          if (known) {
            sentences.push(`Known issue: ${known.summary}`);
          }
        }

        entries.push({
          id: `tag:efekamak.github.io,2026:docrun:${target.id}:${platform}:${current.date}`,
          title: `${name} ${verb} on ${platformLabel}`,
          link: `${SITE_URL}#target-${target.id}`,
          updated: current.generatedAt,
          summary: sentences.join(" "),
        });
      }
    }
  }

  return entries
    .sort((a, b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id))
    .slice(0, MAX_FEED_ENTRIES);
}

const XML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

export function escapeXml(text: string): string {
  // Drop characters XML 1.0 cannot carry at all, then escape markup.
  return text
    .replace(/[^\x09\x0a\x0d\x20-퟿-�\u{10000}-\u{10ffff}]/gu, "")
    .replace(/[&<>"']/g, (ch) => XML_ESCAPES[ch]);
}

export function renderAtomFeed(entries: FeedEntry[], updatedAt: string): string {
  const lines = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    "  <title>docrun quickstart status changes</title>",
    "  <subtitle>Pass and fail changes in the daily Ubuntu and Windows quickstart checks.</subtitle>",
    `  <id>${FEED_ID}</id>`,
    `  <link rel="self" type="application/atom+xml" href="${escapeXml(FEED_URL)}"/>`,
    `  <link rel="alternate" type="text/html" href="${escapeXml(SITE_URL)}"/>`,
    `  <updated>${escapeXml(updatedAt)}</updated>`,
    "  <author><name>docrun</name></author>",
  ];
  for (const entry of entries) {
    lines.push(
      "  <entry>",
      `    <id>${escapeXml(entry.id)}</id>`,
      `    <title>${escapeXml(entry.title)}</title>`,
      `    <link rel="alternate" type="text/html" href="${escapeXml(entry.link)}"/>`,
      `    <updated>${escapeXml(entry.updated)}</updated>`,
      `    <summary>${escapeXml(entry.summary)}</summary>`,
      "  </entry>",
    );
  }
  lines.push("</feed>", "");
  return lines.join("\n");
}

export function buildStatusFeed(history: HistoryDocument | null, status: FeedStatusInput): string {
  return renderAtomFeed(collectStatusChanges(history, status), status.generatedAt);
}
