export * as JolliProviderConfig from "./provider-config.js"

import { grantedModelIds, runnableModels, toProviderModels } from "@opencode/jolli/catalog"
import { isJolliOriginAllowed, parseJolliUrl } from "@opencode/jolli/origin"
import {
  JOLLI_PROVIDER_IDS,
  SUPPORTED_PROTOCOLS,
  providerIdFor,
  type SupportedProtocol,
} from "@opencode/jolli/gateway-config"
import { ConfigPolicy } from "@opencode/schema/config/policy"
import { GatewayPin } from "@opencode/util/gateway-pin"
import { Integration } from "@opencode/schema/integration"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { JolliCatalog, type CatalogSnapshot } from "./cache.js"

export interface Options {
  readonly mode: "cli" | "desktop"
  /** Product launchers opt in; embedders retain the unmodified library defaults. */
  readonly defaults?: boolean
  /**
   * A strict build (any original channel other than local/dev) of a `cli` host: the ceiling is installed whatever
   * `jolli_login`, user or project configuration say, and developer overrides in the environment are ignored.
   */
  readonly release?: boolean
  /** A host/build pin, never a project or remote-config value. */
  readonly gatewayURL?: string
}

/**
 * A product launcher's frozen startup options as host options. A managed service uses only the signed-in tenant's
 * gateway, and an invalid Desktop pin never becomes one.
 */
export function startup(input: {
  readonly mode: Options["mode"]
  readonly release?: boolean
  readonly managed?: boolean
  readonly gatewayURL?: string
}): Options {
  return {
    mode: input.mode,
    release: input.release,
    gatewayURL: input.managed ? undefined : GatewayPin.parse(input.gatewayURL),
    defaults: true,
  }
}

const packages: Record<SupportedProtocol, string> = {
  anthropic: "@opencode/ai/providers/anthropic",
  openai: "@opencode/ai/providers/openai",
  google: "@opencode/ai/providers/google",
  "openai-compatible": "@opencode/ai/providers/openai-compatible",
}

export function gateway(tenant: string | undefined, pinned?: string) {
  if (pinned) {
    const baseURL = GatewayPin.parse(pinned)
    return baseURL ? { baseURL, tenantSlug: undefined } : undefined
  }
  if (!tenant || !isJolliOriginAllowed(tenant)) return undefined
  const url = new URL(tenant)
  if (url.username || url.password || url.search || url.hash) return undefined
  const parsed = parseJolliUrl(tenant)
  return { baseURL: `${parsed.origin}/api`, tenantSlug: parsed.tenantSlug }
}

export function accepts(value: string, endpoint: NonNullable<ReturnType<typeof gateway>>) {
  const url = URL.parse(value)
  if (!url || url.username || url.password || url.hash) return false
  return ["v1", "v1beta"].some((suffix) => value.startsWith(`${endpoint.baseURL}/${suffix}/`))
}

/**
 * Library embedders get no policies. A local/dev CLI host gets an overridable provider default; Desktop and release
 * builds get the strict ceiling, which also refuses connecting any integration other than Jolli (personal keys,
 * custom login URLs), whichever client asks.
 */
export function policies(options: Options): ConfigPolicy.Info[] {
  if (options.mode !== "desktop" && !options.defaults) return []
  return options.mode === "desktop" || options.release ? strict() : providerCeiling()
}

/** The product lock for release builds, Desktop and managed services. */
export function strict(): ConfigPolicy.Info[] {
  return [
    ...providerCeiling(),
    { action: "integration.connect", resource: "*", effect: "deny" },
    { action: "integration.connect", resource: "jolli", effect: "allow" },
  ]
}

/**
 * The built-in managed policy document a managed service evaluates before every other policy: the product lock, and
 * no external plugins or plugin tool modules (v1 `JOLLICODE_PURE`).
 */
export function managedPolicies(): ConfigPolicy.Info[] {
  return [...strict(), { action: "plugin.use", resource: "*", effect: "deny" }]
}

function providerCeiling(): ConfigPolicy.Info[] {
  return [
    { action: "provider.use", resource: "*", effect: "deny" },
    ...JOLLI_PROVIDER_IDS.map((id): ConfigPolicy.Info => ({ action: "provider.use", resource: id, effect: "allow" })),
  ]
}

export function providers(snapshot: CatalogSnapshot, tenant: string | undefined, options: Options) {
  const endpoint = gateway(tenant, options.gatewayURL)
  if (!endpoint) return []
  const unknown = JolliCatalog.unknownAssistants(snapshot)
  const verified = Object.fromEntries(Object.entries(snapshot.assistants).filter(([id]) => !unknown.has(id)))
  const grants =
    Object.values(verified).every((choices) => choices.length === 0) &&
    (unknown.size > 0 || snapshot.unavailable?.length)
      ? new Set<string>()
      : grantedModelIds(verified)
  const models = toProviderModels(
    new Map(Array.from(runnableModels(snapshot.models)).filter(([id]) => !grants || grants.has(id))),
    grants,
  )
  return SUPPORTED_PROTOCOLS.flatMap((protocol) => {
    const selected = models[protocol]
    if (!selected?.length) return []
    // Only granted models contribute labels. The protocol still selects the route, even for a shared vendor group.
    const vendors = Array.from(new Set(selected.map((model) => model.vendor || protocol))).toSorted((a, b) =>
      a.localeCompare(b),
    )
    const providerID = Provider.ID.make(providerIdFor(protocol))
    const info: Provider.Info = {
      id: providerID,
      integrationID: Integration.ID.make("jolli"),
      name: vendors.length <= 2 ? vendors.join(" / ") : `${vendors[0]} +${vendors.length - 1}`,
      activation: "auto",
      package: packages[protocol],
      settings: { baseURL: `${endpoint.baseURL}/${protocol === "google" ? "v1beta" : "v1"}` },
    }
    return [
      {
        info,
        models: selected.map(
          (model): Model.Info => ({
            ...Model.Info.default(providerID, Model.ID.make(model.id)),
            modelID: Model.ID.make(model.upstreamId ?? model.id),
            name: model.name,
            capabilities: {
              tools: true,
              input: model.inputModalities?.length ? [...model.inputModalities] : ["text"],
              output: ["text"],
            },
          }),
        ),
      },
    ]
  })
}

/** All candidates are already filtered by identity, protocol and grants. */
export function select(items: ReturnType<typeof providers>, preferred?: { providerID: string; modelID: string }) {
  const candidates = items.flatMap((provider) =>
    provider.models.map((model) => ({ providerID: provider.info.id, modelID: model.id })),
  )
  return (
    candidates.find((model) => model.providerID === preferred?.providerID && model.modelID === preferred.modelID) ??
    candidates[0]
  )
}
