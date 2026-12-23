import { relative, resolve } from 'node:path';
import { expandPath } from '../gem-runtime/index.ts';

export const PERMISSION_MODES = Object.freeze({
  ASK: 'ask',
  ACCEPT_EDITS: 'acceptEdits',
  BYPASS: 'bypassPermissions',
  READONLY: 'readonly',
});

const READONLY_LOCAL_TOOLS = new Set([
  'view_file',
  'read_file',
  'list_dir',
  'find_by_name',
  'find_folders',
  'grep_search',
  'list_skills',
  'lookup_skill',
  'lookup_skills',
  'list_local_memories',
  'read_local_memory',
  'list_mcp',
  'list_mcp_servers',
  'command_status',
]);

const EDIT_LOCAL_TOOLS = new Set([
  'write_to_file',
  'write_file',
  'replace_file_content',
  'edit_file',
  'multi_replace_file_content',
]);

const EXECUTE_LOCAL_TOOLS = new Set([
  'run_command',
  'send_command_input',
  'run_python',
]);

const MUTATING_LIFECYCLE_TOOLS = new Set([
  'install_cloud_skill',
  'package_and_upload_skill',
  'start_mcp_server',
  'connect_folders',
]);

const READONLY_LOCAL_MCP_TOOLS = new Map([
  ['local_skills', new Set(['list_skills', 'lookup_skill', 'lookup_skills'])],
  ['local_memory', new Set(['list_local_memories', 'read_local_memory'])],
  ['local_shared_memory', new Set(['list_local_memories', 'read_local_memory'])],
]);

/**
 * Normalize an incoming ACP/Orca permission mode string.
 * Unknown or empty values fail closed to `'ask'`.
 */
export function normalizePermissionMode(mode) {
  const key = String(mode || '').trim().toLowerCase();
  if (!key || key === 'ask' || key === 'default' || key === 'prompt' || key === 'interactive') {
    return PERMISSION_MODES.ASK;
  }
  if (
    key === 'acceptedits' ||
    key === 'accept_edits' ||
    key === 'accept-edits' ||
    key === 'auto_edit' ||
    key === 'auto-edit' ||
    key === 'edit'
  ) {
    return PERMISSION_MODES.ACCEPT_EDITS;
  }
  if (
    key === 'bypasspermissions' ||
    key === 'bypass_permissions' ||
    key === 'bypass-permissions' ||
    key === 'full-access' ||
    key === 'full_access' ||
    key === 'fullaccess' ||
    key === 'full' ||
    key === 'yolo'
  ) {
    return PERMISSION_MODES.BYPASS;
  }
  if (
    key === 'readonly' ||
    key === 'read-only' ||
    key === 'read_only' ||
    key === 'plan' ||
    key === 'deny'
  ) {
    return PERMISSION_MODES.READONLY;
  }
  return PERMISSION_MODES.ASK;
}

export function isPathInsideCwd(targetPath, cwd) {
  if (!targetPath || !cwd) return false;
  const base = resolve(cwd);
  const abs = expandPath(targetPath, base);
  const rel = relative(base, abs);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/') && rel !== '..');
}

function parseMcpTarget(cleanName, args) {
  const a = args && typeof args === 'object' ? args : {};
  if (cleanName === 'execute_mcp' || cleanName === 'run_mcp_tool') {
    const server = String(a.ServerName || a.serverName || a.server || '').trim();
    const tool = String(a.ToolName || a.toolName || a.tool || '').trim();
    return { server, tool };
  }
  const direct = /^(?:custom_local_mcp__|bundled_mcp__)([^:.]+)[:.](.+)$/.exec(cleanName);
  if (direct) {
    return { server: direct[1], tool: direct[2] };
  }
  return null;
}

/**
 * Classify a Janus local tool call by risk level and ACP tool kind.
 * Unknown tools fail closed (`risk: 'unknown'`).
 */
export function classifyTool(toolName, args = {}, cwd = '') {
  const cleanName = String(toolName || '').replace(/^client:/, '').trim();
  const a = args && typeof args === 'object' ? args : {};

  if (READONLY_LOCAL_TOOLS.has(cleanName)) {
    const acpKind =
      cleanName === 'grep_search' || cleanName === 'find_by_name' || cleanName === 'find_folders'
        ? 'search'
        : cleanName === 'command_status'
          ? 'execute'
          : 'read';
    return {
      name: cleanName,
      risk: 'readonly',
      acpKind,
      summary: cleanName,
    };
  }

  if (EDIT_LOCAL_TOOLS.has(cleanName)) {
    const rawTarget = a.TargetFile || a.path || a.file_path || '';
    const targetPath = rawTarget ? expandPath(rawTarget, cwd || process.cwd()) : '';
    const insideCwd = Boolean(targetPath && cwd && isPathInsideCwd(targetPath, cwd));
    return {
      name: cleanName,
      risk: 'edit',
      acpKind: 'edit',
      targetPath,
      insideCwd,
      summary: targetPath ? `${cleanName}: ${targetPath}` : cleanName,
    };
  }

  if (EXECUTE_LOCAL_TOOLS.has(cleanName)) {
    const cmd = String(a.CommandLine || a.command || a.Code || a.CommandId || '').trim().split('\n')[0].slice(0, 120);
    return {
      name: cleanName,
      risk: 'execute',
      acpKind: 'execute',
      summary: cmd ? `${cleanName}: ${cmd}` : cleanName,
    };
  }

  const mcp = parseMcpTarget(cleanName, a);
  if (mcp) {
    const srvLow = mcp.server.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    const allowedSet = READONLY_LOCAL_MCP_TOOLS.get(srvLow);
    if (allowedSet && allowedSet.has(mcp.tool)) {
      return {
        name: cleanName,
        risk: 'readonly',
        acpKind: 'read',
        mcp,
        summary: `mcp:${mcp.server}/${mcp.tool}`,
      };
    }
    return {
      name: cleanName,
      risk: 'mcp_mutating',
      acpKind: 'other',
      mcp,
      summary: `mcp:${mcp.server || 'unknown'}/${mcp.tool || cleanName}`,
    };
  }

  if (MUTATING_LIFECYCLE_TOOLS.has(cleanName)) {
    return {
      name: cleanName,
      risk: 'mcp_mutating',
      acpKind: 'other',
      summary: cleanName,
    };
  }

  return {
    name: cleanName || 'unknown_tool',
    risk: 'unknown',
    acpKind: 'other',
    summary: cleanName || 'unknown_tool',
  };
}

