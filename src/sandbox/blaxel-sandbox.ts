import { randomUUID } from "node:crypto";
import type { WorkspaceLayer } from "../types.ts";
import type { WorkspaceStore } from "../workspace/workspace-store.ts";
import { createKeyedQueue, sleep } from "../util/async.ts";
import { swallowAs, errMessage } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import { DROPPED_PROXY_ENV, nonInteractiveShellPrefix, proxyExportPrefix } from "./sandbox-env.ts";
import { createExecProcessSessions, type ExecProcessIo } from "./exec-process-session.ts";
import { materializeRoLayers } from "./ro-layers.ts";
import {
  BLOB_TRANSFER_TTL_MS,
  createExecBackup,
  createExecBlobStaging,
  createExecFileOps,
  posixJoin,
} from "./exec-file-ops.ts";
import {
  ephemeralCredLinkScript,
  ephemeralCredLinkPaths,
  type CredentialPathSpec,
} from "../credentials/resident-paths.ts";
import { BLOB_TRANSFER_AUD, mintCapabilityToken } from "../auth/capability-token.ts";
import type { BlobTransferStore } from "../persistence/blob-transfer.ts";
import { CAPABILITY_HEADER } from "../api/contract.ts";
import { killableScript, killScript } from "./exec-kill.ts";
import { sandboxScopeName, visibleNotInstalled, visibleTools } from "./sandbox.ts";
import type {
  AgentComputerProfile,
  ExecOptions,
  ExecResult,
  ProvisionOptions,
  Sandbox,
  SandboxHandle,
  TeardownOptions,
} from "./sandbox.ts";

const HOME_DIR = "/blaxel";
const WORKSPACE_BASENAME = "workspace";
const RO_LAYERS_TAR = ".ro-layers.tar";
const RO_LAYERS_MANIFEST = ".ro-layers.manifest";
const MISSING_RC = 44;
const READ_CHUNK = 512 * 1024;
const EXEC_GRACE_SEC = 60;
const GATEWAY_RETRY_DELAY_MS = 1_000;
const DEFAULT_BLAXEL_IMAGE = "blaxel/base-image:latest";
const DEFAULT_MEMORY_MB = 4096;

export interface BlaxelExecRequest {
  command: string;
  workingDir?: string;
  env?: Record<string, string>;
  timeout?: number;
  keepAlive?: boolean;
  waitForCompletion?: boolean;
}

export interface BlaxelExecResponse {
  exitCode?: number;
  status?: string;
  stdout?: string;
  stderr?: string;
  pid?: string;
}

interface BlaxelProcessLike {
  exec(req: BlaxelExecRequest): Promise<BlaxelExecResponse>;
  wait(identifier: string, opts?: { maxWait?: number; interval?: number }): Promise<BlaxelExecResponse>;
  get(identifier: string): Promise<BlaxelExecResponse>;
}

interface BlaxelFsLike {
  writeBinary(path: string, data: Uint8Array): Promise<unknown>;
  mkdir(path: string, permissions?: string): Promise<unknown>;
}

export interface BlaxelInstanceLike {
  process: BlaxelProcessLike;
  fs: BlaxelFsLike;
}

export interface BlaxelClientLike {
  get(name: string): Promise<BlaxelInstanceLike>;
  createIfNotExists(config: Record<string, unknown>): Promise<BlaxelInstanceLike>;
  delete(name: string): Promise<unknown>;
}

export interface BlaxelSandboxOptions {
  apiKey?: string;
  workspaceName?: string;
  image?: string;
  region?: string;
  memoryMb?: number;
  storageMb?: number;
  namePrefix?: string;
  homeDir?: string;
  defaultTimeoutSec?: number;
  blobTransfer?: BlobTransferStore;
  signingSecret?: string;
  capabilitySecret?: string;
  apiBaseUrl?: string;
  extraTools?: string[];
  credentialPaths?: CredentialPathSpec[];
  client?: BlaxelClientLike;
  onError?: (e: { category: string; code: string; message: string; scopeLabel?: string }) => void;
}

export const blaxelScopeName = sandboxScopeName;

