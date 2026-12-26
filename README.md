# hachimi-dsh

独立工程：将 Hachimi 原生 **Janus HTTP/2 gRPC (`gem`)** 通道接入 **DSH `0.3.0-rc.4` ACP** 协议层，供 **Orca** 作为统一 ACP 后端调用，并支持在同一会话中于 `hachimi/*`（Gemini 4 Ultra Janus）与 DSH 原生模型（如 `deepseek-account/deepseek-flash`、`deepseek-account/deepseek-v4-pro`）之间无缝往返切换。

- 仅接入原生 Janus `gem` 通道，**不包含**任何 `gemini-web` / 浏览器中继 / Wayfern 运行时代码。
- 支持独立 **RFC 8252 S256 PKCE** 登录与多账号热切换（零 orangeFinger / Playwright 依赖），支持 `http-connect` 与 `socks5` 两种 fail-closed 锁出口模式。
- **不修改**全局 `@deepseek-ai/dsh@0.3.0-rc.4` 源码、不自动修改 `~/.dsh/*` 或 Orca 配置。
- 运行环境：Node `>= 24`（原生 TypeScript type-stripping，无需额外编译步骤）。

---

## 架构概览

```text
Orca (ACP Client)
   │  stdio NDJSON JSON-RPC 2.0
   ▼
packages/dsh-hachimi/index.mjs   (Cordis 插件，保留 dsh-acp inject/Config，零侵入包裹 dsh-acp.apply)
   ├── catalog.mjs             ctx.llm.registerAdapter(['hachimi'], ...)
   │                           暴露 neon / carbon / helium / auto、image 模态与 reasoning_effort (thought_level)
   ├── router.mjs              双向 JSON-RPC 流状态机（非阻塞 pump，支持权限回调、取消、/hachimi-quota、/hachimi-account）
   │     ├── route === 'hachimi' ──▶ packages/gem-runtime (Janus HTTP/2 gRPC + 17 项本地工具 + Scotty 上传)
   │     │      ├── permissions.mjs   高危本地工具/写盘/非只读 MCP 执行前强制走 ACP session/request_permission
   │     │      ├── session.mjs       0600 原子 JSON 持久化（acpSessionId <-> gemConvId/req/resp/model/effort）
   │     │      ├── events.mjs        多模态入参 (image/resource_link) 与流式文本/思考/Diff/WebSearch 映射
   │     │      └── quota.mjs         /hachimi-quota 与 /hachimi-account（零 Gemini 对话轮次消耗）
   │     └── route !== 'hachimi' ──▶ 透传至原生 dsh-acp / DSH 默认 Agent Loop
   └── dsh-deps.mjs            动态定位已安装的 DSH 0.3.0-rc.4 模块目录
```

### 关键设计约束与安全边界

1. **权限门禁（Fail-Closed）**：`packages/dsh-hachimi/permissions.mjs` 通过 `LocalToolRuntime` 的 `beforeToolExecute` 钩子在执行前拦截所有非只读工具（`run_command`、`run_python`、`write_to_file`、`replace_file_content`、`multi_replace_file_content`、非只读 MCP 及未知工具）。未显式预授权时一律通过 ACP `session/request_permission` 请求审批；拒绝、取消或无审批通道时直接返回取消态 `ToolResponse`，绝不静默放行。
2. **完整保留 Janus 原生语义**：`packages/gem-runtime/gem/gem-client.ts` 与 `gem-runner.ts` 保留 `AbortGeneration` / `pendingAbort` / `abortedCallIds`、ResQue 双向 rollover、Scotty 多模态上传，以及 fail-closed 锁出口代理（`guard-bridge` + `guard-network`）。
3. **跨进程会话恢复**：`session/load` 自动兼容转换为 DSH `0.3.0-rc.4` 的 `session/resume`，并与 `~/.dsh/state/hachimi-sessions/<sessionId>.json`（`0600` 原子写盘）合并恢复 `gemConvId`、`lastReqId`、`lastRespId`、`model`、`effort`、`cwd`。
4. **原生 `thought_level` 支持**：`catalog.mjs` 为 `neon` / `carbon` / `helium` 声明 `reasoning.efforts`（`high` / `medium` / `low`），`auto` 模式自动隐藏思考档位。

---

## 目录结构

