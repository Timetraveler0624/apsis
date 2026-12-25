export {
  APSIS_CLEAN_KEEP_AMBIENT_LLM_ENV,
  APSIS_DESKTOP_SHELL_ENV,
  DEFAULT_APSIS_DEV_PORT,
  DEFAULT_APSIS_PROD_PORT,
  VALID_APSIS_HOST_MODES,
  applyIsolatedEnvironment,
  assertIsolatedHostTargetPath,
  assertNotUpstreamDshHome,
  commitIsolatedEnvironment,
  isAmbientLlmEnvKey,
  isApsisHostMode,
  normalizeComparablePath,
  resolveCanonicalPath,
  resolveCanonicalPathOrThrow,
  resolveDeepSeekDesktopPlatform,
  resolveDefaultPreferredPort,
  resolveIsolatedEnvironment,
  type ApsisHostMode,
  type AssertIsolatedHostTargetPathOptions,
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
  APSIS_HOME_ISOLATED_SUBPATHS,
  APSIS_PROFILE_ISOLATED_SUBPATHS,
  APSIS_PROFILE_NAME,
  ApsisHostProcessBusyError,
  ApsisProfileWorkspacePolicyError,
  HOST_INSTALL_ANCHOR,
  assertIsolatedProfileTargets,
  bootApsisHost,
  ensureProfileAutoInstallPeersDisabled,
  migrateLegacyLlmPiPatch,
  migrateLegacyLlmPiPatchFile,
  resolveBootedHostEndpoints,
  resolveHostBindPort,
  transformLegacyLlmPiPatchYaml,
  type AssertIsolatedProfileTargetsOptions,
  type BootApsisHostOptions,
  type BootedApsisHost,
  type MigratePatchFileOptions,
} from './boot.js'

export {
  createManagedHostShutdownController,
  type ManagedSignalShutdownController,
} from './cli.js'
