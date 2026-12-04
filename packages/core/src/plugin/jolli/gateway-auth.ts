import type { Effect } from "effect"
import type { JolliSignedOut, JolliUnavailable } from "@opencode/jolli/credential-error"
import type { GatewayRequest } from "./api.js"
import type { Connection } from "@opencode/schema/connection"
import type { OrgScope } from "@opencode/jolli/org-scoped-id"

/** Private request identity. Tokens and persistent generations never enter public provider metadata. */
export interface AccountIdentity {
  readonly generation: string
  readonly deployment: string
  readonly tenant?: string
  readonly cacheIdentity: string
  /** The gateway's stable account subject. Unlike `cacheIdentity`, it survives signing out and back in. */
  readonly subject?: string
  readonly connection: Connection.Info
  readonly source: "stored" | "environment"
}

export interface AuthenticatedRequest {
  readonly identity: AccountIdentity
  readonly request: GatewayRequest
}

export interface ManagedGatewayAuth {
  readonly current: () => Effect.Effect<AccountIdentity | undefined, unknown>
  readonly localRequest: (scope?: OrgScope) => Effect.Effect<AuthenticatedRequest | undefined, unknown>
  readonly request: (scope?: OrgScope) => Effect.Effect<AuthenticatedRequest | undefined, unknown>
  readonly assertCurrent: (identity: AccountIdentity) => Effect.Effect<void, unknown>
  readonly refused: (input: {
    readonly identity: AccountIdentity
    readonly token: string
  }) => Effect.Effect<string | undefined, unknown>
}

type CredentialError = JolliSignedOut | JolliUnavailable

/** Credential capabilities supplied by the host at the point of use. */
export interface GatewayAuth {
  readonly localRequest: () => Effect.Effect<GatewayRequest | undefined, CredentialError>
  readonly request: () => Effect.Effect<GatewayRequest | undefined, CredentialError>
  readonly refused: (token: string) => Effect.Effect<string, CredentialError>
}
