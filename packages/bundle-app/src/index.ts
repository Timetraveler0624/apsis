/**
 * `@apsis-ai/bundle-app` owns declarative profile composition (`cordis.patch.yml` + `presets/apsis.patch.yml`).
 * Runtime services now live in `@apsis-ai/core-infra` and are re-exported here for compatibility.
 */
export {
  apply,
  Config,
  default,
  name,
  type ApsisCoreInfraService,
  type ApsisRuntime,
  type ApsisRuntimeInfo,
} from '@apsis-ai/core-infra'
