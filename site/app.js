import {
  countByRuntime,
  matchesFilters,
  parseFilterState,
  parseTargetHash,
  serializeFilterState,
} from "./filters.js?v=2";
import { computeStreak, describeStreak } from "./streaks.js?v=1";

const REPO_BASE = "https://github.com/efekamak/Docrun";
const PLATFORMS = ["ubuntu", "windows"];
const PLATFORM_LABELS = {
  ubuntu: "Ubuntu",
  windows: "Windows",
};
const VALID_AGGREGATE_STATUSES = new Set(["passed", "failed", "infra_error", "incomplete"]);
const VALID_PLATFORM_STATUSES = new Set(["passed", "failed", "infra_error", "not_run"]);
const VALID_STEP_STATUSES = new Set(["passed", "failed", "timed_out", "skipped"]);
const SAFE_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SVG_NS = "http://www.w3.org/2000/svg";

function sanitizeStatus(status, allowedSet, fallback) {
  return typeof status === "string" && allowedSet.has(status) ? status : fallback;
}

function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
    return "-";
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatLocalTime(iso) {
  if (!iso) return "-";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(date);
}

function formatShortUtcDate(dateStr) {
  if (typeof dateStr !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return "-";
  }
  const dt = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return dateStr;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "2-digit",
    timeZone: "UTC",
  }).format(dt);
}

function statusLabel(status) {
  switch (status) {
    case "passed":
      return "PASS";
    case "failed":
      return "FAIL";
    case "infra_error":
      return "INFRA ERROR";
    case "incomplete":
      return "INCOMPLETE";
    case "not_run":
      return "NOT RUN";
    default:
      return "UNKNOWN";
  }
}

function compactStatusLabel(status) {
  switch (status) {
    case "passed":
      return "PASS";
    case "failed":
      return "FAIL";
    case "infra_error":
      return "INFRA";
    case "not_run":
      return "NOT RUN";
    default:
      return "UNKNOWN";
  }
}

function statusSymbol(status) {
  switch (status) {
    case "passed":
      return "✓";
    case "failed":
    case "timed_out":
      return "✕";
    case "infra_error":
      return "!";
    case "skipped":
    case "not_run":
    case "incomplete":
      return "○";
    default:
      return "·";
  }
}

function safeHttpsUrl(candidate) {
  if (typeof candidate !== "string") return null;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function createDisclosureChevron() {
  const wrap = el("span", "disclosure-icon");
  wrap.setAttribute("aria-hidden", "true");
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M6 3.5L10.5 8L6 12.5");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.75");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  wrap.appendChild(svg);
  return wrap;
}

function createCopyButton(textToCopy, ariaLabel) {
  const btn = el("button", "copy-btn", "Copy");
  btn.type = "button";
  btn.setAttribute("aria-label", ariaLabel);
  let timer = null;
  btn.addEventListener("click", async (event) => {
    event.stopPropagation();
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
      return;
    }
    try {
      await navigator.clipboard.writeText(textToCopy);
      btn.textContent = "Copied";
      btn.classList.add("is-copied");
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        btn.textContent = "Copy";
        btn.classList.remove("is-copied");
      }, 1600);
    } catch {
      // Clipboard write unavailable in this context.
    }
  });
  return btn;
}

function extractInlineFailureHint(result) {
  if (!result || result.status !== "failed") {
    return null;
  }
  const failedStep = Array.isArray(result.steps)
    ? result.steps.find((s) => s && s.id === result.firstFailedStepId) ??
      result.steps.find((s) => s && (s.status === "failed" || s.status === "timed_out"))
    : null;
  const parts = [];
  if (result.firstFailedStepId) {
    parts.push(result.firstFailedStepId);
  }
  if (result.failureCategory) {
    parts.push(result.failureCategory);
  }
  if (failedStep) {
    const raw = (failedStep.stderr || failedStep.stdout || "").trim();
    if (raw) {
      let detail = "";
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.error?.message === "string") {
          detail = parsed.error.message;
        }
      } catch {
        detail = raw.split(/\r?\n/).find((line) => line.trim().length > 0) || "";
      }
      detail = detail.trim();
      if (detail) {
        parts.push(detail.length > 72 ? `${detail.slice(0, 71)}...` : detail);
      }
    }
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * Temporary read-only fallback for schema v1 snapshots during cache transitions.
 * Maps v1 rows to Ubuntu-only results and labels Windows as not_run so aggregate
 * status is never falsely promoted to passed.
 */
