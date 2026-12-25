import {
  evaluatePoolStatus,
  gemQuotaOf,
  listGemAccounts,
  listGemConversations,
  listGemDevices,
  probeGemProfile,
  readActiveAccount,
  readGemAuth,
  resolveGemAccount,
  resolveHachimiRoot,
  writeActiveAccount,
} from '../gem-runtime/index.ts';

function formatPercent(utilization) {
  const pct = Math.round(Number(utilization || 0) * 1000) / 10;
  return `${pct}%`;
}

function formatReset(resetsAt) {
  const sec = Number(resetsAt || 0);
  if (!Number.isFinite(sec) || sec <= 0) return 'unknown';
  return new Date(sec * 1000).toISOString();
}

function formatExpiryMs(expiresAt) {
  const ms = Number(expiresAt || 0);
  if (!Number.isFinite(ms) || ms <= 0) return 'unknown';
  const iso = new Date(ms).toISOString();
  return ms <= Date.now() ? `${iso} (expired)` : iso;
}

/**
 * Discover the first configured Gem account name under `<root>/private/gem-homes/`
 * without ever reading or printing any token/secret value.
 */
export function discoverDefaultGemAccount(root) {
  const resolvedRoot = resolveHachimiRoot(root);
  return listGemAccounts(resolvedRoot)[0]?.account || null;
}

/**
 * Resolve the effective Gem account in precedence order:
 *   1. explicit per-turn/session override (`explicitAccount`)
 *   2. `<hachimiRoot>/state/active-account.json`
 *   3. `configAccount` / `process.env.HACHIMI_ACCOUNT`
 *   4. first discovered account under `<hachimiRoot>/private/gem-homes/`
 */
export function resolveEffectiveGemAccount({
  explicitAccount = null,
  root = null,
  configAccount = null,
  envAccount = undefined,
} = {}) {
  const resolvedRoot = resolveHachimiRoot(root);
  return resolveGemAccount(resolvedRoot, {
    explicitAccount,
    configAccount,
    envAccount,
  });
}

export function formatQuotaMarkdown(account, probeResult, rawEntry = null) {
  if (!probeResult?.ok) {
    return [
      '### Hachimi Gemini Quota',
      `- Account: \`${account || 'unconfigured'}\``,
      `- Status: unavailable (${probeResult?.error || 'unknown error'})`,
    ].join('\n');
  }
  const reading = probeResult.reading;
  const h5 = reading?.unifiedWindows?.five_hour || { utilization: 0, resetsAt: 0, status: 'allowed' };
  const wk = reading?.unifiedWindows?.seven_day || { utilization: 0, resetsAt: 0, status: 'allowed' };
  const tierLabel = rawEntry?.tierName ? `${probeResult.tier} (${rawEntry.tierName})` : probeResult.tier || 'unknown';
  const lines = [
    '### Hachimi Gemini Quota',
    `- Account: \`${account}\``,
    `- Tier: \`${tierLabel}\``,
    `- Overall status: \`${reading?.status || 'allowed'}\``,
    `- 5-hour window: **${formatPercent(h5.utilization)}** used (${h5.status}, resets ${formatReset(h5.resetsAt)})`,
    `- 7-day window: **${formatPercent(wk.utilization)}** used (${wk.status}, resets ${formatReset(wk.resetsAt)})`,
  ];
  return lines.join('\n');
}

export function formatAccountsMarkdown({
  root = null,
  sessionAccount = null,
  configAccount = null,
} = {}) {
  const resolvedRoot = resolveHachimiRoot(root);
  const active = readActiveAccount(resolvedRoot);
  const poolStatus = evaluatePoolStatus(resolvedRoot);
  const accounts = poolStatus.accounts;
  const effective = resolveEffectiveGemAccount({
    explicitAccount: sessionAccount,
    root: resolvedRoot,
    configAccount,
  });

  const modeLabel = poolStatus.mode === 'pool' ? '多选并发池' : '单选单账号';
  const lines = [
    '### Hachimi Accounts',
    `- Pool mode: \`${poolStatus.mode}\` (${modeLabel}, default max concurrent: \`${poolStatus.defaultMaxConcurrent}\`, active leases: \`${poolStatus.totalActiveLeases}/${poolStatus.totalCapacity}\`, requireIndependentEgress: \`${poolStatus.requireIndependentEgress ? 'true' : 'false'}\`)`,
    ...(Array.isArray(poolStatus.enabledAccounts) && poolStatus.enabledAccounts.length > 0
      ? [`- Pool enabled accounts (${poolStatus.enabledAccounts.length}): ${poolStatus.enabledAccounts.map((e) => `\`${e}\``).join(', ')}`]
      : []),
    ...(poolStatus.sharedEgressNotice && !poolStatus.requireIndependentEgress
      ? [`- Shared egress info: ${poolStatus.sharedEgressNotice}`]
      : []),
    `- Active account: \`${active || 'none'}\``,
    `- Session bound account: \`${sessionAccount || 'unbound'}\``,
    `- Effective session account: \`${effective || 'none'}\``,
  ];

  if (!accounts.length) {
    lines.push('- Configured accounts: none');
    lines.push('- Setup: run `gem auth login --account <email>` to sign in with PKCE.');
    return lines.join('\n');
  }

  lines.push('');
  for (const a of accounts) {
    const activeBadge = a.active ? ' **(active)**' : '';
    const sessionBadge = sessionAccount && a.account === sessionAccount ? ' **(session)**' : '';
    const egressLabel = a.egressId || 'default';
    const egressHealth = a.independentEgress.ok
      ? 'ok'
      : `ineligible: ${a.independentEgress.reason}`;
    const cooldownLabel =
      a.cooldownRemainingMs > 0 ? `${Math.ceil(a.cooldownRemainingMs / 1000)}s` : 'none';
    const expiryLabel = formatExpiryMs(a.expiresAt);
    lines.push(
      `- \`${a.account}\`${activeBadge}${sessionBadge} — leases: \`${a.activeLeases}/${a.maxConcurrent}\`, egress: \`${egressLabel}\` (independent: \`${egressHealth}\`), enabled: \`${a.enabled ? 'yes' : 'no'}\`, cooldown: \`${cooldownLabel}\`, expires: \`${expiryLabel}\`, refreshToken: \`${a.hasRefreshToken ? 'yes' : 'no'}\``,
    );
  }
  if (poolStatus.warnings.length > 0) {
    lines.push('');
    lines.push('#### Pool Warnings');
    for (const w of poolStatus.warnings) {
      lines.push(`- ${w}`);
    }
  }
  return lines.join('\n');
}

