//=====================================================================
// deploy_safety.ts — Auto-recovery & deployment safety net for JARVIS.
//
// Pola: track version → monitor health → auto-revert jika broken →
//       suggest fix → owner approve → apply.
//
// BUKAN self-modifying code. Ini deployment safety:
// - Track setiap deploy (version, timestamp, health)
// - Monitor error rate per version
// - Auto-revert ke version sehat jika error rate > threshold
// - Detect error patterns → suggest fix (bukan auto-apply)
// - Recovery mode: restore dari backup config
//
// Design references:
// - GitHub Actions: deployment protection rules
// - Kubernetes: rollback + health checks
// - Feature flags: gradual rollout + instant rollback
//=====================================================================

import { Env } from "./db";
import { REQUEST_LOG_SAMPLE_RATE } from "./resilience";
import { type Gate } from "./verdict";

/** Tracked deployment version. */
export interface DeployVersion {
  version: string;
  deployedAt: number;
  deployedBy: string; // "manual" | "auto-revert" | "recovery"
  errorRate: number; // snapshot saat deploy
  status: "active" | "rolled_back" | "healthy" | "broken";
  notes: string;
}

/** Health snapshot for a version. */
export interface VersionHealth {
  version: string;
  errorCount: number;
  requestCount: number;
  errorRate: number;
  avgLatency: number;
  healthScore: number; // 0-100
}

/** Error pattern detected across versions. */
export interface ErrorPattern {
  /** True while the pattern is still recurring. A pattern can be well past the
   *  occurrence threshold and still be resolved. */
  active: boolean;
  pattern: string;
  category: string;
  occurrences: number;
  firstSeen: number;
  lastSeen: number;
  affectedVersions: string[];
  suggestedFix: string;
  autoFixable: boolean;
}

/** Recovery action taken. */
export interface RecoveryAction {
  id: string;
  timestamp: number;
  type: "auto_revert" | "manual_revert" | "config_reset" | "dependency_update" | "revert_needed";
  fromVersion: string;
  toVersion: string;
  reason: string;
  success: boolean;
}

// Thresholds for auto-revert
const AUTO_REVERT_THRESHOLDS = {
  /** Error rate yang memicu auto-revert */
  errorRateThreshold: 0.15, // 15%
  /** Minimum requests sebelum auto-revert */
  minRequests: 10,
  /** Window untuk check (ms) */
  checkWindowMs: 30 * 60 * 1000, // 30 menit
  /** Cooldown antar revert (ms) */
  revertCooldownMs: 60 * 60 * 1000, // 1 jam
};

/**
 * Record the version currently serving, so deploy safety has something to read.
 *
 * deploy_versions was queried by getActiveVersion() but written by nothing in
 * the repo, so the table was empty in production and getVersionHealth() fell
 * through to its neutral default. The consequence is quiet and bad: an auto-
 * revert that never sees a deploy can never evaluate one, and "no data" is
 * indistinguishable from "healthy" in every status it feeds.
 *
 * The version is not invented here - it is read from Cloudflare's version
 * metadata binding, which reports the build actually serving traffic. Writes
 * are idempotent per version: the row is INSERTed once and afterwards only
 * touched while it is still the active one, so a per-minute cron costs one
 * indexed SELECT rather than a write storm.
 */
