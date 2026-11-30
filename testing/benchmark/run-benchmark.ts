#!/usr/bin/env -S deno run --no-config --allow-all
/**
 * testing/benchmark/run-benchmark.ts
 *
 * Reproducible, 100% local Windows CLI benchmark runner for Levain.
 * By default runs the frozen, versioned `levain-bench-1.0` suite (300 fixed
 * synthetic YAML recipes, zero external dependencies or network noise) so
 * results stay strictly comparable across Levain releases over time.
 *
 * Optional `--catalog-dir <path>` lets contributors benchmark a custom or
 * corporate catalog locally (tagged as suite `custom`).
 *
 * Zero external imports so it runs directly in GitHub Actions via
 * `deno run --no-config --allow-all`.
 */

import {
  BENCHMARK_EXPLAIN_TARGET,
  BENCHMARK_INFO_TARGET,
  BENCHMARK_SUITE_ID,
  materializeSuiteCorpus,
} from "./suite.ts";
import {
  type ArtifactSizes,
  type BenchmarkMetricResult,
  type BenchmarkSnapshot,
  type BuildMode,
  computeStats,
  formatBytes,
  formatDurationMs,
  isV1OrNewer,
  round1,
} from "./types.ts";

export interface BenchmarkCliOptions {
  levainHome: string;
  catalogDir?: string;
  infoPkg?: string;
  explainPkg?: string;
  version?: string;
  buildMode?: BuildMode;
  iterations: number;
  warmup: number;
  runner: string;
  releaseZipBytes?: number;
  outputJson?: string;
  outputMd?: string;
}

export interface BenchmarkCase {
  id: string;
  label: string;
  args: string[];
  minMajor: number;
  validateStdout?: (stdout: string) => void;
}

