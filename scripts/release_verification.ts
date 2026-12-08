#!/usr/bin/env -S deno run --no-config --allow-read --allow-write
/**
 * scripts/release_verification.ts
 *
 * Renders and updates the standardized `## Verification` evidence block in
 * GitHub Release notes so every Levain release records verifiable CI/E2E results.
 *
 * Standalone zero-dependency TypeScript so it runs directly inside GitHub
 * Actions release jobs without installing external packages.
 */

export type VerificationStatus = "passed" | "pending" | "failed";

export interface VerificationSectionInput {
  releaseBuildStatus?: VerificationStatus;
  releaseRunUrl?: string;
  e2eCompileStatus?: VerificationStatus;
  e2eCompileUrl?: string;
  e2eBundleStatus?: VerificationStatus;
  e2eBundleUrl?: string;
  clientStatus?: VerificationStatus;
  clientNote?: string;
  canaryStatus?: VerificationStatus;
  canaryNote?: string;
  perfMarkdown?: string;
}

export interface VerificationCliArgs extends VerificationSectionInput {
  bodyFile: string;
  outputFile?: string;
  perfMdFile?: string;
  perfOnly?: boolean;
}

const STATUS_BADGE: Record<VerificationStatus, string> = {
  passed: "✅ Passed",
  pending: "⏳ Pending",
  failed: "❌ Failed",
};

function formatEvidence(url: string | undefined, label: string, fallback: string): string {
  const trimmed = url?.trim();
  if (!trimmed) {
    return fallback;
  }
  const runIdMatch = trimmed.match(/\/actions\/runs\/(\d+)/);
  const display = runIdMatch ? `${label} #${runIdMatch[1]}` : label;
  return `[${display}](${trimmed})`;
}

export function renderVerificationSection(input: VerificationSectionInput = {}): string {
  const releaseStatus = input.releaseBuildStatus ?? "pending";
  const compileStatus = input.e2eCompileStatus ?? "pending";
  const bundleStatus = input.e2eBundleStatus ?? "pending";
  const clientStatus = input.clientStatus ?? "pending";
  const canaryStatus = input.canaryStatus ?? "pending";

  const releaseEvidence = formatEvidence(
    input.releaseRunUrl,
    "Release workflow",
    "Automated in `release.yml`",
  );
  const compileEvidence = formatEvidence(
    input.e2eCompileUrl ?? (compileStatus === "passed" ? input.releaseRunUrl : undefined),
    "Test - e2e (compile)",
    "Automated in `release.yml` / `test-e2e.yml`",
  );
  const bundleEvidence = formatEvidence(
    input.e2eBundleUrl ?? (bundleStatus === "passed" ? input.releaseRunUrl : undefined),
    "Test - e2e (bundle)",
    "Automated in `release.yml` / `test-e2e.yml`",
  );
  const clientEvidence = input.clientNote?.trim() ||
    "`test:migration:windows` & `test:e2e:windows` (`compile` & `bundle`, see `docs/RELEASE_VALIDATION.md`)";
  const canaryEvidence = input.canaryNote?.trim() ||
    "Manual pre-promotion canary validation across corporate workstations (see `docs/RELEASE_VALIDATION.md`)";

  const rows = [
    "## Verification",
    "| Check | Status | Evidence |",
    "| :--- | :---: | :--- |",
    `| Release build, SHA-256 checksums, \`install-win\` (\`bundle\` -> \`compile\`) & Microsoft Security DevOps | ${STATUS_BADGE[releaseStatus]} | ${releaseEvidence} |`,
    `| E2E Windows (\`windows-latest\`) — \`compile\` (\`levain.exe\`) + Defender scan + \`levain-pkgs\` + \`activate\` (PowerShell/CMD/Git Bash) + \`InstanceLock\` | ${STATUS_BADGE[compileStatus]} | ${compileEvidence} |`,
    `| E2E Windows (\`windows-latest\`) — \`bundle\` (\`deno.exe\` + \`levain.bundle.js\`) + Defender scan + \`levain-pkgs\` + \`activate\` + \`InstanceLock\` | ${STATUS_BADGE[bundleStatus]} | ${bundleEvidence} |`,
    `| Clean Windows Client (\`pt-BR\`, Real-Time Windows Defender active) — \`compile\` & \`bundle\` migration + full E2E | ${STATUS_BADGE[clientStatus]} | ${clientEvidence} |`,
    `| Corporate network & canary rollout (EDR/proxy/external catalogs) | ${STATUS_BADGE[canaryStatus]} | ${canaryEvidence} |`,
  ];

  const perfBlock = input.perfMarkdown?.trim();
  if (perfBlock) {
    rows.push("", perfBlock);
  }
  return rows.join("\n");
}

const VERIFICATION_BLOCK_RE = /\n?## Verification[\s\S]*?(?=\n## |\n\*\*Full Changelog:\*\*|$)/;
const PERF_BLOCK_RE = /\n?#{2,3} Performance Snapshot[\s\S]*?(?=\n## |\n\*\*Full Changelog:\*\*|$)/;

/**
 * Replaces an existing `## Verification` section or inserts one right before
 * `**Full Changelog:**` (or at the end of the release body if absent), without
 * removing unrelated `## ...` sections placed after `## Verification`.
 */
