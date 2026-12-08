import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  parseVerificationCliArgs,
  renderVerificationSection,
  runVerificationCli,
  upsertPerformanceSection,
  upsertVerificationSection,
} from "./release_verification.ts";

Deno.test("renderVerificationSection renders default pending table and linked passed/failed states", () => {
  const pending = renderVerificationSection();
  assertStringIncludes(pending, "## Verification");
  assertStringIncludes(pending, "⏳ Pending");
  assertStringIncludes(pending, "test:migration:windows");
  assertStringIncludes(pending, "Corporate network & canary rollout");
  assertStringIncludes(pending, "Manual pre-promotion canary validation");

  const stamped = renderVerificationSection({
    releaseBuildStatus: "passed",
    releaseRunUrl: "https://github.com/jmoalves/levain/actions/runs/12345",
    e2eCompileStatus: "passed",
    e2eBundleStatus: "failed",
    e2eBundleUrl: "https://example.org/custom-e2e",
    clientStatus: "passed",
    clientNote: "Validated on Windows 11 Client (0 Defender detections)",
    canaryStatus: "passed",
    canaryNote: "Canary approved across corporate workstations",
  });
  assertStringIncludes(stamped, "| ✅ Passed | [Release workflow #12345](https://github.com/jmoalves/levain/actions/runs/12345) |");
  assertStringIncludes(stamped, "| ✅ Passed | [Test - e2e (compile) #12345](https://github.com/jmoalves/levain/actions/runs/12345) |");
  assertStringIncludes(stamped, "| ❌ Failed | [Test - e2e (bundle)](https://example.org/custom-e2e) |");
  assertStringIncludes(stamped, "| ✅ Passed | Validated on Windows 11 Client (0 Defender detections) |");
  assertStringIncludes(stamped, "| ✅ Passed | Canary approved across corporate workstations |");
});

