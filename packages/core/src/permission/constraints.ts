export * as PermissionConstraints from "./constraints.js"

import type { Agent } from "@opencode/schema/agent"
import type { Permission } from "@opencode/schema/permission"
import { Hash } from "@opencode/util/hash"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Scope } from "effect"
import type { State } from "../state.js"
import { Database } from "../database/database.js"
import { JolliSessionGate } from "../plugin/jolli/session-gate.js"
import { modelSwitchAction } from "../plugin/jolli/course-model-switch.js"
import { SUBMIT_TASK_PERMISSION } from "@opencode/jolli/assignment"
import { Isolation } from "../isolation.js"
import { ProtectedPaths } from "../isolation/paths.js"
import { WritableRoots } from "../writable-roots.js"

export type Decision = "allow" | "ask" | "interactive-required" | "mandatory-deny"
export interface Constraint {
  readonly effect: Decision
  readonly message?: string
  /** Changes whenever the evidence or preview requiring confirmation changes. */
  readonly key?: string
}

/** Private execution data. It never enters plugin evaluate hooks or permission events. */
export type Execution =
  | {
      readonly type: "fetch"
      readonly url: string
      readonly method: string
      readonly headers: ReadonlyArray<readonly [string, string]>
      readonly body?: Uint8Array
      /** A host skipped materialization because no current policy required it; never evidence of an empty body. */
      readonly bodyOmitted?: true
      readonly file?: { readonly path: string; readonly offset?: number; readonly length?: number }
      /** Code Mode's HTTP extension checks the same Request again after ordinary permission, at send. */
      readonly codeModeHTTP?: true
    }
  | {
      readonly type: "file-write"
      readonly path: string
      readonly content: Uint8Array
      readonly append: boolean
    }
  | { readonly type: "shell"; readonly command: string; readonly program: string; readonly codeModeParent?: string }
  | {
      readonly type: "model-switch" | "course-submit"
      readonly key: string
      readonly message: string
      readonly valid: Effect.Effect<boolean>
    }

/** Only the host of the signed approval channel can make private confirmations available. */
export class ConfirmationChannel extends Context.Service<ConfirmationChannel, boolean>()(
  "@opencode/PermissionConstraints/ConfirmationChannel",
) {}
export const confirmationChannelNode = makeGlobalNode({
  service: ConfirmationChannel,
  layer: Layer.succeed(ConfirmationChannel, false),
  deps: [],
})

export const Execution = Context.Reference<Execution | undefined>("@opencode/PermissionConstraints/Execution", {
  defaultValue: () => undefined,
})

export const MAX_EXECUTION_BYTES = 16 * 1024 * 1024

export interface Input {
  readonly sessionID: Permission.Request["sessionID"]
  readonly agent?: Agent.ID
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly paths?: readonly string[]
  readonly source?: Permission.Source
  readonly execution?: Execution
}

export interface Result extends Constraint {
  readonly fingerprint: string
}

export interface Interface {
  /** Core-only registration: deliberately absent from the public plugin host. */
  readonly register: (
    callback: (input: Input) => Effect.Effect<Constraint>,
    options?: { readonly requiresPayload?: (sessionID: Input["sessionID"]) => Effect.Effect<boolean> },
  ) => Effect.Effect<State.Registration, never, Scope.Scope>
  readonly requiresPayload: (sessionID: Input["sessionID"]) => Effect.Effect<boolean>
  readonly evaluate: (input: Input) => Effect.Effect<Result>
  readonly registerOutlet: (outlet: Outlet) => Effect.Effect<void, never, Scope.Scope>
  readonly authorizeOutlet: (input: Input) => Effect.Effect<Constraint>
}