```text
hachimi-dsh/
├── .gitignore
├── package.json
├── README.md
├── config/
│   ├── cordis.patch.yml                 # 供合并到 ~/.dsh/profiles/acp/cordis.patch.yml 的补丁片段
│   ├── gem-oauth-client.example.json    # OAuth2 客户端配置模板（纯占位符）
│   └── guard.example.json               # 锁出口配置模板（含 http-connect 与 socks5 示例，纯占位符）
├── packages/
│   ├── gem-runtime/                     # 独立化 Janus gem 运行时（PKCE 登录、锁出口、HTTP/2 gRPC、本地工具）
│   │   ├── index.ts
│   │   ├── config.ts
│   │   ├── guard-manifest.ts / guard-egress-config.ts / guard-config.ts / guard-bridge.ts / guard-network.ts
│   │   └── gem/                         # 12 对核心 .ts/.mjs 模块
│   ├── dsh-hachimi/                     # DSH ACP Cordis 插件（兼容 npm/pnpm 全局 DSH 与 DeepSeek Harness 桌面版 app.asar）
│   │   ├── index.mjs / dsh-deps.mjs / catalog.mjs / permissions.mjs
│   │   └── session.mjs / events.mjs / quota.mjs / router.mjs
│   └── orca-hachimi-quota/              # Orca 侧边栏面板 & 状态栏额度插件（local.hachimi-quota）
│       ├── orca-plugin.json / tsconfig.json / README.md
│       └── src/                         # worker.ts / panel.tsx / protocol.ts / tests / check
└── tests/
    ├── unit/                            # permissions / session / events / router 单元测试
    ├── gem-runtime/                     # PKCE / active-account / CLI / gem-ts / extensions / regression 离线测试
    └── integration/
        └── dsh-acp.test.mjs             # 基于真实 DSH 0.3.0-rc.4（隔离临时 HOME/DSH_HOME）的 ACP 集成测试
```

---

## 准备 `HACHIMI_ROOT` 与锁出口配置

`gem-runtime` 默认解析顺序：`显式参数 root` > `process.env.HACHIMI_ROOT` > `~/.hachimi`。

1. 初始化运行时目录（权限务必 `0700`）：
   ```bash
   export HACHIMI_ROOT="${HACHIMI_ROOT:-$HOME/.hachimi}"
   mkdir -p "$HACHIMI_ROOT/private/gem-homes" "$HACHIMI_ROOT/state" "$HACHIMI_ROOT/logs"
   chmod 700 "$HACHIMI_ROOT/private" "$HACHIMI_ROOT/private/gem-homes"
   ```
2. 复制模板并填入真实私密配置（权限务必 `chmod 600`，切勿提交至 Git）：
   ```bash
   cp config/gem-oauth-client.example.json "$HACHIMI_ROOT/private/gem-oauth-client.json"
   cp config/guard.example.json "$HACHIMI_ROOT/private/guard.json"
   chmod 600 "$HACHIMI_ROOT/private/gem-oauth-client.json" "$HACHIMI_ROOT/private/guard.json"
   ```
   - `guard.json` 支持 `transport: "http-connect"`（例如本机/内网无鉴权 HTTP CONNECT 隧道，如 `host`/`port`/`expectedIp` 均为字面量 IPv4）与 `transport: "socks5"`（需 `username`/`password`），也可在 `exits` 中配置多个出口。

---

## PKCE 登录与多账号管理（`gem auth`）

默认使用独立 **S256 PKCE** 流程（无需 orangeFinger / Playwright），令牌通过锁出口交换并以 `0600` 原子写入 `$HACHIMI_ROOT/private/gem-homes/<email>/auth.json`（重复登录自动保留 `deviceId`、`clientInstanceId` 与已有 `refresh_token`）。

```bash
GEM_CLI="node /path/to/hachimi-dsh/packages/gem-runtime/gem/gem-cli.ts"

# 1. 本机浏览器 PKCE 登录（自动起 127.0.0.1 临时回调监听）
$GEM_CLI auth login --account <your-email> [--egress <your-egress-id>]

# 2. 无浏览器 / 远程 SSH / 锁屏环境：打印授权链接并粘贴重定向 URL 或 bare code
$GEM_CLI auth login --account <your-email> [--egress <your-egress-id>] --no-browser

# （可选）保留旧版 orangeFinger Cookie 导入登录
$GEM_CLI auth login --account <your-email> --legacy-orangefinger --profile <profile-id> [--egress <your-egress-id>]

# 3. 查看账号列表（含 active 标记、egressId、deviceId、过期时间；绝不打印令牌）
$GEM_CLI auth list
$GEM_CLI auth list --with-quota     # 同时拉取实时 5h / 7d 配额

# 4. 切换默认活跃账号（原子写入 $HACHIMI_ROOT/state/active-account.json，0600）
$GEM_CLI auth use <your-email>

# 5. 账号改绑代理出口（校验账号与 guard.json 目标出口存在，保留原令牌/deviceId，0600 原子写入，绝不回显令牌）
$GEM_CLI auth set-egress <your-email> --egress <egress-id> --json

# 6. 安全移除账号（校验路径位于 gem-homes 内；若移除的是活跃账号则同步清理 active-account.json）
$GEM_CLI auth remove <your-email> --yes

# 7. 只读查看跨设备云端会话摘要与已注册设备（走账号锁出口，零 Gemini 对话轮次消耗）
$GEM_CLI sessions [--account <your-email>] [--limit 10] [--max-pages 10] [--no-active-check] [--json]
$GEM_CLI devices [--account <your-email>] [--json]
```

