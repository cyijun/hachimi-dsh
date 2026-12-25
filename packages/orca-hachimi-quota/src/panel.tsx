// Orca components panel for Gemini Janus quota monitoring, pure-local concurrency pool,
// single/multi-account mode switching, and panel-initiated S256 PKCE login.
// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  Code,
  EmptyState,
  Field,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  Toolbar,
  type PanelContext
} from 'orca'
import type {
  AccountPoolInfo,
  AccountQuotaSnapshot,
  AccountQuotaSummary,
  CloudActivitySnapshot,
  ConfiguredEgressInfo,
  LoginFlowStatus,
  PoolMode,
  QuotaState,
  QuotaWindow
} from './protocol'

const quotaState = atom<QuotaState | null>(null)
const panelError = atom<string | null>(null)
const loginFormOpen = atom<boolean>(false)
const loginEmail = atom<string>('')
const loginEgressId = atom<string>('')
const loginNoBrowser = atom<boolean>(false)
const loginCallbackInput = atom<string>('')
const loginSuccessNote = atom<string | null>(null)
const lastSeenLoginStatus = atom<LoginFlowStatus>('idle')

const RESET_TIME_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'Asia/Shanghai'
})

function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return '—'
  if (value > 0 && value < 1) return `${value.toFixed(1)}%`
  return `${Math.round(value)}%`
}

function formatResetAt(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms <= 0 || ms >= 8.64e15) return null
  return RESET_TIME_FORMATTER.format(ms)
}

function formatCooldownSec(ms: number): string {
  return `${Math.max(1, Math.ceil(ms / 1000))}s`
}

function windowTone(win: QuotaWindow | null): 'neutral' | 'warning' | 'danger' {
  if (!win) return 'neutral'
  if (win.usedPercent >= 100) return 'danger'
  if (win.usedPercent >= 85) return 'warning'
  return 'neutral'
}

function concurrencyTone(activeLeases: number, maxConcurrent: number): 'neutral' | 'warning' | 'danger' {
  if (maxConcurrent <= 0) return 'neutral'
  if (activeLeases >= maxConcurrent) return 'danger'
  if (activeLeases >= Math.max(1, maxConcurrent - 2)) return 'warning'
  return 'neutral'
}

function cloudActiveTone(activeCount: number | null, maxConcurrent: number): 'neutral' | 'warning' | 'danger' {
  if (activeCount === null || activeCount <= 0) return 'neutral'
  const cap = maxConcurrent > 0 ? maxConcurrent : 14
  if (activeCount >= cap) return 'danger'
  if (activeCount >= Math.max(1, cap - 2)) return 'warning'
  return 'neutral'
}

function formatDeviceHosts(cloud: CloudActivitySnapshot): string {
  const hosts = cloud.devices.map((d) => d.host).filter(Boolean)
  if (hosts.length === 0) return ''
  const shown = hosts.slice(0, 4).join('、')
  return hosts.length > 4 ? `${shown} 等 ${hosts.length} 台` : shown
}

function formatEgressOptionLabel(e: ConfiguredEgressInfo): string {
  const regionPart = e.region && e.region !== e.egressId ? `/${e.region}` : ''
  return `${e.egressId} · ${e.expectedIp}${regionPart}`
}

function isLoginRunningStatus(status: LoginFlowStatus): boolean {
  return status === 'awaiting_browser' || status === 'awaiting_paste' || status === 'exchanging'
}

function loginStatusText(status: LoginFlowStatus, noBrowser: boolean): string {
  if (status === 'awaiting_browser') return '等待浏览器完成 Google OAuth 授权…'
  if (status === 'awaiting_paste') {
    return noBrowser ? '请复制下方链接到浏览器授权后，粘贴回调 URL 或授权码：' : '等待授权回调…'
  }
  if (status === 'exchanging') return '正在通过锁出口换取令牌…'
  if (status === 'succeeded') return '登录成功，已刷新本地账号列表。'
  if (status === 'error') return '登录未完成，请检查错误提示。'
  return ''
}

function accountDescription(
  egressId: string | null,
  hasRefreshToken: boolean,
  expiresAtMs: number | null,
  poolInfo: AccountPoolInfo | null
): string {
  const parts: string[] = []
  if (egressId) parts.push(`出口 ${egressId}`)
  if (poolInfo) {
    parts.push(`并发 ${poolInfo.activeLeases}/${poolInfo.maxConcurrent}`)
    if (poolInfo.cooldownRemainingMs > 0) {
      parts.push(`冷却 ${formatCooldownSec(poolInfo.cooldownRemainingMs)}`)
    }
  }
  if (!hasRefreshToken) {
    parts.push('无刷新令牌')
  } else if (expiresAtMs !== null && expiresAtMs <= Date.now()) {
    parts.push('Access 已过期')
  } else {
    parts.push('刷新令牌有效')
  }
  return parts.join(' · ')
}

