#!/usr/bin/env node
/**
 * Purges jsDelivr CDN cache for TerraUncover data files on `@main`.
 *
 * Always includes `festivals/index.json` and `festivals/geo.json`, plus any
 * changed files under `festivals/`, `tunnels/`, `rail/`, or `regions/` (strictly excluding
 * `festivals/_drafts/`).
 *
 * Usage:
 *   node tools/purge-cdn.mjs [--dry-run] [--paths-file <file>] [path ...]
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const JSDELIVR_PURGE_BASE =
  'https://purge.jsdelivr.net/gh/hamburg-software/terrauncover-data@main';

export const ALWAYS_PURGE_PATHS = Object.freeze([
  'festivals/index.json',
  'festivals/geo.json',
]);

const SAFE_DATA_PATH_RE = /^(festivals|tunnels|rail|regions)\/[A-Za-z0-9._/-]+$/;

/**
 * Normalizes and validates a repo-relative path eligible for jsDelivr purging.
 * Returns `null` for paths outside `festivals/`, `tunnels/`, `rail/`, `regions/`, traversal attempts,
 * or unreleased `festivals/_drafts/` files.
 */
export function normalizePurgePath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  let cleaned = rawPath.trim().replace(/\\/g, '/');
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  while (cleaned.startsWith('/')) cleaned = cleaned.slice(1);
  if (!cleaned || cleaned.includes('..') || cleaned.includes('//')) return null;
  if (!SAFE_DATA_PATH_RE.test(cleaned)) return null;
  if (cleaned === 'festivals/_drafts' || cleaned.startsWith('festivals/_drafts/')) {
    return null;
  }
  return cleaned;
}

/**
 * Builds the deduplicated list of repo-relative paths to purge on jsDelivr.
 */
export function buildPurgeTargets(changedPaths = [], options = {}) {
  const { includeDefaults = true } = options;
  const seen = new Set();
  const defaults = [];
  if (includeDefaults) {
    for (const p of ALWAYS_PURGE_PATHS) {
      const norm = normalizePurgePath(p);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        defaults.push(norm);
      }
    }
  }
  const extra = [];
  for (const raw of changedPaths) {
    const norm = normalizePurgePath(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      extra.push(norm);
    }
  }
  extra.sort();
  return [...defaults, ...extra];
}

export function buildPurgeUrl(relPath) {
  return `${JSDELIVR_PURGE_BASE}/${relPath}`;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sends a GET request to jsDelivr's purge endpoint with bounded retries on transient errors.
 * Performs zero network calls when `dryRun: true`.
 */
export async function purgeOneUrl(url, options = {}) {
  const {
    dryRun = false,
    retries = 3,
    retryDelayMs = 1500,
    timeoutMs = 15_000,
    fetchImpl = globalThis.fetch,
    sleepFn = defaultSleep,
  } = options;

  if (dryRun) {
    return { url, ok: true, dryRun: true, status: 0, attempts: 0 };
  }

  let lastStatus = 0;
  let lastError = null;
  const maxAttempts = Math.max(1, Math.floor(retries));

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'GET',
          signal: controller.signal,
          headers: { 'User-Agent': 'terrauncover-data-purge/1.0' },
        });
      } finally {
        clearTimeout(timer);
      }
      lastStatus = res.status;
      if (res.ok) {
        return { url, ok: true, dryRun: false, status: res.status, attempts: attempt };
      }
      lastError = `HTTP ${res.status}`;
      // Retry on 429 or 5xx; fail fast on 4xx client errors other than 429
      if (res.status < 500 && res.status !== 429) {
        break;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    if (attempt < maxAttempts) {
      await sleepFn(retryDelayMs * attempt);
    }
  }

  return {
    url,
    ok: false,
    dryRun: false,
    status: lastStatus,
    attempts: maxAttempts,
    error: lastError ?? 'unknown error',
  };
}

/**
 * Purges all computed targets sequentially and returns a summary object.
 */
export async function purgePaths(changedPaths = [], options = {}) {
  const targets = buildPurgeTargets(changedPaths, options);
  const results = [];
  for (const relPath of targets) {
    const url = buildPurgeUrl(relPath);
    const res = await purgeOneUrl(url, options);
    results.push({ path: relPath, ...res });
  }
  const okCount = results.filter((r) => r.ok).length;
  const failCount = results.length - okCount;
  return { targets, results, okCount, failCount };
}

export function parseCliArgs(argv) {
  let dryRun = false;
  let includeDefaults = true;
  let pathsFile = null;
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--no-defaults') {
      includeDefaults = false;
    } else if (arg === '--paths-file') {
      pathsFile = argv[++i] ?? null;
    } else if (arg.startsWith('--paths-file=')) {
      pathsFile = arg.slice('--paths-file='.length);
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    }
  }

  const fromFile = [];
  if (pathsFile) {
    const raw = readFileSync(pathsFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) fromFile.push(trimmed);
    }
  }

  return {
    dryRun,
    includeDefaults,
    changedPaths: [...fromFile, ...positional],
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const summary = await purgePaths(opts.changedPaths, {
    dryRun: opts.dryRun,
    includeDefaults: opts.includeDefaults,
  });

  for (const r of summary.results) {
    if (r.dryRun) {
      console.log(`[dry-run] GET ${r.url}`);
    } else if (r.ok) {
      console.log(`[ok ${r.status}] GET ${r.url} (attempts=${r.attempts})`);
    } else {
      console.error(`[FAIL] GET ${r.url}: ${r.error ?? `HTTP ${r.status}`} (attempts=${r.attempts})`);
    }
  }

  console.log(
    `purge-cdn: ${summary.okCount}/${summary.results.length} succeeded${opts.dryRun ? ' (dry-run)' : ''}`
  );
  if (summary.failCount > 0) {
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
