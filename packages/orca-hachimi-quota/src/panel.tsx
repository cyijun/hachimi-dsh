// Orca components panel for Gemini Janus quota monitoring, pure-local concurrency display, and account switching.
// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  EmptyState,
  Heading,
  IconButton,
  List,
  ListItem,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { AccountPoolInfo, CloudActivitySnapshot, PoolMode, QuotaState, QuotaWindow } from './protocol'

const quotaState = atom<QuotaState | null>(null)
const panelError = atom<string | null>(null)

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

function accountDescription(
  egressId: string | null,
  hasRefreshToken: boolean,
  expiresAtMs: number | null,
  poolInfo: AccountPoolInfo | null,
  poolMode: PoolMode
): string {
  const parts: string[] = []
  if (poolInfo) {
    parts.push(`并发 ${poolInfo.activeLeases}/${poolInfo.maxConcurrent}`)
    if (poolInfo.cooldownRemainingMs > 0) {
      parts.push(`冷却 ${formatCooldownSec(poolInfo.cooldownRemainingMs)}`)
    }
    if (poolMode === 'pool') {
      if (!poolInfo.enabled) {
        parts.push('池内已禁用')
      } else if (!poolInfo.independentEgressOk) {
        parts.push(`独立出口异常（${poolInfo.independentEgressReason || '不可入池'}）`)
      }
    }
  }
  if (egressId) parts.push(`出口 ${egressId}`)
  if (!hasRefreshToken) {
    parts.push('无刷新令牌')
  } else if (expiresAtMs !== null && expiresAtMs <= Date.now()) {
    parts.push('Access 已过期（下次请求自动续期）')
  } else {
    parts.push('刷新令牌有效')
  }
  return parts.join(' · ')
}

async function applyRequest(promise: Promise<QuotaState>): Promise<void> {
  set(panelError, null)
  try {
    const next = await promise
    set(quotaState, next)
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

async function handleSelectAccount(account: string): Promise<void> {
  const current = read(quotaState)
  if (!current || current.selectedAccount === account || current.switchingTo) return
  await applyRequest(plugin.request('account.select', { account }))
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
      set(quotaState, next)
    })
  )
  void applyRequest(plugin.request('quota.getState'))
}

export default function Panel() {
  const state = read(quotaState)
  const err = read(panelError)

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
  const poolMode: PoolMode = pool?.mode === 'pool' ? 'pool' : 'single'
  const selectedPoolInfo =
    state.selectedAccount && pool ? pool.accountsByEmail[state.selectedAccount] ?? null : null
  const showPoolWarnings = poolMode === 'pool' && Boolean(pool && pool.warnings.length > 0)
  const selectedMaxConcurrent = selectedPoolInfo?.maxConcurrent ?? pool?.defaultMaxConcurrent ?? 14
  const deviceHostSummary = cloud && cloud.devicesOk ? formatDeviceHosts(cloud) : ''

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="sm" align="center" wrap>
          <Heading level={2}>Janus 额度</Heading>
          <Badge tone={poolMode === 'pool' ? 'accent' : 'neutral'}>
            {poolMode === 'pool' ? '并发池' : '单账号'}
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

      {displayError ? (
        <Callout tone="warning" title="额度查询提示" icon="warning">
          <Text size="xs">{displayError}</Text>
        </Callout>
      ) : null}

      {showPoolWarnings && pool ? (
        <Callout tone="warning" title="独立出口校验异常" icon="warning">
          <Text size="xs">{pool.warnings.join('；')}</Text>
        </Callout>
      ) : null}

      {!state.selectedAccount ? (
        <EmptyState
          icon="agent"
          title="未找到已登录的 Janus 账号"
          description="请先在终端执行 gem auth login --account <email> 完成登录后重新扫描。"
        >
          <Button variant="outline" icon="refresh" onPress={() => void handleReloadAccounts()}>
            重新扫描账号
          </Button>
        </EmptyState>
      ) : (
        <Card
          title={state.selectedAccount}
          description={`仅轮询当前选中账号 · 每 ${state.pollIntervalMinutes} 分钟自动更新`}
        >
          <Stack gap="md">
            <Row gap="xs" align="center" wrap>
              <Badge tone="success">当前轮询</Badge>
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
              {poolMode === 'pool' && selectedPoolInfo && selectedPoolInfo.enabled && !selectedPoolInfo.independentEgressOk ? (
                <Badge tone="danger">独立出口异常</Badge>
              ) : null}
              {snap?.egressId ? (
                <Badge tone="neutral">
                  {snap.egressId}
                  {snap.exitIp ? ` · ${snap.exitIp}` : ''}
                </Badge>
              ) : null}
              {snap?.status ? <Badge tone={snap.status === 'allowed' ? 'neutral' : 'danger'}>{snap.status}</Badge> : null}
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
                    ? '正在通过锁出口拉取选中账号额度…'
                    : snap?.error || '暂无额度快照，点击右上角刷新。'}
                </Text>
              </Box>
            )}
          </Stack>
        </Card>
      )}

      <Separator />

      <Stack gap="sm">
        <Row justify="between" align="center">
          <Row gap="xs" align="center">
            <Heading level={3}>账号切换</Heading>
            {pool && poolMode === 'pool' ? (
              <Badge tone="neutral">
                {`池并发 ${pool.totalActiveLeases}/${pool.totalCapacity}`}
              </Badge>
            ) : null}
          </Row>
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
        <Text size="xs" muted>
          {poolMode === 'pool'
            ? '并发数与独立出口状态纯本地读取；点击其他账号仅更新默认活跃账号并只拉取新选中账号额度。'
            : '点击其他账号会更新 HACHIMI active-account.json，并只拉取新选中账号的额度。'}
        </Text>
        {state.accounts.length === 0 ? (
          <Text size="xs" muted>暂无账号。</Text>
        ) : (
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
              const hasEgressIssue =
                poolMode === 'pool' && Boolean(poolInfo && poolInfo.enabled && !poolInfo.independentEgressOk)
              return (
                <ListItem
                  key={item.account}
                  icon={isSelected ? 'check' : 'agent'}
                  title={item.account}
                  description={`${accountDescription(
                    item.egressId,
                    item.hasRefreshToken,
                    item.expiresAtMs,
                    poolInfo,
                    poolMode
                  )}${cacheSuffix}`}
                  current={isSelected}
                  disabled={busy || isSelected}
                  onPress={() => void handleSelectAccount(item.account)}
                >
                  {isSwitchingHere ? (
                    <Badge tone="accent">切换中</Badge>
                  ) : hasEgressIssue ? (
                    <Badge tone="danger">出口异常</Badge>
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
        )}
      </Stack>
    </Stack>
  )
}
