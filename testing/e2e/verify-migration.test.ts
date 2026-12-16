import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import * as path from "node:path";
import {
  buildSanitizedChildEnv,
  captureUserState,
  countOccurrences,
  createDefaultMigrationDeps,
  createLocalReleaseServer,
  extractRecipeVersion,
  type MigrationVerifyDeps,
  parseMigrationVerifyArgs,
  type ProcessResult,
  restoreUserState,
  verifyWindowsMigration,
} from "./verify-migration.ts";

class InMemoryFs {
  files = new Map<string, string>();
  dirs = new Set<string>();

  private norm(p: string): string {
    return path.resolve(p);
  }

  mkdirRecursive(dirPath: string): void {
    let cur = this.norm(dirPath);
    while (true) {
      this.dirs.add(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  writeTextFile(filePath: string, content: string): void {
    const full = this.norm(filePath);
    this.mkdirRecursive(path.dirname(full));
    this.files.set(full, content);
  }

  readTextFile(filePath: string): string {
    const full = this.norm(filePath);
    const val = this.files.get(full);
    if (val === undefined) throw new Error(`ENOENT: ${full}`);
    return val;
  }

  pathExists(targetPath: string, kind: "file" | "dir"): boolean {
    const full = this.norm(targetPath);
    return kind === "file" ? this.files.has(full) : this.dirs.has(full);
  }

  readDirEntries(dirPath: string): Array<{ name: string; isFile: boolean; isDirectory: boolean }> {
    const full = this.norm(dirPath);
    const prefix = full.endsWith(path.sep) ? full : full + path.sep;
    const seen = new Map<string, { name: string; isFile: boolean; isDirectory: boolean }>();

    for (const f of this.files.keys()) {
      if (f.startsWith(prefix)) {
        const rest = f.slice(prefix.length);
        const seg = rest.split(path.sep)[0];
        if (!rest.includes(path.sep)) {
          seen.set(seg, { name: seg, isFile: true, isDirectory: false });
        } else {
          seen.set(seg, { name: seg, isFile: false, isDirectory: true });
        }
      }
    }
    for (const d of this.dirs) {
      if (d.startsWith(prefix)) {
        const rest = d.slice(prefix.length);
        const seg = rest.split(path.sep)[0];
        if (seg && !seen.has(seg)) {
          seen.set(seg, { name: seg, isFile: false, isDirectory: true });
        }
      }
    }
    return [...seen.values()];
  }

  copyDirRecursive(srcDir: string, dstDir: string): void {
    const srcNorm = this.norm(srcDir);
    const dstNorm = this.norm(dstDir);
    this.mkdirRecursive(dstNorm);
    const prefix = srcNorm.endsWith(path.sep) ? srcNorm : srcNorm + path.sep;
    for (const d of [...this.dirs]) {
      if (d.startsWith(prefix)) {
        this.mkdirRecursive(path.join(dstNorm, d.slice(prefix.length)));
      }
    }
    for (const [f, content] of [...this.files.entries()]) {
      if (f.startsWith(prefix)) {
        this.writeTextFile(path.join(dstNorm, f.slice(prefix.length)), content);
      }
    }
  }

  removePath(targetPath: string): void {
    const full = this.norm(targetPath);
    const prefix = full.endsWith(path.sep) ? full : full + path.sep;
    this.files.delete(full);
    this.dirs.delete(full);
    for (const f of [...this.files.keys()]) {
      if (f.startsWith(prefix)) this.files.delete(f);
    }
    for (const d of [...this.dirs]) {
      if (d.startsWith(prefix)) this.dirs.delete(d);
    }
  }
}

Deno.test("verify-migration - argument parsing and text helpers", () => {
  const srcOpts = parseMigrationVerifyArgs([
    "--work-dir",
    "/tmp/mig-work",
    "--compiled-dir",
    "/tmp/compile",
    "--bundled-dir",
    "/tmp/bundle",
    "--base-version",
    "0.93.1",
    "--repository",
    "jmoalves/levain",
    "--repo",
    "https://example.org/pkgs.git",
    "--package",
    "jq",
  ]);
  assertEquals(srcOpts.baseVersion, "0.93.1");
  assertEquals(srcOpts.targetVersion, undefined);
  assertEquals(srcOpts.testPackage, "jq");

  const pubOpts = parseMigrationVerifyArgs([
    "--work-dir=/tmp/mig-work",
    "--target-version=1.1.4",
    "--base-version=0.93.1",
    "--repository=org/levain",
    "--repo=https://example.org/r.git",
    "--package=git",
  ]);
  assertEquals(pubOpts.targetVersion, "1.1.4");
  assertEquals(pubOpts.compiledSourceDir, undefined);

  const pubSpaceOpts = parseMigrationVerifyArgs([
    "--work-dir",
    "/tmp/mig-work",
    "--target-version",
    "1.1.4",
  ]);
  assertEquals(pubSpaceOpts.targetVersion, "1.1.4");

  const eqSrcOpts = parseMigrationVerifyArgs([
    "--work-dir=/tmp/mig",
    "--compiled-dir=/tmp/c",
    "--bundled-dir=/tmp/b",
    "--install-script=/tmp/install.ps1",
  ]);
  assertEquals(eqSrcOpts.compiledSourceDir, path.resolve("/tmp/c"));
  assertEquals(eqSrcOpts.bundledSourceDir, path.resolve("/tmp/b"));
  assertEquals(eqSrcOpts.installScriptPath, path.resolve("/tmp/install.ps1"));

  const spaceInstallOpts = parseMigrationVerifyArgs([
    "--work-dir",
    "/tmp/mig",
    "--compiled-dir",
    "/tmp/c",
    "--bundled-dir",
    "/tmp/b",
    "--install-script",
    "/tmp/install.ps1",
  ]);
  assertEquals(spaceInstallOpts.installScriptPath, path.resolve("/tmp/install.ps1"));

  assertThrows(() => parseMigrationVerifyArgs([]), Error, "Missing required --work-dir");
  assertThrows(() => parseMigrationVerifyArgs(["--work-dir"]), Error, "Missing value");
  assertThrows(() => parseMigrationVerifyArgs(["--unknown"]), Error, "Unknown option");
  assertThrows(() => parseMigrationVerifyArgs(["--work-dir=/tmp/w"]), Error, "Provide either --target-version");
  assertThrows(
    () => parseMigrationVerifyArgs(["--work-dir=/tmp/w", "--target-version=1.1.4", "--compiled-dir=/tmp/c"]),
    Error,
    "Cannot combine",
  );
  assertThrows(
    () =>
      parseMigrationVerifyArgs(["--work-dir=/tmp/w", "--target-version=1.1.4", "--install-script=/tmp/install.ps1"]),
    Error,
    "Cannot combine",
  );
  assertThrows(
    () => parseMigrationVerifyArgs(["--work-dir=/tmp/w", "--target-version=bad"]),
    Error,
    "Invalid --target-version",
  );
  assertThrows(
    () => parseMigrationVerifyArgs(["--work-dir=/tmp/w", "--target-version=1.1.4", "--base-version=bad"]),
    Error,
    "Invalid --base-version",
  );
  assertThrows(
    () => parseMigrationVerifyArgs(["--work-dir=/tmp/w", "--target-version=1.1.4", "--repository=bad"]),
    Error,
    "Invalid --repository",
  );
  assertThrows(
    () => parseMigrationVerifyArgs(["--work-dir=/tmp/w", "--target-version=1.1.4", "--repository=org/.."]),
    Error,
    "Invalid --repository",
  );
  assertThrows(
    () => parseMigrationVerifyArgs(["--work-dir=/tmp/w", "--target-version=1.1.4", "--repo=   "]),
    Error,
    "Missing or invalid value",
  );
  assertThrows(
    () => parseMigrationVerifyArgs(["--work-dir=/tmp/w", "--target-version=1.1.4", "--repo=https://bad&url"]),
    Error,
    "Unsafe character in --repo",
  );
  assertThrows(
    () => parseMigrationVerifyArgs(["--work-dir=/tmp/w%bad", "--target-version=1.1.4"]),
    Error,
    "Unsafe character",
  );
  assertThrows(
    () => parseMigrationVerifyArgs(["--work-dir=/tmp/w", "--target-version=1.1.4", "--package=bad/pkg"]),
    Error,
    "Invalid --package",
  );

  assertEquals(extractRecipeVersion("version: 1.1.5-SNAPSHOT\ncmd.install:\n"), "1.1.5-SNAPSHOT");
  assertEquals(extractRecipeVersion('  version: "0.93.1" # comment\n'), "0.93.1");
  assertThrows(() => extractRecipeVersion("cmd.install: []"), Error, "Could not extract version");

  assertEquals(countOccurrences("abc # >>> levain >>> def # >>> levain >>>", "# >>> levain >>>"), 2);
  assertEquals(countOccurrences("abc", ""), 0);
});

Deno.test("verify-migration - captureUserState, restoreUserState, and full migration scenario simulation", async () => {
  const fs = new InMemoryFs();
  const home = path.resolve("/mock-home");
  const temp = path.resolve("/mock-temp");
  const workDir = path.resolve("/mock-work");
  const compileSrc = path.resolve("/mock-build-compile");
  const bundleSrc = path.resolve("/mock-build-bundle");
  const psProfile = path.join(home, "Documents", "WindowsPowerShell", "Microsoft.PowerShell_profile.ps1");
  const bashrc = path.join(home, ".bashrc");

  // Pre-existing user files before migration runs
  fs.writeTextFile(bashrc, "# original bashrc\n");
  fs.writeTextFile(path.join(home, "levain.config.json"), '{"repos":[]}\n');
  fs.mkdirRecursive(path.join(temp, "levain"));
  fs.mkdirRecursive(path.join(temp, "levain", "levain-1.1.5"));

  // Populate compiled & bundled source build trees
  for (const [dir, isBundle] of [[compileSrc, false], [bundleSrc, true]] as const) {
    fs.writeTextFile(path.join(dir, "levain.cmd"), "@echo off\n");
    fs.writeTextFile(path.join(dir, "levain.ps1"), "# ps1\n");
    fs.writeTextFile(path.join(dir, "levain.sh"), "# sh\n");
    fs.writeTextFile(
      path.join(dir, "build", "recipes", "levain.levain.yaml"),
      "version: 1.1.5-SNAPSHOT\ncmd.install:\n  - activateInit\n",
    );
    if (isBundle) {
      fs.writeTextFile(path.join(dir, "build", "deno.exe"), "deno");
      fs.writeTextFile(path.join(dir, "build", "levain.bundle.js"), "bundle");
    } else {
      fs.writeTextFile(path.join(dir, "build", "levain.exe"), "exe");
    }
  }

  let autoRunReg = "";
  let pathReg = "C:\\Windows\\System32;C:\\Usuários\\João\\bin";

  const simulateInstallIntoHome = (levainHome: string, ver: string, mode: "compile" | "bundle", isV0: boolean) => {
    const baseDir = path.join(levainHome, "levain");
    if (fs.pathExists(baseDir, "dir")) {
      const bkpDir = path.join(levainHome, ".levain", "backup", "bkp-20261207-090000", "levain");
      fs.copyDirRecursive(baseDir, bkpDir);
      fs.removePath(baseDir);
    }
    fs.writeTextFile(path.join(baseDir, "levain.cmd"), "@echo off");
    if (!isV0) {
      fs.writeTextFile(path.join(baseDir, "levain.ps1"), "# ps1");
      fs.writeTextFile(path.join(baseDir, "levain.sh"), "# sh");
      fs.writeTextFile(
        psProfile,
        "# >>> levain initialize >>>\nfunction global:levain {}\n# <<< levain initialize <<<\n",
      );
      fs.writeTextFile(
        bashrc,
        "# original bashrc\n# >>> levain initialize >>>\nlevain() { :; }\n# <<< levain initialize <<<\n",
      );
      const hook = path.join(levainHome, ".levain", "levain-hook.cmd");
      autoRunReg = `@IF EXIST "${hook}" CALL "${hook}"`;
    }
    if (!pathReg.includes(baseDir)) {
      pathReg = `${baseDir};${pathReg}`;
    }
    if (mode === "bundle") {
      fs.writeTextFile(path.join(baseDir, "build", "deno.exe"), "deno");
      fs.writeTextFile(path.join(baseDir, "build", "levain.bundle.js"), "bundle");
    } else {
      fs.writeTextFile(path.join(baseDir, "build", "levain.exe"), "exe");
    }
    fs.writeTextFile(path.join(levainHome, ".levain", "registry", "levain.levain.yaml"), `version: ${ver}\n`);
  };

  const logs: string[] = [];
  const zeroParamInstallCalls: Array<
    { command: string; bundle: string | undefined; hasHome: boolean; hasRepo: boolean }
  > = [];
  const deps: MigrationVerifyDeps = {
    pathExists: (p, k) => fs.pathExists(p, k),
    readDirEntries: (p) => fs.readDirEntries(p),
    readTextFile: (p) => fs.readTextFile(p),
    writeTextFile: (p, c) => fs.writeTextFile(p, c),
    mkdirRecursive: (p) => fs.mkdirRecursive(p),
    copyDirRecursive: (s, d) => fs.copyDirRecursive(s, d),
    removePath: (p) => fs.removePath(p),
    homedir: () => home,
    tempdir: () => temp,
    logger: { log: (...a) => logs.push(a.map(String).join(" ")) },
    runProcess: (cmd: string, args: string[], env?: Record<string, string>): Promise<ProcessResult> => {
      const joined = args.join(" ");
      if (cmd === "powershell.exe") {
        if (joined.includes("MIG_REG_KEY") && !joined.includes("MIG_REG_EXISTED") && env) {
          if (env.MIG_REG_VAL === "Path") {
            return Promise.resolve({
              code: 0,
              stdout: JSON.stringify({ existed: true, regKind: "ExpandString", data: pathReg }),
              stderr: "",
            });
          }
          if (env.MIG_REG_VAL === "AutoRun") {
            return Promise.resolve({
              code: 0,
              stdout: JSON.stringify(
                autoRunReg
                  ? { existed: true, regKind: "String", data: autoRunReg }
                  : { existed: false, regKind: "String", data: "" },
              ),
              stderr: "",
            });
          }
        }
        if (joined.includes("MIG_REG_EXISTED") && env) {
          if (env.MIG_REG_VAL === "Path") {
            pathReg = env.MIG_REG_EXISTED === "true" ? env.MIG_REG_DATA : "";
          } else if (env.MIG_REG_VAL === "AutoRun") {
            autoRunReg = env.MIG_REG_EXISTED === "true" ? env.MIG_REG_DATA : "";
          }
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        }
        if (joined.includes("$PROFILE.CurrentUserCurrentHost")) {
          return Promise.resolve({ code: 0, stdout: psProfile + "\r\n", stderr: "" });
        }
        if (joined.includes("Get-ExecutionPolicy -Scope CurrentUser")) {
          return Promise.resolve({ code: 0, stdout: "Undefined\r\n", stderr: "" });
        }
        if (joined.includes("MIG_INSTALL_SCRIPT") && env) {
          zeroParamInstallCalls.push({
            command: joined,
            bundle: env.MIG_BUNDLE,
            hasHome: joined.includes("$levainHome") || env.MIG_HOME !== undefined,
            hasRepo: joined.includes("$levainRepo") || env.MIG_REPO !== undefined,
          });
          const targetHome =
            (JSON.parse(fs.readTextFile(path.join(home, "levain.config.json"))) as { levainHome: string }).levainHome;
          const existingBundle = fs.pathExists(path.join(targetHome, "levain", "build", "levain.bundle.js"), "file") &&
            !fs.pathExists(path.join(targetHome, "levain", "build", "levain.exe"), "file");
          const resolvedMode: "compile" | "bundle" = env.MIG_BUNDLE !== undefined
            ? (env.MIG_BUNDLE === "true" ? "bundle" : "compile")
            : (existingBundle ? "bundle" : "compile");
          simulateInstallIntoHome(targetHome, "1.1.5-SNAPSHOT", resolvedMode, false);
          return Promise.resolve({ code: 0, stdout: "installed-local", stderr: "" });
        }
        if (env?.MIG_URL) {
          const targetHome = env.MIG_HOME ??
            (JSON.parse(fs.readTextFile(path.join(home, "levain.config.json"))) as { levainHome: string }).levainHome;
          const existingBundle = fs.pathExists(path.join(targetHome, "levain", "build", "levain.bundle.js"), "file") &&
            !fs.pathExists(path.join(targetHome, "levain", "build", "levain.exe"), "file");
          const resolvedMode: "compile" | "bundle" = env.MIG_BUNDLE !== undefined
            ? (env.MIG_BUNDLE === "true" ? "bundle" : "compile")
            : (existingBundle ? "bundle" : "compile");
          simulateInstallIntoHome(
            targetHome,
            env.MIG_VERSION,
            resolvedMode,
            env.MIG_VERSION.startsWith("0."),
          );
          return Promise.resolve({ code: 0, stdout: "installed", stderr: "" });
        }
        if (joined.includes("MIG_ZIP_URL") && env) {
          const isBundle = env.MIG_ZIP_URL.includes("levain-bundle-");
          const outDir = path.join(env.MIG_TEMP, "levain-1.1.4");
          fs.writeTextFile(path.join(outDir, "levain.cmd"), "@echo off");
          fs.writeTextFile(path.join(outDir, "build", isBundle ? "levain.bundle.js" : "levain.exe"), "bin");
          if (isBundle) {
            fs.writeTextFile(path.join(outDir, "build", "deno.exe"), "deno");
          }
          return Promise.resolve({ code: 0, stdout: "extracted", stderr: "" });
        }
        if (joined.includes("RESTRICTED_CMDTYPE=")) {
          return Promise.resolve({
            code: 0,
            stdout: "RESTRICTED_CMDTYPE=ExternalScript\r\nRESTRICTED_BLOCKED=True\r\nRESTRICTED_CMD_RC=0\r\n",
            stderr: "",
          });
        }
        if (joined.includes("REMOTESIGNED_CMDTYPE=")) {
          return Promise.resolve({
            code: 0,
            stdout: "REMOTESIGNED_CMDTYPE=Function\r\nREMOTESIGNED_ACTIVE=levain 1.1.5-SNAPSHOT\r\njq-1.7.1\r\n",
            stderr: "",
          });
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      }
      if (cmd === "cmd.exe") {
        if (args.includes("install") && args.includes("levain") && args.includes("--force")) {
          const homeIdx = args.indexOf("--levainHome");
          const targetHome = homeIdx >= 0
            ? args[homeIdx + 1]
            : (JSON.parse(fs.readTextFile(path.join(home, "levain.config.json"))) as { levainHome: string })
              .levainHome;
          const isBundle = args[2].includes("bundle");
          simulateInstallIntoHome(targetHome, "1.1.5-SNAPSHOT", isBundle ? "bundle" : "compile", false);
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        }
        if (args.includes("install") && (args.includes("jq") || args.includes("mig-marker"))) {
          const homeIdx = args.indexOf("--levainHome");
          const targetHome = args[homeIdx + 1];
          const pkgName = args.includes("mig-marker") ? "mig-marker" : "jq";
          fs.writeTextFile(path.join(targetHome, ".levain", "registry", `${pkgName}.levain.yaml`), "version: 1.7.1\n");
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        }
        if (joined.includes("--version")) {
          const scriptPath = args[2];
          const homeRoot = path.dirname(path.dirname(scriptPath));
          const reg = fs.readTextFile(path.join(homeRoot, ".levain", "registry", "levain.levain.yaml"));
          return Promise.resolve({ code: 0, stdout: extractRecipeVersion(reg) + "\r\n", stderr: "" });
        }
        if (joined.includes("list") && joined.includes("mig-marker")) {
          return Promise.resolve({ code: 0, stdout: "mig-marker 1.0.0\r\n", stderr: "" });
        }
        if (joined.includes("info") && joined.includes("--json")) {
          return Promise.resolve({ code: 0, stdout: '{"name":"jq"}\r\n', stderr: "" });
        }
        if (joined.includes("explain") && joined.includes("--uninstall")) {
          return Promise.resolve({ code: 0, stdout: "# Uninstall\n- jq\n", stderr: "" });
        }
        if (joined.includes("probe-cmd-activate.cmd")) {
          return Promise.resolve({ code: 0, stdout: "CMD_MIG_ACTIVE=levain 1.1.5-SNAPSHOT\r\n", stderr: "" });
        }
        if (joined.includes("info") && joined.includes("--verbose")) {
          return Promise.resolve({ code: 0, stdout: "Levain root: build/levain.bundle.js\r\n", stderr: "" });
        }
        if (joined.includes("run-v0-upgrade-handoff.cmd") && env) {
          simulateInstallIntoHome(path.dirname(env.MIG_MY_PATH), "1.1.5-SNAPSHOT", "compile", false);
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        }
        if (joined.includes("run-v1-bundle-handoff.cmd") && env) {
          fs.removePath(path.join(temp, "levain", "upgrade-target.txt"));
          simulateInstallIntoHome(path.dirname(env.MIG_MY_PATH), "9.9.9", "bundle", false);
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  };

  // Run full source-build migration verification (with local install.ps1 + release server)
  let localServerClosed = false;
  await verifyWindowsMigration(
    {
      workDir,
      baseVersion: "0.93.1",
      compiledSourceDir: compileSrc,
      bundledSourceDir: bundleSrc,
      installScriptPath: path.resolve("/mock-repo/install/install.ps1"),
      repository: "jmoalves/levain",
      repo: "https://example.org/levain-pkgs.git",
      testPackage: "jq",
    },
    {
      ...deps,
      startLocalReleaseServer: () =>
        Promise.resolve({
          urlBase: "http://127.0.0.1:45678",
          close: () => {
            localServerClosed = true;
            return Promise.resolve();
          },
        }),
    },
  );
  assertEquals(localServerClosed, true);
  assertEquals(zeroParamInstallCalls.map((c) => c.bundle), [undefined, "true", undefined, "false"]);
  assertEquals(zeroParamInstallCalls.every((c) => !c.hasHome && !c.hasRepo), true);

  // Also verify --from-source direct fallback when --install-script is omitted
  await verifyWindowsMigration(
    {
      workDir: path.join(workDir, "no-install-script"),
      baseVersion: "0.93.1",
      compiledSourceDir: compileSrc,
      bundledSourceDir: bundleSrc,
      repository: "jmoalves/levain",
      repo: "https://example.org/levain-pkgs.git",
      testPackage: "jq",
    },
    deps,
  );

  // Verify user state (including UTF-8 accented Path) was cleanly restored afterwards
  assertEquals(fs.pathExists(psProfile, "file"), false);
  assertEquals(fs.readTextFile(bashrc), "# original bashrc\n");
  assertEquals(autoRunReg, "");
  assertEquals(pathReg, "C:\\Windows\\System32;C:\\Usuários\\João\\bin");
  assertEquals(fs.pathExists(path.join(temp, "levain"), "dir"), false);

  // Test published --target-version mode (including Scenario 3B published bundle zip staging)
  autoRunReg = "echo prior";
  fs.writeTextFile(psProfile, "# prior profile\n");
  const snap = await captureUserState(deps);
  assertEquals(snap.registryValues[1].existed, true);
  await restoreUserState(snap, deps);
  assertEquals(fs.readTextFile(psProfile), "# prior profile\n");

  await verifyWindowsMigration(
    {
      workDir: path.join(workDir, "pub"),
      baseVersion: "0.93.1",
      targetVersion: "1.1.4",
      repository: "jmoalves/levain",
      repo: "https://example.org/levain-pkgs.git",
      testPackage: "jq",
    },
    {
      ...deps,
      runProcess: async (cmd, args, env) => {
        if (cmd === "cmd.exe" && args.join(" ").includes("run-v0-upgrade-handoff.cmd") && env) {
          simulateInstallIntoHome(path.dirname(env.MIG_MY_PATH), "1.1.4", "compile", false);
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "cmd.exe" && args.join(" ").includes("run-v1-bundle-handoff.cmd") && env) {
          fs.removePath(path.join(temp, "levain", "upgrade-target.txt"));
          simulateInstallIntoHome(path.dirname(env.MIG_MY_PATH), "1.1.4", "bundle", false);
          return { code: 0, stdout: "", stderr: "" };
        }
        return await deps.runProcess(cmd, args, env);
      },
    },
  );

  // Fail-closed error checks on invalid ExecutionPolicy, registry snapshot error, and install failure
  await assertRejects(
    () =>
      captureUserState({
        ...deps,
        runProcess: (cmd, args, env) => {
          if (cmd === "powershell.exe" && args.join(" ").includes("Get-ExecutionPolicy")) {
            return Promise.resolve({ code: 0, stdout: "BogusPolicy; Remove-Item *", stderr: "" });
          }
          return deps.runProcess(cmd, args, env);
        },
      }),
    Error,
    "Failed to query CurrentUser PowerShell ExecutionPolicy",
  );

  await assertRejects(
    () =>
      captureUserState({
        ...deps,
        runProcess: (cmd, args, env) => {
          if (cmd === "powershell.exe" && args.join(" ").includes("MIG_REG_KEY")) {
            return Promise.resolve({ code: 1, stdout: "", stderr: "registry denied" });
          }
          return deps.runProcess(cmd, args, env);
        },
      }),
    Error,
    "Failed to snapshot HKCU",
  );

  await assertRejects(
    () =>
      verifyWindowsMigration(
        {
          workDir: path.join(workDir, "err"),
          baseVersion: "0.93.1",
          targetVersion: "1.1.4",
          repository: "jmoalves/levain",
          repo: "https://example.org/levain-pkgs.git",
          testPackage: "jq",
        },
        {
          ...deps,
          runProcess: (cmd, args, env) => {
            if (cmd === "powershell.exe" && args.join(" ").includes("MIG_URL")) {
              return Promise.resolve({ code: 1, stdout: "", stderr: "download error" });
            }
            return deps.runProcess(cmd, args, env);
          },
        },
      ),
    Error,
    "Published install.ps1 failed",
  );

  // Additional error-path coverage: source install failure, release zip staging failure, and missing bash profile assertion
  await assertRejects(
    () =>
      verifyWindowsMigration(
        {
          workDir: path.join(workDir, "err-src"),
          baseVersion: "0.93.1",
          compiledSourceDir: compileSrc,
          bundledSourceDir: bundleSrc,
          repository: "jmoalves/levain",
          repo: "https://example.org/levain-pkgs.git",
          testPackage: "jq",
        },
        {
          ...deps,
          runProcess: (cmd, args, env) => {
            if (cmd === "cmd.exe" && args.includes("levain")) {
              return Promise.resolve({ code: 1, stdout: "", stderr: "source install failed" });
            }
            return deps.runProcess(cmd, args, env);
          },
        },
      ),
    Error,
    "Source target install (compile) failed",
  );

  await assertRejects(
    () =>
      verifyWindowsMigration(
        {
          workDir: path.join(workDir, "err-zip"),
          baseVersion: "0.93.1",
          targetVersion: "1.1.4",
          repository: "jmoalves/levain",
          repo: "https://example.org/levain-pkgs.git",
          testPackage: "jq",
        },
        {
          ...deps,
          runProcess: (cmd, args, env) => {
            if (cmd === "powershell.exe" && args.join(" ").includes("MIG_ZIP_URL")) {
              return Promise.resolve({ code: 1, stdout: "", stderr: "sha mismatch" });
            }
            return deps.runProcess(cmd, args, env);
          },
        },
      ),
    Error,
    "Failed to download/verify/stage release zip",
  );

  await assertRejects(
    () =>
      verifyWindowsMigration(
        {
          workDir: path.join(workDir, "err-zero-param"),
          baseVersion: "0.93.1",
          compiledSourceDir: compileSrc,
          bundledSourceDir: bundleSrc,
          installScriptPath: path.resolve("/mock-repo/install/install.ps1"),
          repository: "jmoalves/levain",
          repo: "https://example.org/levain-pkgs.git",
          testPackage: "jq",
        },
        {
          ...deps,
          startLocalReleaseServer: () =>
            Promise.resolve({
              urlBase: "http://127.0.0.1:45679",
              close: () => Promise.resolve(),
            }),
          runProcess: (cmd, args, env) => {
            if (cmd === "powershell.exe" && args.join(" ").includes("MIG_INSTALL_SCRIPT")) {
              return Promise.resolve({ code: 1, stdout: "", stderr: "zero-param upgrade failed" });
            }
            return deps.runProcess(cmd, args, env);
          },
        },
      ),
    Error,
    "Zero-parameter install.ps1 upgrade failed",
  );

  await assertRejects(
    () =>
      verifyWindowsMigration(
        {
          workDir: path.join(workDir, "err-bash"),
          baseVersion: "0.93.1",
          compiledSourceDir: compileSrc,
          bundledSourceDir: bundleSrc,
          repository: "jmoalves/levain",
          repo: "https://example.org/levain-pkgs.git",
          testPackage: "jq",
        },
        {
          ...deps,
          pathExists: (p, k) => {
            if (p.endsWith(".bashrc") || p.endsWith(".bash_profile") || p.endsWith(".profile")) {
              return false;
            }
            return fs.pathExists(p, k);
          },
        },
      ),
    Error,
    "MIGRATION ASSERTION FAILED",
  );
});

Deno.test("verify-migration - buildSanitizedChildEnv strips PSModulePath for powershell.exe", () => {
  const prevPsModulePath = Deno.env.get("PSModulePath");
  Deno.env.set("PSModulePath", "/fake/pwsh7/modules");
  try {
    const psEnv = buildSanitizedChildEnv("powershell.exe", { EXTRA_VAR: "ok" });
    assertEquals(psEnv.clearEnv, true);
    assertEquals(psEnv.env?.EXTRA_VAR, "ok");
    const hasPsModulePath = Object.keys(psEnv.env ?? {}).some((k) => k.toLowerCase() === "psmodulepath");
    assertEquals(hasPsModulePath, false);

    const cmdEnv = buildSanitizedChildEnv("cmd.exe");
    assertEquals(cmdEnv.clearEnv, false);
  } finally {
    if (prevPsModulePath === undefined) Deno.env.delete("PSModulePath");
    else Deno.env.set("PSModulePath", prevPsModulePath);
  }
});

Deno.test("verify-migration - createDefaultMigrationDeps exercises real filesystem and process helpers", async () => {
  const deps = createDefaultMigrationDeps();
  const tmp = Deno.makeTempDirSync({ prefix: "levain-mig-deps-" });
  try {
    const src = path.join(tmp, "src", "sub");
    deps.mkdirRecursive(src);
    assertEquals(deps.pathExists(src, "dir"), true);
    assertEquals(deps.pathExists(path.join(tmp, "nope"), "file"), false);

    const fileA = path.join(src, "a.txt");
    deps.writeTextFile(fileA, "hello-mig");
    assertEquals(deps.pathExists(fileA, "file"), true);
    assertEquals(deps.readTextFile(fileA), "hello-mig");

    const dst = path.join(tmp, "copied");
    deps.copyDirRecursive(path.join(tmp, "src"), dst);
    assertEquals(deps.readTextFile(path.join(dst, "sub", "a.txt")), "hello-mig");
    assertEquals(deps.readDirEntries(dst).map((e) => e.name), ["sub"]);

    const proc = await deps.runProcess(Deno.execPath(), ["--version"], { MIG_TEST_ENV: "1" });
    assertEquals(proc.code, 0);
    const procNoExtraEnv = await deps.runProcess(Deno.execPath(), ["--version"]);
    assertEquals(procNoExtraEnv.code, 0);
    assertEquals(typeof deps.homedir(), "string");
    assertEquals(typeof deps.tempdir(), "string");

    deps.removePath(dst);
    assertEquals(deps.pathExists(dst, "dir"), false);
    deps.removePath(path.join(tmp, "already-gone"));
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("verify-migration - createLocalReleaseServer serves compile/bundle zips, checksums, 404, and handles zip errors", async () => {
  const tmp = Deno.makeTempDirSync({ prefix: "levain-mig-server-" });
  try {
    const server = await createLocalReleaseServer(
      tmp,
      path.join(tmp, "compile"),
      path.join(tmp, "bundle"),
      (_cmd, _args, env) => {
        if (env?.MIG_ZIP_DST) {
          Deno.writeTextFileSync(
            env.MIG_ZIP_DST,
            env.MIG_ZIP_DST.includes("bundle") ? "fake-bundle-zip" : "fake-compile-zip",
          );
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    );
    try {
      const cZip = await fetch(`${server.urlBase}/releases/latest/download/levain-windows-x86_64.zip`);
      assertEquals(cZip.status, 200);
      assertEquals(await cZip.text(), "fake-compile-zip");

      const cSha = await fetch(`${server.urlBase}/releases/latest/download/levain-windows-x86_64.zip.sha256`);
      assertEquals(cSha.status, 200);
      assertEquals((await cSha.text()).trim().endsWith("levain-windows-x86_64.zip"), true);

      const bZip = await fetch(`${server.urlBase}/releases/latest/download/levain-bundle-windows-x86_64.zip`);
      assertEquals(bZip.status, 200);
      assertEquals(await bZip.text(), "fake-bundle-zip");

      const bSha = await fetch(`${server.urlBase}/releases/latest/download/levain-bundle-windows-x86_64.zip.sha256`);
      assertEquals(bSha.status, 200);
      assertEquals((await bSha.text()).trim().endsWith("levain-bundle-windows-x86_64.zip"), true);

      const notFound = await fetch(`${server.urlBase}/releases/latest/download/other.txt`);
      assertEquals(notFound.status, 404);
      await notFound.body?.cancel();
    } finally {
      await server.close();
    }

    await assertRejects(
      () =>
        createLocalReleaseServer(
          path.join(tmp, "err"),
          path.join(tmp, "compile"),
          path.join(tmp, "bundle"),
          () => Promise.resolve({ code: 1, stdout: "", stderr: "compress failed" }),
        ),
      Error,
      "Failed to package local release zip",
    );
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});