function normalizeLegacyV1ToViewModel(v1) {
  const targets = (Array.isArray(v1.targets) ? v1.targets : []).map((t) => {
    const ubuntuStatus = sanitizeStatus(t.status, VALID_PLATFORM_STATUSES, "infra_error");
    const aggregateStatus =
      ubuntuStatus === "failed"
        ? "failed"
        : ubuntuStatus === "infra_error"
          ? "infra_error"
          : "incomplete";
    return {
      id: t.id,
      name: t.name,
      package: t.package,
      scope: t.scope,
      docsUrl: t.docsUrl,
      repositoryUrl: t.repositoryUrl,
      contractPath: t.contractPath,
      aggregateStatus,
      versionDrift: false,
      results: {
        ubuntu: {
          status: ubuntuStatus,
          resolvedVersion: t.resolvedVersion ?? null,
          checkedAt: t.checkedAt ?? v1.generatedAt ?? "",
          durationMs: typeof t.durationMs === "number" ? t.durationMs : 0,
          firstFailedStepId: t.firstFailedStepId ?? null,
          failureCategory: t.failureCategory ?? null,
          fingerprint: t.fingerprint ?? null,
          notRunReason: t.notRunReason ?? null,
          infraErrorMessage: t.infraErrorMessage ?? null,
          steps: Array.isArray(t.steps) ? t.steps : [],
        },
        windows: {
          status: "not_run",
          resolvedVersion: null,
          checkedAt: v1.generatedAt ?? "",
          durationMs: 0,
          firstFailedStepId: null,
          failureCategory: null,
          fingerprint: null,
          notRunReason: "Legacy schema v1 snapshot (Ubuntu only).",
          infraErrorMessage: null,
          steps: [],
        },
      },
    };
  });

  let passed = 0;
  let failed = 0;
  let infraErrors = 0;
  let incomplete = 0;
  let platformPassed = 0;
  for (const t of targets) {
    if (t.aggregateStatus === "passed") passed += 1;
    else if (t.aggregateStatus === "failed") failed += 1;
    else if (t.aggregateStatus === "infra_error") infraErrors += 1;
    else incomplete += 1;
    if (t.results.ubuntu.status === "passed") platformPassed += 1;
  }

  return {
    legacyV1: true,
    generatedAt: v1.generatedAt ?? "",
    sourceCommit: v1.sourceCommit ?? null,
    summary: {
      targets: targets.length,
      passed,
      failed,
      infraErrors,
      incomplete,
      platformChecks: targets.length * 2,
      platformPassed,
    },
    platforms: {
      ubuntu: { runStatus: "complete", generatedAt: v1.generatedAt ?? null, environment: null, note: "Legacy v1 snapshot" },
      windows: { runStatus: "infra_error", generatedAt: null, environment: null, note: "Not included in legacy v1 snapshot" },
    },
    targets,
  };
}

function parseStatusDocument(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid status.json");
  }
  if (raw.schemaVersion === 2 && raw.kind === "aggregate-status" && Array.isArray(raw.targets)) {
    return { legacyV1: false, ...raw };
  }
  if (raw.schemaVersion === 1 && Array.isArray(raw.targets)) {
    return normalizeLegacyV1ToViewModel(raw);
  }
  throw new Error("Unsupported status.json schema");
}

function renderPlatformEnvironments(container, platforms) {
  container.replaceChildren();
  if (!platforms || typeof platforms !== "object") {
    container.hidden = true;
    return;
  }

  for (const platformId of PLATFORMS) {
    const overview = platforms[platformId];
    const cell = el(
      "div",
      overview?.runStatus === "infra_error" ? "env-cell is-infra" : "env-cell",
    );
    cell.appendChild(el("span", "env-platform", PLATFORM_LABELS[platformId]));

    if (overview?.runStatus === "complete" && overview.environment) {
      const env = overview.environment;
      const osLabel = env.runnerImage
        ? `${env.osName} (${env.runnerImage})`
        : env.osVersion || env.osName;
      const parts = [
        osLabel,
        env.nodeVersion ? `Node ${env.nodeVersion}` : null,
        env.npmVersion ? `npm ${env.npmVersion}` : null,
        env.pythonVersion ? `Python ${env.pythonVersion}` : null,
        env.arch || null,
      ].filter(Boolean);
      const detailsEl = el("span", "env-details", parts.join(" · "));
      const fullOs = [env.osVersion, env.osRelease].filter(Boolean).join(" / ");
      if (fullOs) {
        detailsEl.title = fullOs;
      }
      cell.appendChild(detailsEl);
    } else {
      const note = overview?.note || "Runner metadata unavailable.";
      cell.appendChild(el("span", "env-details", note));
    }

    container.appendChild(cell);
  }

  container.hidden = false;
}

