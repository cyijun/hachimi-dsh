import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

let cachedModulesDir = null;

/**
 * Locate the installed DSH `node_modules` directory without modifying global DSH.
 */
export function resolveDshModulesDir() {
  if (cachedModulesDir) return cachedModulesDir;

  const candidates = [];
  if (process.env.DSH_MODULES_DIR) {
    candidates.push(process.env.DSH_MODULES_DIR);
  }

  // Discover via active `dsh` binary symlink (e.g. ~/.local/bin/dsh -> .../lib/bin.js)
  const dshBins = [join(homedir(), '.local', 'bin', 'dsh')];
  try {
    const found = execFileSync('/usr/bin/which', ['dsh'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (found) dshBins.unshift(found);
  } catch {}

  for (const bin of dshBins) {
    if (!existsSync(bin)) continue;
    try {
      const real = realpathSync(bin);
      // .../lib/node_modules/@deepseek-ai/dsh/lib/bin.js -> .../@deepseek-ai/dsh/node_modules
      let cur = dirname(real);
      for (let i = 0; i < 6; i++) {
        const nm = join(cur, 'node_modules');
        if (existsSync(join(nm, '@deepseek-ai', 'dsh-acp', 'lib', 'index.js'))) {
          candidates.push(nm);
          break;
        }
        cur = dirname(cur);
      }
    } catch {}
  }

  // Also check current Node's global prefix
  const nodePrefix = dirname(dirname(process.execPath));
  candidates.push(join(nodePrefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'));

  for (const dir of candidates) {
    if (dir && existsSync(join(dir, '@deepseek-ai', 'dsh-acp', 'lib', 'index.js'))) {
      cachedModulesDir = dir;
      return dir;
    }
  }
  return null;
}

async function importDshPackage(specifier, relativeEntry) {
  try {
    return await import(specifier);
  } catch (directErr) {
    const base = resolveDshModulesDir();
    if (!base) throw directErr;
    const fullPath = join(base, relativeEntry);
    return await import(pathToFileURL(fullPath).href);
  }
}

export async function loadDshDeps() {
  const [acp, llm, sdk, schemastery] = await Promise.all([
    importDshPackage('@deepseek-ai/dsh-acp', '@deepseek-ai/dsh-acp/lib/index.js'),
    importDshPackage('@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-llm/lib/index.js'),
    importDshPackage('@agentclientprotocol/sdk', '@agentclientprotocol/sdk/dist/acp.js'),
    importDshPackage('@deepseek-ai/schemastery', '@deepseek-ai/schemastery/lib/index.js').catch(() => null),
  ]);
  return {
    acp,
    llm,
    sdk,
    Schema: schemastery?.default ?? schemastery ?? null,
  };
}
