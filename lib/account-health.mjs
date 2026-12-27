export function hasVerdict(code) {
  return ["match", "mismatch", "family_mismatch", "version_mismatch"].includes(code);
}

// A failed attempt must never refresh the age of an earlier valid fingerprint.
export function accountHealth(last, now = Date.now(), ttl = 36 * 3600_000) {
  const legacyValid = hasVerdict(last?.lastVerdict);
  const good = Date.parse(last?.lastValidAt || last?.testedAt || (legacyValid ? last.lastRunAt : null));
  if (Number.isFinite(good) && now - good >= ttl) return "Stale";
  if (!Number.isFinite(good) || last?.failures) return "Unknown";
  return last.lastValidVerdict || last.lastVerdict || "Unknown";
}

// Keep the old health field (verdict or sentinel) for existing readers.
export function accountStatus(last, now, ttl) {
  const health = accountHealth(last, now, ttl);
  return { health, freshness: hasVerdict(health) ? "Fresh" : health };
}

export function limited(value) {
  return /\b429\b|resource[_ ]exhausted|quota (?:exceeded|exhausted)|rate[_ ]limit|usage_limit_reached/i.test(
    [value?.error, value?.message, ...(value?.samples || []).map(s => s?.error)].join(" "),
  ) || value?.audioProbe?.httpStatus === 429;
}

export function nextAttempt(last, now, verdict, rateLimited = false, retryAfter = "") {
  const lastAttemptAt = new Date(now).toISOString();
  if (verdict) return {
    lastAttemptAt, lastValidAt: lastAttemptAt, lastValidVerdict: verdict,
    failures: 0, retryAt: null,
  };
  const failures = (last?.failures || 0) + 1;
  const delay = Math.min(24 * 3600_000, (rateLimited ? 3600_000 : 300_000) * 2 ** (failures - 1));
  const retry = /^\d{1,10}$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter);
  return { lastAttemptAt, failures, retryAt: new Date(Math.max(now + delay, retry || 0)).toISOString() };
}

export async function bounded(ms, parent, operation) {
  const clock = new AbortController();
  const timer = setTimeout(() => clock.abort(new Error("timeout")), ms);
  const signal = parent ? AbortSignal.any([parent, clock.signal]) : clock.signal;
  let abort;
  try {
    signal.throwIfAborted();
    const stop = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    return await Promise.race([stop, operation(signal)]);
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
  }
}
