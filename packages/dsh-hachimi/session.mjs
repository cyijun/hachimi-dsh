import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const SESSION_SCHEMA_VERSION = 1;

export function resolveSessionStateDir(overrideDir) {
  const raw = String(overrideDir || process.env.HACHIMI_DSH_STATE_DIR || '').trim();
  return raw || join(homedir(), '.dsh', 'state', 'hachimi-sessions');
}

function safeSessionFileName(acpSessionId) {
  const id = String(acpSessionId || '').trim();
  if (!id) throw new Error('acpSessionId must be a non-empty string');
  if (/^[A-Za-z0-9._-]{1,128}$/.test(id) && id !== '.' && id !== '..') {
    return `${id}.json`;
  }
  const digest = createHash('sha256').update(id).digest('hex').slice(0, 32);
  return `sid_${digest}.json`;
}

function atomicWriteJson0600(filePath, data) {
  const dir = join(filePath, '..');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {}
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {}
  renameSync(tmp, filePath);
}

/**
 * Atomic JSON session store (`0600` files) mapping ACP session IDs to
 * Janus conversation state (`gemConvId`, `lastReqId`, `lastRespId`,
 * `account`, `egressId`, `model`, `effort`, `permissionMode`, `cwd`).
 */
export function createSessionStore(overrideDir) {
  const stateDir = resolveSessionStateDir(overrideDir);

  function filePath(acpSessionId) {
    return join(stateDir, safeSessionFileName(acpSessionId));
  }

  function get(acpSessionId) {
    if (!acpSessionId) return null;
    const p = filePath(acpSessionId);
    if (!existsSync(p)) return null;
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function save(acpSessionId, patch = {}) {
    const existing = get(acpSessionId) || {};
    const record = {
      version: SESSION_SCHEMA_VERSION,
      acpSessionId: String(acpSessionId),
      gemConvId: existing.gemConvId ?? null,
      lastReqId: existing.lastReqId ?? null,
      lastRespId: existing.lastRespId ?? null,
      account: existing.account ?? null,
      egressId: existing.egressId ?? null,
      model: existing.model ?? null,
      effort: existing.effort ?? null,
      permissionMode: existing.permissionMode ?? 'ask',
      cwd: existing.cwd ?? null,
      usedCtx: existing.usedCtx ?? 0,
      ...patch,
      acpSessionId: String(acpSessionId),
      version: SESSION_SCHEMA_VERSION,
      updatedAt: Date.now(),
    };
    atomicWriteJson0600(filePath(acpSessionId), record);
    return record;
  }

  function remove(acpSessionId) {
    if (!acpSessionId) return false;
    const p = filePath(acpSessionId);
    if (!existsSync(p)) return false;
    unlinkSync(p);
    return true;
  }

  function list() {
    if (!existsSync(stateDir)) return [];
    const out = [];
    for (const entry of readdirSync(stateDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(stateDir, entry.name), 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.acpSessionId) {
          out.push(parsed);
        }
      } catch {}
    }
    return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  return {
    stateDir,
    filePath,
    get,
    save,
    delete: remove,
    list,
  };
}
