import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

type FilterTarget = {
  id?: unknown;
  name?: unknown;
  package?: unknown;
  scope?: unknown;
  aggregateStatus?: unknown;
  results?: Record<string, { steps?: Array<{ command?: unknown }> } | undefined>;
};
type Filters = { query?: unknown; runtime?: unknown; status?: unknown };

type FiltersModule = {
  RUNTIME_FILTERS: string[];
  STATUS_FILTERS: string[];
  detectRuntime(target: FilterTarget): "js" | "python";
  tokenizeQuery(query: unknown): string[];
  matchesSearch(target: FilterTarget, query: unknown): boolean;
  matchesRuntime(target: FilterTarget, runtime: unknown): boolean;
  matchesStatus(target: FilterTarget, status: unknown): boolean;
  matchesFilters(target: FilterTarget, filters: Filters | undefined): boolean;
  filterTargets(targets: unknown, filters: Filters | undefined): FilterTarget[];
  countByRuntime(targets: unknown): { all: number; js: number; python: number };
  parseFilterState(search: unknown): { query: string; runtime: string; status: string };
  serializeFilterState(state: unknown): string;
  parseTargetHash(hash: unknown): string | null;
};

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// site/filters.js is a browser module with no type declarations; load it by URL.
const filtersUrl = pathToFileURL(path.join(REPO_ROOT, "site", "filters.js")).href;
const filters = (await import(filtersUrl)) as FiltersModule;

function target(
  id: string,
  name: string,
  pkg: string,
  status: string,
  commands: string[],
  scope = "install + import",
): FilterTarget {
  const steps = commands.map((command) => ({ command }));
  return {
    id,
    name,
    package: pkg,
    scope,
    aggregateStatus: status,
    results: { ubuntu: { steps }, windows: { steps } },
  };
}

const MCP = target("mcp-sdk", "MCP TypeScript SDK", "@modelcontextprotocol/sdk", "passed", ["npm", "npm", "node"]);
const COMPOSIO = target("composio-core", "Composio TypeScript SDK", "@composio/core", "failed", ["npm", "npm", "node"]);
const FASTMCP = target("fastmcp", "FastMCP (Python)", "fastmcp", "passed", ["pip", "pip", "python"], "pip install + FastMCP");
const DSPY = target("dspy", "DSPy (Python)", "dspy", "infra_error", ["pip"], "pip install + Predict");
const NOT_RUN_PY: FilterTarget = {
  id: "agno",
  name: "Agno (Python)",
  package: "agno",
  scope: "pip install + import + Agent and tool construction",
  aggregateStatus: "incomplete",
  results: { ubuntu: { steps: [] }, windows: { steps: [] } },
};
const ALL = [MCP, COMPOSIO, FASTMCP, DSPY, NOT_RUN_PY];

