import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Resolve the active Hachimi runtime root directory.
 * Precedence:
 *   1. Explicit `root` argument (when non-empty)
 *   2. `process.env.HACHIMI_ROOT`
 *   3. `process.env.FXXKCLAUDE_RUNTIME_ROOT` (compatibility with upstream gem tests)
 *   4. `~/.hachimi`
 */
export function resolveHachimiRoot(explicitRoot?: string | null): string {
  const raw = String(
    explicitRoot ||
    process.env.HACHIMI_ROOT ||
    process.env.FXXKCLAUDE_RUNTIME_ROOT ||
    '',
  ).trim();
  return raw || join(homedir(), '.hachimi');
}

export function resolveHachimiStreamLogPath(explicitRoot?: string | null): string {
  const envLog = String(process.env.HACHIMI_GEM_STREAM_LOG || '').trim();
  if (envLog) return envLog;
  return join(resolveHachimiRoot(explicitRoot), 'logs', 'gem-stream.log');
}

export function resolveOrangeFingerDir(): string {
  const envDir = String(process.env.HACHIMI_ORANGEFINGER_DIR || '').trim();
  return envDir || join(homedir(), 'Library', 'Application Support', 'orangeDonut');
}

export function resolveOdonutBin(): string {
  const envBin = String(process.env.HACHIMI_ODONUT_BIN || '').trim();
  return envBin || join(homedir(), '.local', 'bin', 'odonut');
}

export function resolveGeminiAppDir(): string {
  const envDir = String(process.env.HACHIMI_GEMINI_APP_DIR || '').trim();
  return envDir || '/Applications/Gemini.app';
}

export function resolvePlaywrightModulePath(): string {
  const envPath = String(process.env.HACHIMI_PLAYWRIGHT_MODULE || '').trim();
  return envPath || 'playwright';
}

export function resolveGeneratedImagesDir(explicitRoot?: string | null): string {
  const envDir = String(process.env.HACHIMI_GEN_IMAGES_DIR || '').trim();
  return envDir || join(resolveHachimiRoot(explicitRoot), 'generated-images');
}
