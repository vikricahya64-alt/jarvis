//=====================================================================
// index.ts — single Worker entry (Cloudflare).
// Routes: /healthz, /webhook (Telegram), /setwebhook, /setup, /status,
//         /debug, queue consumer, and cron (scheduled) dispatch.
//
// The free-tier budget (10ms CPU/req, 100k req/day, ≤5 crons) means this
// worker must be small; heavy or cadenced work lives in the DMS daemon and
// the queue consumer, both bounded. All GOTCHA-free, no external SDK.
//=====================================================================

import { Env, auditIntegrity, sweepExpiredProposals, obedienceWeekly, violationSummary, sweepExpiredMemories, consolidateMemories, checkDueReminders, getAgentTask, finishAgentTask, listAgentTasks, failStaleAgentTasks, pruneOldAgentTasks, rememberMemory, appendMemory, claimAgentTask } from "./lib/db";
import { pollE2bAgentRuns } from "./lib/e2b_executor";
import { pollBorrowedRuns } from "./lib/borrowed_executor";
import { sanitizeAgentReport, flagAgentReport, executorLabel } from "./lib/agent_executor";
import { fireDueAgentRules } from "./lib/agent_rules";
import { handleUpdate, ensureWebhook } from "./workers/telegram_webhook";
import { emitText as sendMessage, setWebhook, getWebhookInfo, getMe, setMyCommands, handleIncoming, registerUpdateRouter } from "./lib/telegram_gate";
import { runDms } from "./daemons/dead_mans_switch";

import { covenantHash } from "./lib/covenant_core";
import { createEpoch, markEpochVerified } from "./lib/identity_anchor";
import { ddgSearch } from "./lib/ai";
import { acquireCronLock, releaseCronLock } from "./lib/resilience";
import { generateMorningBriefing, runEvolutionLoop, runInsightLifecycle } from "./lib/evolution";
import { runGapUpgradeLoop } from "./lib/gap_upgrade";
import { tickAutonomy } from "./lib/maestro";
import { syncAllSessions } from "./lib/context_manager";
import { runErrorHealLoop, recordError } from "./lib/error_monitor";
import { runConfigOptimization } from "./lib/config_optimizer";
import { runDeploySafetyLoop, recordRunningVersion, servingVersion } from "./lib/deploy_safety";
import { runRecoveryLoop } from "./lib/recovery_loop";
import { handleMcpRequest } from "./lib/mcp/server";
import { probeProviders } from "./lib/providers";
import { probeBorrowedPlatforms, keylessSearchReport } from "./lib/borrowed";
import { retrieveKeyless } from "./lib/keyless_search";
import { resolveTelegramContext } from "./lib/telegram_context";
import { answerGrounded } from "./lib/grounded_answer";
import { routeCommand } from "./lib/command_hierarchy";
import { goWasmActive, goNormalizeOrTs, goNormalizeLinkOrTs } from "./lib/go_wasm";
import { normalize } from "./lib/moderation";
import { normalizeLinkForCompare } from "./lib/verifier";
import { refreshQuotaSnapshot as monitorRefresh } from "./lib/monitor";

const GROQ_MODELS_URL = "https://api.groq.com/openai/v1/models";
const WORKER_URL = "https://jarvis-sovereign.vikricahya64.workers.dev";

// Wire the single Telegram door: ALL inbound updates route through
// telegram_gate.handleIncoming, which delegates to the webhook router.
// Registered once at module scope (per isolate); idempotent.
registerUpdateRouter(handleUpdate);

const OWNER = (env: Env) => Number(env.OWNER_TELEGRAM_ID || 0);

/** Fail-closed visibility: when handleUpdate throws, tell the owner instead of
 *  silently swallowing the message. Best-effort — never throws. */
async function notifyOwnerFailure(
  env: Env,
  update: { callback_query?: { message?: { chat?: { id?: number } } }; message?: { chat?: { id?: number } } },
): Promise<void> {
  try {
    const chatId = update?.callback_query?.message?.chat?.id
      ?? update?.message?.chat?.id
      ?? Number(env.OWNER_TELEGRAM_ID || 0);
    if (!chatId || !env.TELEGRAM_TOKEN) return;
    await sendMessage(
      env,
      chatId,
      "⚠️ Ada gangguan teknis sedang kuperbaiki — mohon ulangi pesan sebentar lagi.",
    );
  } catch { /* availability */ }
}

/** Cron: finalize a new identity epoch and enforce covenant binding. */
async function finalizeIdentityEpoch(env: Env): Promise<void> {
  try {
    const covenantHashVal = await covenantHash(env);
    const previousEpochId = await getCurrentEpochId(env);
    const newEpochId = await createEpoch(env, previousEpochId, covenantHashVal);
    await markEpochVerified(env, newEpochId);
    console.log(`[cron] identity_epoch: ${newEpochId} verified`);
  } catch (e) {
    console.error("[cron] identity_epoch failed", (e as Error).message);
  }
}

