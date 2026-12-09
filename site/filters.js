// Pure client-side filter helpers for the status ledger. No DOM access here so
// the logic can be unit tested under Node.

export const RUNTIME_FILTERS = ["all", "js", "python"];
export const STATUS_FILTERS = ["all", "passed", "failed", "infra_error", "incomplete"];

const PYTHON_COMMANDS = new Set(["python", "pip", "uv"]);
const JS_COMMANDS = new Set(["node", "npm"]);
const MAX_QUERY_LENGTH = 100;

/**
 * Infers a target's runtime from the commands its recorded steps ran. Targets
 * with no recorded steps (not run, infra error) fall back to the scope text,
 * where Python contracts start with "pip install" or "uv".
 */
export function detectRuntime(target) {
  const results = target && typeof target.results === "object" ? target.results : {};
  let sawJs = false;
  for (const platformId of Object.keys(results)) {
    const steps = Array.isArray(results[platformId]?.steps) ? results[platformId].steps : [];
    for (const step of steps) {
      const command = typeof step?.command === "string" ? step.command : "";
      if (PYTHON_COMMANDS.has(command)) return "python";
      if (JS_COMMANDS.has(command)) sawJs = true;
    }
  }
  if (sawJs) return "js";
  const scope = typeof target?.scope === "string" ? target.scope.trim().toLowerCase() : "";
  return /^(pip|uv)\b/.test(scope) ? "python" : "js";
}

/** Lowercases and splits a search query into at most 8 whitespace-separated tokens. */
export function tokenizeQuery(query) {
  if (typeof query !== "string") return [];
  return query
    .slice(0, MAX_QUERY_LENGTH)
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8);
}

/** True when every query token appears in the target's name, package, or id. */
export function matchesSearch(target, query) {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return true;
  const haystack = [target?.name, target?.package, target?.id]
    .filter((value) => typeof value === "string")
    .join(" ")
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function matchesRuntime(target, runtime) {
  if (!RUNTIME_FILTERS.includes(runtime) || runtime === "all") return true;
  return detectRuntime(target) === runtime;
}

export function matchesStatus(target, status) {
  if (!STATUS_FILTERS.includes(status) || status === "all") return true;
  return target?.aggregateStatus === status;
}

/** Combines search, runtime, and status filters. Unknown filter values match everything. */
export function matchesFilters(target, filters) {
  const f = filters && typeof filters === "object" ? filters : {};
  return (
    matchesSearch(target, f.query) &&
    matchesRuntime(target, f.runtime ?? "all") &&
    matchesStatus(target, f.status ?? "all")
  );
}

export function filterTargets(targets, filters) {
  return (Array.isArray(targets) ? targets : []).filter((target) => matchesFilters(target, filters));
}

/** Counts targets per runtime, for the runtime filter buttons. */
export function countByRuntime(targets) {
  const counts = { all: 0, js: 0, python: 0 };
  for (const target of Array.isArray(targets) ? targets : []) {
    counts.all += 1;
    counts[detectRuntime(target)] += 1;
  }
  return counts;
}

const DEFAULT_FILTER_STATE = Object.freeze({ query: "", runtime: "all", status: "all" });

/**
 * Reads filter state from a location.search string (?q=&runtime=&status=).
 * Unknown or malformed values fall back to the defaults.
 */
export function parseFilterState(search) {
  let params;
  try {
    params = new URLSearchParams(typeof search === "string" ? search : "");
  } catch {
    return { ...DEFAULT_FILTER_STATE };
  }
  const runtime = params.get("runtime");
  const status = params.get("status");
  return {
    query: (params.get("q") ?? "").slice(0, MAX_QUERY_LENGTH),
    runtime: RUNTIME_FILTERS.includes(runtime) ? runtime : "all",
    status: STATUS_FILTERS.includes(status) ? status : "all",
  };
}

/** Builds the search string for a filter state; empty when every filter is at its default. */
export function serializeFilterState(state) {
  const s = state && typeof state === "object" ? state : {};
  const params = new URLSearchParams();
  const query = typeof s.query === "string" ? s.query.trim().slice(0, MAX_QUERY_LENGTH) : "";
  if (query) params.set("q", query);
  if (RUNTIME_FILTERS.includes(s.runtime) && s.runtime !== "all") params.set("runtime", s.runtime);
  if (STATUS_FILTERS.includes(s.status) && s.status !== "all") params.set("status", s.status);
  const text = params.toString();
  return text ? `?${text}` : "";
}

const TARGET_HASH_REGEX = /^#target-([a-z0-9][a-z0-9_-]{0,63})$/;

/** Extracts a target id from a "#target-<id>" location hash, or null. */
export function parseTargetHash(hash) {
  const match = typeof hash === "string" ? TARGET_HASH_REGEX.exec(hash) : null;
  return match ? match[1] : null;
}
