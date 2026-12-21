/**
 * platform/providers/index.ts — Public API
 */

export { initProviders, getActiveProviders, resetProviders } from "./registry";

export {
  ENVIRONMENT_CONTRACT,
  EnvironmentContractError,
  assertEnvironmentContract,
  checkEnvironmentContract,
  getAuthProviderSetting,
  getCognitoSettings,
  getSupabaseUrl,
  resolveSetting,
} from "./environment-contract";
// TASK-241 (ADR-063): the secret settings' one reader (server-only).
export { getGuestTokenSecret } from "./secrets";
export type { CognitoSettings, SettingDeclaration } from "./environment-contract";

export type {
  AuthProviderType,
  CacheProviderType,
  AIProviderType,
  ErrorReporterType,
  ModerationStoreType,
  EmbeddingProviderType,
  CoreProviderSelections,
  ProviderSelections,
} from "./registry";
