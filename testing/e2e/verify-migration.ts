#!/usr/bin/env -S deno run --allow-all
/**
 * testing/e2e/verify-migration.ts
 *
 * End-to-End Windows migration & installation verifier for Levain.
 *
 * Standalone invariant: uses ONLY Deno built-ins plus `node:os` / `node:path` (no `@std/*`
 * or `deno.json` imports) so `testing/run-windows-migration.ts --target-version X.Y.Z` can
 * upload and execute this single file on a clean Windows machine without a workspace archive.
 *
 * Snapshots and restores user-level OS state (`~/levain.config.json`, `~/levain.log`,
 * PowerShell `$PROFILE`, Bash profiles, `HKCU\Environment\Path`,
 * `HKCU\Software\Microsoft\Command Processor\AutoRun`, `%TEMP%\levain`, and `CurrentUser`
 * PowerShell `ExecutionPolicy`) around three scenario groups:
 *
 *  1. Clean install (`compile` & `bundle`), re-install idempotency (`$PROFILE`, Bash profile,
 *     CMD `AutoRun`, `HKCU\Environment\Path`), and real PowerShell `ExecutionPolicy` behavior
 *     (`Restricted` vs `RemoteSigned`) WITHOUT `-NoProfile` or `-ExecutionPolicy Bypass`.
 *  2. Over-the-top upgrade (`0.93.1` -> target `compile`, `0.93.1` -> target `bundle`, and
 *     zero-parameter `install.ps1` upgrade preserving custom `levainHome`, custom `repos`
 *     without injecting `jmoalves/levain-pkgs.git`, `defaultPackage`, and `bundle` mode),
 *     verifying backup creation, `levain.config.json` & `.levain/registry` preservation,
 *     absence of stale `build/levain.exe` when switching to `bundle`, and shell activation.
 *  3. Self-upgrade handoff (`0.93.1` legacy `:fnUpgrade` forwarding `%*` including
 *     `--ask-password` -> target `compile`, plus `1.1.x` `upgrade-target.txt` marker handoff
 *     for `bundle` -> `bundle` in both `--from-source` and `--target-version` modes).
 */
import * as os from "node:os";
import * as path from "node:path";

export interface MigrationVerifyOptions {
  workDir: string;
  baseVersion: string;
  targetVersion?: string;
  compiledSourceDir?: string;
  bundledSourceDir?: string;
  installScriptPath?: string;
  repository: string;
  repo: string;
  testPackage: string;
}

export interface LocalReleaseServer {
  urlBase: string;
  close: () => Promise<void>;
}

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface MigrationVerifyDeps {
  pathExists: (targetPath: string, kind: "file" | "dir") => boolean;
  readDirEntries: (dirPath: string) => Array<{ name: string; isFile: boolean; isDirectory: boolean }>;
  readTextFile: (filePath: string) => string;
  writeTextFile: (filePath: string, content: string) => void;
  mkdirRecursive: (dirPath: string) => void;
  copyDirRecursive: (srcDir: string, dstDir: string) => void;
  removePath: (targetPath: string) => void;
  runProcess: (cmd: string, args: string[], env?: Record<string, string>) => Promise<ProcessResult>;
  homedir: () => string;
  tempdir: () => string;
  startLocalReleaseServer?: (
    workDir: string,
    compiledSourceDir: string,
    bundledSourceDir: string,
  ) => Promise<LocalReleaseServer>;
  logger: { log: (...args: unknown[]) => void };
}

interface FileSnapshot {
  filePath: string;
  existed: boolean;
  content: string;
}

interface RegistryValueSnapshot {
  key: string;
  valueName: string;
  existed: boolean;
  regKind: string;
  data: string;
}

