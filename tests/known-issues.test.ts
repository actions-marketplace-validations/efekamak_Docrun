import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { generateBadges } from "../scripts/badges.js";
import {
  CatalogSchema,
  loadAndValidateCatalog,
  type CatalogDocument,
  type CatalogKnownIssue,
} from "../scripts/catalog-lib.js";
import { mergePlatformRuns } from "../scripts/merge-platform-results.js";
import {
  PlatformRunDocumentSchema,
  countKnownIssueFailures,
  resolveKnownIssues,
  summarizePlatformRun,
  type PlatformId,
  type PlatformPartialTarget,
} from "../scripts/status-v2.js";

const CHECKED_AT = "2026-12-08T06:30:00.000Z";
const SPAWN_ISSUE: CatalogKnownIssue = {
  platform: "windows",
  stepId: "init-agent",
  summary: "agent-sdk init spawns npm.cmd without shell: true, which Node.js rejects on Windows.",
};

function catalogTarget(knownIssues?: unknown) {
  return {
    id: "cursor-agent-sdk",
    name: "Cursor Agent SDK",
    package: "@grok/agent-sdk",
    docsUrl: "https://example.com/docs",
    repositoryUrl: "https://github.com/example/sdk",
    contractPath: "contracts/sdk.json",
    scope: "install + scaffold",
    ...(knownIssues === undefined ? {} : { knownIssues }),
  };
}

function partial(
  status: "passed" | "failed",
  firstFailedStepId: string | null = status === "failed" ? "init-agent" : null,
): PlatformPartialTarget {
  return {
    id: "cursor-agent-sdk",
    status,
    resolvedVersion: "0.7.8",
    checkedAt: CHECKED_AT,
    durationMs: 100,
    firstFailedStepId,
    failureCategory: status === "failed" ? "runtime_failed" : null,
    fingerprint: status === "failed" ? "0123456789abcdef" : null,
    notRunReason: null,
    infraErrorMessage: null,
    steps: [],
  };
}

function platformDoc(platform: PlatformId, target: PlatformPartialTarget) {
  return PlatformRunDocumentSchema.parse({
    schemaVersion: 2,
    kind: "platform-run",
    platform,
    generatedAt: CHECKED_AT,
    sourceCommit: "abc1234",
    environment: {
      osName: platform === "ubuntu" ? "Ubuntu" : "Windows",
      osVersion: "1",
      osRelease: "1",
      arch: "x64",
      nodeVersion: "v24.0.0",
      npmVersion: "11.0.0",
      runnerImage: null,
    },
    summary: summarizePlatformRun([target]),
    targets: [target],
  });
}

function merge(catalog: CatalogDocument, windows: PlatformPartialTarget) {
  return mergePlatformRuns({
    catalog,
    platforms: {
      ubuntu: { ok: true, document: platformDoc("ubuntu", partial("passed")) },
      windows: { ok: true, document: platformDoc("windows", windows) },
    },
    sourceCommit: "abc1234",
    generatedAt: CHECKED_AT,
  });
}

