# 码龙·六合工具（Malong LiuHe）

**LLM-Native 代码操作工具链** — 为无手、无眼、无记忆的 LLM 重新发明代码操作。

[English](README.md) | **简体中文** | [官方文档](https://wulun811.github.io/LiuHe) | [GitHub](https://github.com/wulun811/LiuHe)

[![wulun811/LiuHe MCP server](https://glama.ai/mcp/servers/wulun811/LiuHe/badges/score.svg)](https://glama.ai/mcp/servers/wulun811/LiuHe)
![tests](https://img.shields.io/badge/tests-166%20files%20%C2%B7%200%20failed-brightgreen)
![tools](https://img.shields.io/badge/tools-44%20classic%20%2F%2013%20graph%20%2F%2018%20diagnostic-blue)
![languages](https://img.shields.io/badge/parsers-10%20languages-brightgreen)
![read](https://img.shields.io/badge/read%20P95-1ms-brightgreen)
![write](https://img.shields.io/badge/write%20P95-7ms-blue)
![memory](https://img.shields.io/badge/512MB%20limit-RSS%20134MB-brightgreen)
![concurrency](https://img.shields.io/badge/128%20concurrent%20requests-zero%20OOM-brightgreen)
![throughput](https://img.shields.io/badge/throughput-588%20calls%2Fs-blue)
![token](https://img.shields.io/badge/token%20est%20(fixed--path)-65%25-blue)
![license](https://img.shields.io/badge/license-MIT-blue)
![version](https://img.shields.io/badge/version-0.7.5-blue)
![commits](https://img.shields.io/github/commit-count/wulun811/LiuHe)

**码龙·六合工具** 是一套**为 LLM 而非人类设计**的代码操作工具链，包含两个组件：

- **`malong/`** — MCP 工具集，**默认档即「六合线」**（13 个工具：`code_task → code_read → code_patch / code_batch → code_check → code_control`，内建任务态、证据与结构化 `next_action` 交还）；经典全量（44）与分析器档（18）各只需一行 env——`MALONG_INTERFACE=classic` / `MALONG_INTERFACE=diagnostic`。目录覆盖符号读写、索引、影响分析、引用追踪、调用图、死代码检测、代码审查、安全扫描、批量编辑事务、测试编排、管线验证等，通过 MCP（JSON-RPC over stdio）服务提供给 LLM。自 0.5.24 起默认档即六合线；classic 仍为全量目录。
- **`malong-parse/`** — Rust 解析服务：基于 tree-sitter 的 10 语言符号提取引擎（JavaScript/TypeScript/TSX/Python/Go/Rust/C/C++/Java/Bash），通过 Unix Socket 与工具集通信，LRU 树缓存 + 批量并行提取。

## 核心理念

传统工具（git、sed、IDE）假设使用者有手、有眼、有记忆；LLM 三者皆无。码龙·六合围绕这三点重新设计：

| 缺失 | 设计后果 |
|------|---------|
| **无手** | 操作必须原子化、可撤销、可重试（`edit_transaction` 事务 + rollback + undo journal） |
| **无眼** | 输出必须结构化、自解释（JSON 直接消费，错误带 `suggestion`/`next_action`） |
| **无记忆** | 每次调用自包含（带 `workspace_dir`），版本锚定乐观并发（`read_symbol` → `write_symbol(base_version)` 冲突状态机） |

## 性能数据（实测）

| 指标 | 数值 | 说明 |
|------|------|------|
| 小文件 read P95 | **1ms** | 50 次实测，预热后 |
| 小文件 write P95 | **7ms** | 30 次实测，含写后同步重抽 |
| repo_map | **98ms** | 从几十秒优化至 98ms（SQLite 索引 + Rust 解析） |
| 内存 | **RSS 134MB / 26%** | docker `--memory=512m` 真 cgroup 限制下 |
| 并发 | **128 并发 / 256 在途请求零 OOM** | 32 路读写混合打同一热点文件零撕裂，DB `integrity_check` PASS |
| 吞吐 | **~588 call/s** | 单线程封顶，为真实 LLM 需求的 60–600 倍 |
| token 估算（固定路径） | **↓65.3%** | 脚本 `measure-trail.js`：旧六步链 6 调用 → 新原语 3 调用，7673 → 2662 chars/4 估算。**仅固定编辑路径，非宿主对照、非 agentic 对话结果。** |
| 调用次数（固定路径） | **↓50.0%** | 旧六步 6 次 → 新原语 3 次（同一脚本化路径） |
| 工具描述压缩 | **44 个经典工具 ≈ 1.33k tokens** | 分级：核心保持 / 低频 ≤70 字符 / 冗长 ≤230 字符；详情走 next_step 衔接提示 |
| 默认档目录税（每轮随上下文重发） | **13 工具 = 16.5 KB ≈ 4.86k tokens** | 描述 2.0 KB（≈0.60k）+ inputSchema 14.5 KB（≈4.26k）——schema 占 88%，要降目录税得砍参数面，不是砍文案 |
| 索引吞吐 | **538 文件 / 7s** | 缩 scope reindex 实测 |
| dry_run 一致性 | **47/47** | 三语言 golden hash 对比 100% 一致 |
| 并发写同符号 | **16/16** | 恰好一胜一冲突，无静默覆盖 |

## 多语言支持

| 语言 | 符号提取 | 引用提取 |
|------|:---:|:---:|
| JavaScript / TypeScript / TSX / JSX / MTS / CTS | ✓ | ✓ |
| Python | ✓ | ✓ |
| Go | ✓ | ✓ |
| Rust（impl 块 / trait / enum 语义） | ✓ | ✓ |
| C / C++（含头文件） | ✓ | ✓ |
| Java | ✓ | ✓ |
| Bash | ✓ | ✓ |

## 工具概览

| 类别 | 工具 |
|------|------|
| **六合线**（graph + stateful——推荐日常入口） | `code_task`（定位 + 规划）→ `code_read`（材料 + `read_ref`）→ `code_patch` / `code_batch` / `code_maintain`（事务化写）→ `code_check`（落证据）→ `code_control`（status / resume / expand / reopen / job）；另含 `code_status`、`code_query`、`code_audit`、`code_worktree`、`invoke_capability`、`edit_transaction`——共 13 个，env 门控开启 |
| **I/O 原语** | `read_symbol`（符号读 + 版本）、`write_symbol` / `write_symbols`（安全写，冲突状态机 + 原子写 + undo） |
| **索引与搜索** | `reindex`、`symbol_search`、`code_search`（自然语言意图搜索）、`repo_map`（98ms 级文件地图） |
| **分析** | `impact_analysis`（影响面 + 风险）、`call_chain`、`references`、`dep_graph`、`inspect`（大纲+引用+调用链三合一）、`trace_symbol`（常量追踪 + 硬编码副本） |
| **编辑** | `edit_batch`、`edit_transaction`（原子事务 + rollback + 跨会话锁 + dry_run 预览 + create）、`edit_collision_guard`（写冲突检测）、`sandbox_validate`（写前验证）、`diff_facts`（符号变更 + 测试同步）、`rename_symbol`（跨文件原子重命名）、`git_worktree`（隔离分支 + 验证 + 合并） |
| **质量守门** | `code_review`、`security_review`（正则安全模式）、`code_quality`（5 维探针）、`style_sniffer`、`guard_patterns`、`naming_consistency`、`exception_guard`、`config_drift`、`dependency_gatekeeper`、`fix_imports`、`sweep_dead_code`、`mock_sync`——全部纯正则/AST、零 LLM 调用、可复现 |
| **工程辅助** | `test_bridge`（run/suggest/discover）、`find_tests`、`verify_pipeline`（lint/test/typecheck 阶段）、`debug_runner`（错误分析）、`patch_parser`（SEARCH/REPLACE）、`tsc_check`、`spec_gen`、`active_todos` |
| **系统** | `health`、`gc`、`feedback` |

> **长测试套件必须走后台。** MCP 请求有 120s 硬上限、前台阶段实际只给 110s —— 跑几分钟的套件会被判 `failed`，但那是**请求预算截断，不是代码缺陷**。改走后台 job：`code_check` 带 `run: true, async: true`（600s 上限），再用 `code_control(action="job")` 轮询。

## 架构

```
┌─────────────────────────┐     ┌──────────────────────────────┐
│  LLM 客户端（MCP）       │     │  malong-parse（Rust daemon） │
│  malong/ 13 六和线       │◄───►│  tree-sitter 10 语言解析      │
│  （+44/18 门控）         │     │  LRU 树缓存 50MB / 批量并行   │
│  Unix Socket 客户端       │     │  catch_unwind 崩溃恢复        │
└─────────────────────────┘     └──────────────────────────────┘
```

- 解析全部由 Rust 服务承担（Node.js 侧零 tree-sitter 绑定）
- 索引为 SQLite（WAL 模式 + 多进程安全），按 workspace 隔离
- 树缓存 LRU（50MB / 5min TTL），批量提取 50 文件/批
- daemon 多会话安全：熔断 + 探活门禁 + 跨会话协调重启（O_EXCL 锁），一个会话的慢请求不连累其他会话

## 自我进化（self-hosting）

30+ 轮「码龙查码龙」：工具集审查并修复**自身**代码，累计修复数十处真实 bug 且全部带测试锁定——包括目录 scope 过滤失效、注册形态死代码误报、常量追踪读取点丢失、SQL 参数化治理等。测试盲区即 bug 潜伏区，每一轮审查都伴随断言增长（现 166 个 JS 测试文件，全链 0 失败）。最新一轮（r5）：跨文件引用解析改为 import 图驱动——`path.join` 类成员调用不再误绑同名本地符号（本仓实测清零 216 条假绑定），跨语言（Python↔JS）链接被语言族过滤阻断，别名经 import 图精确解析（JS 侧新增 ESM specifier 采集）——由 `test-crossfile-resolve`（14 断言，先红后绿）锁定；DSH 桥接 spawn 时注入 `MALONG_STATE_DIR`，由 `test-dsh-bridge` 锁定。

## 扫描边界（承认局限，边界内承诺必做）

本工具集是确定性扫描器：只做正则形态匹配与引用图检查，**不覆盖控制流、数据流、跨模块语义**。0 命中 ≠ 没问题，高分 ≠ 健康。

- `security_review` 承诺扫描：注入（eval/Function-ctor、exec/spawn 字符串拼接、模板 `${}`、`$()` 命令替换、SQL 拼接）、XSS、硬编码密钥、CORS *、时序/不安全比较、dotenv。**不扫**：SSRF、XXE、反序列化、认证/授权逻辑、业务逻辑漏洞、控制流缺陷。
- `sweep_dead_code` 承诺引用面：import 图 + 固定文件类型文本兜底（.sh/.json/.md 等）；CLI 字符串引用视为活（宁可漏报不可误删）。**不扫**：动态/反射调用。
- 承诺：边界内问题必修，已覆盖形态测试锁定防回归；新规则必须属于已承诺类别。

## 快速开始

### 标准安装（默认——推荐）

`npm ci` 会安装 `better-sqlite3`（完整版 SQLite 后端），这是默认推荐路径：

```bash
# 1) 获取解析服务——从 releases/ 下载预编译二进制，或自己编译：
cd malong-parse && cargo build --release && cp target/release/malong-parse ~/.local/bin
malong-parse &                                   # 启动 daemon（Unix socket）

# 2) 安装工具集（npm ci 装 better-sqlite3 完整版）
cd ../malong && npm ci

# 3) 注册 MCP 服务（opencode / Claude Desktop 等任何 MCP 客户端通用）
#    opencode（项目根 opencode.json；Windows 路径用双反斜杠，Linux/macOS 用正斜杠）：
#    {
#      "mcp": {                                    # opencode V2 原生：servers 分组（V1 旧版为 mcp.<名> 直挂）
#        "servers": {
#          "malong": {
#            "type": "local",
#            "command": ["node", "--max-old-space-size=512", "N:\\repo\\liuhe\\malong\\mcp-server.js", "--workspace", "N:\\repo\\liuhe"],
#            # 0.5.24 起默认即六合线（13 个工具）；这段已可选——只用 classic 44 则删掉本行
#            "environment": { "MALONG_INTERFACE": "graph", "MALONG_ENTRY_STATE": "1" }
#          }
#        }
#      }
#    }
#    Claude Desktop（Windows 实测：%APPDATA%\Claude\claude_desktop_config.json）：
#    {
#      "mcpServers": {
#        "malong": { "command": "node", "args": ["/path/to/malong/mcp-server.js"], "env": { "MALONG_INTERFACE": "graph", "MALONG_ENTRY_STATE": "1" } }
#      }
#    }

# 4) 让 LLM 问一句："search for the symbol 'handle' in my workspace"

#    DeepSeek Harness（dsh web）——自动跟随会话工作区（额外便利，可选）：
#    在 dsh 宿主机上执行一次（Linux/macOS）：
#      方式一（npm 一行安装，含完整后端与平台二进制）：
#        dsh plugin --profile web add @jieai/dsh-malong-bridge
#        pkill -f "dsh web"; dsh web --port 3456 --host 0.0.0.0 --trusted-host <局域网IP>
#      方式二（脚本安装，指向本仓库副本）：
#        bash malong/dsh/install-dsh.sh         # 幂等；自动备份并修改 ~/.dsh/profiles/web/cordis.patch.yml
#    桥层默认只暴露六合线（13 个工具：code_task/code_read/code_patch/...）为 malong__*，并自动用当前对话的工作区填充 workspace_dir
#    （无需每次指定路径；显式传路径仍优先）。完整指南（含索引规则）：malong/dsh/DSH-INTEGRATION.md
#    故障排查：若所有 malong__* 调用都卡到超时 = 桥的 mcp-server 子进程已死。
#    桥现在会自动重拉（指数退避，挂起调用立即失败并提示 restarting）；仍失败则
#    重启 dsh web：kill <dsh web pid> && dsh web --port 3456 ...
```

> **SQL 后端说明**：默认使用 `better-sqlite3` 完整版。若 `npm install` 失败（离线 / 无编译工具链 / Node < 20），服务自动降级为仓库内置的 **sql.js WASM 沙盒后端**（`malong/vendor/`，零依赖、无需网络）——启动日志会提示当前后端与升级命令。两后端数据文件完全兼容（都是 SQLite 格式）。

### 零构建部署（降级路径：沙盒 / 离线环境）

适用于 **Node ≥ 20 且无法 npm 安装**的环境（不能 `npm ci`、不能原生编译）——全部从仓库文件直接运行（**Linux / Windows**，预编译二进制为 linux-x86_64 / windows-x86_64）。此路径下 SQLite 为 sql.js 沙盒后端（降级版）：

```bash
# 0) 克隆后进入工具集目录：
git clone <repo-url> liuhe && cd liuhe/malong

# 1) 解析 daemon——用 releases/ 里的预编译二进制（无需 cargo）：
mkdir -p ~/.local/bin
tar -xzf ../releases/malong-liuhe-0.7.5-linux-x86_64.tar.gz
cp malong-parse/target/release/malong-parse ~/.local/bin
malong-parse &                                   # 启动 daemon（socket: /tmp/malong-parse-$UID.sock）

# 2) 直接跑工具集——零 npm 安装：
node --max-old-space-size=4096 mcp-server.js --workspace /path/to/project
# better-sqlite3 不可用时自动降级仓库内置 SQLite（sql.js WASM）

# 3) 自检（可选，30 秒）：
node tests/test-db-adapter.js   # 22 断言：sql.js 后端 + 持久化
node tests/test-mcp-server.js   # 37 断言：MCP stdio + daemon 往返
```

> **Windows 用户：** 用 GitHub Releases 的 `malong-liuhe-0.7.5-windows-x86_64.tar.gz`（内附 `malong-parse.exe`），解压后放到 PATH 即可；MCP 服务启动时会自动拉起 daemon，无需手动执行 `malong-parse &` 这一步。上面的 `mkdir -p`/`tar -xzf` 为 Unix 语法，Windows 用解压工具或 `tar -xzf`（Win10+ 自带）均可。

> 注意：daemon 未启动时，依赖解析的工具（符号提取等）会降级；SQLite 系工具（repo-map / code-index / health-check）不受影响。

- 内置组件声明见 `THIRD_PARTY_NOTICES.md`。

LLM 收到的真实输出：

```json
{
  "results": [
    { "name": "handle", "type": "function", "start_line": 6, "end_line": 12, "file": "app.js" },
    { "name": "handle_login", "type": "function", "start_line": 5, "end_line": 9, "file": "src/auth.py" }
  ],
  "count": 2,
  "next_step": "Before modifying found symbols, check blast radius: impact_analysis(...)"
}
```

### 构建 Rust 解析服务

```bash
cd malong-parse
cargo build --release
cp target/release/malong-parse ~/.local/bin/   # 或加入 PATH
malong-parse &                                   # 启动 daemon（Unix socket: /tmp/malong-parse-$(id -u).sock）
```

Linux x86_64 预编译二进制已随仓库提交在
[`releases/`](releases/)（附 `.sha256` 校验）——不想编译可以直接下载。

**平台说明：** Linux/macOS 走 Unix socket；**Windows** 上 daemon 监听 TCP `127.0.0.1:31001`（可用 `MALONG_PORT` 覆盖）——MCP 服务启动时会自动探测并拉起 `malong-parse.exe`，无需手动启动；单独使用 parse-client API（非 MCP 场景）时仍需手动启动。Unix socket 路径可用 `MALONG_SOCKET` 覆盖。

**daemon 生命周期**（malong-parse 0.3.40+）：启动器（`mcp-server.js` / `parse-client.js`）只负责按需拉起，从不负责杀——退不退由 daemon 自己定。

| daemon | 默认 | 何时退出 |
| --- | --- | --- |
| 默认 socket（未设 `MALONG_SOCKET`） | 每用户一个共享的常驻服务，行为不变 | 收到 `SIGTERM`，或 socket 路径被删 / 被顶替 |
| 私有 socket（设了 `MALONG_SOCKET`——测试、按会话隔离的沙箱） | 随用随退 | 最后一个连接断开并持续空闲 `MALONG_PARSE_IDLE_EXIT_SECS`（默认 10s）；或启动它的进程已消失且没有连接在用（Linux：`PR_SET_PDEATHSIG`；macOS 靠空闲超时兜底） |

两种模式下，socket 路径被删或被别的实例顶替时 daemon 都会自退，不可达的孤儿不会比它的 socket 活得更久。同一个 socket 路径恒只有一个实例：启动者先对 `{socket}.lock` 取 `flock`、再试连，发现已有人在服务就自己退出，绝不 unlink 活着的 listener；退出时只删属于自己的 socket / pid 文件。`health` 的 `parser_identity.daemon.lifecycle` 如实报出 `mode` / `idle_exit_secs` / `active_connections` / `owner_pid` / `owner_dead`。

> 0.3.40 之前 daemon 永不自行退出，每个自带 `MALONG_SOCKET` 的会话都会留下一个常驻进程（宿主侧实测 114 个 / 2816 线程）。想在自定义 socket 上保留常驻 daemon（服务管理器托管、保温缓存），设 `MALONG_PARSE_IDLE_EXIT_SECS=0`。

### 安装工具集

```bash
cd malong
npm ci
npm test          # 166 个测试文件全绿（需要 daemon 在跑）
```

### 启动 MCP 服务

```bash
cd malong
node --max-old-space-size=512 mcp-server.js --workspace /path/to/project
```

将 MCP 服务注册到支持 MCP 的 LLM 客户端，工具自动可用。**opencode** 在项目根 `opencode.json` 里注册（`environment` 块**自 0.5.24 起已可选**——默认档就是六合线 13 个工具；要用 classic 44 设 `MALONG_INTERFACE=classic`）：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "malong": {
        "type": "local",
        "command": ["node", "--max-old-space-size=512", "malong/mcp-server.js", "--workspace", "."],
        "environment": { "MALONG_INTERFACE": "graph", "MALONG_ENTRY_STATE": "1" }
      }
    }
  }
}
```

> Windows 提示：命令里 `--workspace` 和 `malong/mcp-server.js` 的相对路径以 opencode 启动目录为基准；如需从其他目录启动，改传绝对路径（`N:\\repo\\liuhe\\malong\\mcp-server.js`，JSON 里反斜杠要双写）。daemon 由 MCP 服务自动拉起，无需手动启动 `malong-parse.exe`。

opencode V2 的配置形状、工具可见性（`codemode`）与排障清单见 [`malong/opencode/OPENCODE-V2.md`](malong/opencode/OPENCODE-V2.md)。

### 配置（环境变量）

全部可选——不设置时用合理默认值。

| 变量 | 默认 | 用途 |
| --- | --- | --- |
| `MALONG_INDEX_BACKEND` | 未设（auto） | 索引库后端。`sqljs` = 强制 WASM 后端（只走普通 fs 读写，不用 WAL/mmap/文件锁；慢一些，是原生 SQLite 报 `disk I/O error` 时的逃生口）；`better-sqlite3` = 强制原生（不可用时报错，不静默降级）。 |
| `MALONG_INDEX_SQLITE_PROFILE` | 未设（auto） | 原生后端的 pragma 档。`compat` = 回滚日志 + 不 mmap + 内存临时表（WAL 在个别卷/杀软环境不可用时的降级）；`auto` = 先 WAL，失败自动降级并告警。 |
| `MALONG_STATE_DIR` | `~/.config/malong` | 0.5.0 起为 MCP 状态根：工作区索引（`workspaces/<hash>/code-index.db`）+ 用量 / 反馈 / 编辑统计。旧 repo 相对 `data/malong-mcp`（经 `--workspace` 播种）首启迁入——隔离子进程 copy→verify→delete，失败 fail-soft 保留源目录；0.3.37 之前的 `~/.config/opencode/` 读取仍回退。 |
| `MALONG_SKIP_STATE_MIGRATION` | 未设 | 设为 `1` 跳过启动时旧状态迁移（应急逃生；旧目录原样不动）。 |
| `MALONG_SOCKET` | `/tmp/malong-parse-$(id -u).sock` | 解析 daemon 的 Unix socket 路径（Linux / macOS）。 |
| `MALONG_PORT` | `31001` | 解析 daemon 的 TCP 端口（Windows）。 |
| `MALONG_PARSE_BIN` | npm 平台包 / `~/.local/bin` | 客户端自动拉起 daemon 时用的二进制。解析顺序：本 env → `@jieai/malong-parse-<os>-<arch>` npm 平台包（`@jieai/dsh-malong-bridge` 的 optionalDependencies 按平台自动拉取）→ `~/.local/bin/malong-parse` → `malong-parse/target/release`（开发树）。 |
| `MALONG_PARSE_IDLE_EXIT_SECS` | 私有 socket 为 `10`，默认 socket 为 `0` | 最后一个客户端断开后 daemon 还保留多少秒。`0` = 常驻（0.3.40 之前的行为）。显式设置对默认 socket 和自定义 socket 都生效。需要 malong-parse 0.3.40+，旧二进制忽略。 |
| `MALONG_PARSE_MODE` | rust-service | 解析传输方式。仅支持 `rust-service`（`builtin` / `shadow` 会被拒绝）。 |
| `MALONG_WS_GC_DAYS` | `14` | 工作区索引缓存闲置多少天后由 `health cleanup` 清理；`0` 禁用。 |
| `MALONG_INTERFACE` | `graph` | 工具档位。默认（未设）= **六合线**（13 个工具：`code_task`/`code_read`/`code_status`/`code_query` + 8 个状态化入口 + `edit_transaction`）；`classic` = 经典全量 44；`diagnostic` = 18（六合线 + 5 个分析器）。 |
| `MALONG_ENTRY_STATE` | 默认开 | 状态层（S1–S5 任务状态机 + ADR-018 `invoke_capability`）默认放行；设为 `0` 则退回只读 5 工具档。 |
| `MALONG_PYTHON` | 未设 | Python 测试（`test_bridge` / `verify_pipeline`）的显式解释器；优先于自动探测到的项目 venv（项目根旁的 `.venv`/`venv`/`env`）。 |

### 索引库故障排查（`index_failed` / `reindex threw: disk I/O error`）

`workspaces/<hash>/code-index.db` 写不进去时，所有依赖索引的工具都会失败。Windows 的 SQLite VFS 会把写/删除/加锁失败统一报成 `disk I/O error`——单看这句话无法定位，先跑体检（在 malong 包根目录）：

```bash
node index-doctor.mjs --workspace <项目目录>
```

它会打印：后端与 SQLite 版本、状态目录/索引目录/库路径、`code-index.db`/`-wal`/`-shm` 的状态、目录可写探针（带 errno）、分阶段操作（open / journal_mode / integrity_check / 事务写）的扩展错误码，以及结论与建议。

常见处置：

- **目录不可写 / ACL / 杀软受控文件夹**：按体检输出的路径修权限，或把 `MALONG_STATE_DIR` 指到一个确定可写的位置。
- **原生 SQLite 的文件 I/O 不可用**（WAL/mmap/共享内存受限）：先试 `MALONG_INDEX_SQLITE_PROFILE=compat`；不行再退 `MALONG_INDEX_BACKEND=sqljs`（WASM 后端，只走普通 fs 读写，慢一些但能建索引）。
- **兼容档是自动选的**（库旁的标记文件 `code-index.db.sqlite-profile`）：该工作区按 `journal=DELETE` / `mmap=0` / `temp=MEMORY` 打开，之后的会话不再反复试 WAL。主机/卷/杀软问题修好后，先关掉同一工作区的其它 malong 会话，跑 `node index-doctor.mjs --workspace <项目目录> --reset-profile`，再 `reindex` 才会重新尝试 WAL；`--repair` 重建新库时标记也会一并作废。
- **`Index DB busy (reconcile)`**：同一工作区的另一个 malong 会话正在写这个索引库（通常是在 reindex）。开库会按 1.2s / 1.2s / 3s 三轮短等重试，仍拿不到写锁才报这个错——等对方的 reindex 跑完再重试即可，不要删库。
- **库确实损坏**（`SQLITE_NOTADB` / `integrity_check` 失败）：`node index-doctor.mjs --workspace <项目目录> --repair`（把 `code-index.db` 与 `-wal`/`-shm`/`-journal` 整体搬成 `.corrupt-<ts>*`，全有或全无），然后重新 `reindex`。
- **另一个会话还开着同一个库**：先关掉其它 malong 会话再重试（重建时搬不动伴生文件会显式中止，不会留下半搬现场）。

新版本的错误信息本身会带上 `stage=…; db=…; code=SQLITE_…; files=…; dir_writable=…`，可直接把这句话贴进工单。

### 抑制 security 误报

`security_review` 刻意保守，良性模式（用作缓存键的哈希、CLI 入口里的 `process.exit`）也可能触发。提供两种**显式、可审计**的抑制机制——二者都绝不自动抑制注入类规则。

**行级**——在行尾加 `malong-ignore` 抑制该行全部 findings，或 `malong-ignore[eval,exec-cmd]` 仅抑制指定规则（鼓励在 `:` 后写 reason）：

```js
const id = crypto.createHash('md5').update(p).digest('hex') // malong-ignore: 缓存目录名，非安全用途
```

**配置**——在 `.ai-patterns.json`（`guard_patterns` 读的同一个文件）加 `securityIgnore` 数组。每条目接受 `files`（`*` / `**` 通配）和/或 `rules`；省略其一即匹配全部：

```json
{ "securityIgnore": [ { "files": ["**/mcp-server.js"], "rules": ["process-exit"] } ] }
```

被抑制的 finding 不计入评分，但会计入 summary 的 `suppressed` 字段，绝不静默吞掉。注入类规则（eval / exec / SQL / spawn）只能被你亲自写的显式标记或配置条目抑制——绝无启发式自动抑制。

### Journal 自动清理

每次安全写（`write_symbol` / `write_symbols` / `edit_batch`）都会在 `.malong/journal/` 留一份 undo journal。终态事务（`committed` / `rolled_back` / `abandoned` / `failed`）超过 TTL（默认 **24h**，可配置）会被自动清扫——每 workspace 每小时最多实扫一次，节流到几乎零开销。在途（`created` / `staged`）与 `needs_review`（检测到外部改动、待人工核对）的 journal **永不**自动删。这里只动工具自己的回滚备份——绝不碰你的源文件。

### 长命令与进程生命周期

`code_check` / `verify_pipeline` / `run_test` 等执行类工具通过一个小监督进程拉起项目命令（Unix）。MCP 进程无论因何消失——会话结束、宿主重启、OOM kill——命令的整个进程组都会随之终止（SIGTERM，3s 后 SIGKILL），`npm test` / `pytest` / `docker` 不会变成无主进程继续烧 CPU。监督进程自己被杀时，还活着的服务端会立即收掉该组；服务端也没了呢？下一个 malong 进程启动时会清扫遗留的无主组（Linux；核对 `/proc` 启动时间，pid 被复用也绝不会误杀）。代价是每条命令多一个短命的 `node` 进程（约 0.1–0.2s）。Windows 没有父死信号：超时与服务端优雅退出时会杀进程树，服务端被强杀则无法拦截。

### 在 Claude Code 中使用

已用 Claude Code 2.x 端到端验证。MCP 层是标准 JSON-RPC over stdio，任何 MCP 客户端
（Claude Code / codex / opencode / Claude Desktop…）接入方式完全一致。

**1) 前置**——Node ≥ 20 且解析 daemon 已运行（见上文「零构建部署」或「构建 Rust 解析服务」）。

**2) 安装 Claude Code**

```bash
npm install -g @anthropic-ai/claude-code
```

**3) 为 Claude Code 配置一个 Anthropic 兼容的 provider**

Claude Code 需要一个 LLM 后端。任何 Anthropic 兼容端点都行——设置以下变量
（或用 [`cc-switch`](https://www.npmjs.com/package/@cc-switch/cli) 管理）：

```bash
export ANTHROPIC_BASE_URL="https://your-provider/anthropic"   # 任何 Anthropic 兼容端点
export ANTHROPIC_AUTH_TOKEN="your-api-key"                     # 切勿提交到仓库
export ANTHROPIC_MODEL="your-model"                            # 你的 provider 提供的模型名
```

> 用 [`cc-switch`](https://www.npmjs.com/package/@cc-switch/cli)：`npm i -g @cc-switch/cli`，
> `cc-switch new my-provider`（在 `env` 里填同样的 `ANTHROPIC_*` 键），
> `cc-switch switch my-provider`，再 `eval $(cc-switch export)`。

**4) 注册 MCP 服务**

```bash
claude mcp add liuhe -- node /path/to/malong/mcp-server.js --workspace /path/to/project
claude mcp list        # → "liuhe … ✔ Connected"
```

**5) 使用**——在项目里启动 `claude` 直接提问，或无头模式运行：

```bash
claude -p "用 reindex 给工作空间建索引，再用 symbol_search 找 createDb" \
  --allowedTools "mcp__liuhe__reindex" "mcp__liuhe__symbol_search"
```

工具以 `mcp__liuhe__<工具名>` 暴露（如 `mcp__liuhe__health`、`mcp__liuhe__symbol_search`、
`mcp__liuhe__repo_map`）。每个工作区首次使用前先跑一次 `reindex`（可加 `blocking=true`），
符号搜索 / 影响分析才有索引可查。

### 在 codex 中使用

已用 codex 端到端验证（同样是 JSON-RPC over stdio 的 MCP 层）。

> **版本注意**：新版 codex 强制走 OpenAI *Responses* API（`wire_api = "responses"`）。
> 需用仍支持 `wire_api = "chat"` 且带 MCP 的版本——实测 **0.50.0** 可用：
> `npm install -g @openai/codex@0.50.0`。

**1) 前置**——Node ≥ 20 且解析 daemon 已运行（见上文）。

**2) 配置 `~/.codex/config.toml`**——指向任意 OpenAI 兼容 provider（下例用
[OpenCode Zen](https://opencode.ai)），并注册 MCP 服务：

```toml
model = "deepseek-v4-flash"
model_provider = "opencode-zen"

[model_providers.opencode-zen]
name = "OpenCode Zen"
base_url = "https://opencode.ai/zen/go/v1"   # 任何 OpenAI 兼容端点
wire_api = "chat"
env_key = "OPENCODE_ZEN_API_KEY"             # codex 从该环境变量读 API key

[mcp_servers.liuhe]
command = "node"
args = ["/path/to/malong/mcp-server.js", "--workspace", "/path/to/project"]
```

**3) 运行**——导出 API key 后启动 codex：

```bash
export OPENCODE_ZEN_API_KEY="your-api-key"   # 切勿提交到仓库
codex exec "用 reindex 给工作空间建索引，再用 symbol_search 找 createDb"
```

工具由 `malong-mcp` 服务暴露，前缀随注册名而定——opencode 里是 `malong_<工具名>`（如 `malong_health`），Claude Code 是 `mcp__liuhe__<工具名>`，DSH 桥接是 `malong__<工具名>`。
每个工作区首次使用前先跑一次 `reindex`，符号搜索才有索引可查。

## 测试

- Rust 侧：`cargo test`（97 断言：各语言提取 + 协议帧编解码 + 缓存 LFU + 服务端 dispatch/优先级队列 + batch_extract + 深嵌套守卫 + 握手认证）
- JS 侧：166 个测试文件。`npm test` 跑全链（权威清单见 `package.json` 的 `scripts.test`；含 write-runtime / edit-transaction-ext / verify-pipeline 与 dogfood r12–r30 端到端系列）
- 总计：166 个测试文件（全链 0 失败；另 cargo test 97 断言）
- 一键验证：`./scripts/ci.sh`（自包含：cargo test + npm test + dogfood，复用或自起 daemon）

## 许可证

[MIT](LICENSE)

## 更新日志

完整版本历史见 [CHANGELOG.md](CHANGELOG.md)。