export interface UserStateSnapshot {
  files: FileSnapshot[];
  registryValues: RegistryValueSnapshot[];
  psCurrentUserPolicy: string;
  psProfilePath: string;
}

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const REPO_SLUG_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
const SAFE_PKG_RE = /^[a-zA-Z0-9._+-]+$/;
const UNSAFE_ARG_CHARS_RE = /[\r\n\0"%\u2018-\u201B]/;
const UNSAFE_REPO_CHARS_RE = /[\r\n\0"%&|<>^;`$'\u2018-\u201B\s]/;
const VALID_EXEC_POLICY_RE = /^(AllSigned|Bypass|Default|RemoteSigned|Restricted|Undefined|Unrestricted)$/i;
const PROFILE_BEGIN_MARKER = "# >>> levain initialize >>>";

function assertSafeArg(raw: string, flagName: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    throw new Error(`Missing or invalid value for ${flagName}.`);
  }
  if (UNSAFE_ARG_CHARS_RE.test(trimmed)) {
    throw new Error(`Unsafe character in ${flagName}: ${JSON.stringify(trimmed)}`);
  }
  return trimmed;
}

function isValidRepositorySlug(slug: string): boolean {
  const parts = slug.split("/");
  return REPO_SLUG_RE.test(slug) && parts.length === 2 && !parts.some((p) => p === "." || p === "..");
}

export function parseMigrationVerifyArgs(args: string[]): MigrationVerifyOptions {
  let workDir = "";
  let baseVersion = "0.93.1";
  let targetVersion: string | undefined;
  let compiledSourceDir: string | undefined;
  let bundledSourceDir: string | undefined;
  let installScriptPath: string | undefined;
  let repository = "jmoalves/levain";
  let repo = "https://github.com/jmoalves/levain-pkgs.git";
  let testPackage = "jq";

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const readNext = (flag: string): string => {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing value for ${flag}.`);
      }
      i++;
      return next;
    };

    if (arg === "--work-dir") {
      workDir = assertSafeArg(readNext("--work-dir"), "--work-dir");
    } else if (arg.startsWith("--work-dir=")) {
      workDir = assertSafeArg(arg.slice("--work-dir=".length), "--work-dir");
    } else if (arg === "--base-version") {
      baseVersion = assertSafeArg(readNext("--base-version"), "--base-version");
    } else if (arg.startsWith("--base-version=")) {
      baseVersion = assertSafeArg(arg.slice("--base-version=".length), "--base-version");
    } else if (arg === "--target-version") {
      targetVersion = assertSafeArg(readNext("--target-version"), "--target-version");
    } else if (arg.startsWith("--target-version=")) {
      targetVersion = assertSafeArg(arg.slice("--target-version=".length), "--target-version");
    } else if (arg === "--compiled-dir") {
      compiledSourceDir = assertSafeArg(readNext("--compiled-dir"), "--compiled-dir");
    } else if (arg.startsWith("--compiled-dir=")) {
      compiledSourceDir = assertSafeArg(arg.slice("--compiled-dir=".length), "--compiled-dir");
    } else if (arg === "--bundled-dir") {
      bundledSourceDir = assertSafeArg(readNext("--bundled-dir"), "--bundled-dir");
    } else if (arg.startsWith("--bundled-dir=")) {
      bundledSourceDir = assertSafeArg(arg.slice("--bundled-dir=".length), "--bundled-dir");
    } else if (arg === "--install-script") {
      installScriptPath = assertSafeArg(readNext("--install-script"), "--install-script");
    } else if (arg.startsWith("--install-script=")) {
      installScriptPath = assertSafeArg(arg.slice("--install-script=".length), "--install-script");
    } else if (arg === "--repository") {
      repository = assertSafeArg(readNext("--repository"), "--repository");
    } else if (arg.startsWith("--repository=")) {
      repository = assertSafeArg(arg.slice("--repository=".length), "--repository");
    } else if (arg === "--repo") {
      repo = assertSafeArg(readNext("--repo"), "--repo");
    } else if (arg.startsWith("--repo=")) {
      repo = assertSafeArg(arg.slice("--repo=".length), "--repo");
    } else if (arg === "--package") {
      testPackage = assertSafeArg(readNext("--package"), "--package");
    } else if (arg.startsWith("--package=")) {
      testPackage = assertSafeArg(arg.slice("--package=".length), "--package");
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!workDir) {
    throw new Error("Missing required --work-dir.");
  }
  if (!SEMVER_RE.test(baseVersion)) {
    throw new Error(`Invalid --base-version '${baseVersion}'. Expected major.minor.patch.`);
  }
  if (targetVersion !== undefined) {
    if (!SEMVER_RE.test(targetVersion)) {
      throw new Error(`Invalid --target-version '${targetVersion}'. Expected major.minor.patch.`);
    }
    if (compiledSourceDir || bundledSourceDir || installScriptPath) {
      throw new Error("Cannot combine --target-version with --compiled-dir / --bundled-dir / --install-script.");
    }
  } else if (!compiledSourceDir || !bundledSourceDir) {
    throw new Error("Provide either --target-version or both --compiled-dir and --bundled-dir.");
  }
  if (!isValidRepositorySlug(repository)) {
    throw new Error(`Invalid --repository '${repository}'. Expected owner/repo.`);
  }
  if (UNSAFE_REPO_CHARS_RE.test(repo)) {
    throw new Error(`Unsafe character in --repo: ${JSON.stringify(repo)}`);
  }
  if (!SAFE_PKG_RE.test(testPackage)) {
    throw new Error(`Invalid --package '${testPackage}'.`);
  }

  return {
    workDir: path.resolve(workDir),
    baseVersion,
    targetVersion,
    compiledSourceDir: compiledSourceDir ? path.resolve(compiledSourceDir) : undefined,
    bundledSourceDir: bundledSourceDir ? path.resolve(bundledSourceDir) : undefined,
    installScriptPath: installScriptPath ? path.resolve(installScriptPath) : undefined,
    repository,
    repo,
    testPackage,
  };
}

function assertOk(condition: boolean, message: string, logger: { log: (...args: unknown[]) => void }): void {
  if (!condition) {
    throw new Error(`MIGRATION ASSERTION FAILED: ${message}`);
  }
  logger.log(`  [OK] ${message}`);
}

export function extractRecipeVersion(yamlContent: string): string {
  const match = yamlContent.match(/^\s*version:\s*([^\s#]+)/m);
  if (!match) {
    throw new Error(`Could not extract version from recipe YAML:\n${yamlContent}`);
  }
  return match[1].trim().replace(/^["']|["']$/g, "");
}

export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

const PS_READ_HKCU_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
  "$ErrorActionPreference = 'Stop';",
  "$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:MIG_REG_KEY, $false);",
  'if ($null -eq $k) { Write-Output \'{"existed":false,"regKind":"String","data":""}\'; exit 0 }',
  "try {",
  "  $found = $false;",
  "  foreach ($n in $k.GetValueNames()) { if ($n -ieq $env:MIG_REG_VAL) { $found = $true; break } }",
  '  if (-not $found) { Write-Output \'{"existed":false,"regKind":"String","data":""}\' } else {',
  "    $kind = $k.GetValueKind($env:MIG_REG_VAL).ToString();",
  "    $val = [string]$k.GetValue($env:MIG_REG_VAL, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);",
  "    @{ existed = $true; regKind = $kind; data = $val } | ConvertTo-Json -Compress",
  "  }",
  "} finally { $k.Close() }",
].join(" ");

const PS_WRITE_HKCU_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
  "$ErrorActionPreference = 'Stop';",
  "$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:MIG_REG_KEY);",
  "try {",
  "  if ($env:MIG_REG_EXISTED -eq 'true') {",
  "    $kind = [Microsoft.Win32.RegistryValueKind]::$env:MIG_REG_KIND;",
  "    $k.SetValue($env:MIG_REG_VAL, $env:MIG_REG_DATA, $kind)",
  "  } else {",
  "    $k.DeleteValue($env:MIG_REG_VAL, $false)",
  "  }",
  "} finally { $k.Close() }",
  "if ($env:MIG_REG_BROADCAST -eq 'true') {",
  "  if (-not ('LevainMig.Native' -as [type])) {",
  "    Add-Type -Namespace LevainMig -Name Native -MemberDefinition '[DllImport(\"user32.dll\", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'",
  "  }",
  "  $r = [UIntPtr]::Zero;",
  "  [void][LevainMig.Native]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 0x0002, 5000, [ref]$r)",
  "}",
].join(" ");

async function queryRegistryValue(
  deps: MigrationVerifyDeps,
  subKey: string,
  valueName: string,
): Promise<RegistryValueSnapshot> {
  const res = await deps.runProcess(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-InputFormat",
      "None",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      PS_READ_HKCU_SCRIPT,
    ],
    { MIG_REG_KEY: subKey, MIG_REG_VAL: valueName },
  );
  if (res.code !== 0) {
    throw new Error(`Failed to snapshot HKCU\\${subKey} (${valueName}): ${res.stderr || res.stdout}`);
  }
  const parsed = JSON.parse(res.stdout.trim()) as { existed: boolean; regKind: string; data: string };
  return {
    key: subKey,
    valueName,
    existed: Boolean(parsed.existed),
    regKind: parsed.regKind || "String",
    data: parsed.data ?? "",
  };
}

export async function captureUserState(deps: MigrationVerifyDeps): Promise<UserStateSnapshot> {
  const home = deps.homedir();
  const profRes = await deps.runProcess("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-InputFormat",
    "None",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $PROFILE.CurrentUserCurrentHost",
  ]);
  const psProfilePath = profRes.code === 0 && profRes.stdout.trim()
    ? profRes.stdout.trim()
    : path.join(home, "Documents", "WindowsPowerShell", "Microsoft.PowerShell_profile.ps1");

  const polRes = await deps.runProcess("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-InputFormat",
    "None",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (Get-ExecutionPolicy -Scope CurrentUser).ToString()",
  ]);
  const rawPolicy = polRes.stdout.trim();
  if (polRes.code !== 0 || !VALID_EXEC_POLICY_RE.test(rawPolicy)) {
    throw new Error(
      `Failed to query CurrentUser PowerShell ExecutionPolicy (exit=${polRes.code}, out=${
        JSON.stringify(rawPolicy)
      }): ${polRes.stderr}`,
    );
  }
  const psCurrentUserPolicy = rawPolicy;

  const candidateFiles = [
    path.join(home, "levain.config.json"),
    path.join(home, "levain.log"),
    psProfilePath,
    path.join(home, ".bashrc"),
    path.join(home, ".bash_profile"),
    path.join(home, ".profile"),
  ];

  const files: FileSnapshot[] = candidateFiles.map((filePath) => {
    const existed = deps.pathExists(filePath, "file");
    return {
      filePath,
      existed,
      content: existed ? deps.readTextFile(filePath) : "",
    };
  });

  const registryValues: RegistryValueSnapshot[] = [
    await queryRegistryValue(deps, "Environment", "Path"),
    await queryRegistryValue(deps, "Software\\Microsoft\\Command Processor", "AutoRun"),
  ];

  return { files, registryValues, psCurrentUserPolicy, psProfilePath };
}

export async function restoreUserState(
  snapshot: UserStateSnapshot,
  deps: MigrationVerifyDeps,
): Promise<void> {
  for (const file of snapshot.files) {
    if (file.existed) {
      deps.mkdirRecursive(path.dirname(file.filePath));
      deps.writeTextFile(file.filePath, file.content);
    } else if (deps.pathExists(file.filePath, "file")) {
      deps.removePath(file.filePath);
    }
  }

  for (const reg of snapshot.registryValues) {
    await deps.runProcess(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-InputFormat",
        "None",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        PS_WRITE_HKCU_SCRIPT,
      ],
      {
        MIG_REG_KEY: reg.key,
        MIG_REG_VAL: reg.valueName,
        MIG_REG_EXISTED: reg.existed ? "true" : "false",
        MIG_REG_KIND: reg.regKind,
        MIG_REG_DATA: reg.data,
        MIG_REG_BROADCAST: reg.key === "Environment" ? "true" : "false",
      },
    );
  }

  if (VALID_EXEC_POLICY_RE.test(snapshot.psCurrentUserPolicy)) {
    await deps.runProcess(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-InputFormat",
        "None",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "Set-ExecutionPolicy -ExecutionPolicy $env:MIG_EXEC_POLICY -Scope CurrentUser -Force",
      ],
      { MIG_EXEC_POLICY: snapshot.psCurrentUserPolicy },
    );
  }

  const tempLevain = path.join(deps.tempdir(), "levain");
  if (deps.pathExists(tempLevain, "dir")) {
    deps.removePath(tempLevain);
  }
}

async function installPublishedRelease(
  deps: MigrationVerifyDeps,
  params: {
    repository: string;
    version: string;
    levainHome: string;
    repo: string;
    bundle: boolean;
  },
): Promise<void> {
  const psCmd = [
    "$ErrorActionPreference = 'Stop'",
    "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12",
    "$levainHeadless = 'true'",
    "$levainBundle = $env:MIG_BUNDLE",
    "$levainVersion = $env:MIG_VERSION",
    "$levainRepository = $env:MIG_REPOSITORY",
    "$levainHome = $env:MIG_HOME",
    "$levainRepo = $env:MIG_REPO",
    "$tmp = Join-Path $env:TEMP ('levain-mig-install-' + [guid]::NewGuid().ToString('N') + '.ps1')",
    "try { Invoke-WebRequest -Uri $env:MIG_URL -OutFile $tmp -UseBasicParsing; & $tmp } finally { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }",
  ].join("; ");

  const url = `https://github.com/${params.repository}/releases/download/v${params.version}/install.ps1`;
  const res = await deps.runProcess(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-ExecutionPolicy", "Bypass", "-Command", psCmd],
    {
      MIG_BUNDLE: params.bundle ? "true" : "false",
      MIG_VERSION: params.version,
      MIG_REPOSITORY: params.repository,
      MIG_HOME: params.levainHome,
      MIG_REPO: params.repo,
      MIG_URL: url,
    },
  );
  if (res.code !== 0) {
    throw new Error(
      `Published install.ps1 failed for v${params.version} (bundle=${params.bundle}, exit=${res.code}):\n${res.stdout}\n${res.stderr}`,
    );
  }
}

async function runUpgradeInstallPs1(
  deps: MigrationVerifyDeps,
  params: {
    repository: string;
    targetVersion?: string;
    installScriptPath?: string;
    localUrlBase?: string;
    bundle?: boolean;
  },
): Promise<void> {
  const psLines = [
    "$ErrorActionPreference = 'Stop'",
    "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12",
    "$levainHeadless = 'true'",
  ];
  const env: Record<string, string> = {};

  if (params.bundle !== undefined) {
    psLines.push("$levainBundle = $env:MIG_BUNDLE");
    env.MIG_BUNDLE = params.bundle ? "true" : "false";
  }

  if (params.targetVersion) {
    psLines.push(
      "$levainVersion = $env:MIG_VERSION",
      "$levainRepository = $env:MIG_REPOSITORY",
      "$tmp = Join-Path $env:TEMP ('levain-mig-install-' + [guid]::NewGuid().ToString('N') + '.ps1')",
      "try { Invoke-WebRequest -Uri $env:MIG_URL -OutFile $tmp -UseBasicParsing; & $tmp } finally { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }",
    );
    env.MIG_VERSION = params.targetVersion;
    env.MIG_REPOSITORY = params.repository;
    env.MIG_URL = `https://github.com/${params.repository}/releases/download/v${params.targetVersion}/install.ps1`;
  } else if (params.installScriptPath && params.localUrlBase) {
    psLines.push(
      "$levainUrlBase = $env:MIG_URL_BASE",
      "& $env:MIG_INSTALL_SCRIPT",
    );
    env.MIG_URL_BASE = params.localUrlBase;
    env.MIG_INSTALL_SCRIPT = params.installScriptPath;
  } else {
    throw new Error(
      "Zero-parameter install.ps1 upgrade requires either targetVersion or installScriptPath + localUrlBase.",
    );
  }

  const res = await deps.runProcess(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-InputFormat",
      "None",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      psLines.join("; "),
    ],
    env,
  );
  if (res.code !== 0) {
    throw new Error(
      `Zero-parameter install.ps1 upgrade failed (bundle=${
        String(params.bundle)
      }, exit=${res.code}):\n${res.stdout}\n${res.stderr}`,
    );
  }
}

async function installTargetLevain(
  deps: MigrationVerifyDeps,
  opts: MigrationVerifyOptions,
  levainHome: string,
  mode: "compile" | "bundle",
): Promise<string> {
  if (opts.targetVersion) {
    await installPublishedRelease(deps, {
      repository: opts.repository,
      version: opts.targetVersion,
      levainHome,
      repo: opts.repo,
      bundle: mode === "bundle",
    });
    return opts.targetVersion;
  }

  const sourceDir = mode === "bundle" ? opts.bundledSourceDir! : opts.compiledSourceDir!;
  const recipeYaml = deps.readTextFile(path.join(sourceDir, "build", "recipes", "levain.levain.yaml"));
  const expectedVersion = extractRecipeVersion(recipeYaml);
  const levainCmd = path.join(sourceDir, "levain.cmd");
  const res = await deps.runProcess("cmd.exe", [
    "/d",
    "/c",
    levainCmd,
    "--addRepo",
    opts.repo,
    "--levainHome",
    levainHome,
    "--skip-levain-updates",
    "--skip-auto-clean",
    "install",
    "--force",
    "levain",
  ]);
  if (res.code !== 0) {
    throw new Error(
      `Source target install (${mode}) failed (exit=${res.code}):\n${res.stdout}\n${res.stderr}`,
    );
  }
  return expectedVersion;
}

async function stageReleaseDirInTemp(
  deps: MigrationVerifyDeps,
  opts: MigrationVerifyOptions,
  tempLevainDir: string,
  mode: "compile" | "bundle",
  overrideVersion?: string,
): Promise<{ stagedVersion: string; stagedDir: string }> {
  deps.mkdirRecursive(tempLevainDir);
  if (opts.targetVersion && !overrideVersion) {
    const ver = opts.targetVersion;
    const prefix = mode === "bundle" ? "levain-bundle" : "levain";
    const zipUrl =
      `https://github.com/${opts.repository}/releases/download/v${ver}/${prefix}-v${ver}-windows-x86_64.zip`;
    const psExtract = [
      "$ErrorActionPreference = 'Stop';",
      "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12;",
      "$id = [guid]::NewGuid().ToString('N');",
      "$zip = Join-Path $env:MIG_TEMP ('dl-' + $id + '.zip');",
      "$sha = Join-Path $env:MIG_TEMP ('dl-' + $id + '.zip.sha256');",
      "try {",
      "  Invoke-WebRequest -Uri ($env:MIG_ZIP_URL + '.sha256') -OutFile $sha -UseBasicParsing;",
      "  Invoke-WebRequest -Uri $env:MIG_ZIP_URL -OutFile $zip -UseBasicParsing;",
      "  $expected = ((Get-Content -LiteralPath $sha -TotalCount 1).Trim() -split '\\s+')[0].ToUpper();",
      "  if ($expected -notmatch '^[0-9A-F]{64}$') { throw 'Invalid SHA-256 format in release checksum file' }",
      "  $actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToUpper();",
      "  if ($actual -ne $expected) { throw ('SHA-256 mismatch: expected ' + $expected + ', got ' + $actual) }",
      "  Expand-Archive -LiteralPath $zip -DestinationPath $env:MIG_TEMP -Force",
      "} finally {",
      "  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue;",
      "  Remove-Item -LiteralPath $sha -Force -ErrorAction SilentlyContinue",
      "}",
    ].join(" ");
    const res = await deps.runProcess(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-ExecutionPolicy", "Bypass", "-Command", psExtract],
      { MIG_TEMP: tempLevainDir, MIG_ZIP_URL: zipUrl },
    );
    if (res.code !== 0) {
      throw new Error(`Failed to download/verify/stage release zip ${zipUrl}:\n${res.stdout}\n${res.stderr}`);
    }
    return { stagedVersion: ver, stagedDir: path.join(tempLevainDir, `levain-${ver}`) };
  }

  const sourceDir = mode === "bundle" ? opts.bundledSourceDir! : opts.compiledSourceDir!;
  const rawRecipe = deps.readTextFile(path.join(sourceDir, "build", "recipes", "levain.levain.yaml"));
  const baseVer = extractRecipeVersion(rawRecipe).replace(/-SNAPSHOT$/i, "");
  const stagedVersion = overrideVersion ?? baseVer;
  const stagedDir = path.join(tempLevainDir, `levain-${stagedVersion}`);
  if (deps.pathExists(stagedDir, "dir")) {
    deps.removePath(stagedDir);
  }
  deps.copyDirRecursive(sourceDir, stagedDir);
  if (overrideVersion) {
    const recipePath = path.join(stagedDir, "build", "recipes", "levain.levain.yaml");
    const updated = rawRecipe.replace(/^\s*version:\s*[^\r\n]+/m, `version: ${overrideVersion}`);
    deps.writeTextFile(recipePath, updated);
  }
  return { stagedVersion, stagedDir };
}

function findActiveBashProfile(deps: MigrationVerifyDeps): string | undefined {
  const home = deps.homedir();
  for (const name of [".bashrc", ".bash_profile", ".profile"]) {
    const candidate = path.join(home, name);
    if (deps.pathExists(candidate, "file")) {
      return candidate;
    }
  }
  return undefined;
}

export async function verifyWindowsMigration(
  opts: MigrationVerifyOptions,
  deps: MigrationVerifyDeps,
): Promise<void> {
  const { logger } = deps;
  deps.mkdirRecursive(opts.workDir);

  logger.log("=== MIGRATION E2E: Capturing baseline user state before running migration scenarios");
  const snapshot = await captureUserState(deps);
  logger.log(`  Baseline CurrentUser ExecutionPolicy: ${snapshot.psCurrentUserPolicy}`);
  logger.log(`  PowerShell profile path: ${snapshot.psProfilePath}`);

  const resetUserConfigForScenario = () => {
    const cfgPath = path.join(deps.homedir(), "levain.config.json");
    if (deps.pathExists(cfgPath, "file")) {
      deps.removePath(cfgPath);
    }
  };

  try {
    // Prepare a small local extra repository to verify config & repository preservation across 0.93.1 -> 1.1.x
    const customRepoDir = path.join(opts.workDir, "custom-migration-repo");
    deps.mkdirRecursive(customRepoDir);
    deps.writeTextFile(
      path.join(customRepoDir, "mig-marker.levain.yaml"),
      [
        "version: 1.0.0",
        "levain.pkg.skipInstallDir: true",
        "cmd.install:",
        "  - echo migration-marker-ok",
        "",
      ].join("\r\n"),
    );

    // =========================================================================
    // SCENARIO 1: Clean 1.1.x install (compile & bundle), ExecutionPolicy & idempotency
    // =========================================================================
    logger.log("\n=== SCENARIO 1A: Clean 1.1.x install (compile), PowerShell ExecutionPolicy & idempotency");
    resetUserConfigForScenario();
    const cleanCompileHome = path.join(opts.workDir, "home-clean-compile");
    const expectedTargetVer = await installTargetLevain(deps, opts, cleanCompileHome, "compile");

    const cleanCompileDir = path.join(cleanCompileHome, "levain");
    assertOk(deps.pathExists(path.join(cleanCompileDir, "levain.cmd"), "file"), "clean compile has levain.cmd", logger);
    assertOk(deps.pathExists(path.join(cleanCompileDir, "levain.ps1"), "file"), "clean compile has levain.ps1", logger);
    assertOk(deps.pathExists(path.join(cleanCompileDir, "levain.sh"), "file"), "clean compile has levain.sh", logger);
    assertOk(
      deps.pathExists(path.join(cleanCompileDir, "build", "levain.exe"), "file"),
      "clean compile has build/levain.exe",
      logger,
    );

    // Install test package on clean compile
    const cleanPkgRes = await deps.runProcess("cmd.exe", [
      "/d",
      "/c",
      path.join(cleanCompileDir, "levain.cmd"),
      "--levainHome",
      cleanCompileHome,
      "--skip-levain-updates",
      "--skip-auto-clean",
      "install",
      opts.testPackage,
    ]);
    assertOk(
      cleanPkgRes.code === 0,
      `clean compile installs '${opts.testPackage}' (exit=${cleanPkgRes.code})`,
      logger,
    );

    // Real PowerShell ExecutionPolicy probe WITHOUT -NoProfile or -ExecutionPolicy Bypass:
    // 1) Restricted: PowerShell resolves bare `levain` to `levain.ps1` (ExternalScript) and blocks script execution,
    //    while explicit `levain.cmd --version` works cleanly.
    await deps.runProcess("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-InputFormat",
      "None",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      "Set-ExecutionPolicy -ExecutionPolicy Restricted -Scope CurrentUser -Force",
    ]);
    const psRestrictedRes = await deps.runProcess(
      "powershell.exe",
      [
        "-NonInteractive",
        "-InputFormat",
        "None",
        "-Command",
        [
          "$env:Path = $env:MIG_CLEAN_DIR + ';' + $env:Path",
          "$cmd = Get-Command levain -ErrorAction Stop",
          "$blocked = $false",
          "try { & levain --version | Out-Null } catch { $blocked = $true }",
          "& levain.cmd --version | Out-Null",
          "$cmdRc = $LASTEXITCODE",
          "Write-Output ('RESTRICTED_CMDTYPE=' + $cmd.CommandType)",
          "Write-Output ('RESTRICTED_BLOCKED=' + $blocked)",
          "Write-Output ('RESTRICTED_CMD_RC=' + $cmdRc)",
        ].join("; "),
      ],
      { MIG_CLEAN_DIR: cleanCompileDir },
    );
    assertOk(
      psRestrictedRes.code === 0 &&
        psRestrictedRes.stdout.includes("RESTRICTED_CMDTYPE=ExternalScript") &&
        psRestrictedRes.stdout.includes("RESTRICTED_BLOCKED=True") &&
        psRestrictedRes.stdout.includes("RESTRICTED_CMD_RC=0"),
      `under Restricted ExecutionPolicy, bare 'levain' resolves to ExternalScript (blocked) while 'levain.cmd' works (exit 0)`,
      logger,
    );

    // 2) RemoteSigned (documented Windows Client setup): real $PROFILE loads global:levain Function & activates package
    await deps.runProcess("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-InputFormat",
      "None",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      "Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser -Force",
    ]);
    const psRemoteSignedRes = await deps.runProcess("powershell.exe", [
      "-NonInteractive",
      "-InputFormat",
      "None",
      "-Command",
      [
        "$ErrorActionPreference = 'Stop'",
        "$cmd = Get-Command levain",
        "Write-Output ('REMOTESIGNED_CMDTYPE=' + $cmd.CommandType)",
        `levain activate --skip-pre ${opts.testPackage}`,
        "Write-Output ('REMOTESIGNED_ACTIVE=' + $env:LEVAIN_CURRENT)",
        `${opts.testPackage} --version`,
      ].join("; "),
    ]);
    assertOk(
      psRemoteSignedRes.code === 0,
      `under RemoteSigned (no -Bypass), PowerShell loads $PROFILE and activates '${opts.testPackage}' (exit=${psRemoteSignedRes.code})${
        psRemoteSignedRes.code !== 0 ? `\n${psRemoteSignedRes.stdout}\n${psRemoteSignedRes.stderr}` : ""
      }`,
      logger,
    );
    assertOk(
      psRemoteSignedRes.stdout.includes("REMOTESIGNED_CMDTYPE=Function"),
      "under RemoteSigned (no -Bypass), 'levain' resolves to PowerShell Function from $PROFILE",
      logger,
    );
    assertOk(
      /REMOTESIGNED_ACTIVE=levain[^\r\n]*/i.test(psRemoteSignedRes.stdout),
      `under RemoteSigned (no -Bypass), 'levain activate' sets LEVAIN_CURRENT and runs '${opts.testPackage} --version'`,
      logger,
    );

    const autoRunBeforeReinstall = await queryRegistryValue(
      deps,
      "Software\\Microsoft\\Command Processor",
      "AutoRun",
    );
    const pathBeforeReinstall = await queryRegistryValue(deps, "Environment", "Path");

    // Idempotency: re-run target install over existing 1.1.x and ensure hooks/PATH are not duplicated
    await installTargetLevain(deps, opts, cleanCompileHome, "compile");
    assertOk(
      deps.pathExists(snapshot.psProfilePath, "file") &&
        countOccurrences(deps.readTextFile(snapshot.psProfilePath), PROFILE_BEGIN_MARKER) === 1,
      "re-installing 1.1.x keeps exactly one initialization block in PowerShell $PROFILE",
      logger,
    );
    const bashProf = findActiveBashProfile(deps);
    assertOk(
      Boolean(bashProf) && countOccurrences(deps.readTextFile(bashProf!), PROFILE_BEGIN_MARKER) === 1,
      "re-installing 1.1.x keeps exactly one initialization block in Bash profile",
      logger,
    );
    const autoRunAfterReinstall = await queryRegistryValue(
      deps,
      "Software\\Microsoft\\Command Processor",
      "AutoRun",
    );
    assertOk(
      autoRunAfterReinstall.data.toLowerCase().includes("levain-hook.cmd") &&
        autoRunAfterReinstall.data === autoRunBeforeReinstall.data,
      "re-installing 1.1.x keeps CMD AutoRun unchanged without duplicating levain-hook.cmd",
      logger,
    );
    const pathAfterReinstall = await queryRegistryValue(deps, "Environment", "Path");
    const normalizePathEntries = (raw: string) =>
      raw
        .split(";")
        .map((e) => e.trim().replace(/[\\/]+/g, "\\").replace(/\\$/, "").toLowerCase())
        .filter(Boolean);
    const beforePathEntries = normalizePathEntries(pathBeforeReinstall.data);
    const afterPathEntries = normalizePathEntries(pathAfterReinstall.data);
    const normCleanDir = cleanCompileDir.replace(/[\\/]+/g, "\\").replace(/\\$/, "").toLowerCase();
    const cleanDirPathCount = afterPathEntries.filter((e) => e === normCleanDir).length;
    assertOk(
      cleanDirPathCount === 1 && afterPathEntries.length <= beforePathEntries.length,
      `re-installing 1.1.x keeps HKCU\\Environment\\Path free of duplicate levain entries (count=${cleanDirPathCount}, before=${beforePathEntries.length}, after=${afterPathEntries.length})`,
      logger,
    );

    logger.log("\n=== SCENARIO 1B: Clean 1.1.x install (bundle mode)");
    resetUserConfigForScenario();
    const cleanBundleHome = path.join(opts.workDir, "home-clean-bundle");
    await installTargetLevain(deps, opts, cleanBundleHome, "bundle");
    const cleanBundleDir = path.join(cleanBundleHome, "levain");
    assertOk(
      !deps.pathExists(path.join(cleanBundleDir, "build", "levain.exe"), "file"),
      "clean bundle install does NOT contain build/levain.exe",
      logger,
    );
    assertOk(
      deps.pathExists(path.join(cleanBundleDir, "build", "deno.exe"), "file") &&
        deps.pathExists(path.join(cleanBundleDir, "build", "levain.bundle.js"), "file"),
      "clean bundle install contains build/deno.exe + build/levain.bundle.js",
      logger,
    );
    const bundleVerRes = await deps.runProcess("cmd.exe", [
      "/d",
      "/c",
      path.join(cleanBundleDir, "levain.cmd"),
      "--version",
    ]);
    assertOk(
      bundleVerRes.code === 0 && bundleVerRes.stdout.includes(expectedTargetVer),
      `clean bundle 'levain --version' prints '${expectedTargetVer}'`,
      logger,
    );

    // =========================================================================
    // SCENARIO 2: Over-the-top upgrade (0.93.1 -> 1.1.x compile & 0.93.1 -> 1.1.x bundle)
    // =========================================================================
    logger.log(`\n=== SCENARIO 2A: Over-the-top migration (v${opts.baseVersion} -> 1.1.x compile)`);
    resetUserConfigForScenario();
    const ottCompileHome = path.join(opts.workDir, "home-ott-compile");
    await installPublishedRelease(deps, {
      repository: opts.repository,
      version: opts.baseVersion,
      levainHome: ottCompileHome,
      repo: opts.repo,
      bundle: false,
    });
    const ottCompileDir = path.join(ottCompileHome, "levain");
    const baseRegYaml = deps.readTextFile(
      path.join(ottCompileHome, ".levain", "registry", "levain.levain.yaml"),
    );
    assertOk(
      extractRecipeVersion(baseRegYaml) === opts.baseVersion,
      `baseline v${opts.baseVersion} installed and registered in .levain/registry`,
      logger,
    );
    assertOk(
      !deps.pathExists(path.join(ottCompileDir, "levain.ps1"), "file"),
      `baseline v${opts.baseVersion} does not have levain.ps1 prior to migration`,
      logger,
    );

    // Install test package and register custom extra repo using v0.93.1
    const v0InstallPkg = await deps.runProcess("cmd.exe", [
      "/d",
      "/c",
      path.join(ottCompileDir, "levain.cmd"),
      "--levainHome",
      ottCompileHome,
      "--addRepo",
      customRepoDir,
      "--skip-levain-updates",
      "install",
      opts.testPackage,
    ]);
    assertOk(
      v0InstallPkg.code === 0,
      `v${opts.baseVersion} installs '${opts.testPackage}' and saves custom repo (exit=${v0InstallPkg.code})`,
      logger,
    );

    // Upgrade over-the-top to 1.1.x (compile)
    await installTargetLevain(deps, opts, ottCompileHome, "compile");

    const ottRegAfter = deps.readTextFile(
      path.join(ottCompileHome, ".levain", "registry", "levain.levain.yaml"),
    );
    assertOk(
      extractRecipeVersion(ottRegAfter) === expectedTargetVer,
      `over-the-top upgraded registry levain version to '${expectedTargetVer}'`,
      logger,
    );
    assertOk(
      deps.pathExists(path.join(ottCompileHome, ".levain", "registry", `${opts.testPackage}.levain.yaml`), "file"),
      `over-the-top preserved pre-existing installed package '${opts.testPackage}' in .levain/registry`,
      logger,
    );
    const bkpRoot = path.join(ottCompileHome, ".levain", "backup");
    const bkpEntries = deps.pathExists(bkpRoot, "dir")
      ? deps.readDirEntries(bkpRoot).filter((e) => e.isDirectory && e.name.startsWith("bkp-"))
      : [];
    assertOk(
      bkpEntries.some((b) => deps.pathExists(path.join(bkpRoot, b.name, "levain", "build", "levain.exe"), "file")),
      `over-the-top backed up previous v${opts.baseVersion} installation under .levain/backup/bkp-*/levain`,
      logger,
    );

    // Verify custom repo from v0.93.1 config survived migration
    const listCustomRes = await deps.runProcess("cmd.exe", [
      "/d",
      "/c",
      path.join(ottCompileDir, "levain.cmd"),
      "--levainHome",
      ottCompileHome,
      "--skip-levain-updates",
      "--skip-auto-clean",
      "list",
      "mig-marker",
    ]);
    assertOk(
      listCustomRes.code === 0 && (listCustomRes.stdout + listCustomRes.stderr).includes("mig-marker"),
      `over-the-top preserved custom repository from v${opts.baseVersion} levain.config.json`,
      logger,
    );

    // Verify post-migration update, info --json, explain --uninstall, and CMD activate on inherited package
    const ottUpdateRes = await deps.runProcess("cmd.exe", [
      "/d",
      "/c",
      path.join(ottCompileDir, "levain.cmd"),
      "--levainHome",
      ottCompileHome,
      "--skip-levain-updates",
      "--skip-auto-clean",
      "update",
    ]);
    assertOk(ottUpdateRes.code === 0, `post-migration 'levain update' succeeds on inherited gitRepos/registry`, logger);

    const ottInfoJson = await deps.runProcess("cmd.exe", [
      "/d",
      "/c",
      path.join(ottCompileDir, "levain.cmd"),
      "--levainHome",
      ottCompileHome,
      "--skip-levain-updates",
      "--skip-auto-clean",
      "info",
      "--json",
      opts.testPackage,
    ]);
    assertOk(
      ottInfoJson.code === 0 && ottInfoJson.stdout.includes(`"${opts.testPackage}"`),
      `post-migration 'levain info --json ${opts.testPackage}' returns clean metadata`,
      logger,
    );

    const ottExplainUninstall = await deps.runProcess("cmd.exe", [
      "/d",
      "/c",
      path.join(ottCompileDir, "levain.cmd"),
      "--levainHome",
      ottCompileHome,
      "--skip-levain-updates",
      "--skip-auto-clean",
      "explain",
      "--uninstall",
    ]);
    assertOk(
      ottExplainUninstall.code === 0 && ottExplainUninstall.stdout.includes(opts.testPackage),
      `post-migration 'levain explain --uninstall' includes inherited v${opts.baseVersion} package '${opts.testPackage}'`,
      logger,
    );

    const cmdActivateProbe = path.join(opts.workDir, "probe-cmd-activate.cmd");
    deps.writeTextFile(
      cmdActivateProbe,
      [
        "@echo off",
        "setlocal DisableDelayedExpansion",
        'call "%MIG_LEVAIN_CMD%" activate --skip-pre %MIG_PKG% || exit /b 1',
        "%MIG_PKG% --version >nul || exit /b 1",
        "echo CMD_MIG_ACTIVE=%LEVAIN_CURRENT%",
      ].join("\r\n") + "\r\n",
    );
    const ottCmdActivate = await deps.runProcess("cmd.exe", ["/d", "/c", cmdActivateProbe], {
      MIG_LEVAIN_CMD: path.join(ottCompileDir, "levain.cmd"),
      MIG_PKG: opts.testPackage,
    });
    assertOk(
      ottCmdActivate.code === 0 && /CMD_MIG_ACTIVE=levain[^\r\n]*/i.test(ottCmdActivate.stdout),
      `post-migration CMD 'levain activate ${opts.testPackage}' activates inherited package and runs '${opts.testPackage} --version'`,
      logger,
    );

    logger.log(`\n=== SCENARIO 2B: Over-the-top variant switch (v${opts.baseVersion} compile -> 1.1.x bundle)`);
    resetUserConfigForScenario();
    const ottBundleHome = path.join(opts.workDir, "home-ott-bundle");
    await installPublishedRelease(deps, {
      repository: opts.repository,
      version: opts.baseVersion,
      levainHome: ottBundleHome,
      repo: opts.repo,
      bundle: false,
    });
    assertOk(
      deps.pathExists(path.join(ottBundleHome, "levain", "build", "levain.exe"), "file"),
      `v${opts.baseVersion} starts with compiled build/levain.exe`,
      logger,
    );

    await installTargetLevain(deps, opts, ottBundleHome, "bundle");
    const ottBundleDir = path.join(ottBundleHome, "levain");
    assertOk(
      !deps.pathExists(path.join(ottBundleDir, "build", "levain.exe"), "file"),
      "switching v0.93.1 compile -> 1.1.x bundle leaves NO stale build/levain.exe behind",
      logger,
    );
    assertOk(
      deps.pathExists(path.join(ottBundleDir, "build", "deno.exe"), "file") &&
        deps.pathExists(path.join(ottBundleDir, "build", "levain.bundle.js"), "file"),
      "switching v0.93.1 compile -> 1.1.x bundle installs deno.exe + levain.bundle.js",
      logger,
    );
    const ottBundleInfo = await deps.runProcess("cmd.exe", [
      "/d",
      "/c",
      path.join(ottBundleDir, "levain.cmd"),
      "--levainHome",
      ottBundleHome,
      "--skip-levain-updates",
      "--skip-auto-clean",
      "info",
      "--verbose",
    ]);
    assertOk(
      ottBundleInfo.code === 0 && (ottBundleInfo.stdout + ottBundleInfo.stderr).includes("levain.bundle.js"),
      "switched bundle installation executes via levain.bundle.js",
      logger,
    );

    logger.log(
      `\n=== SCENARIO 2C: Zero-parameter install.ps1 upgrade preserving custom levainHome, custom repos & bundle mode`,
    );
    resetUserConfigForScenario();
    const zeroParamHome = path.join(opts.workDir, "home-zero-param-upgrade");
    await installPublishedRelease(deps, {
      repository: opts.repository,
      version: opts.baseVersion,
      levainHome: zeroParamHome,
      repo: customRepoDir,
      bundle: false,
    });
    const zeroParamDir = path.join(zeroParamHome, "levain");
    const v0ZeroMarker = await deps.runProcess("cmd.exe", [
      "/d",
      "/c",
      path.join(zeroParamDir, "levain.cmd"),
      "--levainHome",
      zeroParamHome,
      "--skip-levain-updates",
      "install",
      "mig-marker",
    ]);
    assertOk(
      v0ZeroMarker.code === 0,
      `v${opts.baseVersion} installed custom-repo package 'mig-marker' into custom levainHome (exit=${v0ZeroMarker.code})`,
      logger,
    );

    const userCfgPath = path.join(deps.homedir(), "levain.config.json");
    const preZeroCfg = deps.pathExists(userCfgPath, "file")
      ? JSON.parse(deps.readTextFile(userCfgPath)) as Record<string, unknown>
      : { repos: [customRepoDir], levainHome: zeroParamHome };
    preZeroCfg.defaultPackage = "mig-marker";
    preZeroCfg.levainHome = zeroParamHome;
    preZeroCfg.repos = [customRepoDir];
    deps.writeTextFile(userCfgPath, JSON.stringify(preZeroCfg, null, 3));

    const normalizeWinPath = (p: string) => p.replace(/[\\/]+/g, "\\").replace(/\\$/, "").toLowerCase();
    const assertZeroParamConfigPreserved = (stageLabel: string) => {
      const cfg = JSON.parse(deps.readTextFile(userCfgPath)) as {
        levainHome?: string;
        repos?: string[];
        defaultPackage?: string;
      };
      assertOk(
        Boolean(cfg.levainHome) && normalizeWinPath(cfg.levainHome!) === normalizeWinPath(zeroParamHome),
        `${stageLabel}: preserved custom levainHome (${cfg.levainHome})`,
        logger,
      );
      assertOk(
        cfg.defaultPackage === "mig-marker",
        `${stageLabel}: preserved defaultPackage='mig-marker'`,
        logger,
      );
      const repos = Array.isArray(cfg.repos) ? cfg.repos : [];
      assertOk(
        repos.some((r) => normalizeWinPath(r) === normalizeWinPath(customRepoDir)) &&
          !repos.some((r) => r.toLowerCase().includes("levain-pkgs.git")),
        `${stageLabel}: preserved custom repo without injecting jmoalves/levain-pkgs.git (${JSON.stringify(repos)})`,
        logger,
      );
      assertOk(
        deps.pathExists(path.join(zeroParamHome, ".levain", "registry", "mig-marker.levain.yaml"), "file"),
        `${stageLabel}: preserved installed package 'mig-marker' in .levain/registry`,
        logger,
      );
    };

    const localServer = (!opts.targetVersion && opts.installScriptPath && opts.compiledSourceDir &&
        opts.bundledSourceDir && deps.startLocalReleaseServer)
      ? await deps.startLocalReleaseServer(opts.workDir, opts.compiledSourceDir, opts.bundledSourceDir)
      : undefined;

    try {
      const canRunInstallPs1 = Boolean(opts.targetVersion || (opts.installScriptPath && localServer));
      if (canRunInstallPs1) {
        // 1) Zero-parameter upgrade (v0.93.1 -> 1.1.x compile) without $levainHome / $levainRepo / $levainBundle
        await runUpgradeInstallPs1(deps, {
          repository: opts.repository,
          targetVersion: opts.targetVersion,
          installScriptPath: opts.installScriptPath,
          localUrlBase: localServer?.urlBase,
        });
        const zeroRegAfter = deps.readTextFile(
          path.join(zeroParamHome, ".levain", "registry", "levain.levain.yaml"),
        );
        assertOk(
          extractRecipeVersion(zeroRegAfter) === expectedTargetVer,
          `zero-param upgrade updated registry levain version to '${expectedTargetVer}' inside custom levainHome`,
          logger,
        );
        assertOk(
          deps.pathExists(path.join(zeroParamDir, "build", "levain.exe"), "file") &&
            !deps.pathExists(path.join(zeroParamDir, "build", "levain.bundle.js"), "file"),
          "zero-param upgrade from v0.93.1 kept compiled build/levain.exe",
          logger,
        );
        assertZeroParamConfigPreserved("zero-param v0.93.1 -> compile");

        // 2) Switch to bundle passing ONLY $levainBundle='true' (still no $levainHome / $levainRepo)
        await runUpgradeInstallPs1(deps, {
          repository: opts.repository,
          targetVersion: opts.targetVersion,
          installScriptPath: opts.installScriptPath,
          localUrlBase: localServer?.urlBase,
          bundle: true,
        });
        assertOk(
          !deps.pathExists(path.join(zeroParamDir, "build", "levain.exe"), "file") &&
            deps.pathExists(path.join(zeroParamDir, "build", "levain.bundle.js"), "file"),
          "bundle-only install.ps1 switched custom levainHome to bundle cleanly",
          logger,
        );
        assertZeroParamConfigPreserved("bundle-only switch");

        // 3) Re-run install.ps1 with ZERO parameters (no $levainBundle either) -> must preserve bundle mode!
        await runUpgradeInstallPs1(deps, {
          repository: opts.repository,
          targetVersion: opts.targetVersion,
          installScriptPath: opts.installScriptPath,
          localUrlBase: localServer?.urlBase,
        });
        assertOk(
          !deps.pathExists(path.join(zeroParamDir, "build", "levain.exe"), "file") &&
            deps.pathExists(path.join(zeroParamDir, "build", "levain.bundle.js"), "file"),
          "zero-param re-run preserved existing bundle mode automatically",
          logger,
        );
        assertZeroParamConfigPreserved("zero-param bundle preservation");

        // 4) Explicit $levainBundle='false' (still no $levainHome / $levainRepo) -> switches back to compile
        await runUpgradeInstallPs1(deps, {
          repository: opts.repository,
          targetVersion: opts.targetVersion,
          installScriptPath: opts.installScriptPath,
          localUrlBase: localServer?.urlBase,
          bundle: false,
        });
        assertOk(
          deps.pathExists(path.join(zeroParamDir, "build", "levain.exe"), "file") &&
            !deps.pathExists(path.join(zeroParamDir, "build", "levain.bundle.js"), "file"),
          "explicit $levainBundle='false' switched custom levainHome back to compiled levain.exe",
          logger,
        );
        assertZeroParamConfigPreserved("explicit bundle=false switch-back");
      } else {
        // Direct source fallback when --install-script is omitted: verify levain.cmd without --levainHome / --addRepo
        const directRes = await deps.runProcess("cmd.exe", [
          "/d",
          "/c",
          path.join(opts.compiledSourceDir!, "levain.cmd"),
          "--skip-levain-updates",
          "--skip-auto-clean",
          "install",
          "--force",
          "levain",
        ]);
        assertOk(
          directRes.code === 0,
          `zero-flag levain.cmd upgrade succeeded without --levainHome or --addRepo (exit=${directRes.code})`,
          logger,
        );
        assertZeroParamConfigPreserved("zero-flag source upgrade");
      }
    } finally {
      if (localServer) {
        await localServer.close();
      }
    }

    // =========================================================================
    // SCENARIO 3: Self-upgrade handoff (0.93.1 legacy :fnUpgrade & 1.1.x bundle marker)
    // =========================================================================
    logger.log(`\n=== SCENARIO 3A: Self-upgrade handoff from v${opts.baseVersion} (:fnUpgrade forwarding %*)`);
    resetUserConfigForScenario();
    const selfUpHome = path.join(opts.workDir, "home-self-upgrade");
    await installPublishedRelease(deps, {
      repository: opts.repository,
      version: opts.baseVersion,
      levainHome: selfUpHome,
      repo: opts.repo,
      bundle: false,
    });
    const selfUpLevainDir = path.join(selfUpHome, "levain");
    const v0SelfPkg = await deps.runProcess("cmd.exe", [
      "/d",
      "/c",
      path.join(selfUpLevainDir, "levain.cmd"),
      "--levainHome",
      selfUpHome,
      "--skip-levain-updates",
      "install",
      opts.testPackage,
    ]);
    assertOk(
      v0SelfPkg.code === 0,
      `v${opts.baseVersion} installed '${opts.testPackage}' prior to self-upgrade`,
      logger,
    );

    const tempLevain = path.join(deps.tempdir(), "levain");
    if (deps.pathExists(tempLevain, "dir")) {
      deps.removePath(tempLevain);
    }
    // Pre-populate stale older directory to verify v0.93.1 lexicographical `for /d %%l in (%TEMP%\levain\levain-*)` picks 1.1.x
    deps.mkdirRecursive(path.join(tempLevain, `levain-${opts.baseVersion}`));
    const stagedCompile = await stageReleaseDirInTemp(deps, opts, tempLevain, "compile");
    assertOk(
      deps.pathExists(path.join(stagedCompile.stagedDir, "levain.cmd"), "file"),
      `staged target release in ${stagedCompile.stagedDir}`,
      logger,
    );

    // Execute the exact v0.93.1 levain.cmd :fnUpgrade sequence forwarding `%*` with `--ask-password`
    // (verifying 1.1.x skips credential prompts during `--levain-upgrade` instead of hanging on stdin)
    const v0HandoffScript = path.join(opts.workDir, "run-v0-upgrade-handoff.cmd");
    deps.writeTextFile(
      v0HandoffScript,
      [
        "@echo off",
        "setlocal DisableDelayedExpansion",
        "set levainDir=",
        "for /d %%l in ( %TEMP%\\levain\\levain-* ) do (",
        "    set levainDir=%%l",
        ")",
        'if "a%levainDir%" == "a" exit /b 1',
        'call "%levainDir%\\levain.cmd" "--levainHome=%MIG_MY_PATH%\\.." --levain-upgrade --ask-password install %MIG_PKG% --force < nul',
        "exit /b %ERRORLEVEL%",
      ].join("\r\n") + "\r\n",
    );
    const handoffRes = await deps.runProcess("cmd.exe", ["/d", "/c", v0HandoffScript], {
      MIG_MY_PATH: selfUpLevainDir,
      MIG_PKG: opts.testPackage,
    });
    assertOk(
      handoffRes.code === 0,
      `v${opts.baseVersion} -> 1.1.x self-upgrade handoff with forwarded '--ask-password install ${opts.testPackage} --force' succeeds (exit=${handoffRes.code})${
        handoffRes.code !== 0 ? `\n${handoffRes.stdout}\n${handoffRes.stderr}` : ""
      }`,
      logger,
    );

    const selfUpRegAfter = deps.readTextFile(
      path.join(selfUpHome, ".levain", "registry", "levain.levain.yaml"),
    );
    assertOk(
      extractRecipeVersion(selfUpRegAfter) === expectedTargetVer,
      `self-upgrade updated installed levain registry recipe to '${expectedTargetVer}'`,
      logger,
    );
    assertOk(
      deps.pathExists(path.join(selfUpHome, ".levain", "registry", `${opts.testPackage}.levain.yaml`), "file"),
      `self-upgrade preserved '${opts.testPackage}' in .levain/registry`,
      logger,
    );

    logger.log("\n=== SCENARIO 3B: Bundled self-upgrade handoff (bundle -> bundle via upgrade-target.txt)");
    if (deps.pathExists(tempLevain, "dir")) {
      deps.removePath(tempLevain);
    }
    const stagedBundleNext = opts.bundledSourceDir
      ? await stageReleaseDirInTemp(deps, opts, tempLevain, "bundle", "9.9.9")
      : await stageReleaseDirInTemp(deps, opts, tempLevain, "bundle");
    assertOk(
      deps.pathExists(path.join(stagedBundleNext.stagedDir, "levain.cmd"), "file") &&
        !deps.pathExists(path.join(stagedBundleNext.stagedDir, "build", "levain.exe"), "file") &&
        deps.pathExists(path.join(stagedBundleNext.stagedDir, "build", "levain.bundle.js"), "file"),
      `staged bundle upgrade archive extracts levain-${stagedBundleNext.stagedVersion}/ without build/levain.exe`,
      logger,
    );

    // If testing a published --target-version, downgrade registry marker first to prove --levain-upgrade overwrites it
    if (!opts.bundledSourceDir) {
      const regPath = path.join(cleanBundleHome, ".levain", "registry", "levain.levain.yaml");
      const curYaml = deps.readTextFile(regPath);
      deps.writeTextFile(regPath, curYaml.replace(/^\s*version:\s*[^\r\n]+/m, "version: 1.1.0"));
    }

    deps.writeTextFile(
      path.join(tempLevain, "upgrade-target.txt"),
      `levain-${stagedBundleNext.stagedVersion}\r\n`,
    );

    const v1BundleHandoff = path.join(opts.workDir, "run-v1-bundle-handoff.cmd");
    deps.writeTextFile(
      v1BundleHandoff,
      [
        "@echo off",
        "setlocal DisableDelayedExpansion",
        'set "levainDir="',
        'set "upgradeTargetFile=%TEMP%\\levain\\upgrade-target.txt"',
        'if exist "%upgradeTargetFile%" (',
        '    for /f "usebackq delims=" %%v in (`findstr /R /X "levain-[0-9][0-9]*\\.[0-9][0-9]*\\.[0-9][0-9]*" "%upgradeTargetFile%" 2^>nul`) do (',
        '        if not defined levainDir if exist "%TEMP%\\levain\\%%v\\levain.cmd" (',
        '            set "levainDir=%TEMP%\\levain\\%%v"',
        "        )",
        "    )",
        '    del "%upgradeTargetFile%" >nul 2>&1',
        ")",
        "if not defined levainDir exit /b 1",
        'call "%levainDir%\\levain.cmd" "--levainHome=%MIG_MY_PATH%\\.." --levain-upgrade < nul',
        "exit /b %ERRORLEVEL%",
      ].join("\r\n") + "\r\n",
    );
    const bundleUpRes = await deps.runProcess("cmd.exe", ["/d", "/c", v1BundleHandoff], {
      MIG_MY_PATH: cleanBundleDir,
    });
    assertOk(
      bundleUpRes.code === 0,
      `bundle -> bundle upgrade handoff via upgrade-target.txt succeeds (exit=${bundleUpRes.code})${
        bundleUpRes.code !== 0 ? `\n${bundleUpRes.stdout}\n${bundleUpRes.stderr}` : ""
      }`,
      logger,
    );
    assertOk(
      !deps.pathExists(path.join(tempLevain, "upgrade-target.txt"), "file"),
      "upgrade-target.txt marker consumed and deleted during handoff",
      logger,
    );
    assertOk(
      !deps.pathExists(path.join(cleanBundleDir, "build", "levain.exe"), "file") &&
        deps.pathExists(path.join(cleanBundleDir, "build", "levain.bundle.js"), "file"),
      "upgraded bundle installation remains pure bundle (no build/levain.exe)",
      logger,
    );
    const upgradedBundleVer = await deps.runProcess("cmd.exe", [
      "/d",
      "/c",
      path.join(cleanBundleDir, "levain.cmd"),
      "--version",
    ]);
    assertOk(
      upgradedBundleVer.code === 0 && upgradedBundleVer.stdout.includes(stagedBundleNext.stagedVersion),
      `upgraded bundle installation reports expected version '${stagedBundleNext.stagedVersion}'`,
      logger,
    );

    logger.log("\n=== ALL WINDOWS MIGRATION E2E CHECKS PASSED ===");
  } finally {
    logger.log("\n=== MIGRATION E2E: Restoring baseline user state");
    await restoreUserState(snapshot, deps);
  }
}

