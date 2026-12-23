// Provider-agnostic Context Space runtime (rg-context-spaces-1211).
// A Context Space defines an isolated context environment (rules, memory, skills, hooks, MCP, transcripts, workspaces)
// independent of which author/CLI engine writes a turn. The built-in 'default' space preserves the user's existing
// global environment; every custom space starts completely blank.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

export interface DefaultSpaceContract {
  id: 'default';
  isDefault: true;
  blank: false;
  dir: null;
  rulesFile: string;
  memoryDir: string;
  skillsDir: string;
  hooksDir: string;
  mcpFile: string;
  transcriptsDir: string;
  deadlinesDir: string;
  workspacesDir: string;
  claudeConfigDir: null;
  agentsDir: string;
  geminiConfigDir: string;
  stateDir: string;
}

export interface CustomSpaceContract {
  id: string;
  isDefault: false;
  blank: true;
  dir: string;
  rulesFile: string;
  memoryDir: string;
  skillsDir: string;
  hooksDir: string;
  mcpFile: string;
  transcriptsDir: string;
  deadlinesDir: string;
  workspacesDir: string;
  runtimeDir: string;
  claudeConfigDir: string;
  agentsDir: string;
  geminiConfigDir: string;
  homesDir: string;
  stateDir: string;
}

export type SpaceContract = DefaultSpaceContract | CustomSpaceContract;

export interface PrepareSpaceRuntimeHomeOptions {
  realHome?: string;
  oauthTokenSource?: string | null;
}

export interface SpaceStats {
  id: string;
  isDefault: boolean;
  dir: string;
  rulesFile: string;
  rulesChars: number;
  memoryDir: string;
  memoryCount: number;
  skillsDir: string;
  skillsCount: number;
}

export const DEFAULT_SPACE_ID = 'default';
export const SPACE_ID_RE = /^(default|sp-[a-z0-9]{4,32})$/;
export const isValidSpaceId = (id: unknown): id is string =>
  typeof id === 'string' && SPACE_ID_RE.test(id);
export const normalizeSpaceId = (id: unknown): string =>
  isValidSpaceId(id) ? id : DEFAULT_SPACE_ID;

const SAFE_KEY = (s: unknown): string =>
  String(s || 'shared')
    .replace(/[^A-Za-z0-9._@+-]/g, '_')
    .slice(0, 120) || 'shared';

// Entries in the user's real HOME that are safe system/toolchain links (never global agent context/rules/memory).
const SAFE_HOME_ENTRIES = new Set<string>([
  '.local',
  '.nvm',
  '.cargo',
  '.rustup',
  '.bun',
  '.npm',
  '.pyenv',
  '.rbenv',
  '.go',
  '.volta',
  '.ssh',
  '.gitconfig',
  '.gitignore_global',
  '.netrc',
  '.docker',
  '.kube',
  '.aws',
  '.colima',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.CFUserTextEncoding',
  '.terminfo',
  '.viminfo',
  'Applications',
  'bin',
  'go',
]);
// Entries in ~/Library safe to link (Keychains allows macOS Keychain-backed auth without leaking app state).
const SAFE_LIBRARY_ENTRIES = new Set<string>(['Keychains', 'Caches', 'Fonts', 'Preferences']);

function safeSymlink(target: string, linkPath: string): void {
  try {
    const st = lstatSync(linkPath);
    if (st.isSymbolicLink()) return;
    return;
  } catch {}
  try {
    symlinkSync(target, linkPath);
  } catch {}
}

function ensureLinkPointingTo(target: string, linkPath: string): void {
  try {
    const st = lstatSync(linkPath);
    if (st.isSymbolicLink()) {
      rmSync(linkPath, { force: true });
    } else return;
  } catch {}
  try {
    symlinkSync(target, linkPath);
  } catch {}
}

/**
 * Resolve the provider-agnostic Space contract for (root, spaceId).
 * For 'default', returns { id:'default', isDefault:true, ... } pointing to existing global locations.
 * For custom spaces, all canonical paths live under <root>/spaces/<spaceId>/.
 */
