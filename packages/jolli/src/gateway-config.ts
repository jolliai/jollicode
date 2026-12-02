// Provider IDs are protocol identities; hosts can explicitly supply their prefix.
export const SUPPORTED_PROTOCOLS = ["anthropic", "openai", "google", "openai-compatible"] as const
export type SupportedProtocol = (typeof SUPPORTED_PROTOCOLS)[number]

/** Whether a protocol the gateway names is one this build declares a provider for. */
export function isSupportedProtocol(protocol: string | undefined): protocol is SupportedProtocol {
  return SUPPORTED_PROTOCOLS.some((supported) => supported === protocol)
}

/**
 * The opencode provider id one wire protocol answers under.
 *
 * ⚠ EACH PROTOCOL GETS ITS OWN OPENCODE PROVIDER, AND THAT IS THE WHOLE REASON THIS EXISTS.
 * An opencode provider is one npm SDK plus one HTTP path shape, so the protocols the
 * gateway serves cannot share a single provider id — the SDK's own routing decides which
 * URL a call reaches, and only one `npm` can be declared per provider block.
 */
export function providerIdFor(protocol: SupportedProtocol, prefix = "jolli"): string {
  return `${prefix}-${protocol}`
}

/** The opencode provider ids backed by the Jolli gateway. */
export const JOLLI_PROVIDER_IDS = SUPPORTED_PROTOCOLS.map((protocol) => providerIdFor(protocol))

/** Whether an id names one of the protocol-specific Jolli providers. */
export function isJolliProviderId(id: string, prefix = "jolli"): boolean {
  return SUPPORTED_PROTOCOLS.some((protocol) => providerIdFor(protocol, prefix) === id)
}

/** Whether an id names either the folded auth row or a protocol-specific provider. */
export function isJolliAuthOrProviderId(id: string, prefix = "jolli"): boolean {
  return id === prefix || isJolliProviderId(id, prefix)
}

/** Whether the connected provider set contains any protocol-specific Jolli provider. */
export function isJolliConnected(connected: readonly string[]): boolean {
  return connected.some((id) => isJolliProviderId(id))
}

/** One model the signed-in student is allowed to run. */
export interface JolliModel {
  /** The id the course and the UI name it by. */
  readonly id: string
  /** The human label shown in pickers. */
  readonly name: string
  /** The id actually sent upstream, when the gateway routes this one elsewhere. */
  readonly upstreamId?: string
  /**
   * The gateway provider's display name, which labels this model's picker group. Absent on a model
   * no course of the student's grants, so a vendor they cannot reach never names a group.
   */
  readonly vendor?: string
  /** What the model accepts as input, as the gateway's catalogue states it. Absent means unknown. */
  readonly inputModalities?: ReadonlyArray<string>
}
