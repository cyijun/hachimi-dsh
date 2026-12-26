// Orca components panel for Gemini Janus quota monitoring (v0.5.0):
// - Low-frequency anti-risk refresh status (30m default + jitter + multi-device throttling + 429 backoff)
// - Full quota cards for single account or every enabled pool account, each with independent refresh
// - Compact account management (mode switch, rebind egress, re-login prefill, inline confirm remove)
// - Four collapsible drawers (collapsed by default): on-demand cloud sessions/devices, PKCE login,
//   guard.json egress management, and concurrency & refresh settings.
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
  Collapsible,
  EmptyState,
  Field,
  Heading,
  Input,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Slider,
  Spinner,
  Stack,
  Switch,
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

interface CheckDrawerSeed {
  cloud?: boolean
  login?: boolean
  egress?: boolean
  settings?: boolean
}

const quotaState = atom<QuotaState | null>(null)
const panelError = atom<string | null>(null)
const loginSuccessNote = atom<string | null>(null)
const lastSeenLoginStatus = atom<LoginFlowStatus>('idle')

// Optional check-only seed read synchronously before first render; absent in normal usage so all drawers start collapsed.
const checkDrawerSeed = atom<CheckDrawerSeed | null>('hachimiQuotaCheckDrawers', null, { persist: 'storage' })

// Four collapsible drawers (null = follow default/seed, boolean = user-toggled).
const drawerCloudOpen = atom<boolean | null>(null)
const drawerLoginOpen = atom<boolean | null>(null)
const drawerEgressOpen = atom<boolean | null>(null)
const drawerSettingsOpen = atom<boolean | null>(null)

// Drawer 1: on-demand cloud query target account
const cloudTargetAccount = atom<string>('')

// Drawer 2: PKCE login form state
const loginEmail = atom<string>('')
const loginEgressId = atom<string>('')
const loginNoBrowser = atom<boolean>(false)
const loginCallbackInput = atom<string>('')

// Compact account list inline actions
const rebindAccount = atom<string | null>(null)
const rebindEgressValue = atom<string>('')
const confirmRemoveAccount = atom<string | null>(null)

// Drawer 3: guard.json egress upsert form state
const egressFormId = atom<string>('')
const egressFormType = atom<'http-connect' | 'socks5'>('http-connect')
const egressFormHost = atom<string>('')
const egressFormPort = atom<string>('')
const egressFormRegion = atom<string>('')
const egressFormTz = atom<string>('')
const egressFormUsername = atom<string>('')
const egressFormPassword = atom<string>('')

// Drawer 4: concurrency cap slider draft
const draftMaxConcurrent = atom<number | null>(null)

const POLL_INTERVAL_OPTIONS = [
  { value: '15', label: '15 分钟（±20% 抖动）' },
  { value: '30', label: '30 分钟（默认，±20% 抖动）' },
  { value: '60', label: '60 分钟（±20% 抖动）' },
  { value: '0', label: '仅手动刷新' }
] as const

const EGRESS_TYPE_OPTIONS = [
  { value: 'http-connect', label: 'http-connect' },
  { value: 'socks5', label: 'socks5' }
] as const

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

function accountSubline(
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
    parts.push('令牌有效')
  }
  return parts.join(' · ')
}

function computeInitialPoolSelection(state: QuotaState): string[] {
  const known = new Set(state.accounts.map((a) => a.account))
  const saved = state.enabledAccounts.filter((a) => known.has(a))
  if (saved.length > 0) return saved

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

  if (!read(loginEgressId) && next.configuredEgresses.length > 0) {
    const def = next.configuredEgresses.find((e) => e.isDefault) ?? next.configuredEgresses[0]
    set(loginEgressId, def.egressId)
  }

  const currentCloudTarget = read(cloudTargetAccount)
  if (
    (!currentCloudTarget || !next.accounts.some((a) => a.account === currentCloudTarget)) &&
    (next.selectedAccount || next.accounts[0]?.account)
  ) {
    set(cloudTargetAccount, next.selectedAccount || next.accounts[0].account)
  }

  if (read(draftMaxConcurrent) === null && next.pool?.defaultMaxConcurrent) {
    set(draftMaxConcurrent, next.pool.defaultMaxConcurrent)
  }

  if (nextStatus === 'succeeded' && prevStatus !== 'succeeded') {
    set(drawerLoginOpen, false)
    set(loginEmail, '')
    set(loginCallbackInput, '')
    set(loginSuccessNote, next.loginFlow.account ? `已完成 ${next.loginFlow.account} 登录` : '已完成账号登录')
  } else if (isLoginRunningStatus(nextStatus)) {
    set(drawerLoginOpen, true)
    set(loginSuccessNote, null)
  }
}

async function applyRequest(promise: Promise<QuotaState>): Promise<QuotaState | null> {
  set(panelError, null)
  try {
    const next = await promise
    applyIncomingState(next)
    return next
  } catch (err) {
    set(panelError, err instanceof Error ? err.message : String(err))
    return null
  }
}

