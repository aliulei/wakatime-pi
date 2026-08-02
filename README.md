# wakatime-pi

omp → WakaTime / Wakapi 的 AI 活动上报插件。监听 `turn_end` 事件，从会话 usage 中采集 token 消耗，通过 `wakatime-cli --extra-heartbeats` 发送 AI 心跳（`category=ai coding`），把 omp 的编码时间与 token 用量记录进 WakaTime 时间线。

## 背景

- [claude-code-wakatime](https://github.com/wakatime/claude-code-wakatime) 是 Claude Code 专属插件（依赖 `hooks.json`），omp 不执行其 hooks。
- `wakatime-cli --sync-ai-activity` 只解析 `~/.claude/projects` 与 `~/.pi/agent/sessions` 的转录日志，不认 omp 的 `~/.omp/agent/sessions`。

因此本插件直接在 omp 运行时内采集会话数据，绕开转录日志解析。

## 工作原理

```mermaid
flowchart LR
    A[turn_end 事件] --> B[读取会话分支 sessionManager.getBranch]
    B --> C[筛选未同步的 assistant 消息 usage]
    C --> D[wakatime-cli --extra-heartbeats 发送 AI 心跳]
    D --> E[记录消息 ID 到 omp-synced.json]
    D --> F[失败时由 wakatime-cli 离线队列补传]
```

每次 `turn_end`：

1. 确保 `wakatime-cli` 可用——`~/.wakatime/` 或 PATH 中查找，缺失则从 GitHub releases 自动下载对应平台二进制。
2. 遍历会话分支，收集**尚未同步过**的 assistant 消息 usage。
3. 以 JSON 心跳写入 `wakatime-cli` 的 stdin 上报，心跳包含：

   | 字段 | 来源 |
   |---|---|
   | `entity` | `OMP <sessionId>`（由会话文件名推导，与 wakatime-cli 的 appHeartbeatEntity 风格一致） |
   | `category` | `ai coding` |
   | `project` | 会话 cwd 的 basename |
   | `ai_input_tokens` | `input + cacheRead` |
   | `ai_output_tokens` | `output` |

4. 上报成功后将消息 ID 记入 `~/.wakatime/omp-synced.json`，避免重复计数；CLI 失败时由 wakatime-cli 自身的离线队列待补传。

## 安装

```bash
omp plugin install <本仓库路径>
```

需要 Node.js 18+（依赖全局 `fetch`）。wakatime-cli 缺省时插件会在首次运行时自动下载（Windows 使用系统自带 `tar.exe` 解压，无需额外依赖）。

WakaTime 认证走 wakatime-cli 标准配置：

```ini
# ~/.wakatime.cfg
api_key = <你的 WakaTime API Key>
# 自建 Wakapi 时额外配置：
# api_url = https://wakapi.example.com/api
```

## 文件位置

| 路径 | 用途 |
|---|---|
| `~/.wakatime/omp-extension.log` | 插件运行日志（下载失败、上报统计等） |
| `~/.wakatime/omp-synced.json` | 已同步的消息 ID 集合（去重状态） |
| `~/.wakatime/wakatime-cli*` | 自动下载安装的 CLI |

## 卸载

```bash
omp plugin uninstall wakatime-pi
```

## 已知限制

- 只上报 `turn_end` 时能读到的 assistant 消息 usage；中断的会话中未触发的消息不会补报。
- 项目名取会话 cwd 的 basename，同一目录下的多会话会合并到同一项目。

## License

BSD-3-Clause