/**
 * Execute a `/hachimi-account` command (`list` or `use <email>`) without burning
 * any Gemini turn or exposing tokens/secrets.
 */
export function runHachimiAccountCommand({
  action = 'list',
  email = '',
  root = null,
  sessionAccount = null,
  configAccount = null,
} = {}) {
  const resolvedRoot = resolveHachimiRoot(root);

  if (action === 'list') {
    return {
      ok: true,
      changed: false,
      text: formatAccountsMarkdown({ root: resolvedRoot, sessionAccount, configAccount }),
    };
  }

  if (action === 'use') {
    const target = String(email || '').trim();
    if (!target) {
      return {
        ok: false,
        changed: false,
        text: [
          '### Hachimi Accounts',
          '- Usage: `/hachimi-account use <email>`',
        ].join('\n'),
      };
    }
    const auth = readGemAuth(resolvedRoot, target);
    if (!auth?.account) {
      const available = listGemAccounts(resolvedRoot).map((a) => `\`${a.account}\``);
      return {
        ok: false,
        changed: false,
        text: [
          '### Hachimi Accounts',
          `- Account not found: \`${target}\``,
          `- Available accounts: ${available.length ? available.join(', ') : 'none'}`,
        ].join('\n'),
      };
    }
    writeActiveAccount(resolvedRoot, auth.account);
    return {
      ok: true,
      changed: true,
      account: auth.account,
      egressId: auth.egressId ?? null,
      text: [
        '### Hachimi Active Account Updated',
        `- Active account: \`${auth.account}\``,
        `- Egress: \`${auth.egressId || 'default'}\``,
        `- Token expiry: \`${formatExpiryMs(auth.expires_at)}\``,
        '- Note: Applies to new turns and new sessions without interrupting any running turn.',
      ].join('\n'),
    };
  }

  return {
    ok: false,
    changed: false,
    text: [
      '### Hachimi Accounts',
      '- Usage: `/hachimi-account` | `/hachimi-account list` | `/hachimi-account use <email>`',
    ].join('\n'),
  };
}

/**
 * Execute a `/hachimi-quota` lookup using `gem-quota.probeGemProfile` (or an
 * injected probe function in offline tests) without burning a Gemini turn.
 */
export async function queryHachimiQuota({
  account = null,
  configAccount = null,
  root = null,
  egressId = null,
  force = false,
  probeFn = probeGemProfile,
} = {}) {
  const resolvedRoot = resolveHachimiRoot(root);
  const effectiveAccount = resolveEffectiveGemAccount({
    explicitAccount: account,
    root: resolvedRoot,
    configAccount,
  });
  if (!effectiveAccount) {
    return {
      ok: false,
      account: null,
      text: [
        '### Hachimi Gemini Quota',
        `- Root: \`${resolvedRoot}\``,
        '- Status: no authenticated Gem account found.',
        '- Setup: set `HACHIMI_ROOT` (default `~/.hachimi`) and run `gem auth login --account <email>`.',
      ].join('\n'),
    };
  }
  const result = await probeFn(effectiveAccount, { force, root: resolvedRoot, egressId });
  const raw = probeFn === probeGemProfile ? gemQuotaOf(resolvedRoot, effectiveAccount) : null;
  return {
    ok: Boolean(result?.ok),
    account: effectiveAccount,
    result,
    text: formatQuotaMarkdown(effectiveAccount, result, raw),
  };
}

