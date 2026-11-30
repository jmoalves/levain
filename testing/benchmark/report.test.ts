import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  createEmptyHistory,
  escapeHtml,
  findEntry,
  parseReportCliArgs,
  renderDashboardHtml,
  renderRedirectHtml,
  renderReleasePerformanceMarkdown,
  runReportCli,
  selectBaselineEntry,
  sortHistoryEntriesDesc,
  upsertHistoryEntry,
} from "./report.ts";
import { BENCHMARK_SUITE_ID } from "./suite.ts";
import type { BenchmarkSnapshot, BuildMode } from "./types.ts";

function makeSnapshot(
  version: string,
  buildMode: BuildMode,
  listMs: number,
  startupMs = 150,
  v1 = true,
  suite = BENCHMARK_SUITE_ID,
): BenchmarkSnapshot {
  return {
    schemaVersion: 1,
    suite,
    version,
    buildMode,
    runner: "windows-latest",
    recordedAt: "2026-11-30T10:00:00.000Z",
    iterations: 5,
    warmup: 1,
    catalogPackages: 300,
    artifacts: buildMode === "compile"
      ? {
        runtimeMode: "compile",
        runtimeBytes: 98_000_000,
        levainExeBytes: 98_000_000,
        releaseZipBytes: 79_123_702,
      }
      : {
        runtimeMode: "bundle",
        runtimeBytes: 112_400_000,
        denoExeBytes: 112_000_000,
        bundleJsBytes: 400_000,
        releaseZipBytes: 86_279_787,
      },
    metrics: [
      { id: "startup", label: "Startup (`levain`)", supported: true, medianMs: startupMs, minMs: startupMs - 10, maxMs: startupMs + 20, meanMs: startupMs, samplesMs: [startupMs] },
      { id: "catalog_list", label: "Catalog scan (`list`)", supported: true, medianMs: listMs, minMs: listMs - 5, maxMs: listMs + 10, meanMs: listMs, samplesMs: [listMs] },
      { id: "info_pkg", label: "Package info (`info bench-app-001`)", supported: true, medianMs: 210, minMs: 200, maxMs: 230, meanMs: 210, samplesMs: [210] },
      { id: "explain_pkg", label: "Playbook (`explain bench-stack`)", supported: true, medianMs: 260, minMs: 250, maxMs: 280, meanMs: 260, samplesMs: [260] },
      { id: "info_json", label: "JSON query (`info --json bench-app-001`)", supported: v1, medianMs: v1 ? 190 : null, minMs: v1 ? 180 : null, maxMs: v1 ? 210 : null, meanMs: v1 ? 190 : null, samplesMs: v1 ? [190] : [] },
      { id: "activate_cmd", label: "Shell activate (`_activate-machine cmd`)", supported: v1, medianMs: v1 ? 220 : null, minMs: v1 ? 210 : null, maxMs: v1 ? 240 : null, meanMs: v1 ? 220 : null, samplesMs: v1 ? [220] : [] },
    ],
  };
}