async function handleRefreshAll(): Promise<void> {
  await applyRequest(plugin.request('quota.refresh'))
}

async function handleRefreshSingleAccount(account: string): Promise<void> {
  await applyRequest(plugin.request('quota.refreshAccount', { account }))
}

async function handleQueryCloud(): Promise<void> {
  const state = read(quotaState)
  const target = read(cloudTargetAccount).trim() || state?.selectedAccount || state?.accounts[0]?.account
  if (!target) {
    set(panelError, '请先选择要查询的账号')
    return
  }
  await applyRequest(plugin.request('cloud.query', { account: target }))
}

async function handleReloadAccounts(): Promise<void> {
  await applyRequest(plugin.request('account.reload'))
}

async function handleFixCordisHardcode(): Promise<void> {
  await applyRequest(plugin.request('cordis.fixHardcode'))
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
    set(panelError, '暂无可加入并发池的账号，请先登录账号并配置出口。')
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

async function handleConfirmRebindEgress(account: string): Promise<void> {
  const targetEgress = read(rebindEgressValue).trim()
  if (!targetEgress) {
    set(panelError, '请选择目标出口')
    return
  }
  const next = await applyRequest(plugin.request('account.setEgress', { account, egressId: targetEgress }))
  if (next && !next.lastError) {
    set(rebindAccount, null)
  }
}

function handlePrefillRelogin(account: string, egressId: string | null): void {
  const state = read(quotaState)
  const fallbackEgress =
    egressId ||
    state?.configuredEgresses.find((e) => e.isDefault)?.egressId ||
    state?.configuredEgresses[0]?.egressId ||
    ''
  set(loginEmail, account)
  if (fallbackEgress) set(loginEgressId, fallbackEgress)
  set(loginSuccessNote, null)
  set(drawerLoginOpen, true)
}

async function handleConfirmRemoveAccount(account: string): Promise<void> {
  const next = await applyRequest(plugin.request('account.remove', { account }))
  if (next && !next.lastError) {
    set(confirmRemoveAccount, null)
  }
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
    set(panelError, '请选择出口（egressId）')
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

async function handleUpsertEgress(): Promise<void> {
  const egressId = read(egressFormId).trim()
  const type = read(egressFormType)
  const host = read(egressFormHost).trim()
  const portNum = Number(read(egressFormPort).trim())
  const region = read(egressFormRegion).trim()
  const tz = read(egressFormTz).trim()
  const username = read(egressFormUsername)
  const password = read(egressFormPassword)

  if (!egressId) {
    set(panelError, '请输入出口 ID（egressId）')
    return
  }
  if (!host) {
    set(panelError, '请输入代理主机 IPv4')
    return
  }
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    set(panelError, '请输入 1–65535 的有效端口')
    return
  }

  const next = await applyRequest(
    plugin.request('egress.upsert', {
      egressId,
      type,
      host,
      port: portNum,
      ...(region ? { region } : {}),
      ...(tz ? { tz } : {}),
      ...(type === 'socks5' && username ? { username } : {}),
      ...(type === 'socks5' && password ? { password } : {})
    })
  )
  // Always clear sensitive inputs immediately after submission.
  set(egressFormPassword, '')
  if (next && !next.lastError) {
    set(egressFormUsername, '')
  }
}

async function handlePollIntervalChange(val: string): Promise<void> {
  const minutes = Number(val)
  if (!Number.isInteger(minutes)) return
  await applyRequest(plugin.request('settings.setPollInterval', { pollIntervalMinutes: minutes }))
}

async function handleApplyMaxConcurrent(): Promise<void> {
  const val = read(draftMaxConcurrent)
  if (val === null || !Number.isInteger(val)) return
  await applyRequest(plugin.request('pool.updateSettings', { maxConcurrent: val }))
}

async function handleToggleRequireIndependentEgress(checked: boolean): Promise<void> {
  await applyRequest(plugin.request('pool.updateSettings', { requireIndependentEgress: checked }))
}

async function handleClearCooldown(): Promise<void> {
  await applyRequest(plugin.request('pool.clearCooldown', {}))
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

function AccountQuotaCard(props: {
  account: string
  subtitle: string
  egressId: string | null
  hasRefreshToken: boolean
  expiresAtMs: number | null
  poolInfo: AccountPoolInfo | null
  defaultMaxConcurrent: number
  requireIndependentEgress: boolean
  summary: AccountQuotaSummary | null
  cached: AccountQuotaSnapshot | null
  disabledRefresh: boolean
  onRefreshSingle: () => void
}) {
  const {
    account,
    subtitle,
    egressId,
    hasRefreshToken,
    expiresAtMs,
    poolInfo,
    defaultMaxConcurrent,
    requireIndependentEgress,
    summary,
    cached,
    disabledRefresh,
    onRefreshSingle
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
  const tokenExpired = hasRefreshToken && expiresAtMs !== null && expiresAtMs <= Date.now()

  return (
    <Card title={account} description={subtitle}>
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
            {!hasRefreshToken ? (
              <Badge tone="danger">无刷新令牌</Badge>
            ) : tokenExpired ? (
              <Badge tone="warning">令牌待续期</Badge>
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
            variant="outline"
            icon="refresh"
            disabled={disabledRefresh || isLoading}
            onPress={onRefreshSingle}
          >
            单独刷新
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
              {isLoading ? '正在通过锁出口拉取额度…' : '暂无额度快照，点击「单独刷新」或顶部「全部刷新」。'}
            </Text>
          </Box>
        ) : null}
      </Stack>
    </Card>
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
  const seed = read(checkDrawerSeed)
  const successNote = read(loginSuccessNote)

  const cloudOpen = read(drawerCloudOpen) ?? Boolean(seed?.cloud)
  const loginOpenRaw = read(drawerLoginOpen) ?? Boolean(seed?.login)
  const egressOpen = read(drawerEgressOpen) ?? Boolean(seed?.egress)
  const settingsOpen = read(drawerSettingsOpen) ?? Boolean(seed?.settings)

  const cloudAccountVal = read(cloudTargetAccount)
  const emailVal = read(loginEmail)
  const egressVal = read(loginEgressId)
  const noBrowserVal = read(loginNoBrowser)
  const callbackVal = read(loginCallbackInput)

  const rebindingEmail = read(rebindAccount)
  const rebindingEgress = read(rebindEgressValue)
  const removingEmail = read(confirmRemoveAccount)

  const egIdVal = read(egressFormId)
  const egTypeVal = read(egressFormType)
  const egHostVal = read(egressFormHost)
  const egPortVal = read(egressFormPort)
  const egRegionVal = read(egressFormRegion)
  const egTzVal = read(egressFormTz)
  const egUserVal = read(egressFormUsername)
  const egPassVal = read(egressFormPassword)

  const maxConcDraft = read(draftMaxConcurrent)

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

  const busy = state.refreshing || Boolean(state.switchingTo) || Boolean(state.busyAction)
  const displayError = err || state.lastError
  const displayNotice = successNote || state.lastNotice
  const pool = state.pool
  const selectionMode: PoolMode = state.selectionMode === 'pool' ? 'pool' : 'single'
  const showPoolWarnings = selectionMode === 'pool' && Boolean(pool && pool.warnings.length > 0)
  const enabledSet = new Set(state.enabledAccounts)

  const policy = state.refreshPolicy
  const isRateLimitBackoff = policy.backoffUntilMs !== null && policy.backoffUntilMs > Date.now()

  const loginFlow = state.loginFlow
  const loginRunning = isLoginRunningStatus(loginFlow.status)
  const loginDrawerOpen = loginOpenRaw || loginRunning || loginFlow.status === 'error'

  const egressOptions = state.configuredEgresses.map((e) => ({
    value: e.egressId,
    label: formatEgressOptionLabel(e)
  }))

  const accountOptions = state.accounts.map((a) => ({
    value: a.account,
    label: a.account
  }))

  const resolvedCloudAccount =
    cloudAccountVal && state.accounts.some((a) => a.account === cloudAccountVal)
      ? cloudAccountVal
      : state.selectedAccount || state.accounts[0]?.account || ''
  const cloudForDrawer: CloudActivitySnapshot | null = resolvedCloudAccount
    ? state.cloudCacheByAccount[resolvedCloudAccount] ??
      (state.cloudActivity?.account === resolvedCloudAccount ? state.cloudActivity : null)
    : null
  const cloudPoolInfo =
    resolvedCloudAccount && pool ? pool.accountsByEmail[resolvedCloudAccount] ?? null : null
  const cloudMaxConcurrent = cloudPoolInfo?.maxConcurrent ?? pool?.defaultMaxConcurrent ?? 14

  const coolingAccounts = pool
    ? Object.values(pool.accountsByEmail).filter((a) => a.cooldownRemainingMs > 0)
    : []
  const currentMaxConcurrent = maxConcDraft ?? pool?.defaultMaxConcurrent ?? 14
  const pollIntervalStr = String(
    [0, 15, 30, 60].includes(policy.baseIntervalMinutes) ? policy.baseIntervalMinutes : 30
  )

  const visibleQuotaAccounts =
    selectionMode === 'pool'
      ? state.accounts.filter((item) => enabledSet.has(item.account))
      : state.selectedAccount
        ? state.accounts.filter((item) => item.account === state.selectedAccount)
        : []

  return (
    <Stack gap="md">
      {/* 1. 顶部栏 & 刷新状态 */}
      <Stack gap="xs">
        <Row justify="between" align="center" wrap>
          <Row gap="xs" align="center" wrap>
            <Heading level={2}>Janus 额度</Heading>
            <Badge tone={selectionMode === 'pool' ? 'accent' : 'neutral'}>
              {selectionMode === 'pool' ? '并发池' : '单账号'}
            </Badge>
            {policy.multiDeviceThrottled ? (
              <Badge tone="warning">{`多设备降频 ~${policy.effectiveIntervalMinutes}m`}</Badge>
            ) : null}
            {isRateLimitBackoff ? <Badge tone="warning">429 退避中</Badge> : null}
          </Row>
          <Row gap="xs" align="center">
            {busy ? <Spinner label="更新中" labelHidden /> : null}
            <Button
              size="xs"
              variant="outline"
              icon="refresh"
              disabled={busy || state.accounts.length === 0}
              onPress={() => void handleRefreshAll()}
            >
              全部刷新
            </Button>
          </Row>
        </Row>

        <Row justify="between" align="center" wrap>
          <Text size="xs" muted>
            {policy.lastSuccessAtMs ? (
              <>
                上次更新 <RelativeTime at={policy.lastSuccessAtMs} />
              </>
            ) : (
              '尚未拉取额度'
            )}
            {' · '}
            {isRateLimitBackoff && policy.backoffUntilMs ? (
              <>
                限流退避至 <RelativeTime at={policy.backoffUntilMs} />
              </>
            ) : policy.effectiveIntervalMinutes <= 0 ? (
              '仅手动刷新'
            ) : policy.multiDeviceThrottled ? (
              `多设备降频 ~${policy.effectiveIntervalMinutes}m（${policy.activeDeviceCount} 台）`
            ) : (
              `自动约 ${policy.effectiveIntervalMinutes}m`
            )}
          </Text>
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
      </Stack>

      {state.cordisHardcodeWarning ? (
        <Callout tone="warning" title="检测到硬编码配置" icon="warning">
          <Stack gap="xs">
            <Text size="xs">{state.cordisHardcodeWarning.message}</Text>
            <Row gap="xs">
              <Button
                size="xs"
                variant="solid"
                tone="warning"
                disabled={busy}
                onPress={() => void handleFixCordisHardcode()}
              >
                备份并注释硬编码
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {displayError ? (
        <Callout tone="warning" title="操作提示" icon="warning">
          <Text size="xs">{displayError}</Text>
        </Callout>
      ) : null}

      {displayNotice ? (
        <Callout tone="success" title="操作完成" icon="check">
          <Text size="xs">{displayNotice}</Text>
        </Callout>
      ) : null}

      {showPoolWarnings && pool ? (
        <Callout
          tone="warning"
          title={state.requireIndependentEgress ? '独立出口校验异常' : '出口配置异常'}
          icon="warning"
        >
          <Text size="xs">{pool.warnings.join('；')}</Text>
        </Callout>
      ) : null}

      {/* 2. 核心额度卡片区 */}
      {visibleQuotaAccounts.length > 0 ? (
        <Stack gap="md">
          {visibleQuotaAccounts.map((item) => (
            <AccountQuotaCard
              key={item.account}
              account={item.account}
              subtitle={selectionMode === 'pool' ? '并发池已启用 · 串行错峰低频更新' : '当前活跃账号 · 仅轮询轻量余额'}
              egressId={item.egressId}
              hasRefreshToken={item.hasRefreshToken}
              expiresAtMs={item.expiresAtMs}
              poolInfo={pool ? pool.accountsByEmail[item.account] ?? null : null}
              defaultMaxConcurrent={pool?.defaultMaxConcurrent ?? 14}
              requireIndependentEgress={state.requireIndependentEgress}
              summary={state.quotaByAccount[item.account] ?? null}
              cached={state.cacheByAccount[item.account] ?? null}
              disabledRefresh={busy}
              onRefreshSingle={() => void handleRefreshSingleAccount(item.account)}
            />
          ))}
        </Stack>
      ) : state.accounts.length === 0 ? (
        <EmptyState
          icon="agent"
          title="未找到已登录的 Janus 账号"
          description="展开下方「登录账号」完成 PKCE 登录，或在终端登录后点击重扫。"
        >
          <Row gap="xs">
            <Button
              variant="solid"
              tone="accent"
              size="xs"
              icon="add"
              onPress={() => set(drawerLoginOpen, true)}
            >
              登录账号
            </Button>
            <Button variant="outline" size="xs" icon="refresh" onPress={() => void handleReloadAccounts()}>
              重新扫描
            </Button>
          </Row>
        </EmptyState>
      ) : null}

      <Separator />

      {/* 3. 紧凑账号管理列表 */}
      <Stack gap="sm">
        <Row justify="between" align="center" wrap>
          <Row gap="xs" align="center" wrap>
            <Heading level={3}>
              {selectionMode === 'pool' ? '并发池账号管理' : '账号管理'}
            </Heading>
            {pool && selectionMode === 'pool' ? (
              <Badge tone="neutral">{`池并发 ${pool.totalActiveLeases}/${pool.totalCapacity}`}</Badge>
            ) : null}
          </Row>
          <Row gap="xs" align="center">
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

        {selectionMode === 'pool' && !state.requireIndependentEgress && state.sharedEgressNotice ? (
          <Text size="xs" muted>{`共用出口：${state.sharedEgressNotice}`}</Text>
        ) : null}

        {state.accounts.length > 0 ? (
          <Stack gap="xs">
            {state.accounts.map((item) => {
              const isSelected = item.account === state.selectedAccount
              const isChecked = enabledSet.has(item.account)
              const poolInfo = pool ? pool.accountsByEmail[item.account] ?? null : null
              const conflictList = state.egressConflicts[item.account] ?? []
              const poolIneligibleReason =
                poolInfo && poolInfo.enabled && !poolInfo.independentEgressOk
                  ? poolInfo.independentEgressReason || '出口异常'
                  : null
              const hasConflict = selectionMode === 'pool' && (conflictList.length > 0 || Boolean(poolIneligibleReason))
              const conflictMessage =
                conflictList.length > 0 ? conflictList.join('；') : poolIneligibleReason || ''
              const isRebinding = rebindingEmail === item.account
              const isConfirmingRemove = removingEmail === item.account

              return (
                <Box
                  key={item.account}
                  border={hasConflict ? 'danger' : isSelected && selectionMode === 'single' ? 'accent' : true}
                  radius="sm"
                  padding="xs"
                  gap="xs"
                >
                  <Row justify="between" align="center" gap="xs" wrap>
                    {selectionMode === 'pool' ? (
                      <Checkbox
                        label={item.account}
                        checked={isChecked}
                        disabled={Boolean(state.switchingTo) || (!isChecked && hasConflict)}
                        onChange={(checked) => void handleTogglePoolAccount(item.account, checked)}
                      />
                    ) : (
                      <Row gap="xs" align="center" wrap>
                        <Button
                          size="xs"
                          variant={isSelected ? 'solid' : 'outline'}
                          tone={isSelected ? 'accent' : 'neutral'}
                          disabled={busy || isSelected}
                          onPress={() => void handleSelectSingleAccount(item.account)}
                        >
                          {state.switchingTo === item.account ? '切换中' : isSelected ? '当前' : '切换'}
                        </Button>
                        <Text size="sm" weight="medium">{item.account}</Text>
                      </Row>
                    )}

                    <Row gap="xs" align="center" wrap>
                      <Badge tone={item.egressId ? 'neutral' : 'danger'}>
                        {item.egressId || '无出口'}
                      </Badge>
                      {poolInfo ? (
                        <Badge tone={concurrencyTone(poolInfo.activeLeases, poolInfo.maxConcurrent)}>
                          {`${poolInfo.activeLeases}/${poolInfo.maxConcurrent}`}
                        </Badge>
                      ) : null}
                      {poolInfo && poolInfo.cooldownRemainingMs > 0 ? (
                        <Badge tone="warning">{`冷却 ${formatCooldownSec(poolInfo.cooldownRemainingMs)}`}</Badge>
                      ) : null}
                      {hasConflict ? (
                        <Badge tone="danger">
                          {state.requireIndependentEgress ? '出口冲突' : '出口无效'}
                        </Badge>
                      ) : null}
                    </Row>
                  </Row>

                  <Text size="xs" muted>
                    {accountSubline(item.egressId, item.hasRefreshToken, item.expiresAtMs, poolInfo)}
                  </Text>

                  {hasConflict ? (
                    <Text size="xs" tone="danger">{conflictMessage}</Text>
                  ) : null}

                  <Row gap="xs" align="center" wrap>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy || egressOptions.length === 0}
                      onPress={() => {
                        if (isRebinding) {
                          set(rebindAccount, null)
                        } else {
                          set(confirmRemoveAccount, null)
                          set(rebindAccount, item.account)
                          set(
                            rebindEgressValue,
                            item.egressId || state.configuredEgresses[0]?.egressId || ''
                          )
                        }
                      }}
                    >
                      改绑出口
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={loginRunning}
                      onPress={() => handlePrefillRelogin(item.account, item.egressId)}
                    >
                      重登/续期
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      tone="danger"
                      disabled={busy}
                      onPress={() => {
                        set(rebindAccount, null)
                        set(confirmRemoveAccount, isConfirmingRemove ? null : item.account)
                      }}
                    >
                      移除
                    </Button>
                  </Row>

                  {isRebinding ? (
                    <Stack gap="xs">
                      <Select
                        label={`为 ${item.account} 选择出口`}
                        value={rebindingEgress || undefined}
                        options={egressOptions}
                        disabled={busy}
                        onChange={(v) => set(rebindEgressValue, v)}
                      />
                      <Row gap="xs">
                        <Button
                          size="xs"
                          variant="solid"
                          tone="accent"
                          disabled={busy || !rebindingEgress}
                          onPress={() => void handleConfirmRebindEgress(item.account)}
                        >
                          确认改绑
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onPress={() => set(rebindAccount, null)}
                        >
                          取消
                        </Button>
                      </Row>
                    </Stack>
                  ) : null}

                  {isConfirmingRemove ? (
                    <Callout tone="danger" title={`确认移除 ${item.account}？`} icon="warning">
                      <Stack gap="xs">
                        <Text size="xs">将删除本地保存的 OAuth 凭据，需重新登录才可再次使用。</Text>
                        <Row gap="xs">
                          <Button
                            size="xs"
                            variant="solid"
                            tone="danger"
                            disabled={busy}
                            onPress={() => void handleConfirmRemoveAccount(item.account)}
                          >
                            确认移除
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            onPress={() => set(confirmRemoveAccount, null)}
                          >
                            取消
                          </Button>
                        </Row>
                      </Stack>
                    </Callout>
                  ) : null}
                </Box>
              )
            })}
          </Stack>
        ) : null}
      </Stack>

      <Separator />

      {/* 4. 四个按需折叠抽屉（默认全部折叠） */}
      <Stack gap="sm">
        {/* 抽屉 1：跨设备会话与设备（按需查询） */}
        <Collapsible
          title="跨设备会话与设备（按需查询）"
          description={
            cloudForDrawer && (cloudForDrawer.sessionsOk || cloudForDrawer.devicesOk)
              ? `${cloudForDrawer.account} · 在途 ${cloudForDrawer.activeCount ?? '—'} · 设备 ${cloudForDrawer.deviceCount ?? '—'} 台`
              : '仅手动点击查询 1 个账号，后台绝不轮询'
          }
          open={cloudOpen}
          onChange={(open) => set(drawerCloudOpen, open)}
        >
          <Stack gap="sm">
            {accountOptions.length > 0 ? (
              <Select
                label="选择查看账号"
                value={resolvedCloudAccount || undefined}
                options={accountOptions}
                disabled={Boolean(state.cloudQueryingAccount)}
                onChange={(v) => set(cloudTargetAccount, v)}
              />
            ) : null}

            <Row gap="xs" align="center" wrap>
              <Button
                size="xs"
                variant="solid"
                tone="accent"
                icon="search"
                disabled={Boolean(state.cloudQueryingAccount) || !resolvedCloudAccount}
                onPress={() => void handleQueryCloud()}
              >
                查询跨设备会话与设备
              </Button>
              {state.cloudQueryingAccount ? <Spinner label="正在查询跨设备会话…" /> : null}
            </Row>

            {cloudForDrawer ? (
              <Stack gap="sm">
                <Row gap="xs" align="center" wrap>
                  {cloudForDrawer.sessionsOk && cloudForDrawer.activeCount !== null ? (
                    <Badge tone={cloudActiveTone(cloudForDrawer.activeCount, cloudMaxConcurrent)}>
                      {`云端在途 ${cloudForDrawer.activeCount}`}
                    </Badge>
                  ) : null}
                  {cloudForDrawer.sessionsOk && cloudForDrawer.totalCount !== null ? (
                    <Badge tone="neutral">
                      {`总会话 ${cloudForDrawer.totalCount}${cloudForDrawer.truncated ? '+' : ''}`}
                    </Badge>
                  ) : null}
                  {cloudForDrawer.devicesOk && cloudForDrawer.deviceCount !== null ? (
                    <Badge tone={cloudForDrawer.activeDeviceCount24h >= 2 ? 'warning' : 'neutral'}>
                      {`24h 活跃设备 ${cloudForDrawer.activeDeviceCount24h}/${cloudForDrawer.deviceCount} 台`}
                    </Badge>
                  ) : null}
                </Row>

                <Text size="xs" muted>
                  查询时间：<RelativeTime at={cloudForDrawer.fetchedAtMs} />
                </Text>

                {cloudForDrawer.sessionsError ? (
                  <Callout tone="warning" title="会话查询降级" icon="warning">
                    <Text size="xs">{cloudForDrawer.sessionsError}</Text>
                  </Callout>
                ) : null}

                {cloudForDrawer.sessionsOk ? (
                  <Stack gap="xs">
                    <Text size="xs" weight="medium">
                      {`最近会话（近 10m 活跃 ${cloudForDrawer.recentActiveCount ?? 0}）`}
                    </Text>
                    {cloudForDrawer.sessions.length > 0 ? (
                      cloudForDrawer.sessions.slice(0, 6).map((s) => (
                        <Box key={s.cid} border radius="sm" padding="xs" gap="xs">
                          <Row justify="between" align="center" gap="xs" wrap>
                            <Text size="xs" weight="medium">{s.title}</Text>
                            <Badge tone={s.status === 'active' ? 'warning' : 'neutral'}>
                              {s.status === 'active' ? '进行中' : '空闲'}
                            </Badge>
                          </Row>
                          <Text size="xs" muted>
                            {s.deviceHost ? `@${s.deviceHost} · ` : ''}
                            {s.updatedAtMs > 0 ? <RelativeTime at={s.updatedAtMs} /> : '未知时间'}
                          </Text>
                        </Box>
                      ))
                    ) : (
                      <Text size="xs" muted>暂无近期会话记录。</Text>
                    )}
                  </Stack>
                ) : null}

                {cloudForDrawer.devicesError ? (
                  <Callout tone="warning" title="设备查询降级" icon="warning">
                    <Text size="xs">{cloudForDrawer.devicesError}</Text>
                  </Callout>
                ) : null}

                {cloudForDrawer.devicesOk ? (
                  <Stack gap="xs">
                    <Text size="xs" weight="medium">已注册桌面设备</Text>
                    {cloudForDrawer.devices.length > 0 ? (
                      cloudForDrawer.devices.map((d) => (
                        <Row key={`${d.host}-${d.updatedAtMs}`} justify="between" align="center" wrap>
                          <Text size="xs">{d.host}</Text>
                          <Text size="xs" muted>
                            {d.updatedAtMs > 0 ? (
                              <>
                                心跳 <RelativeTime at={d.updatedAtMs} />
                              </>
                            ) : (
                              '无心跳时间'
                            )}
                          </Text>
                        </Row>
                      ))
                    ) : (
                      <Text size="xs" muted>暂无已注册桌面设备。</Text>
                    )}
                  </Stack>
                ) : null}
              </Stack>
            ) : (
              <Text size="xs" muted>尚未查询该账号的跨设备会话，点击上方按钮按需拉取一次。</Text>
            )}
          </Stack>
        </Collapsible>

        {/* 抽屉 2：登录账号 */}
        <Collapsible
          title="登录账号"
          description="S256 PKCE 锁出口登录，凭据仅存于本地 0600 文件"
          open={loginDrawerOpen}
          onChange={(open) => {
            if (!loginRunning) set(drawerLoginOpen, open)
          }}
        >
          <Stack gap="sm">
            {state.configuredEgresses.length === 0 ? (
              <Callout tone="warning" title="未检测到已配置出口" icon="warning">
                <Text size="xs">请先展开下方「代理出口管理」添加出口，或检查 ~/.hachimi/private/guard.json。</Text>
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
                label="绑定出口（egressId）"
                placeholder="请选择出口"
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
                  icon="add"
                  disabled={!emailVal.trim() || !egressVal.trim() || egressOptions.length === 0}
                  onPress={() => void handleStartLogin()}
                >
                  发起登录
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  onPress={() => set(drawerLoginOpen, false)}
                >
                  收起
                </Button>
              </Row>
            )}
          </Stack>
        </Collapsible>

        {/* 抽屉 3：代理出口管理（guard.json） */}
        <Collapsible
          title="代理出口管理（guard.json）"
          description={`已配置 ${state.configuredEgresses.length} 个脱敏出口 · 保存前自动探测出口 IP`}
          open={egressOpen}
          onChange={(open) => set(drawerEgressOpen, open)}
        >
          <Stack gap="sm">
            {state.configuredEgresses.length > 0 ? (
              <Stack gap="xs">
                {state.configuredEgresses.map((e) => (
                  <Box key={e.egressId} border radius="sm" padding="xs" gap="xs">
                    <Row justify="between" align="center" gap="xs" wrap>
                      <Row gap="xs" align="center" wrap>
                        <Text size="xs" weight="medium">{e.egressId}</Text>
                        <Badge tone="neutral">{e.type}</Badge>
                        {e.isDefault ? <Badge tone="accent">默认</Badge> : null}
                      </Row>
                      <Button
                        size="xs"
                        variant="ghost"
                        onPress={() => {
                          set(egressFormId, e.egressId)
                          set(egressFormType, e.type)
                          set(egressFormHost, e.host)
                          set(egressFormPort, String(e.port))
                          set(egressFormRegion, e.country !== 'UN' ? e.country : '')
                          set(egressFormTz, e.tz)
                        }}
                      >
                        编辑
                      </Button>
                    </Row>
                    <Text size="xs" muted>
                      {`${e.host}:${e.port} -> ${e.expectedIp} · ${e.region} (${e.tz})`}
                    </Text>
                  </Box>
                ))}
              </Stack>
            ) : (
              <Text size="xs" muted>暂无已配置出口，可在下方新增并探测。</Text>
            )}

            <Separator />

            <Text size="xs" weight="medium">新增 / 更新代理出口</Text>
            <Input
              label="出口 ID（egressId）"
              placeholder="例如 us-agy"
              value={egIdVal}
              disabled={busy}
              onChange={(v) => set(egressFormId, v)}
            />
            <Select
              label="代理类型"
              value={egTypeVal}
              options={EGRESS_TYPE_OPTIONS}
              disabled={busy}
              onChange={(v) => set(egressFormType, v === 'socks5' ? 'socks5' : 'http-connect')}
            />
            <Input
              label="代理主机（IPv4）"
              placeholder="例如 127.0.0.1"
              value={egHostVal}
              disabled={busy}
              onChange={(v) => set(egressFormHost, v)}
            />
            <Input
              label="端口（1–65535）"
              placeholder="例如 7890"
              value={egPortVal}
              disabled={busy}
              onChange={(v) => set(egressFormPort, v)}
            />
            <Input
              label="地区（可选）"
              placeholder="例如 US / JP"
              value={egRegionVal}
              disabled={busy}
              onChange={(v) => set(egressFormRegion, v)}
            />
            <Input
              label="时区（可选）"
              placeholder="例如 America/Los_Angeles"
              value={egTzVal}
              disabled={busy}
              onChange={(v) => set(egressFormTz, v)}
            />

            {egTypeVal === 'socks5' ? (
              <Stack gap="xs">
                <Input
                  label="SOCKS5 用户名（留空保留原凭据）"
                  value={egUserVal}
                  disabled={busy}
                  onChange={(v) => set(egressFormUsername, v)}
                />
                <Input
                  label="SOCKS5 密码（留空保留原凭据）"
                  type="password"
                  value={egPassVal}
                  disabled={busy}
                  onChange={(v) => set(egressFormPassword, v)}
                />
              </Stack>
            ) : null}

            <Row gap="xs" align="center">
              <Button
                size="xs"
                variant="solid"
                tone="accent"
                disabled={busy || !egIdVal.trim() || !egHostVal.trim() || !egPortVal.trim()}
                onPress={() => void handleUpsertEgress()}
              >
                探测出口 IP 并保存
              </Button>
            </Row>
          </Stack>
        </Collapsible>

        {/* 抽屉 4：并发与刷新设置 */}
        <Collapsible
          title="并发与刷新设置"
          description={`自动 ${policy.effectiveIntervalMinutes > 0 ? `~${policy.effectiveIntervalMinutes}m` : '手动'} · 单号上限 ${pool?.defaultMaxConcurrent ?? 14}`}
          open={settingsOpen}
          onChange={(open) => set(drawerSettingsOpen, open)}
        >
          <Stack gap="sm">
            <Select
              label="自动刷新间隔"
              value={pollIntervalStr}
              options={POLL_INTERVAL_OPTIONS}
              disabled={busy}
              onChange={(v) => void handlePollIntervalChange(v)}
            />

            <Text size="xs" muted>
              {policy.effectiveIntervalMinutes <= 0
                ? '当前为仅手动刷新模式，不会发起后台定时请求。'
                : policy.multiDeviceThrottled
                  ? `检测到 ${policy.activeDeviceCount} 台近 24h 活跃设备，已自动降频至约 ${policy.effectiveIntervalMinutes} 分钟（±20% 抖动）。`
                  : `当前实际周期约 ${policy.effectiveIntervalMinutes} 分钟（±20% 随机抖动），后台仅拉取轻量额度。`}
            </Text>

            <Separator />

            <Stack gap="xs">
              <Slider
                label="单账号并发上限（1–15）"
                min={1}
                max={15}
                step={1}
                showValue
                value={currentMaxConcurrent}
                disabled={busy}
                onChange={(v) => set(draftMaxConcurrent, v)}
              />
              <Row gap="xs" align="center">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || currentMaxConcurrent === (pool?.defaultMaxConcurrent ?? 14)}
                  onPress={() => void handleApplyMaxConcurrent()}
                >
                  应用并发上限
                </Button>
                <Text size="xs" muted>
                  {`当前生效：${pool?.defaultMaxConcurrent ?? 14}`}
                </Text>
              </Row>
            </Stack>

            <Separator />

            <Row justify="between" align="center" wrap>
              <Text size="xs" muted>
                {pool
                  ? `活跃租约 ${pool.totalActiveLeases}/${pool.totalCapacity} · 冷却中 ${coolingAccounts.length} 个`
                  : '暂无本地租约数据'}
              </Text>
              <Button
                size="xs"
                variant="outline"
                disabled={busy || coolingAccounts.length === 0}
                onPress={() => void handleClearCooldown()}
              >
                清除冷却
              </Button>
            </Row>

            <Separator />

            <Stack gap="xs">
              <Switch
                label="严格要求独立出口"
                checked={state.requireIndependentEgress}
                disabled={busy}
                onChange={(checked) => void handleToggleRequireIndependentEgress(checked)}
              />
              <Text size="xs" muted>
                默认关闭（允许多个账号共用同一已配置代理出口）；开启后并发池将阻断共用代理的账号组合。
              </Text>
            </Stack>
          </Stack>
        </Collapsible>
      </Stack>
    </Stack>
  )
}
