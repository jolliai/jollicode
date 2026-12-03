export * as ConfigProduct from "./product"

import { JOLLI_PROVIDER_IDS } from "@opencode/jolli/gateway-config"

// Product defaults must name an expected integration before its asynchronous plugin is visible.
export const expectedModelIntegrations: readonly string[] = ["jolli"]
export const modelIntegrationFlags: Readonly<Record<string, string>> = { jolli: "jolli_login" }
export const modelProviderIntegrations: Readonly<Record<string, string>> = Object.fromEntries(
  JOLLI_PROVIDER_IDS.map((id) => [id, "jolli"]),
)

// Older servers have no policy endpoint. Keep their ordinary integrations usable while
// conservatively protecting credentials whose public operations are managed by this product.
export const managedCredentialPolicies = [
  { integrationID: "jolli", single: true, export: false, create: false, import: false, logout: true },
]
