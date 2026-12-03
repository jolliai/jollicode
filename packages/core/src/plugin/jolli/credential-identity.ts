export * as JolliCredentialIdentity from "./credential-identity.js"

import { randomUUID } from "node:crypto"
import { Option, Schema } from "effect"
import { Credential } from "@opencode/schema/credential"
import { Integration } from "@opencode/schema/integration"
import { parseJolliUrl } from "@opencode/jolli/origin"
import type { JolliCredentials } from "@opencode/jolli/exchange"
import type { JolliCredentialTable } from "./sql.js"

export const integrationID = Integration.ID.make("jolli")
export const methodID = Integration.MethodID.make("oauth")

export const Metadata = Schema.Struct({
  version: Schema.Literal(1),
  deployment: Schema.NonEmptyString,
  tenant: Schema.optionalKey(Schema.String),
  subject: Schema.optionalKey(Schema.String),
  email: Schema.optionalKey(Schema.String),
  cacheIdentity: Schema.NonEmptyString,
  legacyID: Schema.NonEmptyString,
})
export type Metadata = typeof Metadata.Type

const decode = Schema.decodeUnknownOption(Metadata)

export function metadata(value: Credential.Value | undefined) {
  return value?.type === "oauth" ? Option.getOrUndefined(decode(value.metadata)) : undefined
}

export function normalizeTenant(value: string) {
  if (!URL.canParse(value)) return value.replace(/\/+$/, "")
  const tenant = parseJolliUrl(value)
  return `${tenant.origin}${tenant.tenantSlug ? `/${tenant.tenantSlug}` : ""}`
}

export function sameIdentity(left: Metadata, right: Metadata) {
  return (
    !!left.subject &&
    !!right.subject &&
    left.subject === right.subject &&
    left.deployment === right.deployment &&
    left.tenant === right.tenant
  )
}

export function fromExchange(credentials: JolliCredentials, deployment: string, now: number): Credential.OAuth {
  return {
    type: "oauth",
    methodID,
    access: credentials.token,
    refresh: credentials.refreshToken ?? "",
    expires:
      credentials.expiresIn === undefined
        ? credentials.refreshToken
          ? now + 3_600_000
          : 0
        : Math.max(0, Math.floor(now + credentials.expiresIn * 1000)),
    metadata: {
      version: 1,
      deployment: URL.canParse(deployment)
        ? new URL(deployment).toString().replace(/\/+$/, "")
        : deployment.replace(/\/+$/, ""),
      ...(credentials.baseUrl ? { tenant: normalizeTenant(credentials.baseUrl) } : {}),
      ...(credentials.subject ? { subject: credentials.subject } : {}),
      ...(credentials.email ? { email: credentials.email } : {}),
      cacheIdentity: randomUUID(),
      legacyID: credentials.subject || "default",
    },
  }
}

export function fromLegacy(
  row: typeof JolliCredentialTable.$inferSelect,
  deployment: string,
  now: number,
): Credential.OAuth {
  const value = fromExchange(
    {
      token: row.access_token,
      ...(row.refresh_token ? { refreshToken: row.refresh_token } : {}),
      ...(row.base_url ? { baseUrl: row.base_url } : {}),
      ...(row.subject ? { subject: row.subject } : {}),
      ...(row.email ? { email: row.email } : {}),
    },
    deployment,
    now,
  )
  return {
    ...value,
    expires: row.token_expiry ?? value.expires,
    metadata: { ...value.metadata, cacheIdentity: row.cache_key, legacyID: row.id },
  }
}
