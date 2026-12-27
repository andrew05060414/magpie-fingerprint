import { expect, test } from "bun:test";
import { runAudioProbe } from "../lib/audio-probe.mjs";

test("audio uses the same pin as detection and rejects a different account", async () => {
  let sent;
  const r = await runAudioProbe({
    sourceMode: "magpie", magpieModelId: "codex/gpt-6.3-astra", accountPin: "codex/team",
  }, {
    code: "1234",
    fetchImpl: async (_, init) => {
      sent = new Headers(init.headers).get("x-magpie-account");
      return Response.json({ choices: [{message: {content: "1234"}}] }, { headers: {"x-magpie-account":"codex/personal"} });
    },
  });
  expect(sent).toBe("codex/team");
  expect(r.status).toBe("error");
});