function renderProofStrip(platformId, result) {
  const strip = el("div", "proof-strip");
  strip.setAttribute("aria-label", `${PLATFORM_LABELS[platformId]} contract steps`);

  const steps = Array.isArray(result?.steps) ? result.steps : [];
  if (steps.length === 0) {
    const label =
      result?.status === "infra_error"
        ? "runner infra error"
        : result?.status === "not_run"
          ? "not executed"
          : "no steps recorded";
    strip.appendChild(el("span", "proof-pill", label));
    return strip;
  }

  steps.forEach((step, idx) => {
    const safeStepStatus = sanitizeStatus(step.status, VALID_STEP_STATUSES, "skipped");
    const stepWrap = el("div", `proof-step is-${safeStepStatus}`);

    if (idx > 0) {
      const sep = el("span", "proof-sep", "›");
      sep.setAttribute("aria-hidden", "true");
      stepWrap.appendChild(sep);
    }

    const node = el("div", "proof-node");
    const pill = el("span", "proof-pill", `${statusSymbol(safeStepStatus)} ${step.id}`);
    node.appendChild(pill);

    if (result.firstFailedStepId && step.id === result.firstFailedStepId) {
      node.appendChild(el("span", "proof-marker", "▲ first failure"));
    }

    stepWrap.appendChild(node);
    strip.appendChild(stepWrap);
  });

  return strip;
}

function reproducedKnownIssue(target, platformId) {
  const issues = Array.isArray(target?.knownIssues) ? target.knownIssues : [];
  return issues.find((issue) => issue?.platform === platformId && issue.reproduced === true) ?? null;
}

function renderPlatformSummaryCell(platformId, result, extras = {}) {
  const safeStatus = sanitizeStatus(result?.status, VALID_PLATFORM_STATUSES, "infra_error");
  const cell = el("div", `platform-cell is-${safeStatus}`);

  const head = el("div", "platform-cell-head");
  const left = el("div", "platform-cell-left");
  left.appendChild(el("span", "platform-name", PLATFORM_LABELS[platformId]));
  left.appendChild(
    el("span", `status-badge is-compact badge-${safeStatus}`, compactStatusLabel(safeStatus)),
  );
  head.appendChild(left);

  const right = el("div", "platform-cell-right");
  if (result?.resolvedVersion) {
    right.appendChild(el("span", "", `v${result.resolvedVersion}`));
  }
  right.appendChild(el("span", "", formatDuration(result?.durationMs)));
  head.appendChild(right);

  cell.appendChild(head);
  cell.appendChild(renderProofStrip(platformId, result));

  const failureHint = extractInlineFailureHint(result);
  if (failureHint) {
    const hintEl = el("p", "failure-inline-hint", failureHint);
    hintEl.title = failureHint;
    cell.appendChild(hintEl);
  }

  if (extras.knownIssue && typeof extras.knownIssue.summary === "string") {
    const knownEl = el("p", "known-issue-hint", `Known issue: ${extras.knownIssue.summary}`);
    knownEl.title = extras.knownIssue.summary;
    cell.appendChild(knownEl);
  }

  if (extras.streakNote) {
    cell.appendChild(el("p", `streak-note is-${safeStatus}`, extras.streakNote));
  }

  return cell;
}

function indexHistoryByTarget(historyDays) {
  const byTarget = new Map();
  if (!Array.isArray(historyDays)) {
    return byTarget;
  }
  for (const day of historyDays) {
    if (!day || !Array.isArray(day.targets)) continue;
    for (const entry of day.targets) {
      if (!entry || typeof entry.id !== "string" || !entry.platforms) continue;
      let list = byTarget.get(entry.id);
      if (!list) {
        list = [];
        byTarget.set(entry.id, list);
      }
      list.push({ date: day.date, entry });
    }
  }
  return byTarget;
}

