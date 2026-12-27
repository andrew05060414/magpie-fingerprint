// Read-only Codex patrol. Never lend, remove or restore a model, even for a retest.
import { execFile } from "node:child_process";
import { promisify, parseArgs } from "node:util";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { runDetection } from "../lib/detect.mjs";
import { runAudioProbe } from "../lib/audio-probe.mjs";
import { fetchMagpieCatalog } from "../lib/magpie.mjs";
import { accountHealth, accountStatus, bounded, hasVerdict, limited, nextAttempt } from "../lib/account-health.mjs";

const { values: flags } = parseArgs({ options: {
  only: {type:"string"}, new: {type:"boolean"}, dry: {type:"boolean"}, status: {type:"boolean"},
}});
const root = process.platform === "win32"
  ? process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
  : process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
const data = process.env.PATROL_DATA || join(root, "magpie-fingerprint", "patrol", "codex");
const logs = process.env.PATROL_LOGS || join(data, "logs");
const gatewayUrl = "http://127.0.0.1:" + (Number(process.env.PATROL_GATEWAY_PORT) || 3267);
const exe = join(homedir(), ".local", "bin", process.platform === "win32" ? "magpie.exe" : "magpie");
const bin = process.env.MAGPIE_BIN || (fs.existsSync(exe) ? exe : "magpie");
const models = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"];
function duration(name, fallback) {
  const ms = Number(process.env[name]);
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 2_147_483_647 ? ms : fallback;
}
const pairMs = duration("PATROL_PAIR_MS", 150_000);
const accountMs = duration("PATROL_ACCOUNT_MS", 420_000);
const deadline = Date.now() + duration("PATROL_TOTAL_MS", 900_000);
const digest = value => createHash("sha256").update(value).digest("hex").slice(0, 16);
const stateFile = join(data, "state.json");
const receipt = join(data, flags.new ? "last-new.json" : flags.only ? "last-single.json" : "last.json");
const run = { startedAt: new Date().toISOString(), mode: flags.new ? "new" : flags.only ? "single" : "daily",
  status: "running", accounts: 0, attempted: 0, valid: 0, skipped: 0, unknown: 0, deferred: 0 };
function save(file, value) {
  if (flags.dry || flags.status) return;
  const tmp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(tmp, file);
}
function log(event) {
  const t = new Date().toISOString();
  const line = JSON.stringify({ t, ...event });
  if (!flags.status && !flags.dry) fs.appendFileSync(join(logs, t.slice(0, 10) + ".jsonl"), line + "\n");
  console.log(line);
}
async function discover() {
  const controller = new AbortController();
  const timeoutMs = Math.max(1, Math.min(30_000, deadline - Date.now()));
  const [catalog, cli] = await Promise.all([
    fetchMagpieCatalog({ gatewayUrl, timeoutMs: Math.min(8000, timeoutMs), signal: controller.signal }),
    promisify(execFile)(bin, ["accounts", "codex", "--json"], {
      windowsHide: true, timeout: timeoutMs, signal: controller.signal, maxBuffer: 8 << 20,
    }),
  ]).finally(() => controller.abort());
  const accounts = catalog.providers.find(p => p.id === "codex")?.accounts;
  let quotas;
  try { quotas = JSON.parse(cli.stdout); } catch { throw Error("discovery"); }
  if (!catalog.accountsAvailable || !accounts?.length || !Array.isArray(quotas)) throw Error("discovery");
  return accounts.filter(a => a.kind === "account" && a.on).map(a => {
    const matches = quotas.filter(q => q?.user === a.label);
    const q = matches.length === 1 ? matches[0] : null;
    const reason = !q ? "quota_unavailable" : q.on !== true ? "disabled" : q.lapsed ? "lapsed" :
      q.error || q.readError || !Array.isArray(q.windows) || !q.windows.length ||
      q.windows.some(w => !w?.unlimited && !Number.isFinite(w?.used)) ? "quota_unavailable" :
      q.windows.some(w => !w.unlimited && w.used >= 85) ? "quota_window" : null;
    return { ...a, reason, account: digest(a.pin) };
  });
}

async function check(a, model, ms) {
  const cfg = { sourceMode: "magpie", magpieModelId: "codex/" + model, accountPin: a.pin,
    api: "responses", count: 3, parallel: 1, effort: "low", timeout: Math.min(120, Math.max(5, Math.ceil(ms / 1000))) };
  let retryAfter;
  try {
    return await bounded(ms, null, async signal => {
      const stop = new AbortController();
      const result = await runDetection(cfg, {
        signal: AbortSignal.any([signal, stop.signal]), gatewayUrl, checkBankBeforeDetect: false,
        onRateLimit: value => { retryAfter = value || ""; stop.abort(Error("429")); },
      });
      const v = result.verdict;
      if (retryAfter !== undefined || limited(result)) return { reason: "rate_limit", retryAfter };
      if (v.routedAccountMismatch) return { reason: "routing_mismatch" };
      const audio = await runAudioProbe(cfg, { gatewayUrl, signal });
      const rate = audio.httpStatus === 429;
      const valid = !result.error && hasVerdict(v.code);
      const top = /^[a-z0-9._-]{1,80}$/i.test(v.topModel || "") ? v.topModel : null;
      const verdict = !valid || !top ? null : v.code === "match" ? "match" :
        v.probability >= 0.9 ? "mismatch" : null;
      return { verdict, top, probability: v.probability, code: v.code,
        lunaFallback: verdict === "mismatch" && model === "gpt-6-luna" && top === "gpt-5.6-luna",
        reason: rate ? "rate_limit" : verdict ? null : v.reason || "insufficient",
        audio: audio.status, routeConfirmed: result.routedAccount === a.pin && !v.routedAccountMissing,
        samples: result.samples.map(s => s.response_id ? digest(s.response_id) : null) };
    });
  } catch (e) {
    return { reason: retryAfter !== undefined || limited(e) ? "rate_limit" :
      /timeout/i.test(e.message) ? "timeout" : /Dubias reference bank/.test(e.message) ? "bank_unavailable" :
      "detection_error", retryAfter };
  }
}