describe("site filter helpers", () => {
  it("detects runtime from recorded step commands", () => {
    assert.equal(filters.detectRuntime(MCP), "js");
    assert.equal(filters.detectRuntime(FASTMCP), "python");
    // A Python command on any platform wins over npm/node.
    assert.equal(
      filters.detectRuntime({
        results: { ubuntu: { steps: [{ command: "node" }] }, windows: { steps: [{ command: "uv" }] } },
      }),
      "python",
    );
  });

  it("falls back to scope text when no steps were recorded", () => {
    assert.equal(filters.detectRuntime(NOT_RUN_PY), "python");
    assert.equal(filters.detectRuntime({ scope: "uv sync + import", results: {} }), "python");
    assert.equal(filters.detectRuntime({ scope: "install + import", results: {} }), "js");
    assert.equal(filters.detectRuntime({ scope: "pipeline install" }), "js");
    assert.equal(filters.detectRuntime({}), "js");
  });

  it("tokenizes queries case-insensitively and bounds their size", () => {
    assert.deepEqual(filters.tokenizeQuery("  MCP   Sdk "), ["mcp", "sdk"]);
    assert.deepEqual(filters.tokenizeQuery(""), []);
    assert.deepEqual(filters.tokenizeQuery(42), []);
    assert.ok(filters.tokenizeQuery("a ".repeat(50)).length <= 8);
    assert.ok(filters.tokenizeQuery("x".repeat(500)).join("").length <= 100);
  });

  it("matches search tokens against name, package, and id", () => {
    assert.ok(filters.matchesSearch(MCP, "mcp"));
    assert.ok(filters.matchesSearch(MCP, "@modelcontextprotocol"));
    assert.ok(filters.matchesSearch(COMPOSIO, "composio-core"));
    assert.ok(filters.matchesSearch(COMPOSIO, "COMPOSIO typescript"));
    assert.ok(!filters.matchesSearch(COMPOSIO, "composio python"));
    assert.ok(filters.matchesSearch(MCP, "   "));
    // Scope text is not searched.
    assert.ok(!filters.matchesSearch(FASTMCP, "install"));
  });

  it("filters by runtime and status, ignoring unknown values", () => {
    assert.ok(filters.matchesRuntime(MCP, "js"));
    assert.ok(!filters.matchesRuntime(MCP, "python"));
    assert.ok(filters.matchesRuntime(MCP, "all"));
    assert.ok(filters.matchesRuntime(MCP, "rust"));
    assert.ok(filters.matchesStatus(COMPOSIO, "failed"));
    assert.ok(!filters.matchesStatus(COMPOSIO, "passed"));
    assert.ok(filters.matchesStatus(COMPOSIO, "bogus"));
    assert.deepEqual(filters.RUNTIME_FILTERS, ["all", "js", "python"]);
    assert.ok(filters.STATUS_FILTERS.includes("passed") && filters.STATUS_FILTERS.includes("failed"));
  });

  it("combines search, runtime, and status filters", () => {
    const ids = (f: Filters | undefined) => filters.filterTargets(ALL, f).map((t) => t.id);
    assert.deepEqual(ids(undefined), ["mcp-sdk", "composio-core", "fastmcp", "dspy", "agno"]);
    assert.deepEqual(ids({ runtime: "python" }), ["fastmcp", "dspy", "agno"]);
    assert.deepEqual(ids({ runtime: "js", status: "passed" }), ["mcp-sdk"]);
    assert.deepEqual(ids({ status: "failed" }), ["composio-core"]);
    assert.deepEqual(ids({ query: "mcp", runtime: "python" }), ["fastmcp"]);
    assert.deepEqual(ids({ query: "mcp", status: "failed" }), []);
    assert.deepEqual(filters.filterTargets(null, {}), []);
  });

  it("counts targets per runtime", () => {
    assert.deepEqual(filters.countByRuntime(ALL), { all: 5, js: 2, python: 3 });
    assert.deepEqual(filters.countByRuntime(undefined), { all: 0, js: 0, python: 0 });
  });
});

describe("site filter URL state", () => {
  it("round-trips filter state through the query string", () => {
    const state = { query: "mcp sdk", runtime: "python", status: "failed" };
    const search = filters.serializeFilterState(state);
    assert.equal(search, "?q=mcp+sdk&runtime=python&status=failed");
    assert.deepEqual(filters.parseFilterState(search), state);
  });

  it("leaves default filters out of the URL", () => {
    assert.equal(filters.serializeFilterState({ query: "  ", runtime: "all", status: "all" }), "");
    assert.equal(filters.serializeFilterState(undefined), "");
    assert.equal(filters.serializeFilterState({ runtime: "js" }), "?runtime=js");
  });

  it("falls back to defaults for unknown or malformed values", () => {
    assert.deepEqual(filters.parseFilterState("?runtime=rust&status=<b>&q="), {
      query: "",
      runtime: "all",
      status: "all",
    });
    assert.deepEqual(filters.parseFilterState(undefined), { query: "", runtime: "all", status: "all" });
    assert.equal(filters.parseFilterState(`?q=${"x".repeat(500)}`).query.length, 100);
    assert.equal(filters.serializeFilterState({ runtime: "rust", status: "bogus" }), "");
  });

  it("reads a target id only from a well-formed #target- hash", () => {
    assert.equal(filters.parseTargetHash("#target-cursor-agent-sdk"), "cursor-agent-sdk");
    assert.equal(filters.parseTargetHash("#target-"), null);
    assert.equal(filters.parseTargetHash("#target-Bad_Case"), null);
    assert.equal(filters.parseTargetHash("#target-a\"onmouseover=\"x"), null);
    assert.equal(filters.parseTargetHash("#main-content"), null);
    assert.equal(filters.parseTargetHash(null), null);
  });
});
