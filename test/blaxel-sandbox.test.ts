import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blaxelScopeName, createBlaxelSandbox } from "../src/sandbox/blaxel-sandbox.ts";
import { createLocalWorkspaceStore } from "../src/workspace/workspace-store.ts";
import { supportsProcessSessions, supportsBlobStaging } from "../src/sandbox/sandbox.ts";
import { createMemoryBlobTransferStore } from "../src/persistence/blob-transfer.ts";
import { scopeId } from "../src/types.ts";
import { installFakeBlaxel, type FakeBlaxel } from "./support/fake-blaxel.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";

let fake: FakeBlaxel;
let sandbox: Sandbox;
const scope = scopeId("personal", "tester");
const layers = [{ scopeId: scope, mountPath: "/", mode: "rw" as const }];

function make(extra: Record<string, unknown> = {}): Sandbox {
  return createBlaxelSandbox(createLocalWorkspaceStore(mkdtempSync(join(tmpdir(), "blaxel-ws-"))), {
    apiKey: "test-key",
    workspaceName: "test-workspace",
    namePrefix: "qmt",
    client: fake.client,
    ...extra,
  });
}

beforeEach(() => {
  fake = installFakeBlaxel();
  sandbox = make();
});
after(() => fake?.cleanup());

test("construction without credentials or a client is refused", () => {
  assert.throws(
    () => createBlaxelSandbox(createLocalWorkspaceStore(mkdtempSync(join(tmpdir(), "blaxel-ws-")))),
    /BLAXEL_API_KEY and BLAXEL_WORKSPACE/,
  );
});

test("provision creates the sandbox with the configured image, memory, and region", async () => {
  const s = make({ image: "blaxel/custom:1", memoryMb: 8192, region: "us-pdx-1" });
  await s.provision(layers);
  const created = fake.creates()[0]!;
  assert.equal(created.image, "blaxel/custom:1");
  assert.equal(created.memory, 8192);
  assert.equal(created.region, "us-pdx-1");
  assert.match(String(created.name), /^qmt-personal-tester-[0-9a-f]{6}$/);
});

test("provision runs commands with env and cwd", async () => {
  const h = await sandbox.provision(layers, { env: { MY_VAR: "v1" } });
  assert.equal(h.coldStart, true);
  const r = await sandbox.run(h, "pwd; echo VAR=$MY_VAR");
  assert.equal(r.code, 0);
  assert.match(r.stdout, /workspace/);
  assert.match(r.stdout, /VAR=v1/);
});

test("streams and exit codes are exact", async () => {
  const h = await sandbox.provision(layers);
  const r = await sandbox.run(h, "echo out; echo err >&2; exit 3");
  assert.equal(r.code, 3);
  assert.equal(r.stdout.trim(), "out");
  assert.equal(r.stderr.trim(), "err");
});

test("exec runs detached with keepAlive and is polled to completion (no 60s wait cap)", async () => {
  const h = await sandbox.provision(layers);
  const r = await sandbox.run(h, "sleep 2; echo survived", { timeoutMs: 10_000 });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "survived");
  const call = fake.calls.findLast((c) => c.script.includes("sleep 2"))!;
  assert.equal(call.waitForCompletion, false, "waitForCompletion:true is capped at 60s by Blaxel's edge");
  assert.equal(call.keepAlive, true, "the sandbox must not standby mid-exec");
  assert.ok((call.timeout ?? 0) >= 10 + 60, "API timeout stays a backstop behind the inner timeout binary");
});

test("a run past its timeout is killed and reported timed out", async () => {
  const h = await sandbox.provision(layers);
  const r = await sandbox.run(h, "sleep 30; echo done", { timeoutMs: 1_500 });
  assert.equal(r.code, 124);
  assert.equal(r.timedOut, true);
  assert.equal(r.stdout.trim(), "");
});

test("an aborted run kills the in-flight command", async () => {
  const h = await sandbox.provision(layers);
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 150);
  const r = await sandbox.run(h, "sleep 30; echo done", { timeoutMs: 60_000, signal: controller.signal });
  assert.ok(Date.now() - started < 15_000, "the abort must kill the command, not wait out the timeout");
  assert.notEqual(r.code, 0);
  assert.equal(r.stdout.trim(), "");
});