export interface DetectedRuntime {
  launcherPath: string;
  buildMode: BuildMode;
  version: string;
  artifacts: ArtifactSizes;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface BenchmarkDeps {
  isWindows: boolean;
  env: Record<string, string>;
  statSize: (filePath: string) => number | undefined;
  exists: (filePath: string) => boolean;
  readTextFile: (filePath: string) => string;
  writeTextFile: (filePath: string, content: string) => void;
  mkdirRecursive: (dirPath: string) => void;
  readDirEntries: (dirPath: string) => Array<{ name: string; isDirectory: boolean; isFile: boolean }>;
  makeTempDir: (prefix: string) => string;
  removeDir: (dirPath: string) => void;
  execCommand: (cmd: string, args: string[], env: Record<string, string>) => Promise<ExecResult>;
  nowIso: () => string;
  log: (line: string) => void;
}

export function joinPath(isWindows: boolean, ...parts: string[]): string {
  const sep = isWindows ? "\\" : "/";
  const cleaned = parts
    .filter((p) => p.length > 0)
    .map((p, idx) => {
      const normalized = p.replace(/[\\/]+/g, sep);
      if (idx === 0) return normalized.replace(/[\\/]+$/, "");
      return normalized.replace(/^[\\/]+|[\\/]+$/g, "");
    });
  return cleaned.join(sep);
}

export function extractRecipeVersion(yamlContent: string): string | undefined {
  const match = yamlContent.match(/^\s*version\s*:\s*['"]?([0-9]+\.[0-9]+\.[0-9]+[^\s'"]*)['"]?/m);
  return match ? match[1] : undefined;
}

export function parseBenchmarkArgs(args: string[], defaultHome: string): BenchmarkCliOptions {
  const opts: BenchmarkCliOptions = {
    levainHome: defaultHome,
    iterations: 5,
    warmup: 1,
    runner: "windows-latest",
  };

  const takeValue = (flag: string, idx: number): string => {
    if (idx + 1 >= args.length || !args[idx + 1]) {
      throw new Error(`Missing value for ${flag}`);
    }
    return args[idx + 1];
  };

  const parsePositiveInt = (raw: string, flag: string, min: number, max: number): number => {
    const num = Number(raw);
    if (!Number.isInteger(num) || num < min || num > max) {
      throw new Error(`Invalid integer '${raw}' for ${flag} (expected ${min}..${max})`);
    }
    return num;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--" && i === 0) continue;
    switch (arg) {
      case "--levain-home":
        opts.levainHome = takeValue(arg, i++);
        break;
      case "--catalog-dir":
        opts.catalogDir = takeValue(arg, i++);
        break;
      case "--info-pkg":
        opts.infoPkg = takeValue(arg, i++).trim();
        break;
      case "--explain-pkg":
        opts.explainPkg = takeValue(arg, i++).trim();
        break;
      case "--version":
        opts.version = takeValue(arg, i++).trim().replace(/^v/i, "");
        break;
      case "--build-mode": {
        const mode = takeValue(arg, i++).trim().toLowerCase();
        if (mode !== "compile" && mode !== "bundle") {
          throw new Error(`Invalid --build-mode '${mode}' (expected compile or bundle)`);
        }
        opts.buildMode = mode;
        break;
      }
      case "--iterations":
        opts.iterations = parsePositiveInt(takeValue(arg, i++), arg, 1, 20);
        break;
      case "--warmup":
        opts.warmup = parsePositiveInt(takeValue(arg, i++), arg, 0, 5);
        break;
      case "--runner":
        opts.runner = takeValue(arg, i++).trim();
        break;
      case "--release-zip-bytes":
        opts.releaseZipBytes = parsePositiveInt(takeValue(arg, i++), arg, 1, Number.MAX_SAFE_INTEGER);
        break;
      case "--output-json":
        opts.outputJson = takeValue(arg, i++);
        break;
      case "--output-md":
        opts.outputMd = takeValue(arg, i++);
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

export function detectInstalledRuntime(
  levainHome: string,
  deps: Pick<BenchmarkDeps, "isWindows" | "statSize" | "exists" | "readTextFile">,
  overrides: { version?: string; buildMode?: BuildMode; releaseZipBytes?: number } = {},
): DetectedRuntime {
  const levainDir = joinPath(deps.isWindows, levainHome, "levain");
  const buildDir = joinPath(deps.isWindows, levainDir, "build");
  const launcherPath = joinPath(deps.isWindows, levainDir, deps.isWindows ? "levain.cmd" : "levain.sh");
  if (!deps.exists(launcherPath)) {
    throw new Error(`Levain launcher not found at ${launcherPath}`);
  }

  const exePath = joinPath(deps.isWindows, buildDir, "levain.exe");
  const denoPath = joinPath(deps.isWindows, buildDir, "deno.exe");
  const bundlePath = joinPath(deps.isWindows, buildDir, "levain.bundle.js");

  const levainExeBytes = deps.statSize(exePath);
  const denoExeBytes = deps.statSize(denoPath);
  const bundleJsBytes = deps.statSize(bundlePath);

  let detectedMode: BuildMode;
  if (levainExeBytes !== undefined && bundleJsBytes === undefined) {
    detectedMode = "compile";
  } else if (denoExeBytes !== undefined && bundleJsBytes !== undefined) {
    detectedMode = "bundle";
  } else if (levainExeBytes !== undefined) {
    detectedMode = "compile";
  } else {
    throw new Error(`Neither levain.exe nor deno.exe + levain.bundle.js found under ${buildDir}`);
  }

  const buildMode = overrides.buildMode ?? detectedMode;
  if (overrides.buildMode && overrides.buildMode !== detectedMode) {
    throw new Error(`Expected build mode '${overrides.buildMode}', but installation at ${buildDir} is '${detectedMode}'`);
  }

  let version = overrides.version;
  if (!version) {
    const recipeCandidates = [
      joinPath(deps.isWindows, buildDir, "recipes", "levain.levain.yaml"),
      joinPath(deps.isWindows, levainDir, "recipes", "levain.levain.yaml"),
    ];
    for (const recipePath of recipeCandidates) {
      if (deps.exists(recipePath)) {
        version = extractRecipeVersion(deps.readTextFile(recipePath));
        if (version) break;
      }
    }
  }
  if (!version) {
    throw new Error(`Could not detect Levain version under ${levainDir}; pass --version <X.Y.Z>`);
  }

  const artifacts: ArtifactSizes = buildMode === "compile"
    ? {
      runtimeMode: "compile",
      runtimeBytes: levainExeBytes ?? 0,
      levainExeBytes,
      ...(overrides.releaseZipBytes !== undefined ? { releaseZipBytes: overrides.releaseZipBytes } : {}),
    }
    : {
      runtimeMode: "bundle",
      runtimeBytes: (denoExeBytes ?? 0) + (bundleJsBytes ?? 0),
      denoExeBytes,
      bundleJsBytes,
      ...(overrides.releaseZipBytes !== undefined ? { releaseZipBytes: overrides.releaseZipBytes } : {}),
    };

  return { launcherPath, buildMode, version, artifacts };
}

export function countCatalogRecipes(
  catalogDir: string,
  deps: Pick<BenchmarkDeps, "isWindows" | "readDirEntries">,
): number {
  let count = 0;
  const walk = (dir: string) => {
    for (const entry of deps.readDirEntries(dir)) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      if (entry.isFile && entry.name.endsWith(".levain.yaml")) {
        count++;
      } else if (entry.isDirectory) {
        walk(joinPath(deps.isWindows, dir, entry.name));
      }
    }
  };
  walk(catalogDir);
  return count;
}

export function buildBenchCases(
  infoTarget = BENCHMARK_INFO_TARGET,
  explainTarget = BENCHMARK_EXPLAIN_TARGET,
): BenchmarkCase[] {
  return [
    {
      id: "startup",
      label: "Startup (`levain`)",
      args: [],
      minMajor: 0,
    },
    {
      id: "catalog_list",
      label: "Catalog scan (`list`)",
      args: ["--skip-levain-updates", "list"],
      minMajor: 0,
    },
    {
      id: "info_pkg",
      label: `Package info (\`info ${infoTarget}\`)`,
      args: ["--skip-levain-updates", "info", infoTarget],
      minMajor: 0,
    },
    {
      id: "explain_pkg",
      label: `Playbook (\`explain ${explainTarget}\`)`,
      args: ["--skip-levain-updates", "explain", explainTarget],
      minMajor: 0,
    },
    {
      id: "info_json",
      label: `JSON query (\`info --json ${infoTarget}\`)`,
      args: ["--skip-levain-updates", "info", "--json", infoTarget],
      minMajor: 1,
      validateStdout: (stdout: string) => {
        const parsed = JSON.parse(stdout.trim());
        if (!parsed || typeof parsed !== "object" || !parsed.packages) {
          throw new Error("Expected valid JSON with 'packages' field from 'levain info --json'");
        }
      },
    },
    {
      id: "activate_cmd",
      label: "Shell activate (`_activate-machine cmd`)",
      args: ["--skip-levain-updates", "_activate-machine", "cmd", "--shell", "cmd", "levain"],
      minMajor: 1,
      validateStdout: (stdout: string) => {
        if (!stdout.includes("LEVAIN_CURRENT")) {
          throw new Error("Expected 'LEVAIN_CURRENT' output from '_activate-machine cmd'");
        }
      },
    },
  ];
}

export function buildIsolatedBenchmarkConfig(levainHome: string, catalogDir: string, todayIso: string): string {
  const today = todayIso.slice(0, 10);
  const isWinPath = levainHome.includes("\\") || /^[A-Za-z]:/.test(levainHome);
  const cfg = {
    repos: [catalogDir],
    defaultPackage: "levain",
    cacheDir: joinPath(isWinPath, levainHome, ".levain", "cache"),
    lastUpdateCheck: today,
    lastAutoClean: today,
    autoUpdate: false,
    shellCheckForUpdate: false,
    levainHome,
  };
  return JSON.stringify(cfg, null, 2);
}

export async function runBenchmark(
  opts: BenchmarkCliOptions,
  deps: BenchmarkDeps,
): Promise<BenchmarkSnapshot> {
  const runtime = detectInstalledRuntime(opts.levainHome, deps, {
    version: opts.version,
    buildMode: opts.buildMode,
    releaseZipBytes: opts.releaseZipBytes,
  });

  const nowIso = deps.nowIso();
  const benchProfileDir = deps.makeTempDir("levain-bench-profile-");
  let syntheticCatalogDir: string | undefined;

  try {
    let suite: string;
    let catalogDir: string;
    let catalogPackages: number;
    let infoTarget: string;
    let explainTarget: string;

    if (opts.catalogDir) {
      if (!deps.exists(opts.catalogDir)) {
        throw new Error(`Specified --catalog-dir does not exist: ${opts.catalogDir}`);
      }
      suite = "custom";
      catalogDir = opts.catalogDir;
      catalogPackages = countCatalogRecipes(catalogDir, deps);
      infoTarget = opts.infoPkg ?? "git";
      explainTarget = opts.explainPkg ?? "maven-latest";
    } else {
      suite = BENCHMARK_SUITE_ID;
      syntheticCatalogDir = deps.makeTempDir("levain-bench-corpus-");
      catalogDir = syntheticCatalogDir;
      catalogPackages = materializeSuiteCorpus(catalogDir, deps);
      infoTarget = opts.infoPkg ?? BENCHMARK_INFO_TARGET;
      explainTarget = opts.explainPkg ?? BENCHMARK_EXPLAIN_TARGET;
    }

    const configFile = joinPath(deps.isWindows, benchProfileDir, "levain.config.json");
    deps.writeTextFile(configFile, buildIsolatedBenchmarkConfig(opts.levainHome, catalogDir, nowIso));

    const runEnv: Record<string, string> = {
      ...deps.env,
      USERPROFILE: benchProfileDir,
      HOME: benchProfileDir,
      LEVAIN_GIT_UPDATE_TTL_SECONDS: "86400",
      NO_COLOR: "true",
      DENO_NO_UPDATE_CHECK: "true",
    };

    const invoke = (cliArgs: string[]): Promise<ExecResult> => {
      if (deps.isWindows) {
        return deps.execCommand("cmd.exe", ["/d", "/c", runtime.launcherPath, ...cliArgs], runEnv);
      }
      return deps.execCommand(runtime.launcherPath, cliArgs, runEnv);
    };

    const v1Plus = isV1OrNewer(runtime.version);
    const cases = buildBenchCases(infoTarget, explainTarget);
    const metrics: BenchmarkMetricResult[] = [];

    deps.log(
      `=== Levain Benchmark v${runtime.version} (${runtime.buildMode}) [${suite}] on ${opts.runner} ` +
        `[${catalogPackages} recipes, warmup=${opts.warmup}, iterations=${opts.iterations}]`,
    );

    for (const benchCase of cases) {
      if (benchCase.minMajor >= 1 && !v1Plus) {
        metrics.push({
          id: benchCase.id,
          label: benchCase.label,
          supported: false,
          medianMs: null,
          minMs: null,
          maxMs: null,
          meanMs: null,
          samplesMs: [],
          skipReason: `Requires Levain >= ${benchCase.minMajor}.0.0`,
        });
        deps.log(`  - ${benchCase.id}: skipped (requires >= v${benchCase.minMajor}.0.0)`);
        continue;
      }

      for (let w = 0; w < opts.warmup; w++) {
        const res = await invoke(benchCase.args);
        if (res.code !== 0) {
          throw new Error(
            `Benchmark warmup failed for '${benchCase.id}' (exit ${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
          );
        }
        if (benchCase.validateStdout) {
          benchCase.validateStdout(res.stdout);
        }
      }

      const samplesMs: number[] = [];
      for (let iter = 0; iter < opts.iterations; iter++) {
        const res = await invoke(benchCase.args);
        if (res.code !== 0) {
          throw new Error(
            `Benchmark iteration ${iter + 1} failed for '${benchCase.id}' (exit ${res.code}): ${
              res.stderr.trim() || res.stdout.trim()
            }`,
          );
        }
        if (benchCase.validateStdout) {
          benchCase.validateStdout(res.stdout);
        }
        samplesMs.push(round1(res.durationMs));
      }

      const stats = computeStats(samplesMs);
      metrics.push({
        id: benchCase.id,
        label: benchCase.label,
        supported: true,
        ...stats,
        samplesMs,
      });
      deps.log(
        `  - ${benchCase.id}: median=${formatDurationMs(stats.medianMs)} ` +
          `(min=${formatDurationMs(stats.minMs)}, max=${formatDurationMs(stats.maxMs)})`,
      );
    }

    const snapshot: BenchmarkSnapshot = {
      schemaVersion: 1,
      suite,
      version: runtime.version,
      buildMode: runtime.buildMode,
      runner: opts.runner,
      recordedAt: nowIso,
      iterations: opts.iterations,
      warmup: opts.warmup,
      catalogPackages,
      artifacts: runtime.artifacts,
      metrics,
    };

    if (opts.outputJson) {
      deps.writeTextFile(opts.outputJson, `${JSON.stringify(snapshot, null, 2)}\n`);
    }
    if (opts.outputMd) {
      deps.writeTextFile(opts.outputMd, `${formatSingleRunMarkdown(snapshot)}\n`);
    }

    return snapshot;
  } finally {
    deps.removeDir(benchProfileDir);
    if (syntheticCatalogDir) {
      deps.removeDir(syntheticCatalogDir);
    }
  }
}

export function formatSingleRunMarkdown(snapshot: BenchmarkSnapshot): string {
  const lines = [
    `### Levain Benchmark — v${snapshot.version} (\`${snapshot.buildMode}\` · \`${snapshot.suite}\` · \`${snapshot.runner}\`)`,
    "",
    `> Suite: **\`${snapshot.suite}\`** (**${snapshot.catalogPackages} recipes**) | Warmup: ${snapshot.warmup} | Median of **${snapshot.iterations} runs**`,
    "",
    "| Benchmark | Median | Min | Max |",
    "| :--- | :---: | :---: | :---: |",
  ];

  for (const metric of snapshot.metrics) {
    if (!metric.supported) {
      lines.push(`| ${metric.label} | N/A | N/A | N/A |`);
    } else {
      lines.push(
        `| ${metric.label} | **${formatDurationMs(metric.medianMs)}** | ${formatDurationMs(metric.minMs)} | ${
          formatDurationMs(metric.maxMs)
        } |`,
      );
    }
  }

  lines.push("");
  const sizeParts: string[] = [];
  if (snapshot.artifacts.runtimeMode === "compile") {
    sizeParts.push(`\`levain.exe\`: **${formatBytes(snapshot.artifacts.levainExeBytes)}**`);
  } else {
    sizeParts.push(
      `\`deno.exe\` (${formatBytes(snapshot.artifacts.denoExeBytes)}) + \`levain.bundle.js\` (${
        formatBytes(snapshot.artifacts.bundleJsBytes)
      }) = **${formatBytes(snapshot.artifacts.runtimeBytes)}**`,
    );
  }
  if (snapshot.artifacts.releaseZipBytes !== undefined) {
    sizeParts.push(`Release \`.zip\`: **${formatBytes(snapshot.artifacts.releaseZipBytes)}**`);
  }
  lines.push(`**Artifacts:** ${sizeParts.join(" · ")}`);

  return lines.join("\n");
}

export function createDefaultDeps(): BenchmarkDeps {
  const isWindows = Deno.build.os === "windows";
  return {
    isWindows,
    env: Deno.env.toObject(),
    statSize: (filePath: string) => {
      try {
        const info = Deno.statSync(filePath);
        return info.isFile ? info.size : undefined;
      } catch {
        return undefined;
      }
    },
    exists: (filePath: string) => {
      try {
        Deno.statSync(filePath);
        return true;
      } catch {
        return false;
      }
    },
    readTextFile: (filePath: string) => Deno.readTextFileSync(filePath),
    writeTextFile: (filePath: string, content: string) => Deno.writeTextFileSync(filePath, content),
    mkdirRecursive: (dirPath: string) => Deno.mkdirSync(dirPath, { recursive: true }),
    readDirEntries: (dirPath: string) =>
      [...Deno.readDirSync(dirPath)].map((e) => ({
        name: e.name,
        isDirectory: e.isDirectory,
        isFile: e.isFile,
      })),
    makeTempDir: (prefix: string) => Deno.makeTempDirSync({ prefix }),
    removeDir: (dirPath: string) => {
      try {
        Deno.removeSync(dirPath, { recursive: true });
      } catch {
        // ignore cleanup failure
      }
    },
    execCommand: async (cmd: string, args: string[], env: Record<string, string>) => {
      const start = performance.now();
      const out = await new Deno.Command(cmd, {
        args,
        env,
        stdout: "piped",
        stderr: "piped",
      }).output();
      const durationMs = performance.now() - start;
      return {
        code: out.code,
        stdout: new TextDecoder().decode(out.stdout),
        stderr: new TextDecoder().decode(out.stderr),
        durationMs,
      };
    },
    nowIso: () => new Date().toISOString(),
    log: (line: string) => console.log(line),
  };
}

export async function main(args: string[] = Deno.args): Promise<void> {
  const isWindows = Deno.build.os === "windows";
  const home = Deno.env.get("USERPROFILE") ?? Deno.env.get("HOME") ?? ".";
  const defaultHome = joinPath(isWindows, home, "levain");
  const opts = parseBenchmarkArgs(args, defaultHome);
  await runBenchmark(opts, createDefaultDeps());
}

if (import.meta.main) {
  await main();
}