export async function recordRunningVersion(env: Env): Promise<{ recorded: boolean; version: string | null }> {
  const version = env.CF_VERSION?.id ?? null;
  if (!version) {
    // No binding: do not fabricate. An invented version string would make
    // auto-revert reason about a build that never existed.
    return { recorded: false, version: null };
  }
  try {
    const now = Date.now();
    const existing = await env.DB.prepare(
      "SELECT version, status FROM deploy_versions WHERE version = ?",
    ).bind(version).first<{ version: string; status: string }>();

    if (!existing) {
      // A new build went live. Previous active rows are superseded so exactly
      // one row is ever 'active' - that is what getActiveVersion() assumes.
      await env.DB.prepare(
        "UPDATE deploy_versions SET status = 'superseded' WHERE status = 'active'",
      ).run().catch(() => {});
      await env.DB.prepare(
        `INSERT INTO deploy_versions (version, deployed_at, deployed_by, error_rate, status, notes)
         VALUES (?, ?, ?, 0, 'active', ?)
         ON CONFLICT(version) DO UPDATE SET status='active'`,
      ).bind(version, now, env.CF_VERSION?.tag || "cf-deploy", "recorded from version_metadata binding").run();
      console.log(`[deploy_safety] recorded new version ${version}`);
      return { recorded: true, version };
    }

    if (existing.status !== "active") {
      // Rolled back onto this build: make it active again.
      await env.DB.prepare(
        "UPDATE deploy_versions SET status = 'active' WHERE version = ?",
      ).bind(version).run().catch(() => {});
      return { recorded: true, version };
    }
    return { recorded: false, version };
  } catch (e) {
    console.warn(`[deploy_safety] recordRunningVersion failed: ${(e as Error).message}`);
    return { recorded: false, version };
  }
}

/**
 * The version ACTUALLY serving, for public status output.
 *
 * /healthz and /status returned a hardcoded "m9-v11.52" forever — a label
 * that stopped tracking deploys, so the endpoints reported a build that
 * was not serving. CF_VERSION (the version_metadata binding already read
 * by recordRunningVersion) carries the real deployment: prefer its tag
 * when set, else the first 8 chars of the version UUID (the same id
 * deploy_versions keys on), else "unknown". Never invent a value.
 */
export function servingVersion(env: Env): string {
  const v = env.CF_VERSION;
  if (v?.tag) return v.tag;
  if (v?.id) return v.id.slice(0, 8);
  return "unknown";
}

// ---------------------------------------------------------------------
// Version Tracking
// ---------------------------------------------------------------------