function computeInitialPoolSelection(state: QuotaState): string[] {
  const known = new Set(state.accounts.map((a) => a.account))
  const saved = state.enabledAccounts.filter((a) => known.has(a))
  if (saved.length > 0) return saved

  // Pick eligible accounts with valid configured egresses; only deduplicate shared egresses when strict mode is enabled.
  const ordered = [...state.accounts].sort((a, b) => {
    if (a.account === state.selectedAccount) return -1
    if (b.account === state.selectedAccount) return 1
    return a.account.localeCompare(b.account)
  })
  const egressById = new Map(state.configuredEgresses.map((e) => [e.egressId, e]))
  const picked: string[] = []
  const usedIds = new Set<string>()
  const usedEndpoints = new Set<string>()
  const usedIps = new Set<string>()

  for (const a of ordered) {
    const p = state.pool?.accountsByEmail[a.account] ?? null
    const egId = p?.egressId ?? a.egressId ?? null
    if (!egId) continue
    const cfg = egressById.get(egId) ?? null
    if (state.configuredEgresses.length > 0 && !cfg) continue
    const endpoint = p?.endpoint ?? (cfg ? `${cfg.host}:${cfg.port}` : null)
    const expectedIp = p?.expectedIp ?? cfg?.expectedIp ?? null
    if (state.requireIndependentEgress) {
      if (usedIds.has(egId)) continue
      if (endpoint && usedEndpoints.has(endpoint)) continue
      if (expectedIp && usedIps.has(expectedIp)) continue
    }
    picked.push(a.account)
    usedIds.add(egId)
    if (endpoint) usedEndpoints.add(endpoint)
    if (expectedIp) usedIps.add(expectedIp)
  }

  if (picked.length > 0) return picked
  if (state.selectedAccount) return [state.selectedAccount]
  return state.accounts[0] ? [state.accounts[0].account] : []
}

function applyIncomingState(next: QuotaState): void {
  const prevStatus = read(lastSeenLoginStatus)
  const nextStatus = next.loginFlow.status
  set(quotaState, next)
  set(lastSeenLoginStatus, nextStatus)

  // Seed default egressId when none is selected yet.
  if (!read(loginEgressId) && next.configuredEgresses.length > 0) {
    const def = next.configuredEgresses.find((e) => e.isDefault) ?? next.configuredEgresses[0]
    set(loginEgressId, def.egressId)
  }

  if (nextStatus === 'succeeded' && prevStatus !== 'succeeded') {
    set(loginFormOpen, false)
    set(loginEmail, '')
    set(loginCallbackInput, '')
    set(loginSuccessNote, next.loginFlow.account ? `已完成 ${next.loginFlow.account} 登录` : '已完成账号登录')
  } else if (isLoginRunningStatus(nextStatus)) {
    set(loginFormOpen, true)
    set(loginSuccessNote, null)
  }
}

async function applyRequest(promise: Promise<QuotaState>): Promise<void> {
  set(panelError, null)
  try {
    const next = await promise
    applyIncomingState(next)
  } catch (err) {
    set(panelError, err instanceof Error ? err.message : String(err))
  }
}

async function handleRefresh(): Promise<void> {
  await applyRequest(plugin.request('quota.refresh'))
}

async function handleReloadAccounts(): Promise<void> {
  await applyRequest(plugin.request('account.reload'))
}

async function handleSwitchToSingleMode(): Promise<void> {
  const current = read(quotaState)
  if (!current || current.selectionMode === 'single' || current.switchingTo) return
  const target = current.selectedAccount || current.activeAccount || current.accounts[0]?.account
  if (!target) return
  await applyRequest(plugin.request('mode.setSingleAccount', { account: target }))
}

async function handleSwitchToPoolMode(): Promise<void> {
  const current = read(quotaState)
  if (!current || current.selectionMode === 'pool' || current.switchingTo) return
  const initialAccounts = computeInitialPoolSelection(current)
  if (initialAccounts.length === 0) {
    set(panelError, '暂无可加入并发池的账号，请先登录账号并配置独立出口。')
    return
  }
  await applyRequest(plugin.request('mode.setPoolMode', { enabledAccounts: initialAccounts }))
}

async function handleSelectSingleAccount(account: string): Promise<void> {
  const current = read(quotaState)
  if (!current || current.switchingTo) return
  if (current.selectionMode === 'single' && current.selectedAccount === account) return
  await applyRequest(plugin.request('mode.setSingleAccount', { account }))
}

async function handleTogglePoolAccount(account: string, checked: boolean): Promise<void> {
  const current = read(quotaState)
  if (!current || current.switchingTo) return
  const existing = new Set(current.enabledAccounts)
  if (checked) {
    const conflicts = current.egressConflicts[account]
    if (conflicts && conflicts.length > 0) {
      set(panelError, `无法勾选 ${account}：${conflicts.join('；')}`)
      return
    }
    existing.add(account)
  } else {
    if (existing.size <= 1 && existing.has(account)) {
      set(panelError, '并发池至少需保留 1 个账号；如需单账号模式请切换顶部「单选（单账号）」。')
      return
    }
    existing.delete(account)
  }
  await applyRequest(plugin.request('mode.setPoolMode', { enabledAccounts: [...existing] }))
}