function renderHistoryStrip(targetId, matching) {
  if (!Array.isArray(matching) || matching.length === 0) {
    return null;
  }

  const row = el("div", "history-row");
  row.setAttribute("aria-label", `Recent ${matching.length}-day history for ${targetId}`);
  row.appendChild(el("span", "history-label", `${matching.length}-day history`));

  const cells = el("div", "history-cells");
  for (const { date, entry } of matching) {
    const uStatus = sanitizeStatus(entry.platforms.ubuntu?.status, VALID_PLATFORM_STATUSES, "not_run");
    const wStatus = sanitizeStatus(entry.platforms.windows?.status, VALID_PLATFORM_STATUSES, "not_run");
    const uVer = entry.platforms.ubuntu?.resolvedVersion ? ` (${entry.platforms.ubuntu.resolvedVersion})` : "";
    const wVer = entry.platforms.windows?.resolvedVersion ? ` (${entry.platforms.windows.resolvedVersion})` : "";

    const dayEl = el("span", "history-day");
    const summaryText = `${date}: Ubuntu ${statusLabel(uStatus)}${uVer}, Windows ${statusLabel(wStatus)}${wVer}`;
    dayEl.title = summaryText;
    dayEl.setAttribute("aria-label", summaryText);

    dayEl.appendChild(el("span", "history-date", formatShortUtcDate(date)));
    dayEl.appendChild(el("span", `history-chip is-${uStatus}`, `U ${statusSymbol(uStatus)}`));
    dayEl.appendChild(el("span", `history-chip is-${wStatus}`, `W ${statusSymbol(wStatus)}`));
    cells.appendChild(dayEl);
  }

  row.appendChild(cells);
  return row;
}

function renderStepDetail(step) {
  const safeStatus = sanitizeStatus(step.status, VALID_STEP_STATUSES, "skipped");
  const block = el("div", `step-block is-${safeStatus}`);

  const head = el("div", "step-block-head");
  const rawCmd = `${step.command} ${(step.args || []).join(" ")}`.trim();
  const cmdWrap = el("div", "step-cmd-wrap");
  cmdWrap.appendChild(el("code", "step-cmd", `$ ${rawCmd}`));
  head.appendChild(cmdWrap);

  const stats = el("div", "step-stats");
  stats.appendChild(el("span", "", step.id));
  stats.appendChild(el("span", "", safeStatus.toUpperCase()));
  if (step.exitCode !== null && step.exitCode !== undefined) {
    stats.appendChild(el("span", "", `exit ${step.exitCode}`));
  }
  if (step.durationMs > 0) {
    stats.appendChild(el("span", "", formatDuration(step.durationMs)));
  }
  stats.appendChild(createCopyButton(rawCmd, `Copy command for step ${step.id}`));
  head.appendChild(stats);
  block.appendChild(head);

  if (Array.isArray(step.assertions) && step.assertions.length > 0) {
    const list = el("ul", "assertions-list");
    for (const a of step.assertions) {
      const li = el(
        "li",
        a.passed ? "assertion-pass" : "assertion-fail",
        `${a.passed ? "✓" : "✕"} ${a.kind}: expected ${a.expected} (${a.observed})`,
      );
      list.appendChild(li);
    }
    block.appendChild(list);
  }

  if (step.stderr && step.stderr.trim().length > 0) {
    const trimmedStderr = step.stderr.trim();
    const evHead = el("div", "evidence-head");
    evHead.appendChild(
      el("div", "evidence-label", step.stderrTruncated ? "stderr (truncated, redacted)" : "stderr (redacted)"),
    );
    evHead.appendChild(createCopyButton(trimmedStderr, `Copy stderr for step ${step.id}`));
    block.appendChild(evHead);
    block.appendChild(el("pre", "evidence-pre", trimmedStderr));
  }

  const showStdout =
    step.stdout &&
    step.stdout.trim().length > 0 &&
    (step.id !== "resolved-version" || safeStatus !== "passed");
  if (showStdout) {
    const trimmedStdout = step.stdout.trim();
    const evHead = el("div", "evidence-head");
    evHead.appendChild(
      el("div", "evidence-label", step.stdoutTruncated ? "stdout (truncated, redacted)" : "stdout (redacted)"),
    );
    evHead.appendChild(createCopyButton(trimmedStdout, `Copy stdout for step ${step.id}`));
    block.appendChild(evHead);
    block.appendChild(el("pre", "evidence-pre", trimmedStdout));
  }

  return block;
}

