import { randomUUID } from 'node:crypto';
import {
  acquirePoolLease,
  evaluatePoolStatus,
  GEM_DEFAULT_EFFORT,
  GEM_DEFAULT_MODEL,
  isJanusConcurrencyLimitError,
  launchGem,
  listGemAccounts,
  POOL_DEFAULT_COOLDOWN_MS,
  POOL_DEFAULT_LEASE_HEARTBEAT_MS,
  POOL_DEFAULT_LEASE_TTL_MS,
  readPoolConfig,
  recordPoolAccountUsed,
  resolveHachimiRoot,
  selectPoolAccount,
  setAccountCooldown,
} from '../gem-runtime/index.ts';
import { HACHIMI_PROVIDER } from './catalog.mjs';
import {
  AcpPromptValidationError,
  acpPromptToGemEnvelope,
  createGemEventMapper,
  extractPlainPromptText,
} from './events.mjs';
import { createPermissionGate, normalizePermissionMode } from './permissions.mjs';
import {
  queryHachimiQuota,
  queryHachimiSessions,
  resolveEffectiveGemAccount,
  runHachimiAccountCommand,
} from './quota.mjs';
import { createSessionStore } from './session.mjs';

const DEFAULT_CANCEL_DRAIN_MS = 4000;
const DEFAULT_PERMISSION_TIMEOUT_MS = 10 * 60 * 1000;
const QUOTA_CMD_RE = /^\/hachimi-quota(?:\s+(.*))?$/i;
const ACCOUNT_CMD_RE = /^\/hachimi-account(?:\s+(.*))?$/i;
const SESSIONS_CMD_RE = /^\/hachimi-sessions(?:\s+(.*))?$/i;

function parseModelConfigValue(configOptions) {
  if (!Array.isArray(configOptions)) return null;
  const opt = configOptions.find((o) => o && o.id === 'model');
  if (!opt || typeof opt.currentValue !== 'string') return null;
  try {
    const parsed = JSON.parse(opt.currentValue);
    if (Array.isArray(parsed) && parsed.length === 2) {
      return { provider: String(parsed[0]), model: String(parsed[1]) };
    }
  } catch {}
  return null;
}

function parseEffortConfigValue(configOptions) {
  if (!Array.isArray(configOptions)) return null;
  const opt = configOptions.find((o) => o && o.id === 'reasoning_effort');
  if (!opt || typeof opt.currentValue !== 'string') return null;
  return opt.currentValue || null;
}

function parseQuotaCommand(text) {
  const m = QUOTA_CMD_RE.exec(String(text || '').trim());
  if (!m) return null;
  const rest = String(m[1] || '').trim();
  const tokens = rest ? rest.split(/\s+/).filter(Boolean) : [];
  let force = false;
  let account = null;
  for (const tok of tokens) {
    if (tok === '--force' || tok === '-f') force = true;
    else if (!tok.startsWith('-') && !account) account = tok;
  }
  return { force, account };
}

function parseAccountCommand(text) {
  const m = ACCOUNT_CMD_RE.exec(String(text || '').trim());
  if (!m) return null;
  const rest = String(m[1] || '').trim();
  const tokens = rest ? rest.split(/\s+/).filter(Boolean) : [];
  if (!tokens.length || tokens[0].toLowerCase() === 'list') {
    return { action: 'list', email: '' };
  }
  if (tokens[0].toLowerCase() === 'use') {
    return { action: 'use', email: tokens[1] || '' };
  }
  return { action: 'usage', email: '' };
}

function parseSessionsCommand(text) {
  const m = SESSIONS_CMD_RE.exec(String(text || '').trim());
  if (!m) return null;
  const rest = String(m[1] || '').trim();
  const tokens = rest ? rest.split(/\s+/).filter(Boolean) : [];
  let account = null;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '--account' && tokens[i + 1] && !tokens[i + 1].startsWith('-')) {
      account = tokens[++i];
    } else if (tok.startsWith('--account=')) {
      account = tok.slice('--account='.length).trim() || null;
    } else if (!tok.startsWith('-') && !account) {
      account = tok;
    }
  }
  return { account };
}

function jsonRpcError(id, code, message) {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message },
  };
}