/**
 * Create a per-session fail-closed permission gate compatible with
 * `LocalToolRuntime`'s `beforeToolExecute` hook.
 */
export function createPermissionGate({
  sessionId,
  getMode,
  requestPermission,
  drainUpdates = null,
  onDecision = null,
} = {}) {
  const alwaysAllowedKeys = new Set();

  function approvalKeyFor(info) {
    if (info.mcp) return `mcp:${info.mcp.server}:${info.mcp.tool}`;
    return info.name;
  }

  async function checkTool({ callId, name, args = {}, cwd = '' }) {
    const info = classifyTool(name, args, cwd);
    const mode = normalizePermissionMode(typeof getMode === 'function' ? getMode() : getMode);

    if (info.risk === 'readonly') {
      const decision = { allowed: true, reason: 'readonly', classification: info, mode };
      onDecision?.(decision);
      return { allowed: true };
    }

    if (mode === PERMISSION_MODES.BYPASS) {
      const decision = { allowed: true, reason: 'bypassPermissions', classification: info, mode };
      onDecision?.(decision);
      return { allowed: true };
    }

    if (mode === PERMISSION_MODES.READONLY) {
      const reason = `Permission denied for ${info.summary}: session is in read-only mode`;
      onDecision?.({ allowed: false, cancelled: true, reason, classification: info, mode });
      return { allowed: false, cancelled: true, reason };
    }

    if (mode === PERMISSION_MODES.ACCEPT_EDITS && info.risk === 'edit' && info.insideCwd) {
      const decision = { allowed: true, reason: 'acceptEdits', classification: info, mode };
      onDecision?.(decision);
      return { allowed: true };
    }

    const key = approvalKeyFor(info);
    if (alwaysAllowedKeys.has(key)) {
      const decision = { allowed: true, reason: 'allow-always', classification: info, mode };
      onDecision?.(decision);
      return { allowed: true };
    }

    if (typeof requestPermission !== 'function') {
      const reason = `Permission denied for ${info.summary}: no interactive approval channel available`;
      onDecision?.({ allowed: false, cancelled: true, reason, classification: info, mode });
      return { allowed: false, cancelled: true, reason };
    }

    if (typeof drainUpdates === 'function') {
      try {
        await drainUpdates();
      } catch {}
    }

    const params = {
      sessionId,
      toolCall: {
        toolCallId: callId,
        title: info.summary,
        kind: info.acpKind,
        status: 'pending',
        rawInput: args,
      },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow-always', name: 'Always allow in session', kind: 'allow_always' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    };

    let response;
    try {
      response = await requestPermission(params);
    } catch (err) {
      const reason = `Permission request failed for ${info.summary}: ${err instanceof Error ? err.message : String(err)}`;
      onDecision?.({ allowed: false, cancelled: true, reason, classification: info, mode });
      return { allowed: false, cancelled: true, reason };
    }

    const outcome = response?.outcome;
    if (outcome?.outcome === 'selected') {
      const opt = String(outcome.optionId || '');
      if (opt === 'allow-once' || opt === 'allow_once') {
        onDecision?.({ allowed: true, reason: 'allow-once', classification: info, mode });
        return { allowed: true };
      }
      if (opt === 'allow-always' || opt === 'allow_always') {
        alwaysAllowedKeys.add(key);
        onDecision?.({ allowed: true, reason: 'allow-always', classification: info, mode });
        return { allowed: true };
      }
      const reason = `Tool execution rejected by user (${info.summary})`;
      onDecision?.({ allowed: false, cancelled: true, reason, classification: info, mode });
      return { allowed: false, cancelled: true, reason };
    }

    if (outcome?.outcome === 'cancelled') {
      const reason = `Tool execution cancelled by user (${info.summary})`;
      onDecision?.({ allowed: false, cancelled: true, reason, classification: info, mode });
      return { allowed: false, cancelled: true, reason };
    }

    const reason = `Tool execution denied: unexpected permission outcome for ${info.summary}`;
    onDecision?.({ allowed: false, cancelled: true, reason, classification: info, mode });
    return { allowed: false, cancelled: true, reason };
  }

  checkTool.resetSessionApprovals = () => {
    alwaysAllowedKeys.clear();
  };

  return checkTool;
}
