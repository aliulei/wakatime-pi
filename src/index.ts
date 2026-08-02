/**
 * wakatime-pi — omp → wakatime/wakapi AI 活动上报插件
 *
 * 背景：claude-code-wakatime 是 Claude Code 专属插件（hooks.json 机制），
 * omp 不执行其 hooks，且 wakatime-cli --sync-ai-activity 只解析
 * ~/.claude/projects 与 ~/.pi/agent/sessions 的转录日志，不认 omp 的
 * ~/.omp/agent/sessions。本扩展在 omp 运行时内直接采集会话 usage，
 * 通过 wakatime-cli --extra-heartbeats 发送 AI 心跳（category=ai coding）。
 *
 * 依赖：wakatime-cli 已安装于 ~/.wakatime/（~/.wakatime.cfg 配置 api_url/api_key）。
 * 卸载：omp plugin uninstall wakatime-pi
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STATE_FILE = path.join(os.homedir(), ".wakatime", "omp-synced.json");
const LOG_FILE = path.join(os.homedir(), ".wakatime", "omp-extension.log");
const PLUGIN_UA = "omp/1.0 omp-wakatime/0.1.0";

function log(msg: string) {
  try {
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* ignore */
  }
}

function cliPath(): string | null {
  const names =
    process.platform === "win32"
      ? ["wakatime-cli-windows-amd64.exe", "wakatime-cli.exe"]
      : ["wakatime-cli"];
  for (const name of names) {
    const p = path.join(os.homedir(), ".wakatime", name);
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function loadSynced(): Set<string> {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (raw === null || typeof raw !== "object" || !("syncedIds" in raw)) return new Set();
    const ids: unknown = raw.syncedIds;
    if (!Array.isArray(ids)) return new Set();
    return new Set(ids.filter((id): id is string => typeof id === "string"));
  } catch {
    return new Set();
  }
}

function saveSynced(ids: Set<string>) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ syncedIds: [...ids] }));
  } catch (e) {
    log(`saveSynced failed: ${String(e)}`);
  }
}

/**
 * 调用 wakatime-cli 并把 JSON 心跳写入其 stdin。
 * 注意：不能使用 child_process.execFile 的 input 选项——Windows 下 stdin 不会正确
 * EOF，CLI 读 --extra-heartbeats 时会永久挂起；必须 spawn 后显式 write + end。
 */
function runCli(cli: string, args: string[], input: string): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const child = spawn(cli, args, { windowsHide: true });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const timer = setTimeout(() => {
    child.kill();
    reject(new Error(`wakatime-cli timed out; output: ${output.slice(0, 500)}`));
  }, 60_000);
  child.on("error", (e) => {
    clearTimeout(timer);
    reject(e);
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (code === 0) {
      resolve();
    } else {
      reject(new Error(`wakatime-cli exited ${code}; output: ${output.slice(0, 500)}`));
    }
  });
  child.stdin.write(input);
  child.stdin.end();
  return promise;
}

