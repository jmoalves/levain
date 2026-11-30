/**
 * testing/benchmark/suite.ts
 *
 * Frozen, versioned benchmark suite definition (`levain-bench-1.0`).
 *
 * IMMUTABILITY CONTRACT:
 * Never alter the corpus size, recipe structure, or target commands of an
 * already-published suite ID (`levain-bench-1.0`). If the benchmark workload
 * needs to evolve in the future, bump `BENCHMARK_SUITE_ID` to `levain-bench-2.0`
 * so historical charts and release comparisons never mix incompatible suites.
 */

export const BENCHMARK_SUITE_ID = "levain-bench-1.0";
export const BENCHMARK_SUITE_RECIPE_COUNT = 300;
export const BENCHMARK_INFO_TARGET = "bench-app-001";
export const BENCHMARK_EXPLAIN_TARGET = "bench-stack";

export interface GeneratedRecipeFile {
  relativeDir: string;
  fileName: string;
  content: string;
}

/**
 * Generates the exact 300-recipe deterministic corpus for `levain-bench-1.0`.
 * Uses only core YAML syntax supported across both Levain v0.x (v0.93.1) and v1.x+.
 */
export function buildSuiteV1Corpus(): GeneratedRecipeFile[] {
  const recipes: GeneratedRecipeFile[] = [
    {
      relativeDir: "core",
      fileName: "bench-base.levain.yaml",
      content: [
        "version: 1.0.0",
        "benchChannel: stable",
        "",
        "cmd.install:",
        "  - mkdir ${baseDir}/bin",
        "  - mkdir ${baseDir}/conf",
        "  - echo bench-base ready",
        "",
        "cmd.env:",
        "  - addPath ${baseDir}/bin",
        "  - setEnv BENCH_BASE_HOME ${baseDir}",
        "",
      ].join("\n"),
    },
    {
      relativeDir: "core",
      fileName: "bench-tool.levain.yaml",
      content: [
        "version: 2.1.0",
        "dependencies:",
        "  - bench-base",
        "",
        "cmd.install:",
        "  - mkdir ${baseDir}/bin",
        "  - echo using ${pkg.bench-base.baseDir}",
        "",
        "cmd.env:",
        "  - addPath ${baseDir}/bin",
        "  - setEnv BENCH_TOOL_HOME ${baseDir}",
        "",
      ].join("\n"),
    },
    {
      relativeDir: "core",
      fileName: "bench-sdk.levain.yaml",
      content: [
        "version: 21.0.1",
        "dependencies:",
        "  - bench-base",
        "  - bench-tool",
        "",
        "cmd.install:",
        "  - mkdir ${baseDir}/bin",
        "  - mkdir ${baseDir}/lib",
        "  - echo sdk configured with ${pkg.bench-tool.baseDir}",
        "",
        "cmd.env:",
        "  - addPath ${baseDir}/bin",
        "  - setEnv BENCH_SDK_HOME ${baseDir}",
        "",
      ].join("\n"),
    },
    {
      relativeDir: "core",
      fileName: "bench-runtime.levain.yaml",
      content: [
        "version: 3.9.0",
        "dependencies:",
        "  - bench-sdk",
        "",
        "cmd.install:",
        "  - mkdir ${baseDir}/bin",
        "  - mkdir ${baseDir}/cache",
        "  - echo runtime configured with ${pkg.bench-sdk.baseDir}",
        "",
        "cmd.env:",
        "  - addPath ${baseDir}/bin",
        "  - setEnv BENCH_RUNTIME_HOME ${baseDir}",
        "",
      ].join("\n"),
    },
    {
      relativeDir: "core",
      fileName: "bench-stack.levain.yaml",
      content: [
        "version: 1.0.0",
        "dependencies:",
        "  - bench-runtime",
        "  - bench-tool",
        "",
        "cmd.install:",
        "  - mkdir ${baseDir}/workspace",
        "  - echo stack ready with ${pkg.bench-runtime.baseDir} and ${pkg.bench-tool.baseDir}",
        "",
        "cmd.env:",
        "  - addPath ${baseDir}/workspace",
        "  - setEnv BENCH_STACK_HOME ${baseDir}",
        "",
      ].join("\n"),
    },
  ];

  const remaining = BENCHMARK_SUITE_RECIPE_COUNT - recipes.length; // 295
  const depPool = ["bench-base", "bench-tool", "bench-sdk", "bench-runtime"];

  for (let i = 1; i <= remaining; i++) {
    const groupIdx = ((i - 1) % 15) + 1;
    const groupDir = `group-${String(groupIdx).padStart(2, "0")}`;
    const id = String(i).padStart(3, "0");
    const name = `bench-app-${id}`;
    const major = (i % 5) + 1;
    const minor = (i * 3) % 10;
    const patch = i % 7;
    const primaryDep = depPool[i % depPool.length];
    const extraDep = i % 4 === 0 ? "bench-base" : undefined;

    const deps = extraDep && extraDep !== primaryDep ? [primaryDep, extraDep] : [primaryDep];
    const lines = [
      `version: ${major}.${minor}.${patch}`,
      `benchGroup: ${groupDir}`,
      "dependencies:",
      ...deps.map((d) => `  - ${d}`),
      "",
      "cmd.install:",
      "  - mkdir ${baseDir}/bin",
      `  - echo installing ${name} v${major}.${minor}.${patch}`,
      "",
      "cmd.env:",
      "  - addPath ${baseDir}/bin",
      `  - setEnv BENCH_APP_${id}_HOME \${baseDir}`,
      "",
    ];

    recipes.push({
      relativeDir: groupDir,
      fileName: `${name}.levain.yaml`,
      content: lines.join("\n"),
    });
  }

  return recipes;
}

export function materializeSuiteCorpus(
  targetDir: string,
  deps: {
    isWindows: boolean;
    mkdirRecursive: (dirPath: string) => void;
    writeTextFile: (filePath: string, content: string) => void;
  },
): number {
  const sep = deps.isWindows ? "\\" : "/";
  const base = targetDir.replace(/[\\/]+$/, "");
  const recipes = buildSuiteV1Corpus();
  const createdDirs = new Set<string>();

  for (const recipe of recipes) {
    const dirPath = `${base}${sep}${recipe.relativeDir}`;
    if (!createdDirs.has(dirPath)) {
      deps.mkdirRecursive(dirPath);
      createdDirs.add(dirPath);
    }
    deps.writeTextFile(`${dirPath}${sep}${recipe.fileName}`, recipe.content);
  }

  return recipes.length;
}