Deno.test("upsertVerificationSection inserts before Full Changelog, replaces idempotently, and handles body without Full Changelog", () => {
  const baseBody = "## Changes\n- feat: something\n\n**Full Changelog:** https://github.com/jmoalves/levain/compare/v1.0.0...v1.1.0\n";
  const initialSection = renderVerificationSection();
  const inserted = upsertVerificationSection(baseBody, initialSection);
  assertStringIncludes(inserted, "## Changes\n- feat: something\n\n## Verification");
  assertStringIncludes(inserted, "\n\n**Full Changelog:** https://github.com/jmoalves/levain/compare/v1.0.0...v1.1.0\n");

  const passedSection = renderVerificationSection({
    releaseBuildStatus: "passed",
    releaseRunUrl: "https://github.com/jmoalves/levain/actions/runs/999",
    e2eCompileStatus: "passed",
    e2eBundleStatus: "passed",
  });
  const replaced = upsertVerificationSection(inserted, passedSection);
  assertEquals(replaced.match(/## Verification/g)?.length, 1);
  assertStringIncludes(replaced, "Release workflow #999");
  assertStringIncludes(replaced, "**Full Changelog:**");

  const noChangelog = upsertVerificationSection("## Notes\r\nHello\r\n", passedSection);
  assertStringIncludes(noChangelog, "## Notes\nHello\n\n## Verification");

  // Preserves unrelated H2 sections placed after ## Verification
  const withUpgradeNotes = "## Changes\n- feat: x\n\n## Verification\nold table\n\n## Upgrade Notes\nImportant note\n\n**Full Changelog:** https://example.org\n";
  const preserved = upsertVerificationSection(withUpgradeNotes, passedSection);
  assertStringIncludes(preserved, "## Upgrade Notes\nImportant note");
  assertStringIncludes(preserved, "Release workflow #999");
  assertEquals(preserved.indexOf("## Verification") < preserved.indexOf("## Upgrade Notes"), true);
});

Deno.test("parseVerificationCliArgs and runVerificationCli handle all flags, output files, and validation errors", async () => {
  assertThrows(() => parseVerificationCliArgs([]), Error, "Required argument: --body-file");
  assertThrows(() => parseVerificationCliArgs(["--body-file"]), Error, "Missing value");
  assertThrows(() => parseVerificationCliArgs(["--body-file", "a.md", "--unknown"]), Error, "Unknown argument");
  assertThrows(
    () => parseVerificationCliArgs(["--body-file", "a.md", "--e2e-compile-status", "bogus"]),
    Error,
    "Invalid status",
  );

  const tmpDir = await Deno.makeTempDir();
  try {
    const inFile = `${tmpDir}/body.md`;
    const outFile = `${tmpDir}/out.md`;
    await Deno.writeTextFile(inFile, "## Notes\n\n**Full Changelog:** https://example.org/compare\n");

    const updated = runVerificationCli([
      "--body-file",
      inFile,
      "--output",
      outFile,
      "--release-build-status",
      "passed",
      "--release-run-url",
      "https://github.com/jmoalves/levain/actions/runs/777",
      "--e2e-compile-status",
      "passed",
      "--e2e-compile-url",
      "https://github.com/jmoalves/levain/actions/runs/778",
      "--e2e-bundle-status",
      "passed",
      "--e2e-bundle-url",
      "https://github.com/jmoalves/levain/actions/runs/779",
      "--client-status",
      "passed",
      "--client-note",
      "Clean client migration + E2E passed",
      "--canary-status",
      "pending",
      "--canary-note",
      "Awaiting corporate canary",
    ]);

    assertEquals(await Deno.readTextFile(outFile), updated);
    assertStringIncludes(updated, "[Test - e2e (compile) #778]");
    assertStringIncludes(updated, "[Test - e2e (bundle) #779]");
    assertStringIncludes(updated, "Clean client migration + E2E passed");
    assertStringIncludes(updated, "Awaiting corporate canary");

    // Without --output returns updated string without writing a separate file
    const direct = runVerificationCli(["--body-file", inFile, "--release-build-status", "pending"]);
    assertStringIncludes(direct, "## Verification");

    // --perf-md-file embeds Performance Snapshot alongside Verification table
    const perfFile = `${tmpDir}/perf.md`;
    await Deno.writeTextFile(perfFile, "### Performance Snapshot (`windows-latest`)\n\n| Benchmark | Median |\n| :--- | :---: |\n| Startup | **120 ms** |\n");
    const withPerf = runVerificationCli([
      "--body-file",
      inFile,
      "--release-build-status",
      "passed",
      "--perf-md-file",
      perfFile,
    ]);
    assertStringIncludes(withPerf, "## Verification");
    assertStringIncludes(withPerf, "### Performance Snapshot (`windows-latest`)");
    assertStringIncludes(withPerf, "**Full Changelog:**");

    // --perf-only preserves existing Verification rows and updates Performance Snapshot idempotently
    await Deno.writeTextFile(inFile, withPerf.replace("Manual pre-promotion canary validation", "Custom canary note"));
    await Deno.writeTextFile(perfFile, "### Performance Snapshot (`windows-latest`)\n\n| Benchmark | Median |\n| :--- | :---: |\n| Startup | **95 ms** |\n");
    const perfOnlyUpdated = runVerificationCli(["--body-file", inFile, "--perf-md-file", perfFile, "--perf-only"]);
    assertEquals(perfOnlyUpdated.match(/### Performance Snapshot/g)?.length, 1);
    assertStringIncludes(perfOnlyUpdated, "**95 ms**");
    assertStringIncludes(perfOnlyUpdated, "Custom canary note");
    assertStringIncludes(perfOnlyUpdated, "## Verification");

    // upsertPerformanceSection promotes to H2 when ## Verification is absent (e.g. legacy v0.93.1)
    const appended = upsertPerformanceSection("## Notes\r\nHello\r\n", "### Performance Snapshot (`windows-latest`)\nData");
    assertStringIncludes(appended, "## Notes\nHello\n\n## Performance Snapshot (`windows-latest`)\nData\n");

    assertThrows(
      () => parseVerificationCliArgs(["--body-file", inFile, "--perf-only"]),
      Error,
      "--perf-md-file is required",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});