/**
 * Bidirectional ACP JSON-RPC stream router wrapping `dsh-acp`.
 *
 * - Routes `hachimi/*` sessions to Janus `gem-runner` (injectable via `runnerFactory`)
 *   with fail-closed permission gating (`session/request_permission`), atomic
 *   session persistence (`session.mjs`), multimodal input + structured diff/WebSearch
 *   updates (`events.mjs`), serialized turn cancellation, and `/hachimi-quota`.
 * - Passes all non-`hachimi` sessions untouched through to `dsh-acp` and DSH's
 *   default Agent Loop.
 */
export function createHachimiAcpRouter({
  wire,
  config = {},
  sessionStore = createSessionStore(config.stateDir),
  runnerFactory = launchGem,
  quotaFn = queryHachimiQuota,
  sessionsFn = queryHachimiSessions,
  logger = console,
  cancelDrainMs = DEFAULT_CANCEL_DRAIN_MS,
  permissionTimeoutMs = DEFAULT_PERMISSION_TIMEOUT_MS,
  leaseHeartbeatMs = config.leaseHeartbeatMs ?? POOL_DEFAULT_LEASE_HEARTBEAT_MS,
  leaseTtlMs = config.leaseTtlMs ?? POOL_DEFAULT_LEASE_TTL_MS,
  poolCooldownMs = config.poolCooldownMs ?? POOL_DEFAULT_COOLDOWN_MS,
} = {}) {
  if (!wire?.readable || !wire?.writable) {
    throw new Error('createHachimiAcpRouter requires a bidirectional ACP stream { readable, writable }');
  }

  const wireWriter = wire.writable.getWriter();
  let writeTail = Promise.resolve();
  let closed = false;

  const sendToClient = (msg) => {
    const next = writeTail.then(() => {
      if (closed) return;
      return wireWriter.write(msg);
    });
    writeTail = next.catch((err) => {
      logger?.warn?.(`dsh-hachimi: write to ACP client failed: ${String(err)}`);
    });
    return next;
  };

  const drainClientWrites = () => writeTail;

  // Pending requests forwarded from client -> dsh-acp so we can inspect responses
  const pendingDownstream = new Map(); // id -> { method, params }
  // Pending server-initiated requests (e.g. session/request_permission) -> client
  const pendingClientRequests = new Map(); // id -> { sessionId, resolve, reject, timer }
  // Per-session runtime state
  const sessions = new Map(); // acpSessionId -> SessionRuntime

  function getOrCreateSession(acpSessionId, initial = {}) {
    let s = sessions.get(acpSessionId);
    if (!s) {
      const persisted = sessionStore.get(acpSessionId) || {};
      s = {
        acpSessionId,
        cwd: initial.cwd || persisted.cwd || process.cwd(),
        provider: initial.provider || null,
        model: initial.model || persisted.model || GEM_DEFAULT_MODEL,
        effort: initial.effort || persisted.effort || GEM_DEFAULT_EFFORT,
        permissionMode: normalizePermissionMode(
          initial.permissionMode ||
            persisted.permissionMode ||
            config.permissionMode ||
            process.env.HACHIMI_DSH_PERMISSION_MODE ||
            'ask',
        ),
        account: initial.account || persisted.account || '',
        egressId: initial.egressId ?? persisted.egressId ?? null,
        gemConvId: persisted.gemConvId ?? null,
        lastReqId: persisted.lastReqId ?? null,
        lastRespId: persisted.lastRespId ?? null,
        usedCtx: Number(persisted.usedCtx || 0),
        runner: null,
        runnerAccount: null,
        permissionGate: null,
        turnEpoch: 0,
        activeTurn: null,
        turnChain: Promise.resolve(),
      };
      sessions.set(acpSessionId, s);
    }
    return s;
  }

  function resolveSessionAccount(s, explicitAccount = null) {
    const root = resolveHachimiRoot(config.hachimiRoot);
    return resolveEffectiveGemAccount({
      explicitAccount: explicitAccount || s?.account || null,
      root,
      configAccount: config.account || null,
    });
  }

  function persistSession(s) {
    sessionStore.save(s.acpSessionId, {
      gemConvId: s.gemConvId,
      lastReqId: s.lastReqId,
      lastRespId: s.lastRespId,
      account: s.account || null,
      egressId: s.egressId ?? null,
      model: s.model,
      effort: s.effort,
      permissionMode: s.permissionMode,
      cwd: s.cwd,
      usedCtx: s.usedCtx,
    });
  }

  function applyConfigOptionsToSession(s, configOptions) {
    const modelSel = parseModelConfigValue(configOptions);
    const effortSel = parseEffortConfigValue(configOptions);
    if (modelSel) {
      s.provider = modelSel.provider;
      if (modelSel.provider === HACHIMI_PROVIDER) {
        s.model = modelSel.model;
      }
    }
    if (effortSel !== null) {
      s.effort = effortSel;
    }
    persistSession(s);
    if (s.runner && s.provider === HACHIMI_PROVIDER && typeof s.runner.applyLive === 'function') {
      Promise.resolve(
        s.runner.applyLive({
          gemModel: s.model,
          gemEffort: s.effort,
        }),
      ).catch(() => {});
    }
  }

  function cancelPendingPermissionsForSession(sessionId, reason = 'cancelled') {
    for (const [reqId, entry] of [...pendingClientRequests.entries()]) {
      if (entry.sessionId !== sessionId) continue;
      clearTimeout(entry.timer);
      pendingClientRequests.delete(reqId);
      entry.resolve({ outcome: { outcome: 'cancelled', reason } });
    }
  }

  function requestClientPermission(sessionId, params) {
    if (closed) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    }
    const id = `hachimi_perm_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingClientRequests.delete(id)) {
          resolve({ outcome: { outcome: 'cancelled' } });
        }
      }, permissionTimeoutMs);
      timer.unref?.();

      pendingClientRequests.set(id, { sessionId, resolve, reject, timer });
      sendToClient({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params,
      }).catch((err) => {
        if (pendingClientRequests.delete(id)) {
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  function releaseTurnLease(turn) {
    if (!turn?.lease) return;
    const lease = turn.lease;
    turn.lease = null;
    try {
      lease.release();
    } catch {}
  }

  function finishAttempt(turn, outcome) {
    if (!turn || turn.settled) return;
    if (typeof turn.resolveAttempt === 'function') {
      const fn = turn.resolveAttempt;
      turn.resolveAttempt = null;
      fn(outcome);
    } else if (outcome.kind === 'result') {
      settleTurnResult(turn.session, turn, outcome.result);
    } else {
      settleTurnError(turn.session, turn, outcome.detail);
    }
  }

  function closeIdleRunner(s) {
    const oldRunner = s.runner;
    s.runner = null;
    s.runnerAccount = null;
    if (oldRunner) {
      try {
        if (typeof oldRunner.close === 'function') oldRunner.close();
        else if (typeof oldRunner.killNow === 'function') oldRunner.killNow();
      } catch {}
    }
  }

  function ensureRunner(s, overrides = {}) {
    const root = resolveHachimiRoot(config.hachimiRoot);
    const effectiveAccount =
      overrides.account !== undefined
        ? String(overrides.account || '')
        : resolveSessionAccount(s) || '';
    const effectiveEgressId =
      overrides.egressId !== undefined
        ? overrides.egressId
        : (s.egressId ?? config.egressId ?? process.env.HACHIMI_EGRESS_ID ?? null);

    if (s.runner) {
      if (effectiveAccount && s.runnerAccount && s.runnerAccount !== effectiveAccount) {
        closeIdleRunner(s);
        s.gemConvId = null;
        s.lastReqId = null;
        s.lastRespId = null;
        persistSession(s);
      } else {
        return s.runner;
      }
    }

    if (!s.permissionGate) {
      s.permissionGate = createPermissionGate({
        sessionId: s.acpSessionId,
        getMode: () => s.permissionMode,
        drainUpdates: drainClientWrites,
        requestPermission: (params) => requestClientPermission(s.acpSessionId, params),
      });
    }

    let runnerRef = null;
    const runner = runnerFactory({
      root,
      sessionId: s.acpSessionId,
      cwd: s.cwd,
      model: s.model,
      resume: Boolean(s.gemConvId),
      ...(s.gemConvId
        ? {
            initialConv: {
              cid: s.gemConvId,
              rid: s.lastReqId || '',
              rcid: s.lastRespId || '',
            },
          }
        : {}),
      permissionMode: s.permissionMode,
      beforeToolExecute: s.permissionGate,
      officialAuth: {
        accountEmail: effectiveAccount || undefined,
        egressId: effectiveEgressId,
        gemModel: s.model,
        gemEffort: s.effort,
      },
      onEvent(ev) {
        if (runnerRef && s.runner !== runnerRef) return;
        handleRunnerEvent(s, ev);
      },
      onError(err) {
        if (runnerRef && s.runner !== runnerRef) return;
        const turn = s.activeTurn;
        if (turn && !turn.settled) {
          const msg = err instanceof Error ? err.message : String(err);
          finishAttempt(turn, { kind: 'error', detail: msg });
        }
      },
      onExit(info) {
        if (runnerRef && s.runner !== runnerRef) return;
        if (s.runner === runnerRef) {
          s.runner = null;
          s.runnerAccount = null;
        }
        const turn = s.activeTurn;
        if (turn && !turn.settled) {
          if (turn.cancelled) {
            finishAttempt(turn, { kind: 'result', result: { stopReason: 'cancelled' } });
          } else {
            const detail = info?.stderr || `Gem runner exited unexpectedly (code=${info?.code ?? 'null'})`;
            finishAttempt(turn, { kind: 'error', detail });
          }
        }
      },
    });
    runnerRef = runner;
    s.runner = runner;
    s.runnerAccount = effectiveAccount || null;
    return runner;
  }

  function handleRunnerEvent(s, ev) {
    if (!ev || typeof ev !== 'object') return;

    // Persist Janus conversation identity even on metadata frames
    if (ev.type === 'conversation_id' && ev.conversationId) {
      s.gemConvId = String(ev.conversationId);
      if (ev.requestId) s.lastReqId = String(ev.requestId);
      if (ev.responseId) s.lastRespId = String(ev.responseId);
      persistSession(s);
    } else if (ev.type === 'system' && ev.subtype === 'init') {
      if (ev.gem_cid) s.gemConvId = String(ev.gem_cid);
      if (ev.gem_account && !s.account) s.account = String(ev.gem_account);
      if (ev.gem_egress && !s.egressId) s.egressId = String(ev.gem_egress);
      persistSession(s);
    } else if (ev.type === 'opusex_usage_update' && ev.usage) {
      s.usedCtx = Number(ev.usage.input_tokens || 0) + Number(ev.usage.output_tokens || 0);
      persistSession(s);
    }

    const turn = s.activeTurn;
    if (!turn || turn.settled || turn.cancelled || s.turnEpoch !== turn.epoch) {
      // Suppress stale late updates after cancel or turn settlement
      return;
    }

    if (ev.type === 'result') {
      if (ev.is_error) {
        const detail =
          Array.isArray(ev.errors) && ev.errors.length
            ? ev.errors.join('; ')
            : 'Gemini turn failed';
        finishAttempt(turn, { kind: 'error', detail });
      } else if (ev.subtype === 'error_during_execution' && turn.cancelled) {
        finishAttempt(turn, { kind: 'result', result: { stopReason: 'cancelled' } });
      } else {
        finishAttempt(turn, { kind: 'result', result: { stopReason: 'end_turn' } });
      }
      return;
    }

    const updates = turn.mapper.mapEvent(ev);
    for (const update of updates) {
      if (turn.cancelled || turn.settled || s.turnEpoch !== turn.epoch) break;
      sendToClient({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: s.acpSessionId,
          update,
        },
      });
    }
  }

  function settleTurnResult(s, turn, result) {
    if (turn.settled) return;
    turn.settled = true;
    releaseTurnLease(turn);
    if (typeof turn.resolveAttempt === 'function') {
      const fn = turn.resolveAttempt;
      turn.resolveAttempt = null;
      fn({ kind: 'result', result });
    }
    if (s.activeTurn === turn) s.activeTurn = null;
    drainClientWrites().finally(() => {
      sendToClient({
        jsonrpc: '2.0',
        id: turn.promptId,
        result,
      }).finally(() => {
        turn.resolveDone();
      });
    });
  }

  function settleTurnError(s, turn, detail) {
    if (turn.settled) return;
    turn.settled = true;
    releaseTurnLease(turn);
    if (typeof turn.resolveAttempt === 'function') {
      const fn = turn.resolveAttempt;
      turn.resolveAttempt = null;
      fn({ kind: 'error', detail });
    }
    if (s.activeTurn === turn) s.activeTurn = null;
    drainClientWrites().finally(() => {
      sendToClient(jsonRpcError(turn.promptId, -32603, `turn failed: ${detail}`)).finally(() => {
        turn.resolveDone();
      });
    });
  }

  async function cancelActiveHachimiTurn(s) {
    const turn = s.activeTurn;
    if (!turn || turn.settled) return false;
    if (turn.cancellingPromise) {
      await turn.cancellingPromise;
      return true;
    }

    // Immediately bump epoch & mark cancelled so zero late frames escape
    turn.cancelled = true;
    s.turnEpoch += 1;
    cancelPendingPermissionsForSession(s.acpSessionId, 'turn cancelled');

    turn.cancellingPromise = (async () => {
      const runner = s.runner;
      if (runner) {
        try {
          if (typeof runner.softInterrupt === 'function') {
            await Promise.race([
              Promise.resolve(runner.softInterrupt(cancelDrainMs)),
              new Promise((r) => setTimeout(r, cancelDrainMs + 100).unref?.()),
            ]);
          } else if (typeof runner.interrupt === 'function') {
            await Promise.race([
              Promise.resolve(runner.interrupt()),
              new Promise((r) => setTimeout(r, cancelDrainMs).unref?.()),
            ]);
          }
        } catch (err) {
          logger?.warn?.(`dsh-hachimi: interrupt failed during cancel: ${String(err)}`);
        }
      }
      settleTurnResult(s, turn, { stopReason: 'cancelled' });
      await turn.done;
    })();

    await turn.cancellingPromise;
    return true;
  }

  async function handleQuotaSlashCommand(s, msg, cmd) {
    try {
      const root = resolveHachimiRoot(config.hachimiRoot);
      const resolvedAccount = resolveSessionAccount(s, cmd.account);
      const res = await quotaFn({
        account: resolvedAccount,
        configAccount: config.account || null,
        root,
        egressId: s.egressId ?? config.egressId ?? process.env.HACHIMI_EGRESS_ID ?? null,
        force: cmd.force,
      });
      await sendToClient({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: s.acpSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: res.text },
          },
        },
      });
      await sendToClient({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await sendToClient(jsonRpcError(msg.id, -32603, `quota check failed: ${detail}`));
    }
  }

  async function handleAccountSlashCommand(s, msg, cmd) {
    try {
      const root = resolveHachimiRoot(config.hachimiRoot);
      const res = runHachimiAccountCommand({
        action: cmd.action,
        email: cmd.email,
        root,
        sessionAccount: s.account || null,
        configAccount: config.account || null,
      });
      if (res.changed && res.account) {
        const prevAccount = s.account || s.runnerAccount || '';
        s.account = res.account;
        if (res.egressId) {
          s.egressId = res.egressId;
        } else {
          s.egressId = null;
        }
        if (!s.activeTurn && prevAccount && prevAccount !== res.account) {
          s.gemConvId = null;
          s.lastReqId = null;
          s.lastRespId = null;
        }
        persistSession(s);
      }
      await sendToClient({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: s.acpSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: res.text },
          },
        },
      });
      await sendToClient({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await sendToClient(jsonRpcError(msg.id, -32603, `account command failed: ${detail}`));
    }
  }

  async function handleSessionsSlashCommand(s, msg, cmd) {
    try {
      const root = resolveHachimiRoot(config.hachimiRoot);
      const resolvedAccount = resolveSessionAccount(s, cmd.account);
      const res = await sessionsFn({
        account: resolvedAccount,
        configAccount: config.account || null,
        root,
        egressId: s.egressId ?? config.egressId ?? process.env.HACHIMI_EGRESS_ID ?? null,
      });
      await sendToClient({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: s.acpSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: res.text },
          },
        },
      });
      await sendToClient({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await sendToClient(jsonRpcError(msg.id, -32603, `sessions check failed: ${detail}`));
    }
  }

  function enqueueHachimiPrompt(s, msg) {
    const plainText = extractPlainPromptText(msg.params?.prompt);
    const accountCmd = parseAccountCommand(plainText);
    if (accountCmd) {
      // Zero Gemini turns and never kills or blocks behind an active turn
      handleAccountSlashCommand(s, msg, accountCmd).catch(() => {});
      return;
    }

    const quotaCmd = parseQuotaCommand(plainText);
    if (quotaCmd) {
      s.turnChain = s.turnChain
        .then(() => handleQuotaSlashCommand(s, msg, quotaCmd))
        .catch(() => {});
      return;
    }

    const sessionsCmd = parseSessionsCommand(plainText);
    if (sessionsCmd) {
      // Zero Gemini turns and never interrupts or waits on an active turn
      handleSessionsSlashCommand(s, msg, sessionsCmd).catch(() => {});
      return;
    }

    let envelope;
    try {
      envelope = acpPromptToGemEnvelope(msg.params?.prompt);
    } catch (err) {
      const code = err instanceof AcpPromptValidationError ? -32602 : -32603;
      sendToClient(jsonRpcError(msg.id, code, err instanceof Error ? err.message : String(err)));
      return;
    }

    // If an earlier turn is still active on this session, cleanly abort & drain it before starting the new turn
    const preCancel = s.activeTurn && !s.activeTurn.settled ? cancelActiveHachimiTurn(s) : Promise.resolve();

    s.turnChain = s.turnChain
      .then(() => preCancel)
      .then(async () => {
        if (closed) {
          await sendToClient(jsonRpcError(msg.id, -32603, 'ACP bridge is closed'));
          return;
        }
        const epoch = ++s.turnEpoch;
        let resolveDone;
        const done = new Promise((r) => {
          resolveDone = r;
        });
        const turn = {
          session: s,
          epoch,
          promptId: msg.id,
          cancelled: false,
          settled: false,
          cancellingPromise: null,
          lease: null,
          resolveAttempt: null,
          mapper: createGemEventMapper({ cwd: s.cwd }),
          done,
          resolveDone,
        };
        s.activeTurn = turn;

        const root = resolveHachimiRoot(config.hachimiRoot);
        const poolCfg = readPoolConfig(root);
        const isPoolMode = poolCfg.mode === 'pool';
        const hadGemConvBeforeTurn = Boolean(s.gemConvId);
        const initiallyBoundAccount = s.account || '';
        const attemptedAccounts = new Set();
        const maxAttempts = isPoolMode ? Math.max(2, listGemAccounts(root).length + 2) : 1;
        let lastError = null;

        try {
          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            if (closed || turn.cancelled || turn.settled) break;

            let targetAccount = '';
            let targetEgressId = null;
            let targetMaxConcurrent = poolCfg.defaultMaxConcurrent;

            if (isPoolMode) {
              if (s.account && attempt === 0) {
                // Strict session affinity: keep the session's bound account
                const poolStatus = evaluatePoolStatus(root, { leaseTtlMs });
                const acctStatus = poolStatus.accounts.find((a) => a.account === s.account) || null;
                targetAccount = s.account;
                targetEgressId = s.egressId ?? acctStatus?.egressId ?? null;
                targetMaxConcurrent = acctStatus?.maxConcurrent ?? poolCfg.defaultMaxConcurrent;
              } else {
                const pick = selectPoolAccount(root, {
                  excludeAccounts: attemptedAccounts,
                  leaseTtlMs,
                });
                if (!pick.selected) {
                  const detail = lastError
                    ? `${lastError} (pool overflow exhausted: ${pick.reason})`
                    : `pool scheduling failed: ${pick.reason}`;
                  if (!initiallyBoundAccount && !s.gemConvId) {
                    s.account = '';
                    s.egressId = null;
                    persistSession(s);
                  }
                  settleTurnError(s, turn, detail);
                  break;
                }
                targetAccount = pick.selected.account;
                targetEgressId = pick.selected.egressId ?? null;
                targetMaxConcurrent = pick.selected.maxConcurrent;
                s.account = targetAccount;
                s.egressId = targetEgressId;
                persistSession(s);
              }
            } else {
              // Single mode (or unconfigured account-pool.json): 100% original active-account.json precedence
              targetAccount = resolveSessionAccount(s) || '';
              targetEgressId = s.egressId ?? config.egressId ?? process.env.HACHIMI_EGRESS_ID ?? null;
            }

            if (targetAccount) {
              attemptedAccounts.add(targetAccount);
              const leaseRes = acquirePoolLease(root, {
                account: targetAccount,
                sessionId: s.acpSessionId,
                turnId: `${turn.epoch}_${attempt}_${randomUUID().slice(0, 8)}`,
                maxConcurrent: targetMaxConcurrent,
                enforceLimit: isPoolMode,
                heartbeatIntervalMs: leaseHeartbeatMs,
                leaseTtlMs,
              });
              if (!leaseRes.acquired) {
                if (isPoolMode && !hadGemConvBeforeTurn && !s.gemConvId && !initiallyBoundAccount) {
                  lastError = `Account ${targetAccount} reached concurrency limit (${leaseRes.activeLeases}/${leaseRes.maxConcurrent})`;
                  continue;
                }
                settleTurnError(
                  s,
                  turn,
                  `Account ${targetAccount} reached concurrency limit (${leaseRes.activeLeases}/${leaseRes.maxConcurrent})`,
                );
                break;
              }
              turn.lease = leaseRes;
              if (isPoolMode) {
                try {
                  recordPoolAccountUsed(root, targetAccount);
                } catch {}
              }
            }

            let resolveAttempt;
            const attemptOutcome = new Promise((r) => {
              resolveAttempt = r;
            });
            turn.resolveAttempt = resolveAttempt;
            turn.mapper = createGemEventMapper({ cwd: s.cwd });

            try {
              const runner = ensureRunner(s, {
                account: targetAccount,
                egressId: targetEgressId,
              });
              if (typeof runner.applyLive === 'function') {
                await runner.applyLive({ gemModel: s.model, gemEffort: s.effort });
              }
              await runner.startTurn(envelope);
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              finishAttempt(turn, { kind: 'error', detail });
            }

            const outcome = await attemptOutcome;
            turn.resolveAttempt = null;
            releaseTurnLease(turn);

            if (turn.settled || turn.cancelled || closed) {
              break;
            }

            if (outcome.kind === 'result') {
              settleTurnResult(s, turn, outcome.result);
              break;
            }

            const detail = outcome.detail || 'Gemini turn failed';
            const canOverflow =
              isPoolMode &&
              !hadGemConvBeforeTurn &&
              !s.gemConvId &&
              isJanusConcurrencyLimitError(detail);

            if (canOverflow && targetAccount) {
              try {
                setAccountCooldown(root, targetAccount, {
                  durationMs: poolCooldownMs,
                  reason: detail,
                });
              } catch {}
              closeIdleRunner(s);
              lastError = detail;
              continue;
            }

            settleTurnError(s, turn, detail);
            break;
          }

          if (!turn.settled) {
            releaseTurnLease(turn);
            if (!initiallyBoundAccount && !s.gemConvId && isPoolMode) {
              s.account = '';
              s.egressId = null;
              persistSession(s);
            }
            settleTurnError(s, turn, lastError || 'pool scheduling exhausted');
          }
        } finally {
          releaseTurnLease(turn);
        }
        await done;
      })
      .catch((err) => {
        logger?.warn?.(`dsh-hachimi: prompt chain error: ${String(err)}`);
      });
  }

  async function closeSessionRunner(sessionId) {
    const s = sessions.get(sessionId);
    if (!s) return;
    await cancelActiveHachimiTurn(s);
    cancelPendingPermissionsForSession(sessionId, 'session closed');
    closeIdleRunner(s);
    sessions.delete(sessionId);
  }

  async function closeAll() {
    if (closed) return;
    closed = true;
    for (const [reqId, entry] of [...pendingClientRequests.entries()]) {
      clearTimeout(entry.timer);
      pendingClientRequests.delete(reqId);
      entry.resolve({ outcome: { outcome: 'cancelled' } });
    }
    await Promise.allSettled([...sessions.keys()].map((sid) => closeSessionRunner(sid)));
    try {
      await writeTail;
    } catch {}
    try {
      wireWriter.releaseLock();
    } catch {}
  }

  // Outbound stream from dsh-acp -> ACP client
  const fromDshWritable = new WritableStream({
    async write(msg) {
      if (msg && msg.id != null && pendingDownstream.has(msg.id)) {
        const req = pendingDownstream.get(msg.id);
        pendingDownstream.delete(msg.id);

        if (req.method === 'initialize' && msg.result && typeof msg.result === 'object') {
          const caps = msg.result.agentCapabilities || {};
          msg = {
            ...msg,
            result: {
              ...msg.result,
              agentCapabilities: {
                ...caps,
                loadSession: true,
                promptCapabilities: {
                  ...(caps.promptCapabilities || {}),
                  image: true,
                },
              },
            },
          };
        } else if (req.method === 'session/new' && msg.result?.sessionId) {
          const s = getOrCreateSession(msg.result.sessionId, { cwd: req.params?.cwd });
          if (req.params?.cwd) s.cwd = req.params.cwd;
          applyConfigOptionsToSession(s, msg.result.configOptions);
        } else if ((req.method === 'session/resume' || req.method === 'session/load') && msg.result) {
          const sid = req.params?.sessionId;
          if (sid) {
            const s = getOrCreateSession(sid, { cwd: req.params?.cwd });
            if (req.params?.cwd) s.cwd = req.params.cwd;
            applyConfigOptionsToSession(s, msg.result.configOptions);
          }
        } else if (req.method === 'session/set_config_option' && msg.result?.configOptions) {
          const sid = req.params?.sessionId;
          if (sid) {
            const s = getOrCreateSession(sid);
            applyConfigOptionsToSession(s, msg.result.configOptions);
          }
        }
      }
      await sendToClient(msg);
    },
    close() {
      return closeAll();
    },
    abort() {
      return closeAll();
    },
  });

  // Inbound stream from ACP client -> router -> dsh-acp
  const toDshReadable = new ReadableStream({
    start(controller) {
      const reader = wire.readable.getReader();
      (async () => {
        try {
          while (true) {
            const { done, value: msg } = await reader.read();
            if (done) break;
            if (!msg || typeof msg !== 'object') {
              controller.enqueue(msg);
              continue;
            }

            // 1. Response to a server-initiated request (e.g. session/request_permission)
            if (msg.method === undefined && msg.id != null && pendingClientRequests.has(msg.id)) {
              const entry = pendingClientRequests.get(msg.id);
              pendingClientRequests.delete(msg.id);
              clearTimeout(entry.timer);
              if (msg.error) {
                entry.reject(new Error(msg.error.message || 'ACP client request error'));
              } else {
                entry.resolve(msg.result);
              }
              continue;
            }

            // 2. session/set_mode (track Orca/ACP active permission mode per session)
            if (msg.method === 'session/set_mode') {
              const sid = msg.params?.sessionId;
              const modeId = msg.params?.modeId;
              if (!sid || !sessions.has(sid)) {
                sendToClient(jsonRpcError(msg.id, -32602, `unknown session: ${String(sid || '')}`));
              } else {
                const s = sessions.get(sid);
                s.permissionMode = normalizePermissionMode(modeId);
                persistSession(s);
                sendToClient({ jsonrpc: '2.0', id: msg.id, result: {} });
              }
              continue;
            }

            // 3. session/cancel
            if (msg.method === 'session/cancel') {
              const sid = msg.params?.sessionId;
              const s = sid ? sessions.get(sid) : null;
              if (s?.activeTurn && !s.activeTurn.settled) {
                cancelActiveHachimiTurn(s);
                continue;
              }
              controller.enqueue(msg);
              continue;
            }

            // 4. session/close (clean up Hachimi runner before forwarding to dsh-acp)
            if (msg.method === 'session/close') {
              const sid = msg.params?.sessionId;
              if (sid && sessions.has(sid)) {
                await closeSessionRunner(sid);
              }
              if (msg.id != null) {
                pendingDownstream.set(msg.id, { method: msg.method, params: msg.params });
              }
              controller.enqueue(msg);
              continue;
            }

            // 5. session/load -> translate to session/resume for dsh-acp 0.3.0-rc.4
            if (msg.method === 'session/load') {
              if (msg.id != null) {
                pendingDownstream.set(msg.id, { method: 'session/load', params: msg.params });
              }
              controller.enqueue({
                ...msg,
                method: 'session/resume',
              });
              continue;
            }

            // 6. session/prompt
            if (msg.method === 'session/prompt') {
              const sid = msg.params?.sessionId;
              const s = sid ? sessions.get(sid) : null;
              const plainText = extractPlainPromptText(msg.params?.prompt);
              const isQuotaCmd = QUOTA_CMD_RE.test(plainText.trim());
              const isAccountCmd = ACCOUNT_CMD_RE.test(plainText.trim());
              const isSessionsCmd = SESSIONS_CMD_RE.test(plainText.trim());
              if (s && (s.provider === HACHIMI_PROVIDER || isQuotaCmd || isAccountCmd || isSessionsCmd)) {
                enqueueHachimiPrompt(s, msg);
                continue;
              }
              if (msg.id != null) {
                pendingDownstream.set(msg.id, { method: msg.method, params: msg.params });
              }
              controller.enqueue(msg);
              continue;
            }

            // 7. Pass all other requests (initialize, session/new, session/resume, session/list, session/set_config_option, etc.) to dsh-acp
            if (msg.id != null) {
              pendingDownstream.set(msg.id, { method: msg.method, params: msg.params });
            }
            controller.enqueue(msg);
          }
        } catch (err) {
          logger?.warn?.(`dsh-hachimi: client stream reader error: ${String(err)}`);
        } finally {
          reader.releaseLock();
          try {
            controller.close();
          } catch {}
        }
      })();
    },
  });

  return {
    readable: toDshReadable,
    writable: fromDshWritable,
    getSessionState: (sessionId) => sessions.get(sessionId) || null,
    closeAll,
  };
}
