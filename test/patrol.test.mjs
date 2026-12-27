import { expect, test } from "bun:test";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

const patrol = resolve(import.meta.dir, "../tools/patrol.mjs");
const node = execFileSync("node", ["-p", "process.execPath"]).toString().trim();
const hash = pin => createHash("sha256").update(pin).digest("hex").slice(0, 16);

test("patrol reports discovery failures, keeps history, and separates Team from personal without live credentials", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-cli-"));
  const state = join(dir, "state.json");
  const label = "example@example.test";
  const legacy = { testedAt: "2024-01-01T00:00:00Z", strikes: 1 };
  const old = { account: hash("codex/team"), lastValidAt: legacy.testedAt, lastValidVerdict: "match" };
  const model = "gpt-6-luna";
  const entries = ["personal", "team"].map((id, i) => ({
    provider: "codex", id, pin: "codex/" + id, label: label + (i ? " · Team" : ""),
    on: true, plan: i ? "team" : "plus", models: [model],
  }));
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (new URL(req.url).pathname === "/v1/models") return Response.json({data:[{ id:"codex/" + model }]});
    return Response.json({data:entries});
  } });
  const run = (...args) => new Promise((resolve, reject) => {
    const child = spawn(node, [patrol, ...args], {
      cwd: dir, windowsHide: true, timeout: 5000,
      env: { ...process.env, MAGPIE_BIN: node, PATROL_DATA: dir, PATROL_LOGS: dir,
        PATROL_GATEWAY_PORT: String(gateway.port), XDG_CACHE_HOME: dir },
    });
    let output = "";
    child.stdout.on("data", b => output += b);
    child.on("error", reject);
    child.on("close", code => resolve({code, output}));
  });
  try {
    const team = old.account + "|" + model;
    const personal = hash("codex/personal") + "|" + model;
    writeFileSync(state, JSON.stringify({ pairs: { legacy, [team]: old } }));
    writeFileSync(join(dir, "accounts"), "console.log('bad json')");
    expect((await run()).code).toBe(1);
    expect(JSON.parse(readFileSync(join(dir,"last.json"))).status).toBe("failed");
    const quotas = entries.map(a => ({user:a.label, plan:a.plan, on:true, windows:[{used:10}]}));
    writeFileSync(join(dir, "accounts"), "console.log(" + JSON.stringify(JSON.stringify([
      { ...quotas[0], windows: [{used: 1}, {used: 85}] }, { ...quotas[1], windows: [] },
    ])) + ")");
    const skipped = await run();
    expect(skipped.output).toContain("quota_window");
    expect(skipped.output).toContain("quota_unavailable");
    expect(JSON.parse(readFileSync(join(dir, "last.json"))).attempted).toBe(0);
    writeFileSync(join(dir, "accounts"), "console.log(" + JSON.stringify(JSON.stringify(quotas)) + ")");
    const result = await run();
    expect(result.code).toBe(2); // intentionally empty reference cache
    expect(result.output).not.toContain(label);
    const {pairs} = JSON.parse(readFileSync(state));
    expect(pairs.legacy).toEqual(legacy);
    expect(pairs[team].lastValidAt).toBe(old.lastValidAt);
    expect(pairs[personal].testedAt).toBeUndefined();
    const status = (await run("--status")).output.trim().split(/\r?\n/).map(line => JSON.parse(line));
    expect(status.filter(row => row.model === model).map(row=>row.health).sort()).toEqual(["Stale","Unknown"]);
    const again = await run("--only", label + " · Team");
    expect(again.output).toContain("backoff");
    expect(again.output).not.toContain(hash("codex/personal"));
  } finally {
    gateway.stop(true);
    rmSync(dir, {recursive:true,force:true});
  }
}, 25000);
