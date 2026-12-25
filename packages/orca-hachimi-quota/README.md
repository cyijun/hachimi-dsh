# Janus 额度（`local.hachimi-quota` v0.4.4）

Orca 侧边栏面板与状态栏插件：展示 Gemini Janus（`hachimi-dsh`）当前查看账号的 5 小时 / 7 天额度、纯本地实时并发数（如 `本机并发 3/14`、出口健康态、冷却倒计时），以及当前查看账号的云端跨设备在途任务数、总会话数与已注册设备清单；支持面板内发起 S256 PKCE 登录及顶部「单选（单账号）」↔「多选（并发池）」模式切换，并在多选并发池模式下为每个被勾选启用的账号纵向展示完整额度卡片。

## 核心能力（v0.4.4）

- **顶部模式切换与轮询范围**：
  - **单选（单账号）**：点击账号调用 `gem auth use <email>` + `gem pool disable`，切换全局活跃账号；定时轮询（默认 5 分钟）与手动刷新**严格只查询当前选中的 1 个账号**（零额外网络请求），下方展示单张完整额度卡片。
  - **多选（并发池）**：通过清爽的复选框列表维护 `account-pool.json` 的 `enabledAccounts` 白名单（调用 `gem pool enable --accounts ... --json`）；**默认允许多个账号共用同一已配置出口**（仅展示轻量非阻断共用出口提示，仍拦截缺失或未配置于 `guard.json` 的无效出口；仅当用户手动在 `account-pool.json` 中启用 `requireIndependentEgress: true` 时回退为严格独立出口冲突阻断）。
  - **多账号完整额度卡片**：并发池模式下，按最多 2 并发限流拉取所有已勾选启用账号的完整额度，并为每个已勾选账号渲染一张完整额度卡片（含邮箱、出口标签、本机并发槽位、5h/周进度条与重置时间、独立 loading/error 状态）；未勾选账号不轮询且不渲染卡片。点击任意卡片上的「查看跨设备会话」按钮可切换底部「跨设备会话与设备」卡片所查询的单个账号。
  - **硬编码配置提醒**：只读检测 `~/.dsh/profiles/acp/cordis.patch.yml` 的 `dsh-hachimi-acp` 是否硬编码了 `account` / `egressId`，若有则在顶部提示用户注释掉以免覆盖面板切换。
- **面板内发起 S256 PKCE 登录（`登录账号`）**：
  - 从 `guard.json` 读取脱敏出口列表（仅含 `egressId` / IP / 地区等非敏感元数据，绝不返回任何代理密码或凭据）；
  - 支持标准浏览器回调及「无浏览器（手动粘贴回调）」模式，实时展示可复制授权链接（`AUTH_URL`），支持提交回调、主动取消与超时/退出自动清理子进程；登录成功后自动折叠并刷新本地账号列表。
- **数据源与零额外网络调用不变量**：
  - 账号列表：`gem auth list`（纯本地读取）
  - 并发池、本地并发占用与脱敏出口：`gem pool status --json` / `gem egress list --json`（纯本地磁盘扫描，**零网络请求**）
  - 额度与跨设备云端摘要：`gem quota --account <inspectedAccount> --json`、`gem sessions --account <inspectedAccount> --limit 5 --max-pages 10 --json`、`gem devices --account <inspectedAccount> --json`（**仅当前查看的 1 个账号**，会话/设备失败独立降级，不影响额度展示）
- **状态栏与最小权限**：
  - 点击状态栏立即刷新当前查看账号额度，仅显示精简额度且无悬停气泡（`tooltip: ""`）；
  - 保持零新增权限：`execution: "trusted-worker"`、`capabilities: ["storage:own", "settings:own"]`。
- **设置项**（Orca Settings → Janus 额度）：`pollIntervalMinutes`（默认 5 分钟）、`gemCliPath`、`hachimiRoot`。

## 验证命令

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
```
