import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audioProbeSkipReason, buildCodeWav, runAudioProbe } from "../lib/audio-probe.mjs";
import { createJobManager } from "../lib/jobs.mjs";
import { createStore } from "../lib/store.mjs";

const KEY = "example-audio-input";
const cfg = (over = {}) => ({
  sourceMode: "external",
  baseUrl: "https://relay.example.com/v1",
  apiKey: KEY,
  model: "gpt-6.3-astra",
  api: "chat_completions",
  ...over,
});

/** Stands in for the vendor: records what was sent, answers with the given status and body. */
function vendor(status, body) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
  return { sent, fetchImpl };
}
const chatReply = (content) => ({ choices: [{ message: { content } }] });

describe("GPT audio-input probe", () => {
  let dir;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });
  test("only GPT is probed; audio-capable GPT by default, other GPT only when switched on", async () => {
    expect(audioProbeSkipReason("gpt-6.3-astra", undefined)).toBeNull();
    expect(audioProbeSkipReason("GPT-4o-audio-preview", undefined)).toBeNull();
    expect(audioProbeSkipReason("gpt-6-luna", undefined)).toBe("off_by_default");
    expect(audioProbeSkipReason("gpt-6-luna", true)).toBeNull();
    expect(audioProbeSkipReason("gpt-6.3-astra", false)).toBe("disabled");

    const v = vendor(200, chatReply("1234"));
    for (const model of ["claude-opus-5-5", "gemini-4-neon"]) {
      const res = await runAudioProbe(cfg({ model, audioProbe: true }), { fetchImpl: v.fetchImpl });
      expect(res).toMatchObject({ status: "skipped", reason: "not_gpt" });
    }
    expect(v.sent).toHaveLength(0);
  });

  test("sends the spoken code as input_audio on both protocols, never in the prompt", async () => {
    for (const [api, path, pick] of [
      ["chat_completions", "/chat/completions", (b) => b.messages[0].content],
      ["responses", "/responses", (b) => b.input[0].content],
    ]) {
      const v = vendor(200, chatReply("7392"));
      await runAudioProbe(cfg({ api }), { fetchImpl: v.fetchImpl, code: "7392" });
      expect(v.sent[0].url.endsWith(path)).toBe(true);
      const [prompt, audio] = pick(v.sent[0].body);
      expect(prompt.text).not.toContain("7392");
      expect(audio.type).toBe("input_audio");
      expect(audio.input_audio.format).toBe("wav");
      expect(Buffer.from(audio.input_audio.data, "base64").equals(buildCodeWav("7392"))).toBe(true);
      expect(v.sent[0].body.stream).toBe(false);
    }
  });

  test("maps replies and failures to pass / unsupported / mismatch / error", async () => {
    const run = async (status, body) => {
      const res = await runAudioProbe(cfg(), { fetchImpl: vendor(status, body).fetchImpl, code: "7392" });
      return res.status;
    };
    expect(await run(200, chatReply("7392"))).toBe("pass");
    expect(await run(200, chatReply("seven, three, nine, two."))).toBe("pass");
    expect(await run(200, { output: [{ content: [{ type: "output_text", text: "7 3 9 2" }] }] })).toBe("pass");
    expect(await run(200, 'data: {"type":"response.output_text.delta","delta":"7392"}\n\ndata: [DONE]\n')).toBe("pass");
    expect(await run(200, chatReply("NOAUDIO"))).toBe("unsupported");
    expect(await run(200, chatReply("I can't listen to audio files."))).toBe("unsupported");
    expect(await run(400, { error: { message: "This model does not support input_audio content." } })).toBe("unsupported");
    expect(await run(200, chatReply("1234"))).toBe("mismatch");
    expect(await run(429, { error: { message: "rate limited" } })).toBe("error");
    expect(await run(404, { error: { message: "The model gpt-audio does not exist" } })).toBe("error");
  });

  test("an echoed key or audio blob never reaches the result", async () => {
    const blob = buildCodeWav("7392").toString("base64").slice(0, 200);
    const v = vendor(500, { error: { message: `bad key ${KEY} Authorization: Bearer abc.def payload ${blob}` } });
    const res = await runAudioProbe(cfg(), { fetchImpl: v.fetchImpl });
    const dumped = JSON.stringify(res);
    expect(dumped).not.toContain(KEY);
    expect(dumped).not.toContain("abc.def");
    expect(dumped).not.toContain(blob.slice(40, 120));
    expect(res.status).toBe("error");
  });

  test("a detection job stores audioProbe beside an unchanged fingerprint verdict, and exports it", async () => {
    dir = mkdtempSync(join(tmpdir(), "fp-audio-"));
    const store = createStore({ dataDir: dir });
    store.saveState({ toastEnabled: false });
    const verdict = { code: "match", severity: "ok" };
    const jobs = createJobManager({
      store,
      runDetectionImpl: async () => ({ verdict, analysis: { decision: "scored" }, samples: [], error: null }),
      runAudioProbeImpl: (raw, opts) =>
        runAudioProbe(raw, { ...opts, code: "7392", fetchImpl: vendor(200, chatReply("NOAUDIO")).fetchImpl }),
      notifyImpl: () => {},
    });
    jobs.startManualJob(cfg());
    while (jobs.snapshot().manualJob.status === "running") await Bun.sleep(5);

    const [record] = store.exportHistory().records;
    expect(record.verdict).toEqual(verdict);
    expect(record.audioProbe).toMatchObject({ status: "unsupported", expectsAudio: true, protocol: "chat_completions" });
    expect(JSON.stringify(record)).not.toContain(KEY);
  });
});