function renderPlatformEvidenceSection(platformId, result) {
  const safeStatus = sanitizeStatus(result?.status, VALID_PLATFORM_STATUSES, "infra_error");
  const section = el("div", "platform-evidence-section");

  const head = el("div", "platform-evidence-head");
  const title = el("div", "platform-evidence-title");
  title.appendChild(el("span", "", `${PLATFORM_LABELS[platformId]} evidence`));
  title.appendChild(el("span", `status-badge is-compact badge-${safeStatus}`, statusLabel(safeStatus)));
  head.appendChild(title);

  const facts = el("div", "detail-facts");
  if (result?.resolvedVersion) {
    facts.appendChild(el("span", "", `version ${result.resolvedVersion}`));
  }
  const checkedEl = el("time", "", `checked ${formatLocalTime(result?.checkedAt)}`);
  checkedEl.dateTime = result?.checkedAt || "";
  checkedEl.title = result?.checkedAt || "";
  facts.appendChild(checkedEl);
  if (result?.fingerprint) {
    facts.appendChild(el("span", "", `fingerprint ${result.fingerprint}`));
  }
  if (result?.failureCategory) {
    facts.appendChild(el("span", "", `category ${result.failureCategory}`));
  }
  head.appendChild(facts);
  section.appendChild(head);

  if (result?.notRunReason) {
    section.appendChild(el("div", "notice-box", `Not run: ${result.notRunReason}`));
  }

  if (result?.infraErrorMessage) {
    section.appendChild(
      el("div", "notice-box is-infra", `Infrastructure error: ${result.infraErrorMessage}`),
    );
  }

  if (Array.isArray(result?.steps) && result.steps.length > 0) {
    const stepsWrap = el("div", "steps-table");
    for (const step of result.steps) {
      stepsWrap.appendChild(renderStepDetail(step));
    }
    section.appendChild(stepsWrap);
  }

  return section;
}

function orderedEvidencePlatforms(results) {
  const rank = (platformId) => {
    const status = results?.[platformId]?.status;
    if (status === "failed") return 0;
    if (status === "infra_error") return 1;
    if (status === "not_run") return 2;
    return 3;
  };
  return [...PLATFORMS].sort((a, b) => rank(a) - rank(b));
}

function renderTargetRow(target, historyEntries) {
  const safeAgg = sanitizeStatus(target.aggregateStatus, VALID_AGGREGATE_STATUSES, "incomplete");
  const details = el("details", `target-row is-${safeAgg}`);
  details.dataset.status = safeAgg;
  const hasSafeId = typeof target.id === "string" && SAFE_SLUG_REGEX.test(target.id);
  if (hasSafeId) {
    details.id = `target-${target.id}`;
  }
  const knownIssues = Array.isArray(target.knownIssues) ? target.knownIssues : [];

  const summary = el("summary", "target-summary");
  const header = el("div", "target-header");

  const identity = el("div", "target-identity");
  const titleLine = el("div", "target-title-line");
  titleLine.appendChild(el("span", "target-name", target.name));

  const uVer = target.results?.ubuntu?.resolvedVersion ?? null;
  const wVer = target.results?.windows?.resolvedVersion ?? null;
  const pkgLabel =
    uVer && wVer && uVer === wVer
      ? `${target.package}@${uVer}`
      : uVer && !wVer
        ? `${target.package}@${uVer}`
        : !uVer && wVer
          ? `${target.package}@${wVer}`
          : target.package;
  titleLine.appendChild(el("span", "target-package", pkgLabel));

  if (target.versionDrift) {
    const drift = el("span", "drift-pill", "VERSION DRIFT");
    drift.title = `Ubuntu resolved ${uVer ?? "unknown"}, Windows resolved ${wVer ?? "unknown"}`;
    titleLine.appendChild(drift);
  }

  const reproduced = knownIssues.filter((issue) => issue?.reproduced === true);
  if (reproduced.length > 0) {
    const knownPill = el("span", "known-pill", "KNOWN ISSUE");
    knownPill.title = reproduced.map((issue) => issue.summary).join("\n");
    titleLine.appendChild(knownPill);
  }

  identity.appendChild(titleLine);
  identity.appendChild(el("p", "target-scope", `Scope: ${target.scope}`));
  header.appendChild(identity);

  const actions = el("div", "target-header-actions");
  actions.appendChild(el("span", `status-badge badge-${safeAgg}`, statusLabel(safeAgg)));
  actions.appendChild(createDisclosureChevron());
  header.appendChild(actions);

  summary.appendChild(header);

  const grid = el("div", "platform-grid");
  for (const platformId of PLATFORMS) {
    grid.appendChild(
      renderPlatformSummaryCell(platformId, target.results?.[platformId], {
        knownIssue: reproducedKnownIssue(target, platformId),
        streakNote: describeStreak(computeStreak(historyEntries, platformId)),
      }),
    );
  }
  summary.appendChild(grid);

  const historyRow = renderHistoryStrip(target.id, historyEntries);
  if (historyRow) {
    summary.appendChild(historyRow);
  }

  details.appendChild(summary);

  const drawer = el("div", "target-details");

  const metaBar = el("div", "detail-meta-bar");
  const links = el("div", "detail-links");
  const addLink = (href, label, isRelative = false) => {
    const resolved = isRelative ? href : safeHttpsUrl(href);
    if (!resolved) return;
    const a = el("a", "link", label);
    a.href = resolved;
    a.rel = "noopener noreferrer";
    a.target = "_blank";
    links.appendChild(a);
  };
  if (hasSafeId) {
    const permalink = el("a", "link", "Link to this SDK");
    permalink.href = `#target-${target.id}`;
    links.appendChild(permalink);
  }
  addLink(target.docsUrl, "Official docs");
  addLink(target.repositoryUrl, "Repository");
  if (
    typeof target.contractPath === "string" &&
    /^[A-Za-z0-9._/-]+$/.test(target.contractPath) &&
    !target.contractPath.startsWith("/") &&
    !target.contractPath.includes("..")
  ) {
    addLink(`${REPO_BASE}/blob/main/${encodeURI(target.contractPath)}`, "Contract JSON");
  }
  if (typeof target.id === "string" && SAFE_SLUG_REGEX.test(target.id)) {
    addLink(`./badges/${target.id}-ubuntu.json`, "Ubuntu badge JSON", true);
    addLink(`./badges/${target.id}-windows.json`, "Windows badge JSON", true);
  }
  metaBar.appendChild(links);
  drawer.appendChild(metaBar);

  if (target.versionDrift) {
    drawer.appendChild(
      el(
        "div",
        "notice-box is-infra",
        `Version drift observed: Ubuntu installed ${uVer ?? "unknown"} while Windows installed ${wVer ?? "unknown"}. Drift is informational and does not fail a passing check.`,
      ),
    );
  }

  for (const issue of knownIssues) {
    const notice = renderKnownIssueNotice(issue, target.results?.[issue?.platform]);
    if (notice) drawer.appendChild(notice);
  }

  // Render failing/infra-error platforms first inside the drawer for fast triage.
  for (const platformId of orderedEvidencePlatforms(target.results)) {
    drawer.appendChild(renderPlatformEvidenceSection(platformId, target.results?.[platformId]));
  }

  details.appendChild(drawer);
  return details;
}