function formatEpochMs(ms) {
  const n = Number(ms || 0);
  if (!Number.isFinite(n) || n <= 0) return 'unknown';
  return new Date(n).toISOString();
}

export function formatSessionsMarkdown(account, sessionsResult, devicesResult = null) {
  const lines = [
    '### Hachimi Cross-Device Sessions',
    `- Account: \`${account || 'unconfigured'}\``,
  ];

  if (!sessionsResult?.ok) {
    lines.push(`- Sessions: unavailable (${sessionsResult?.error || 'unknown error'})`);
  } else {
    const totalLabel = `${sessionsResult.totalCount}${sessionsResult.truncated ? '+' : ''}`;
    const breakdown =
      typeof sessionsResult.agentCount === 'number' && typeof sessionsResult.chatCount === 'number'
        ? ` (agent: \`${sessionsResult.agentCount}\`, chat: \`${sessionsResult.chatCount}\`)`
        : '';
    lines.push(`- Total cloud conversations: **${totalLabel}**${breakdown}`);
    lines.push(
      `- Cross-device active (in-progress): **${sessionsResult.activeCount}** (\`${sessionsResult.activeCheckMethod || 'unknown'}\`, checked \`${sessionsResult.activeCheckedCount ?? 0}/${sessionsResult.activeCandidateCount ?? 0}\`)`,
    );
    const windowMin = Math.max(1, Math.round((Number(sessionsResult.recentWindowMs) || 600000) / 60000));
    lines.push(`- Recently active (${windowMin}m): **${sessionsResult.recentActiveCount ?? 0}**`);
  }

  if (devicesResult?.ok) {
    const devs = Array.isArray(devicesResult.devices) ? devicesResult.devices : [];
    const hosts = devs.map((d) => `\`${d.host}\` (tools: ${d.toolDeclCount}, updated: ${formatEpochMs(d.updatedAtMs)})`);
    lines.push(`- Registered devices: **${devicesResult.deviceCount ?? devs.length}**${hosts.length ? ` — ${hosts.join(', ')}` : ''}`);
  } else if (devicesResult?.error) {
    lines.push(`- Registered devices: unavailable (${devicesResult.error})`);
  }

  if (sessionsResult?.ok) {
    const top = (Array.isArray(sessionsResult.sessions) ? sessionsResult.sessions : []).slice(0, 5);
    lines.push('');
    lines.push(`#### Latest ${top.length} Conversations`);
    if (!top.length) {
      lines.push('- (none)');
    } else {
      for (const s of top) {
        const title = String(s.title || '(untitled)').replace(/\s+/g, ' ').trim().slice(0, 80);
        const hostPart = s.deviceHost ? ` · \`${s.deviceHost}\`` : '';
        lines.push(`- \`[${s.status}]\` **${title}** — \`${s.cid}\` · ${formatEpochMs(s.updatedAtMs)}${hostPart}`);
      }
    }
  }

  return lines.join('\n');
}

/**
 * Execute a `/hachimi-sessions` lookup via native read-only gRPC (`ListConversations` + `ListDevices`)
 * without burning any Gemini turn or exposing tokens/secrets.
 */
export async function queryHachimiSessions({
  account = null,
  configAccount = null,
  root = null,
  egressId = null,
  limit = 5,
  maxPages = 10,
  listConversationsFn = listGemConversations,
  listDevicesFn = listGemDevices,
} = {}) {
  const resolvedRoot = resolveHachimiRoot(root);
  const effectiveAccount = resolveEffectiveGemAccount({
    explicitAccount: account,
    root: resolvedRoot,
    configAccount,
  });
  if (!effectiveAccount) {
    return {
      ok: false,
      account: null,
      text: [
        '### Hachimi Cross-Device Sessions',
        `- Root: \`${resolvedRoot}\``,
        '- Status: no authenticated Gem account found.',
        '- Setup: set `HACHIMI_ROOT` (default `~/.hachimi`) and run `gem auth login --account <email>`.',
      ].join('\n'),
    };
  }

  const [sessSettled, devSettled] = await Promise.allSettled([
    listConversationsFn({
      root: resolvedRoot,
      account: effectiveAccount,
      egressId,
      limit,
      maxPages,
      includeActiveCheck: true,
    }),
    listDevicesFn({
      root: resolvedRoot,
      account: effectiveAccount,
      egressId,
    }),
  ]);

  const sessionsResult =
    sessSettled.status === 'fulfilled'
      ? sessSettled.value
      : { ok: false, error: sessSettled.reason instanceof Error ? sessSettled.reason.message : String(sessSettled.reason) };
  const devicesResult =
    devSettled.status === 'fulfilled'
      ? devSettled.value
      : { ok: false, error: devSettled.reason instanceof Error ? devSettled.reason.message : String(devSettled.reason) };

  return {
    ok: Boolean(sessionsResult?.ok),
    account: effectiveAccount,
    sessions: sessionsResult,
    devices: devicesResult,
    text: formatSessionsMarkdown(effectiveAccount, sessionsResult, devicesResult),
  };
}
