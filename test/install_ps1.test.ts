import { assert, assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import * as path from "@std/path";
import * as zip from "@zip.js/zip.js";

import OsUtils from "../src/lib/os/os_utils.ts";

zip.configure({ useWebWorkers: false });

const INSTALL_PS1_PATH = path.fromFileUrl(new URL("../install/install.ps1", import.meta.url));

async function makeStubZip(
  variant: "compile" | "bundle",
  exitCode = 0,
): Promise<{ bytes: Uint8Array; sha256: string }> {
  const cmdContent = [
    "@echo off",
    "setlocal DisableDelayedExpansion",
    `> "%LEVAIN_INSTALL_PROBE%" echo VARIANT=${variant}`,
    ":loop",
    'if "%~1"=="" goto :done',
    '>> "%LEVAIN_INSTALL_PROBE%" echo ARG=%~1',
    "shift",
    "goto :loop",
    ":done",
    `exit /b ${exitCode}`,
    "",
  ].join("\r\n");

  const writer = new zip.ZipWriter(new zip.Uint8ArrayWriter());
  await writer.add("levain.cmd", new zip.TextReader(cmdContent));
  const bytes = await writer.close();
  const digest = await crypto.subtle.digest("SHA-256", bytes.slice().buffer);
  const sha256 = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return { bytes, sha256 };
}

function buildSanitizedPsEnv(extraEnv: Record<string, string>): Record<string, string> {
  const blockedLower = new Set([
    "psmodulepath",
    "levainhome",
    "levain_repository",
    "repository",
    "homedrive",
    "homepath",
  ]);
  for (const key of Object.keys(extraEnv)) {
    blockedLower.add(key.toLowerCase());
  }

  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (blockedLower.has(k.toLowerCase())) {
      continue;
    }
    merged[k] = v;
  }
  return { ...merged, ...extraEnv };
}

function parseProbeFile(probePath: string): { variant: string; args: string[] } {
  const lines = Deno.readTextFileSync(probePath)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  let variant = "";
  const args: string[] = [];
  for (const line of lines) {
    if (line.startsWith("VARIANT=")) {
      variant = line.slice("VARIANT=".length);
    } else if (line.startsWith("ARG=")) {
      args.push(line.slice("ARG=".length));
    }
  }
  return { variant, args };
}

