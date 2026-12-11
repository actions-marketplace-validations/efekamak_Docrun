import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FEED_URL,
  MAX_FEED_ENTRIES,
  SITE_URL,
  buildStatusFeed,
  collectStatusChanges,
  escapeXml,
  type FeedStatusInput,
} from "../scripts/feed.js";
import { HistoryDocumentSchema, type HistoryDocument } from "../scripts/history.js";
import type { PlatformTargetStatus } from "../scripts/status-v2.js";

type Cell = [PlatformTargetStatus, PlatformTargetStatus, string?];

const GENERATED_AT = "2026-12-04T06:30:00.000Z";

function aggregateOf(ubuntu: PlatformTargetStatus, windows: PlatformTargetStatus) {
  if (ubuntu === "failed" || windows === "failed") return "failed";
  if (ubuntu === "infra_error" || windows === "infra_error") return "infra_error";
  if (ubuntu === "not_run" || windows === "not_run") return "incomplete";
  return "passed";
}

function historyOf(days: Array<[string, Record<string, Cell>]>): HistoryDocument {
  return HistoryDocumentSchema.parse({
    schemaVersion: 1,
    updatedAt: `${days.at(-1)![0]}T06:30:00.000Z`,
    days: days.map(([date, targets]) => ({
      date,
      generatedAt: `${date}T06:30:00.000Z`,
      sourceCommit: "abc1234",
      overallStatus: "passed",
      targets: Object.entries(targets).map(([id, [ubuntu, windows, version]]) => ({
        id,
        aggregateStatus: aggregateOf(ubuntu, windows),
        platforms: {
          ubuntu: { status: ubuntu, resolvedVersion: version ?? "1.0.0" },
          windows: { status: windows, resolvedVersion: version ?? "1.0.0" },
        },
      })),
    })),
  });
}

function statusOf(targets: FeedStatusInput["targets"]): FeedStatusInput {
  return { generatedAt: GENERATED_AT, targets };
}

