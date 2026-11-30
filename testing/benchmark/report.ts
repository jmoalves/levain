#!/usr/bin/env -S deno run --no-config --allow-read --allow-write
/**
 * testing/benchmark/report.ts
 *
 * Aggregates Levain CLI benchmark snapshots into:
 *   1. Versioned, suite-scoped history store (`benchmarks/history.json` on `gh-pages`)
 *   2. Release-notes Markdown snapshot (`### Performance Snapshot (windows-latest · levain-bench-1.0)`)
 *   3. Self-contained, zero-CDN interactive SVG dashboard (`benchmarks/index.html`)
 *      with descending Release History table, chronological SVG charts, v1.x+ zoom
 *      toggle, keyboard/hover column tooltips, and suite/runner filters.
 *
 * Zero external dependencies so it runs directly inside GitHub Actions jobs.
 */

import { BENCHMARK_SUITE_ID } from "./suite.ts";
import {
  type BenchmarkHistory,
  type BenchmarkSnapshot,
  type BuildMode,
  compareSemver,
  formatBytes,
  formatBytesDelta,
  formatDurationMs,
  formatSpeedup,
  formatUtcTimestamp,
} from "./types.ts";

export const DEFAULT_DASHBOARD_URL = "https://jmoalves.github.io/levain/benchmarks/";
export const DEFAULT_REPO_URL = "https://github.com/jmoalves/levain";

export interface ReportCliOptions {
  historyFile?: string;
  addFiles: string[];
  writeHistory?: string;
  writeHtml?: string;
  writeRedirectHtml?: string;
  writeReleaseMd?: string;
  targetVersion?: string;
  baselineVersion?: string;
  suite: string;
  runner: string;
  dashboardUrl: string;
  repoUrl: string;
}

export function createEmptyHistory(nowIso = new Date().toISOString()): BenchmarkHistory {
  return {
    schemaVersion: 1,
    updatedAt: nowIso,
    entries: [],
  };
}

function buildModeOrder(mode: BuildMode): number {
  return mode === "compile" ? 0 : 1;
}

function suiteOf(entry: BenchmarkSnapshot): string {
  return entry.suite || BENCHMARK_SUITE_ID;
}

/** Chronological ascending sort (used for history storage and left-to-right time-series charts). */
export function sortHistoryEntries(entries: BenchmarkSnapshot[]): BenchmarkSnapshot[] {
  return [...entries].sort((a, b) => {
    const suiteCmp = suiteOf(a).localeCompare(suiteOf(b));
    if (suiteCmp !== 0) return suiteCmp;
    const verCmp = compareSemver(a.version, b.version);
    if (verCmp !== 0) return verCmp;
    const modeCmp = buildModeOrder(a.buildMode) - buildModeOrder(b.buildMode);
    if (modeCmp !== 0) return modeCmp;
    return a.runner.localeCompare(b.runner);
  });
}

/** Descending SemVer sort keeping `compile` before `bundle` within each version (used for the Release History table). */
export function sortHistoryEntriesDesc(entries: BenchmarkSnapshot[]): BenchmarkSnapshot[] {
  return [...entries].sort((a, b) => {
    const suiteCmp = suiteOf(a).localeCompare(suiteOf(b));
    if (suiteCmp !== 0) return suiteCmp;
    const verCmp = compareSemver(b.version, a.version);
    if (verCmp !== 0) return verCmp;
    const modeCmp = buildModeOrder(a.buildMode) - buildModeOrder(b.buildMode);
    if (modeCmp !== 0) return modeCmp;
    return a.runner.localeCompare(b.runner);
  });
}

export function upsertHistoryEntry(
  history: BenchmarkHistory,
  entry: BenchmarkSnapshot,
  nowIso = entry.recordedAt,
): BenchmarkHistory {
  const normalized: BenchmarkSnapshot = {
    ...entry,
    suite: suiteOf(entry),
  };
  const filtered = history.entries.filter(
    (e) =>
      !(
        suiteOf(e) === normalized.suite &&
        e.version === normalized.version &&
        e.buildMode === normalized.buildMode &&
        e.runner === normalized.runner
      ),
  );
  filtered.push(normalized);
  return {
    schemaVersion: 1,
    updatedAt: nowIso,
    entries: sortHistoryEntries(filtered),
  };
}

export function findEntry(
  history: BenchmarkHistory,
  version: string,
  buildMode: BuildMode,
  suite = BENCHMARK_SUITE_ID,
  runner?: string,
): BenchmarkSnapshot | undefined {
  const cleanVer = version.trim().replace(/^v/i, "");
  return history.entries.find(
    (e) =>
      suiteOf(e) === suite &&
      e.version === cleanVer &&
      e.buildMode === buildMode &&
      (!runner || e.runner === runner),
  );
}

export function selectBaselineEntry(
  history: BenchmarkHistory,
  targetVersion: string,
  suite = BENCHMARK_SUITE_ID,
  explicitBaseline?: string,
  runner?: string,
): BenchmarkSnapshot | undefined {
  const cleanTarget = targetVersion.trim().replace(/^v/i, "");
  if (explicitBaseline) {
    const cleanBase = explicitBaseline.trim().replace(/^v/i, "");
    if (cleanBase === cleanTarget) return undefined;
    return findEntry(history, cleanBase, "compile", suite, runner) ??
      findEntry(history, cleanBase, "bundle", suite, runner);
  }

  // Prefer the v0.93.1 milestone baseline within the SAME suite so v0 -> v1 gains stay visible,
  // otherwise fall back to the immediately preceding compiled release in the same suite.
  const v0Baseline = findEntry(history, "0.93.1", "compile", suite, runner);
  if (v0Baseline && v0Baseline.version !== cleanTarget) {
    return v0Baseline;
  }

  const older = history.entries.filter(
    (e) =>
      suiteOf(e) === suite &&
      e.buildMode === "compile" &&
      (!runner || e.runner === runner) &&
      compareSemver(e.version, cleanTarget) < 0,
  );
  return older.length > 0 ? older[older.length - 1] : undefined;
}

function getMetric(snapshot: BenchmarkSnapshot | undefined, metricId: string) {
  if (!snapshot) return undefined;
  return snapshot.metrics.find((m) => m.id === metricId);
}