async function handleInspectAccount(account: string): Promise<void> {
  const current = read(quotaState)
  if (!current || current.switchingTo || current.selectedAccount === account) return
  await applyRequest(plugin.request('account.inspect', { account }))
}

async function handleStartLogin(): Promise<void> {
  const account = read(loginEmail).trim()
  const egressId = read(loginEgressId).trim()
  const noBrowser = read(loginNoBrowser)
  if (!account) {
    set(panelError, '请输入 Google 账号邮箱')
    return
  }
  if (!egressId) {
    set(panelError, '请选择独立出口（egressId）')
    return
  }
  set(loginSuccessNote, null)
  await applyRequest(plugin.request('login.start', { account, egressId, noBrowser }))
}

async function handleSubmitCallback(): Promise<void> {
  const input = read(loginCallbackInput).trim()
  if (!input) {
    set(panelError, '请粘贴回调 URL 或授权码')
    return
  }
  await applyRequest(plugin.request('login.submitCallback', { input }))
}

async function handleCancelLogin(): Promise<void> {
  set(loginCallbackInput, '')
  await applyRequest(plugin.request('login.cancel'))
}

function resolveWindowFromSummary(
  summary: AccountQuotaSummary | null,
  cached: AccountQuotaSnapshot | null,
  kind: 'fiveHour' | 'sevenDay'
): QuotaWindow | null {
  if (summary?.[kind]) return summary[kind]
  if (cached?.ok && cached[kind]) return cached[kind]
  const used =
    kind === 'fiveHour'
      ? summary?.fiveHourUsedPercent ??
        (summary?.fiveHourRemainingPercent !== null && summary?.fiveHourRemainingPercent !== undefined
          ? Math.round(Math.max(0, 100 - summary.fiveHourRemainingPercent) * 10) / 10
          : null)
      : summary?.sevenDayUsedPercent ??
        (summary?.sevenDayRemainingPercent !== null && summary?.sevenDayRemainingPercent !== undefined
          ? Math.round(Math.max(0, 100 - summary.sevenDayRemainingPercent) * 10) / 10
          : null)
  if (used === null) return null
  return {
    usedPercent: used,
    utilization: used / 100,
    resetsAtMs: kind === 'fiveHour' ? summary?.fiveHourResetsAtMs ?? null : summary?.sevenDayResetsAtMs ?? null,
    remaining: null,
    total: null
  }
}