function renderKnownIssueNotice(issue, result) {
  if (!issue || !PLATFORMS.includes(issue.platform) || typeof issue.summary !== "string") {
    return null;
  }
  const platformLabel = PLATFORM_LABELS[issue.platform];
  const stepLabel = typeof issue.stepId === "string" ? issue.stepId : "unknown";
  let text;
  let className = "notice-box is-known";
  if (issue.reproduced === true) {
    text = `Known issue on ${platformLabel} (step ${stepLabel}): ${issue.summary} The failure is still reported as a failure.`;
  } else if (result?.status === "passed") {
    text = `The known issue declared for ${platformLabel} (step ${stepLabel}) did not reproduce in this run, so it may be fixed. If it stays fixed, remove it from the catalog.`;
    className = "notice-box";
  } else if (result?.status === "failed") {
    text = `This ${platformLabel} failure does not match the known issue declared for step ${stepLabel}, so treat it as a new failure.`;
    className = "notice-box is-failed";
  } else {
    return null;
  }
  const box = el("div", className, text);
  const href = issue.reproduced === true ? safeHttpsUrl(issue.url) : null;
  if (href) {
    box.appendChild(document.createTextNode(" "));
    const a = el("a", "link", "Upstream report");
    a.href = href;
    a.rel = "noopener noreferrer";
    a.target = "_blank";
    box.appendChild(a);
  }
  return box;
}

function renderFilterButtons(groupEl, label, defs, activeKey, onSelect) {
  groupEl.replaceChildren();
  groupEl.appendChild(el("span", "filter-group-label", label));
  for (const item of defs) {
    const btn = el("button", item.extraClass ? `filter-btn ${item.extraClass}` : "filter-btn");
    btn.type = "button";
    btn.dataset.filter = item.key;
    btn.setAttribute("aria-pressed", item.key === activeKey ? "true" : "false");
    btn.appendChild(el("span", "", item.label));
    btn.appendChild(el("span", "filter-count", String(item.count)));
    btn.addEventListener("click", () => onSelect(item.key));
    groupEl.appendChild(btn);
  }
}

function syncPressed(groupEl, activeKey) {
  for (const btn of groupEl.querySelectorAll("button.filter-btn")) {
    btn.setAttribute("aria-pressed", btn.dataset.filter === activeKey ? "true" : "false");
  }
}