---

## 多账号并发池与独立出口（`gem pool`）

默认保持单账号模式（`mode: "single"`，完全兼容 `active-account.json`）。当需要在多会话 / 多进程场景下提升总并发并自动规避单账号 Janus 15 并发上限时，可启用多账号并发池（默认单账号并发软上限 **14**）：

### 出口校验策略（默认允许共用已配置出口）

在 `pool` 模式下，默认保持 fail-closed 代理校验，但**默认允许多个账号共用同一出口**（`requireIndependentEgress: false`）：
1. 每个启用的账号必须具备有效 `auth.json` 且显式绑定了 `$HACHIMI_ROOT/private/guard.json` 中存在的有效 `egressId`（严禁无代理裸连）；
2. 当多个已勾选账号共用同一 `egressId` / 代理 `host:port` / `expectedIp` 时，后端与 Orca 插件均默认判定 `eligible` 并正常调度，仅返回非阻断的 `sharedEgressGroups` / `sharedEgressNotice` 提示；
3. 如需恢复严格的一号一独立出口限制，可在 `$HACHIMI_ROOT/state/account-pool.json` 中显式设置 `"requireIndependentEgress": true`（或运行 `gem pool set --require-independent-egress true`），此时共享出口会被严格阻断。

### CLI 管理命令（纯本地操作，零网络请求）

```bash
GEM_CLI="node /path/to/hachimi-dsh/packages/gem-runtime/gem/gem-cli.ts"

# 查看当前池模式、各账号实时并发租约 (leases/max)、独立出口健康态、enabledAccounts 白名单与脱敏出口清单
$GEM_CLI pool status
$GEM_CLI pool status --json

# 查看 guard.json 中已配置的脱敏出口元数据（绝不输出代理用户名/密码/密钥）
$GEM_CLI egress list --json

# 探测代理出口真实 IP（不改写 guard.json）或探测并原子新增/更新 guard.json（0600，保留既有出口与凭据；探测失败拒绝写入）
$GEM_CLI egress probe --type http-connect --host <ipv4> --port <port> --json
$GEM_CLI egress upsert --id <egress-id> --type http-connect --host <ipv4> --port <port> [--region US] [--tz America/Los_Angeles] --json

# 配置全局或单账号并发软上限（1–15，默认 14）、启用/禁用账号，或一键清除冷却态
$GEM_CLI pool set --max-concurrent 14 --require-independent-egress false --json
$GEM_CLI pool set <account-a@example.com> --max 14 --enabled true
$GEM_CLI pool set <account-b@example.com> --max 14 --enabled true
$GEM_CLI pool clear-cooldown [<account-a@example.com>] --json

# 配置/清空多选并发池白名单 enabledAccounts（默认允许共用已配置出口；可按需加 --require-independent-egress true 启用严格独立出口校验）
$GEM_CLI pool set --accounts <account-a@example.com>,<account-b@example.com> --json
$GEM_CLI pool set --clear-accounts --json
$GEM_CLI pool set --require-independent-egress false --json

# 开启 / 关闭并发池（原子 0600 写入 $HACHIMI_ROOT/state/account-pool.json）
$GEM_CLI pool enable --accounts <account-a@example.com>,<account-b@example.com> --json
$GEM_CLI pool disable --json
```

### 调度与租约机制