function copyDirSyncRecursive(srcDir: string, dstDir: string): void {
  Deno.mkdirSync(dstDir, { recursive: true });
  for (const entry of Deno.readDirSync(srcDir)) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory) {
      copyDirSyncRecursive(srcPath, dstPath);
    } else if (entry.isFile) {
      Deno.copyFileSync(srcPath, dstPath);
    }
  }
}

export function buildSanitizedChildEnv(
  cmd: string,
  extraEnv?: Record<string, string>,
): { clearEnv: boolean; env?: Record<string, string> } {
  const isWindowsPs = /(?:^|[\\/])powershell(?:\.exe)?$/i.test(cmd);
  if (!isWindowsPs && !extraEnv) {
    return { clearEnv: false };
  }
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (isWindowsPs && k.toLowerCase() === "psmodulepath") {
      continue;
    }
    merged[k] = v;
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      merged[k] = v;
    }
  }
  return { clearEnv: isWindowsPs, env: merged };
}

export async function createLocalReleaseServer(
  workDir: string,
  compiledSourceDir: string,
  bundledSourceDir: string,
  runProcess: MigrationVerifyDeps["runProcess"],
): Promise<LocalReleaseServer> {
  const pkgDir = path.join(workDir, "local-release-zips");
  Deno.mkdirSync(pkgDir, { recursive: true });

  const buildZip = async (srcDir: string, zipName: string): Promise<{ bytes: Uint8Array; sha256: string }> => {
    const zipPath = path.join(pkgDir, zipName);
    const res = await runProcess(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-InputFormat",
        "None",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "$ErrorActionPreference = 'Stop'; Compress-Archive -Path (Join-Path $env:MIG_ZIP_SRC '*') -DestinationPath $env:MIG_ZIP_DST -CompressionLevel NoCompression -Force",
      ],
      { MIG_ZIP_SRC: srcDir, MIG_ZIP_DST: zipPath },
    );
    if (res.code !== 0) {
      throw new Error(`Failed to package local release zip ${zipName}: ${res.stderr || res.stdout}`);
    }
    const bytes = Deno.readFileSync(zipPath);
    const digest = await crypto.subtle.digest("SHA-256", bytes.slice().buffer);
    const sha256 = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return { bytes, sha256 };
  };

  const compilePkg = await buildZip(compiledSourceDir, "levain-windows-x86_64.zip");
  const bundlePkg = await buildZip(bundledSourceDir, "levain-bundle-windows-x86_64.zip");

  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
    const reqPath = new URL(req.url).pathname;
    const headers = { connection: "close" };
    if (reqPath.endsWith("/levain-windows-x86_64.zip")) {
      return new Response(compilePkg.bytes.slice(), { status: 200, headers });
    }
    if (reqPath.endsWith("/levain-windows-x86_64.zip.sha256")) {
      return new Response(`${compilePkg.sha256}  levain-windows-x86_64.zip\n`, { status: 200, headers });
    }
    if (reqPath.endsWith("/levain-bundle-windows-x86_64.zip")) {
      return new Response(bundlePkg.bytes.slice(), { status: 200, headers });
    }
    if (reqPath.endsWith("/levain-bundle-windows-x86_64.zip.sha256")) {
      return new Response(`${bundlePkg.sha256}  levain-bundle-windows-x86_64.zip\n`, { status: 200, headers });
    }
    return new Response("Not Found", { status: 404, headers });
  });

  return {
    urlBase: `http://127.0.0.1:${server.addr.port}`,
    close: async () => {
      await server.shutdown();
    },
  };
}