test("file roundtrip incl. large binary and missing file", async () => {
  const h = await sandbox.provision(layers);
  await sandbox.writeFile(h, "a/b.txt", "hello\n");
  assert.equal(await sandbox.readFile(h, "a/b.txt"), "hello\n");
  assert.equal(await sandbox.readFile(h, "nope.txt"), null);
  const big = Buffer.alloc(200 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = (i * 7) % 256;
  await sandbox.writeFileBytes(h, "big.bin", big);
  const back = await sandbox.readFileBytes(h, "big.bin");
  assert.ok(back && Buffer.from(back).equals(big));
  const huge = Buffer.alloc(1300 * 1024);
  for (let i = 0; i < huge.length; i++) huge[i] = (i * 13) % 256;
  await sandbox.writeFileBytes(h, "huge.bin", huge);
  const hugeBack = await sandbox.readFileBytes(h, "huge.bin");
  assert.ok(hugeBack && Buffer.from(hugeBack).equals(huge));
});

test("process sessions capability works end to end", async () => {
  assert.ok(supportsProcessSessions(sandbox));
  if (!supportsProcessSessions(sandbox)) return;
  const h = await sandbox.provision(layers);
  const { processId } = await sandbox.startProcess(h, "echo one; echo two");
  let cursor = 0,
    chunks = "",
    state = "running";
  for (let i = 0; i < 10 && state === "running"; i++) {
    const r = await sandbox.readProcess(h, processId, { sinceCursor: cursor });
    chunks += r.chunks;
    cursor = r.cursor;
    state = r.status.state;
  }
  assert.match(chunks, /one/);
  assert.match(chunks, /two/);
});

test("scope name is stable and slugged", () => {
  const a = blaxelScopeName("qmt", "person:tester");
  assert.equal(a, blaxelScopeName("qmt", "person:tester"));
  assert.match(a, /^qmt-person-tester-[0-9a-f]{6}$/);
});

test("teardown is a no-op park; destroy deletes the sandbox", async () => {
  const h = await sandbox.provision(layers);
  await sandbox.teardown(h);
  assert.ok(fake.names().includes(h.id));
  await sandbox.teardown(h, { destroy: true });
  assert.ok(!fake.names().includes(h.id));
});

test("scratch computers are wiped at release", async () => {
  const h1 = await sandbox.provision(layers, { scratch: { key: "job-1" } });
  await sandbox.writeFile(h1, "leftover.txt", "x");
  await sandbox.teardown(h1);
  assert.ok(!fake.names().includes(h1.id), "scratch sandbox deleted on release");
  const h2 = await sandbox.provision(layers, { scratch: { key: "job-1" } });
  assert.equal(await sandbox.readFile(h2, "leftover.txt"), null);
});

test("backupComputer tars workspace + home over the exec channel (the publish fast path)", async () => {
  const h = await sandbox.provision(layers);
  await sandbox.run(
    h,
    [
      "mkdir -p app/.cache",
      "printf hi > app/index.html",
      "printf junk > app/.cache/x",
      'printf note > "$HOME/.profile-note"',
    ].join(" && "),
  );

  const got = await sandbox.backupComputer!(h);
  const paths = got.map((e) => `${e.area}:${e.path}`).sort();
  assert.ok(paths.includes("workspace:app/index.html"), `workspace file packed (got ${paths.join(", ")})`);
  assert.ok(paths.includes("home:.profile-note"), "home file packed");
  assert.ok(!paths.some((p) => p.includes(".cache")), "content caches pruned by default");
  assert.ok(!paths.some((p) => p.startsWith("home:workspace/")), "workspace pruned from the home area");
  assert.equal(Buffer.from(got.find((e) => e.path === "app/index.html")!.data).toString("utf8"), "hi");
});

test("blob staging is advertised only when the channel is actually wired", async () => {
  assert.equal(
    supportsBlobStaging(make()),
    false,
    "without blobTransfer/secret/apiBaseUrl the capability must not be claimed — copyHome probes for it",
  );
  const wired = make({
    blobTransfer: createMemoryBlobTransferStore(),
    capabilitySecret: "blob-secret",
    apiBaseUrl: "http://core.internal:8080",
  });
  assert.equal(supportsBlobStaging(wired), true, "wired up, blaxel can move bytes by reference");
});

test("stageOut posts to core's blob endpoint by streaming, never by buffering in the guest", async () => {
  const sb = make({
    blobTransfer: createMemoryBlobTransferStore(),
    capabilitySecret: "blob-secret",
    apiBaseUrl: "http://core.internal:8080",
  });
  const h = await sb.provision(layers);
  await assert.rejects(() => sb.stageOut!(h, "outbox/big.bin"), /blaxel stageOut/);

  const script = fake.execScripts().find((s: string) => s.includes("/v1/blobs"))!;
  assert.ok(script, "the stageOut curl reached the guest");
  assert.match(script, /--upload-file/, "streams from disk rather than buffering in the guest");
  assert.doesNotMatch(script, /--data-binary/, "the OOM shape must never come back");
  assert.match(script, /-X POST/, "--upload-file alone would send PUT");
  assert.match(script, /x-content-sha256/, "core verifies the upload end-to-end");
});

test("stageIn pulls a blob into the guest atomically (temp then mv)", async () => {
  const sb = make({
    blobTransfer: createMemoryBlobTransferStore(),
    capabilitySecret: "blob-secret",
    apiBaseUrl: "http://core.internal:8080",
  });
  const h = await sb.provision(layers);
  await assert.rejects(() => sb.stageIn!(h, "inbox/big.bin", "f".repeat(32)), /blaxel stageIn/);

  const script = fake.execScripts().find((s: string) => s.includes("/v1/blobs/"))!;
  assert.match(script, /-o .*\.part/, "downloads to a temp file");
  assert.match(script, /mv -f /, "and only then moves it into place");
  assert.match(script, /curl -fsS/, "-f so an HTTP error fails loudly instead of writing the error body");
});