- **跨进程目录式租约账本**：运行中的轮次在 `$HACHIMI_ROOT/state/leases/<account>/<pid>-<turnId>.json`（目录 `0700`、文件 `0600`）写入心跳租约，长轮次每 30 秒续期，正常结束 / 取消 / 异常 / 进程退出时立即释放；扫描时自动回收已退出的僵尸 PID（`ESRCH`）与超过 120 秒未续期的过期槽位。
- **会话亲和性与均衡调度**：新会话首次 `session/prompt` 按「过滤 `ineligible` / 冷却中 / 满载 → 最少活跃并发（least-loaded）→ 最近使用最久（LRU）」选号，并将绑定结果持久化到 `~/.dsh/state/hachimi-sessions/<sessionId>.json` 的 `account` 字段；同会话后续轮次与跨进程 `session/load` 严格沿用已绑定账号（除非用户显式执行 `/hachimi-account use <email>`）。
- **首轮自动溢出与短冷却**：仅当新会话尚未建立 `gemConvId`（首轮）且上游返回 Janus 并发上限 / 15 任务限制 / `RESOURCE_EXHAUSTED` / `429` 时，自动写入 60 秒短冷却（`$HACHIMI_ROOT/state/account-cooldowns.json`，`0600`）、释放当前租约并自动切换到池内下一个可用账号；一旦已建立 `gemConvId`，绝不中途换号。

---

## ACP 斜杠命令（零 Gemini 轮次消耗）

在 Orca / DSH ACP 会话中可直接输入以下命令（无论当前模型是 `hachimi/*` 还是 DeepSeek 均可使用，不消耗 Gemini 对话轮次）：

- `/hachimi-quota [--force] [<email>]`：查询 5 小时 / 7 天配额窗口与重置时间。
- `/hachimi-sessions [--account <email>]`：只读查询全设备云端会话总数、跨设备进行中/近 10 分钟活跃数、已注册设备与最新 5 条会话摘要（基于 `RobinService/ListConversations` + `ListConversationTurns` + `GeminiNotifyService/ListDevices`，零对话轮次消耗）。
- `/hachimi-account` 或 `/hachimi-account list`：列出池模式状态、当前活跃账号、当前会话绑定账号、各账号实时 `leases/max`、出口 ID、独立出口健康态、冷却倒计时与令牌过期时间（绝不输出任何 Token/密钥）。
- `/hachimi-account use <email>`：校验账号存在，更新 `$HACHIMI_ROOT/state/active-account.json` 与当前会话账号；**对新轮次与新会话生效，不会中断正在执行的轮次**。

账号解析优先级（`quota.mjs` 与 `router.mjs` 统一遵守）：
1. 显式单轮 / 会话覆盖（如 `/hachimi-quota <email>` 或本会话 `/hachimi-account use <email>`）
2. `<HACHIMI_ROOT>/state/active-account.json`
3. 插件配置 `config.account` / 环境变量 `HACHIMI_ACCOUNT`
4. `<HACHIMI_ROOT>/private/gem-homes/` 下首个已鉴权账号

---

## 启用到 `~/.dsh/profiles/acp/cordis.patch.yml`（需手动执行）

1. 备份现有配置：
   ```bash
   cp ~/.dsh/profiles/acp/cordis.patch.yml ~/.dsh/profiles/acp/cordis.patch.yml.bak
   ```
2. 将 [`config/cordis.patch.yml`](./config/cordis.patch.yml) 中的条目合并到 `~/.dsh/profiles/acp/cordis.patch.yml`，并将 `name:` 指向你的 `packages/dsh-hachimi/index.mjs` 绝对路径。
3. 重启 Orca DSH ACP 会话即可在模型列表中选择 `hachimi/*`（`neon` / `carbon` / `helium` / `auto`）与 DSH 原生模型往返切换。

---

## Orca 额度插件（`packages/orca-hachimi-quota`，v0.5.0）

单仓内置 Orca 插件 `local.hachimi-quota`（侧边栏面板 + 状态栏），用于查看账号 5h/7d 额度、纯本地并发池状态及按需查询的云端跨设备会话/设备摘要，并整合日常 CLI 管理能力：
- **多设备低频防风控刷新**：
  - 默认自动刷新间隔升级为 **30 分钟**（可选 `15m / 30m / 60m` 或 `0 = 仅手动刷新`，旧默认 `5m` 平滑迁移至 `30m`）并带 **±20% 随机抖动**；
  - **轻重彻底分离**：后台定时轮询仅调用极轻量 `gem quota`（余额），**绝不后台轮询** `sessions`/`devices`，跨设备会话与设备改为纯按需手动点击查询（仅查选定 1 个账号）；
  - **多设备自适应降频**：按最近一次按需查询持久化近 24h 活跃设备数，2 台自动降频 `×1.5`（约 45m）、≥3 台降频 `×2.0`（约 60m，上限 90m）；
  - **多号串行错峰 + 429 指数退避 + 重启防抖**：多选池严格串行拉取且账号间随机错峰 `1.5–3s`；遇 `429` / `RESOURCE_EXHAUSTED` 立即停止批次并指数退避（45m / 60m / 90m）；冷启动秒回本地缓存，若距上次成功刷新不足 `effectiveInterval * 0.5` 自动跳过立即网络请求；每张额度卡片支持**「单独刷新」**。
