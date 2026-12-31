/**
 * DSH logs both human input and injected context as `user/message`. These two-role
 * previews cannot label context as a separate speaker. Follow Chat's explicit
 * `user` discriminator, retaining older records that predate source metadata.
 */
export function isHumanUserMessageSource(source: unknown): boolean {
  return source == null || (typeof source === 'object' && 'kind' in source && source.kind === 'user')
}
