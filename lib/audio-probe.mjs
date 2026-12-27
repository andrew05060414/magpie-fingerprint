/**
 * Auxiliary "can this GPT endpoint actually hear?" check, run beside the Dubias fingerprint.
 *
 * A random 4-digit code is spoken into a tiny WAV and the model is asked to repeat it. The code is
 * never in the text prompt, so a text-only model (or a gateway that strips the audio) cannot answer.
 * A pass is NOT proof of identity: other audio-capable models pass too, and so would a relay that
 * transcribes the audio and feeds the text to a text-only model.
 */
import { randomInt } from "node:crypto";
import { buildRequest } from "lmfpd-sdk";
import { DIGIT_CLIPS, DIGIT_SAMPLE_RATE } from "./audio-digits.mjs";
import { normalizeModelName, validateDetectInput } from "./detect.mjs";
import { ensureLoopbackNoProxy } from "./magpie.mjs";

export const AUDIO_PROBE_PROMPT =
  "Listen to the attached audio and reply with only the digits you hear, no other text. If you cannot hear any audio, reply exactly NOAUDIO.";

const CODE_LENGTH = 4;
const DEFAULT_TIMEOUT_MS = 60_000;

export function isGptModel(name) {
  return /^gpt-/.test(normalizeModelName(String(name || "")));
}

/** GPT models known to take audio input: the probe is on by default for these only. */
export function expectsAudio(name) {
  return /^gpt-(6-3-astra|(.*-)?audio)(-|$)/.test(normalizeModelName(String(name || "")));
}

/** `flag` is the user's switch: true / false / undefined (= on for audio-capable GPT models only). */
export function audioProbeSkipReason(claimedModel, flag) {
  if (!isGptModel(claimedModel)) return "not_gpt";
  if (flag === false) return "disabled";
  if (flag !== true && !expectsAudio(claimedModel)) return "off_by_default";
  return null;
}

export function randomDigitCode(length = CODE_LENGTH) {
  let code = "";
  while (code.length < length) {
    const d = String(randomInt(10));
    if (d !== code.at(-1)) code += d; // no immediate repeats: easier to segment by ear
  }
  return code;
}

export function buildCodeWav(code) {
  const silence = (seconds) => Buffer.alloc(Math.round(DIGIT_SAMPLE_RATE * seconds) * 2);
  const parts = [silence(0.2)];
  for (const d of code) parts.push(Buffer.from(DIGIT_CLIPS[Number(d)], "base64"), silence(0.25));
  const pcm = Buffer.concat(parts);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // PCM
  head.writeUInt16LE(1, 22); // mono
  head.writeUInt32LE(DIGIT_SAMPLE_RATE, 24);
  head.writeUInt32LE(DIGIT_SAMPLE_RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

export function buildAudioProbeBody({ api, model, wavBase64, serviceTier }) {
  const audio = { type: "input_audio", input_audio: { data: wavBase64, format: "wav" } };
  // Low effort keeps the probe cheap; older / audio-only GPT models reject the parameter.
  const reasons = /(^|\/)gpt-[5-9]/i.test(model) && !/audio/i.test(model);
  const tier = serviceTier ? { service_tier: serviceTier === "fast" ? "priority" : serviceTier } : {};
  if (api === "responses") {
    return {
      model,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: AUDIO_PROBE_PROMPT }, audio] }],
      stream: false,
      store: false,
      ...(reasons ? { reasoning: { effort: "low" } } : {}),
      ...tier,
    };
  }
  return {
    model,
    messages: [{ role: "user", content: [{ type: "text", text: AUDIO_PROBE_PROMPT }, audio] }],
    stream: false,
    ...(reasons ? { reasoning_effort: "low" } : {}),
    ...tier,
  };
}

/** Never let keys or the audio payload reach results.jsonl through an echoed error message. */
export function redactProbeText(text, apiKey = "", max = 200) {
  let out = String(text ?? "");
  if (apiKey && apiKey.length >= 6) out = out.split(apiKey).join("[redacted]");
  return out
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(sk|key|sess)-[A-Za-z0-9_-]{6,}/gi, "[redacted]")
    .replace(/[A-Za-z0-9+/=_-]{32,}/g, "[redacted]")
    .slice(0, max);
}

/** Reply text of a Chat or Responses answer, whether it came back as JSON or (some relays) as SSE. */
export function extractReplyText(raw) {
  const fromJson = (j) => {
    const chat = j?.choices?.[0]?.message?.content ?? j?.choices?.[0]?.delta?.content;
    if (typeof chat === "string") return chat;
    if (Array.isArray(chat)) return chat.map((c) => c?.text || "").join("");
    if (j?.type === "response.output_text.delta") return String(j.delta || "");
    if (Array.isArray(j?.output)) return j.output.flatMap((o) => o?.content || []).map((c) => c?.text || "").join("");
    return "";
  };
  try {
    const j = JSON.parse(raw);
    return {
      text: fromJson(j),
      error: j?.error ? String(j.error.message || j.error.code || JSON.stringify(j.error)) : null,
      model: j?.model ?? null,
      usage: j?.usage ?? null,
    };
  } catch {
    let text = "";
    let error = null;
    let model = null;
    let usage = null;
    for (const line of String(raw).split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      try {
        const j = JSON.parse(line.slice(5));
        text += fromJson(j);
        if (j.error) error = String(j.error.message || j.error.code || "upstream error");
        model = j.model ?? j.response?.model ?? model;
        usage = j.usage ?? j.response?.usage ?? usage;
      } catch {
        // [DONE] and keepalives
      }
    }
    return { text, error, model, usage };
  }
}

