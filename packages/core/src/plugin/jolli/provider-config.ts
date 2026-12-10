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
import { Integration } from "@opencode/schema/integration"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { JolliCatalog, type CatalogSnapshot } from "./cache.js"

export interface Options {
  readonly mode: "cli" | "desktop"
  /** Product launchers opt in; embedders retain the unmodified library defaults. */
  readonly defaults?: boolean
  /**
   * A strict build (any original channel other than local/dev) of a `cli` host: the ceiling follows `jolli_login`, but no
   * user configuration overrides it, and developer overrides in the environment are ignored.
   */
  readonly release?: boolean
  /** A host/build pin, never a project or remote-config value. */
  readonly gatewayURL?: string
}

const packages: Record<SupportedProtocol, string> = {
  anthropic: "@opencode/ai/providers/anthropic",
  openai: "@opencode/ai/providers/openai",
  google: "@opencode/ai/providers/google",
  "openai-compatible": "@opencode/ai/providers/openai-compatible",
}

export function gateway(tenant: string | undefined, pinned?: string) {
  if (pinned) {
    const url = URL.parse(pinned)
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      return undefined
    return { baseURL: pinned.replace(/\/+$/, ""), tenantSlug: undefined }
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

/** CLI defaults remain overridable; only an explicit Desktop host installs a policy ceiling. */
export function policies(options: Options): ConfigPolicy.Info[] {
  if (options.mode !== "desktop" && !options.defaults) return []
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
    const providerID = Provider.ID.make(providerIdFor(protocol))
    const info: Provider.Info = {
      id: providerID,
      integrationID: Integration.ID.make("jolli"),
      name: `Jolli ${protocol}`,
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
