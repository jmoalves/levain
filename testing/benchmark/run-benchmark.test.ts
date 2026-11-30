import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import { parse as parseYaml } from "@std/yaml";
import {
  type BenchmarkDeps,
  buildBenchCases,
  buildIsolatedBenchmarkConfig,
  countCatalogRecipes,
  createDefaultDeps,
  detectInstalledRuntime,
  extractRecipeVersion,
  formatSingleRunMarkdown,
  joinPath,
  main,
  parseBenchmarkArgs,
  runBenchmark,
} from "./run-benchmark.ts";
import {
  BENCHMARK_EXPLAIN_TARGET,
  BENCHMARK_INFO_TARGET,
  BENCHMARK_SUITE_ID,
  BENCHMARK_SUITE_RECIPE_COUNT,
  buildSuiteV1Corpus,
  materializeSuiteCorpus,
} from "./suite.ts";
import {
  compareSemver,
  computeStats,
  formatBytes,
  formatBytesDelta,
  formatDurationMs,
  formatSpeedup,
  formatUtcTimestamp,
  isV1OrNewer,
  parseSemver,
} from "./types.ts";

Deno.test("benchmark suite levain-bench-1.0 corpus is deterministic, 300 recipes, and valid YAML", () => {
  const corpus = buildSuiteV1Corpus();
  assertEquals(corpus.length, BENCHMARK_SUITE_RECIPE_COUNT);

  const fileNames = new Set(corpus.map((r) => r.fileName));
  assertEquals(fileNames.size, BENCHMARK_SUITE_RECIPE_COUNT);
  assertEquals(fileNames.has(`${BENCHMARK_INFO_TARGET}.levain.yaml`), true);
  assertEquals(fileNames.has(`${BENCHMARK_EXPLAIN_TARGET}.levain.yaml`), true);

  for (const recipe of corpus) {
    const parsed = parseYaml(recipe.content) as Record<string, unknown>;
    assertEquals(typeof parsed.version, "string");
    assertEquals(Array.isArray(parsed["cmd.install"]), true);
    assertEquals(Array.isArray(parsed["cmd.env"]), true);
  }

  const dirs: string[] = [];
  const written = new Map<string, string>();
  const count = materializeSuiteCorpus("C:\\bench\\corpus\\", {
    isWindows: true,
    mkdirRecursive: (d) => dirs.push(d),
    writeTextFile: (p, c) => written.set(p, c),
  });
  assertEquals(count, BENCHMARK_SUITE_RECIPE_COUNT);
  assertEquals(dirs.length, 16);
  assertEquals(written.size, BENCHMARK_SUITE_RECIPE_COUNT);
  assertEquals(written.has("C:\\bench\\corpus\\core\\bench-stack.levain.yaml"), true);

  const posixWritten = new Map<string, string>();
  assertEquals(
    materializeSuiteCorpus("/bench/corpus/", {
      isWindows: false,
      mkdirRecursive: () => {},
      writeTextFile: (p, c) => posixWritten.set(p, c),
    }),
    BENCHMARK_SUITE_RECIPE_COUNT,
  );
  assertEquals(posixWritten.has("/bench/corpus/core/bench-stack.levain.yaml"), true);
});

Deno.test("benchmark types helpers handle semver, stats, duration, bytes, and speedup", () => {
  assertEquals(parseSemver("v1.1.3"), [1, 1, 3]);
  assertEquals(parseSemver("0.93.1"), [0, 93, 1]);
  assertThrows(() => parseSemver("invalid"), Error, "Invalid semantic version");

  assertEquals(compareSemver("0.93.1", "1.1.3") < 0, true);
  assertEquals(compareSemver("1.1.3", "1.1.3"), 0);
  assertEquals(compareSemver("1.2.0", "1.1.9") > 0, true);
  assertEquals(compareSemver("1.1.4", "1.1.3") > 0, true);
  assertEquals(isV1OrNewer("0.93.1"), false);
  assertEquals(isV1OrNewer("1.0.0"), true);

  assertEquals(computeStats([50, 10, 30, 40, 20]), {
    medianMs: 30,
    minMs: 10,
    maxMs: 50,
    meanMs: 30,
  });
  assertEquals(computeStats([10, 20, 30, 40]), {
    medianMs: 25,
    minMs: 10,
    maxMs: 40,
    meanMs: 25,
  });
  assertThrows(() => computeStats([]), Error, "empty sample set");

  assertEquals(formatDurationMs(null), "—");
  assertEquals(formatDurationMs(127.4), "127 ms");
  assertEquals(formatDurationMs(4862), "4.86 s");

  assertEquals(formatBytes(undefined), "—");
  assertEquals(formatBytes(-1), "—");
  assertEquals(formatBytes(512), "512 B");
  assertEquals(formatBytes(1536), "1.5 KB");
  assertEquals(formatBytes(79 * 1024 * 1024), "79.0 MB");

  assertEquals(formatSpeedup(null, 100), "—");
  assertEquals(formatSpeedup(4860, 130), "37.4× faster");
  assertEquals(formatSpeedup(100, 102), "~same");
  assertEquals(formatSpeedup(100, 250), "2.5× slower");

  assertEquals(formatBytesDelta(undefined, 100), "—");
  assertEquals(formatBytesDelta(100 * 1024 * 1024, 100.5 * 1024 * 1024), "~same");
  assertEquals(formatBytesDelta(80 * 1024 * 1024, 88 * 1024 * 1024), "+8.0 MB (+10%)");
  assertEquals(formatBytesDelta(100 * 1024 * 1024, 90 * 1024 * 1024), "-10.0 MB (-10%)");

  assertEquals(formatUtcTimestamp("2026-11-30T16:48:12.345Z"), "2026-11-30 16:48 UTC");
  assertEquals(formatUtcTimestamp("custom-date"), "custom-date");
});