async function patrol() {
  let state;
  try {
    state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { pairs: {} };
  } catch { throw Error("state"); }
  if (!state?.pairs || Array.isArray(state.pairs) || typeof state.pairs !== "object") throw Error("state");
  if (flags.status) {
    for (const [key, pair] of Object.entries(state.pairs)) {
      if (pair.account) log({ account: pair.account, plan: pair.plan, model: key.split("|").at(-1),
        ...accountStatus(pair), skipped: pair.skipped, retryAt: pair.retryAt, ...pair.latest });
    }
    return;
  }
  save(receipt, run);
  log({ event: "start", ...run });
  const all = await discover();
  const list = all.filter(a => flags.only === undefined || [a.label, a.pin, a.account].includes(flags.only));
  if (!list.length || (flags.only !== undefined && list.length !== 1)) throw Error("selection");
  run.accounts = list.length;
  save(receipt, run);
  // When a previous batch hit its budget, service untested/old accounts first.
  const oldest = a => Math.min(...models.filter(m => a.modelIds.includes("codex/" + m))
    .map(m => Date.parse(state.pairs[a.account + "|" + m]?.lastAttemptAt) || 0));
  list.sort((a, b) => oldest(a) - oldest(b));
  for (const a of list) {
    const end = Math.min(deadline, Date.now() + accountMs);
    let blocked = a.reason || (Date.parse(state.cooldowns?.[a.account]) > Date.now() ? "rate_limit" : null);
    for (const model of models) {
      const key = a.account + "|" + model;
      const pair = state.pairs[key] ||= { account: a.account };
      pair.plan = a.plan === "team" ? "team" : "personal";
      const ms = Math.min(pairMs, end - Date.now());
      const skip = blocked || (!a.modelIds.includes("codex/" + model) ? "not_listed" :
        Date.parse(pair.retryAt) > Date.now() ? "backoff" :
        flags.new && pair.testedAt && !pair.failures && accountHealth(pair) !== "Stale" ? "current" :
        ms <= 0 ? "deadline" : null);
      if (skip) {
        run.skipped++;
        pair.skipped = skip;
        if (!["current", "not_listed"].includes(skip)) run.deferred++;
        save(stateFile, state);
        log({ account: a.account, model, skipped: skip, ...accountStatus(pair) });
        continue;
      }
      delete pair.skipped;
      const latest = await check(a, model, ms);
      const rate = latest.reason === "rate_limit";
      if (rate) {
        blocked = "rate_limit";
        state.cooldowns ||= {};
        state.cooldowns[a.account] = nextAttempt(pair, Date.now(), null, true, latest.retryAfter).retryAt;
      }
      Object.assign(pair, nextAttempt(pair, Date.now(), latest.verdict, rate, latest.retryAfter), { latest });
      delete latest.retryAfter;
      if (latest.verdict) {
        pair.testedAt = pair.lastValidAt;
        pair.lastValid = latest;
      }
      save(stateFile, state);
      run.attempted++;
      if (latest.verdict) run.valid++;
      else run.unknown++;
      log({ account: a.account, model, ...accountStatus(pair), ...latest });
      save(receipt, run);
    }
  }
  if (!run.attempted && flags.new && !run.deferred) run.status = "idle";
  else if (!run.valid) run.status = "no_results";
  else run.status = run.unknown || run.deferred ? "partial" : "ok";
  if (run.status === "no_results") process.exitCode = 2;
}

fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(logs, { recursive: true });
// SQLite owns only the process lock. OS teardown releases it even after a forced stop.
const lock = new DatabaseSync(join(data, "patrol-lock.sqlite"));
let acquired = false;
try {
  if (!flags.status) lock.exec("BEGIN IMMEDIATE");
  acquired = true;
  await patrol();
} catch (err) {
  if (flags.status) { console.error("Unable to read patrol state"); process.exitCode = 1; }
  else if (!acquired && err.errcode === 5) {
    log({ event: "already_running", mode: run.mode });
    process.exitCode = 3;
  } else {
    run.status = "failed";
    run.reason = ["selection", "state", "discovery"].includes(err.message) ? err.message :
      err.killed ? "cli_timeout" : err.code === "ENOENT" ? "cli_missing" : "patrol_error";
    process.exitCode = 1;
  }
} finally {
  try {
    if (acquired && !flags.status) {
      run.endedAt = new Date().toISOString();
      save(receipt, run);
      log({ event: "end", ...run });
    }
  } finally { lock.close(); }
}