interface UsageLike {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

interface EntryLike {
  type: string;
  id: string;
  timestamp?: string;
  message?: {
    role?: string;
    usage?: UsageLike;
  };
}

/** 遍历会话分支，收集尚未同步过的 assistant 消息 usage。 */
function collectHeartbeats(
  entries: EntryLike[],
  synced: Set<string>,
  cwd: string,
  sessionLabel: string,
): { heartbeats: Record<string, unknown>[]; newIds: string[] } {
  const heartbeats: Record<string, unknown>[] = [];
  const newIds: string[] = [];

  for (const entry of entries) {
    if (entry.type !== "message" || synced.has(entry.id)) continue;
    const msg = entry.message;
    if (!msg || msg.role !== "assistant" || !msg.usage) continue;

    const input = (msg.usage.input ?? 0) + (msg.usage.cacheRead ?? 0);
    const output = msg.usage.output ?? 0;
    if (input <= 0 && output <= 0) continue;

    const ts = entry.timestamp ? Date.parse(entry.timestamp) : Date.now();
    if (!Number.isFinite(ts)) continue;

    heartbeats.push({
      entity: sessionLabel,
      type: "app",
      category: "ai coding",
      time: ts / 1000,
      project: path.basename(cwd) || "unknown",
      ai_input_tokens: input,
      ai_output_tokens: output,
    });
    newIds.push(entry.id);
  }

  return { heartbeats, newIds };
}

/** 从 omp 运行时提供的 ctx 中提取会话分支（结构由 session.md 文档约定）。 */
function getBranch(ctx: unknown): EntryLike[] {
  if (ctx === null || typeof ctx !== "object" || !("sessionManager" in ctx)) return [];
  const sm: unknown = ctx.sessionManager;
  if (sm === null || typeof sm !== "object" || !("getBranch" in sm)) return [];
  if (typeof sm.getBranch !== "function") return [];
  const branch: unknown = sm.getBranch();
  if (!Array.isArray(branch)) return [];
  return branch.filter(
    (entry): entry is EntryLike =>
      entry !== null &&
      typeof entry === "object" &&
      "type" in entry &&
      typeof entry.type === "string" &&
      "id" in entry &&
      typeof entry.id === "string",
  );
}

/** 会话标签：OMP <sessionId>，风格与 wakatime-cli 的 appHeartbeatEntity 一致。 */
function sessionLabelFrom(ctx: unknown): string {
  if (ctx === null || typeof ctx !== "object" || !("sessionManager" in ctx)) return "OMP";
  const sm: unknown = ctx.sessionManager;
  if (sm === null || typeof sm !== "object" || !("getSessionFile" in sm)) return "OMP";
  if (typeof sm.getSessionFile !== "function") return "OMP";
  try {
    const file: unknown = sm.getSessionFile();
    if (typeof file !== "string" || !file) return "OMP";
    const base = path.basename(file, path.extname(file));
    const idPart = base.split("_").pop();
    return idPart ? `OMP ${idPart}` : "OMP";
  } catch {
    return "OMP";
  }
}

export default function wakatimeSync(pi: {
  on(event: string, handler: (event: unknown, ctx: unknown) => void | Promise<void>): void;
  setLabel?(label: string): void;
}) {
  if (typeof pi.setLabel === "function") pi.setLabel("WakaTime AI Sync");

  pi.on("turn_end", async (_event, ctx) => {
    try {
      const cli = cliPath();
      if (!cli) {
        log("wakatime-cli not found under ~/.wakatime; skip");
        return;
      }

      const cwd =
        ctx !== null &&
        typeof ctx === "object" &&
        "cwd" in ctx &&
        typeof ctx.cwd === "string"
          ? ctx.cwd
          : process.cwd();

      const entries = getBranch(ctx);
      if (entries.length === 0) return;

      const synced = loadSynced();
      const sessionLabel = sessionLabelFrom(ctx);
      const { heartbeats, newIds } = collectHeartbeats(entries, synced, cwd, sessionLabel);
      if (heartbeats.length === 0) return;

      // --entity 是 CLI 要求的主参数；extra-heartbeats 附带发送 AI 心跳
      await runCli(
        cli,
        [
          "--entity",
          sessionLabel,
          "--entity-type",
          "app",
          "--extra-heartbeats",
          "--plugin",
          PLUGIN_UA,
          "--project-folder",
          cwd,
        ],
        JSON.stringify(heartbeats),
      );

      // 退出码 0 即成功；失败时 wakatime-cli 会自动进入离线队列待补传
      for (const id of newIds) synced.add(id);
      saveSynced(synced);
      const inputSum = heartbeats.reduce((s, h) => s + ((h.ai_input_tokens as number) ?? 0), 0);
      const outputSum = heartbeats.reduce((s, h) => s + ((h.ai_output_tokens as number) ?? 0), 0);
      log(`sent ${heartbeats.length} ai heartbeat(s) (input=${inputSum}, output=${outputSum})`);
    } catch (e) {
      log(`turn_end handler error: ${String(e)}`);
    }
  });
}