async function getCurrentEpochId(env: Env): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT epoch_id FROM identity_epochs ORDER BY timestamp DESC LIMIT 1`,
  ).first();
  return (row as { epoch_id: string } | null)?.epoch_id ?? null;
}

/** Register the slash-command menu once a day (KV-guarded, resets often so a
 *  bot upgrade re-publishes the menu). Fail-closed: never throws. */
/**
 * Register the Telegram command menu, at most once per TTL window.
 *
 * The KV flag is a rate limiter, not a record of truth. It used to be checked
 * only as a bare "1", which meant a flag left behind by a PREVIOUS bot kept
 * the menu from ever being set on the next one: the new bot shipped with an
 * empty menu because this function short-circuited on a stale marker.
 *
 * So the flag now records which bot it was set for. A different bot id, or a
 * flag that is merely "1" with no id, is treated as not-set and the menu is
 * registered. The flag is also bot-scoped so two bots on the same worker cannot
 * suppress each other, and the per-minute cron now calls this so the menu
 * self-heals instead of depending on somebody hitting /setwebhook.
 */
async function ensureTelegramCommands(env: Env): Promise<void> {
  try {
    // Digest, never the token itself: the flag is readable by anything holding
    // CONFIG_KV, and the bot token is a full-account credential.
    const who = env.TELEGRAM_TOKEN
      ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.TELEGRAM_TOKEN))))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("")
          .slice(0, 16)
      : "no-token";
    const flag = await env.CONFIG_KV.get("tg_commands_set");
    if (flag === `bot:${who}`) return;
    const ok = await setMyCommands(env);
    if (ok) {
      await env.CONFIG_KV.put("tg_commands_set", `bot:${who}`, {
        expirationTtl: 82800,
      }).catch(() => {});
      console.log("[telegram] command menu registered");
    } else {
      console.warn("[telegram] setMyCommands failed; will retry on the next tick");
    }
  } catch (e) {
    console.warn("[telegram] ensureTelegramCommands failed:", (e as Error).message);
  }
}

/** Environment-adaptive privileged-endpoint gate. */
/**
 * Authentication for privileged endpoints.
 *
 * The `Cloudflare-Client-Cert-Verified` / `-Subject` branch that used to be
 * here is gone. Those are not Cloudflare-reserved header names, and this worker
 * is served from `*.workers.dev`, so any client could set them and thereby
 * reach /setup, /status, /debug, /setwebhook, /ai_diag and /audit_status. A
 * single unauthenticated curl with two headers re-pointed the live Telegram
 * webhook through /setwebhook.
 *
 * A real secret is now the only accepted signal. Two forms, because existing
 * tooling uses both:
 *   `?token=<TELEGRAM_SECRET>`  - cf/deploy.sh
 *   `x-agent-token: <...>`      - .github/actions/worker-cron, and /agent/*
 *
 * `TELEGRAM_TOKEN` is deliberately NOT accepted here. It is the bot credential
 * that the worker appends to every outbound api.telegram.org call, and putting
 * it in a query string puts it in access logs, wrangler tail and any proxy in
 * front. It is not an admin token. */
function privilegedAuth(request: Request, url: URL, env: Env): boolean {
  const header = request.headers.get("x-agent-token") ?? "";
  if (env.AGENT_TOKEN && header === env.AGENT_TOKEN) return true;
  const param = url.searchParams.get("token") ?? "";
  return Boolean(env.TELEGRAM_SECRET) && param === env.TELEGRAM_SECRET;
}

/** Compose + send the Sunday obedience report to the owner via Telegram. */
async function sendWeeklyObedienceReport(env: Env, owner: number): Promise<void> {
  const rows = await obedienceWeekly(env, owner);
  const violated = await violationSummary(env, owner);
  let executed = 0;
  let blocked = 0;
  let pending = 0;
  for (const r of rows) {
    if (r.compliance === "COMPLIANT") executed++;
    else if (r.compliance === "BLOCKED") blocked++;
    else if (r.compliance === "PENDING") pending++;
  }
  const violations = Object.entries(violated)
    .map(([k, v]) => `• ${k}: ${v}×`)
    .join("\n") || "Tidak ada blok konstitusi minggu ini.";
  const lines = [
    "📋 *Laporan Kepatuhan Mingguan J.A.R.V.I.S.*",
    "",
    `Periode: 7 hari terakhir (n=${rows.length})`,
    `• Di-eksekusi (COMPLIANT): ${executed}`,
    `• Diblokir (BLOCKED): ${blocked}`,
    `• Menunggu (PENDING): ${pending}`,
    "",
    `Pelanggaran konstitusi:\n${violations}`,
    "",
    `Lihat /audit_status atau /status untuk detail.`,
  ];
  try {
    await sendMessage(env, owner, lines.join("\n"));
  } catch (e) {
    console.error("[cron] obedience_report send failed", (e as Error).message);
  }
}

export default {
  //----------------------------------------------------------------------
  // HTTP fetch handler
  //----------------------------------------------------------------------
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    const respond = async (res: Promise<Response> | Response): Promise<Response> => {
      return res;
    };

    //------------------------------------------------------------------
    // PUBLIC ENDPOINTS (no auth)
    //------------------------------------------------------------------

    // Health check — always 200 if worker is alive.
    if (path === "/healthz") {
      return respond(Response.json({
        ok: true,
        ts: Date.now(),
env: env.APP_ENV ?? "unknown",
        version: servingVersion(env),
      }));
    }

    //------------------------------------------------------------------
    // TELEGRAM WEBHOOK (secret header verified by Telegram)
    //------------------------------------------------------------------
    if (path === "/webhook") {
      if (method !== "POST") return respond(new Response("POST only", { status: 405 }));
      // Fail-closed: if the Telegram secret token is not configured, refuse ALL
      // webhook traffic instead of trusting forged updates (owner-gating by
      // `from.id` alone is spoofable).
      if (!env.TELEGRAM_SECRET) {
        return respond(new Response("webhook secret not configured", { status: 503 }));
      }
      // Verify Telegram's secret token header.
      {
        const got = request.headers.get("x-telegram-bot-api-secret-token");
        if (got !== env.TELEGRAM_SECRET) {
          return respond(new Response("unauthorized", { status: 401 }));
        }
      }
      let update: Parameters<typeof handleIncoming>[1];
      try {
        update = (await request.json()) as Parameters<typeof handleIncoming>[1];
      } catch {
        return respond(new Response("bad json", { status: 400 }));
      }
      // Idempotency by update_id lives INSIDE handleUpdate (upd_rx:) so a
      // redelivery during slow processing is rejected before side effects.
      // handleIncoming is the SINGLE DOOR: every Telegram update enters here
      // (routing registered once at module scope via registerUpdateRouter).
      let res: Response;
      try {
        res = await handleIncoming(env, update);
      } catch (e) {
        console.error("[webhook] handleUpdate error:", (e as Error).message, (e as Error).stack);
        // NEVER silent: any internal exception still tells the owner what
        // happened instead of dropping their message without a trace.
        await notifyOwnerFailure(env, update);
        // Feed the heal loop: an incident worth storing is an incident that
        // gets scanned by runErrorHealLoop (PENDING_FIX) and counted in the
        // deploy-safety pattern analysis.
        await recordError(env, {
          category: "handler_error",
          message: (e as Error).message,
          stackTrace: (e as Error).stack,
          path: url.pathname,
        });
        res = new Response("ok", { status: 200 }); // always 200 to prevent Telegram retry storm
      }
      return respond(res);
    }

    //------------------------------------------------------------------
    // AUTHENTICATED ENDPOINTS (require token)
    //------------------------------------------------------------------
    const authed = privilegedAuth(request, url, env);

    // /setup — re-configure Telegram webhook (owner only).
    if (path === "/setup") {
      if (!authed) return respond(new Response("unauthorized", { status: 401 }));
      const webhookUrl = url.searchParams.get("url") ?? WORKER_URL + "/webhook";
      try {
        await setWebhook(env, webhookUrl, env.TELEGRAM_SECRET);
        await ensureTelegramCommands(env);
        const info = await getWebhookInfo(env);
        return respond(Response.json({
          ok: true,
          webhook: { url: webhookUrl, configured: true },
          telegram: {
            current_url: info.url,
            pending_updates: info.pending_update_count,
            last_error: info.last_error_message ?? null,
          },
        }));
      } catch (e) {
        return respond(Response.json({ ok: false, error: (e as Error).message }, { status: 500 }));
      }
    }

    // /status — comprehensive system status (owner only).
    if (path === "/status") {
      if (!authed) return respond(new Response("unauthorized", { status: 401 }));
      const owner = OWNER(env);
      try {
        // Check D1
        const d1Ok = await env.DB.prepare("SELECT 1").first().then(() => true).catch(() => false);
        // Check KV
        const kvOk = await env.CONFIG_KV.get("__probe__").then(() => true).catch(() => true);
        // Check Telegram bot
        let botInfo = "unknown";
        try {
          const me = await getMe(env);
          botInfo = `@${me.username ?? "unknown"} (${me.first_name})`;
        } catch { botInfo = "error"; }
        // Check webhook
        let webhookInfo = "unknown";
        try {
          const wh = await getWebhookInfo(env);
          webhookInfo = wh.url ? `set (${wh.pending_update_count} pending)` : "NOT SET";
        } catch { webhookInfo = "error"; }

        // LIVE PROVIDER + BORROWED PLATFORM PROBE — paralel (providers) lalu
        // sekuensial (borrowed), keduanya cache 60s dan fail-open, sehingga
        // /status tidak pernah 500 hanya karena ada upstream yang mati.
        const providers = await probeProviders(env).catch(() => []);
        const borrowed = await probeBorrowedPlatforms(env).catch(() => []);

        return respond(Response.json({
          ok: true,
ts: Date.now(),
version: servingVersion(env),
          systems: {
            d1: d1Ok ? "✅" : "❌",
            kv: kvOk ? "✅" : "❌",
            telegram_bot: botInfo,
            webhook: webhookInfo,
            owner_id: owner,
          },
          providers: providers.map((p) => ({
            name: p.name,
            configured: p.configured,
            live: p.live,
            detail: p.detail,
          })),
          borrowed: borrowed.map((b) => ({
            id: b.id,
            label: b.label,
            configured: b.configured,
            live: b.live,
            detail: b.detail,
          })),
          env: env.APP_ENV ?? "unknown",
        }));
      } catch (e) {
        return respond(Response.json({ ok: false, error: (e as Error).message }, { status: 500 }));
      }
    }

    // /debug — webhook diagnostic (owner only, no secrets exposed).
    if (path === "/debug") {
      if (!authed) return respond(new Response("unauthorized", { status: 401 }));
      const diag: Record<string, unknown> = { ts: Date.now() };
      try {
        const wh = await getWebhookInfo(env);
        diag.webhook = {
          url: wh.url,
          pending: wh.pending_update_count,
          has_custom_cert: wh.has_custom_certificate,
          last_error: wh.last_error_message ?? null,
        };
      } catch (e) {
        diag.webhook = { error: (e as Error).message };
      }
      diag.config = {
        has_telegram_secret: Boolean(env.TELEGRAM_SECRET),
        has_telegram_token: Boolean(env.TELEGRAM_TOKEN),
        has_groq_key: Boolean(env.GROQ_API_KEY),
        has_openrouter_key: Boolean(env.OPENROUTER_API_KEY),
        owner_id: OWNER(env),
      };
      return respond(Response.json(diag));
    }

    // /setwebhook — legacy webhook setter.
    if (path === "/setwebhook") {
      if (!authed) return respond(new Response("unauthorized", { status: 401 }));
      const target = url.searchParams.get("url") ?? WORKER_URL + "/webhook";
      await setWebhook(env, target, env.TELEGRAM_SECRET);
      await ensureTelegramCommands(env);
      return respond(Response.json({ ok: true, target }));
    }

    // /ai_diag — AI/search diagnostic.
    // /wasm_diag - reports whether the optional Go/wasm module booted in this
    // isolate, and cross-checks it against the TypeScript implementations on
    // real traffic-shaped input. Read-only, owner-gated, no side effects.
    //
    // It exists because "is Go actually faster here?" has never been answered:
    // performance.now() does not resolve sub-millisecond values in workerd, so
    // the usual timing loops all read 0ms for both sides. Parity, by contrast,
    // IS checkable in production - and parity is the property that makes the
    // module safe to switch on at all.
    // /search_diag - measures what the KEYLESS search layers really return.
    // Reachability is not usefulness: a scraper answering 202 with a bot
    // challenge looks healthy to a status probe, and an Instant Answer API can
    // return 200 with an empty knowledge graph. Deciding whether answers can be
    // grounded without a search API key needs parsed-result counts per layer.
    // /pipeline_diag - runs the answering pipeline for a given text and reports
    // every stage, WITHOUT sending anything to Telegram.
    //
    // Added because a free-text question was refused with "Aksi ini saya tunda
    // dulu" and the only visible signal was the constitutional guard blocking it
    // downstream. That hid the real fault: the pipeline returned null before
    // ever calling a provider, and there was no way to see which stage gave up.
    if (path === "/pipeline_diag") {
      if (!authed) return respond(new Response("unauthorized", { status: 401 }));
      const url = new URL(request.url);
      const text = url.searchParams.get("text") ?? "apa itu inflasi";
      const stage: Record<string, unknown> = { text };

      try {
        const ctx = await resolveTelegramContext(env, 6812604983, text, undefined);
        stage.context = { kind: ctx.kind, topic: ctx.topic, reason: ctx.reason };
      } catch (e) {
        stage.contextError = (e as Error).message;
      }

      try {
        const r = await retrieveKeyless(text);
        stage.retrieval = { used: r.used, hits: r.hits.length, sample: r.hits.slice(0, 2).map((h) => h.title) };
      } catch (e) {
        stage.retrievalError = (e as Error).message;
      }

      try {
        const res = await answerGrounded(env, 6812604983, text, undefined);
        stage.answer = res
          ? { verdict: res.verified?.ok, kind: res.verified?.kind, command: res.verified?.command,
              sources: res.sources, answeredBy: res.answeredBy, verifier: res.verified?.verifier,
              replyChars: res.text?.length ?? 0, reason: res.verified?.reason,
              timings: res.timings }
          : null;
      } catch (e) {
        stage.answerError = (e as Error).message;
      }

      // And what the compliance pipeline would decide, for contrast.
      try {
        const rc = await routeCommand(env, 6812604983, text);
        stage.routeCommand = { action: rc.decision.action, reason: rc.decision.reason };
      } catch (e) {
        stage.routeError = (e as Error).message;
      }

      return respond(Response.json(stage));
    }

    if (path === "/search_diag") {
      if (!authed) return respond(new Response("unauthorized", { status: 401 }));
      const url = new URL(request.url);
      const queries = (url.searchParams.get("q") ?? "sejarah inflasi|penyebab inflasi 1929|jelaskan policies sistem").split("|").slice(0, 4);
      const report = await keylessSearchReport(env, queries);
      return respond(Response.json({
        queries: report.length,
        layers: report[0]?.layers.map((l) => l.layer) ?? [],
        report,
      }));
    }

    if (path === "/wasm_diag") {
      if (!authed) return respond(new Response("unauthorized", { status: 401 }));
      const t0 = Date.now();
      const active = await goWasmActive(env);
      const bootMs = Date.now() - t0;
      const cases = [
        "göyáng HALO", "  mixed   CASE  ", "ÀÉÎÕÜ ñ", "https://WWW.Example.com/p?q=1#f",
        "", "user_id=42 token=abc", "HTTPS://example.com///", "日本語 Ünïcödé",
      ];
      const mismatches: string[] = [];
      const timings = { goMs: 0, tsMs: 0 };
      for (const c of cases) {
        const a = Date.now();
        const goN = await goNormalizeOrTs(env, c, () => normalize(c));
        timings.goMs += Date.now() - a;
        const b = Date.now();
        const tsN = normalize(c);
        timings.tsMs += Date.now() - b;
        if (goN !== tsN) mismatches.push(`normalize(${JSON.stringify(c)}): go=${JSON.stringify(goN)} ts=${JSON.stringify(tsN)}`);

        const a2 = Date.now();
        const goL = await goNormalizeLinkOrTs(env, c, () => normalizeLinkForCompare(c));
        timings.goMs += Date.now() - a2;
        const b2 = Date.now();
        const tsL = normalizeLinkForCompare(c);
        timings.tsMs += Date.now() - b2;
        if (goL !== tsL) mismatches.push(`normalizeLink(${JSON.stringify(c)}): go=${JSON.stringify(goL)} ts=${JSON.stringify(tsL)}`);
      }
      // Do not report parity as OK when the Go path never ran: comparing the TS
      // implementation against itself is a vacuous pass and reads like a
      // working check. Say so instead.
      const parity = !active
        ? "NOT VERIFIED (go module inactive; TS compared against itself)"
        : mismatches.length === 0 ? "OK" : "MISMATCH";
      return respond(Response.json({
        active, bootMs, enabled: env.GO_WASM !== "off",
        parity, mismatches,
        cases: cases.length * 2,
        note: "timings are NOT a valid benchmark: performance.now() does not resolve sub-millisecond in workerd, so both sides round to 0",
        timings,
      }));
    }

    if (path === "/ai_diag") {
      if (!authed) return respond(new Response("unauthorized", { status: 401 }));
      const key = env.GROQ_API_KEY ?? "";
      const ddgProbe = await ddgSearch(env, "sejarah komputer").then((r) => (r ? r.slice(0, 60) : null)).catch(() => null);
      let groqModels = "unset";
      if (key) {
        try {
          const res = await fetch(GROQ_MODELS_URL, { headers: { Authorization: `Bearer ${key}` } });
          groqModels = res.ok ? "ok" : `http_${res.status}`;
        } catch { groqModels = "err"; }
      }
      return respond(Response.json({
        ok: true,
        groqKey: key ? `set(len=${key.length})` : "unset",
        groqModels,
        ddg: ddgProbe ? "reachable" : "unreachable",
        ddgProbe,
        ts: Date.now(),
      }));
    }

    // /audit_status — read-only audit integrity report.
    if (path === "/audit_status") {
      if (!authed) return respond(new Response("unauthorized", { status: 401 }));
      const summary = await auditIntegrity(env);
      return respond(Response.json({ ok: true, ts: Date.now(), ...summary }));
    }

    //------------------------------------------------------------------
    // MCP ENDPOINT — Jarvis AS an MCP server (adapter layer, not a brain
    // replacement). Any MCP host can drive the owner's brain over /mcp
    // with a Bearer token (MCP_ACCESS_TOKEN). Fail-closed ordering lives
    // in lib/mcp/server.ts: unconfigured → 503, bad token → 401; the SDK's
    // per-request factory model keeps every exchange stateless.
    //------------------------------------------------------------------
    if (path === "/mcp") {
      return respond(handleMcpRequest(request, env));
    }

    //------------------------------------------------------------------
    // AGENT executor callbacks (GitHub Actions ↔ worker bridge, plus
    // rig-bridge ↔ worker polling). These let JARVIS "borrow" real-world
    // execution from a FREE cloud VM (opencode headless on a GitHub runner)
    // or a scheduled poller (claimed via /agent/claim).
    // Auth = AGENT_TOKEN (a shared secret also stored as a GitHub Actions
    // secret + worker secret + poller config).
    //------------------------------------------------------------------

    // /agent/env?key=<ALLOWED> — the workflow fetches the LLM key it needs to
    // run opencode, so the provider key lives ONLY in the worker env (already
    // there) and never needs to be duplicated into GitHub.
    if (path === "/agent/env") {
      const tok = url.searchParams.get("token");
      if (!env.AGENT_TOKEN || tok !== env.AGENT_TOKEN) {
        return respond(new Response("unauthorized", { status: 401 }));
      }
      const key = url.searchParams.get("key") ?? "";
      const ALLOWED = new Set([
        "OPENROUTER_API_KEY", "OPENROUTER_MODEL", "GROQ_API_KEY",
        "GEMINI_API_KEY", "GEMINI_API_KEY_BACKUP", "GEMINI_API_KEY_SECONDARY", "GEMINI_MODEL",
      ]);
      if (!ALLOWED.has(key)) return respond(new Response("forbidden", { status: 403 }));
      const value = (env as unknown as Record<string, string | undefined>)[key] ?? "";
      return respond(Response.json({ ok: Boolean(value), key, value }));
    }

    // /agent/done — the executor reports the task outcome. Verified by
    // AGENT_TOKEN; updates D1 and DMs the owner (best-effort).
    if (path === "/agent/done") {
      const tok = url.searchParams.get("token");
      if (!env.AGENT_TOKEN || tok !== env.AGENT_TOKEN) {
        return respond(new Response("unauthorized", { status: 401 }));
      }
      if (method !== "POST") return respond(new Response("POST only", { status: 405 }));
      let body: { task_id?: number; status?: string; result?: string; error?: string; artifact_url?: string };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return respond(new Response("bad json", { status: 400 }));
      }
      const tid = Number(body?.task_id);
      const st = body?.status;
      if (!Number.isFinite(tid) || tid <= 0) return respond(new Response("bad task_id", { status: 400 }));
      const task = await getAgentTask(env, tid);
      if (!task) return respond(new Response("no such task", { status: 404 }));
      if (st !== "done" && st !== "failed") return respond(new Response("bad status", { status: 400 }));
      // Replay/duplicate guard (M6): only the FIRST report from the executor
      // wins. A finished task must never be re-finalized or re-DM'd by a
      // replayed (or malicious re-posted) /agent/done with the same token.
      if (task.status !== "running") {
        return respond(new Response("already terminal", { status: 409 }));
      }
      const rawResult = sanitizeAgentReport(body?.result ?? "");
      const rawError = sanitizeAgentReport(body?.error ?? "");
      const artifact = sanitizeAgentReport(body?.artifact_url ?? "").slice(0, 400);
      const flagged = flagAgentReport(rawResult || rawError);
      await finishAgentTask(env, tid, st === "done" ? "done" : "failed", rawResult, rawError, artifact);
      // OUTPUT GATE: verify executor output through the same deterministic rail
      // as brain output. Catches raw_dump / non_answer / truncated from the
      // GitHub Actions executor that previously passed unverified to the owner.
      let gatedResult = rawResult;
      if (st === "done" && rawResult) {
        const { gateVerdict } = await import("./lib/verifier");
        const { budgetedRecovery } = await import("./lib/failure");
        const verdict = gateVerdict(rawResult);
        if (verdict !== "ok") {
          const recovery = await budgetedRecovery(env, {
            owner: Number(env.OWNER_TELEGRAM_ID || 0),
            userText: task.task,
            bad: rawResult,
            anchor: "",
            verdict,
            topic: (task.task ?? "").slice(0, 100),
            path: "borrowed",
            llmBudget: 1,
          });
          if (recovery.recovered) {
            gatedResult = recovery.text;
            await finishAgentTask(env, tid, "done", gatedResult.slice(0, 60000), "", "").catch(() => {});
          }
        }
      }
      // Best-effort learning: a finished task becomes an episodic memory
      // so the nightly dream cycle can generalize patterns from real outcomes.
      const execLabel = executorLabel(task.executor ?? "");
      if (st === "done") {
        const headline = (gatedResult || task.task).replace(/\s+/g, " ").trim().slice(0, 140);
        await rememberMemory(env, `Eksekusi ${execLabel} #${tid} berhasil: ${headline}`, {
          type: "fact", tags: ["agent_task", "executor"], importance: 3, source: "agent_task",
          ownerId: task.owner_id,
        }).catch(() => {});
        // EPISODIC MEMORY: condensed summary for recentContext() recall.
        const core = (gatedResult || "").replace(/\s+/g, " ").trim().slice(0, 300);
        if (core) {
          const summary = `[Eksekusi ${execLabel}] Tugas: ${(task.task ?? "").slice(0, 80)}. Hasil: ${core}${(gatedResult || "").length > 300 ? "…" : ""}`;
          await appendMemory(env, task.owner_id, "assistant", summary, "").catch(() => {});
        }
      }
      const prefix = st === "done"
        ? `✅ Tugas *#${tid}* selesai (${execLabel})`
        : `❌ Tugas *#${tid}* gagal di ${execLabel}`;
      const detail = st === "done"
        ? (gatedResult || "(tanpa output)").slice(0, 2800)
        : (rawError || "-").slice(0, 300).replace(/\s+/g, " ");
      const artLine = artifact ? `\n📎 Artefak lengkap: ${artifact}` : "";
      const warnLine = flagged
        ? "\n⚠️ *Catatan JARVIS:* laporan mengandung pola manipulatif (injeksi perintah). Diabaikan sebagai perintah — hasil disimpan apa adanya saja."
        : "";
      const text = `${prefix}:\n\n${detail}${artLine}${warnLine}\n(_riwayat: /tugas list_)`;
      await sendMessage(env, task.owner_id, text).catch(() => {});
      return respond(Response.json({ ok: true }));
    }

    // /agent/claim — EXTERNAL poller (rig-bridge) mengklaim SATU task pending
    // tertua milik executor tertentu, atomik (pending→running berpagar;
    // poller yang kalah lomba menerima empty). Auth = AGENT_TOKEN, sama
    // seperti /agent/done. Executor allowlist ketat: hanya 'rig' — jalur
    // 'github' tetap push-only via repository_dispatch.
    if (path === "/agent/claim") {
      const tok = url.searchParams.get("token") ?? request.headers.get("x-agent-token") ?? "";
      if (!env.AGENT_TOKEN || tok !== env.AGENT_TOKEN) {
        return respond(new Response("unauthorized", { status: 401 }));
      }
      if (method !== "POST") return respond(new Response("POST only", { status: 405 }));
      let executor = "rig";
      let runId = "";
      try {
        const body = (await request.json()) as { executor?: string; run_id?: string };
        if (typeof body?.executor === "string" && body.executor.trim()) executor = body.executor.trim();
        if (typeof body?.run_id === "string") runId = body.run_id.slice(0, 120);
      } catch {
        return respond(new Response("bad json", { status: 400 }));
      }
      if (executor !== "rig") return respond(new Response("unknown executor", { status: 400 }));
      const claimed = await claimAgentTask(env, executor, runId);
      if (!claimed) return respond(Response.json({ ok: true, empty: true }));
      return respond(Response.json({
        ok: true,
        task: { id: claimed.id, task: claimed.task, owner_id: claimed.owner_id, run_id: claimed.run_id },
      }));
    }

    // /agent/list?token=... — task statuses (used by /tugas list + manual ops).
    // Auth tightened (M6): AGENT_TOKEN only, plus TELEGRAM_SECRET for
    // first-party tooling — the raw TELEGRAM_TOKEN no longer doubles as an
    // admin token for task listing.
    if (path === "/agent/list") {
      const tok = url.searchParams.get("token");
      const allowed = (env.AGENT_TOKEN && tok === env.AGENT_TOKEN) || (env.TELEGRAM_SECRET && tok === env.TELEGRAM_SECRET);
      if (!allowed) return respond(new Response("unauthorized", { status: 401 }));
      const limitParam = Number(url.searchParams.get("limit") ?? "15");
      const limit = Number.isFinite(limitParam) ? Math.min(100, Math.max(1, limitParam)) : 15;
      const tasks = await listAgentTasks(env, OWNER(env), limit);
      return respond(Response.json({
        ok: true,
        tasks: tasks.map((x) => ({
          id: x.id, status: x.status, task: x.task.slice(0, 200),
          created_at: x.created_at, started_at: x.started_at, finished_at: x.finished_at,
          run_id: x.run_id, artifact_url: x.artifact_url,
        })),
      }));
    }

    // /cron/trigger?mode=autonomy|cleanup — external cadence trigger for work
    // the free-tier minute cron shouldn't carry (heavy-scan maintenance). The
    // GitHub scheduler workflows (autonomy 15', predictive 30') used to wake a
    // LEGACY Vercel app; they now hit THIS worker instead, so the autonomous
    // loops run against the correct (D1-backed) JARVIS. Auth: AGENT_TOKEN
    // (Bearer or ?token=) — the same bot-internal secret the executor uses.
    if (path === "/cron/trigger") {
      const tok = url.searchParams.get("token") ?? request.headers.get("x-agent-token") ?? "";
      if (!env.AGENT_TOKEN || tok !== env.AGENT_TOKEN) {
        return respond(new Response("unauthorized", { status: 401 }));
      }
      const mode = (url.searchParams.get("mode") ?? "autonomy").trim();
      if (mode === "autonomy") {
        const stale = await failStaleAgentTasks(env);
        const pruned = await pruneOldAgentTasks(env);
        return respond(Response.json({ ok: true, mode, actions: { stale_failed: stale, pruned } }));
      }
      if (mode === "cleanup") {
        const mem = await sweepExpiredMemories(env);
        const prop = await sweepExpiredProposals(env);
        return respond(Response.json({ ok: true, mode, actions: { memories_swept: mem, proposals_swept: prop } }));
      }
      return respond(new Response("bad mode", { status: 400 }));
    }

    // /dl/:uuid — one-time-ish temp file for the executor (B1 document
    // analysis). The webhook stores the (≤15 MiB) document under a random
    // uuid in CONFIG_KV with a 30-min TTL; the runner downloads it here.
    // Access control = unguessable uuid + short TTL (v11.52: no per-file
    // `s=` secret anymore — it used to ship inside the task text that is
    // dispatched verbatim to the PUBLIC executor repo).
    if (path.startsWith("/dl/")) {
      const uuid = decodeURIComponent(path.slice(4));
      const stored = await env.CONFIG_KV.get(`dl:${uuid}`).catch(() => null);
      if (!stored) return respond(new Response("not found", { status: 404 }));
      try {
        const rec = JSON.parse(stored) as { mime?: string; b64?: string };
        if (!rec.b64) return respond(new Response("not found", { status: 404 }));
        const bytes = Uint8Array.from(atob(rec.b64), (c) => c.charCodeAt(0));
        return respond(new Response(bytes, {
          headers: { "Content-Type": rec.mime ?? "application/octet-stream" },
        }));
      } catch {
        return respond(new Response("bad payload", { status: 400 }));
      }
    }

    //------------------------------------------------------------------
    // CATCH-ALL
    //------------------------------------------------------------------
    return respond(new Response("not found", { status: 404 }));
  },

  //----------------------------------------------------------------------
  // Scheduled (cron) handler — dispatch by trigger name.
  //----------------------------------------------------------------------
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const cron = controller.cron;
    const owner = OWNER(env);
    const start = Date.now();

    const lockName = `cron:${cron}`;
    const lockToken = await acquireCronLock(env, lockName);
    if (!lockToken) {
      console.log(`[cron:${cron}] skipped (lock held) (${Date.now() - start}ms)`);
      return;
    }

    try {
      if (cron === "0 */6 * * *") {
        const msg = await runDms(env, owner);
        console.log(`[cron] dms: ${msg} (${Date.now() - start}ms)`);
        await finalizeIdentityEpoch(env);
        await monitorRefresh(env, owner);
        const memResult = await consolidateMemories(env);
        console.log(`[cron] memory_loop: decayed=${memResult.decayed} swept=${memResult.swept} cleaned=${memResult.cleaned} (${Date.now() - start}ms)`);
        const sessionResult = await syncAllSessions(env);
        console.log(`[cron] session_loop: saved=${sessionResult.saved} pruned=${sessionResult.pruned} (${Date.now() - start}ms)`);
        const healResult = await runErrorHealLoop(env);
        console.log(`[cron] error_loop: scanned=${healResult.scanned} diagnosed=${healResult.diagnosed} fixes=${healResult.fixGenerated} (${Date.now() - start}ms)`);
        const safetyResult = await runDeploySafetyLoop(env);
        console.log(`[cron] deploy_safety: health=${safetyResult.health.healthScore} reverted=${safetyResult.autoReverted} patterns=${safetyResult.patternsDetected} (${Date.now() - start}ms)`);
        // failStaleAgentTasks existed but was only reachable from
        // /cron/trigger?mode=autonomy, which nothing calls automatically, so a
        // task that started and never reported back stayed 'running' forever -
        // task 36 was found stuck that way. It is wired to the schedule here.
        const staleTasks = await failStaleAgentTasks(env);
        if (staleTasks > 0) {
          console.log(`[cron] agent_stale: failed ${staleTasks} stuck task(s)`);
        }
        const recoveryResult = await runRecoveryLoop(env, OWNER(env));
        console.log(`[cron] recovery: patterns=${recoveryResult.patternsDetected} auto_fixed=${recoveryResult.fixesApplied} manual=${recoveryResult.manualNeeded} (${Date.now() - start}ms)`);
      } else if (cron === "0 3 * * *") {
        const expired = await sweepExpiredProposals(env);
        console.log(`[cron] value_alignment: ${expired} expired (${Date.now() - start}ms)`);
        const insightLife = await runInsightLifecycle(env);
        console.log(`[cron] insight_lifecycle: validated=${insightLife.validated} promoted=${insightLife.promoted} (${Date.now() - start}ms)`);
        await ensureTelegramCommands(env);
        const optResult = await runConfigOptimization(env);
        console.log(`[cron] config_opt: applied=${optResult.applied.length} suggestions=${optResult.suggestions.length} (${Date.now() - start}ms)`);
      } else if (cron === "0 8 * * *") {
        const isSunday = new Date().getUTCDay() === 0;
        if (isSunday) {
          await sendWeeklyObedienceReport(env, owner);
          console.log(`[cron] obedience_report: sent (${Date.now() - start}ms)`);
        } else {
          console.log(`[cron] obedience_report: skip (not Sunday)`);
        }
      } else if (cron === "0 7 * * *") {
        const evoResult = await runEvolutionLoop(env);
        console.log(`[cron] evolution_loop: scanned=${evoResult.dreamResult.scanned} insights=${evoResult.dreamResult.insightsExtracted} affinity_cats=${evoResult.affinityCategories} drift=${evoResult.driftDetected} (${Date.now() - start}ms)`);
        const gapUp = await runGapUpgradeLoop(env);
        console.log(`[cron] gap_upgrade: rows=${gapUp.analyzed} gapped=${gapUp.proposed.length} opened=${gapUp.opened} deduped=${gapUp.deduped} (${Date.now() - start}ms)`);
        const briefing = await generateMorningBriefing(env, owner);
        // A nursing gap with a fresh auto-proposal joins the briefing (one message).
        const briefingText =
          briefing && gapUp.opened > 0
            ? `${briefing}\n\n🩺 *Auto-proposal gap→upgrade*\n${gapUp.proposed
                .map((p) => `  • *${p.cap}* — ${p.failureClass} (×${p.count}): ${p.fix}`)
                .join("\n")}`
            : briefing;
        if (briefingText) {
          await sendMessage(env, owner, briefingText);
          console.log(`[cron] morning_briefing: sent ${briefingText.length} chars`);
        } else {
          console.log(`[cron] morning_briefing: skip`);
        }
      } else if (cron === "* * * * *") {
        const due = await checkDueReminders(env);
        if (due.length) {
          for (const r of due) {
            await sendMessage(env, r.ownerId,
              `⏰ *Pengingat*\n\n${r.text}\n\n(Sudah selesai? kirim /reminder hapus <id> untuk menonaktifkan, atau abaikan.)`
            ).catch(() => {/* best-effort: marking already done on the D1 side */});
          }
          console.log(`[cron] reminders: fired=${due.length} (${Date.now() - start}ms)`);
        }
        // Autonomy pulse: advance delegated plans one step + fire due recurring
        // tasks (both LOW-risk only, covenant + /pause-guarded). Owner is
        // notified only when something actually moved.
        const auto = await tickAutonomy(env, owner);
        if (auto.plans > 0 || auto.tasksFired > 0 || auto.pendingConsent > 0) {
          const lines = [
            auto.plans > 0 ? `⚙️ ${auto.plans} langkah rencana otonom dijalankan.` : "",
            auto.tasksFired > 0 ? `✅ ${auto.tasksFired} tugas terjadwal otomatis dijalankan.` : "",
            auto.pendingConsent > 0 ? `⚠️ ${auto.pendingConsent} tugas terjadwal (risk menengah/tinggi) menunggu persetujuan — tidak dijalankan otomatis.` : "",
          ].filter(Boolean);
          await sendMessage(env, owner, lines.join("\n") + "\n(_sementara berhenti: /pause_)").catch(() => {});
          console.log(`[cron] autonomy: plans=${auto.plans} tasks=${auto.tasksFired} consent=${auto.pendingConsent} (${Date.now() - start}ms)`);
        }
        // Recurring heavy tasks: create instances for due rules + dispatch.
        const rules = await fireDueAgentRules(env);
        if (rules.fired > 0 || rules.failed > 0) {
          console.log(`[cron] agent_rules: fired=${rules.fired} failed=${rules.failed} (${Date.now() - start}ms)`);
        } else if (rules.paused) {
          console.log(`[cron] agent_rules: paused /pause aktif`);
        }
        // M8-v25: self-heal the Telegram webhook config (explicitly include
        // callback_query in allowed_updates) and drain any straggling cron work.
        await ensureWebhook(env);
        // Deploy safety needs to know which build is live. Nothing wrote
        // deploy_versions anywhere, so the table stayed empty and auto-revert
        // silently degraded to "no data, assume healthy". Idempotent per
        // version, so the per-minute tick costs one indexed SELECT.
        await recordRunningVersion(env).catch((e) => console.warn("[deploy_safety]", (e as Error).message));
        // Self-heal the command menu too. It used to be registered only as a
        // side effect of /setwebhook and /setup, so any bot whose menu was
        // cleared - by a failed setup, a rename, or an empty setMyCommands -
        // stayed empty until an operator noticed and called one of those routes.
        await ensureTelegramCommands(env);
        // v11.37: E2B delegated-async executor — complete finished sandbox
        // runs (probe marker + output), kill the sandbox, DM the report.
        const e2bDone = await pollE2bAgentRuns(env);
        if (e2bDone > 0) {
          console.log(`[cron] e2b_executor: finalized=${e2bDone} (${Date.now() - start}ms)`);
        }
        // v11.39: borrowed data/search/media executors — run any queued
        // /pinjam rows on the ledger with the borrowed platform, sanitize
        // the report and DM it (generalization of the E2B poller).
        const borrowedDone = await pollBorrowedRuns(env, 4);
        if (borrowedDone > 0) {
          console.log(`[cron] borrowed_executor: finalized=${borrowedDone} (${Date.now() - start}ms)`);
        }
      }
    } catch (e) {
      console.error(`[cron:${cron}] failed`, (e as Error).message);
      await recordError(env, {
        category: "cron_error",
        message: (e as Error).message,
        stackTrace: (e as Error).stack,
        path: `cron:${cron}`,
      });
    } finally {
      await new Promise((r) => setTimeout(r, 0));
      await releaseCronLock(env, lockName, lockToken);
    }
  },
} satisfies ExportedHandler<Env>;