describe("collectStatusChanges", () => {
  it("emits one entry per platform status change, newest first", () => {
    const history = historyOf([
      ["2026-12-01", { sdk: ["passed", "passed"] }],
      ["2026-12-02", { sdk: ["passed", "failed"] }],
      ["2026-12-03", { sdk: ["passed", "failed"] }],
      ["2026-12-04", { sdk: ["passed", "passed"] }],
    ]);
    const entries = collectStatusChanges(history, statusOf([{ id: "sdk", name: "Example SDK" }]));

    assert.deepEqual(
      entries.map((e) => e.title),
      ["Example SDK passing again on Windows", "Example SDK failing on Windows"],
    );
    assert.equal(entries[0].updated, "2026-12-04T06:30:00.000Z");
    assert.equal(entries[0].link, `${SITE_URL}#target-sdk`);
    assert.equal(entries[1].id, "tag:efekamak.github.io,2026:docrun:sdk:windows:2026-12-02");
    assert.match(
      entries[1].summary,
      /went from passing to failing on Windows between the 2026-12-01 and 2026-12-02 runs/,
    );
  });

  it("keeps entry ids stable when the same history is processed again", () => {
    const history = historyOf([
      ["2026-12-01", { sdk: ["passed", "passed"] }],
      ["2026-12-02", { sdk: ["failed", "passed"] }],
    ]);
    const status = statusOf([{ id: "sdk", name: "Example SDK" }]);
    assert.deepEqual(collectStatusChanges(history, status), collectStatusChanges(history, status));
  });

  it("mentions the previous version when it changed", () => {
    const history = historyOf([
      ["2026-12-01", { sdk: ["passed", "passed", "1.0.0"] }],
      ["2026-12-02", { sdk: ["failed", "passed", "2.0.0"] }],
    ]);
    const [entry] = collectStatusChanges(history, statusOf([{ id: "sdk", name: "Example SDK" }]));
    assert.match(entry.summary, /Resolved version: 2\.0\.0 \(was 1\.0\.0\)\./);
  });

  it("adds a reproduced known issue only to a failure in the latest run", () => {
    const history = historyOf([
      ["2026-12-01", { sdk: ["passed", "passed"] }],
      ["2026-12-02", { sdk: ["passed", "failed"] }],
      ["2026-12-03", { sdk: ["failed", "passed"] }],
      ["2026-12-04", { sdk: ["failed", "failed"] }],
    ]);
    const known = {
      platform: "windows" as const,
      summary: "Spawning npm.cmd fails on Windows.",
      reproduced: true,
    };
    const entries = collectStatusChanges(
      history,
      statusOf([{ id: "sdk", name: "Example SDK", knownIssues: [known] }]),
    );
    const latestWindows = entries.find((e) => e.id.endsWith(":windows:2026-12-04"));
    const olderWindows = entries.find((e) => e.id.endsWith(":windows:2026-12-02"));
    assert.match(latestWindows?.summary ?? "", /Known issue: Spawning npm\.cmd fails on Windows\./);
    assert.doesNotMatch(olderWindows?.summary ?? "", /Known issue/);

    const notReproduced = collectStatusChanges(
      history,
      statusOf([{ id: "sdk", name: "Example SDK", knownIssues: [{ ...known, reproduced: false }] }]),
    );
    assert.equal(notReproduced.some((e) => e.summary.includes("Known issue")), false);
  });

  it("ignores targets that are new in a snapshot and falls back to the id for removed names", () => {
    const history = historyOf([
      ["2026-12-01", { old: ["passed", "passed"] }],
      ["2026-12-02", { old: ["failed", "passed"], fresh: ["failed", "failed"] }],
    ]);
    const entries = collectStatusChanges(history, statusOf([]));
    assert.deepEqual(entries.map((e) => e.title), ["old failing on Ubuntu"]);
  });

  it("caps the feed at MAX_FEED_ENTRIES", () => {
    const ids = Array.from({ length: 10 }, (_, i) => `sdk-${i}`);
    const dates = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"];
    const history = historyOf(
      dates.map((date, dayIndex): [string, Record<string, Cell>] => {
        const status: PlatformTargetStatus = dayIndex % 2 === 0 ? "passed" : "failed";
        return [date, Object.fromEntries(ids.map((id) => [id, [status, status] as Cell]))];
      }),
    );
    const entries = collectStatusChanges(history, statusOf([]));
    assert.equal(entries.length, MAX_FEED_ENTRIES);
    assert.equal(new Set(entries.map((e) => e.id)).size, MAX_FEED_ENTRIES);
    assert.ok(entries.every((e, i) => i === 0 || entries[i - 1].updated >= e.updated));
  });
});

describe("Atom rendering", () => {
  it("escapes markup and drops characters XML cannot carry", () => {
    assert.equal(escapeXml(`a<b>&"c"'d'`), "a&lt;b&gt;&amp;&quot;c&quot;&apos;d&apos;");
    assert.equal(escapeXml("tab\tline\nok\u0000\u0007￿"), "tab\tline\nok");
    assert.equal(escapeXml("emoji \u{1f680} stays"), "emoji \u{1f680} stays");
  });

  it("renders a valid empty feed when there is no history", () => {
    const xml = buildStatusFeed(null, statusOf([{ id: "sdk", name: "Example SDK" }]));
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="utf-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">'));
    assert.ok(xml.includes(`<link rel="self" type="application/atom+xml" href="${FEED_URL}"/>`));
    assert.ok(xml.includes(`<updated>${GENERATED_AT}</updated>`));
    assert.equal(xml.includes("<entry>"), false);
    assert.ok(xml.endsWith("</feed>\n"));
  });

  it("escapes target names inside entries", () => {
    const history = historyOf([
      ["2026-12-01", { sdk: ["passed", "passed"] }],
      ["2026-12-02", { sdk: ["failed", "passed"] }],
    ]);
    const xml = buildStatusFeed(history, statusOf([{ id: "sdk", name: "SDK <script>&co" }]));
    assert.ok(xml.includes("<title>SDK &lt;script&gt;&amp;co failing on Ubuntu</title>"));
    assert.equal(xml.includes("<script>"), false);
    assert.equal((xml.match(/<entry>/g) ?? []).length, 1);
    assert.equal((xml.match(/<\/entry>/g) ?? []).length, 1);
  });
});
