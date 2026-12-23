// Hachimi: state & helpers for native `Gem` (Janus / Gemini Mac App protocol) authors on mac-main.
// Per-account isolated OAuth tokens live in <root>/private/gem-homes/<email>/auth.json;
// every RPC routes strictly through each author's locked exit bridge.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface GemEffortInfo {
  id: string;
  label: string;
  level: number;
  desc: string;
}

export interface GemModelInfo {
  id: string;
  name: string;
  bardModeId: string;
  category: number;
  desc: string;
}

export interface GemSessionRecord {
  cid?: string;
  rid?: string;
  rcid?: string;
  usedCtx?: number;
  mode?: string;
  account?: string;
  at?: number;
  [key: string]: unknown;
}

export interface GemModelView {
  model: string;
  label: string;
  bardModeId: string;
  effort: string | null;
  effortLabel: string | null;
  efforts: Array<{ id: string; label: string; desc: string }>;
  models: Array<{ id: string; name: string; desc: string }>;
}

export const GEM_PROVIDER = 'gem';
export const GEM_NAME = 'Gemini';
// Accept both new `gem:<id>` and legacy `gemini-web:<id>` stored tokens seamlessly
export const GEM_TOKEN = /^(?:gem|gemini-web):[A-Za-z0-9_@.-]{3,128}$/;
export const isGemToken = (t: unknown): t is string => typeof t === 'string' && GEM_TOKEN.test(t.trim());
export const isGemAuthor = (a: { provider?: string } | null | undefined): boolean =>
  a?.provider === GEM_PROVIDER || a?.provider === 'gemini-web';
export const gemToken = (id: string | number | null | undefined): string => `gem:${String(id || '').trim()}`;
export const gemProfileOf = (t: unknown): string | null => {
  if (!isGemToken(t)) return null;
  const s = t.trim();
  return s.startsWith('gem:') ? s.slice('gem:'.length) : s.slice('gemini-web:'.length);
};

/** Native Janus (Gemini 4 Ultra) models & thinking efforts verified from live GetUserStatus. */
export const GEM_DEFAULT_MODEL = 'neon';
export const GEM_DEFAULT_EFFORT = 'high';
export const GEM_CONTEXT_WINDOW = 1048576; // 1M native Gemini Ultra context window

export const GEM_EFFORTS: GemEffortInfo[] = [
  { id: 'high', label: 'High', level: 2, desc: '深度思考' },
  { id: 'medium', label: 'Medium', level: 4, desc: '均衡思考' },
  { id: 'low', label: 'Low', level: 1, desc: '快速响应' },
];

export const GEM_DEFAULT_MODELS: GemModelInfo[] = [
  { id: 'neon', name: 'Neon', bardModeId: '797f3d0293f288ad', category: 3, desc: 'Gemini 4 Neon · 深度分析' },
  { id: 'carbon', name: 'Carbon', bardModeId: '95a4c0abcba24364', category: 8, desc: 'Gemini 4 Carbon · 代码与复杂任务' },
  { id: 'helium', name: 'Helium', bardModeId: '56fdd199312815e2', category: 1, desc: 'Gemini 4 Helium · 日常快速' },
  { id: 'auto', name: 'Auto', bardModeId: '1d44b34bcaa1c04d', category: 6, desc: '自动选择最佳模型' },
];

const SESSIONS_KEPT = 400;
const sessionsPath = (root: string): string => join(root, 'state', 'gem-sessions.json');

function loadJson<T extends Record<string, unknown>>(p: string, fallback: T): T {
  if (!existsSync(p)) return fallback;
  try {
    const d: unknown = JSON.parse(readFileSync(p, 'utf8'));
    return d && typeof d === 'object' ? (d as T) : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(p: string, data: unknown): void {
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, p);
}

export function getGemSession(root: string | null | undefined, sessionId: string | null | undefined): GemSessionRecord | null {
  if (!root || !sessionId) return null;
  return loadJson<Record<string, GemSessionRecord>>(sessionsPath(root), {})[sessionId] || null;
}

export function setGemSession(
  root: string | null | undefined,
  sessionId: string | null | undefined,
  info: GemSessionRecord,
): void {
  if (!root || !sessionId) return;
  const all = loadJson<Record<string, GemSessionRecord>>(sessionsPath(root), {});
  all[sessionId] = { ...(all[sessionId] || {}), ...info, at: Date.now() };
  const entries = Object.entries(all);
  const pruned =
    entries.length > SESSIONS_KEPT
      ? Object.fromEntries(entries.sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0)).slice(0, SESSIONS_KEPT))
      : all;
  saveJson(sessionsPath(root), pruned);
}

export function getGemModels(): GemModelInfo[] {
  return GEM_DEFAULT_MODELS;
}

export function resolveGemModelChoice(_root: string | null | undefined, wantedId?: string | null): GemModelInfo {
  const models = GEM_DEFAULT_MODELS;
  const key = String(wantedId || '').trim().toLowerCase();
  if (key === '797f3d0293f288ad' || key === '4 neon' || key === 'thinking') {
    return models.find((m) => m.id === 'neon') || models[0];
  }
  if (key === '95a4c0abcba24364' || key === '4 carbon' || key === 'pro' || key === 'ultra') {
    return models.find((m) => m.id === 'carbon') || models[0];
  }
  if (key === '56fdd199312815e2' || key === '4 hydrogen' || key === 'hydrogen' || key === 'fast') {
    return models.find((m) => m.id === 'helium') || models[0];
  }
  if (key === '1d44b34bcaa1c04d' || key === 'auto') {
    return models.find((m) => m.id === 'auto') || models[0];
  }
  if (key) {
    const hit = models.find((m) => m.id === key || m.name.toLowerCase() === key || m.bardModeId === key);
    if (hit) return hit;
  }
  return models.find((m) => m.id === GEM_DEFAULT_MODEL) || models[0];
}

export function resolveGemEffortChoice(wanted?: string | null): GemEffortInfo {
  const key = String(wanted || '').trim().toLowerCase();
  return GEM_EFFORTS.find((e) => e.id === key || e.label.toLowerCase() === key) || GEM_EFFORTS[0];
}

export function gemModelView(
  root: string | null | undefined,
  currentId?: string | null,
  currentEffort: string | null = GEM_DEFAULT_EFFORT,
): GemModelView {
  const models = GEM_DEFAULT_MODELS;
  const active = resolveGemModelChoice(root, currentId);
  const eff = resolveGemEffortChoice(currentEffort);
  return {
    model: active.id,
    label: active.name,
    bardModeId: active.bardModeId,
    effort: active.id === 'auto' ? null : eff.id,
    effortLabel: active.id === 'auto' ? null : eff.label,
    efforts: GEM_EFFORTS.map((e) => ({ id: e.id, label: e.label, desc: e.desc })),
    models: models.map((m) => ({ id: m.id, name: m.name, desc: m.desc || '' })),
  };
}
