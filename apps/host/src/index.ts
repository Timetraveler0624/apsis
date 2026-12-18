export {
  APSIS_CLEAN_KEEP_AMBIENT_LLM_ENV,
  APSIS_DESKTOP_SHELL_ENV,
  DEFAULT_APSIS_DEV_PORT,
  DEFAULT_APSIS_PROD_PORT,
  VALID_APSIS_HOST_MODES,
  applyIsolatedEnvironment,
  assertNotUpstreamDshHome,
  commitIsolatedEnvironment,
  isAmbientLlmEnvKey,
  isApsisHostMode,
  normalizeComparablePath,
  resolveCanonicalPath,
  resolveDeepSeekDesktopPlatform,
  resolveDefaultPreferredPort,
  resolveIsolatedEnvironment,
  type ApsisHostMode,
  type IsolatedEnvOptions,
  type IsolatedEnvResult,
} from './env.js'

export {
  ApsisHostHomeLockError,
  HOST_HOME_LOCK_FILENAME,
  acquireHostHomeLock,
  type AcquireHostHomeLockOptions,
  type HostHomeLockHandle,
  type ProcessIdentityProbeResult,
} from './home-lock.js'

export {
  attachDeepSeekAccountDesktopBridge,
  runDeepSeekAccountDesktopWatcher,
  type DeepSeekAccountAttemptLike,
  type DeepSeekAccountServiceLike,
  type DeepSeekAccountUpdateLike,
  type DeepSeekAccountWatchBridgeOptions,
  type HostIpcAccountAuthFocusMessage,
  type HostIpcAccountAuthMessage,
  type HostIpcAccountAuthOpenMessage,
} from './deepseek-account-bridge.js'

export {
  APSIS_DEFAULT_BUNDLES,
  APSIS_PROFILE_NAME,
  HOST_INSTALL_ANCHOR,
  bootApsisHost,
  migrateLegacyLlmPiPatch,
  migrateLegacyLlmPiPatchFile,
  resolveBootedHostEndpoints,
  resolveHostBindPort,
  transformLegacyLlmPiPatchYaml,
  type BootApsisHostOptions,
  type BootedApsisHost,
  type MigratePatchFileOptions,
} from './boot.js'
