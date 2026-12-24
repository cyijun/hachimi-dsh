# Janus 额度（`local.hachimi-quota`）

Orca 侧边栏面板与状态栏插件：展示 Gemini Janus（`hachimi-dsh`）当前选中账号的 5 小时 / 7 天额度、多账号并发池模式与纯本地实时并发数（如 `本机并发 3/14`、独立出口健康态、冷却倒计时），以及当前选中账号的云端跨设备在途任务数、总会话数与已注册设备清单；支持在面板内一键切换账号，并且**仅定时轮询当前选中账号**（绝不对未选中账号发起任何网络额度/会话/设备请求）。

## 工作方式

- 数据源：调用本机 `hachimi-dsh/packages/gem-runtime/gem/gem-cli.ts`（零 Gemini 对话轮次消耗，不读取/展示任何令牌）。
  - 账号列表：`gem auth list`（纯本地读取，不带 `--with-quota`）
  - 并发池与本地并发占用：`gem pool status --json`（纯本地扫描 `state/leases`、`state/account-pool.json`、`state/account-cooldowns.json` 与 `private/guard.json`，**零网络请求**）
  - 额度查询：`gem quota --account <selectedAccount> --json`（**仅当前选中账号**）
  - 云端跨设备会话与设备摘要：`gem sessions --account <selectedAccount> --limit 5 --max-pages 10 --json` 与 `gem devices --account <selectedAccount> --json`（**仅当前选中账号**，带独立超时与失败降级，失败时不影响原有额度显示）
  - 切换账号：`gem auth use <email>`（同步更新 `$HACHIMI_ROOT/state/active-account.json`）
- 面板展示：
  - 顶部徽章区分当前模式：**单账号** / **并发池**
  - 当前选中账号卡片展示：**本机并发**（如 `本机并发 3/14`）、**云端在途任务数**、**近 10m 活跃数**、**云端总会话数**、**已注册设备数与设备名列表**，以及 5h / 7d 额度进度条
  - 账号列表展示各账号纯本地实时并发占用、独立出口异常告警与冷却倒计时
- 状态栏：点击立即刷新当前选中账号额度，仅显示精简额度且无悬停说明气泡（`tooltip: ""`）。
- 权限：保持最小权限（`trusted-worker` + `storage:own` + `settings:own`），无新增 capabilities。
- 设置项（Orca Settings → Janus 额度）：`pollIntervalMinutes`（默认 5 分钟）、`gemCliPath`、`hachimiRoot`。

## 验证命令

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
```