export function createDefaultMigrationDeps(): MigrationVerifyDeps {
  const runProcess: MigrationVerifyDeps["runProcess"] = async (
    cmd: string,
    args: string[],
    env?: Record<string, string>,
  ): Promise<ProcessResult> => {
    const envOpts = buildSanitizedChildEnv(cmd, env);
    const out = await new Deno.Command(cmd, {
      args,
      clearEnv: envOpts.clearEnv,
      env: envOpts.env,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    const decoder = new TextDecoder();
    return {
      code: out.code,
      stdout: decoder.decode(out.stdout),
      stderr: decoder.decode(out.stderr),
    };
  };

  return {
    pathExists: (targetPath: string, kind: "file" | "dir"): boolean => {
      try {
        const stat = Deno.statSync(targetPath);
        return kind === "dir" ? stat.isDirectory : stat.isFile;
      } catch {
        return false;
      }
    },
    readDirEntries: (dirPath: string) =>
      Array.from(Deno.readDirSync(dirPath), (e) => ({
        name: e.name,
        isFile: e.isFile,
        isDirectory: e.isDirectory,
      })),
    readTextFile: (filePath: string) => Deno.readTextFileSync(filePath),
    writeTextFile: (filePath: string, content: string) => Deno.writeTextFileSync(filePath, content),
    mkdirRecursive: (dirPath: string) => Deno.mkdirSync(dirPath, { recursive: true }),
    copyDirRecursive: copyDirSyncRecursive,
    removePath: (targetPath: string) => {
      try {
        Deno.removeSync(targetPath, { recursive: true });
      } catch {
        // Best-effort cleanup
      }
    },
    runProcess,
    homedir: () => Deno.env.get("HOME")?.trim() || os.homedir(),
    tempdir: () => os.tmpdir(),
    startLocalReleaseServer: (workDir, compiledSourceDir, bundledSourceDir) =>
      createLocalReleaseServer(workDir, compiledSourceDir, bundledSourceDir, runProcess),
    logger: console,
  };
}

export async function main(rawArgs = Deno.args): Promise<void> {
  const opts = parseMigrationVerifyArgs(rawArgs);
  await verifyWindowsMigration(opts, createDefaultMigrationDeps());
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    Deno.exit(1);
  });
}