interface Outlet {
  readonly enabled: Effect.Effect<boolean>
  readonly authorize: (input: Input) => Effect.Effect<Constraint>
  readonly requiresPayload?: (sessionID: Input["sessionID"]) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PermissionConstraints") {}

const rank: Record<Decision, number> = { allow: 0, ask: 1, "interactive-required": 2, "mandatory-deny": 3 }

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const isolation = yield* Isolation.Service
    const paths = yield* ProtectedPaths.Service
    const roots = yield* WritableRoots.Service
    const confirmationChannel = yield* ConfirmationChannel
    const callbacks = new Map<
      object,
      {
        readonly evaluate: (input: Input) => Effect.Effect<Constraint>
        readonly requiresPayload?: (sessionID: Input["sessionID"]) => Effect.Effect<boolean>
      }
    >()
    const outlets = new Set<Outlet>()
    // Registration changes invalidate previously issued interaction capabilities, even when the decision is unchanged.
    let revision = 0
    const register: Interface["register"] = (callback, options) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const id = {}
          callbacks.set(id, { evaluate: callback, requiresPayload: options?.requiresPayload })
          revision++
          return {
            dispose: Effect.sync(() => {
              if (callbacks.delete(id)) revision++
            }),
          }
        }),
        (registration) => registration.dispose,
      )
    const registerOutlet: Interface["registerOutlet"] = (outlet) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          outlets.add(outlet)
          revision++
        }),
        () =>
          Effect.sync(() => {
            outlets.delete(outlet)
            revision++
          }),
      )
    const activeOutlet = Effect.gen(function* () {
      const outlet = [...outlets].at(-1)
      if (outlet && (yield* outlet.enabled) && outlets.has(outlet)) return outlet
    })
    const requiresPayload: Interface["requiresPayload"] = (sessionID) =>
      Effect.gen(function* () {
        const required = new Set(Array.from(callbacks.values(), (callback) => callback.requiresPayload))
        const outlet = yield* activeOutlet
        if (outlet) required.add(outlet.requiresPayload)
        for (const check of required) if (check === undefined || (yield* check(sessionID))) return true
        return false
      })
    const codeModeHTTP = (input: Input) =>
      input.action === "webfetch" && input.execution?.type === "fetch" && input.execution.codeModeHTTP === true
    const authorizeOutlet: Interface["authorizeOutlet"] = Effect.fnUntraced(function* (input) {
      const baseline = yield* JolliSessionGate.outlet(database.db, input)
      if (baseline.effect === "allow" || !codeModeHTTP(input)) return baseline
      const outlet = yield* activeOutlet
      if (!outlet) return baseline
      const result = yield* outlet.authorize(input)
      return outlets.has(outlet) && (yield* outlet.enabled) ? result : baseline
    })
    const evaluate: Interface["evaluate"] = (input) =>
      Effect.gen(function* () {
        const version = revision
        const execution = input.execution
        const baseline: Constraint =
          input.action === modelSwitchAction && execution?.type === "model-switch"
            ? confirmationChannel && (yield* execution.valid)
              ? { effect: "interactive-required", key: execution.key, message: execution.message }
              : { effect: "mandatory-deny", message: "Switching the course model needs your own confirmation." }
            : input.action === SUBMIT_TASK_PERMISSION
              ? execution?.type === "course-submit" && confirmationChannel && (yield* execution.valid)
                ? { effect: "interactive-required", key: execution.key, message: execution.message }
                : { effect: "mandatory-deny", message: "Submitting a task needs you to check the preview and confirm it yourself." }
              : codeModeHTTP(input) && (yield* activeOutlet)
                ? { effect: "allow" }
                : yield* JolliSessionGate.outlet(database.db, input)
        const registered = yield* Effect.forEach(Array.from(callbacks.values()), (callback) =>
          callback
            .evaluate(input)
            .pipe(Effect.map((result) => ({ effect: result.effect, message: result.message, key: result.key }))),
        )
        const filePolicy = yield* Effect.gen(function* (): Effect.fn.Return<Constraint, Error> {
          if (!isolation.active() || !input.paths?.length) return { effect: "allow" }
          const write = ["edit", "write", "session.move", "cd"].includes(input.action)
          const kinds = yield* Effect.forEach(input.paths, (file) => paths.classify(file))
          if (kinds.some((kind) => kind === "secret" || (write && kind === "readonly")))
            return {
              effect: "mandatory-deny",
              message: "This path is protected by same-user isolation.",
              key: "isolation-protected-path",
            }
          if (input.action === "edit" || input.action === "write") {
            const blocked = yield* Effect.forEach(input.paths, (file) =>
              paths.assert(file, "write").pipe(
                Effect.as(false),
                Effect.orElseSucceed(() => true),
              ),
            )
            if (blocked.some(Boolean))
              return {
                effect: "mandatory-deny",
                message: "This change would affect a protected path or its ancestor.",
                key: "isolation-protected-path",
              }
          }
          if (!write) return { effect: "allow" }
          const internal = yield* Effect.forEach(input.paths, (file) => roots.contains(file, input.sessionID))
          if (internal.every(Boolean)) return { effect: "allow" }
          return confirmationChannel
            ? {
                effect: "interactive-required",
                message: "Confirm this change outside the session's writable roots.",
                key: "isolation-external-write",
              }
            : {
                effect: "mandatory-deny",
                message: "Changes outside writable roots require a local interactive client.",
                key: "isolation-external-write",
              }
        }).pipe(
          Effect.catch(() =>
            Effect.succeed<Constraint>({
              effect: "mandatory-deny",
              message: "Same-user isolation could not verify this path.",
              key: "isolation-unverified-path",
            }),
          ),
        )
        const decisions = [baseline, filePolicy, ...registered]
        if (version !== revision) return yield* evaluate(input)
        const result = decisions.reduce<Constraint>(
          (current, next) => (rank[next.effect] > rank[current.effect] ? next : current),
          { effect: "allow" },
        )
        return {
          ...result,
          fingerprint: Hash.sha256(
            JSON.stringify([
              version,
              decisions,
              {
                ...input,
                execution:
                  input.execution?.type === "fetch"
                    ? {
                        ...input.execution,
                        body: input.execution.body && Hash.sha256(Buffer.from(input.execution.body)),
                      }
                    : input.execution?.type === "file-write"
                      ? { ...input.execution, content: Hash.sha256(Buffer.from(input.execution.content)) }
                      : input.execution && "key" in input.execution
                        ? { type: input.execution.type, key: input.execution.key }
                        : input.execution && { ...input.execution, command: Hash.sha256(input.execution.command) },
              },
            ]),
          ),
        }
      })
    return Service.of({ register, requiresPayload, evaluate, registerOutlet, authorizeOutlet })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Database.node, confirmationChannelNode, Isolation.node, ProtectedPaths.node, WritableRoots.node],
})
