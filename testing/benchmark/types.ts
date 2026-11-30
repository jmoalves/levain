/**
 * testing/benchmark/types.ts
 *
 * Shared zero-dependency types and formatting helpers for Levain's CLI
 * benchmark runner, release performance snapshots, and GitHub Pages dashboard.
 */

export type BuildMode = "compile" | "bundle";

export interface BenchmarkMetricResult {
  id: string;
  label: string;
  supported: boolean;
  medianMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  meanMs: number | null;
  samplesMs: number[];
  skipReason?: string;
}

export interface ArtifactSizes {
  runtimeMode: BuildMode;
  runtimeBytes: number;
  levainExeBytes?: number;
  denoExeBytes?: number;
  bundleJsBytes?: number;
  releaseZipBytes?: number;
}

export interface BenchmarkSnapshot {
  schemaVersion: 1;
  suite: string;
  version: string;
  buildMode: BuildMode;
  runner: string;
  recordedAt: string;
  iterations: number;
  warmup: number;
  catalogPackages: number;
  artifacts: ArtifactSizes;
  metrics: BenchmarkMetricResult[];
}

export interface BenchmarkHistory {
  schemaVersion: 1;
  updatedAt: string;
  entries: BenchmarkSnapshot[];
}

export function parseSemver(version: string): [number, number, number] {
  const cleaned = version.trim().replace(/^v/i, "");
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    throw new Error(`Invalid semantic version: '${version}'`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: string, b: string): number {
  const [aMaj, aMin, aPat] = parseSemver(a);
  const [bMaj, bMin, bPat] = parseSemver(b);
  if (aMaj !== bMaj) return aMaj - bMaj;
  if (aMin !== bMin) return aMin - bMin;
  return aPat - bPat;
}

export function isV1OrNewer(version: string): boolean {
  const [major] = parseSemver(version);
  return major >= 1;
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function computeStats(samplesMs: number[]): {
  medianMs: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
} {
  if (samplesMs.length === 0) {
    throw new Error("Cannot compute stats for an empty sample set.");
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const mean = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  return {
    medianMs: round1(median),
    minMs: round1(sorted[0]),
    maxMs: round1(sorted[sorted.length - 1]),
    meanMs: round1(mean),
  };
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return "—";
  }
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)} s`;
  }
  return `${Math.round(ms)} ms`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "—";
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

export function formatSpeedup(baselineMs: number | null | undefined, currentMs: number | null | undefined): string {
  if (
    baselineMs === null || baselineMs === undefined ||
    currentMs === null || currentMs === undefined ||
    !Number.isFinite(baselineMs) || !Number.isFinite(currentMs) ||
    baselineMs <= 0 || currentMs <= 0
  ) {
    return "—";
  }
  const ratio = baselineMs / currentMs;
  if (ratio >= 1.05) {
    return `${ratio.toFixed(1)}× faster`;
  }
  if (ratio <= 0.95) {
    return `${(currentMs / baselineMs).toFixed(1)}× slower`;
  }
  return "~same";
}

export function formatBytesDelta(
  baselineBytes: number | null | undefined,
  currentBytes: number | null | undefined,
): string {
  if (
    baselineBytes === null || baselineBytes === undefined ||
    currentBytes === null || currentBytes === undefined ||
    !Number.isFinite(baselineBytes) || !Number.isFinite(currentBytes) ||
    baselineBytes <= 0 || currentBytes < 0
  ) {
    return "—";
  }
  const diff = currentBytes - baselineBytes;
  const pct = (diff / baselineBytes) * 100;
  if (Math.abs(pct) < 1) {
    return "~same";
  }
  const sign = diff >= 0 ? "+" : "-";
  return `${sign}${formatBytes(Math.abs(diff))} (${sign}${Math.round(Math.abs(pct))}%)`;
}

export function formatUtcTimestamp(iso: string): string {
  const match = iso.trim().match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  return match ? `${match[1]} ${match[2]} UTC` : iso;
}