/** Get current active version. */
export async function getActiveVersion(env: Env): Promise<DeployVersion | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT version, deployed_at, deployed_by, error_rate, status, notes
       FROM deploy_versions WHERE status = 'active' ORDER BY deployed_at DESC LIMIT 1`,
    ).first<DeployVersion>();
    return row ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------
// Health Monitoring
// ---------------------------------------------------------------------

/** Calculate health score for a version based on error rate and latency.
 *  Score 0-100: 100 = perfect, 0 = critical. */
function calculateHealthScore(errorRate: number, avgLatency: number): number {
  let score = 100;

  // Error rate penalty (0-50 points)
  if (errorRate > 0.2) score -= 50;
  else if (errorRate > 0.1) score -= 30;
  else if (errorRate > 0.05) score -= 15;
  else if (errorRate > 0.01) score -= 5;

  // Latency penalty (0-30 points)
  if (avgLatency > 5000) score -= 30;
  else if (avgLatency > 2000) score -= 20;
  else if (avgLatency > 1000) score -= 10;

  return Math.max(0, Math.min(100, score));
}

/** Get health metrics for current version. */
export async function getVersionHealth(env: Env): Promise<VersionHealth> {
  const now = Date.now();
  const windowStart = now - AUTO_REVERT_THRESHOLDS.checkWindowMs;

  const defaultHealth: VersionHealth = {
    version: "unknown",
    errorCount: 0,
    requestCount: 0,
    errorRate: 0,
    avgLatency: 200,
    healthScore: 100,
  };

  try {
    const active = await getActiveVersion(env);
    if (!active) return defaultHealth;

    // Failure rate in window, corrected for request_log's write contract
    // (resilience.logRequest): failures are persisted ALWAYS while successes
    // are sampled 1-in-REQUEST_LOG_SAMPLE_RATE — so fails/(fails+oks) on raw
    // rows overstates the true rate ~10x, and recovered retries (note
    // 'retry:%', one row per attempt) inflate the numerator on top. Proven
    // live 2026-10-06/07: an openrouter outage measured 0.90–1.00 per 30-min
    // slot against a 0.15 revert threshold, yet no revert was warranted
    // (transient upstream, breaker recovered on its own). Terminal failures
    // only, sampled successes scaled back up by the same constant the
    // writer uses.
    const reqs = await env.DB.prepare(
      `SELECT
         SUM(CASE WHEN status = 'fail' AND note NOT LIKE 'retry:%' THEN 1 ELSE 0 END) AS term_fails,
         SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS oks
       FROM request_log WHERE ts >= ?`,
    ).bind(windowStart).first<{ term_fails: number | null; oks: number | null }>();

    // request_log might not exist (or be empty this early): fall back to a
    // neutral estimate instead of a fabricated nonzero error rate.
    const termFails = reqs?.term_fails ?? 0;
    const sampledOk = reqs?.oks ?? 0;
    const requestCount = termFails + sampledOk * REQUEST_LOG_SAMPLE_RATE;
    const errorCount = termFails;

    const errorRate = requestCount > 0 ? errorCount / requestCount : 0;

    // Average latency (estimate from error timestamps if available)
    const avgLatency = 200; // default, would need request_log for real data

    const healthScore = calculateHealthScore(errorRate, avgLatency);

    return {
      version: active.version,
      errorCount,
      requestCount,
      errorRate,
      avgLatency,
      healthScore,
    };
  } catch {
    return defaultHealth;
  }
}

// ---------------------------------------------------------------------
// Auto-Revert System
// ---------------------------------------------------------------------

/** Check if auto-revert is needed. Returns revert info or null.
 *  Tri-state `verdict`:
 *    "allow"   = versi sehat (tidak perlu revert).
 *    "deny"    = error rate melebihi threshold → revert diperlukan.
 *    "unknown" = data requestCount kurang — belum bisa dinilai.
 *  `null` dikembalikan untuk kondisi non-verdict (no active version, cooldown). */
export async function checkAutoRevert(env: Env): Promise<{
  shouldRevert: boolean;
  reason: string;
  currentVersion: string;
  errorRate: number;
  verdict: Gate;
} | null> {
  try {
    const health = await getVersionHealth(env);
    const active = await getActiveVersion(env);

    if (!active) return null;

    // Check thresholds
    if (health.requestCount < AUTO_REVERT_THRESHOLDS.minRequests) {
      return {
        shouldRevert: false,
        verdict: "unknown",
        reason: "Data kurang — belum bisa menilai kesehatan versi.",
        currentVersion: active.version,
        errorRate: health.errorRate,
      };
    }

    if (health.errorRate <= AUTO_REVERT_THRESHOLDS.errorRateThreshold) {
      return {
        shouldRevert: false,
        verdict: "allow",
        reason: `Sehat — error ${(health.errorRate * 100).toFixed(1)}% ≤ ${(AUTO_REVERT_THRESHOLDS.errorRateThreshold * 100).toFixed(0)}%.`,
        currentVersion: active.version,
        errorRate: health.errorRate,
      };
    }

    // Check cooldown (don't revert too frequently). Match both the legacy
    // 'auto_revert' type and the honest 'revert_needed' type this module now
    // writes — otherwise the cooldown never engages and the owner is
    // re-alerted (and recovery_actions re-inserted) every cron tick.
    const lastRevert = await env.DB.prepare(
      `SELECT timestamp FROM recovery_actions WHERE type IN ('auto_revert', 'revert_needed')
       ORDER BY timestamp DESC LIMIT 1`,
    ).first<{ timestamp: number }>();

    if (lastRevert && Date.now() - lastRevert.timestamp < AUTO_REVERT_THRESHOLDS.revertCooldownMs) {
      return null; // cooldown active
    }

    return {
      shouldRevert: true,
      verdict: "deny",
      reason: `Error rate ${(health.errorRate * 100).toFixed(1)}% > threshold ${(AUTO_REVERT_THRESHOLDS.errorRateThreshold * 100).toFixed(0)}%`,
      currentVersion: active.version,
      errorRate: health.errorRate,
    };
  } catch {
    return null;
  }
}

/** Assess whether an auto-revert SHOULD happen. NOTE: the worker cannot
 *  truly switch an already-deployed version (D1 bookkeeping only), so this
 *  surfaces a REVERT_NEEDED advisory rather than fabricating a revert. */
export async function executeAutoRevert(
  env: Env,
  reason: string,
): Promise<RecoveryAction | null> {
  try {
    const active = await getActiveVersion(env);
    if (!active) return null;

    // Honest behavior: record that a revert is REQUIRED (owner must deploy
    // the rollback). The old code marked status='rolled_back' and inserted a
    // success=true row — a fabricated "auto-revert" that switched nothing.
    const actionId = `revert_need_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    await env.DB.prepare(
      `INSERT INTO recovery_actions (id, timestamp, type, from_version, to_version, reason, success)
       VALUES (?, ?, 'revert_needed', ?, 'manual', ?, 0)`,
    ).bind(actionId, Date.now(), active.version, reason).run();

    console.warn(`[deploy_safety] REVERT NEEDED (manual): ${active.version} — ${reason}`);

    return {
      id: actionId,
      timestamp: Date.now(),
      type: "revert_needed",
      fromVersion: active.version,
      toVersion: "manual",
      reason,
      success: false,
    };
  } catch (e) {
    console.error(`[deploy_safety] revert assessment failed: ${(e as Error).message}`);
    return null;
  }
}

