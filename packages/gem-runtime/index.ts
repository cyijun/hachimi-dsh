export {
  resolveGeneratedImagesDir,
  resolveGeminiAppDir,
  resolveOdonutBin,
  resolveOrangeFingerDir,
  resolvePlaywrightModulePath,
  resolveHachimiRoot,
  resolveHachimiStreamLogPath,
} from './config.ts';

export {
  GEM_CONTEXT_WINDOW,
  GEM_DEFAULT_EFFORT,
  GEM_DEFAULT_MODEL,
  GEM_DEFAULT_MODELS,
  GEM_EFFORTS,
  GEM_NAME,
  GEM_PROVIDER,
  GEM_TOKEN,
  gemModelView,
  gemProfileOf,
  gemToken,
  getGemModels,
  getGemSession,
  isGemAuthor,
  isGemToken,
  resolveGemEffortChoice,
  resolveGemModelChoice,
  setGemSession,
  type GemEffortInfo,
  type GemModelInfo,
  type GemModelView,
  type GemSessionRecord,
} from './gem/gem-state.ts';

export {
  createGemTransport,
  detectRequestedMode,
  fetchGemQuota,
  GEM_GENERATED_IMAGE_DIR,
  GEM_MODELS,
  resolveGemEffort,
  resolveGemModel,
  runGemTurn,
  type DetectedModeResult,
  type FetchGemQuotaResult,
  type GemExecutionMode,
  type GemTurnOptions,
  type GemTurnResult,
  type QueryAttachmentInput,
} from './gem/gem-client.ts';

export {
  estimateTokens,
  extractUserAttachments,
  launchGem,
  mapToolInputForHachimi,
  mapToolNameForHachimi,
  type GemRunnerChild,
  type LaunchGemOptions,
  type OfficialAuthConfig,
  type UserMessageEnvelope,
} from './gem/gem-runner.ts';

export {
  gemQuotaOf,
  probeGemProfile,
  triggerGemQuotaRefresh,
  type GemQuotaRawEntry,
  type GemQuotaReading,
  type GemQuotaWindowReading,
  type ProbeGemProfileOptions,
  type ProbeGemProfileResult,
} from './gem/gem-quota.ts';

export {
  activeAccountPath,
  clearActiveAccount,
  getAccessToken,
  listGemAccounts,
  loadOAuthClientConfig,
  loginViaOrangeFinger,
  loginViaPkce,
  parsePkceCallbackInput,
  readActiveAccount,
  readGemAuth,
  removeGemAccount,
  resolveGemAccount,
  writeActiveAccount,
  writeGemAuth,
  type ActiveAccountRecord,
  type GemAccountSummary,
  type GemAuthRecord,
  type LoginViaPkceOptions,
  type LoginViaPkceResult,
  type OAuthClientConfig,
  type PkceFetchTokenFn,
  type PkceTokenExchangeParams,
  type RemoveGemAccountResult,
  type ResolveGemAccountOptions,
} from './gem/gem-auth.ts';

export {
  expandPath,
  loadJanusToolSchemas,
  LocalToolRuntime,
  MEDIA_MIMES,
  type BeforeToolExecuteDecision,
  type BeforeToolExecuteHook,
  type LocalToolEvent,
  type LocalToolRuntimeOptions,
  type ToolAttachmentPayload,
  type ToolExecuteResult,
} from './gem/gem-tools.ts';

export { LocalMcpRegistry } from './gem/gem-mcp.ts';
export { buildBootstrapFiles } from './gem/gem-memory.ts';
export { buildSkillDeclarations, scanLocalSkills } from './gem/gem-skills.ts';