Deno.test("upsertHistoryEntry deduplicates per suite, sorts cleanly, and never mixes incompatible suites", () => {
  const v0 = makeSnapshot("0.93.1", "compile", 4860, 420, false, "levain-bench-1.0");
  const v1Bundle = makeSnapshot("1.1.3", "bundle", 190, 180, true, "levain-bench-1.0");
  const v1CompileOld = makeSnapshot("1.1.3", "compile", 150, 140, true, "levain-bench-1.0");
  const v1CompileNew = makeSnapshot("1.1.3", "compile", 130, 120, true, "levain-bench-1.0");
  const v1Next = makeSnapshot("1.1.4", "compile", 125, 115, true, "levain-bench-1.0");
  const v1NextAltRunner = { ...v1Next, runner: "windows-11-client" };
  const v2SuiteEntry = makeSnapshot("1.1.4", "compile", 310, 115, true, "levain-bench-2.0");

  let history = createEmptyHistory("2026-11-30T09:00:00.000Z");
  history = upsertHistoryEntry(history, v2SuiteEntry);
  history = upsertHistoryEntry(history, v1Bundle);
  history = upsertHistoryEntry(history, v1CompileOld);
  history = upsertHistoryEntry(history, v0);
  history = upsertHistoryEntry(history, v1CompileNew);
  history = upsertHistoryEntry(history, v1Next);
  history = upsertHistoryEntry(history, v1NextAltRunner);

  assertEquals(history.entries.map((e) => `${e.suite}:${e.version}:${e.buildMode}:${e.runner}`), [
    "levain-bench-1.0:0.93.1:compile:windows-latest",
    "levain-bench-1.0:1.1.3:compile:windows-latest",
    "levain-bench-1.0:1.1.3:bundle:windows-latest",
    "levain-bench-1.0:1.1.4:compile:windows-11-client",
    "levain-bench-1.0:1.1.4:compile:windows-latest",
    "levain-bench-2.0:1.1.4:compile:windows-latest",
  ]);
  // Descending order puts newest releases first while keeping compile before bundle within the same version
  assertEquals(sortHistoryEntriesDesc(history.entries).map((e) => `${e.suite}:${e.version}:${e.buildMode}:${e.runner}`), [
    "levain-bench-1.0:1.1.4:compile:windows-11-client",
    "levain-bench-1.0:1.1.4:compile:windows-latest",
    "levain-bench-1.0:1.1.3:compile:windows-latest",
    "levain-bench-1.0:1.1.3:bundle:windows-latest",
    "levain-bench-1.0:0.93.1:compile:windows-latest",
    "levain-bench-2.0:1.1.4:compile:windows-latest",
  ]);
  assertEquals(findEntry(history, "v1.1.3", "compile", "levain-bench-1.0")?.metrics[1].medianMs, 130);

  // Baseline selection stays strictly within the same suite
  assertEquals(selectBaselineEntry(history, "1.1.3", "levain-bench-1.0")?.version, "0.93.1");
  assertEquals(selectBaselineEntry(history, "0.93.1", "levain-bench-1.0"), undefined);
  assertEquals(selectBaselineEntry(history, "1.1.4", "levain-bench-1.0", "1.1.3")?.version, "1.1.3");
  assertEquals(selectBaselineEntry(history, "1.1.3", "levain-bench-1.0", "1.1.3"), undefined);
  assertEquals(selectBaselineEntry(history, "1.1.4", "levain-bench-2.0"), undefined);

  const withoutV0 = {
    ...history,
    entries: history.entries.filter((e) => e.version !== "0.93.1"),
  };
  assertEquals(selectBaselineEntry(withoutV0, "1.1.4", "levain-bench-1.0")?.version, "1.1.3");

  // Legacy snapshot with empty suite falls back to BENCHMARK_SUITE_ID cleanly
  const emptySuiteHist = upsertHistoryEntry(createEmptyHistory(), {
    ...makeSnapshot("1.1.2", "compile", 140),
    suite: "",
  });
  assertEquals(emptySuiteHist.entries[0].suite, BENCHMARK_SUITE_ID);
});

Deno.test("renderReleasePerformanceMarkdown includes suite ID, ignores mismatched suite baselines, and formats sizes", () => {
  const v0 = makeSnapshot("0.93.1", "compile", 4860, 420, false, "levain-bench-1.0");
  const v1Compile = makeSnapshot("1.1.3", "compile", 130, 120, true, "levain-bench-1.0");
  const v1Bundle = makeSnapshot("1.1.3", "bundle", 190, 180, true, "levain-bench-1.0");

  const md = renderReleasePerformanceMarkdown({
    compile: v1Compile,
    bundle: v1Bundle,
    baseline: v0,
    dashboardUrl: "https://jmoalves.github.io/levain/benchmarks/",
  });

  assertStringIncludes(md, "### Performance Snapshot (`windows-latest` · `levain-bench-1.0`)");
  assertStringIncludes(md, "`v0.93.1` (`compile`)");
  assertStringIncludes(md, "`v1.1.3` (`compile`, default)");
  assertStringIncludes(md, "`v1.1.3` (`bundle`, fallback)");
  assertStringIncludes(md, "37.4× faster");
  assertStringIncludes(md, "| N/A |");
  assertStringIncludes(md, "| New in v1 |");
  assertStringIncludes(md, "Runtime binary size");
  assertStringIncludes(md, "Release `.zip` size");

  // Guard against mismatched suite baseline & render without release zip or dashboard link
  const v2Compile = makeSnapshot("2.0.0", "compile", 200, 110, true, "levain-bench-2.0");
  v2Compile.artifacts.releaseZipBytes = undefined;
  const mdMismatched = renderReleasePerformanceMarkdown({ compile: v2Compile, baseline: v0, dashboardUrl: "" });
  assertEquals(mdMismatched.includes("v0.93.1"), false);
  assertEquals(mdMismatched.includes("Release `.zip` size"), false);
  assertStringIncludes(mdMismatched, "`levain-bench-2.0`");

  // Bundle-only rendering (without compile snapshot)
  const mdBundleOnly = renderReleasePerformanceMarkdown({ bundle: v1Bundle });
  assertStringIncludes(mdBundleOnly, "`v1.1.3` (`bundle`, fallback)");

  assertThrows(() => renderReleasePerformanceMarkdown({}), Error, "At least one benchmark snapshot");
});