Deno.test("parseBenchmarkArgs, joinPath, extractRecipeVersion, and isolated config", () => {
  assertEquals(
    joinPath(true, "C:\\Users\\a\\", "\\levain\\", "build\\levain.exe"),
    "C:\\Users\\a\\levain\\build\\levain.exe",
  );
  assertEquals(joinPath(false, "/home/a/", "/levain", "levain.sh"), "/home/a/levain/levain.sh");
  assertEquals(extractRecipeVersion("version: 1.1.3\n"), "1.1.3");
  assertEquals(extractRecipeVersion('version: "0.93.1"'), "0.93.1");
  assertEquals(extractRecipeVersion("name: levain"), undefined);

  const opts = parseBenchmarkArgs(
    [
      "--",
      "--levain-home",
      "C:\\levain",
      "--catalog-dir",
      "C:\\pkgs",
      "--info-pkg",
      "git",
      "--explain-pkg",
      "maven-latest",
      "--version",
      "v1.1.3",
      "--build-mode",
      "bundle",
      "--iterations",
      "3",
      "--warmup",
      "2",
      "--runner",
      "windows-latest",
      "--release-zip-bytes",
      "123456",
      "--output-json",
      "out.json",
      "--output-md",
      "out.md",
    ],
    "C:\\default",
  );
  assertEquals(opts, {
    levainHome: "C:\\levain",
    catalogDir: "C:\\pkgs",
    infoPkg: "git",
    explainPkg: "maven-latest",
    version: "1.1.3",
    buildMode: "bundle",
    iterations: 3,
    warmup: 2,
    runner: "windows-latest",
    releaseZipBytes: 123456,
    outputJson: "out.json",
    outputMd: "out.md",
  });

  assertThrows(() => parseBenchmarkArgs(["--version"], "/home"), Error, "Missing value");
  assertThrows(() => parseBenchmarkArgs(["--build-mode", "native"], "/home"), Error, "Invalid --build-mode");
  assertThrows(() => parseBenchmarkArgs(["--iterations", "0"], "/home"), Error, "Invalid integer");
  assertThrows(() => parseBenchmarkArgs(["--bogus"], "/home"), Error, "Unknown option");

  const cfg = JSON.parse(buildIsolatedBenchmarkConfig("C:\\bench\\home", "C:\\bench\\pkgs", "2026-11-30T10:00:00Z"));
  assertEquals(cfg.repos, ["C:\\bench\\pkgs"]);
  assertEquals(cfg.cacheDir, "C:\\bench\\home\\.levain\\cache");
  assertEquals(cfg.lastAutoClean, "2026-11-30");
  assertEquals(cfg.autoUpdate, false);
});