export function createBlaxelSandbox(workspace: WorkspaceStore, opts: BlaxelSandboxOptions = {}): Sandbox {
  if (!opts.client && (!opts.apiKey || !opts.workspaceName))
    throw new Error("SANDBOX_BACKEND=blaxel requires BLAXEL_API_KEY and BLAXEL_WORKSPACE");
  const client: BlaxelClientLike =
    opts.client ??
    ((): BlaxelClientLike => {
      let sdk: typeof import("@blaxel/core") | undefined;
      const load = async () => (sdk ??= await import("@blaxel/core"));
      return {
        get: async (name) => (await load()).SandboxInstance.get(name),
        createIfNotExists: async (config) => (await load()).SandboxInstance.createIfNotExists(config),
        delete: async (name) => (await load()).SandboxInstance.delete(name),
      };
    })();
  const homeDir = opts.homeDir ?? HOME_DIR;
  const workspaceDir = `${homeDir}/${WORKSPACE_BASENAME}`;
  const prefix = opts.namePrefix ?? "qm";
  const defaultTimeoutSec = opts.defaultTimeoutSec ?? 600;
  const memoryMb = opts.memoryMb ?? DEFAULT_MEMORY_MB;
  const provisionQueue = createKeyedQueue<string>();

  const ensured = new Set<string>();
  const instances = new Map<string, BlaxelInstanceLike>();
  const scopeByName = new Map<string, string>();
  const scratchKeyByName = new Map<string, string>();
  const activeScratch = new Map<string, number>();

  async function instanceFor(name: string): Promise<BlaxelInstanceLike> {
    const cached = instances.get(name);
    if (cached) return cached;
    const instance = await client.get(name);
    instances.set(name, instance);
    return instance;
  }

  interface RawExec {
    rc: number;
    stdout: string;
    stderr: string;
  }

  function execResponseCode(res: BlaxelExecResponse): number {
    if (typeof res.exitCode === "number") return res.exitCode;
    if (res.status === "completed") return 0;
    if (res.status === "killed") return 137;
    return 1;
  }

  function isGatewayLikeError(e: unknown): boolean {
    return e instanceof Error && (e.name === "SandboxGatewayError" || /\b(502|503|504)\b/.test(e.message));
  }

  async function postExec(name: string, script: string, timeoutSec: number): Promise<RawExec> {
    const instance = await instanceFor(name);
    const request: BlaxelExecRequest = {
      command: script,
      waitForCompletion: false,
      keepAlive: true,
      timeout: timeoutSec + EXEC_GRACE_SEC,
      env: { HOME: homeDir },
    };
    let started: BlaxelExecResponse;
    try {
      started = await instance.process.exec(request);
    } catch (e) {
      if (!isGatewayLikeError(e)) throw e;
      await sleep(GATEWAY_RETRY_DELAY_MS);
      started = await instance.process.exec(request);
    }
    const pid = started.pid;
    if (!pid) throw new Error(`blaxel exec ${name}: exec response carried no pid`);
    let final: BlaxelExecResponse;
    try {
      final = await instance.process.wait(pid, { maxWait: (timeoutSec + EXEC_GRACE_SEC) * 1000, interval: 1_000 });
    } catch (error) {
      void error;
      final = await instance.process.get(pid);
    }
    return { rc: execResponseCode(final), stdout: final.stdout ?? "", stderr: final.stderr ?? "" };
  }

  async function execRaw(name: string, script: string, timeoutSec: number): Promise<ExecResult> {
    const uid = randomUUID();
    const out = `/tmp/.exec-${uid}.out`;
    const err = `/tmp/.exec-${uid}.err`;
    const wrapped = `timeout ${timeoutSec} sh -c ${shq(script)} > ${out} 2> ${err}; __rc=$?; printf '%s %s %s\\n' "$__rc" "$(wc -c < ${out})" "$(wc -c < ${err})"; base64 < ${out}; base64 < ${err}; rm -f ${out} ${err}`;
    const r = await postExec(name, `sh -c ${shq(wrapped)}`, timeoutSec);
    const text = r.stdout;
    const nl = text.indexOf("\n");
    const header = text
      .slice(0, nl < 0 ? undefined : nl)
      .trim()
      .split(/\s+/);
    if (r.rc !== 0 || nl < 0 || header.length !== 3) {
      throw new Error(`blaxel exec ${name}: bad envelope (rc=${r.rc}): ${text.slice(0, 120)}`);
    }
    const code = Number.parseInt(header[0]!, 10);
    const outLen = Number.parseInt(header[1]!, 10);
    const errLen = Number.parseInt(header[2]!, 10);
    const b64 = text.slice(nl + 1).replace(/\s+/g, "");
    const outB64 = Math.ceil(outLen / 3) * 4;
    const outBuf = Buffer.from(b64.slice(0, outB64), "base64");
    const errBuf = Buffer.from(b64.slice(outB64), "base64");
    if (outBuf.length !== outLen || errBuf.length !== errLen) {
      throw new Error(
        `blaxel exec ${name}: truncated stream (${outBuf.length}/${outLen} out, ${errBuf.length}/${errLen} err)`,
      );
    }
    return { stdout: outBuf.toString("utf8"), stderr: errBuf.toString("utf8"), code, timedOut: code === 124 };
  }

  async function writeAbsBytes(name: string, absPath: string, data: Uint8Array): Promise<void> {
    const instance = await instanceFor(name);
    const dir = absPath.slice(0, absPath.lastIndexOf("/")) || "/";
    await instance.fs.mkdir(dir);
    await instance.fs.writeBinary(absPath, data);
  }

  async function readAbsBytes(name: string, absPath: string): Promise<Uint8Array | null> {
    const script =
      `[ -e ${shq(absPath)} ] || exit ${MISSING_RC}; s=$(wc -c < ${shq(absPath)}); echo "$s"; ` +
      `if [ "$s" -le ${READ_CHUNK} ]; then base64 < ${shq(absPath)}; fi`;
    const r = await postExec(name, `sh -c ${shq(script)}`, 120);
    if (r.rc === MISSING_RC) return null;
    const text = r.stdout;
    if (r.rc !== 0) throw new Error(`blaxel read ${absPath} failed (${r.rc}): ${text.slice(0, 200)}`);
    const nl = text.indexOf("\n");
    const declared = Number.parseInt(text.slice(0, nl < 0 ? undefined : nl).trim(), 10);
    if (!Number.isFinite(declared)) throw new Error(`blaxel read ${absPath}: bad size (${text.slice(0, 40)})`);
    const parts: Buffer[] = [];
    if (declared <= READ_CHUNK) {
      parts.push(Buffer.from(text.slice(nl + 1).replace(/\s+/g, ""), "base64"));
    } else {
      for (let i = 0; i < Math.ceil(declared / READ_CHUNK); i++) {
        const chunk = `dd if=${shq(absPath)} bs=${READ_CHUNK} skip=${i} count=1 2>/dev/null | base64`;
        const c = await postExec(name, `sh -c ${shq(chunk)}`, 120);
        if (c.rc !== 0) throw new Error(`blaxel read ${absPath} chunk ${i} failed (${c.rc})`);
        parts.push(Buffer.from(c.stdout.replace(/\s+/g, ""), "base64"));
      }
    }
    const data = Buffer.concat(parts);
    if (data.length !== declared) {
      throw new Error(`blaxel read ${absPath}: truncated (${data.length}/${declared})`);
    }
    return data;
  }

  function createConfig(name: string): Record<string, unknown> {
    return {
      name,
      image: opts.image ?? DEFAULT_BLAXEL_IMAGE,
      memory: memoryMb,
      labels: { "qm-instance": prefix },
      ...(opts.region ? { region: opts.region } : {}),
      ...(opts.storageMb ? { storageMb: opts.storageMb } : {}),
    };
  }

  async function ensureInstance(
    key: string,
    name: string,
    onStatus?: (text: string) => void,
  ): Promise<{ coldStart: boolean }> {
    return provisionQueue(key, async () => {
      if (ensured.has(name)) return { coldStart: false };
      let exists = false;
      try {
        await client.get(name);
        exists = true;
      } catch (error) {
        void error;
      }
      if (!exists) {
        try {
          onStatus?.("Creating the sandbox…");
        } catch (error) {
          void error;
        }
        instances.set(name, await client.createIfNotExists(createConfig(name)));
        ensured.add(name);
        return { coldStart: true };
      }
      ensured.add(name);
      return { coldStart: false };
    });
  }

  async function ensureScratch(key: string): Promise<{ name: string; coldStart: boolean }> {
    const name = blaxelScopeName(`${prefix}-scratch`, key);
    return provisionQueue(`scratch:${key}`, async () => {
      scratchKeyByName.set(name, key);
      const active = activeScratch.get(name) ?? 0;
      if (active === 0 && !ensured.has(name)) {
        let stale = true;
        try {
          await client.get(name);
        } catch {
          stale = false;
        }
        if (stale) await client.delete(name).catch(swallowAs("blaxel-sandbox: stale scratch delete", undefined));
        instances.set(name, await client.createIfNotExists(createConfig(name)));
        ensured.add(name);
      }
      activeScratch.set(name, active + 1);
      return { name, coldStart: active === 0 };
    });
  }

  const profile: AgentComputerProfile = {
    backend: "blaxel",
    writablePersistence: "resident_disk",
    processSessions: true,
    egressEnforcement: "none",
    spec: {
      os: "Blaxel sandbox VM (snapshots to standby when idle; the filesystem and processes persist)",
      runtimes: ["Node.js", "Python 3"],
      get tools() {
        return visibleTools(["git", "curl", "jq", "tar", "python3", ...(opts.extraTools ?? [])]);
      },
      get notInstalled() {
        return visibleNotInstalled(["gh", "aws", "gcloud", "kubectl", "flyctl", "bl", "glab"], opts.extraTools ?? []);
      },
      memoryMb,
      homeDir,
      workdir: workspaceDir,
    },
  };

  const procIo: ExecProcessIo = {
    async run(handle, command, execOpts): Promise<ExecResult> {
      const timeoutSec = execOpts?.timeoutMs ? Math.ceil(execOpts.timeoutMs / 1000) : defaultTimeoutSec;
      return execRaw(handle.id, command, timeoutSec);
    },
  };
  const procSessions = createExecProcessSessions(procIo);

  const execFileOps = createExecFileOps({
    label: "blaxel",
    exec: (id, script, t) => execRaw(id, script, t),
    writeInline: (id, abs, data) => writeAbsBytes(id, abs, data),
  });

  const blobSigningSecret = opts.capabilitySecret ?? opts.signingSecret;
  const blobStaging =
    opts.blobTransfer && blobSigningSecret && opts.apiBaseUrl
      ? createExecBlobStaging({
          label: "blaxel",
          exec: (id, script, t) => execRaw(id, script, t),
          proxyPrefix: proxyExportPrefix,
          apiBaseUrl: opts.apiBaseUrl,
          capabilityHeader: CAPABILITY_HEADER,
          mintToken: (grant) =>
            mintCapabilityToken(
              {
                actorId: "blaxel-sandbox",
                aud: BLOB_TRANSFER_AUD,
                scopeId: "personal:blaxel-sandbox",
                blob: grant,
                exp: Date.now() + BLOB_TRANSFER_TTL_MS,
              },
              blobSigningSecret,
            ),
        })
      : null;

  const execBackup = createExecBackup({
    label: "blaxel",
    exec: (id, script, t) => execRaw(id, script, t),
    readAbsBytes,
    defaultHomeDir: homeDir,
    ephemeralCredentialPrefixes: ephemeralCredLinkPaths(opts.credentialPaths ?? []).map(({ rel }) => rel),
  });

  const sandbox: Sandbox = {
    profile,
    startProcess: procSessions.startProcess,
    readProcess: procSessions.readProcess,
    writeStdin: procSessions.writeStdin,
    signalProcess: procSessions.signalProcess,
    listProcesses: procSessions.listProcesses,
    ...execFileOps,
    ...(blobStaging
      ? {
          async stageIn(handle: SandboxHandle, destRelPath: string, blobId: string): Promise<void> {
            await blobStaging.stageInAbs(handle, posixJoin(handle.rootDir, destRelPath), blobId);
          },
          async stageOut(handle: SandboxHandle, srcRelPath: string): Promise<string> {
            return blobStaging.stageOutAbs(handle, posixJoin(handle.rootDir, srcRelPath));
          },
        }
      : {}),

    async provision(layers: WorkspaceLayer[], provOpts?: ProvisionOptions): Promise<SandboxHandle> {
      const scratch = provOpts?.scratch;
      const writable = layers.find((l) => l.mode === "rw") ?? layers[0];
      const scope = writable?.scopeId ?? "default";
      let name: string;
      let coldStart: boolean;
      if (scratch) {
        ({ name, coldStart } = await ensureScratch(scratch.key));
      } else {
        name = blaxelScopeName(prefix, scope);
        scopeByName.set(name, scope);
        ({ coldStart } = await ensureInstance(scope, name, provOpts?.onStatus));
      }

      const env = Object.fromEntries(Object.entries(provOpts?.env ?? {}).filter(([k]) => !DROPPED_PROXY_ENV.has(k)));
      const handle: SandboxHandle = {
        id: name,
        rootDir: workspaceDir,
        homeDir,
        coldStart,
        ...(scratch ? { scratch: true } : {}),
        ...(Object.keys(env).length ? { env } : {}),
      };

      try {
        const credLinks = scratch ? "" : ` && ${ephemeralCredLinkScript(homeDir, opts.credentialPaths ?? [])}`;
        const prep = await execRaw(name, `mkdir -p ${shq(workspaceDir)}${credLinks}`, 60);
        if (prep.code !== 0)
          throw new Error(`blaxel provision prep failed: ${(prep.stderr || prep.stdout).slice(0, 200)}`);

        await materializeRoLayers(
          workspace,
          layers,
          handle,
          {
            readFile: (h, rel) => sandbox.readFile(h, rel),
            writeFileBytes: (h, rel, data) => sandbox.writeFileBytes(h, rel, data),
            exec: (script, t) => execRaw(name, script, t),
          },
          { manifest: RO_LAYERS_MANIFEST, tar: RO_LAYERS_TAR, label: "blaxel" },
        );

        return handle;
      } catch (err) {
        await sandbox.teardown(handle).catch(swallowAs("blaxel-sandbox: teardown after failed provision", undefined));
        throw err;
      }
    },

    async run(handle, command, execOpts?: ExecOptions): Promise<ExecResult> {
      const timeoutSec = execOpts?.timeoutMs ? Math.ceil(execOpts.timeoutMs / 1000) : defaultTimeoutSec;
      const exports = Object.entries(handle.env ?? {})
        .map(([k, v]) => `export ${k}=${shq(v)}`)
        .join("; ");
      const script = `${nonInteractiveShellPrefix()}${exports ? exports + "; " : ""}cd ${handle.rootDir} 2>/dev/null; ${command}`;
      const signal = execOpts?.signal;
      if (!signal) return execRaw(handle.id, script, timeoutSec);
      const killUid = randomUUID();
      const fireKill = () => {
        execRaw(handle.id, killScript(killUid), 15).catch(swallowAs("blaxel-sandbox: kill in-flight exec", undefined));
      };
      if (signal.aborted) fireKill();
      const onAbort = () => fireKill();
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        return await execRaw(handle.id, killableScript(script, killUid), timeoutSec);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },

    async writeFileBytes(handle, relPath, data): Promise<void> {
      await writeAbsBytes(handle.id, posixJoin(handle.rootDir, relPath), data);
    },
    async writeFile(handle, relPath, data): Promise<void> {
      await sandbox.writeFileBytes(handle, relPath, Buffer.from(data, "utf8"));
    },
    async readFileBytes(handle, relPath): Promise<Uint8Array | null> {
      return readAbsBytes(handle.id, posixJoin(handle.rootDir, relPath));
    },
    async readFile(handle, relPath): Promise<string | null> {
      const bytes = await sandbox.readFileBytes(handle, relPath);
      return bytes === null ? null : Buffer.from(bytes).toString("utf8");
    },

    backupComputer: execBackup.backupComputer,

    async teardown(handle, tdOpts?: TeardownOptions): Promise<void> {
      if (handle.scratch) {
        const key = scratchKeyByName.get(handle.id);
        return provisionQueue(key ? `scratch:${key}` : handle.id, async () => {
          const remaining = (activeScratch.get(handle.id) ?? 1) - 1;
          if (remaining > 0) {
            activeScratch.set(handle.id, remaining);
            return;
          }
          activeScratch.delete(handle.id);
          ensured.delete(handle.id);
          instances.delete(handle.id);
          if (tdOpts?.destroy) await client.delete(handle.id);
          else await client.delete(handle.id).catch(swallowAs("blaxel-sandbox: scratch delete", undefined));
        });
      }
      if (!tdOpts?.destroy) return;
      ensured.delete(handle.id);
      instances.delete(handle.id);
      await client.delete(handle.id).catch((e) => {
        const scope = scopeByName.get(handle.id);
        opts.onError?.({
          category: "sandbox_teardown",
          code: "blaxel_sandbox_delete_failed",
          message: errMessage(e),
          ...(scope ? { scopeLabel: scope } : {}),
        });
      });
    },
  };

  return sandbox;
}