Deno.test("renderDashboardHtml, renderRedirectHtml, escapeHtml, and runReportCli end-to-end", async () => {
  assertEquals(escapeHtml(`<script>"&'</script>`), "&lt;script&gt;&quot;&amp;&#39;&lt;/script&gt;");
  assertStringIncludes(renderRedirectHtml("./benchmarks/"), "url=./benchmarks/");

  const tmpDir = await Deno.makeTempDir();
  try {
    const v0File = `${tmpDir}/v0.json`;
    const v1cFile = `${tmpDir}/v1c.json`;
    const v1bFile = `${tmpDir}/v1b.json`;
    const histFile = `${tmpDir}/history.json`;
    const htmlFile = `${tmpDir}/index.html`;
    const redirectFile = `${tmpDir}/root.html`;
    const mdFile = `${tmpDir}/release.md`;

    await Deno.writeTextFile(v0File, JSON.stringify(makeSnapshot("0.93.1", "compile", 4860, 420, false)));
    await Deno.writeTextFile(v1cFile, JSON.stringify(makeSnapshot("1.1.3", "compile", 130, 120, true)));
    await Deno.writeTextFile(v1bFile, JSON.stringify(makeSnapshot("1.1.3", "bundle", 190, 180, true)));

    const history = runReportCli([
      "--",
      "--history",
      histFile,
      "--add",
      v0File,
      "--add",
      v1cFile,
      "--add",
      v1bFile,
      "--write-history",
      histFile,
      "--write-html",
      htmlFile,
      "--write-redirect-html",
      redirectFile,
      "--write-release-md",
      mdFile,
      "--target-version",
      "v1.1.3",
      "--baseline-version",
      "v0.93.1",
      "--suite",
      BENCHMARK_SUITE_ID,
      "--runner",
      "windows-latest",
      "--dashboard-url",
      "https://jmoalves.github.io/levain/benchmarks/",
      "--repo-url",
      "https://github.com/jmoalves/levain",
    ]);

    assertEquals(history.entries.length, 3);
    const html = await Deno.readTextFile(htmlFile);
    assertStringIncludes(html, "Levain CLI Benchmarks");
    assertStringIncludes(html, BENCHMARK_SUITE_ID);
    assertStringIncludes(html, 'id="suite-select"');
    assertStringIncludes(html, 'id="range-toggle"');
    assertStringIncludes(html, 'scope="col"');
    assertStringIncludes(html, "badge-latest");
    assertStringIncludes(html, "37.4× faster");
    // Release History table must list v1.1.3 ABOVE v0.93.1 (newest first)
    const tbody = html.slice(html.indexOf('<tbody id="history-tbody">'), html.indexOf("</tbody>"));
    assertEquals(tbody.indexOf("v1.1.3") < tbody.indexOf("v0.93.1"), true);
    assertEquals(tbody.indexOf("badge-compile") < tbody.indexOf("badge-bundle"), true);

    const xssHistory = upsertHistoryEntry(createEmptyHistory(), {
      ...makeSnapshot("1.1.3", "compile", 130),
      runner: "</script><img src=x>",
    });
    const xssHtml = renderDashboardHtml(xssHistory);
    assertEquals(xssHtml.includes("</script><img"), false);
    assertStringIncludes(xssHtml, "\\u003c/script\\u003e");

    // Empty history dashboard renders cleanly with default active suite
    const emptyHtml = renderDashboardHtml(createEmptyHistory("2026-11-30T10:00:00.000Z"));
    assertStringIncludes(emptyHtml, BENCHMARK_SUITE_ID);
    assertStringIncludes(emptyHtml, "Single executable");

    const md = await Deno.readTextFile(mdFile);
    assertStringIncludes(md, "37.4× faster");
    assertStringIncludes(md, BENCHMARK_SUITE_ID);
    assertStringIncludes(await Deno.readTextFile(redirectFile), "./benchmarks/");

    const reloaded = runReportCli(["--history", histFile]);
    assertEquals(reloaded.entries.length, 3);

    const badJsonFile = `${tmpDir}/bad.json`;
    await Deno.writeTextFile(badJsonFile, "{broken json");
    assertThrows(() => runReportCli(["--history", badJsonFile]));

    assertThrows(() => parseReportCliArgs(["--add"]), Error, "Missing value");
    assertThrows(() => parseReportCliArgs(["--unknown"]), Error, "Unknown option");
    assertThrows(() => runReportCli(["--history", histFile, "--write-release-md", mdFile]), Error, "--target-version");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});