describe("catalog known issues", () => {
  it("accepts one known issue per platform with an optional https url", () => {
    const parsed = CatalogSchema.safeParse({
      schemaVersion: 1,
      targets: [
        catalogTarget([
          SPAWN_ISSUE,
          { ...SPAWN_ISSUE, platform: "ubuntu", url: "https://github.com/example/sdk/issues/1" },
        ]),
      ],
    });
    assert.equal(parsed.success, true);
  });

  it("rejects duplicate platforms, http urls, short or multi-line summaries, and extra keys", () => {
    const bad: unknown[] = [
      [SPAWN_ISSUE, SPAWN_ISSUE],
      [{ ...SPAWN_ISSUE, url: "http://example.com/issue" }],
      [{ ...SPAWN_ISSUE, summary: "too short" }],
      [{ ...SPAWN_ISSUE, summary: "first line of text\nsecond line" }],
      [{ ...SPAWN_ISSUE, platform: "macos" }],
      [{ ...SPAWN_ISSUE, stepId: "Init Agent" }],
      [{ ...SPAWN_ISSUE, status: "passed" }],
      [],
    ];
    for (const knownIssues of bad) {
      const parsed = CatalogSchema.safeParse({ schemaVersion: 1, targets: [catalogTarget(knownIssues)] });
      assert.equal(parsed.success, false, JSON.stringify(knownIssues));
    }
  });

  it("rejects a known issue that names a step missing from the contract", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "docrun-known-"));
    try {
      await fs.mkdir(path.join(tmp, "contracts"));
      await fs.writeFile(
        path.join(tmp, "contracts", "sdk.json"),
        JSON.stringify({
          schemaVersion: 1,
          name: "sdk",
          files: { "package.json": "{}\n" },
          steps: [
            { id: "install", command: "npm", args: ["install", "left-pad"], timeoutMs: 10_000, expect: { exitCode: 0 } },
            { id: "resolved-version", command: "npm", args: ["list", "left-pad", "--json"], timeoutMs: 10_000, expect: { exitCode: 0 } },
            { id: "verify", command: "node", args: ["-e", "1"], timeoutMs: 10_000, expect: { exitCode: 0 } },
          ],
        }),
      );
      await fs.writeFile(
        path.join(tmp, "targets.json"),
        JSON.stringify({ schemaVersion: 1, targets: [catalogTarget([SPAWN_ISSUE])] }),
      );

      const outcome = await loadAndValidateCatalog(tmp, "targets.json");
      assert.equal(outcome.ok, false);
      assert.ok(!outcome.ok && outcome.errors.some((e) => e.includes('names step "init-agent"')));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("resolveKnownIssues", () => {
  const results = (status: "passed" | "failed", step: string | null) => ({
    ubuntu: { status: "passed" as const, firstFailedStepId: null },
    windows: { status, firstFailedStepId: step },
  });

  it("marks a known issue reproduced only for a failure at the declared step", () => {
    assert.equal(resolveKnownIssues([SPAWN_ISSUE], results("failed", "init-agent"))[0].reproduced, true);
    assert.equal(resolveKnownIssues([SPAWN_ISSUE], results("failed", "install"))[0].reproduced, false);
    assert.equal(resolveKnownIssues([SPAWN_ISSUE], results("passed", null))[0].reproduced, false);
  });

  it("normalizes a missing url to null", () => {
    assert.equal(resolveKnownIssues([SPAWN_ISSUE], results("failed", "init-agent"))[0].url, null);
  });
});

describe("known issues in aggregate status and badges", () => {
  const catalogWith = (knownIssues?: CatalogKnownIssue[]): CatalogDocument =>
    CatalogSchema.parse({ schemaVersion: 1, targets: [catalogTarget(knownIssues)] });

  it("keeps a matching failure failed while attaching the known issue", () => {
    const doc = merge(catalogWith([SPAWN_ISSUE]), partial("failed"));
    const row = doc.targets[0];
    assert.equal(row.aggregateStatus, "failed");
    assert.equal(doc.overallStatus, "failed");
    assert.equal(row.results.windows.status, "failed");
    assert.deepEqual(row.knownIssues, [{ ...SPAWN_ISSUE, url: null, reproduced: true }]);
    assert.equal(countKnownIssueFailures(doc.targets), 1);

    const badges = generateBadges(doc);
    assert.equal(badges.get("overall.json")?.color, "red");
    assert.equal(badges.get("overall.json")?.message, "1 failed (1 known issue), 1 passed");
    assert.equal(badges.get("cursor-agent-sdk-windows.json")?.color, "red");
    assert.equal(badges.get("cursor-agent-sdk-windows.json")?.message, "fail, known issue (0.7.8)");
    assert.equal(badges.get("cursor-agent-sdk-ubuntu.json")?.message, "pass (0.7.8)");
  });

  it("does not credit a failure at a different step to the known issue", () => {
    const doc = merge(catalogWith([SPAWN_ISSUE]), partial("failed", "install"));
    assert.equal(doc.targets[0].knownIssues?.[0].reproduced, false);
    assert.equal(generateBadges(doc).get("overall.json")?.message, "1 failed, 1 passed");
    assert.equal(generateBadges(doc).get("cursor-agent-sdk-windows.json")?.message, "fail (0.7.8)");
  });

  it("reports a declared issue that no longer reproduces", () => {
    const doc = merge(catalogWith([SPAWN_ISSUE]), partial("passed"));
    assert.equal(doc.overallStatus, "passed");
    assert.equal(doc.targets[0].knownIssues?.[0].reproduced, false);
  });

  it("omits knownIssues entirely for targets that declare none", () => {
    const doc = merge(catalogWith(), partial("failed"));
    assert.equal("knownIssues" in doc.targets[0], false);
  });
});