// ---------------------------------------------------------------------
// Error Pattern Detection
// ---------------------------------------------------------------------

/** Detect recurring error patterns across versions. */
/**
 * A pattern is ACTIVE only while it is still happening.
 *
 * The window below was the only condition: >=3 occurrences in the last 7 days.
 * Nothing checked whether the pattern was STILL recurring, so a category that
 * stopped recurring kept re-alerting for a week. Live example: the
 * degradation_state UNIQUE failure last occurred at 00:00:37 and was fixed by
 * 06:00, yet the alert kept firing for hours afterwards and would have kept
 * firing until the row aged out. That is exactly how an owner learns to ignore
 * alerts - it reports a resolved bug as an active incident.
 *
 * So counting and activeness are separated:
 *   occurrences - size over the 7-day window, kept for context
 *   ACTIVE_WINDOW_MS - a pattern is live only if it also occurred inside this
 *                      window. The busiest cron here runs every 6 hours, so this
 *                      is comfortably longer than one tick and shorter than the
 *                      window in which an owner would want to know.
 */
const ACTIVE_WINDOW_MS = 6 * 3600_000;

export function isPatternActive(p: { lastSeen: number }, now = Date.now()): boolean {
  return now - p.lastSeen <= ACTIVE_WINDOW_MS;
}

export async function detectErrorPatterns(env: Env): Promise<ErrorPattern[]> {
  const now = Date.now();
  const last7days = now - 7 * 24 * 3600_000;

  try {
    // Get recent errors grouped by category
    const { results } = await env.DB.prepare(
      `SELECT category, COUNT(*) as count, MIN(timestamp) as first_seen, MAX(timestamp) as last_seen
       FROM system_errors WHERE timestamp >= ?
       GROUP BY category HAVING count >= 3
       ORDER BY count DESC`,
    ).bind(last7days).all<{ category: string; count: number; first_seen: number; last_seen: number }>();

    const patterns: ErrorPattern[] = [];

    for (const row of (results ?? [])) {
      // Get sample error messages for this category
      const samples = await env.DB.prepare(
        `SELECT message, stack_trace FROM system_errors
         WHERE category = ? AND timestamp >= ?
         ORDER BY timestamp DESC LIMIT 5`,
      ).bind(row.category, last7days).all<{ message: string; stack_trace: string }>();

      const sampleMessages = (samples.results ?? []).map(s => s.message);

      // Generate suggested fix based on category
      const fix = generateFixSuggestion(row.category, sampleMessages);

      patterns.push({
        pattern: row.category,
        category: row.category,
        occurrences: row.count,
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
        affectedVersions: [], // would need version tracking per error
        suggestedFix: fix.fix,
        autoFixable: fix.autoFixable,
        active: isPatternActive({ lastSeen: row.last_seen }, now),
      });
    }

    return patterns;
  } catch {
    return [];
  }
}