Deno.test("detectInstalledRuntime and countCatalogRecipes cover compile, bundle, and errors", () => {
  const files = new Map<string, string>([
    ["C:\\h\\levain\\levain.cmd", "@echo off"],
    ["C:\\h\\levain\\recipes\\levain.levain.yaml", "version: 1.1.3\n"],
  ]);
  const sizes = new Map<string, number>([
    ["C:\\h\\levain\\build\\levain.exe", 95_000_000],
  ]);

  const baseDeps = {
    isWindows: true,
    exists: (p: string) => files.has(p) || sizes.has(p),
    statSize: (p: string) => sizes.get(p),
    readTextFile: (p: string) => files.get(p) ?? "",
    readDirEntries: (dir: string) => {
      if (dir === "C:\\pkgs") {
        return [
          { name: ".git", isDirectory: true, isFile: false },
          { name: "git", isDirectory: true, isFile: false },
          { name: "root.levain.yaml", isDirectory: false, isFile: true },
        ];
      }
      return [{ name: "git.levain.yaml", isDirectory: false, isFile: true }];
    },
  };

  const compileRt = detectInstalledRuntime("C:\\h", baseDeps, { releaseZipBytes: 79_000_000 });
  assertEquals(compileRt.buildMode, "compile");
  assertEquals(compileRt.version, "1.1.3");
  assertEquals(compileRt.artifacts.runtimeBytes, 95_000_000);
  assertEquals(compileRt.artifacts.releaseZipBytes, 79_000_000);
  assertThrows(() => detectInstalledRuntime("C:\\h", baseDeps, { buildMode: "bundle" }), Error, "Expected build mode");

  sizes.clear();
  sizes.set("C:\\h\\levain\\build\\deno.exe", 110_000_000);
  sizes.set("C:\\h\\levain\\build\\levain.bundle.js", 400_000);
  files.delete("C:\\h\\levain\\recipes\\levain.levain.yaml");
  files.set("C:\\h\\levain\\build\\recipes\\levain.levain.yaml", "version: 1.1.3\n");
  const bundleRt = detectInstalledRuntime("C:\\h", baseDeps);
  assertEquals(bundleRt.buildMode, "bundle");
  assertEquals(bundleRt.artifacts.runtimeBytes, 110_400_000);

  files.delete("C:\\h\\levain\\build\\recipes\\levain.levain.yaml");
  assertThrows(() => detectInstalledRuntime("C:\\h", baseDeps), Error, "Could not detect Levain version");

  sizes.clear();
  assertThrows(() => detectInstalledRuntime("C:\\h", baseDeps), Error, "Neither levain.exe");
  files.delete("C:\\h\\levain\\levain.cmd");
  assertThrows(() => detectInstalledRuntime("C:\\h", baseDeps), Error, "launcher not found");

  assertEquals(countCatalogRecipes("C:\\pkgs", baseDeps), 2);
});

