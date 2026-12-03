export * as CredentialPolicy from "./credential-policy.js"

import { type Effect, Schema } from "effect"
import type { Credential } from "@opencode/schema/credential"
import { Integration } from "@opencode/schema/integration"
import type { Database } from "./database/database.js"

export type Transaction = Parameters<Parameters<Database.Interface["db"]["transaction"]>[0]>[0]

export interface Record {
  readonly id: Credential.ID
  readonly integrationID: Integration.ID
  readonly label: string
  readonly value: Credential.Value
}

export interface Ticket {
  readonly generation: string
  readonly attemptID: string
}

export class MigrationRequiredError extends Schema.TaggedError<MigrationRequiredError>()(
  "CredentialMigrationRequired",
  { integrationID: Integration.ID, message: Schema.String },
) {}

export interface Capabilities {
  readonly single: boolean
  readonly export: boolean
  readonly create: boolean
  readonly import: boolean
  readonly logout: boolean
}

export interface Preflight {
  readonly status: "ready" | "confirmation-required"
  readonly challenge?: string
  readonly backupPath?: string
  readonly message?: string
}

/** Host-owned adapters share the credential transaction; plugin registration cannot grant this capability. */
export interface Adapter {
  readonly integrationID: Integration.ID
  readonly capabilities: Capabilities
  /** Read-only: rejects uninitialized, divergent, malformed and duplicate identities. */
  readonly readable: (tx: Transaction) => Effect.Effect<boolean>
  readonly generation: (tx: Transaction) => Effect.Effect<string | undefined>
  /** Commits invalidation before returning false. */
  readonly check: (tx: Transaction) => Effect.Effect<boolean>
  readonly preflight: (confirmation?: string) => Effect.Effect<Preflight, unknown>
  /** Initializes an integration with no stored data; leaves anything else for preflight to back up and confirm. */
  readonly initialize: Effect.Effect<void, unknown>
  readonly begin: (tx: Transaction, attemptID: string) => Effect.Effect<Ticket, unknown>
  readonly oauth: (
    tx: Transaction,
    input: { readonly ticket: Ticket; readonly value: Credential.OAuth; readonly label?: string },
  ) => Effect.Effect<Record | undefined, unknown>
  readonly refresh: (
    tx: Transaction,
    input: { readonly current: Record; readonly value: Credential.OAuth },
  ) => Effect.Effect<Credential.OAuth | undefined>
  readonly logout: (tx: Transaction) => Effect.Effect<void, MigrationRequiredError>
}