function getMetricMedian(snapshot: BenchmarkSnapshot | undefined, metricId: string): number | null {
  const found = getMetric(snapshot, metricId);
  return found && found.supported ? found.medianMs : null;
}

const RELEASE_METRIC_LABELS: Record<string, string> = {
  startup: "Startup (`levain`)",
  catalog_list: "Catalog scan (`levain list`)",
  info_pkg: "Package info (`levain info`)",
  explain_pkg: "Playbook (`levain explain`, 5-pkg stack)",
  info_json: "JSON query (`levain info --json`)",
  activate_cmd: "Shell activate (`levain activate`)",
};

export function renderReleasePerformanceMarkdown(options: {
  compile?: BenchmarkSnapshot;
  bundle?: BenchmarkSnapshot;
  baseline?: BenchmarkSnapshot;
  dashboardUrl?: string;
}): string {
  const { compile, bundle, baseline, dashboardUrl = DEFAULT_DASHBOARD_URL } = options;
  const primary = compile ?? bundle;
  if (!primary) {
    throw new Error("At least one benchmark snapshot (compile or bundle) is required.");
  }

  const suite = suiteOf(primary);
  const runner = primary.runner;
  const version = primary.version;
  const catalogPackages = primary.catalogPackages;
  const iterations = primary.iterations;
  const warmup = primary.warmup;

  // Guard against ever comparing incompatible benchmark suites
  const safeBaseline = baseline && suiteOf(baseline) === suite ? baseline : undefined;

  const metricOrder: Array<{ id: string; label: string }> = [];
  const seen = new Set<string>();
  for (const snap of [compile, bundle, safeBaseline]) {
    if (!snap) continue;
    for (const metric of snap.metrics) {
      if (!seen.has(metric.id)) {
        seen.add(metric.id);
        metricOrder.push({ id: metric.id, label: RELEASE_METRIC_LABELS[metric.id] ?? metric.label });
      }
    }
  }

  const lines: string[] = [
    `### Performance Snapshot (\`${runner}\` · \`${suite}\`)`,
    "",
    `> Frozen benchmark suite **\`${suite}\`** (**${catalogPackages} fixed recipes**), warm-up (${warmup}) + median of **${iterations} runs**, zero network I/O.`,
  ];
  if (dashboardUrl) {
    lines.push(`> 📈 Historical trend across releases: [Levain Benchmarks Dashboard](${dashboardUrl})`);
  }
  lines.push("");

  const headers: string[] = ["Benchmark"];
  const aligns: string[] = [":---"];
  if (safeBaseline) {
    headers.push(`\`v${safeBaseline.version}\` (\`${safeBaseline.buildMode}\`)`);
    aligns.push("---:");
  }
  if (compile) {
    headers.push(`\`v${version}\` (\`compile\`, default)`);
    aligns.push("---:");
  }
  if (bundle) {
    headers.push(`\`v${version}\` (\`bundle\`, fallback)`);
    aligns.push("---:");
  }
  if (safeBaseline && compile) {
    headers.push(`\`compile\` vs \`v${safeBaseline.version}\``);
    aligns.push(":---:");
  }

  lines.push(`| ${headers.join(" | ")} |`);
  lines.push(`| ${aligns.join(" | ")} |`);

  for (const { id, label } of metricOrder) {
    const baseMetric = getMetric(safeBaseline, id);
    const compileMetric = getMetric(compile, id);
    const baseMs = baseMetric && baseMetric.supported ? baseMetric.medianMs : null;
    const compileMs = compileMetric && compileMetric.supported ? compileMetric.medianMs : null;
    const bundleMs = getMetricMedian(bundle, id);
    const isNewInV1 = Boolean(baseMetric && !baseMetric.supported && compileMetric?.supported);

    const row: string[] = [label];
    if (safeBaseline) row.push(isNewInV1 ? "N/A" : formatDurationMs(baseMs));
    if (compile) row.push(`**${formatDurationMs(compileMs)}**`);
    if (bundle) row.push(formatDurationMs(bundleMs));
    if (safeBaseline && compile) row.push(isNewInV1 ? "New in v1" : formatSpeedup(baseMs, compileMs));
    lines.push(`| ${row.join(" | ")} |`);
  }

  const runtimeRow: string[] = ["Runtime binary size"];
  if (safeBaseline) runtimeRow.push(formatBytes(safeBaseline.artifacts.runtimeBytes));
  if (compile) runtimeRow.push(`**${formatBytes(compile.artifacts.runtimeBytes)}**`);
  if (bundle) runtimeRow.push(formatBytes(bundle.artifacts.runtimeBytes));
  if (safeBaseline && compile) {
    runtimeRow.push(formatBytesDelta(safeBaseline.artifacts.runtimeBytes, compile.artifacts.runtimeBytes));
  }
  lines.push(`| ${runtimeRow.join(" | ")} |`);

  if (
    safeBaseline?.artifacts.releaseZipBytes !== undefined ||
    compile?.artifacts.releaseZipBytes !== undefined ||
    bundle?.artifacts.releaseZipBytes !== undefined
  ) {
    const zipRow: string[] = ["Release `.zip` size"];
    if (safeBaseline) zipRow.push(formatBytes(safeBaseline.artifacts.releaseZipBytes));
    if (compile) zipRow.push(`**${formatBytes(compile.artifacts.releaseZipBytes)}**`);
    if (bundle) zipRow.push(formatBytes(bundle.artifacts.releaseZipBytes));
    if (safeBaseline && compile) {
      zipRow.push(formatBytesDelta(safeBaseline.artifacts.releaseZipBytes, compile.artifacts.releaseZipBytes));
    }
    lines.push(`| ${zipRow.join(" | ")} |`);
  }

  return lines.join("\n");
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeJsonForHtmlScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export function renderRedirectHtml(targetPath = "./benchmarks/"): string {
  const safeTarget = escapeHtml(targetPath);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="refresh" content="0; url=${safeTarget}">
  <title>Levain Benchmarks</title>
</head>
<body>
  <p>Redirecting to <a href="${safeTarget}">Levain Benchmarks Dashboard</a>...</p>
</body>
</html>
`;
}

export function renderDashboardHtml(
  history: BenchmarkHistory,
  repoUrl = DEFAULT_REPO_URL,
): string {
  const sortedAsc = sortHistoryEntries(history.entries);
  const sortedDesc = sortHistoryEntriesDesc(history.entries);
  const suites = [...new Set(sortedAsc.map(suiteOf))];
  const activeSuite = suites.length > 0 ? suites[suites.length - 1] : BENCHMARK_SUITE_ID;
  const activeEntries = sortedAsc.filter((e) => suiteOf(e) === activeSuite);
  const versions = [...new Set(activeEntries.map((e) => e.version))];
  const latestVersion = versions.length > 0 ? versions[versions.length - 1] : undefined;
  const latestCompile = latestVersion ? findEntry(history, latestVersion, "compile", activeSuite) : undefined;
  const latestBundle = latestVersion ? findEntry(history, latestVersion, "bundle", activeSuite) : undefined;
  const latestPrimary = latestCompile ?? latestBundle;
  const baseline = latestVersion ? selectBaselineEntry(history, latestVersion, activeSuite) : undefined;

  const latestListMs = getMetricMedian(latestPrimary, "catalog_list");
  const baseListMs = getMetricMedian(baseline, "catalog_list");
  const latestStartupMs = getMetricMedian(latestPrimary, "startup");
  const listSpeedup = formatSpeedup(baseListMs, latestListMs);
  const iterationsLabel = latestPrimary?.iterations ?? 5;
  const recipesLabel = latestPrimary?.catalogPackages ?? 300;
  const primaryModeLabel = latestPrimary?.buildMode ?? "compile";
  const latestRuntimeSize = formatBytes(latestPrimary?.artifacts.runtimeBytes);
  const latestZipNote = latestPrimary?.artifacts.releaseZipBytes !== undefined
    ? `zip: ${formatBytes(latestPrimary.artifacts.releaseZipBytes)}`
    : "Single executable";
  const runtimeNote = latestBundle && latestCompile
    ? `bundle: ${formatBytes(latestBundle.artifacts.runtimeBytes)} · ${latestZipNote}`
    : latestZipNote;

  const safeRepoUrl = escapeHtml(repoUrl);
  const safeUpdatedIso = escapeHtml(history.updatedAt);
  const safeUpdatedHuman = escapeHtml(formatUtcTimestamp(history.updatedAt));
  const embeddedHistoryJson = safeJsonForHtmlScript({
    ...history,
    entries: sortedAsc,
  });

  const suiteOptionsHtml = (suites.length > 0 ? suites : [BENCHMARK_SUITE_ID]).map((s) => {
    const selected = s === activeSuite ? " selected" : "";
    return `<option value="${escapeHtml(s)}"${selected}>${escapeHtml(s)}</option>`;
  }).join("");

  const latestBySuite = new Map<string, string>();
  for (const entry of sortedAsc) {
    latestBySuite.set(suiteOf(entry), entry.version);
  }

  const tableRows = sortedDesc.map((entry) => {
    const suite = suiteOf(entry);
    const isLatest = latestBySuite.get(suite) === entry.version;
    const startup = formatDurationMs(getMetricMedian(entry, "startup"));
    const list = formatDurationMs(getMetricMedian(entry, "catalog_list"));
    const info = formatDurationMs(getMetricMedian(entry, "info_pkg"));
    const explain = formatDurationMs(getMetricMedian(entry, "explain_pkg"));
    const infoJson = formatDurationMs(getMetricMedian(entry, "info_json"));
    const activate = formatDurationMs(getMetricMedian(entry, "activate_cmd"));
    const runtimeSize = formatBytes(entry.artifacts.runtimeBytes);
    const zipSize = formatBytes(entry.artifacts.releaseZipBytes);
    const verLink = `${safeRepoUrl}/releases/tag/v${encodeURIComponent(entry.version)}`;
    const badgeClass = entry.buildMode === "compile" ? "badge-compile" : "badge-bundle";
    const latestPill = isLatest ? ' <span class="badge badge-latest">latest</span>' : "";

    return `<tr data-suite="${escapeHtml(suite)}" data-runner="${escapeHtml(entry.runner)}">
      <td><a href="${verLink}" target="_blank" rel="noopener">v${escapeHtml(entry.version)}</a>${latestPill}</td>
      <td><span class="badge ${badgeClass}">${escapeHtml(entry.buildMode)}</span></td>
      <td>${escapeHtml(entry.runner)}</td>
      <td class="num">${escapeHtml(startup)}</td>
      <td class="num"><strong>${escapeHtml(list)}</strong></td>
      <td class="num">${escapeHtml(info)}</td>
      <td class="num">${escapeHtml(explain)}</td>
      <td class="num">${escapeHtml(infoJson)}</td>
      <td class="num">${escapeHtml(activate)}</td>
      <td class="num">${escapeHtml(runtimeSize)}</td>
      <td class="num">${escapeHtml(zipSize)}</td>
    </tr>`;
  }).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Levain CLI Benchmarks</title>
  <style>
    :root {
      --bg: #f8fafc;
      --card: #ffffff;
      --row-hover: #f1f5f9;
      --text: #0f172a;
      --muted: #475569;
      --border: #e2e8f0;
      --compile: #1d4ed8;
      --bundle: #047857;
      --latest: #6d28d9;
      --good: #047857;
      --warn: #b45309;
      --grid: #e2e8f0;
      --tooltip-bg: #0f172a;
      --tooltip-text: #f8fafc;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b1120;
        --card: #111827;
        --row-hover: #1e293b;
        --text: #f1f5f9;
        --muted: #94a3b8;
        --border: #1e293b;
        --compile: #60a5fa;
        --bundle: #34d399;
        --latest: #c4b5fd;
        --good: #34d399;
        --warn: #fbbf24;
        --grid: #1e293b;
        --tooltip-bg: #f8fafc;
        --tooltip-text: #0f172a;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .container { max-width: 1220px; margin: 0 auto; padding: 2rem 1.25rem 3rem; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 1rem; margin-bottom: 1.5rem; }
    h1 { margin: 0; font-size: 1.8rem; }
    .subtitle { color: var(--muted); margin: 0.3rem 0 0; font-size: 0.95rem; }
    .header-links { display: flex; gap: 1rem; font-size: 0.9rem; align-items: center; }
    a { color: var(--compile); text-decoration: none; }
    a:hover { text-decoration: underline; }
    a:focus-visible, select:focus-visible, button:focus-visible, [tabindex="0"]:focus-visible {
      outline: 2px solid var(--compile);
      outline-offset: 2px;
      border-radius: 4px;
    }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 1rem; margin-bottom: 1.5rem; }
    .kpi {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1rem 1.15rem;
    }
    .kpi-label { font-size: 0.78rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-value { font-size: 1.55rem; font-weight: 700; margin-top: 0.25rem; font-variant-numeric: tabular-nums; }
    .kpi-note { font-size: 0.82rem; color: var(--muted); margin-top: 0.2rem; }
    .controls { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 1rem; margin-bottom: 1.25rem; }
    .control-group { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; font-size: 0.88rem; }
    select {
      background: var(--card);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.35rem 0.65rem;
      font-size: 0.88rem;
    }
    .segmented {
      display: inline-flex;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 2px;
    }
    .segmented button {
      background: transparent;
      color: var(--muted);
      border: 0;
      padding: 0.3rem 0.65rem;
      border-radius: 6px;
      font-size: 0.82rem;
      font-weight: 600;
      cursor: pointer;
    }
    .segmented button[aria-pressed="true"] {
      background: color-mix(in srgb, var(--compile) 15%, transparent);
      color: var(--compile);
    }
    .legend { display: flex; flex-wrap: wrap; gap: 1.15rem; align-items: center; font-size: 0.86rem; }
    .legend-item { display: inline-flex; align-items: center; gap: 0.4rem; }
    .swatch { display: inline-block; width: 22px; height: 10px; vertical-align: middle; }
    .charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(340px, 100%), 1fr)); gap: 1rem; margin-bottom: 2rem; }
    .chart-card {
      position: relative;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1rem 1.1rem;
    }
    .chart-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 0.5rem; margin-bottom: 0.2rem; }
    .chart-title { font-weight: 600; font-size: 0.96rem; margin: 0; }
    .chart-sub { color: var(--muted); font-size: 0.78rem; margin: 0 0 0.45rem; }
    .chart-summary {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.45rem;
      font-size: 0.8rem;
      font-variant-numeric: tabular-nums;
      margin: 0 0 0.5rem;
    }
    .delta-pill {
      display: inline-block;
      padding: 0.08rem 0.45rem;
      border-radius: 999px;
      font-size: 0.73rem;
      font-weight: 600;
    }
    .delta-good { background: color-mix(in srgb, var(--good) 14%, transparent); color: var(--good); }
    .delta-warn { background: color-mix(in srgb, var(--warn) 16%, transparent); color: var(--warn); }
    .chart-card svg { width: 100%; height: auto; display: block; overflow: visible; }
    .chart-tooltip {
      position: absolute;
      pointer-events: none;
      background: var(--tooltip-bg);
      color: var(--tooltip-text);
      border-radius: 8px;
      padding: 0.45rem 0.65rem;
      font-size: 0.78rem;
      line-height: 1.4;
      font-variant-numeric: tabular-nums;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.22);
      z-index: 10;
      display: none;
      white-space: nowrap;
    }
    .table-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1rem 1.15rem;
      overflow-x: auto;
    }
    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    th, td { text-align: left; padding: 0.55rem 0.65rem; border-bottom: 1px solid var(--border); white-space: nowrap; }
    th { color: var(--muted); font-weight: 600; font-size: 0.76rem; text-transform: uppercase; letter-spacing: 0.03em; }
    th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; }
    tbody tr:hover { background: var(--row-hover); }
    .badge {
      display: inline-block;
      padding: 0.12rem 0.5rem;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 600;
    }
    .badge-compile { background: color-mix(in srgb, var(--compile) 14%, transparent); color: var(--compile); }
    .badge-bundle { background: color-mix(in srgb, var(--bundle) 14%, transparent); color: var(--bundle); }
    .badge-latest { background: color-mix(in srgb, var(--latest) 14%, transparent); color: var(--latest); margin-left: 0.35rem; font-size: 0.7rem; }
    footer { margin-top: 1.5rem; color: var(--muted); font-size: 0.82rem; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 0.5rem; }
    [hidden] { display: none !important; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>Levain CLI Benchmarks</h1>
        <p class="subtitle" id="page-subtitle">Reproducible local Windows benchmarks against frozen synthetic suites (median of ${iterationsLabel} runs, zero network I/O) — lower is better.</p>
      </div>
      <div class="header-links">
        <a href="${safeRepoUrl}" target="_blank" rel="noopener">Repository</a>
        <a href="${safeRepoUrl}/releases" target="_blank" rel="noopener">Releases</a>
        <a href="./history.json">Raw history.json</a>
      </div>
    </header>

    <section class="kpis">
      <div class="kpi">
        <div class="kpi-label">Active Suite</div>
        <div class="kpi-value" id="kpi-suite">${escapeHtml(activeSuite)}</div>
        <div class="kpi-note" id="kpi-suite-note">${versions.length} release(s) · ${recipesLabel} fixed recipes</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Catalog Scan (list)</div>
        <div class="kpi-value" id="kpi-list">${escapeHtml(formatDurationMs(latestListMs))}</div>
        <div class="kpi-note" id="kpi-list-note">${baseline ? `${escapeHtml(listSpeedup)} vs v${escapeHtml(baseline.version)}` : `Frozen ${recipesLabel}-recipe corpus`}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">CLI Startup</div>
        <div class="kpi-value" id="kpi-startup">${escapeHtml(formatDurationMs(latestStartupMs))}</div>
        <div class="kpi-note" id="kpi-startup-note">Latest v${escapeHtml(latestVersion ?? "—")} (${escapeHtml(primaryModeLabel)})</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Runtime &amp; Download Size</div>
        <div class="kpi-value" id="kpi-size">${escapeHtml(latestRuntimeSize)}</div>
        <div class="kpi-note" id="kpi-size-note">${escapeHtml(runtimeNote)}</div>
      </div>
    </section>

    <div class="controls">
      <div class="legend">
        <span class="legend-item">
          <svg class="swatch" viewBox="0 0 22 10" aria-hidden="true">
            <line x1="1" y1="5" x2="21" y2="5" stroke="var(--compile)" stroke-width="2.4" />
            <circle cx="11" cy="5" r="3.4" fill="var(--compile)" />
          </svg>
          <code>compile</code> (levain.exe — default)
        </span>
        <span class="legend-item">
          <svg class="swatch" viewBox="0 0 22 10" aria-hidden="true">
            <line x1="1" y1="5" x2="21" y2="5" stroke="var(--bundle)" stroke-width="2.2" stroke-dasharray="4 2.5" />
            <rect x="8" y="2" width="6" height="6" fill="var(--bundle)" />
          </svg>
          <code>bundle</code> (deno.exe + bundle — <code>$levainBundle</code> fallback)
        </span>
      </div>
      <div class="control-group">
        <div class="segmented" id="range-toggle" role="group" aria-label="Chart version range" hidden>
          <button type="button" data-range="all" aria-pressed="true">All releases</button>
          <button type="button" data-range="v1" aria-pressed="false">v1.x+ only</button>
        </div>
        <label id="runner-picker" hidden>
          <strong>Runner:</strong>
          <select id="runner-select"></select>
        </label>
        <label for="suite-select"><strong>Suite:</strong></label>
        <select id="suite-select">${suiteOptionsHtml}</select>
      </div>
    </div>

    <section id="charts" class="charts" aria-label="Benchmark Trend Charts"></section>

    <section class="table-card">
      <h2 id="history-heading" style="margin: 0 0 0.75rem; font-size: 1.05rem;">Release History — <code>${escapeHtml(activeSuite)}</code></h2>
      <table>
        <thead>
          <tr>
            <th scope="col">Version</th>
            <th scope="col">Mode</th>
            <th scope="col">Runner</th>
            <th scope="col" class="num">Startup</th>
            <th scope="col" class="num">Catalog list</th>
            <th scope="col" class="num">Info</th>
            <th scope="col" class="num">Explain</th>
            <th scope="col" class="num">Info JSON</th>
            <th scope="col" class="num">Activate</th>
            <th scope="col" class="num">Runtime</th>
            <th scope="col" class="num">Release .zip</th>
          </tr>
        </thead>
        <tbody id="history-tbody">
          ${tableRows}
        </tbody>
      </table>
    </section>

    <footer>
      <span>Last updated: <time datetime="${safeUpdatedIso}">${safeUpdatedHuman}</time></span>
      <span>Results are only comparable within the same benchmark suite version (active: <code id="footer-suite">${escapeHtml(activeSuite)}</code>).</span>
    </footer>
  </div>

  <script id="benchmark-history-data" type="application/json">${embeddedHistoryJson}</script>
  <script>
    (function () {
      const dataEl = document.getElementById("benchmark-history-data");
      const history = JSON.parse(dataEl.textContent || '{"entries":[]}');
      const allEntries = history.entries || [];
      const chartsHost = document.getElementById("charts");
      const suiteSelect = document.getElementById("suite-select");
      const runnerPicker = document.getElementById("runner-picker");
      const runnerSelect = document.getElementById("runner-select");
      const rangeToggle = document.getElementById("range-toggle");
      const rangeButtons = Array.from(rangeToggle.querySelectorAll("button[data-range]"));
      const historyHeading = document.getElementById("history-heading");
      const footerSuite = document.getElementById("footer-suite");
      const pageSubtitle = document.getElementById("page-subtitle");

      let activeRange = "all";

      const chartDefs = [
        { id: "catalog_list", title: "Catalog Scan (levain list)", subtitle: "Full frozen recipe corpus crawl + YAML parsing · lower is better" },
        { id: "startup", title: "CLI Startup (levain)", subtitle: "Launcher + runtime bootstrap overhead · lower is better" },
        { id: "info_pkg", title: "Package Info (levain info)", subtitle: "Single package metadata lookup · lower is better" },
        { id: "explain_pkg", title: "Playbook Resolution (levain explain)", subtitle: "5-package dependency graph + action expansion · lower is better" },
        { id: "info_json", title: "JSON Query (levain info --json)", subtitle: "Structured output for external integrations (v1+) · lower is better" },
        { id: "activate_cmd", title: "Shell Activation (levain activate)", subtitle: "Environment export latency (v1+) · lower is better" },
      ];

      function fmtMs(v) {
        if (v == null || !Number.isFinite(v)) return "N/A";
        return v >= 1000 ? (v / 1000).toFixed(2) + " s" : Math.round(v) + " ms";
      }

      function fmtBytes(b) {
        if (b == null || !Number.isFinite(b) || b < 0) return "—";
        if (b >= 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + " MB";
        if (b >= 1024) return (b / 1024).toFixed(1) + " KB";
        return Math.round(b) + " B";
      }

      function fmtSpeedup(baseMs, currMs) {
        if (baseMs == null || currMs == null || baseMs <= 0 || currMs <= 0) return null;
        const ratio = baseMs / currMs;
        if (ratio >= 1.05) return { text: ratio.toFixed(1) + "× faster", kind: "good" };
        if (ratio <= 0.95) return { text: (currMs / baseMs).toFixed(1) + "× slower", kind: "warn" };
        return { text: "~same", kind: "good" };
      }

      function niceCeiling(maxVal) {
        if (!Number.isFinite(maxVal) || maxVal <= 0) return 100;
        const raw = maxVal * 1.15;
        const stepChoices = [10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000];
        const targetStep = raw / 4;
        const step = stepChoices.find((s) => s >= targetStep) || Math.ceil(targetStep / 1000) * 1000;
        return step * 4;
      }

      function isV1(ver) {
        const m = String(ver).match(/^(\d+)\./);
        return m ? Number(m[1]) >= 1 : true;
      }

      function getMetric(entries, version, mode, metricId) {
        const entry = entries.find((e) => e.version === version && e.buildMode === mode);
        if (!entry) return null;
        const m = (entry.metrics || []).find((x) => x.id === metricId);
        return m && m.supported ? m : null;
      }

      function syncRunnerOptions(suiteEntries) {
        const runners = Array.from(new Set(suiteEntries.map((e) => e.runner)));
        const prev = runnerSelect.value;
        runnerSelect.textContent = "";
        runners.forEach((r) => {
          const opt = document.createElement("option");
          opt.value = r;
          opt.textContent = r;
          runnerSelect.appendChild(opt);
        });
        if (runners.includes(prev)) {
          runnerSelect.value = prev;
        } else if (runners.includes("windows-latest")) {
          runnerSelect.value = "windows-latest";
        }
        runnerPicker.hidden = runners.length <= 1;
        return runnerSelect.value || runners[0] || "windows-latest";
      }

      function renderSuite(suiteId) {
        const suiteEntries = allEntries.filter((e) => (e.suite || "levain-bench-1.0") === suiteId);
        const activeRunner = syncRunnerOptions(suiteEntries);
        const runnerEntries = suiteEntries.filter((e) => e.runner === activeRunner);
        const allVersions = Array.from(new Set(runnerEntries.map((e) => e.version)));

        const hasV0 = allVersions.some((v) => !isV1(v));
        const hasV1 = allVersions.some((v) => isV1(v));
        rangeToggle.hidden = !(hasV0 && hasV1);
        if (!hasV0 || !hasV1) activeRange = "all";
        rangeButtons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.range === activeRange)));

        const chartVersions = activeRange === "v1" ? allVersions.filter(isV1) : allVersions;
        const latestVer = allVersions.length > 0 ? allVersions[allVersions.length - 1] : null;
        const latestCompile = latestVer ? runnerEntries.find((e) => e.version === latestVer && e.buildMode === "compile") : null;
        const latestBundle = latestVer ? runnerEntries.find((e) => e.version === latestVer && e.buildMode === "bundle") : null;
        const latestPrimary = latestCompile || latestBundle;
        const baselineEntry = (allVersions.includes("0.93.1") && latestVer !== "0.93.1")
          ? runnerEntries.find((e) => e.version === "0.93.1" && e.buildMode === "compile")
          : (allVersions.length > 1 ? runnerEntries.find((e) => e.version === allVersions[allVersions.length - 2] && e.buildMode === "compile") : null);

        // Update KPIs, subtitle, section heading, and footer dynamically
        const recipesCount = latestPrimary ? latestPrimary.catalogPackages : 300;
        const iterCount = latestPrimary ? latestPrimary.iterations : 5;
        pageSubtitle.textContent = "Reproducible local Windows benchmarks against frozen synthetic suites (median of " + iterCount + " runs, zero network I/O) — lower is better.";
        document.getElementById("kpi-suite").textContent = suiteId;
        document.getElementById("kpi-suite-note").textContent = allVersions.length + " release(s) · " + recipesCount + " fixed recipes";

        const latestList = latestPrimary ? getMetric(runnerEntries, latestVer, latestPrimary.buildMode, "catalog_list") : null;
        const baseList = baselineEntry ? getMetric(runnerEntries, baselineEntry.version, baselineEntry.buildMode, "catalog_list") : null;
        const listSpd = fmtSpeedup(baseList ? baseList.medianMs : null, latestList ? latestList.medianMs : null);
        document.getElementById("kpi-list").textContent = fmtMs(latestList ? latestList.medianMs : null);
        document.getElementById("kpi-list-note").textContent = listSpd && baselineEntry
          ? listSpd.text + " vs v" + baselineEntry.version
          : "Frozen " + recipesCount + "-recipe corpus";

        const latestStartup = latestPrimary ? getMetric(runnerEntries, latestVer, latestPrimary.buildMode, "startup") : null;
        document.getElementById("kpi-startup").textContent = fmtMs(latestStartup ? latestStartup.medianMs : null);
        document.getElementById("kpi-startup-note").textContent = latestVer && latestPrimary
          ? "Latest v" + latestVer + " (" + latestPrimary.buildMode + ")"
          : "No runs recorded";

        document.getElementById("kpi-size").textContent = fmtBytes(latestPrimary && latestPrimary.artifacts ? latestPrimary.artifacts.runtimeBytes : null);
        const zipText = latestPrimary && latestPrimary.artifacts && latestPrimary.artifacts.releaseZipBytes != null
          ? "zip: " + fmtBytes(latestPrimary.artifacts.releaseZipBytes)
          : "Single executable";
        document.getElementById("kpi-size-note").textContent = latestCompile && latestBundle
          ? "bundle: " + fmtBytes(latestBundle.artifacts.runtimeBytes) + " · " + zipText
          : zipText;

        historyHeading.innerHTML = "Release History — <code></code>";
        historyHeading.querySelector("code").textContent = suiteId;
        footerSuite.textContent = suiteId;

        document.querySelectorAll("#history-tbody tr").forEach((tr) => {
          const sameSuite = tr.getAttribute("data-suite") === suiteId;
          const sameRunner = !activeRunner || tr.getAttribute("data-runner") === activeRunner;
          tr.style.display = sameSuite && sameRunner ? "" : "none";
        });

        // Render SVG charts
        chartsHost.textContent = "";
        chartDefs.forEach((def) => {
          const compileMetrics = chartVersions.map((v) => getMetric(runnerEntries, v, "compile", def.id));
          const bundleMetrics = chartVersions.map((v) => getMetric(runnerEntries, v, "bundle", def.id));
          const allVals = [...compileMetrics, ...bundleMetrics]
            .map((m) => (m ? m.medianMs : null))
            .filter((v) => typeof v === "number" && Number.isFinite(v));

          const card = document.createElement("div");
          card.className = "chart-card";

          const title = document.createElement("div");
          title.className = "chart-title";
          title.textContent = def.title;
          card.appendChild(title);

          const sub = document.createElement("div");
          sub.className = "chart-sub";
          sub.textContent = def.subtitle;
          card.appendChild(sub);

          // Inline latest summary + speedup pill
          const latestC = latestVer ? getMetric(runnerEntries, latestVer, "compile", def.id) : null;
          const latestB = latestVer ? getMetric(runnerEntries, latestVer, "bundle", def.id) : null;
          const baseM = baselineEntry ? getMetric(runnerEntries, baselineEntry.version, baselineEntry.buildMode, def.id) : null;
          if (latestC || latestB) {
            const summary = document.createElement("div");
            summary.className = "chart-summary";
            const parts = [];
            if (latestC) parts.push("compile " + fmtMs(latestC.medianMs));
            if (latestB) parts.push("bundle " + fmtMs(latestB.medianMs));
            const txt = document.createElement("span");
            txt.textContent = "v" + latestVer + ": " + parts.join(" · ");
            summary.appendChild(txt);
            const spd = fmtSpeedup(baseM ? baseM.medianMs : null, latestC ? latestC.medianMs : (latestB ? latestB.medianMs : null));
            if (spd && baselineEntry) {
              const pill = document.createElement("span");
              pill.className = "delta-pill " + (spd.kind === "good" ? "delta-good" : "delta-warn");
              pill.textContent = spd.text + " vs v" + baselineEntry.version;
              summary.appendChild(pill);
            }
            card.appendChild(summary);
          }

          if (allVals.length === 0) {
            const empty = document.createElement("p");
            empty.className = "chart-sub";
            empty.textContent = "No data recorded yet.";
            card.appendChild(empty);
            chartsHost.appendChild(card);
            return;
          }

          const W = 480, H = 205, padL = 56, padR = 32, padT = 16, padB = 34;
          const plotW = W - padL - padR;
          const plotH = H - padT - padB;
          const maxVal = niceCeiling(Math.max(...allVals));
          const xFor = (i) => chartVersions.length === 1 ? padL + plotW / 2 : padL + (i / (chartVersions.length - 1)) * plotW;
          const yFor = (val) => padT + plotH - (val / maxVal) * plotH;

          const svgNS = "http://www.w3.org/2000/svg";
          const svg = document.createElementNS(svgNS, "svg");
          svg.setAttribute("viewBox", "0 0 " + W + " " + H);
          svg.setAttribute("role", "img");
          svg.setAttribute("aria-label", def.title + " benchmark chart for " + suiteId);

          for (let g = 0; g <= 4; g++) {
            const val = (maxVal * g) / 4;
            const y = yFor(val);
            const line = document.createElementNS(svgNS, "line");
            line.setAttribute("x1", String(padL));
            line.setAttribute("x2", String(W - padR));
            line.setAttribute("y1", String(y));
            line.setAttribute("y2", String(y));
            line.setAttribute("stroke", "var(--grid)");
            line.setAttribute("stroke-width", "1");
            svg.appendChild(line);

            const lbl = document.createElementNS(svgNS, "text");
            lbl.setAttribute("x", String(padL - 8));
            lbl.setAttribute("y", String(y + 4));
            lbl.setAttribute("text-anchor", "end");
            lbl.setAttribute("font-size", "10");
            lbl.setAttribute("fill", "var(--muted)");
            lbl.textContent = fmtMs(val);
            svg.appendChild(lbl);
          }

          const labelStep = Math.max(1, Math.ceil(chartVersions.length / 7));
          chartVersions.forEach((v, i) => {
            if (i !== 0 && i !== chartVersions.length - 1 && i % labelStep !== 0) return;
            const x = xFor(i);
            const lbl = document.createElementNS(svgNS, "text");
            lbl.setAttribute("x", String(x));
            lbl.setAttribute("y", String(H - 10));
            lbl.setAttribute("text-anchor", "middle");
            lbl.setAttribute("font-size", "10.5");
            lbl.setAttribute("fill", "var(--muted)");
            lbl.textContent = "v" + v;
            svg.appendChild(lbl);
          });

          function drawSeries(metricsArr, colorVar, dashed, shape) {
            const valid = metricsArr.map((m, i) => (m ? { x: xFor(i), y: yFor(m.medianMs), m } : null));
            let pathD = "";
            valid.forEach((pt) => {
              if (!pt) return;
              pathD += (pathD === "" ? "M " : " L ") + pt.x.toFixed(1) + " " + pt.y.toFixed(1);
            });
            if (pathD && valid.filter(Boolean).length > 1) {
              const path = document.createElementNS(svgNS, "path");
              path.setAttribute("d", pathD);
              path.setAttribute("fill", "none");
              path.setAttribute("stroke", "var(" + colorVar + ")");
              path.setAttribute("stroke-width", dashed ? "2.2" : "2.5");
              if (dashed) path.setAttribute("stroke-dasharray", "5 3");
              svg.appendChild(path);
            }
            valid.forEach((pt) => {
              if (!pt) return;
              if (shape === "square") {
                const r = document.createElementNS(svgNS, "rect");
                r.setAttribute("x", (pt.x - 3.8).toFixed(1));
                r.setAttribute("y", (pt.y - 3.8).toFixed(1));
                r.setAttribute("width", "7.6");
                r.setAttribute("height", "7.6");
                r.setAttribute("fill", "var(" + colorVar + ")");
                svg.appendChild(r);
              } else {
                const c = document.createElementNS(svgNS, "circle");
                c.setAttribute("cx", pt.x.toFixed(1));
                c.setAttribute("cy", pt.y.toFixed(1));
                c.setAttribute("r", "4.2");
                c.setAttribute("fill", "var(" + colorVar + ")");
                svg.appendChild(c);
              }
            });
          }

          // Draw bundle first (dashed + square), then compile on top (solid + circle)
          drawSeries(bundleMetrics, "--bundle", true, "square");
          drawSeries(compileMetrics, "--compile", false, "circle");

          // Interactive crosshair + keyboard/hover column tooltip
          const crosshair = document.createElementNS(svgNS, "line");
          crosshair.setAttribute("y1", String(padT));
          crosshair.setAttribute("y2", String(padT + plotH));
          crosshair.setAttribute("stroke", "var(--muted)");
          crosshair.setAttribute("stroke-width", "1");
          crosshair.setAttribute("stroke-dasharray", "3 3");
          crosshair.setAttribute("opacity", "0");
          svg.appendChild(crosshair);

          const tooltip = document.createElement("div");
          tooltip.className = "chart-tooltip";
          card.appendChild(tooltip);

          const colWidth = chartVersions.length === 1 ? plotW : plotW / (chartVersions.length - 1);
          chartVersions.forEach((ver, i) => {
            const x = xFor(i);
            const cM = compileMetrics[i];
            const bM = bundleMetrics[i];
            const hit = document.createElementNS(svgNS, "rect");
            const rx = Math.max(padL, x - colWidth / 2);
            const rw = Math.min(W - padR, x + colWidth / 2) - rx;
            hit.setAttribute("x", rx.toFixed(1));
            hit.setAttribute("y", String(padT));
            hit.setAttribute("width", Math.max(16, rw).toFixed(1));
            hit.setAttribute("height", String(plotH));
            hit.setAttribute("fill", "transparent");
            hit.setAttribute("tabindex", "0");
            hit.setAttribute("role", "button");
            hit.setAttribute("aria-label", "v" + ver + " details");

            const showTip = () => {
              crosshair.setAttribute("x1", x.toFixed(1));
              crosshair.setAttribute("x2", x.toFixed(1));
              crosshair.setAttribute("opacity", "0.75");
              tooltip.textContent = "";
              const head = document.createElement("div");
              head.style.fontWeight = "700";
              head.textContent = "v" + ver + " · " + suiteId;
              tooltip.appendChild(head);
              if (cM) {
                const l = document.createElement("div");
                l.textContent = "compile: " + fmtMs(cM.medianMs) + " (" + fmtMs(cM.minMs) + "–" + fmtMs(cM.maxMs) + ")";
                tooltip.appendChild(l);
              }
              if (bM) {
                const l = document.createElement("div");
                l.textContent = "bundle: " + fmtMs(bM.medianMs) + " (" + fmtMs(bM.minMs) + "–" + fmtMs(bM.maxMs) + ")";
                tooltip.appendChild(l);
              }
              if (!cM && !bM) {
                const l = document.createElement("div");
                l.textContent = "Not supported in v" + ver;
                tooltip.appendChild(l);
              }
              tooltip.style.display = "block";
              const pct = x / W;
              tooltip.style.top = "56px";
              tooltip.style.left = pct > 0.6 ? "auto" : Math.max(12, Math.round(pct * card.clientWidth)) + "px";
              tooltip.style.right = pct > 0.6 ? Math.max(12, Math.round((1 - pct) * card.clientWidth)) + "px" : "auto";
            };
            const hideTip = () => {
              crosshair.setAttribute("opacity", "0");
              tooltip.style.display = "none";
            };
            hit.addEventListener("mouseenter", showTip);
            hit.addEventListener("focus", showTip);
            hit.addEventListener("click", showTip);
            hit.addEventListener("mouseleave", hideTip);
            hit.addEventListener("blur", hideTip);
            svg.appendChild(hit);
          });

          card.appendChild(svg);
          chartsHost.appendChild(card);
        });
      }

      suiteSelect.addEventListener("change", () => renderSuite(suiteSelect.value));
      runnerSelect.addEventListener("change", () => renderSuite(suiteSelect.value));
      rangeButtons.forEach((btn) => {
        btn.addEventListener("click", () => {
          activeRange = btn.dataset.range || "all";
          renderSuite(suiteSelect.value);
        });
      });
      renderSuite(suiteSelect.value);
    })();
  </script>
</body>
</html>
`;
}

export function parseReportCliArgs(args: string[]): ReportCliOptions {
  const opts: ReportCliOptions = {
    addFiles: [],
    suite: BENCHMARK_SUITE_ID,
    runner: "windows-latest",
    dashboardUrl: DEFAULT_DASHBOARD_URL,
    repoUrl: DEFAULT_REPO_URL,
  };

  const takeValue = (flag: string, idx: number): string => {
    if (idx + 1 >= args.length || !args[idx + 1]) {
      throw new Error(`Missing value for ${flag}`);
    }
    return args[idx + 1];
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--" && i === 0) continue;
    switch (arg) {
      case "--history":
        opts.historyFile = takeValue(arg, i++);
        break;
      case "--add":
        opts.addFiles.push(takeValue(arg, i++));
        break;
      case "--write-history":
        opts.writeHistory = takeValue(arg, i++);
        break;
      case "--write-html":
        opts.writeHtml = takeValue(arg, i++);
        break;
      case "--write-redirect-html":
        opts.writeRedirectHtml = takeValue(arg, i++);
        break;
      case "--write-release-md":
        opts.writeReleaseMd = takeValue(arg, i++);
        break;
      case "--target-version":
        opts.targetVersion = takeValue(arg, i++).trim().replace(/^v/i, "");
        break;
      case "--baseline-version":
        opts.baselineVersion = takeValue(arg, i++).trim().replace(/^v/i, "");
        break;
      case "--suite":
        opts.suite = takeValue(arg, i++).trim();
        break;
      case "--runner":
        opts.runner = takeValue(arg, i++).trim();
        break;
      case "--dashboard-url":
        opts.dashboardUrl = takeValue(arg, i++).trim();
        break;
      case "--repo-url":
        opts.repoUrl = takeValue(arg, i++).trim();
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

export function runReportCli(args: string[], nowIso = new Date().toISOString()): BenchmarkHistory {
  const opts = parseReportCliArgs(args);

  let history = createEmptyHistory(nowIso);
  if (opts.historyFile) {
    try {
      const raw = Deno.readTextFileSync(opts.historyFile);
      const parsed = JSON.parse(raw) as BenchmarkHistory;
      if (parsed && Array.isArray(parsed.entries)) {
        history = {
          schemaVersion: 1,
          updatedAt: parsed.updatedAt ?? nowIso,
          entries: sortHistoryEntries(parsed.entries),
        };
      }
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) {
        throw err;
      }
    }
  }

  for (const snapshotPath of opts.addFiles) {
    const snap = JSON.parse(Deno.readTextFileSync(snapshotPath)) as BenchmarkSnapshot;
    history = upsertHistoryEntry(history, snap, nowIso);
  }

  if (opts.writeHistory) {
    Deno.writeTextFileSync(opts.writeHistory, `${JSON.stringify(history, null, 2)}\n`);
  }

  if (opts.writeHtml) {
    Deno.writeTextFileSync(opts.writeHtml, renderDashboardHtml(history, opts.repoUrl));
  }

  if (opts.writeRedirectHtml) {
    Deno.writeTextFileSync(opts.writeRedirectHtml, renderRedirectHtml("./benchmarks/"));
  }

  if (opts.writeReleaseMd) {
    if (!opts.targetVersion) {
      throw new Error("--target-version is required when using --write-release-md");
    }
    const compile = findEntry(history, opts.targetVersion, "compile", opts.suite, opts.runner);
    const bundle = findEntry(history, opts.targetVersion, "bundle", opts.suite, opts.runner);
    const baseline = selectBaselineEntry(history, opts.targetVersion, opts.suite, opts.baselineVersion, opts.runner);
    const md = renderReleasePerformanceMarkdown({
      compile,
      bundle,
      baseline,
      dashboardUrl: opts.dashboardUrl,
    });
    Deno.writeTextFileSync(opts.writeReleaseMd, `${md}\n`);
  }

  return history;
}

if (import.meta.main) {
  runReportCli(Deno.args);
}