function setupToolbar(elements, rows, targets) {
  const { toolbarEl, searchInput, runtimeGroupEl, statusGroupEl, resultEl, toggleAllBtn, listEl } =
    elements;

  const statusCounts = { all: targets.length, passed: 0, failed: 0, infra_error: 0, incomplete: 0 };
  for (const t of targets) {
    const st = sanitizeStatus(t.aggregateStatus, VALID_AGGREGATE_STATUSES, "incomplete");
    statusCounts[st] += 1;
  }
  const runtimeCounts = countByRuntime(targets);

  const statusDefs = [
    { key: "all", label: "All", count: statusCounts.all },
    { key: "passed", label: "Passing", count: statusCounts.passed },
    { key: "failed", label: "Failing", count: statusCounts.failed, extraClass: "is-fail-pill" },
    { key: "infra_error", label: "Infra error", count: statusCounts.infra_error },
    { key: "incomplete", label: "Incomplete", count: statusCounts.incomplete },
  ].filter((item) => item.count > 0 || ["all", "passed", "failed"].includes(item.key));

  const runtimeDefs = [
    { key: "all", label: "All", count: runtimeCounts.all },
    { key: "js", label: "JS/TS", count: runtimeCounts.js },
    { key: "python", label: "Python", count: runtimeCounts.python },
  ];

  const state = parseFilterState(window.location.search);
  if (!statusDefs.some((item) => item.key === state.status)) {
    state.status = "all";
  }

  const syncUrl = () => {
    const next = `${window.location.pathname}${serializeFilterState(state)}${window.location.hash}`;
    if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      window.history.replaceState(null, "", next);
    }
  };

  const visibleRows = () => rows.map((r) => r.row).filter((row) => !row.hidden);

  const syncToggleLabel = () => {
    const shown = visibleRows();
    const allOpen = shown.length > 0 && shown.every((row) => row.open);
    toggleAllBtn.textContent = allOpen ? "Collapse all" : "Expand all";
    toggleAllBtn.disabled = shown.length === 0;
  };

  const apply = () => {
    syncPressed(runtimeGroupEl, state.runtime);
    syncPressed(statusGroupEl, state.status);
    let shown = 0;
    for (const { row, target } of rows) {
      const matches = matchesFilters(target, state);
      row.hidden = !matches;
      if (matches) shown += 1;
    }
    resultEl.textContent =
      shown === rows.length ? `${rows.length} SDKs` : `${shown} of ${rows.length} SDKs`;
    const existingEmpty = listEl.querySelector(".empty-filter");
    if (shown === 0) {
      if (!existingEmpty) {
        listEl.appendChild(el("div", "empty-filter", "No contracts match the current filters."));
      }
    } else if (existingEmpty) {
      existingEmpty.remove();
    }
    syncToggleLabel();
    syncUrl();
  };

  renderFilterButtons(runtimeGroupEl, "Runtime", runtimeDefs, state.runtime, (key) => {
    state.runtime = key;
    apply();
  });
  renderFilterButtons(statusGroupEl, "Status", statusDefs, state.status, (key) => {
    state.status = key;
    apply();
  });

  searchInput.value = state.query;
  searchInput.addEventListener("input", () => {
    state.query = searchInput.value;
    apply();
  });
  searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && searchInput.value !== "") {
      event.preventDefault();
      searchInput.value = "";
      state.query = "";
      apply();
    }
  });

  toggleAllBtn.addEventListener("click", () => {
    const shown = visibleRows();
    const shouldOpen = !shown.every((row) => row.open);
    for (const row of shown) {
      row.open = shouldOpen;
    }
    syncToggleLabel();
  });

  listEl.addEventListener("toggle", syncToggleLabel, true);
  apply();
  toolbarEl.hidden = false;

  return {
    clearFilters() {
      state.query = "";
      state.runtime = "all";
      state.status = "all";
      searchInput.value = "";
      apply();
    },
  };
}

function revealHashTarget(toolbarApi) {
  const targetId = parseTargetHash(window.location.hash);
  if (!targetId) return;
  const row = document.getElementById(`target-${targetId}`);
  if (!row) return;
  if (row.hidden && toolbarApi) {
    toolbarApi.clearFilters();
  }
  row.open = true;
  row.scrollIntoView({ block: "start" });
  row.querySelector("summary")?.focus({ preventScroll: true });
}

