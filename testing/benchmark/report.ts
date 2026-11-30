#!/usr/bin/env -S deno run --no-config --allow-read --allow-write
/**
 * testing/benchmark/report.ts
 *
 * Aggregates Levain CLI benchmark snapshots into:
 *   1. Versioned, suite-scoped history store (`benchmarks/history.json` on `gh-pages`)
 *   2. Release-notes Markdown snapshot (`### Performance Snapshot (windows-latest · levain-bench-1.0)`)
 *   3. Self-contained, zero-CDN interactive SVG dashboard (`benchmarks/index.html`)
 *      with automatic suite selector so incompatible suite revisions are never mixed.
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
  formatDurationMs,
  formatSpeedup,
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

export function sortHistoryEntries(entries: BenchmarkSnapshot[]): BenchmarkSnapshot[] {
  return [...entries].sort((a, b) => {
    const suiteCmp = a.suite.localeCompare(b.suite);
    if (suiteCmp !== 0) return suiteCmp;
    const verCmp = compareSemver(a.version, b.version);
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
    suite: entry.suite || BENCHMARK_SUITE_ID,
  };
  const filtered = history.entries.filter(
    (e) =>
      !(
        (e.suite || BENCHMARK_SUITE_ID) === normalized.suite &&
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
      (e.suite || BENCHMARK_SUITE_ID) === suite &&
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
      (e.suite || BENCHMARK_SUITE_ID) === suite &&
      e.buildMode === "compile" &&
      (!runner || e.runner === runner) &&
      compareSemver(e.version, cleanTarget) < 0,
  );
  return older.length > 0 ? older[older.length - 1] : undefined;
}

function getMetricMedian(snapshot: BenchmarkSnapshot | undefined, metricId: string): number | null {
  if (!snapshot) return null;
  const found = snapshot.metrics.find((m) => m.id === metricId);
  return found && found.supported ? found.medianMs : null;
}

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

  const suite = primary.suite || BENCHMARK_SUITE_ID;
  const runner = primary.runner;
  const version = primary.version;
  const catalogPackages = primary.catalogPackages;
  const iterations = primary.iterations;
  const warmup = primary.warmup;

  // Guard against ever comparing incompatible benchmark suites
  const safeBaseline = baseline && (baseline.suite || BENCHMARK_SUITE_ID) === suite ? baseline : undefined;

  const metricOrder: Array<{ id: string; label: string }> = [];
  const seen = new Set<string>();
  for (const snap of [compile, bundle, safeBaseline]) {
    if (!snap) continue;
    for (const metric of snap.metrics) {
      if (!seen.has(metric.id)) {
        seen.add(metric.id);
        metricOrder.push({ id: metric.id, label: metric.label });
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
    aligns.push(":---:");
  }
  if (compile) {
    headers.push(`\`v${version}\` (\`compile\`)`);
    aligns.push(":---:");
  }
  if (bundle) {
    headers.push(`\`v${version}\` (\`bundle\`)`);
    aligns.push(":---:");
  }
  if (safeBaseline && compile) {
    headers.push(`\`compile\` vs \`v${safeBaseline.version}\``);
    aligns.push(":---:");
  }

  lines.push(`| ${headers.join(" | ")} |`);
  lines.push(`| ${aligns.join(" | ")} |`);

  for (const { id, label } of metricOrder) {
    const baseMs = getMetricMedian(safeBaseline, id);
    const compileMs = getMetricMedian(compile, id);
    const bundleMs = getMetricMedian(bundle, id);

    const row: string[] = [label];
    if (safeBaseline) row.push(formatDurationMs(baseMs));
    if (compile) row.push(`**${formatDurationMs(compileMs)}**`);
    if (bundle) row.push(`**${formatDurationMs(bundleMs)}**`);
    if (safeBaseline && compile) row.push(formatSpeedup(baseMs, compileMs));
    lines.push(`| ${row.join(" | ")} |`);
  }

  const runtimeRow: string[] = ["Runtime binary size"];
  if (safeBaseline) runtimeRow.push(formatBytes(safeBaseline.artifacts.runtimeBytes));
  if (compile) runtimeRow.push(`${formatBytes(compile.artifacts.runtimeBytes)} (\`levain.exe\`)`);
  if (bundle) {
    runtimeRow.push(
      `${formatBytes(bundle.artifacts.runtimeBytes)} (\`deno.exe\` + ${
        formatBytes(bundle.artifacts.bundleJsBytes)
      } bundle)`,
    );
  }
  if (safeBaseline && compile) runtimeRow.push("—");
  lines.push(`| ${runtimeRow.join(" | ")} |`);

  if (
    safeBaseline?.artifacts.releaseZipBytes !== undefined ||
    compile?.artifacts.releaseZipBytes !== undefined ||
    bundle?.artifacts.releaseZipBytes !== undefined
  ) {
    const zipRow: string[] = ["Release `.zip` size"];
    if (safeBaseline) zipRow.push(formatBytes(safeBaseline.artifacts.releaseZipBytes));
    if (compile) zipRow.push(formatBytes(compile.artifacts.releaseZipBytes));
    if (bundle) zipRow.push(formatBytes(bundle.artifacts.releaseZipBytes));
    if (safeBaseline && compile) zipRow.push("—");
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
  const sorted = sortHistoryEntries(history.entries);
  const suites = [...new Set(sorted.map((e) => e.suite || BENCHMARK_SUITE_ID))];
  const activeSuite = suites.length > 0 ? suites[suites.length - 1] : BENCHMARK_SUITE_ID;
  const activeEntries = sorted.filter((e) => (e.suite || BENCHMARK_SUITE_ID) === activeSuite);
  const versions = [...new Set(activeEntries.map((e) => e.version))];
  const latestVersion = versions.length > 0 ? versions[versions.length - 1] : undefined;
  const latestCompile = latestVersion ? findEntry(history, latestVersion, "compile", activeSuite) : undefined;
  const latestBundle = latestVersion ? findEntry(history, latestVersion, "bundle", activeSuite) : undefined;
  const baseline = latestVersion ? selectBaselineEntry(history, latestVersion, activeSuite) : undefined;

  const latestListMs = getMetricMedian(latestCompile ?? latestBundle, "catalog_list");
  const baseListMs = getMetricMedian(baseline, "catalog_list");
  const latestStartupMs = getMetricMedian(latestCompile ?? latestBundle, "startup");
  const listSpeedup = formatSpeedup(baseListMs, latestListMs);

  const safeRepoUrl = escapeHtml(repoUrl);
  const safeUpdated = escapeHtml(history.updatedAt);
  const embeddedHistoryJson = safeJsonForHtmlScript({
    ...history,
    entries: sorted,
  });

  const suiteOptionsHtml = (suites.length > 0 ? suites : [BENCHMARK_SUITE_ID]).map((s) => {
    const selected = s === activeSuite ? " selected" : "";
    return `<option value="${escapeHtml(s)}"${selected}>${escapeHtml(s)}</option>`;
  }).join("");

  const tableRows = sorted.map((entry) => {
    const suite = entry.suite || BENCHMARK_SUITE_ID;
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

    return `<tr data-suite="${escapeHtml(suite)}">
      <td><code>${escapeHtml(suite)}</code></td>
      <td><a href="${verLink}" target="_blank" rel="noopener">v${escapeHtml(entry.version)}</a></td>
      <td><span class="badge ${badgeClass}">${escapeHtml(entry.buildMode)}</span></td>
      <td>${escapeHtml(entry.runner)}</td>
      <td>${escapeHtml(startup)}</td>
      <td><strong>${escapeHtml(list)}</strong></td>
      <td>${escapeHtml(info)}</td>
      <td>${escapeHtml(explain)}</td>
      <td>${escapeHtml(infoJson)}</td>
      <td>${escapeHtml(activate)}</td>
      <td>${escapeHtml(runtimeSize)}</td>
      <td>${escapeHtml(zipSize)}</td>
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
      --text: #0f172a;
      --muted: #475569;
      --border: #e2e8f0;
      --compile: #2563eb;
      --bundle: #059669;
      --accent: #7c3aed;
      --grid: #e2e8f0;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b1120;
        --card: #111827;
        --text: #f1f5f9;
        --muted: #94a3b8;
        --border: #1e293b;
        --compile: #60a5fa;
        --bundle: #34d399;
        --accent: #a78bfa;
        --grid: #1e293b;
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
    .controls { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 1rem; margin-bottom: 1.25rem; }
    .suite-picker { display: flex; align-items: center; gap: 0.5rem; font-size: 0.9rem; }
    select {
      background: var(--card);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.35rem 0.65rem;
      font-size: 0.9rem;
    }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 1rem; margin-bottom: 1.75rem; }
    .kpi {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1rem 1.15rem;
    }
    .kpi-label { font-size: 0.8rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-value { font-size: 1.6rem; font-weight: 700; margin-top: 0.25rem; }
    .kpi-note { font-size: 0.82rem; color: var(--muted); margin-top: 0.2rem; }
    .legend { display: flex; gap: 1.25rem; align-items: center; font-size: 0.9rem; }
    .dot { display: inline-block; width: 11px; height: 11px; border-radius: 50%; margin-right: 0.4rem; vertical-align: middle; }
    .charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 1rem; margin-bottom: 2rem; }
    .chart-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1rem 1.1rem;
    }
    .chart-title { font-weight: 600; font-size: 0.98rem; margin: 0 0 0.2rem; }
    .chart-sub { color: var(--muted); font-size: 0.8rem; margin: 0 0 0.75rem; }
    .chart-card svg { width: 100%; height: auto; display: block; }
    .table-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1rem 1.15rem;
      overflow-x: auto;
    }
    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    th, td { text-align: left; padding: 0.55rem 0.65rem; border-bottom: 1px solid var(--border); white-space: nowrap; }
    th { color: var(--muted); font-weight: 600; font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.03em; }
    .badge {
      display: inline-block;
      padding: 0.12rem 0.5rem;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 600;
    }
    .badge-compile { background: color-mix(in srgb, var(--compile) 16%, transparent); color: var(--compile); }
    .badge-bundle { background: color-mix(in srgb, var(--bundle) 16%, transparent); color: var(--bundle); }
    footer { margin-top: 1.5rem; color: var(--muted); font-size: 0.82rem; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 0.5rem; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>Levain CLI Benchmarks</h1>
        <p class="subtitle">Reproducible local Windows benchmarks against versioned, frozen synthetic suites (median of 5 runs, zero network I/O) — lower is better.</p>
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
        <div class="kpi-note">${versions.length} release(s) tracked in this suite</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Catalog Scan (list)</div>
        <div class="kpi-value">${escapeHtml(formatDurationMs(latestListMs))}</div>
        <div class="kpi-note">${baseline ? `${escapeHtml(listSpeedup)} vs v${escapeHtml(baseline.version)}` : "Frozen 300-recipe corpus"}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">CLI Startup</div>
        <div class="kpi-value">${escapeHtml(formatDurationMs(latestStartupMs))}</div>
        <div class="kpi-note">Latest v${escapeHtml(latestVersion ?? "—")} (compile)</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Runtime Size (compile / bundle)</div>
        <div class="kpi-value">${escapeHtml(formatBytes(latestCompile?.artifacts.runtimeBytes))}</div>
        <div class="kpi-note">${latestBundle ? `bundle: ${escapeHtml(formatBytes(latestBundle.artifacts.runtimeBytes))}` : "Single executable"}</div>
      </div>
    </section>

    <div class="controls">
      <div class="legend">
        <span><span class="dot" style="background: var(--compile)"></span><code>compile</code> (levain.exe)</span>
        <span><span class="dot" style="background: var(--bundle)"></span><code>bundle</code> (deno.exe + levain.bundle.js)</span>
      </div>
      <div class="suite-picker">
        <label for="suite-select"><strong>Benchmark Suite:</strong></label>
        <select id="suite-select">${suiteOptionsHtml}</select>
      </div>
    </div>

    <section id="charts" class="charts" aria-label="Benchmark Trend Charts"></section>

    <section class="table-card">
      <h2 style="margin: 0 0 0.75rem; font-size: 1.05rem;">Release History</h2>
      <table>
        <thead>
          <tr>
            <th>Suite</th>
            <th>Version</th>
            <th>Mode</th>
            <th>Runner</th>
            <th>Startup</th>
            <th>Catalog list</th>
            <th>Info</th>
            <th>Explain</th>
            <th>Info JSON</th>
            <th>Activate</th>
            <th>Runtime</th>
            <th>Release .zip</th>
          </tr>
        </thead>
        <tbody id="history-tbody">
          ${tableRows}
        </tbody>
      </table>
    </section>

    <footer>
      <span>Last updated: ${safeUpdated}</span>
      <span>Results are only comparable within the same benchmark suite version (e.g. <code>${escapeHtml(activeSuite)}</code>).</span>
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
      const kpiSuite = document.getElementById("kpi-suite");

      const chartDefs = [
        { id: "catalog_list", title: "Catalog Scan (levain list)", subtitle: "Full frozen recipe corpus crawl + YAML parsing (ms)" },
        { id: "startup", title: "CLI Startup (levain)", subtitle: "Launcher + runtime bootstrap overhead (ms)" },
        { id: "info_pkg", title: "Package Info (levain info)", subtitle: "Single package metadata lookup (ms)" },
        { id: "explain_pkg", title: "Playbook Resolution (levain explain)", subtitle: "5-package dependency graph + action expansion (ms)" },
        { id: "info_json", title: "JSON Query (levain info --json)", subtitle: "Structured output for external integrations (v1+, ms)" },
        { id: "activate_cmd", title: "Shell Activation (_activate-machine)", subtitle: "Environment export latency (v1+, ms)" },
      ];

      function fmtMs(v) {
        if (v == null) return "N/A";
        return v >= 1000 ? (v / 1000).toFixed(2) + " s" : Math.round(v) + " ms";
      }

      function renderSuite(suiteId) {
        chartsHost.textContent = "";
        if (kpiSuite) kpiSuite.textContent = suiteId;
        const entries = allEntries.filter((e) => (e.suite || "levain-bench-1.0") === suiteId);
        const versions = Array.from(new Set(entries.map((e) => e.version)));

        document.querySelectorAll("#history-tbody tr").forEach((tr) => {
          tr.style.display = tr.getAttribute("data-suite") === suiteId ? "" : "none";
        });

        function getVal(version, mode, metricId) {
          const entry = entries.find((e) => e.version === version && e.buildMode === mode);
          if (!entry) return null;
          const m = (entry.metrics || []).find((x) => x.id === metricId);
          return m && m.supported ? m.medianMs : null;
        }

        chartDefs.forEach((def) => {
          const compilePts = versions.map((v) => getVal(v, "compile", def.id));
          const bundlePts = versions.map((v) => getVal(v, "bundle", def.id));
          const allVals = [...compilePts, ...bundlePts].filter((v) => typeof v === "number" && Number.isFinite(v));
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

          if (allVals.length === 0) {
            const empty = document.createElement("p");
            empty.className = "chart-sub";
            empty.textContent = "No data recorded yet.";
            card.appendChild(empty);
            chartsHost.appendChild(card);
            return;
          }

          const W = 480, H = 200, padL = 54, padR = 18, padT = 16, padB = 34;
          const plotW = W - padL - padR;
          const plotH = H - padT - padB;
          const maxVal = Math.max(...allVals) * 1.15 || 1;
          const xFor = (i) => versions.length === 1 ? padL + plotW / 2 : padL + (i / (versions.length - 1)) * plotW;
          const yFor = (val) => padT + plotH - (val / maxVal) * plotH;

          const svgNS = "http://www.w3.org/2000/svg";
          const svg = document.createElementNS(svgNS, "svg");
          svg.setAttribute("viewBox", "0 0 " + W + " " + H);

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

          versions.forEach((v, i) => {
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

          function drawSeries(pts, colorVar, modeLabel) {
            const valid = pts.map((v, i) => (v == null ? null : { x: xFor(i), y: yFor(v), v, ver: versions[i] }));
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
              path.setAttribute("stroke-width", "2.4");
              svg.appendChild(path);
            }
            valid.forEach((pt) => {
              if (!pt) return;
              const c = document.createElementNS(svgNS, "circle");
              c.setAttribute("cx", pt.x.toFixed(1));
              c.setAttribute("cy", pt.y.toFixed(1));
              c.setAttribute("r", "4.5");
              c.setAttribute("fill", "var(" + colorVar + ")");
              const titleEl = document.createElementNS(svgNS, "title");
              titleEl.textContent = suiteId + " · v" + pt.ver + " (" + modeLabel + "): " + fmtMs(pt.v);
              c.appendChild(titleEl);
              svg.appendChild(c);
            });
          }

          drawSeries(compilePts, "--compile", "compile");
          drawSeries(bundlePts, "--bundle", "bundle");

          card.appendChild(svg);
          chartsHost.appendChild(card);
        });
      }

      suiteSelect.addEventListener("change", () => renderSuite(suiteSelect.value));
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