/** Generate fix suggestion based on error category and samples. */
function generateFixSuggestion(
  category: string,
  samples: string[],
): { fix: string; autoFixable: boolean } {
  const combined = samples.join(" ").toLowerCase();

  // Pattern-based fixes
  if (/timeout|deadline|abort/i.test(combined)) {
    return {
      fix: "Timeout detected. Consider: (1) Increase timeout in resilience.ts, (2) Add retry with exponential backoff, (3) Check if downstream service is slow.",
      autoFixable: true,
    };
  }

  if (/rate.?limit|429|quota/i.test(combined)) {
    return {
      fix: "Rate limit hit. Consider: (1) Add request queuing, (2) Reduce concurrent requests, (3) Implement backoff strategy.",
      autoFixable: true,
    };
  }

  if (/d1.*fail|database.*error|sqlite/i.test(combined)) {
    return {
      fix: "D1 database error. Consider: (1) Check write capacity, (2) Reduce batch size, (3) Add retry for transient errors.",
      autoFixable: false,
    };
  }

  if (/kv.*error|kv.*timeout/i.test(combined)) {
    return {
      fix: "KV error. Consider: (1) Check namespace binding, (2) Reduce write frequency, (3) Add error handling for KV failures.",
      autoFixable: true,
    };
  }

  if (/groq|gemini|llm|ai.*fail/i.test(combined)) {
    return {
      fix: "LLM provider error. Consider: (1) Check API key validity, (2) Add fallback to secondary provider, (3) Implement circuit breaker.",
      autoFixable: false,
    };
  }

  if (/telegram|webhook|bot/i.test(combined)) {
    return {
      fix: "Telegram API error. Consider: (1) Check bot token, (2) Verify webhook URL, (3) Handle Telegram rate limits.",
      autoFixable: false,
    };
  }

  return {
    fix: `Unknown pattern in ${category}. Manual investigation needed.`,
    autoFixable: false,
  };
}

// ---------------------------------------------------------------------
// Main Safety Loop (called by loop_scheduler)
// ---------------------------------------------------------------------

export interface DeploySafetyResult {
  health: VersionHealth;
  autoReverted: boolean;
  patternsDetected: number;
  recoveryActions: number;
}

/** Main deploy safety loop. Checks health, detects patterns, flags reverts. */
export async function runDeploySafetyLoop(env: Env): Promise<DeploySafetyResult> {
  const result: DeploySafetyResult = {
    health: await getVersionHealth(env),
    autoReverted: false,
    patternsDetected: 0,
    recoveryActions: 0,
  };

  try {
    // 1) Assess whether a revert is needed. The worker cannot roll back a
    //    deployed version itself, so a triggered check records a
    //    REVERT_NEEDED action (success=false). autoReverted stays false
    //    unless a real sync revert actually happened (never today).
    const revertCheck = await checkAutoRevert(env);
    if (revertCheck?.shouldRevert) {
      const revertResult = await executeAutoRevert(env, revertCheck.reason);
      if (revertResult) {
        if (revertResult.success) {
          result.autoReverted = true;
        }
        result.recoveryActions++;
        console.warn(`[deploy_safety] Revert flagged (manual action required): ${revertCheck.reason}`);
      }
    }

    // 2) Detect error patterns
    const patterns = await detectErrorPatterns(env);
    result.patternsDetected = patterns.length;

    // 3) Log high-severity patterns for owner alert
    for (const p of patterns) {
      if (p.occurrences >= 10 && !p.autoFixable) {
        console.log(`[deploy_safety] Critical pattern: ${p.category} (${p.occurrences}x)`);
      }
    }
  } catch { /* availability */ }

  return result;
}