function PoolAccountQuotaCard(props: {
  account: string
  egressId: string | null
  poolInfo: AccountPoolInfo | null
  defaultMaxConcurrent: number
  requireIndependentEgress: boolean
  summary: AccountQuotaSummary | null
  cached: AccountQuotaSnapshot | null
  isInspected: boolean
  disabledInspect: boolean
  onInspect: () => void
}) {
  const {
    account,
    egressId,
    poolInfo,
    defaultMaxConcurrent,
    requireIndependentEgress,
    summary,
    cached,
    isInspected,
    disabledInspect,
    onInspect
  } = props

  const isLoading = summary?.status === 'loading'
  const isError = summary?.status === 'error'
  const fiveHour = resolveWindowFromSummary(summary, cached, 'fiveHour')
  const sevenDay = resolveWindowFromSummary(summary, cached, 'sevenDay')
  const hasQuota = Boolean(fiveHour || sevenDay)
  const resolvedEgressId = summary?.egressId ?? cached?.egressId ?? poolInfo?.egressId ?? egressId
  const exitIp = summary?.exitIp ?? cached?.exitIp ?? poolInfo?.expectedIp ?? null
  const tierName = summary?.tierName ?? (cached?.ok ? cached.tierName : null) ?? null
  const quotaStatus = summary?.quotaStatus ?? (cached?.ok ? cached.status : null) ?? null
  const updatedAtMs = summary?.updatedAtMs ?? (cached?.ok ? cached.fetchedAtMs : null) ?? null
  const activeLeases = poolInfo?.activeLeases ?? 0
  const maxConcurrent = poolInfo?.maxConcurrent ?? defaultMaxConcurrent

  return (
    <Card
      title={account}
      description={isInspected ? '并发池已启用 · 当前查看跨设备会话' : '并发池已启用'}
    >
      <Stack gap="sm">
        <Row justify="between" align="center" gap="xs" wrap>
          <Row gap="xs" align="center" wrap>
            {tierName ? <Badge tone="accent">{tierName}</Badge> : null}
            <Badge tone={resolvedEgressId ? 'neutral' : 'danger'}>
              {resolvedEgressId ? `${resolvedEgressId}${exitIp ? ` · ${exitIp}` : ''}` : '无出口'}
            </Badge>
            <Badge tone={concurrencyTone(activeLeases, maxConcurrent)}>
              {`本机并发 ${activeLeases}/${maxConcurrent}`}
            </Badge>
            {poolInfo && poolInfo.cooldownRemainingMs > 0 ? (
              <Badge tone="warning">{`冷却 ${formatCooldownSec(poolInfo.cooldownRemainingMs)}`}</Badge>
            ) : null}
            {poolInfo && poolInfo.enabled && !poolInfo.independentEgressOk ? (
              <Badge tone="danger">{requireIndependentEgress ? '独立出口异常' : '出口异常'}</Badge>
            ) : null}
            {quotaStatus ? (
              <Badge tone={quotaStatus === 'allowed' ? 'neutral' : 'danger'}>{quotaStatus}</Badge>
            ) : null}
            {isLoading ? <Spinner label="更新额度中" labelHidden /> : null}
          </Row>
          <Button
            size="xs"
            variant={isInspected ? 'solid' : 'outline'}
            tone={isInspected ? 'accent' : 'neutral'}
            disabled={disabledInspect || isInspected}
            onPress={onInspect}
          >
            {isInspected ? '当前查看会话' : '查看跨设备会话'}
          </Button>
        </Row>

        {isError ? (
          <Callout tone="warning" title="额度拉取失败" icon="warning">
            <Text size="xs">{summary?.error || '查询额度失败'}</Text>
          </Callout>
        ) : null}

        {hasQuota ? (
          <Stack gap="md">
            <WindowMeter title="5 小时窗口" win={fiveHour} />
            <WindowMeter title="7 天窗口" win={sevenDay} />
            {updatedAtMs ? (
              <Text size="xs" muted>
                上次采样：<RelativeTime at={updatedAtMs} />
              </Text>
            ) : null}
          </Stack>
        ) : !isError ? (
          <Box paddingY="xs">
            <Text size="sm" muted>
              {isLoading ? '正在通过锁出口拉取额度…' : '暂无额度快照，点击右上角刷新。'}
            </Text>
          </Box>
        ) : null}
      </Stack>
    </Card>
  )
}

function WindowMeter(props: { title: string; win: QuotaWindow | null }) {
  const { title, win } = props
  if (!win) {
    return (
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Text size="sm" weight="medium">{title}</Text>
          <Text size="xs" muted>暂无数据</Text>
        </Row>
      </Stack>
    )
  }
  const pct = Math.max(0, Math.min(100, win.usedPercent))
  const resetText = formatResetAt(win.resetsAtMs)
  return (
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Text size="sm" weight="medium">{title}</Text>
        <Badge tone={windowTone(win)}>已用 {formatPercent(win.usedPercent)}</Badge>
      </Row>
      <Progress label={title} labelHidden value={pct} />
      <Row justify="between" align="center" wrap>
        <Text size="xs" muted>
          {win.remaining !== null && win.total !== null
            ? `剩余 ${win.remaining} / ${win.total}`
            : `剩余 ${formatPercent(Math.max(0, 100 - win.usedPercent))}`}
        </Text>
        {win.resetsAtMs ? (
          <Text size="xs" muted>
            重置：<RelativeTime at={win.resetsAtMs} />
            {resetText ? `（${resetText}）` : ''}
          </Text>
        ) : null}
      </Row>
    </Stack>
  )
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('quota.updated', (next) => {
      applyIncomingState(next)
    })
  )
  void applyRequest(plugin.request('quota.getState'))
}