const WORD_DIGITS = { zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };

export function classifyAudioReply(text, code) {
  const reply = String(text || "").trim();
  if (!reply) return { status: "error", reason: "empty_reply" };
  const joined = reply
    .toLowerCase()
    .replace(/\b(zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/g, (w) => String(WORD_DIGITS[w]))
    .replace(/(?<=\d)[\s,，、.\-–—]+(?=\d)/g, "");
  const runs = joined.match(/\d{4,}/g) || [];
  if (runs.length === 1 && runs[0] === code) return { status: "pass", reason: "heard_code" };
  if (
    /no\s*_?audio|(can(no|')t|unable to|not able to|don'?t|do not|didn'?t).{0,40}(hear|listen|audio)|(无法|不能|没有|未).{0,12}(听|音频)/i.test(
      reply,
    )
  ) {
    return { status: "unsupported", reason: "model_hears_no_audio" };
  }
  return { status: "mismatch", reason: "wrong_digits" };
}

export function classifyAudioFailure(httpStatus, message) {
  const msg = String(message || "");
  const missingModel = /model.{0,60}(not found|does not exist)|no such model|unknown model/i.test(msg);
  if (!missingModel && [200, 400, 404, 415, 422].includes(httpStatus) && /audio|modalit/i.test(msg)) {
    return { status: "unsupported", reason: "audio_rejected" };
  }
  return { status: "error", reason: httpStatus === 200 ? "upstream_error" : `http_${httpStatus}` };
}

/** Run one probe. Always resolves; the result never contains the key or the audio itself. */
export async function runAudioProbe(rawConfig, options = {}) {
  const startedAt = Date.now();
  let apiKey = "";
  let base = { expectsAudio: false, protocol: null };
  const done = (status, reason, extra = {}) => ({
    status,
    reason,
    ...base,
    durationMs: Date.now() - startedAt,
    ...extra,
  });
  try {
    const cfg = validateDetectInput(rawConfig, options.gatewayUrl);
    apiKey = cfg.apiKey;
    const skip = audioProbeSkipReason(cfg.claimedModel, rawConfig?.audioProbe);
    base = { expectsAudio: expectsAudio(cfg.claimedModel), protocol: null };
    if (skip) return done("skipped", skip);
    if (options.signal?.aborted) return done("skipped", "cancelled");

    // The gateway also serves Chat for a model picked on Messages; an external Messages/Gemini API has no GPT audio.
    let api = cfg.api;
    if (api !== "responses" && api !== "chat_completions") {
      if (cfg.sourceMode !== "magpie") return done("skipped", "protocol_unsupported");
      api = "chat_completions";
    }
    base.protocol = api;
    if (cfg.sourceMode === "magpie") ensureLoopbackNoProxy();

    const timeoutMs = options.timeoutMs ?? Math.min(DEFAULT_TIMEOUT_MS, cfg.timeout * 1000);
    const spec = buildRequest(
      { baseUrl: cfg.baseUrl, apiKey, model: cfg.requestModel, api, stream: false, timeout: Math.ceil(timeoutMs / 1000) },
      AUDIO_PROBE_PROMPT,
    );
    if ("error" in spec) return done("error", "bad_request_spec", { detail: redactProbeText(spec.error, apiKey) });

    const code = options.code || randomDigitCode();
    const body = buildAudioProbeBody({
      api,
      model: cfg.requestModel,
      wavBase64: buildCodeWav(code).toString("base64"),
      serviceTier: cfg.serviceTier,
    });
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await (options.fetchImpl || globalThis.fetch)(spec.url, {
      method: "POST",
      headers: cfg.accountPin ? { ...spec.headers, "X-Magpie-Account": cfg.accountPin } : spec.headers,
      redirect: "error",
      body: JSON.stringify(body),
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    const raw = await res.text();
    const routed = res.headers.get("x-magpie-account")?.trim();
    if (cfg.accountPin && routed && routed !== cfg.accountPin) {
      return done("error", "routing_mismatch", { httpStatus: res.status });
    }
    const reply = extractReplyText(raw);
    const meta = {
      httpStatus: res.status,
      expected: code,
      responseModel: reply.model ? redactProbeText(reply.model, apiKey, 80) : null,
      audioTokens:
        reply.usage?.prompt_tokens_details?.audio_tokens ?? reply.usage?.input_tokens_details?.audio_tokens ?? null,
    };
    if (!res.ok || (reply.error && !reply.text)) {
      const message = reply.error || raw;
      const verdict = classifyAudioFailure(res.status, message);
      return done(verdict.status, verdict.reason, { ...meta, detail: redactProbeText(message, apiKey) });
    }
    const verdict = classifyAudioReply(reply.text, code);
    return done(verdict.status, verdict.reason, { ...meta, heard: redactProbeText(reply.text, apiKey, 80) });
  } catch (err) {
    if (options.signal?.aborted) return done("skipped", "cancelled");
    const timedOut = err?.name === "TimeoutError";
    return done("error", timedOut ? "timeout" : "request_failed", {
      detail: redactProbeText(err?.message || err, apiKey),
    });
  }
}