export function resolveSpace(
  root: string,
  spaceId: unknown,
  realHome: string = userInfo().homedir,
): SpaceContract {
  const id = normalizeSpaceId(spaceId);
  if (id === DEFAULT_SPACE_ID) {
    const claudeDir = join(realHome, '.claude');
    return {
      id: DEFAULT_SPACE_ID,
      isDefault: true,
      blank: false,
      dir: null,
      rulesFile: join(claudeDir, 'CLAUDE.md'),
      memoryDir: join(claudeDir, 'shared-memory'),
      skillsDir: join(claudeDir, 'skills'),
      hooksDir: join(claudeDir, 'hooks'),
      mcpFile: join(realHome, '.gemini', 'config', 'mcp_config.json'),
      transcriptsDir: join(claudeDir, 'projects'),
      deadlinesDir: join(claudeDir, 'deadlines'),
      workspacesDir: join(root, 'workspaces'),
      claudeConfigDir: null,
      agentsDir: join(realHome, '.agents'),
      geminiConfigDir: join(realHome, '.gemini', 'config'),
      stateDir: join(root, 'state'),
    };
  }
  const dir = join(root, 'spaces', id);
  const runtimeDir = join(dir, '.runtime');
  return {
    id,
    isDefault: false,
    blank: true,
    dir,
    rulesFile: join(dir, 'RULES.md'),
    memoryDir: join(dir, 'memory'),
    skillsDir: join(dir, 'skills'),
    hooksDir: join(dir, 'hooks'),
    mcpFile: join(dir, 'mcp_config.json'),
    transcriptsDir: join(dir, 'transcripts'),
    deadlinesDir: join(dir, 'deadlines'),
    workspacesDir: join(root, 'workspaces', '_spaces', id),
    runtimeDir,
    claudeConfigDir: join(runtimeDir, 'claude'),
    agentsDir: join(runtimeDir, 'agents'),
    geminiConfigDir: join(runtimeDir, 'gemini-config'),
    homesDir: join(runtimeDir, 'homes'),
    stateDir: join(dir, 'state'),
  };
}

/** Ensure the canonical directory structure and adapter views for a custom blank space exist. Never throws. */
export function ensureSpaceLayout<T extends SpaceContract | null | undefined>(space: T): T {
  if (!space || space.isDefault) return space;
  for (const d of [
    space.dir,
    space.memoryDir,
    space.skillsDir,
    space.hooksDir,
    space.transcriptsDir,
    space.deadlinesDir,
    space.workspacesDir,
    space.stateDir,
    space.runtimeDir,
    space.claudeConfigDir,
    space.agentsDir,
    space.geminiConfigDir,
    space.homesDir,
  ]) {
    try {
      mkdirSync(d, { recursive: true, mode: 0o700 });
    } catch {}
  }
  try {
    if (!existsSync(space.mcpFile)) writeFileSync(space.mcpFile, '{}\n', { mode: 0o600 });
  } catch {}
  // Unified adapter views pointing at the single canonical source of truth.
  ensureLinkPointingTo(space.transcriptsDir, join(space.claudeConfigDir, 'projects'));
  ensureLinkPointingTo(space.skillsDir, join(space.claudeConfigDir, 'skills'));
  ensureLinkPointingTo(space.skillsDir, join(space.agentsDir, 'skills'));
  // Rules: only expose CLAUDE.md inside the adapter when the space actually has RULES.md (strictly blank otherwise).
  const claudeRulesLink = join(space.claudeConfigDir, 'CLAUDE.md');
  if (existsSync(space.rulesFile)) {
    ensureLinkPointingTo(space.rulesFile, claudeRulesLink);
  } else {
    try {
      if (lstatSync(claudeRulesLink).isSymbolicLink()) rmSync(claudeRulesLink, { force: true });
    } catch {}
  }
  // Clean empty settings/hooks/config files so engines never fall back to global defaults.
  const claudeSettings = join(space.claudeConfigDir, 'settings.json');
  try {
    if (!existsSync(claudeSettings)) writeFileSync(claudeSettings, '{}\n', { mode: 0o600 });
  } catch {}
  const gemCfg = join(space.geminiConfigDir, 'config.json');
  try {
    if (!existsSync(gemCfg)) writeFileSync(gemCfg, '{}\n', { mode: 0o600 });
  } catch {}
  const gemHooks = join(space.geminiConfigDir, 'hooks.json');
  try {
    if (!existsSync(gemHooks)) writeFileSync(gemHooks, '{}\n', { mode: 0o600 });
  } catch {}
  ensureLinkPointingTo(space.mcpFile, join(space.geminiConfigDir, 'mcp_config.json'));
  return space;
}

