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
│   └── dsh-hachimi/                     # DSH 0.3.0-rc.4 ACP Cordis 插件
│       ├── index.mjs / dsh-deps.mjs / catalog.mjs / permissions.mjs
│       └── session.mjs / events.mjs / quota.mjs / router.mjs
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

# 5. 安全移除账号（校验路径位于 gem-homes 内；若移除的是活跃账号则同步清理 active-account.json）
$GEM_CLI auth remove <your-email> --yes
```

---

## ACP 斜杠命令（零 Gemini 轮次消耗）

在 Orca / DSH ACP 会话中可直接输入以下命令（无论当前模型是 `hachimi/*` 还是 DeepSeek 均可使用，不消耗 Gemini 对话轮次）：

- `/hachimi-quota [--force] [<email>]`：查询 5 小时 / 7 天配额窗口与重置时间。
- `/hachimi-account` 或 `/hachimi-account list`：列出已登录账号、当前活跃账号、出口 ID 与令牌过期时间（绝不输出任何 Token/密钥）。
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
  - `dsh-deps.mjs`：`win32` 下改用 `where dsh` 并补充探测 `%APPDATA%\npm\node_modules\@deepseek-ai\dsh\node_modules` 与 Node 安装目录。
- 原生 Windows 部署时，请确保已安装 **Node 24**、**DSH `0.3.0-rc.4`** 与本地可用代理；`Gemini.app` 本身无需安装。
