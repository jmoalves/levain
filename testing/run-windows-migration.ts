#!/usr/bin/env -S deno run --allow-all
/**
 * testing/run-windows-migration.ts
 *
 * Automated Windows migration test runner for Levain (v0.93.1 -> v1.1.x).
 *
 * Reuses the generic two-variable SSH contract from testing/run-windows-tests.ts:
 *   - LEVAIN_TEST_SSH_CONFIG: path to an ssh_config file
 *   - LEVAIN_TEST_HOST: host alias defined in that ssh_config
 *
 * When either variable is unset (or the config file does not exist), the runner
 * skips cleanly (exit 0) with a clear explanation pointing to AGENTS.md and testing/WINDOWS.md.
 */
import * as path from "@std/path";
import {
  buildScpArgs,
  buildSshArgs,
  createDefaultDeps,
  DEFAULT_DENO_VERSION,
  formatSkipMessage,
  quoteCmdArg,
  resolveWindowsSshContract,
  type RunnerDeps,
} from "./run-windows-tests.ts";
import {
  assertSafeRepo,
  assertSafeValue,
  DEFAULT_E2E_REPO,
  DEFAULT_E2E_REPOSITORY,
  GET_DENO_CMD,
} from "./run-windows-e2e.ts";

export const MIGRATION_VERIFY_SCRIPT = path.join("testing", "e2e", "verify-migration.ts");
export const DEFAULT_BASE_VERSION = "0.93.1";
export const DEFAULT_MIGRATION_PACKAGE = "jq";

export interface MigrationRunnerOptions {
  local: boolean;
  fromSource: boolean;
  baseVersion: string;
  targetVersion?: string;
  repository: string;
  repo: string;
  testPackage: string;
  denoVersion: string;
  keepRemote: boolean;
}

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const REPO_SLUG_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
const SAFE_PKG_RE = /^[a-zA-Z0-9._+-]+$/;

function isValidRepositorySlug(slug: string): boolean {
  const parts = slug.split("/");
  return REPO_SLUG_RE.test(slug) && parts.length === 2 && !parts.some((p) => p === "." || p === "..");
}

function quoteCmdSafe(value: string): string {
  const base = quoteCmdArg(value);
  if (base.includes("=") && !base.startsWith('"')) {
    return `"${base}"`;
  }
  return base;
}

