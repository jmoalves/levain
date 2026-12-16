import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { stub } from "@std/testing/mock";
import {
  buildRemoteMigrationCleanupCommand,
  buildRemoteMigrationCmdScript,
  DEFAULT_BASE_VERSION,
  DEFAULT_MIGRATION_PACKAGE,
  main,
  MIGRATION_VERIFY_SCRIPT,
  parseMigrationArgs,
  runWindowsMigration,
} from "./run-windows-migration.ts";
import { type RunnerDeps, SSH_CONFIG_ENV, SSH_HOST_ENV } from "./run-windows-tests.ts";

function createCapturedLogger() {
  const logs: string[] = [];
  const errors: string[] = [];
  return {
    logs,
    errors,
    logger: {
      log: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
      error: (...args: unknown[]) => errors.push(args.map(String).join(" ")),
    },
  };
}

function makeFakeDeps(overrides: Partial<RunnerDeps> = {}): {
  deps: RunnerDeps;
  calls: Array<{ cmd: string; args: string[] }>;
  removed: string[];
  written: Record<string, string>;
} {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const removed: string[] = [];
  const written: Record<string, string> = {};
  const { logger } = createCapturedLogger();

  const deps: RunnerDeps = {
    getEnv: (k) => {
      if (k === SSH_CONFIG_ENV) return "/tmp/fake_ssh_config";
      if (k === SSH_HOST_ENV) return "fake-win-host";
      return undefined;
    },
    fileExists: (p) => p === "/tmp/fake_ssh_config",
    os: "linux",
    runCommand: (cmd, args) => {
      calls.push({ cmd, args });
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
    createWorkspaceArchive: (archivePath) => {
      written[archivePath] = "<tar.gz>";
      return Promise.resolve();
    },
    makeTempDir: () => "/tmp/mig-local-temp",
    writeTextFile: (p, c) => {
      written[p] = c;
    },
    removePath: (p) => {
      removed.push(p);
    },
    generateRunId: () => "run123",
    logger,
    ...overrides,
  };

  return { deps, calls, removed, written };
}

Deno.test("run-windows-migration - parseMigrationArgs", async (t) => {
  await t.step("parses defaults", () => {
    const opts = parseMigrationArgs([]);
    assertEquals(opts.local, false);
    assertEquals(opts.fromSource, true);
    assertEquals(opts.baseVersion, DEFAULT_BASE_VERSION);
    assertEquals(opts.targetVersion, undefined);
    assertEquals(opts.repository, "jmoalves/levain");
    assertEquals(opts.repo, "https://github.com/jmoalves/levain-pkgs.git");
    assertEquals(opts.testPackage, DEFAULT_MIGRATION_PACKAGE);
    assertEquals(opts.denoVersion, "2.9.8");
    assertEquals(opts.keepRemote, false);
  });

  await t.step("parses space-separated and equals flags", () => {
    const opts = parseMigrationArgs([
      "--",
      "--local",
      "--keep-remote",
      "--base-version",
      "0.93.0",
      "--target-version=1.1.4",
      "--repository",
      "org/levain",
      "--repo=https://example.org/pkgs.git",
      "--package",
      "git",
      "--deno-version=2.9.9",
    ]);
    assertEquals(opts.local, true);
    assertEquals(opts.fromSource, false);
    assertEquals(opts.keepRemote, true);
    assertEquals(opts.baseVersion, "0.93.0");
    assertEquals(opts.targetVersion, "1.1.4");
    assertEquals(opts.repository, "org/levain");
    assertEquals(opts.repo, "https://example.org/pkgs.git");
    assertEquals(opts.testPackage, "git");
    assertEquals(opts.denoVersion, "2.9.9");

    const alt = parseMigrationArgs([
      "--from-source",
      "--base-version=0.93.1",
      "--repository=org/fork",
      "--repo",
      "https://example.org/r.git",
      "--package=jq",
      "--deno-version",
      "2.9.8",
    ]);
    assertEquals(alt.fromSource, true);
    assertEquals(alt.repository, "org/fork");

    const verSpace = parseMigrationArgs(["--target-version", "1.1.5"]);
    assertEquals(verSpace.targetVersion, "1.1.5");
    assertEquals(verSpace.fromSource, false);
  });

  await t.step("rejects invalid flags and combinations", () => {
    assertThrows(() => parseMigrationArgs(["--unknown"]), Error, "Unknown option");
    assertThrows(() => parseMigrationArgs(["--from-source", "--target-version", "1.1.4"]), Error, "Cannot combine");
    assertThrows(() => parseMigrationArgs(["--base-version"]), Error, "Missing value");
    assertThrows(() => parseMigrationArgs(["--base-version", "bad"]), Error, "Invalid --base-version");
    assertThrows(() => parseMigrationArgs(["--target-version", "bad"]), Error, "Invalid --target-version");
    assertThrows(() => parseMigrationArgs(["--repository", "invalid"]), Error, "Invalid --repository");
    assertThrows(() => parseMigrationArgs(["--repository", "org/.."]), Error, "Invalid --repository");
    assertThrows(() => parseMigrationArgs(["--package", "bad/pkg"]), Error, "Invalid --package");
    assertThrows(() => parseMigrationArgs(["--deno-version", "bad"]), Error, "Invalid --deno-version");
    assertThrows(() => parseMigrationArgs(["--package", "bad%pkg"]), Error, "Unsafe character");
    assertThrows(() => parseMigrationArgs(["--package=--flag"]), Error, "Missing or invalid value");
  });
});

Deno.test("run-windows-migration - buildRemoteMigrationCmdScript & cleanup", () => {
  const fromSrcScript = buildRemoteMigrationCmdScript({
    remoteDir: "levain-mig-1",
    remoteArchive: "levain-mig-1.tar.gz",
    opts: parseMigrationArgs([]),
  });
  assertStringIncludes(fromSrcScript, "scripts\\levain-build.cmd target-compile");
  assertStringIncludes(fromSrcScript, "scripts\\levain-build.cmd --bundle target-bundle");
  assertStringIncludes(fromSrcScript, '--install-script "%CD%\\install\\install.ps1"');
  assertStringIncludes(fromSrcScript, "verify-migration.ts");

  const targetVerScript = buildRemoteMigrationCmdScript({
    remoteDir: "levain-mig-2",
    remoteVerifyScript: "levain-mig-2-verify.ts",
    remoteGetDenoScript: "levain-mig-2-get-deno.cmd",
    opts: parseMigrationArgs(["--target-version", "1.1.4", "--repo", "https://example.org/pkgs.git?ref=main"]),
  });
  assertStringIncludes(targetVerScript, "levain-mig-2-get-deno.cmd");
  assertStringIncludes(targetVerScript, '--target-version "1.1.4"');
  assertStringIncludes(targetVerScript, '"https://example.org/pkgs.git?ref=main"');

  const cleanup = buildRemoteMigrationCleanupCommand(["a.cmd", "b.tar.gz"], "levain-mig-1");
  assertStringIncludes(cleanup, 'rmdir /s /q "levain-mig-1"');
  assertStringIncludes(cleanup, 'del /f /q "a.cmd"');
  assertStringIncludes(cleanup, 'del /f /q "b.tar.gz"');
});

Deno.test("run-windows-migration - runWindowsMigration SSH, skip, and local modes", async (t) => {
  await t.step("skips cleanly with exit 0 when SSH contract env vars are unset", async () => {
    const cap = createCapturedLogger();
    const { deps } = makeFakeDeps({
      getEnv: () => undefined,
      logger: cap.logger,
    });
    const res = await runWindowsMigration(parseMigrationArgs([]), deps);
    assertEquals(res, { status: "skipped", exitCode: 0 });
    assertStringIncludes(cap.logs.join("\n"), "SKIP:");
  });

  await t.step("runs remote SSH migration from source and cleans up", async () => {
    const { deps, calls, removed } = makeFakeDeps();
    const res = await runWindowsMigration(parseMigrationArgs([]), deps);
    assertEquals(res, { status: "passed", exitCode: 0 });
    assertEquals(calls.length, 4); // scp archive, scp script, ssh run, ssh cleanup
    assertEquals(removed, ["/tmp/mig-local-temp"]);
  });

  await t.step("runs remote SSH migration with --target-version and --keep-remote", async () => {
    const { deps, calls } = makeFakeDeps();
    const res = await runWindowsMigration(
      parseMigrationArgs(["--target-version", "1.1.4", "--keep-remote"]),
      deps,
    );
    assertEquals(res, { status: "passed", exitCode: 0 });
    // scp verify, scp get-deno, scp script, ssh run (no ssh cleanup due to --keep-remote)
    assertEquals(calls.length, 4);
  });

  await t.step("propagates SCP and SSH failures in remote mode", async () => {
    for (const failAtCall of [1, 2, 3]) {
      let n = 0;
      const { deps } = makeFakeDeps({
        runCommand: () => {
          n++;
          return Promise.resolve({ code: n === failAtCall ? 7 : 0, stdout: "", stderr: "fail" });
        },
      });
      const res = await runWindowsMigration(parseMigrationArgs([]), deps);
      assertEquals(res, { status: "failed", exitCode: 7 });
    }

    for (const failAtCall of [1, 2]) {
      let n = 0;
      const { deps } = makeFakeDeps({
        runCommand: () => {
          n++;
          return Promise.resolve({ code: n === failAtCall ? 9 : 0, stdout: "", stderr: "fail" });
        },
      });
      const res = await runWindowsMigration(parseMigrationArgs(["--target-version", "1.1.4"]), deps);
      assertEquals(res, { status: "failed", exitCode: 9 });
    }
  });

  await t.step("validates --local platform check and executes local source/target flows", async () => {
    const cap = createCapturedLogger();
    const { deps: linuxDeps } = makeFakeDeps({ os: "linux", logger: cap.logger });
    const linuxRes = await runWindowsMigration(parseMigrationArgs(["--local"]), linuxDeps);
    assertEquals(linuxRes, { status: "failed", exitCode: 1 });
    assertStringIncludes(cap.errors.join("\n"), "--local requires Windows");

    // Local Windows from-source pass
    const { deps: winDeps, calls: winCalls } = makeFakeDeps({ os: "windows" });
    const winRes = await runWindowsMigration(parseMigrationArgs(["--local"]), winDeps);
    assertEquals(winRes, { status: "passed", exitCode: 0 });
    assertEquals(winCalls.length, 4); // devLevain, build compile, build bundle, deno run verify
    assertStringIncludes(winCalls[3].args.join(" "), MIGRATION_VERIFY_SCRIPT);
    assertStringIncludes(winCalls[3].args.join(" "), "--install-script");

    // Local Windows --target-version + --keep-remote
    const { deps: winTargetDeps, calls: winTargetCalls } = makeFakeDeps({ os: "windows" });
    const winTargetRes = await runWindowsMigration(
      parseMigrationArgs(["--local", "--target-version", "1.1.4", "--keep-remote"]),
      winTargetDeps,
    );
    assertEquals(winTargetRes, { status: "passed", exitCode: 0 });
    assertEquals(winTargetCalls.length, 1);

    // Local Windows build step failures
    for (const failAt of [1, 2, 3, 4]) {
      let count = 0;
      const { deps: failDeps } = makeFakeDeps({
        os: "windows",
        runCommand: () => {
          count++;
          return Promise.resolve({ code: count === failAt ? 5 : 0, stdout: "", stderr: "" });
        },
      });
      const failRes = await runWindowsMigration(parseMigrationArgs(["--local"]), failDeps);
      assertEquals(failRes, { status: "failed", exitCode: 5 });
    }
  });
});

Deno.test("run-windows-migration - main skips cleanly when SSH env vars are unset", async () => {
  const exitCodes: number[] = [];
  const envStub = stub(Deno.env, "get", () => undefined);
  const exitStub = stub(Deno, "exit", (code?: number): never => {
    exitCodes.push(code ?? 0);
    return undefined as never;
  });
  const logStub = stub(console, "log", () => {});
  try {
    await main();
    assertEquals(exitCodes, [0]);
  } finally {
    logStub.restore();
    exitStub.restore();
    envStub.restore();
  }
});
