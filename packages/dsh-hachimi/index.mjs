import { Readable, Writable } from 'node:stream';
import { registerHachimiCatalog } from './catalog.mjs';
import { loadDshDeps } from './dsh-deps.mjs';
import { createHachimiAcpRouter } from './router.mjs';
import { createSessionStore } from './session.mjs';

const deps = await loadDshDeps();
const { acp, llm, sdk, Schema } = deps;

export const name = 'dsh-hachimi';
export const inject = [...acp.inject];

export const Config = Schema
  ? Schema.object({
      provider: Schema.string().default('deepseek-official'),
      model: Schema.string().default('deepseek-v4-flash'),
      sessionListPageSize: Schema.natural().min(1).default(100),
      hachimiRoot: Schema.string(),
      account: Schema.string(),
      egressId: Schema.string(),
      permissionMode: Schema.string().default('ask'),
      stateDir: Schema.string(),
    })
  : acp.Config;

/**
 * Mount the `dsh-hachimi` Cordis plugin over DSH `0.3.0-rc.4` ACP without
 * modifying any DSH source files.
 *
 * Accepts optional `overrides` (`runnerFactory`, `quotaFn`, `sessionStore`, `stream`)
 * for deterministic offline testing.
 */
export function applyHachimiAcp(ctx, config = {}, overrides = {}) {
  registerHachimiCatalog(ctx, llm.LlmAdapter);

  const wire =
    overrides.stream ||
    config.stream ||
    sdk.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));

  const sessionStore = overrides.sessionStore || createSessionStore(config.stateDir);
  const router = createHachimiAcpRouter({
    wire,
    config,
    sessionStore,
    runnerFactory: overrides.runnerFactory,
    quotaFn: overrides.quotaFn,
    logger: ctx.logger,
  });

  ctx.effect(() => () => router.closeAll(), 'dsh-hachimi.router');

  const acpConfig = {
    ...(config.provider !== undefined ? { provider: config.provider } : {}),
    ...(config.model !== undefined ? { model: config.model } : {}),
    ...(config.sessionListPageSize !== undefined ? { sessionListPageSize: config.sessionListPageSize } : {}),
    stream: {
      readable: router.readable,
      writable: router.writable,
    },
  };

  return acp.apply(ctx, acpConfig);
}

export function apply(ctx, config = {}) {
  return applyHachimiAcp(ctx, config);
}

export { registerHachimiCatalog } from './catalog.mjs';
export { createHachimiAcpRouter } from './router.mjs';
export { createSessionStore } from './session.mjs';
export { createPermissionGate, classifyTool, normalizePermissionMode } from './permissions.mjs';
export { acpPromptToGemEnvelope, createGemEventMapper } from './events.mjs';
export {
  queryHachimiQuota,
  formatQuotaMarkdown,
  formatAccountsMarkdown,
  runHachimiAccountCommand,
  resolveEffectiveGemAccount,
} from './quota.mjs';