Deno.test("runBenchmark runs frozen levain-bench-1.0 by default, supports custom catalog, and validates failures", async () => {
  const written = new Map<string, string>();
  const logs: string[] = [];
  const removedDirs: string[] = [];

  const makeDeps = (version: string, isWindows: boolean): BenchmarkDeps => ({
    isWindows,
    env: { PATH: "C:\\Windows" },
    exists: (p: string) =>
      p.endsWith("levain.cmd") ||
      p.endsWith("levain.sh") ||
      p.endsWith("levain.levain.yaml") ||
      p === "/pkgs",
    statSize: (p: string) => {
      if (p.endsWith("deno.exe")) return 110_000_000;
      if (p.endsWith("levain.bundle.js")) return 420_000;
      return undefined;
    },
    readTextFile: () => `version: ${version}\n`,
    writeTextFile: (p: string, content: string) => {
      written.set(p, content);
    },
    mkdirRecursive: () => {},
    readDirEntries: () => [
      { name: "git.levain.yaml", isDirectory: false, isFile: true },
      { name: "maven-latest.levain.yaml", isDirectory: false, isFile: true },
    ],
    makeTempDir: (prefix: string) => (isWindows ? `C:\\tmp\\${prefix}1` : `/tmp/${prefix}1`),
    removeDir: (dir: string) => {
      removedDirs.push(dir);
    },
    execCommand: (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("info --json")) {
        return Promise.resolve({ code: 0, stdout: '{"packages":[{"name":"bench-app-001"}]}', stderr: "", durationMs: 140.4 });
      }
      if (joined.includes("_activate-machine")) {
        return Promise.resolve({ code: 0, stdout: 'set "LEVAIN_CURRENT=levain"\n', stderr: "", durationMs: 180.2 });
      }
      return Promise.resolve({ code: 0, stdout: "ok", stderr: "", durationMs: 120.6 });
    },
    nowIso: () => "2026-11-30T10:00:00.000Z",
    log: (line: string) => logs.push(line),
  });

  // Default mode: frozen levain-bench-1.0 (300 synthetic recipes)
  const snapV1 = await runBenchmark(
    {
      levainHome: "C:\\h",
      iterations: 3,
      warmup: 1,
      runner: "windows-latest",
      releaseZipBytes: 86_279_787,
      outputJson: "C:\\out\\bench.json",
      outputMd: "C:\\out\\bench.md",
    },
    makeDeps("1.1.3", true),
  );

  assertEquals(snapV1.suite, BENCHMARK_SUITE_ID);
  assertEquals(snapV1.version, "1.1.3");
  assertEquals(snapV1.buildMode, "bundle");
  assertEquals(snapV1.catalogPackages, BENCHMARK_SUITE_RECIPE_COUNT);
  assertEquals(snapV1.metrics.length, 6);
  assertEquals(snapV1.metrics.every((m) => m.supported), true);
  assertEquals(removedDirs.includes("C:\\tmp\\levain-bench-profile-1"), true);
  assertEquals(removedDirs.includes("C:\\tmp\\levain-bench-corpus-1"), true);
  assertStringIncludes(written.get("C:\\out\\bench.json") ?? "", `"suite": "${BENCHMARK_SUITE_ID}"`);
  assertStringIncludes(written.get("C:\\out\\bench.md") ?? "", BENCHMARK_SUITE_ID);

  // Custom catalog mode + v0.93.1 skips v1+ cases cleanly
  const depsV0 = makeDeps("0.93.1", false);
  depsV0.statSize = (p: string) => (p.endsWith("levain.exe") ? 76_000_000 : undefined);
  const snapV0 = await runBenchmark(
    {
      levainHome: "/h",
      catalogDir: "/pkgs",
      iterations: 2,
      warmup: 0,
      runner: "windows-latest",
    },
    depsV0,
  );
  assertEquals(snapV0.suite, "custom");
  assertEquals(snapV0.catalogPackages, 2);
  assertEquals(snapV0.metrics.filter((m) => m.supported).length, 4);
  assertEquals(snapV0.metrics.filter((m) => !m.supported).length, 2);
  assertStringIncludes(formatSingleRunMarkdown(snapV0), "| N/A | N/A | N/A |");
  assertStringIncludes(formatSingleRunMarkdown(snapV0), "`levain.exe`");

  // Missing custom catalog rejected
  await assertRejects(
    () => runBenchmark({ levainHome: "/h", catalogDir: "/missing", iterations: 1, warmup: 0, runner: "r" }, depsV0),
    Error,
    "does not exist",
  );

  // Non-zero exit in warmup or iteration throws clearly (both stderr and stdout fallback)
  const failingDeps = makeDeps("1.1.3", false);
  failingDeps.execCommand = () => Promise.resolve({ code: 1, stdout: "stdout-boom", stderr: "", durationMs: 5 });
  await assertRejects(
    () => runBenchmark({ levainHome: "/h", iterations: 1, warmup: 1, runner: "r" }, failingDeps),
    Error,
    "warmup failed",
  );
  await assertRejects(
    () => runBenchmark({ levainHome: "/h", iterations: 1, warmup: 0, runner: "r" }, failingDeps),
    Error,
    "iteration 1 failed",
  );
  failingDeps.execCommand = () => Promise.resolve({ code: 1, stdout: "", stderr: "stderr-boom", durationMs: 5 });
  await assertRejects(
    () => runBenchmark({ levainHome: "/h", iterations: 1, warmup: 1, runner: "r" }, failingDeps),
    Error,
    "stderr-boom",
  );
  await assertRejects(
    () => runBenchmark({ levainHome: "/h", iterations: 1, warmup: 0, runner: "r" }, failingDeps),
    Error,
    "stderr-boom",
  );

  // Validators reject invalid JSON or missing LEVAIN_CURRENT
  const cases = buildBenchCases();
  const infoJson = cases.find((c) => c.id === "info_json")!;
  const activate = cases.find((c) => c.id === "activate_cmd")!;
  assertThrows(() => infoJson.validateStdout?.("{}"), Error, "packages");
  assertThrows(() => activate.validateStdout?.("nothing"), Error, "LEVAIN_CURRENT");

  // createDefaultDeps smoke test against a real temp dir
  const defDeps = createDefaultDeps();
  const tmpDir = defDeps.makeTempDir("levain-bench-test-");
  try {
    const subDir = `${tmpDir}/nested`;
    defDeps.mkdirRecursive(subDir);
    const f = `${subDir}/sample.txt`;
    defDeps.writeTextFile(f, "hello");
    assertEquals(defDeps.exists(f), true);
    assertEquals(defDeps.exists(`${tmpDir}/missing`), false);
    assertEquals(defDeps.statSize(f), 5);
    assertEquals(defDeps.statSize(subDir), undefined);
    assertEquals(defDeps.statSize(`${tmpDir}/missing`), undefined);
    assertEquals(defDeps.readTextFile(f), "hello");
    assertEquals(defDeps.readDirEntries(subDir).length, 1);
    const res = await defDeps.execCommand(Deno.execPath(), ["--version"], Deno.env.toObject());
    assertEquals(res.code, 0);
    assertEquals(defDeps.nowIso().includes("T"), true);
    defDeps.log("benchmark smoke log");
    defDeps.removeDir(`${tmpDir}/does-not-exist`);
    await assertRejects(() => main(["--levain-home", `${tmpDir}/missing-home`]), Error, "launcher not found");
  } finally {
    defDeps.removeDir(tmpDir);
  }
});