- **面板内完整 CLI 管理体验（四个按需折叠抽屉，默认折叠）**：
  - 顶部模式切换（单选 / 多选并发池，默认允许共用出口）、刷新状态与 `cordis.patch.yml` 硬编码**「备份并注释硬编码」**一键修复；
  - 紧凑账号管理列表支持**改绑出口**（`gem auth set-egress`）、**重登/续期**（预填邮箱与出口打开 PKCE 登录）与带内联二次确认的**移除账号**（`gem auth remove --yes`）；
  - 四个折叠抽屉覆盖：1）跨设备会话与设备（按需查询）；2）S256 PKCE 登录（浏览器回调与 `--no-browser`）；3）代理出口管理（`guard.json` 脱敏清单与探测并保存）；4）并发与刷新设置（刷新间隔、1–15 并发上限、一键清冷却与严格独立出口开关）。
- **零新增权限**：状态栏 `tooltip: ""`，权限保持 `trusted-worker` + `storage:own` + `settings:own`。

`packages/orca-hachimi-quota/src/worker.ts` 优先通过 monorepo 相对路径定位同仓 `packages/gem-runtime/gem/gem-cli.ts`，找不到时依次回退到插件设置 `gemCliPath` 与 `~/Documents/workspace/hachimi-dsh/packages/gem-runtime/gem/gem-cli.ts`，克隆单仓后在 macOS / Windows / Linux 均可开箱运行。

```bash
cd packages/orca-hachimi-quota

# 校验清单、运行单测与面板检查
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json

# 本地安装到 Orca（按提示核对权限指纹后审批）
orca plugin install "$(pwd)" --json
```

---

## 测试与仓库卫生

```bash
npm run check
npm test
```

- `npm run test:unit`：`dsh-hachimi` 单元测试（`permissions`、`session`、`events`、`router`、`/hachimi-account`、账号解析优先级）
- `npm run test:gem`：`gem-runtime` 离线单测（含 PKCE 回调 / `--no-browser` / `state` 校验、`active-account.json`、`gem auth list/use/remove`、proto/tools/skills/memory/MCP 回归）
- `npm run test:acp`：基于真实 DSH `0.3.0-rc.4` 的隔离临时 `HOME`/`DSH_HOME` 端到端 ACP 集成测试

### 仓库卫生约定

- `.gitignore` 默认忽略 `node_modules/`、`private/`、`state/`、`logs/`、`auth.json`、`guard.json`、`gem-oauth-client.json`、`.env*`、`*.pem`、`*.key`、`*.bak*`、`*.log` 与 `cordis.patch.yml.local`。
- 所有真实凭据与出口配置仅保存在仓库外部的 `~/.hachimi/private/`（`0700`/`0600`），仓库内 `config/*.example.json` 仅保留纯占位符，禁止提交任何真实邮箱、内网/出口 IP、API Key、OAuth Secret 或 Token。

## Windows 原生兼容说明

- 本项目核心协议栈与插件已支持原生 Windows（以及 WSL2）：
  - `guard-config.ts`：在 `win32` 上跳过 POSIX `0600` 模式位检查（请通过 NTFS ACL 确保 `guard.json` 仅当前用户可读）。
  - `gem-tools.ts` / `gem-runner.ts` / `gem-mcp.ts` / `guard-network.ts`：`win32` 下命令与 Stop hook 使用 `powershell.exe -NoProfile -NonInteractive -Command`，环境变量使用 `;` 分隔，进程树回收改用 `taskkill /PID <pid> /T /F`。
  - `gem-client.ts`：仅在 `darwin` 上调用 `/usr/sbin/scutil`，其他平台直接使用 `os.hostname()`（协议层仍上报 `JanusMacOS` 指纹）。
  - `dsh-deps.mjs`：优先从当前入口 `process.argv[1]` 向上探测 `node_modules`（完整兼容 Windows/macOS **DeepSeek Harness 桌面版** `resources/app.asar/dsh/node_modules` 与带空格路径），并保留 `where dsh` / `%APPDATA%\npm\node_modules\@deepseek-ai\dsh\node_modules` 等全局 DSH 回退逻辑。
- 原生 Windows 部署时，请确保已安装 **Node 24**、**DSH `0.3.0-rc.4`** 与本地可用代理；`Gemini.app` 本身无需安装。
