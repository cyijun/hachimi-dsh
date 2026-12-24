import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import * as nativePath from 'node:path';
import { pathToFileURL } from 'node:url';

let cachedModulesDir = null;

export function resetDshModulesDirCache() {
  cachedModulesDir = null;
}

function getPathApi(platform) {
  if (!platform) return nativePath;
  return platform === 'win32' ? nativePath.win32 : nativePath.posix;
}

function hasDshAcp(dir, existsFn, pathApi) {
  if (!dir) return false;
  return (
    existsFn(pathApi.join(dir, '@deepseek-ai', 'dsh-acp', 'lib', 'index.js')) ||
    existsFn(pathApi.join(dir, '@deepseek-ai', 'dsh-acp', 'package.json'))
  );
}

function collectWalkUpCandidates(startPath, maxLevels, pathApi) {
  const results = [];
  if (!startPath || typeof startPath !== 'string') return results;
  let cur = pathApi.dirname(startPath);
  for (let i = 0; i <= maxLevels; i++) {
    if (!cur) break;
    if (pathApi.basename(cur) === 'node_modules') {
      results.push(cur);
    }
    results.push(pathApi.join(cur, 'node_modules'));
    results.push(pathApi.join(cur, 'app.asar', 'dsh', 'node_modules'));
    results.push(pathApi.join(cur, 'resources', 'app.asar', 'dsh', 'node_modules'));
    results.push(pathApi.join(cur, 'Resources', 'app.asar', 'dsh', 'node_modules'));
    const parent = pathApi.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return results;
}

/**
 * Locate the installed DSH `node_modules` directory without modifying global DSH.
 *
 * Resolution order:
 * 1. `DSH_MODULES_DIR` env override
 * 2. Walk up from current runtime entry `process.argv[1]` (matches Electron `app.asar/dsh/node_modules` and npm/pnpm CLI)
 * 3. Relative to `process.execPath` (Electron desktop app resources)
 * 4. Active `dsh` binary in PATH / `~/.local/bin/dsh(.cmd)`
 * 5. Default Windows / macOS DeepSeek Harness desktop install paths
 * 6. Global Node / npm / pnpm `dsh` install paths
 */
export function resolveDshModulesDir(options) {
  const useCache = !options;
  if (useCache && cachedModulesDir) return cachedModulesDir;

  const platform = options?.platform ?? process.platform;
  const pathApi = options?.platform ? getPathApi(platform) : nativePath;
  const env = options?.env ?? process.env;
  const argv = options?.argv ?? process.argv;
  const execPath = options?.execPath ?? process.execPath;
  const home = options?.homedir ?? homedir();
  const existsFn = options?.existsSync ?? existsSync;
  const realpathFn = options?.realpathSync ?? realpathSync;
  const execFileFn = options?.execFileSync ?? execFileSync;
  const isWin = platform === 'win32';

  const seen = new Set();
  const tryDir = (dir) => {
    if (!dir || seen.has(dir)) return null;
    seen.add(dir);
    if (hasDshAcp(dir, existsFn, pathApi)) {
      if (useCache) cachedModulesDir = dir;
      return dir;
    }
    return null;
  };

  const tryList = (dirs) => {
    for (const dir of dirs) {
      const hit = tryDir(dir);
      if (hit) return hit;
    }
    return null;
  };

  // 1. Explicit env override
  if (env.DSH_MODULES_DIR) {
    const hit = tryDir(env.DSH_MODULES_DIR);
    if (hit) return hit;
  }

  // 2. Walk up from current runtime entry process.argv[1]
  const entryArg = typeof argv?.[1] === 'string' ? argv[1].trim() : '';
  if (entryArg) {
    const entryHit = tryList(collectWalkUpCandidates(entryArg, 10, pathApi));
    if (entryHit) return entryHit;
    try {
      const realEntry = realpathFn(entryArg);
      if (realEntry && realEntry !== entryArg) {
        const realHit = tryList(collectWalkUpCandidates(realEntry, 10, pathApi));
        if (realHit) return realHit;
      }
    } catch {}
  }

  // 3. Relative to process.execPath (Electron DeepSeek Harness desktop)
  if (execPath) {
    const execDir = pathApi.dirname(execPath);
    const execHit = tryList([
      pathApi.join(execDir, 'resources', 'app.asar', 'dsh', 'node_modules'),
      pathApi.join(execDir, '..', 'Resources', 'app.asar', 'dsh', 'node_modules'),
    ]);
    if (execHit) return execHit;
  }

  // 4. Discover via active `dsh` binary in PATH / ~/.local/bin
  const dshBins = [];
  try {
    const finder = isWin ? 'where' : '/usr/bin/which';
    const found = String(
      execFileFn(finder, ['dsh'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) || ''
    )
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    dshBins.push(...found);
  } catch {}
  dshBins.push(pathApi.join(home, '.local', 'bin', isWin ? 'dsh.cmd' : 'dsh'));

  for (const bin of dshBins) {
    if (!bin || !existsFn(bin)) continue;
    const rawHit = tryList(collectWalkUpCandidates(bin, 6, pathApi));
    if (rawHit) return rawHit;
    try {
      const real = realpathFn(bin);
      if (real && real !== bin) {
        const realHit = tryList(collectWalkUpCandidates(real, 6, pathApi));
        if (realHit) return realHit;
      }
    } catch {}
  }

  // 5. Default DeepSeek Harness desktop installation paths
  const desktopCandidates = [];
  if (isWin) {
    if (env.LOCALAPPDATA) {
      desktopCandidates.push(
        pathApi.join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar', 'dsh', 'node_modules')
      );
    }
    desktopCandidates.push(
      pathApi.join(home, 'AppData', 'Local', 'Programs', 'DeepSeek Harness', 'resources', 'app.asar', 'dsh', 'node_modules')
    );
    if (env.ProgramFiles) {
      desktopCandidates.push(
        pathApi.join(env.ProgramFiles, 'DeepSeek Harness', 'resources', 'app.asar', 'dsh', 'node_modules')
      );
    }
  } else if (platform === 'darwin') {
    desktopCandidates.push('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules');
    desktopCandidates.push(
      pathApi.join(home, 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'app.asar', 'dsh', 'node_modules')
    );
  }
  const desktopHit = tryList(desktopCandidates);
  if (desktopHit) return desktopHit;

  // 6. Global Node / npm / pnpm fallback paths
  const globalCandidates = [];
  if (execPath) {
    const nodeDir = pathApi.dirname(execPath);
    const nodePrefix = pathApi.dirname(nodeDir);
    globalCandidates.push(
      pathApi.join(nodePrefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'),
      pathApi.join(nodePrefix, 'lib', 'node_modules'),
      pathApi.join(nodeDir, 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'),
      pathApi.join(nodeDir, 'node_modules')
    );
  }
  if (isWin && env.APPDATA) {
    globalCandidates.push(
      pathApi.join(env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'),
      pathApi.join(env.APPDATA, 'npm', 'node_modules')
    );
  }
  if (env.PNPM_HOME) {
    globalCandidates.push(
      pathApi.join(env.PNPM_HOME, 'global', '5', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'),
      pathApi.join(env.PNPM_HOME, 'global', '5', 'node_modules')
    );
  }

  return tryList(globalCandidates);
}

function pickExportTarget(exp) {
  if (typeof exp === 'string') return exp;
  if (!exp || typeof exp !== 'object') return null;
  for (const key of ['import', 'node', 'default', 'require']) {
    if (Object.prototype.hasOwnProperty.call(exp, key)) {
      const target = pickExportTarget(exp[key]);
      if (target) return target;
    }
  }
  return null;
}

export function resolvePackageEntry(baseDir, specifier, fallbackRelativeEntries = [], options) {
  const platform = options?.platform;
  const pathApi = platform ? getPathApi(platform) : nativePath;
  const existsFn = options?.existsSync ?? existsSync;
  const readFileFn = options?.readFileSync ?? readFileSync;

  const pkgDir = pathApi.join(baseDir, ...specifier.split('/'));
  const pkgJsonPath = pathApi.join(pkgDir, 'package.json');
  if (existsFn(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(readFileFn(pkgJsonPath, 'utf8'));
      const exportCandidates = [];
      if (pkg.exports) {
        const rootExport =
          typeof pkg.exports === 'object' && Object.prototype.hasOwnProperty.call(pkg.exports, '.')
            ? pkg.exports['.']
            : pkg.exports;
        const picked = pickExportTarget(rootExport);
        if (picked) exportCandidates.push(picked);
      }
      if (typeof pkg.module === 'string') exportCandidates.push(pkg.module);
      if (typeof pkg.main === 'string') exportCandidates.push(pkg.main);
      for (const rel of exportCandidates) {
        const full = pathApi.join(pkgDir, rel);
        if (existsFn(full)) return full;
      }
    } catch {}
  }

  for (const rel of fallbackRelativeEntries) {
    const full = pathApi.join(baseDir, ...rel.split('/'));
    if (existsFn(full)) return full;
  }

  if (!options?.skipRequireResolve) {
    try {
      const req = createRequire(pathApi.join(baseDir, '_hachimi_resolver.js'));
      return req.resolve(specifier);
    } catch {}
  }

  return null;
}

async function importDshPackage(specifier, fallbackRelativeEntries) {
  try {
    return await import(specifier);
  } catch (directErr) {
    const base = resolveDshModulesDir();
    if (!base) throw directErr;
    const fullPath = resolvePackageEntry(base, specifier, fallbackRelativeEntries);
    if (!fullPath) throw directErr;
    return await import(pathToFileURL(fullPath).href);
  }
}

export async function loadDshDeps() {
  const [acp, llm, sdk, schemastery] = await Promise.all([
    importDshPackage('@deepseek-ai/dsh-acp', ['@deepseek-ai/dsh-acp/lib/index.js']),
    importDshPackage('@deepseek-ai/dsh-llm', ['@deepseek-ai/dsh-llm/lib/index.js']),
    importDshPackage('@agentclientprotocol/sdk', ['@agentclientprotocol/sdk/dist/acp.js']),
    importDshPackage('@deepseek-ai/schemastery', [
      '@deepseek-ai/schemastery/lib/index.mjs',
      '@deepseek-ai/schemastery/lib/index.js',
      '@deepseek-ai/schemastery/lib/index.cjs',
    ]).catch(() => null),
  ]);
  return {
    acp,
    llm,
    sdk,
    Schema: schemastery?.default ?? schemastery ?? null,
  };
}
