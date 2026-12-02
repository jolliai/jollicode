import type { Effect } from "effect"
import type { JolliSignedOut, JolliUnavailable } from "@opencode/jolli/credential-error"
import type { GatewayRequest } from "./api.js"

type CredentialError = JolliSignedOut | JolliUnavailable

/** Credential capabilities supplied by the host at the point of use. */
export interface GatewayAuth {
  readonly localRequest: () => Effect.Effect<GatewayRequest | undefined, CredentialError>
  readonly request: () => Effect.Effect<GatewayRequest | undefined, CredentialError>
  readonly refused: (token: string) => Effect.Effect<string, CredentialError>
}