async function fetchOptionalHistory() {
  try {
    const res = await fetch("./history.json", { cache: "no-store" });
    if (!res.ok) return [];
    const data = await res.json();
    if (!data || data.schemaVersion !== 1 || !Array.isArray(data.days)) {
      return [];
    }
    return data.days.slice(-7);
  } catch {
    return [];
  }
}

async function boot() {
  const banner = document.getElementById("state-banner");
  const toolbar = document.getElementById("ledger-toolbar");
  const searchInput = document.getElementById("target-search");
  const runtimeGroup = document.getElementById("runtime-group");
  const statusGroup = document.getElementById("status-group");
  const filterResult = document.getElementById("filter-result");
  const toggleAllBtn = document.getElementById("toggle-all-btn");
  const list = document.getElementById("targets-list");
  const envStrip = document.getElementById("platform-env-strip");
  const lastRunEl = document.getElementById("last-run");
  const commitWrap = document.getElementById("commit-wrap");
  const commitLink = document.getElementById("commit-link");

  try {
    const [statusRes, historyDays] = await Promise.all([
      fetch("./status.json", { cache: "no-store" }),
      fetchOptionalHistory(),
    ]);

    if (!statusRes.ok) {
      throw new Error(`HTTP ${statusRes.status}`);
    }
    const rawStatus = await statusRes.json();
    const data = parseStatusDocument(rawStatus);

    lastRunEl.textContent = formatLocalTime(data.generatedAt);
    lastRunEl.dateTime = data.generatedAt || "";
    lastRunEl.title = data.generatedAt || "";

    if (typeof data.sourceCommit === "string" && /^[0-9a-f]{7,40}$/i.test(data.sourceCommit)) {
      commitLink.textContent = data.sourceCommit;
      commitLink.href = `${REPO_BASE}/commit/${encodeURIComponent(data.sourceCommit)}`;
      commitWrap.hidden = false;
    }

    renderPlatformEnvironments(envStrip, data.platforms);

    const setStat = (id, count) => {
      const node = document.getElementById(id);
      const val = Number(count ?? 0);
      node.textContent = String(val);
      node.classList.toggle("is-zero", val === 0);
    };
    setStat("count-pass", data.summary?.passed);
    setStat("count-fail", data.summary?.failed);
    const knownNode = document.getElementById("count-fail-known");
    const knownTargets = data.targets.filter(
      (t) => Array.isArray(t.knownIssues) && t.knownIssues.some((issue) => issue?.reproduced === true),
    ).length;
    if (knownNode) {
      knownNode.textContent = knownTargets > 0 ? `${knownTargets} known issue${knownTargets === 1 ? "" : "s"}` : "";
      knownNode.hidden = knownTargets === 0;
    }
    setStat("count-infra", data.summary?.infraErrors);
    setStat("count-incomplete", data.summary?.incomplete);

    const checksNode = document.getElementById("count-checks");
    const passedChecks = Number(data.summary?.platformPassed ?? 0);
    const totalChecks = Number(data.summary?.platformChecks ?? 0);
    checksNode.textContent = `${passedChecks}/${totalChecks}`;
    checksNode.classList.toggle("is-zero", totalChecks === 0);

    list.replaceChildren();
    if (data.targets.length === 0) {
      banner.textContent = "No quickstart contracts were recorded in this run.";
      banner.hidden = false;
      toolbar.hidden = true;
      list.hidden = true;
      return;
    }

    const historyByTarget = indexHistoryByTarget(historyDays);
    const rows = [];
    for (const target of data.targets) {
      const row = renderTargetRow(target, historyByTarget.get(target.id));
      rows.push({ row, target });
      list.appendChild(row);
    }

    const toolbarApi = setupToolbar(
      {
        toolbarEl: toolbar,
        searchInput,
        runtimeGroupEl: runtimeGroup,
        statusGroupEl: statusGroup,
        resultEl: filterResult,
        toggleAllBtn,
        listEl: list,
      },
      rows,
      data.targets,
    );

    if (data.legacyV1) {
      banner.textContent =
        "Showing a legacy schema v1 snapshot (Ubuntu only). Windows results will appear after the next scheduled run.";
      banner.classList.add("is-notice");
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }

    list.hidden = false;
    revealHashTarget(toolbarApi);
    window.addEventListener("hashchange", () => revealHashTarget(toolbarApi));
  } catch {
    banner.textContent = "Status data could not be loaded.";
    banner.classList.add("is-error");
    banner.hidden = false;
    toolbar.hidden = true;
    list.hidden = true;
  }
}

boot();