export function upsertVerificationSection(body: string, verificationMarkdown: string): string {
  const normalizedBody = body.replace(/\r\n/g, "\n");
  const block = verificationMarkdown.trim();
  if (VERIFICATION_BLOCK_RE.test(normalizedBody)) {
    return `${normalizedBody.replace(VERIFICATION_BLOCK_RE, `\n\n${block}`).trim()}\n`;
  }

  const stripped = normalizedBody.trimEnd();
  const fullChangelogIdx = stripped.lastIndexOf("\n**Full Changelog:**");
  if (fullChangelogIdx !== -1) {
    const before = stripped.slice(0, fullChangelogIdx).trimEnd();
    const after = stripped.slice(fullChangelogIdx + 1);
    return `${before}\n\n${block}\n\n${after}\n`;
  }

  return `${stripped}\n\n${block}\n`;
}

/**
 * Replaces an existing `### Performance Snapshot` (or `## Performance Snapshot`)
 * block or inserts one right before `**Full Changelog:**` (preserving any
 * existing `## Verification` rows). Promotes to H2 when `## Verification` is absent.
 */
export function upsertPerformanceSection(body: string, perfMarkdown: string): string {
  const normalizedBody = body.replace(/\r\n/g, "\n");
  const stripped = normalizedBody.replace(PERF_BLOCK_RE, "").trimEnd();
  const hasVerification = /^## Verification\b/m.test(stripped);
  let block = perfMarkdown.trim();
  if (!hasVerification && block.startsWith("### Performance Snapshot")) {
    block = block.replace(/^### Performance Snapshot/, "## Performance Snapshot");
  }

  const fullChangelogIdx = stripped.lastIndexOf("\n**Full Changelog:**");
  if (fullChangelogIdx !== -1) {
    const before = stripped.slice(0, fullChangelogIdx).trimEnd();
    const after = stripped.slice(fullChangelogIdx + 1);
    return `${before}\n\n${block}\n\n${after}\n`;
  }

  return `${stripped}\n\n${block}\n`;
}

function parseStatus(raw: string, flag: string): VerificationStatus {
  const val = raw.trim().toLowerCase();
  if (val === "passed" || val === "pending" || val === "failed") {
    return val;
  }
  throw new Error(`Invalid status '${raw}' for ${flag}. Expected passed, pending, or failed.`);
}

export function parseVerificationCliArgs(args: string[]): VerificationCliArgs {
  let bodyFile = "";
  let outputFile: string | undefined;
  let perfMdFile: string | undefined;
  let perfOnly = false;
  const input: VerificationSectionInput = {};

  const takeValue = (flag: string, idx: number): string => {
    if (idx + 1 >= args.length || !args[idx + 1]) {
      throw new Error(`Missing value for ${flag}`);
    }
    return args[idx + 1];
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case "--body-file":
        bodyFile = takeValue(arg, i++);
        break;
      case "--output":
        outputFile = takeValue(arg, i++);
        break;
      case "--perf-md-file":
        perfMdFile = takeValue(arg, i++);
        break;
      case "--perf-only":
        perfOnly = true;
        break;
      case "--release-build-status":
        input.releaseBuildStatus = parseStatus(takeValue(arg, i++), arg);
        break;
      case "--release-run-url":
        input.releaseRunUrl = takeValue(arg, i++);
        break;
      case "--e2e-compile-status":
        input.e2eCompileStatus = parseStatus(takeValue(arg, i++), arg);
        break;
      case "--e2e-compile-url":
        input.e2eCompileUrl = takeValue(arg, i++);
        break;
      case "--e2e-bundle-status":
        input.e2eBundleStatus = parseStatus(takeValue(arg, i++), arg);
        break;
      case "--e2e-bundle-url":
        input.e2eBundleUrl = takeValue(arg, i++);
        break;
      case "--client-status":
        input.clientStatus = parseStatus(takeValue(arg, i++), arg);
        break;
      case "--client-note":
        input.clientNote = takeValue(arg, i++);
        break;
      case "--canary-status":
        input.canaryStatus = parseStatus(takeValue(arg, i++), arg);
        break;
      case "--canary-note":
        input.canaryNote = takeValue(arg, i++);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!bodyFile) {
    throw new Error("Required argument: --body-file <path>");
  }
  if (perfOnly && !perfMdFile) {
    throw new Error("--perf-md-file is required when using --perf-only");
  }

  return { bodyFile, outputFile, perfMdFile, perfOnly, ...input };
}

export function runVerificationCli(args: string[]): string {
  const parsed = parseVerificationCliArgs(args);
  const currentBody = Deno.readTextFileSync(parsed.bodyFile);
  const perfMarkdown = parsed.perfMdFile ? Deno.readTextFileSync(parsed.perfMdFile) : undefined;
  const updated = parsed.perfOnly
    ? upsertPerformanceSection(currentBody, perfMarkdown!)
    : upsertVerificationSection(currentBody, renderVerificationSection({ ...parsed, perfMarkdown }));
  if (parsed.outputFile) {
    Deno.writeTextFileSync(parsed.outputFile, updated);
  }
  return updated;
}

if (import.meta.main) {
  console.log(runVerificationCli(Deno.args).trimEnd());
}
