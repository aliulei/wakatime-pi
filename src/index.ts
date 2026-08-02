/**
 * wakatime-pi — omp → wakatime/wakapi AI 活动上报插件
 *
 * 背景：claude-code-wakatime 是 Claude Code 专属插件（hooks.json 机制），
 * omp 不执行其 hooks，且 wakatime-cli --sync-ai-activity 只解析
 * ~/.claude/projects 与 ~/.pi/agent/sessions 的转录日志，不认 omp 的
 * ~/.omp/agent/sessions。本扩展在 omp 运行时内直接采集会话 usage，
 * 通过 wakatime-cli --extra-heartbeats 发送 AI 心跳（category=ai coding）。
 *
 * 依赖：wakatime-cli（~/.wakatime/ 或 PATH）。未安装时插件会从 GitHub releases
 * 自动下载对应平台二进制（Windows 用系统自带 tar 解压，无需额外依赖）。
 * 卸载：omp plugin uninstall wakatime-pi
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STATE_FILE = path.join(os.homedir(), ".wakatime", "omp-synced.json");
const LOG_FILE = path.join(os.homedir(), ".wakatime", "omp-extension.log");
const PLUGIN_UA = "omp/1.0 omp-wakatime/0.1.0";
const GITHUB_DOWNLOAD_URL = "https://github.com/wakatime/wakatime-cli/releases/latest/download";

function log(msg: string) {
  try {
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* ignore */
  }
}

/** 平台对应的 CLI 基础名（无扩展名），如 wakatime-cli-windows-amd64（GitHub release zip 命名）。 */
function cliOsArch(): string {
  const osname =
    process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "x64" ? "amd64" : process.arch.includes("32") ? "386" : process.arch;
  return `wakatime-cli-${osname}-${arch}`;
}

/** 落位文件名（Windows 带 .exe）。 */
function cliBinaryName(): string {
  return cliOsArch() + (process.platform === "win32" ? ".exe" : "");
}

function findOnPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    try {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function cliPath(): string | null {
  // 1) ~/.wakatime 下按平台命名安装的 CLI（Windows 上也接受无扩展名 PE 文件）
  const names =
    process.platform === "win32"
      ? [cliBinaryName(), "wakatime-cli.exe", "wakatime-cli"]
      : [cliBinaryName(), "wakatime-cli"];
  for (const name of names) {
    const p = path.join(os.homedir(), ".wakatime", name);
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  // 2) PATH 中的全局 wakatime-cli
  return findOnPath(process.platform === "win32" ? "wakatime-cli.exe" : "wakatime-cli");
}

/**
 * 解压 zip，按平台尝试多个工具：
 * - Windows：系统自带 bsdtar 绝对路径（PATH 里 Git 的 GNU tar 不认 zip）
 * - POSIX：unzip → python3 -m zipfile（无 unzip 的最小系统）→ tar（仅 bsdtar 系有效）
 */
function extractZip(zipFile: string, destDir: string): boolean {
  const attempts: Array<[string, string[]]> =
    process.platform === "win32"
      ? [["C:\\Windows\\System32\\tar.exe", ["-xf", zipFile, "-C", destDir]]]
      : [
          ["unzip", ["-o", zipFile, "-d", destDir]],
          ["python3", ["-m", "zipfile", "-e", zipFile, destDir]],
          ["tar", ["-xf", zipFile, "-C", destDir]],
        ];
  for (const [tool, args] of attempts) {
    try {
      const res = spawnSync(tool, args, { stdio: "ignore", windowsHide: true, timeout: 120_000 });
      if (res.status === 0) return true;
    } catch {
      /* try next tool */
    }
  }
  return false;
}

/** 从 GitHub releases 下载并安装 wakatime-cli 到 ~/.wakatime/。 */
async function downloadCli(): Promise<string | null> {
  const url = `${GITHUB_DOWNLOAD_URL}/${cliOsArch()}.zip`;
  const zipFile = path.join(os.homedir(), ".wakatime", `wakatime-cli-${Date.now()}.zip`);
  log(`wakatime-cli not found; downloading ${url}`);
  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": "github.com/wakatime/wakatime-pi" },
    });
    if (!resp.ok) {
      log(`cli download failed: HTTP ${resp.status}`);
      return null;
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    fs.writeFileSync(zipFile, buf);
    if (!extractZip(zipFile, path.join(os.homedir(), ".wakatime"))) {
      log("cli zip extraction failed");
      try {
        fs.unlinkSync(zipFile);
      } catch {
        /* ignore */
      }
      return null;
    }
    fs.unlinkSync(zipFile);
    const cli = path.join(os.homedir(), ".wakatime", cliBinaryName());
    if (!fs.existsSync(cli)) {
      log(`expected cli missing after extract: ${cli}`);
      return null;
    }
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(cli, 0o755);
      } catch {
        /* ignore */
      }
    }
    log(`installed wakatime-cli to ${cli}`);
    return cli;
  } catch (e) {
    log(`cli download error: ${String(e)}`);
    try {
      fs.unlinkSync(zipFile);
    } catch {
      /* ignore */
    }
    return null;
  }
}

/** 确保 wakatime-cli 可用：已有则返回，缺失则自动下载。 */
async function ensureCli(): Promise<string | null> {
  const existing = cliPath();
  if (existing) return existing;
  return downloadCli();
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
  // 全新环境下 ~/.wakatime 可能不存在；日志/状态/CLI 下载都写这里
  try {
    fs.mkdirSync(path.join(os.homedir(), ".wakatime"), { recursive: true });
  } catch {
    /* ignore */
  }
  if (typeof pi.setLabel === "function") pi.setLabel("WakaTime AI Sync");

  pi.on("turn_end", async (_event, ctx) => {
    try {
      const cli = await ensureCli();
      if (!cli) {
        log("wakatime-cli unavailable (not installed and auto-download failed); skip");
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