export default function Panel() {
  const state = read(quotaState)
  const err = read(panelError)
  const formOpen = read(loginFormOpen)
  const emailVal = read(loginEmail)
  const egressVal = read(loginEgressId)
  const noBrowserVal = read(loginNoBrowser)
  const callbackVal = read(loginCallbackInput)
  const successNote = read(loginSuccessNote)

  if (!state) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>Janus 额度</Heading>
          <Spinner label="加载中" />
        </Row>
        {err ? (
          <Callout tone="danger" title="加载失败" icon="error">
            <Text size="sm">{err}</Text>
          </Callout>
        ) : (
          <Text muted size="sm">正在读取本地账号与额度状态…</Text>
        )}
      </Stack>
    )
  }

  const snap = state.snapshot
  const cloud = state.cloudActivity
  const busy = state.refreshing || Boolean(state.switchingTo)
  const tierLabel = snap?.ok && snap.tierName ? snap.tierName : null
  const displayError = err || state.lastError
  const pool = state.pool
  const selectionMode: PoolMode = state.selectionMode === 'pool' ? 'pool' : 'single'
  const selectedPoolInfo =
    state.selectedAccount && pool ? pool.accountsByEmail[state.selectedAccount] ?? null : null
  const showPoolWarnings = selectionMode === 'pool' && Boolean(pool && pool.warnings.length > 0)
  const selectedMaxConcurrent = selectedPoolInfo?.maxConcurrent ?? pool?.defaultMaxConcurrent ?? 14
  const deviceHostSummary = cloud && cloud.devicesOk ? formatDeviceHosts(cloud) : ''
  const enabledSet = new Set(state.enabledAccounts)

  const loginFlow = state.loginFlow
  const loginRunning = isLoginRunningStatus(loginFlow.status)
  const showLoginCard = formOpen || loginRunning || loginFlow.status === 'error'
  const egressOptions = state.configuredEgresses.map((e) => ({
    value: e.egressId,
    label: formatEgressOptionLabel(e)
  }))

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="sm" align="center" wrap>
          <Heading level={2}>Janus 额度</Heading>
          <Badge tone={selectionMode === 'pool' ? 'accent' : 'neutral'}>
            {selectionMode === 'pool' ? '并发池' : '单账号'}
          </Badge>
          {tierLabel ? <Badge tone="accent">{tierLabel}</Badge> : null}
        </Row>
        <Row gap="xs" align="center">
          {busy ? <Spinner label="更新中" labelHidden /> : null}
          <IconButton
            icon="refresh"
            label="刷新当前账号额度"
            variant="ghost"
            disabled={busy || !state.selectedAccount}
            onPress={() => void handleRefresh()}
          />
        </Row>
      </Row>

      <Toolbar label="账号模式切换" gap="xs">
        <Button
          size="xs"
          variant={selectionMode === 'single' ? 'solid' : 'outline'}
          tone={selectionMode === 'single' ? 'accent' : 'neutral'}
          disabled={Boolean(state.switchingTo) || state.accounts.length === 0}
          onPress={() => void handleSwitchToSingleMode()}
        >
          单选（单账号）
        </Button>
        <Button
          size="xs"
          variant={selectionMode === 'pool' ? 'solid' : 'outline'}
          tone={selectionMode === 'pool' ? 'accent' : 'neutral'}
          disabled={Boolean(state.switchingTo) || state.accounts.length === 0}
          onPress={() => void handleSwitchToPoolMode()}
        >
          多选（并发池）
        </Button>
      </Toolbar>

      {state.cordisHardcodeWarning ? (
        <Callout tone="warning" title="检测到硬编码配置" icon="warning">
          <Text size="xs">{state.cordisHardcodeWarning.message}</Text>
        </Callout>
      ) : null}

      {displayError ? (
        <Callout tone="warning" title="操作提示" icon="warning">
          <Text size="xs">{displayError}</Text>
        </Callout>
      ) : null}

      {successNote ? (
        <Callout tone="success" title="登录完成" icon="check">
          <Text size="xs">{successNote}</Text>
        </Callout>
      ) : null}

      {showPoolWarnings && pool ? (
        <Callout tone="warning" title={state.requireIndependentEgress ? '独立出口校验异常' : '出口配置异常'} icon="warning">
          <Text size="xs">{pool.warnings.join('；')}</Text>
        </Callout>
      ) : null}

      <Stack gap="sm">
        <Row justify="between" align="center" wrap>
          <Row gap="xs" align="center" wrap>
            <Heading level={3}>
              {selectionMode === 'pool' ? '并发池账号' : '账号切换'}
            </Heading>
            {pool && selectionMode === 'pool' ? (
              <Badge tone="neutral">
                {`池并发 ${pool.totalActiveLeases}/${pool.totalCapacity}`}
              </Badge>
            ) : null}
          </Row>
          <Row gap="xs" align="center">
            <Button
              variant={showLoginCard ? 'solid' : 'outline'}
              tone={showLoginCard ? 'accent' : 'neutral'}
              size="xs"
              icon="add"
              disabled={loginRunning}
              onPress={() => {
                set(loginSuccessNote, null)
                set(loginFormOpen, !formOpen)
              }}
            >
              登录账号
            </Button>
            <Button
              variant="ghost"
              size="xs"
              icon="refresh"
              disabled={busy}
              onPress={() => void handleReloadAccounts()}
            >
              重扫
            </Button>
          </Row>
        </Row>

        <Text size="xs" muted>
          {selectionMode === 'pool'
            ? state.requireIndependentEgress
              ? '已为下方每个已勾选账号展示完整额度卡片（严格独立出口）；跨设备会话仅查当前查看账号。'
              : '已为下方每个已勾选账号展示完整额度卡片（支持共用出口）；跨设备会话仅查当前查看账号。'
            : '仅轮询当前选中账号；点击其他账号切换全局活跃账号并仅拉取该账号额度。'}
        </Text>

        {selectionMode === 'pool' && !state.requireIndependentEgress && state.sharedEgressNotice ? (
          <Text size="xs" muted>{`共用出口：${state.sharedEgressNotice}`}</Text>
        ) : null}

        {showLoginCard ? (
          <Card
            title="登录账号（PKCE）"
            description="通过选定独立出口完成 Google OAuth 登录，凭据仅存于本地 0600 文件"
          >
            <Stack gap="sm">
              {state.configuredEgresses.length === 0 ? (
                <Callout tone="warning" title="未检测到已配置出口" icon="warning">
                  <Text size="xs">请先在 ~/.hachimi/private/guard.json 中配置独立出口，再点击「重扫」。</Text>
                </Callout>
              ) : null}

              <Input
                label="Google 账号邮箱"
                placeholder="name@example.com"
                value={emailVal}
                disabled={loginRunning}
                onChange={(v) => set(loginEmail, v)}
              />

              {egressOptions.length > 0 ? (
                <Select
                  label="绑定独立出口（egressId）"
                  placeholder="请选择独立出口"
                  value={egressVal || undefined}
                  options={egressOptions}
                  disabled={loginRunning}
                  onChange={(v) => set(loginEgressId, v)}
                />
              ) : null}

              <Checkbox
                label="无浏览器（手动粘贴回调）"
                checked={noBrowserVal}
                disabled={loginRunning}
                onChange={(c) => set(loginNoBrowser, c)}
              />

              {loginFlow.status === 'error' && loginFlow.error ? (
                <Callout tone="danger" title="登录失败" icon="error">
                  <Text size="xs">{loginFlow.error}</Text>
                </Callout>
              ) : null}

              {loginRunning ? (
                <Stack gap="sm">
                  <Row gap="xs" align="center">
                    <Spinner label="登录进行中" labelHidden />
                    <Text size="xs" weight="medium">
                      {loginStatusText(loginFlow.status, loginFlow.noBrowser)}
                    </Text>
                  </Row>

                  {loginFlow.authUrl ? (
                    <Field label="授权链接（可复制）">
                      <Code block>{loginFlow.authUrl}</Code>
                    </Field>
                  ) : null}

                  {loginFlow.noBrowser && loginFlow.status === 'awaiting_paste' ? (
                    <Stack gap="xs">
                      <Input
                        label="回调 URL 或授权码"
                        placeholder="粘贴 http://127.0.0.1:.../?code=... 或授权码"
                        value={callbackVal}
                        onChange={(v) => set(loginCallbackInput, v)}
                        onSubmit={() => void handleSubmitCallback()}
                      />
                      <Row gap="xs" align="center">
                        <Button
                          variant="solid"
                          tone="accent"
                          size="xs"
                          disabled={!callbackVal.trim()}
                          onPress={() => void handleSubmitCallback()}
                        >
                          提交回调
                        </Button>
                        <Button
                          variant="outline"
                          tone="danger"
                          size="xs"
                          onPress={() => void handleCancelLogin()}
                        >
                          取消
                        </Button>
                      </Row>
                    </Stack>
                  ) : (
                    <Row gap="xs" align="center">
                      <Button
                        variant="outline"
                        tone="danger"
                        size="xs"
                        onPress={() => void handleCancelLogin()}
                      >
                        取消
                      </Button>
                    </Row>
                  )}
                </Stack>
              ) : (
                <Row gap="xs" align="center">
                  <Button
                    variant="solid"
                    tone="accent"
                    size="xs"
                    disabled={!emailVal.trim() || !egressVal.trim() || egressOptions.length === 0}
                    onPress={() => void handleStartLogin()}
                  >
                    发起登录
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    onPress={() => set(loginFormOpen, false)}
                  >
                    收起
                  </Button>
                </Row>
              )}
            </Stack>
          </Card>
        ) : null}

        {state.accounts.length === 0 ? (
          <EmptyState
            icon="agent"
            title="未找到已登录的 Janus 账号"
            description="点击上方「登录账号」完成 PKCE 登录，或在终端登录后点击重新扫描。"
          >
            <Button variant="outline" icon="refresh" onPress={() => void handleReloadAccounts()}>
              重新扫描账号
            </Button>
          </EmptyState>
        ) : selectionMode === 'single' ? (
          <List label="已登录 Janus 账号">
            {state.accounts.map((item) => {
              const isSelected = item.account === state.selectedAccount
              const isSwitchingHere = state.switchingTo === item.account
              const poolInfo = pool ? pool.accountsByEmail[item.account] ?? null : null
              const cached = state.cacheByAccount[item.account]
              const cacheSuffix =
                !isSelected && cached?.ok && cached.fiveHour
                  ? ` · 缓存 5h ${formatPercent(cached.fiveHour.usedPercent)}`
                  : ''
              return (
                <ListItem
                  key={item.account}
                  icon={isSelected ? 'check' : 'agent'}
                  title={item.account}
                  description={`${accountDescription(
                    item.egressId,
                    item.hasRefreshToken,
                    item.expiresAtMs,
                    poolInfo
                  )}${cacheSuffix}`}
                  current={isSelected}
                  disabled={busy || isSelected}
                  onPress={() => void handleSelectSingleAccount(item.account)}
                >
                  {isSwitchingHere ? (
                    <Badge tone="accent">切换中</Badge>
                  ) : poolInfo && poolInfo.cooldownRemainingMs > 0 ? (
                    <Badge tone="warning">{`冷却 ${formatCooldownSec(poolInfo.cooldownRemainingMs)}`}</Badge>
                  ) : isSelected ? (
                    <Badge tone="success">已选中</Badge>
                  ) : (
                    <Badge tone="neutral">切换</Badge>
                  )}
                </ListItem>
              )
            })}
          </List>
        ) : (
          <Stack gap="xs">
            {state.accounts.map((item) => {
              const isChecked = enabledSet.has(item.account)
              const poolInfo = pool ? pool.accountsByEmail[item.account] ?? null : null
              const conflictList = state.egressConflicts[item.account] ?? []
              const poolIneligibleReason =
                poolInfo && poolInfo.enabled && !poolInfo.independentEgressOk
                  ? poolInfo.independentEgressReason || '独立出口异常'
                  : null
              const hasConflict = conflictList.length > 0 || Boolean(poolIneligibleReason)
              const conflictMessage =
                conflictList.length > 0 ? conflictList.join('；') : poolIneligibleReason || ''

              return (
                <Box
                  key={item.account}
                  border={hasConflict ? 'danger' : true}
                  radius="sm"
                  padding="xs"
                  gap="xs"
                >
                  <Row justify="between" align="center" gap="xs" wrap>
                    <Checkbox
                      label={item.account}
                      checked={isChecked}
                      disabled={Boolean(state.switchingTo) || (!isChecked && hasConflict)}
                      onChange={(checked) => void handleTogglePoolAccount(item.account, checked)}
                    />
                    <Row gap="xs" align="center" wrap>
                      <Badge tone={item.egressId ? 'neutral' : 'danger'}>
                        {item.egressId ? item.egressId : '无出口'}
                      </Badge>
                      {poolInfo ? (
                        <Badge tone={concurrencyTone(poolInfo.activeLeases, poolInfo.maxConcurrent)}>
                          {`${poolInfo.activeLeases}/${poolInfo.maxConcurrent}`}
                        </Badge>
                      ) : null}
                      {hasConflict ? (
                        <Badge tone="danger">
                          {state.requireIndependentEgress ? '出口冲突' : '出口无效'}
                        </Badge>
                      ) : !isChecked ? (
                        <Badge tone="neutral">未启用</Badge>
                      ) : null}
                    </Row>
                  </Row>

                  {hasConflict ? (
                    <Text size="xs" tone="danger">{conflictMessage}</Text>
                  ) : null}
                </Box>
              )
            })}
          </Stack>
        )}
      </Stack>

      <Separator />

      {selectionMode === 'pool' ? (
        <Stack gap="md">
          {state.accounts
            .filter((item) => enabledSet.has(item.account))
            .map((item) => (
              <PoolAccountQuotaCard
                key={item.account}
                account={item.account}
                egressId={item.egressId}
                poolInfo={pool ? pool.accountsByEmail[item.account] ?? null : null}
                defaultMaxConcurrent={pool?.defaultMaxConcurrent ?? 14}
                requireIndependentEgress={state.requireIndependentEgress}
                summary={state.quotaByAccount[item.account] ?? null}
                cached={state.cacheByAccount[item.account] ?? null}
                isInspected={item.account === state.selectedAccount}
                disabledInspect={Boolean(state.switchingTo)}
                onInspect={() => void handleInspectAccount(item.account)}
              />
            ))}

          {state.selectedAccount ? (
            <Card
              title={`跨设备会话与设备 · ${state.selectedAccount}`}
              description={`当前查看会话 · 仅查此 1 个账号 · 每 ${state.pollIntervalMinutes} 分钟自动更新`}
            >
              <Stack gap="sm">
                <Row gap="xs" align="center" wrap>
                  <Badge tone="success">当前查看会话</Badge>
                  {cloud?.sessionsOk && cloud.activeCount !== null ? (
                    <Badge tone={cloudActiveTone(cloud.activeCount, selectedMaxConcurrent)}>
                      {`云端在途 ${cloud.activeCount}`}
                    </Badge>
                  ) : null}
                  {cloud?.sessionsOk && cloud.totalCount !== null ? (
                    <Badge tone="neutral">
                      {`云端会话 ${cloud.totalCount}${cloud.truncated ? '+' : ''}`}
                    </Badge>
                  ) : null}
                  {cloud?.devicesOk && cloud.deviceCount !== null ? (
                    <Badge tone="neutral">{`设备 ${cloud.deviceCount} 台`}</Badge>
                  ) : null}
                </Row>

                {cloud && (cloud.sessionsOk || cloud.devicesOk) ? (
                  <Stack gap="xs">
                    {cloud.sessionsOk ? (
                      <Text size="xs" muted>
                        {`跨设备云端：在途 ${cloud.activeCount ?? 0} · 近10m活跃 ${cloud.recentActiveCount ?? 0} · 总会话 ${cloud.totalCount ?? 0}${cloud.truncated ? '+' : ''}`}
                      </Text>
                    ) : null}
                    {cloud.devicesOk ? (
                      <Text size="xs" muted>
                        {deviceHostSummary
                          ? `已注册设备（${cloud.deviceCount ?? cloud.devices.length} 台）：${deviceHostSummary}`
                          : `已注册设备：${cloud.deviceCount ?? 0} 台`}
                      </Text>
                    ) : null}
                  </Stack>
                ) : (
                  <Text size="xs" muted>
                    {state.refreshing ? '正在拉取当前查看账号的跨设备会话…' : '暂无跨设备会话摘要。'}
                  </Text>
                )}
              </Stack>
            </Card>
          ) : null}
        </Stack>
      ) : state.selectedAccount ? (
        <Card
          title={state.selectedAccount}
          description={`仅轮询当前选中账号 · 每 ${state.pollIntervalMinutes} 分钟自动更新`}
        >
          <Stack gap="md">
            <Row gap="xs" align="center" wrap>
              <Badge tone="success">当前查看</Badge>
              {selectedPoolInfo ? (
                <Badge tone={concurrencyTone(selectedPoolInfo.activeLeases, selectedPoolInfo.maxConcurrent)}>
                  {`本机并发 ${selectedPoolInfo.activeLeases}/${selectedPoolInfo.maxConcurrent}`}
                </Badge>
              ) : null}
              {cloud?.sessionsOk && cloud.activeCount !== null ? (
                <Badge tone={cloudActiveTone(cloud.activeCount, selectedMaxConcurrent)}>
                  {`云端在途 ${cloud.activeCount}`}
                </Badge>
              ) : null}
              {cloud?.sessionsOk && cloud.totalCount !== null ? (
                <Badge tone="neutral">
                  {`云端会话 ${cloud.totalCount}${cloud.truncated ? '+' : ''}`}
                </Badge>
              ) : null}
              {cloud?.devicesOk && cloud.deviceCount !== null ? (
                <Badge tone="neutral">{`设备 ${cloud.deviceCount} 台`}</Badge>
              ) : null}
              {selectedPoolInfo && selectedPoolInfo.cooldownRemainingMs > 0 ? (
                <Badge tone="warning">{`冷却 ${formatCooldownSec(selectedPoolInfo.cooldownRemainingMs)}`}</Badge>
              ) : null}
              {selectionMode === 'pool' &&
              selectedPoolInfo &&
              selectedPoolInfo.enabled &&
              !selectedPoolInfo.independentEgressOk ? (
                <Badge tone="danger">{state.requireIndependentEgress ? '独立出口异常' : '出口异常'}</Badge>
              ) : null}
              {snap?.egressId ? (
                <Badge tone="neutral">
                  {snap.egressId}
                  {snap.exitIp ? ` · ${snap.exitIp}` : ''}
                </Badge>
              ) : null}
              {snap?.status ? (
                <Badge tone={snap.status === 'allowed' ? 'neutral' : 'danger'}>{snap.status}</Badge>
              ) : null}
            </Row>

            {cloud && (cloud.sessionsOk || cloud.devicesOk) ? (
              <Stack gap="xs">
                {cloud.sessionsOk ? (
                  <Text size="xs" muted>
                    {`跨设备云端：在途 ${cloud.activeCount ?? 0} · 近10m活跃 ${cloud.recentActiveCount ?? 0} · 总会话 ${cloud.totalCount ?? 0}${cloud.truncated ? '+' : ''}`}
                  </Text>
                ) : null}
                {cloud.devicesOk ? (
                  <Text size="xs" muted>
                    {deviceHostSummary
                      ? `已注册设备（${cloud.deviceCount ?? cloud.devices.length} 台）：${deviceHostSummary}`
                      : `已注册设备：${cloud.deviceCount ?? 0} 台`}
                  </Text>
                ) : null}
              </Stack>
            ) : null}

            {snap?.ok ? (
              <Stack gap="md">
                <WindowMeter title="5 小时窗口" win={snap.fiveHour} />
                <WindowMeter title="7 天窗口" win={snap.sevenDay} />
                <Text size="xs" muted>
                  上次采样：<RelativeTime at={snap.fetchedAtMs} />
                </Text>
              </Stack>
            ) : (
              <Box paddingY="xs">
                <Text size="sm" muted>
                  {state.refreshing
                    ? '正在通过锁出口拉取当前查看账号额度…'
                    : snap?.error || '暂无额度快照，点击右上角刷新。'}
                </Text>
              </Box>
            )}
          </Stack>
        </Card>
      ) : null}
    </Stack>
  )
}
