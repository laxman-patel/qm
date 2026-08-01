import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BlaxelClientLike,
  BlaxelExecRequest,
  BlaxelExecResponse,
  BlaxelInstanceLike,
} from "../../src/sandbox/blaxel-sandbox.ts";

export interface BlaxelExecCall {
  name: string;
  script: string;
  keepAlive?: boolean;
  waitForCompletion?: boolean;
  timeout?: number;
}

export interface FakeBlaxel {
  client: BlaxelClientLike;
  calls: BlaxelExecCall[];
  homeDir(name: string): string;
  names(): string[];
  creates(): Record<string, unknown>[];
  execScripts(): string[];
  execCallsFull(): BlaxelExecCall[];
  cleanup(): void;
}

interface FakeProc {
  status: "running" | "completed" | "failed" | "killed";
  exitCode?: number;
  stdout: Buffer[];
  stderr: Buffer[];
  child: ChildProcess;
}

export function installFakeBlaxel(): FakeBlaxel {
  const root = mkdtempSync(join(tmpdir(), "fake-blaxel-"));
  const sandboxes = new Map<string, { home: string }>();
  const procs = new Map<string, FakeProc>();
  const creates: Record<string, unknown>[] = [];
  const execCalls: BlaxelExecCall[] = [];
  let nextPid = 1;

  const ensureDir = (name: string): string => {
    let s = sandboxes.get(name);
    if (!s) {
      s = { home: join(root, name) };
      mkdirSync(s.home, { recursive: true });
      sandboxes.set(name, s);
    }
    return s.home;
  };

  const remap = (name: string, script: string): string => {
    const home = ensureDir(name);
    const homeRe = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const remapPath = new RegExp(`${homeRe}/tmp/|${homeRe}(?![A-Za-z0-9._-])|/tmp/`, "g");
    return (
      `export HOME=${JSON.stringify(home)}; ` +
      script.replace(/\/blaxel/g, home).replace(remapPath, (m) => (m.startsWith(home) ? m : `${home}/tmp/`))
    );
  };

  const deleteSandbox = (name: string): void => {
    const s = sandboxes.get(name);
    if (s) rmSync(s.home, { recursive: true, force: true });
    sandboxes.delete(name);
  };

  const snapshot = (pid: string, rec: FakeProc): BlaxelExecResponse => ({
    pid,
    status: rec.status,
    ...(rec.exitCode !== undefined ? { exitCode: rec.exitCode } : {}),
    stdout: Buffer.concat(rec.stdout).toString("utf8"),
    stderr: Buffer.concat(rec.stderr).toString("utf8"),
  });

  const runExec = (name: string, req: BlaxelExecRequest): BlaxelExecResponse => {
    execCalls.push({
      name,
      script: req.command,
      ...(req.keepAlive !== undefined ? { keepAlive: req.keepAlive } : {}),
      ...(req.waitForCompletion !== undefined ? { waitForCompletion: req.waitForCompletion } : {}),
      ...(req.timeout !== undefined ? { timeout: req.timeout } : {}),
    });
    mkdirSync(join(ensureDir(name), "tmp"), { recursive: true });
    const child = spawn("sh", ["-c", remap(name, req.command)], {
      env: { ...process.env, ...req.env, COPYFILE_DISABLE: "1" },
    });
    const pid = `p${nextPid++}`;
    const rec: FakeProc = { status: "running", stdout: [], stderr: [], child };
    child.stdout.on("data", (d: Buffer) => rec.stdout.push(d));
    child.stderr.on("data", (d: Buffer) => rec.stderr.push(d));
    child.on("close", (code, signal) => {
      rec.exitCode = code ?? (signal ? 137 : -1);
      rec.status = code === 0 ? "completed" : "failed";
    });
    procs.set(pid, rec);
    return { pid, status: "running" };
  };

  const requireProc = (pid: string): FakeProc => {
    const rec = procs.get(pid);
    if (!rec) throw new Error(`process ${pid} not found (404)`);
    return rec;
  };

  const instanceFor = (name: string): BlaxelInstanceLike => ({
    process: {
      exec: async (req) => runExec(name, req),
      wait: async (identifier, opts) => {
        const rec = requireProc(identifier);
        const start = Date.now();
        const maxWait = opts?.maxWait ?? 60_000;
        const interval = opts?.interval ?? 1_000;
        while (rec.status === "running") {
          if (Date.now() - start > maxWait) throw new Error("Process did not finish in time");
          await new Promise((r) => setTimeout(r, Math.min(interval, 50)));
          await new Promise((r) => setImmediate(r));
        }
        return snapshot(identifier, rec);
      },
      get: async (identifier) => snapshot(identifier, requireProc(identifier)),
    },
    fs: {
      writeBinary: async (path, data) => {
        const home = ensureDir(name);
        const rel = path.replace(/^\/blaxel\/?/, "").replace(/^\/tmp\//, "tmp/");
        const dest = join(home, rel);
        mkdirSync(join(dest, ".."), { recursive: true });
        writeFileSync(dest, data);
        return { message: "ok" };
      },
      mkdir: async () => ({ message: "ok" }),
    },
  });

  const client: BlaxelClientLike = {
    async get(name: string) {
      if (!sandboxes.has(name)) throw new Error(`sandbox ${name} not found (404)`);
      return instanceFor(name);
    },
    async createIfNotExists(config: Record<string, unknown>) {
      const name = String(config.name ?? "unnamed");
      creates.push({ ...config });
      ensureDir(name);
      return instanceFor(name);
    },
    async delete(name: string) {
      deleteSandbox(name);
      return { message: "deleted" };
    },
  };

  return {
    client,
    calls: execCalls,
    homeDir: (name) => ensureDir(name),
    names: () => [...sandboxes.keys()],
    creates: () => [...creates],
    execScripts: () => execCalls.map((c) => c.script),
    execCallsFull: () => [...execCalls],
    cleanup: () => {
      for (const rec of procs.values()) {
        if (rec.status === "running") rec.child.kill("SIGKILL");
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}