function pathExists(targetPath: string): boolean {
  try {
    Deno.statSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

Deno.test("install.ps1 preserves existing config contract and security invariants", () => {
  const script = Deno.readTextFileSync(INSTALL_PS1_PATH).replaceAll("\r\n", "\n");

  // Runs inside an isolated scriptblock so `iwr ... | iex` does not pollute caller scope
  assertStringIncludes(script, "& {\n  $ErrorActionPreference = 'Stop'");
  assertStringIncludes(script, "Get-FileHash -LiteralPath $TempLevainZip -Algorithm SHA256");
  assertStringIncludes(script, "DOWNLOAD FAILED - Invalid SHA-256 checksum format");
  assertStringIncludes(script, "DOWNLOAD FAILED - Wrong checksum");

  // Validates inputs fail-closed ($levainVersion, $levainRepository, $levainBundle)
  assertStringIncludes(script, "Invalid `$levainVersion value");
  assertStringIncludes(script, "Invalid Levain repository slug");
  assertStringIncludes(script, "Invalid `$levainBundle value");

  // Reads existing levain.config.json (UTF-8) with legacy .levain/config.json fallback and fails closed on corrupt JSON
  assertStringIncludes(script, 'Join-Path $userHome "levain.config.json"');
  assertStringIncludes(script, "Get-Content -LiteralPath $existingConfigFile -Raw -Encoding UTF8");
  assertStringIncludes(script, 'Join-Path (Join-Path $legacyCandidateHome ".levain") "config.json"');
  assertStringIncludes(script, "Could not parse existing Levain configuration");

  // Preserves existing levainHome, repos, and bundle mode unless explicitly overridden
  assertStringIncludes(
    script,
    'if ($explicitLevainHome) {\n      $levainInstallArgs += @("--levainHome", "$explicitLevainHome")',
  );
  assertStringIncludes(script, 'if ($addRepoArg) {\n      $levainInstallArgs += @("--addRepo", "$addRepoArg")');
  assertStringIncludes(script, "build\\levain.bundle.js");
  assertStringIncludes(script, "build\\levain.exe");

  // Prefers direct binary invocation for v1 releases and guards cmd.exe fallback against metacharacters
  assertStringIncludes(script, "& $extractedExe @levainInstallArgs");
  assertStringIncludes(
    script,
    "& $extractedDeno run --no-check --cached-only --allow-all $extractedBundle @levainInstallArgs",
  );
  assertStringIncludes(script, "Unsafe character for cmd.exe launcher");

  // Always skips in-flight Levain self-update checks during install.ps1 execution
  assertStringIncludes(script, '$levainInstallArgs += "--skip-levain-updates"');
  assertStringIncludes(script, '$levainInstallArgs += @("install", "--force", "levain")');

  // Resilient cleanup and plaintext HTTP warning
  assertStringIncludes(script, "Could not fully remove temporary directory");
  assertStringIncludes(script, "Downloading Levain over unencrypted HTTP");

  // Guard against PowerShell "$var:" scope-parsing traps in non-comment lines (ignoring valid scopes like $env:)
  const scopeTrapRe = /"[^"]*\$(?!(?:env|script|global|local|private|using):)[A-Za-z_][A-Za-z0-9_]*:[^"]*"/i;
  for (const line of script.split("\n")) {
    if (/^\s*#/.test(line)) continue;
    assert(!scopeTrapRe.test(line), `Unexpected PowerShell "$var:" scope trap in line: ${line}`);
  }
});

if (OsUtils.isWindows()) {
  Deno.test("install.ps1 executes fresh, config-preserving, bundle-preserving, and fail-closed flows on Windows", async (t) => {
    const compileZip = await makeStubZip("compile");
    const bundleZip = await makeStubZip("bundle");
    const failingZip = await makeStubZip("compile", 7);

    const requestedPaths: string[] = [];
    const closeHeaders = { connection: "close" };

    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
      const reqPath = new URL(req.url).pathname;
      requestedPaths.push(reqPath);
      if (reqPath === "/bad-checksum/releases/latest/download/levain-windows-x86_64.zip") {
        return new Response(compileZip.bytes.slice(), { status: 200, headers: closeHeaders });
      }
      if (reqPath === "/bad-checksum/releases/latest/download/levain-windows-x86_64.zip.sha256") {
        return new Response(`${"0".repeat(64)}  levain-windows-x86_64.zip\n`, { status: 200, headers: closeHeaders });
      }
      if (reqPath === "/fail-cmd/releases/latest/download/levain-windows-x86_64.zip") {
        return new Response(failingZip.bytes.slice(), { status: 200, headers: closeHeaders });
      }
      if (reqPath === "/fail-cmd/releases/latest/download/levain-windows-x86_64.zip.sha256") {
        return new Response(`${failingZip.sha256}  levain-windows-x86_64.zip\n`, {
          status: 200,
          headers: closeHeaders,
        });
      }
      if (
        reqPath === "/releases/latest/download/levain-windows-x86_64.zip" ||
        reqPath === "/releases/download/v1.1.6/levain-windows-x86_64.zip"
      ) {
        return new Response(compileZip.bytes.slice(), { status: 200, headers: closeHeaders });
      }
      if (
        reqPath === "/releases/latest/download/levain-windows-x86_64.zip.sha256" ||
        reqPath === "/releases/download/v1.1.6/levain-windows-x86_64.zip.sha256"
      ) {
        return new Response(`${compileZip.sha256}  levain-windows-x86_64.zip\n`, {
          status: 200,
          headers: closeHeaders,
        });
      }
      if (
        reqPath === "/releases/latest/download/levain-bundle-windows-x86_64.zip" ||
        reqPath === "/releases/download/v1.1.6/levain-bundle-windows-x86_64.zip"
      ) {
        return new Response(bundleZip.bytes.slice(), { status: 200, headers: closeHeaders });
      }
      if (
        reqPath === "/releases/latest/download/levain-bundle-windows-x86_64.zip.sha256" ||
        reqPath === "/releases/download/v1.1.6/levain-bundle-windows-x86_64.zip.sha256"
      ) {
        return new Response(`${bundleZip.sha256}  levain-bundle-windows-x86_64.zip\n`, {
          status: 200,
          headers: closeHeaders,
        });
      }
      return new Response("Not Found", { status: 404, headers: closeHeaders });
    });

    const baseUrl = `http://127.0.0.1:${server.addr.port}`;
    let tempRoot: string | undefined;

    try {
      tempRoot = Deno.makeTempDirSync({ prefix: "levain-install-ps1-test-" });
      const isolatedTemp = path.join(tempRoot, "ps-temp");
      Deno.mkdirSync(isolatedTemp, { recursive: true });

      const runInstallPs1 = async (
        caseName: string,
        homeDir: string,
        psPrelude: string,
        options: {
          extraEnv?: Record<string, string>;
          invokeViaIex?: boolean;
          psPostlude?: string;
        } = {},
      ) => {
        requestedPaths.length = 0;
        const probePath = path.join(tempRoot!, `${caseName}.probe`);
        const invokeStmt = options.invokeViaIex
          ? "Get-Content -LiteralPath $env:TEST_INSTALL_PS1 -Raw -Encoding UTF8 | Invoke-Expression"
          : "& $env:TEST_INSTALL_PS1";
        const command = [
          "$ErrorActionPreference = 'Stop'",
          psPrelude,
          invokeStmt,
          options.psPostlude ?? "",
        ].filter(Boolean).join("; ");

        const out = await new Deno.Command("powershell.exe", {
          args: [
            "-NoProfile",
            "-NonInteractive",
            "-InputFormat",
            "None",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            command,
          ],
          clearEnv: true,
          env: buildSanitizedPsEnv({
            HOME: homeDir,
            USERPROFILE: homeDir,
            TEMP: isolatedTemp,
            TMP: isolatedTemp,
            TEST_INSTALL_PS1: INSTALL_PS1_PATH,
            TEST_BASE_URL: baseUrl,
            LEVAIN_INSTALL_PROBE: probePath,
            ...(options.extraEnv ?? {}),
          }),
          stdout: "piped",
          stderr: "piped",
        }).output();

        const decoder = new TextDecoder();
        return {
          code: out.code,
          stdout: decoder.decode(out.stdout),
          stderr: decoder.decode(out.stderr),
          probePath,
          requestedPaths: [...requestedPaths],
        };
      };

      await t.step(
        "fresh install defaults to compile, omits --levainHome, and adds default levain-pkgs repo",
        async () => {
          const homeDir = path.join(tempRoot!, "fresh-home");
          Deno.mkdirSync(homeDir, { recursive: true });
          const res = await runInstallPs1(
            "fresh",
            homeDir,
            "$levainHeadless = 'true'; $levainUrlBase = $env:TEST_BASE_URL",
          );
          assertEquals(res.code, 0, `${res.stdout}\n${res.stderr}`);
          assertEquals(res.requestedPaths, [
            "/releases/latest/download/levain-windows-x86_64.zip.sha256",
            "/releases/latest/download/levain-windows-x86_64.zip",
          ]);
          const probe = parseProbeFile(res.probePath);
          assertEquals(probe.variant, "compile");
          assertEquals(probe.args, [
            "--addRepo",
            "https://github.com/jmoalves/levain-pkgs.git",
            "--skip-levain-updates",
            "--skip-auto-clean",
            "install",
            "--force",
            "levain",
          ]);
        },
      );

      await t.step(
        "zero-parameter upgrade preserves existing custom levainHome, corporate repos, and allows $levainBundle='true'",
        async () => {
          const homeDir = path.join(tempRoot!, "existing-corp-home");
          const customHome = path.join(tempRoot!, "corp-dev-env");
          Deno.mkdirSync(homeDir, { recursive: true });
          Deno.mkdirSync(path.join(customHome, "levain", "build"), { recursive: true });
          Deno.writeTextFileSync(path.join(customHome, "levain", "build", "levain.exe"), "old-exe");
          Deno.writeTextFileSync(
            path.join(homeDir, "levain.config.json"),
            JSON.stringify({
              levainHome: customHome,
              repos: ["https://gitlab.example.org/team/levain-pkgs.git"],
            }),
          );

          const res = await runInstallPs1(
            "upgrade-corp",
            homeDir,
            "$levainHeadless = 'true'; $levainUrlBase = $env:TEST_BASE_URL",
          );
          assertEquals(res.code, 0, `${res.stdout}\n${res.stderr}`);
          assertStringIncludes(res.stdout, "Preserving existing levainHome");
          assertStringIncludes(res.stdout, "https://gitlab.example.org/team/levain-pkgs.git");
          const probe = parseProbeFile(res.probePath);
          assertEquals(probe.variant, "compile");
          assertEquals(probe.args, [
            "--skip-levain-updates",
            "--skip-auto-clean",
            "install",
            "--force",
            "levain",
          ]);

          // Switching compile -> bundle via $levainBundle='true' still preserves levainHome and repos
          const toBundleRes = await runInstallPs1(
            "upgrade-corp-to-bundle",
            homeDir,
            "$levainHeadless = 'true'; $levainBundle = 'true'; $levainUrlBase = $env:TEST_BASE_URL",
          );
          assertEquals(toBundleRes.code, 0, `${toBundleRes.stdout}\n${toBundleRes.stderr}`);
          const toBundleProbe = parseProbeFile(toBundleRes.probePath);
          assertEquals(toBundleProbe.variant, "bundle");
          assertEquals(toBundleProbe.args, [
            "--skip-levain-updates",
            "--skip-auto-clean",
            "install",
            "--force",
            "levain",
          ]);
        },
      );

      await t.step(
        "zero-parameter upgrade preserves UTF-8 bundle path unless $levainBundle='false' and rejects typos",
        async () => {
          const homeDir = path.join(tempRoot!, "existing-bundle-home");
          // Accented UTF-8 directory proves PowerShell 5.1 reads levain.config.json as UTF-8 when probing build\levain.bundle.js
          const customHome = path.join(tempRoot!, "João-bundle-env");
          Deno.mkdirSync(homeDir, { recursive: true });
          Deno.mkdirSync(path.join(customHome, "levain", "build"), { recursive: true });
          Deno.writeTextFileSync(path.join(customHome, "levain", "build", "levain.bundle.js"), "bundle");
          Deno.writeTextFileSync(
            path.join(homeDir, "levain.config.json"),
            JSON.stringify({
              levainHome: customHome,
              repos: ["https://gitlab.example.org/team/levain-pkgs.git"],
            }),
          );

          // 1) No $levainBundle -> stays on bundle
          const keepBundleRes = await runInstallPs1(
            "keep-bundle",
            homeDir,
            "$levainHeadless = 'true'; $levainUrlBase = $env:TEST_BASE_URL",
          );
          assertEquals(keepBundleRes.code, 0, `${keepBundleRes.stdout}\n${keepBundleRes.stderr}`);
          assertStringIncludes(keepBundleRes.stdout, "Preserving existing bundle installation");
          const keepProbe = parseProbeFile(keepBundleRes.probePath);
          assertEquals(keepProbe.variant, "bundle");
          assertEquals(keepProbe.args, [
            "--skip-levain-updates",
            "--skip-auto-clean",
            "install",
            "--force",
            "levain",
          ]);

          // 2) Explicit $levainBundle='false' -> switches back to compile
          const switchCompileRes = await runInstallPs1(
            "switch-compile",
            homeDir,
            "$levainHeadless = 'true'; $levainBundle = 'false'; $levainUrlBase = $env:TEST_BASE_URL",
          );
          assertEquals(switchCompileRes.code, 0, `${switchCompileRes.stdout}\n${switchCompileRes.stderr}`);
          const switchProbe = parseProbeFile(switchCompileRes.probePath);
          assertEquals(switchProbe.variant, "compile");
          assertEquals(switchProbe.args, [
            "--skip-levain-updates",
            "--skip-auto-clean",
            "install",
            "--force",
            "levain",
          ]);

          // 3) Invalid $levainBundle typo fails closed instead of silently downgrading to levain.exe
          const typoRes = await runInstallPs1(
            "bundle-typo",
            homeDir,
            "$levainHeadless = 'true'; $levainBundle = 'tru'; $levainUrlBase = $env:TEST_BASE_URL",
          );
          assert(typoRes.code !== 0, "Expected non-zero exit code for invalid $levainBundle");
          assertStringIncludes(typoRes.stdout + typoRes.stderr, "Invalid $levainBundle value");
          assertEquals(typoRes.requestedPaths.length, 0);
        },
      );

      await t.step(
        "explicit $levainHome (with trailing slash), $levainRepo, and v-prefixed $levainVersion normalize cleanly",
        async () => {
          const homeDir = path.join(tempRoot!, "explicit-home");
          const explicitTarget = path.join(tempRoot!, "My Explicit Home");
          Deno.mkdirSync(homeDir, { recursive: true });
          Deno.writeTextFileSync(
            path.join(homeDir, "levain.config.json"),
            JSON.stringify({
              levainHome: path.join(tempRoot!, "prior-home"),
              repos: ["https://corp.example.org/existing.git"],
            }),
          );

          // Full explicit override with trailing slash on space path + leading 'v' on version + trailing '/' on urlBase
          const res = await runInstallPs1(
            "explicit",
            homeDir,
            [
              "$levainHeadless = 'true'",
              "$levainVersion = 'v1.1.6'",
              "$levainHome = $env:TEST_EXPLICIT_HOME + '\\'",
              "$levainRepo = 'https://git.example.org/custom/pkgs.git'",
              "$levainUrlBase = $env:TEST_BASE_URL + '/'",
            ].join("; "),
            { extraEnv: { TEST_EXPLICIT_HOME: explicitTarget } },
          );
          assertEquals(res.code, 0, `${res.stdout}\n${res.stderr}`);
          assertEquals(res.requestedPaths, [
            "/releases/download/v1.1.6/levain-windows-x86_64.zip.sha256",
            "/releases/download/v1.1.6/levain-windows-x86_64.zip",
          ]);
          const probe = parseProbeFile(res.probePath);
          assertEquals(probe.variant, "compile");
          assertEquals(probe.args, [
            "--addRepo",
            "https://git.example.org/custom/pkgs.git",
            "--levainHome",
            explicitTarget,
            "--skip-levain-updates",
            "--skip-auto-clean",
            "install",
            "--force",
            "levain",
          ]);

          // Partial override: $levainRepo only -> preserves existing levainHome (omits --levainHome)
          const repoOnlyRes = await runInstallPs1(
            "repo-only",
            homeDir,
            "$levainHeadless = 'true'; $levainRepo = 'https://git.example.org/extra.git'; $levainUrlBase = $env:TEST_BASE_URL",
          );
          assertEquals(repoOnlyRes.code, 0, `${repoOnlyRes.stdout}\n${repoOnlyRes.stderr}`);
          assertEquals(parseProbeFile(repoOnlyRes.probePath).args, [
            "--addRepo",
            "https://git.example.org/extra.git",
            "--skip-levain-updates",
            "--skip-auto-clean",
            "install",
            "--force",
            "levain",
          ]);

          // Partial override: $levainHome only -> preserves existing repos (omits --addRepo)
          const homeOnlyRes = await runInstallPs1(
            "home-only",
            homeDir,
            "$levainHeadless = 'true'; $levainHome = $env:TEST_EXPLICIT_HOME; $levainUrlBase = $env:TEST_BASE_URL",
            { extraEnv: { TEST_EXPLICIT_HOME: explicitTarget } },
          );
          assertEquals(homeOnlyRes.code, 0, `${homeOnlyRes.stdout}\n${homeOnlyRes.stderr}`);
          assertEquals(parseProbeFile(homeOnlyRes.probePath).args, [
            "--levainHome",
            explicitTarget,
            "--skip-levain-updates",
            "--skip-auto-clean",
            "install",
            "--force",
            "levain",
          ]);
        },
      );

      await t.step(
        "legacy .levain/config.json preserves repos and repeated iex runs under StrictMode keep scope clean",
        async () => {
          const homeDir = path.join(tempRoot!, "legacy-home");
          const legacyCfgDir = path.join(homeDir, "levain", ".levain");
          Deno.mkdirSync(legacyCfgDir, { recursive: true });
          Deno.writeTextFileSync(
            path.join(legacyCfgDir, "config.json"),
            JSON.stringify({
              levainHome: path.join(homeDir, "levain"),
              repos: ["https://legacy.example.org/pkgs.git"],
            }),
          );

          const res = await runInstallPs1(
            "legacy-iex",
            homeDir,
            [
              "Set-StrictMode -Version Latest",
              "$ErrorActionPreference = 'Continue'",
              "$levainHeadless = 'true'",
              "$levainUrlBase = $env:TEST_BASE_URL",
            ].join("; "),
            {
              invokeViaIex: true,
              psPostlude: [
                // Run a second time in the same PowerShell session and verify no internal vars/functions leaked
                "Get-Content -LiteralPath $env:TEST_INSTALL_PS1 -Raw -Encoding UTF8 | Invoke-Expression",
                "$hasInternalVar = ($null -ne (Get-Variable -Name TempLevain -ErrorAction SilentlyContinue)) -or ($null -ne (Get-Variable -Name displayHome -ErrorAction SilentlyContinue))",
                "$hasInternalFn = $null -ne (Get-Command -Name Get-OptionalInput -ErrorAction SilentlyContinue)",
                "Write-Output ('SCOPE_CLEAN=' + (-not $hasInternalVar -and -not $hasInternalFn -and $ErrorActionPreference -eq 'Continue'))",
              ].join("; "),
            },
          );
          assertEquals(res.code, 0, `${res.stdout}\n${res.stderr}`);
          assertStringIncludes(res.stdout, "SCOPE_CLEAN=True");
          const probe = parseProbeFile(res.probePath);
          assertEquals(probe.args, [
            "--skip-levain-updates",
            "--skip-auto-clean",
            "install",
            "--force",
            "levain",
          ]);
        },
      );

      await t.step(
        "corrupt levain.config.json, empty repos, invalid slug/version, bad checksum, and launcher error fail closed cleanly",
        async () => {
          // 1) Corrupt levain.config.json fails closed before any download
          const corruptHome = path.join(tempRoot!, "corrupt-home");
          Deno.mkdirSync(corruptHome, { recursive: true });
          Deno.writeTextFileSync(path.join(corruptHome, "levain.config.json"), "{ invalid json");
          const corruptRes = await runInstallPs1(
            "corrupt-cfg",
            corruptHome,
            "$levainHeadless = 'true'; $levainUrlBase = $env:TEST_BASE_URL",
          );
          assert(corruptRes.code !== 0, "Expected non-zero exit code for corrupt levain.config.json");
          assertStringIncludes(corruptRes.stdout + corruptRes.stderr, "Could not parse existing Levain configuration");
          assertEquals(corruptRes.requestedPaths.length, 0);

          // 2) Existing levain.config.json with empty repos: [] preserves levainHome and adds default repo
          const emptyReposHome = path.join(tempRoot!, "empty-repos-home");
          Deno.mkdirSync(emptyReposHome, { recursive: true });
          Deno.writeTextFileSync(
            path.join(emptyReposHome, "levain.config.json"),
            JSON.stringify({ levainHome: path.join(tempRoot!, "custom-empty-repos"), repos: [] }),
          );
          const emptyReposRes = await runInstallPs1(
            "empty-repos",
            emptyReposHome,
            "$levainHeadless = 'true'; $levainUrlBase = $env:TEST_BASE_URL",
          );
          assertEquals(emptyReposRes.code, 0, `${emptyReposRes.stdout}\n${emptyReposRes.stderr}`);
          assertEquals(parseProbeFile(emptyReposRes.probePath).args, [
            "--addRepo",
            "https://github.com/jmoalves/levain-pkgs.git",
            "--skip-levain-updates",
            "--skip-auto-clean",
            "install",
            "--force",
            "levain",
          ]);

          // 3) Invalid $levainVersion and $levainRepository fail closed before download
          const badVerRes = await runInstallPs1(
            "bad-ver",
            emptyReposHome,
            "$levainHeadless = 'true'; $levainVersion = '../1.0'; $levainUrlBase = $env:TEST_BASE_URL",
          );
          assert(badVerRes.code !== 0);
          assertStringIncludes(badVerRes.stdout + badVerRes.stderr, "Invalid $levainVersion value");
          assertEquals(badVerRes.requestedPaths.length, 0);

          const badSlugRes = await runInstallPs1(
            "bad-slug",
            emptyReposHome,
            "$levainHeadless = 'true'; $levainRepository = '../evil'; $levainUrlBase = $env:TEST_BASE_URL",
          );
          assert(badSlugRes.code !== 0);
          assertStringIncludes(badSlugRes.stdout + badSlugRes.stderr, "Invalid Levain repository slug");
          assertEquals(badSlugRes.requestedPaths.length, 0);

          // 4) Checksum mismatch fails closed and never extracts/executes levain.cmd
          const badShaHome = path.join(tempRoot!, "bad-sha-home");
          Deno.mkdirSync(badShaHome, { recursive: true });
          const badShaRes = await runInstallPs1(
            "bad-sha",
            badShaHome,
            "$levainHeadless = 'true'; $levainUrlBase = $env:TEST_BASE_URL + '/bad-checksum'",
          );
          assert(badShaRes.code !== 0, "Expected non-zero exit code on checksum mismatch");
          assertMatch(badShaRes.stdout + "\n" + badShaRes.stderr, /DOWNLOAD FAILED - Wrong checksum/);
          assertEquals(pathExists(badShaRes.probePath), false);

          // 5) Non-zero launcher exit code propagates and cleans up %TEMP%\levain-install-*
          const failCmdRes = await runInstallPs1(
            "fail-cmd",
            badShaHome,
            "$levainHeadless = 'true'; $levainUrlBase = $env:TEST_BASE_URL + '/fail-cmd'",
          );
          assert(failCmdRes.code !== 0, "Expected non-zero exit code when levain.cmd fails");
          assertStringIncludes(failCmdRes.stdout + failCmdRes.stderr, "Levain installation failed with exit code 7");
          const leftoverTemp = Array.from(Deno.readDirSync(isolatedTemp)).filter((e) =>
            e.name.startsWith("levain-install-")
          );
          assertEquals(leftoverTemp.length, 0);
        },
      );
    } finally {
      try {
        await server.shutdown();
      } finally {
        if (tempRoot) {
          Deno.removeSync(tempRoot, { recursive: true });
        }
      }
    }
  });
}