export function parseMigrationArgs(
  args: string[],
  defaultDenoVersion = DEFAULT_DENO_VERSION,
): MigrationRunnerOptions {
  let local = false;
  let explicitFromSource = false;
  let baseVersion = DEFAULT_BASE_VERSION;
  let targetVersion: string | undefined;
  let repository = DEFAULT_E2E_REPOSITORY;
  let repo = DEFAULT_E2E_REPO;
  let testPackage = DEFAULT_MIGRATION_PACKAGE;
  let denoVersion = defaultDenoVersion;
  let keepRemote = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--" && i === 0) {
      continue;
    }

    const readNext = (flag: string): string => {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing value for ${flag}.`);
      }
      i++;
      return next;
    };

    if (arg === "--local") {
      local = true;
    } else if (arg === "--from-source") {
      explicitFromSource = true;
    } else if (arg === "--keep-remote") {
      keepRemote = true;
    } else if (arg === "--base-version") {
      baseVersion = assertSafeValue(readNext("--base-version"), "--base-version");
    } else if (arg.startsWith("--base-version=")) {
      baseVersion = assertSafeValue(arg.slice("--base-version=".length), "--base-version");
    } else if (arg === "--target-version") {
      targetVersion = assertSafeValue(readNext("--target-version"), "--target-version");
    } else if (arg.startsWith("--target-version=")) {
      targetVersion = assertSafeValue(arg.slice("--target-version=".length), "--target-version");
    } else if (arg === "--repository") {
      repository = assertSafeValue(readNext("--repository"), "--repository");
    } else if (arg.startsWith("--repository=")) {
      repository = assertSafeValue(arg.slice("--repository=".length), "--repository");
    } else if (arg === "--repo") {
      repo = assertSafeRepo(readNext("--repo"));
    } else if (arg.startsWith("--repo=")) {
      repo = assertSafeRepo(arg.slice("--repo=".length));
    } else if (arg === "--package") {
      testPackage = assertSafeValue(readNext("--package"), "--package");
    } else if (arg.startsWith("--package=")) {
      testPackage = assertSafeValue(arg.slice("--package=".length), "--package");
    } else if (arg === "--deno-version") {
      denoVersion = assertSafeValue(readNext("--deno-version"), "--deno-version");
    } else if (arg.startsWith("--deno-version=")) {
      denoVersion = assertSafeValue(arg.slice("--deno-version=".length), "--deno-version");
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (explicitFromSource && targetVersion) {
    throw new Error("Cannot combine --from-source with --target-version.");
  }
  if (!SEMVER_RE.test(baseVersion)) {
    throw new Error(`Invalid --base-version '${baseVersion}'. Expected major.minor.patch.`);
  }
  if (targetVersion && !SEMVER_RE.test(targetVersion)) {
    throw new Error(`Invalid --target-version '${targetVersion}'. Expected major.minor.patch.`);
  }
  if (!isValidRepositorySlug(repository)) {
    throw new Error(`Invalid --repository '${repository}'. Expected owner/repo.`);
  }
  if (!SAFE_PKG_RE.test(testPackage)) {
    throw new Error(`Invalid --package '${testPackage}'.`);
  }
  if (!SEMVER_RE.test(denoVersion)) {
    throw new Error(`Invalid --deno-version '${denoVersion}'. Expected major.minor.patch.`);
  }

  return {
    local,
    fromSource: !targetVersion,
    baseVersion,
    targetVersion,
    repository,
    repo,
    testPackage,
    denoVersion,
    keepRemote,
  };
}

export function buildRemoteMigrationCmdScript(params: {
  remoteDir: string;
  remoteArchive?: string;
  remoteVerifyScript?: string;
  remoteGetDenoScript?: string;
  opts: MigrationRunnerOptions;
}): string {
  const { remoteDir, remoteArchive, remoteVerifyScript, remoteGetDenoScript, opts } = params;
  const quotedRepo = quoteCmdSafe(opts.repo);
  const lines: string[] = [
    "@echo off",
    "setlocal DisableDelayedExpansion",
    `mkdir "${remoteDir}" || exit /b 1`,
    `cd /d "${remoteDir}" || exit /b 1`,
    'set "MIG_WORK_DIR=%CD%\\mig-work"',
    'mkdir "%MIG_WORK_DIR%" || exit /b 1',
  ];

  if (opts.fromSource) {
    lines.push(
      `tar -xzf "..\\${remoteArchive}" -C "." || exit /b 1`,
      `call scripts\\devLevain.cmd ${opts.denoVersion} || exit /b 1`,
      "call scripts\\levain-build.cmd target-compile || exit /b 1",
      "call scripts\\levain-build.cmd --bundle target-bundle || exit /b 1",
      `bin\\deno.exe run --allow-all "testing\\e2e\\verify-migration.ts" --work-dir "%MIG_WORK_DIR%" --base-version "${opts.baseVersion}" --compiled-dir "%CD%\\target-compile" --bundled-dir "%CD%\\target-bundle" --install-script "%CD%\\install\\install.ps1" --repository "${opts.repository}" --repo ${quotedRepo} --package "${opts.testPackage}" || exit /b 1`,
    );
  } else {
    lines.push(
      'mkdir "bin" || exit /b 1',
      `call "..\\${remoteGetDenoScript}" "%CD%\\bin" ${opts.denoVersion} || exit /b 1`,
      `bin\\deno.exe run --allow-all "..\\${remoteVerifyScript}" --work-dir "%MIG_WORK_DIR%" --base-version "${opts.baseVersion}" --target-version "${opts.targetVersion}" --repository "${opts.repository}" --repo ${quotedRepo} --package "${opts.testPackage}" || exit /b 1`,
    );
  }

  lines.push("endlocal");
  return lines.join("\r\n") + "\r\n";
}

export function buildRemoteMigrationCleanupCommand(uploadedFiles: string[], remoteDir: string): string {
  const parts: string[] = [`if exist "${remoteDir}" rmdir /s /q "${remoteDir}"`];
  for (const file of uploadedFiles) {
    parts.push(`if exist "${file}" del /f /q "${file}"`);
  }
  return parts.join(" & ");
}

export async function runWindowsMigration(
  opts: MigrationRunnerOptions,
  deps: RunnerDeps,
): Promise<{ status: "passed" | "skipped" | "failed"; exitCode: number }> {
  const { logger } = deps;

  if (opts.local) {
    if (deps.os !== "windows") {
      logger.error(
        `ERROR: --local requires Windows (current platform: ${deps.os}). ` +
          `To run on a remote Windows machine over SSH, configure LEVAIN_TEST_SSH_CONFIG and LEVAIN_TEST_HOST (see AGENTS.md and testing/WINDOWS.md).`,
      );
      return { status: "failed", exitCode: 1 };
    }

    const localTempDir = deps.makeTempDir();
    const workDir = path.join(localTempDir, "mig-work");
    try {
      const verifyArgs = [
        "run",
        "--allow-all",
        MIGRATION_VERIFY_SCRIPT,
        "--work-dir",
        workDir,
        "--base-version",
        opts.baseVersion,
        "--repository",
        opts.repository,
        "--repo",
        opts.repo,
        "--package",
        opts.testPackage,
      ];

      if (opts.fromSource) {
        const devRes = await deps.runCommand("cmd.exe", ["/c", "scripts\\devLevain.cmd", opts.denoVersion], true);
        if (devRes.code !== 0) return { status: "failed", exitCode: devRes.code };
        const compileDir = path.join(localTempDir, "target-compile");
        const bundleDir = path.join(localTempDir, "target-bundle");
        const buildCompileRes = await deps.runCommand("cmd.exe", ["/c", "scripts\\levain-build.cmd", compileDir], true);
        if (buildCompileRes.code !== 0) return { status: "failed", exitCode: buildCompileRes.code };
        const buildBundleRes = await deps.runCommand(
          "cmd.exe",
          ["/c", "scripts\\levain-build.cmd", "--bundle", bundleDir],
          true,
        );
        if (buildBundleRes.code !== 0) return { status: "failed", exitCode: buildBundleRes.code };
        verifyArgs.push(
          "--compiled-dir",
          compileDir,
          "--bundled-dir",
          bundleDir,
          "--install-script",
          path.join("install", "install.ps1"),
        );
      } else {
        verifyArgs.push("--target-version", opts.targetVersion!);
      }

      const verifyRes = await deps.runCommand(Deno.execPath(), verifyArgs, true);
      return { status: verifyRes.code === 0 ? "passed" : "failed", exitCode: verifyRes.code };
    } finally {
      if (!opts.keepRemote) {
        deps.removePath(localTempDir);
      } else {
        logger.log(`Keeping local migration test directory: ${localTempDir}`);
      }
    }
  }

  const resolution = resolveWindowsSshContract(deps.getEnv, deps.fileExists);
  if (!resolution.ok) {
    logger.log(formatSkipMessage(resolution));
    return { status: "skipped", exitCode: 0 };
  }

  const { contract } = resolution;
  const runId = deps.generateRunId();
  const remoteDir = `levain-mig-${runId}`;
  const remoteArchive = `${remoteDir}.tar.gz`;
  const remoteScript = `${remoteDir}.cmd`;
  const remoteVerifyScript = `${remoteDir}-verify-migration.ts`;
  const remoteGetDenoScript = `${remoteDir}-get-deno.cmd`;
  const localTempDir = deps.makeTempDir();
  const localArchive = path.join(localTempDir, remoteArchive);
  const localScript = path.join(localTempDir, remoteScript);
  const uploadedFiles: string[] = [remoteScript];

  try {
    if (opts.fromSource) {
      logger.log(`Packaging workspace snapshot for remote Windows migration E2E run (${runId})...`);
      await deps.createWorkspaceArchive(localArchive);
      uploadedFiles.push(remoteArchive);
      const scpArchiveRes = await deps.runCommand("scp", buildScpArgs(contract, localArchive, remoteArchive), true);
      if (scpArchiveRes.code !== 0) {
        return { status: "failed", exitCode: scpArchiveRes.code };
      }
    } else {
      uploadedFiles.push(remoteVerifyScript, remoteGetDenoScript);
      const scpVerifyRes = await deps.runCommand(
        "scp",
        buildScpArgs(contract, MIGRATION_VERIFY_SCRIPT, remoteVerifyScript),
        true,
      );
      if (scpVerifyRes.code !== 0) {
        return { status: "failed", exitCode: scpVerifyRes.code };
      }
      const scpDenoRes = await deps.runCommand(
        "scp",
        buildScpArgs(contract, GET_DENO_CMD, remoteGetDenoScript),
        true,
      );
      if (scpDenoRes.code !== 0) {
        return { status: "failed", exitCode: scpDenoRes.code };
      }
    }

    const scriptContent = buildRemoteMigrationCmdScript({
      remoteDir,
      remoteArchive: opts.fromSource ? remoteArchive : undefined,
      remoteVerifyScript: opts.fromSource ? undefined : remoteVerifyScript,
      remoteGetDenoScript: opts.fromSource ? undefined : remoteGetDenoScript,
      opts,
    });
    deps.writeTextFile(localScript, scriptContent);

    const scpScriptRes = await deps.runCommand("scp", buildScpArgs(contract, localScript, remoteScript), true);
    if (scpScriptRes.code !== 0) {
      return { status: "failed", exitCode: scpScriptRes.code };
    }

    logger.log("Executing Windows migration E2E suite on remote host via ssh -F (cmd.exe)...");
    const sshRes = await deps.runCommand("ssh", buildSshArgs(contract, `cmd /c "${remoteScript}"`), true);
    if (sshRes.code !== 0) {
      return { status: "failed", exitCode: sshRes.code };
    }

    return { status: "passed", exitCode: 0 };
  } finally {
    if (!opts.keepRemote) {
      const cleanupCmd = buildRemoteMigrationCleanupCommand(uploadedFiles, remoteDir);
      await deps.runCommand("ssh", buildSshArgs(contract, cleanupCmd), false);
    } else {
      logger.log(`Keeping remote migration directory: ${remoteDir}`);
    }
    deps.removePath(localTempDir);
  }
}

export async function main() {
  const envDenoVersion = Deno.env.get("LEVAIN_TEST_DENO_VERSION")?.trim() || DEFAULT_DENO_VERSION;
  const opts = parseMigrationArgs(Deno.args, envDenoVersion);
  const result = await runWindowsMigration(opts, createDefaultDeps());
  Deno.exit(result.exitCode);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("Unexpected error:", err instanceof Error ? err.message : String(err));
    Deno.exit(1);
  });
}