/**
 * Prepare a clean isolated HOME inside a custom space for a CLI engine/account.
 * Never links global ~/.claude, ~/.agents, ~/.gemini, ~/.claude.json, or global rules/memory.
 * Optional oauthTokenSource links a global file-backed auth token into the space HOME so accounts need not re-login.
 */
export function prepareSpaceRuntimeHome(
  space: SpaceContract | null | undefined,
  accountKey: unknown,
  { realHome = userInfo().homedir, oauthTokenSource = null }: PrepareSpaceRuntimeHomeOptions = {},
): string | null {
  if (!space || space.isDefault) return null;
  ensureSpaceLayout(space);
  const home = join(space.homesDir, SAFE_KEY(accountKey));
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
  } catch {}
  // Link only safe toolchain/system entries from realHome.
  let realEntries: string[] = [];
  try {
    realEntries = readdirSync(realHome);
  } catch {}
  for (const n of realEntries) {
    if (!SAFE_HOME_ENTRIES.has(n)) continue;
    safeSymlink(join(realHome, n), join(home, n));
  }
  // Safe subset of ~/Library (allows Keychain auth if used, excludes ~/Library/Application Support/antigravity etc.).
  const libDir = join(home, 'Library');
  try {
    mkdirSync(libDir, { recursive: true, mode: 0o700 });
  } catch {}
  for (const n of SAFE_LIBRARY_ENTRIES) {
    const src = join(realHome, 'Library', n);
    if (existsSync(src)) safeSymlink(src, join(libDir, n));
  }
  // Space-scoped context directories (shared across ALL authors inside this space).
  ensureLinkPointingTo(space.claudeConfigDir, join(home, '.claude'));
  ensureLinkPointingTo(space.agentsDir, join(home, '.agents'));
  // Space-scoped .gemini (config shared within space; brain/conversations/summaries isolated per space+account).
  const gemDir = join(home, '.gemini');
  const agyCliDir = join(gemDir, 'antigravity-cli');
  try {
    mkdirSync(agyCliDir, { recursive: true, mode: 0o700 });
  } catch {}
  ensureLinkPointingTo(space.geminiConfigDir, join(gemDir, 'config'));
  if (oauthTokenSource && existsSync(oauthTokenSource)) {
    ensureLinkPointingTo(oauthTokenSource, join(agyCliDir, 'antigravity-oauth-token'));
  }
  return home;
}

/** Read the space's RULES.md if present and non-empty; empty string when blank. */
export function readSpaceRules(
  space: SpaceContract | null | undefined,
  maxChars = 60000,
): string {
  if (!space || !space.rulesFile) return '';
  try {
    if (!existsSync(space.rulesFile)) return '';
    return readFileSync(space.rulesFile, 'utf8').slice(0, maxChars);
  } catch {
    return '';
  }
}

/** Summary stats of a space for the read-only inspector card in the UI. */
export function spaceStats(space: SpaceContract | null | undefined): SpaceStats | null {
  if (!space) return null;
  const countDir = (d: string): number => {
    try {
      return readdirSync(d).filter((n) => !n.startsWith('.')).length;
    } catch {
      return 0;
    }
  };
  let rulesBytes = 0;
  try {
    if (existsSync(space.rulesFile)) rulesBytes = readFileSync(space.rulesFile, 'utf8').trim().length;
  } catch {}
  return {
    id: space.id,
    isDefault: !!space.isDefault,
    dir: space.dir || join(userInfo().homedir, '.claude'),
    rulesFile: space.rulesFile,
    rulesChars: rulesBytes,
    memoryDir: space.memoryDir,
    memoryCount: countDir(space.memoryDir),
    skillsDir: space.skillsDir,
    skillsCount: countDir(space.skillsDir),
  };
}

/** Default workspace directory for a new thread inside a space (always under <root>/workspaces). */
export function workspaceDirForSpace(root: string, spaceId: unknown, threadId: string): string {
  const id = normalizeSpaceId(spaceId);
  if (id === DEFAULT_SPACE_ID) return join(root, 'workspaces', threadId);
  return join(root, 'workspaces', '_spaces', id, threadId);
}
