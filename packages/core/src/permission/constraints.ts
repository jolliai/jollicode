export * as PermissionConstraints from "./constraints.js"

import type { Agent } from "@opencode/schema/agent"
import type { Permission } from "@opencode/schema/permission"
import { Hash } from "@opencode/util/hash"
import { FSUtil } from "@opencode/util/fs-util"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Scope } from "effect"
import path from "node:path"
import type { State } from "../state.js"
import { Database } from "../database/database.js"
import { ProjectTrust } from "../project/trust.js"
import { Location } from "../location.js"
import { JolliSessionGate } from "../plugin/jolli/session-gate.js"
import { modelSwitchAction } from "../plugin/jolli/course-model-switch.js"
import { HAND_IN_CHAT_PERMISSION, HAND_IN_PERMISSIONS, TURN_IN_PERMISSION } from "@opencode/jolli/assignment"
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
      /** The address whose response named this one; absent for the address the caller asked for. */
      readonly redirectedFrom?: string
      /** Only the in-process opencode:// adapter supplies the calling workspace. */
      readonly apiWorkspace?: string
      readonly codeModeParent?: string
    }
  | {
      readonly type: "websearch"
      readonly query: string
      readonly codeModeParent?: string
    }
  | {
      readonly type: "file-write"
      readonly path: string
      readonly content: Uint8Array
      readonly append: boolean
    }
  | {
      readonly type: "shell"
      /** Resolved by the shell tool before permission checks, never taken from model arguments. */
      readonly environment?: string
      readonly command: string
      readonly program: string
      /** The working directory exactly as the model asked for it; absent when it gave none. */
      readonly workdir?: string
      readonly codeModeParent?: string
    }
  | {
      readonly type: "course-connector"
      readonly key: string
      readonly sessionID: Permission.Request["sessionID"]
      readonly action: string
      readonly valid: Effect.Effect<boolean>
    }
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
    const location = yield* Location.Service
    const fs = yield* FSUtil.Service
    const managed = Isolation.managed(isolation)
    const trust = yield* ProjectTrust.Service
    const callbacks = new Map<
      object,
      {
        readonly evaluate: (input: Input) => Effect.Effect<Constraint>
        readonly requiresPayload?: (sessionID: Input["sessionID"]) => Effect.Effect<boolean>
      }
    >()
    const outlets = new Set<Outlet>()
    // JOLLI: a `.git` file can name a separate Git directory without a `.git` segment (`git init --separate-git-dir`,
    // worktrees), and its `commondir` the shared one. Both are repository metadata, read fresh for every write.
    const separateMetadata = Effect.gen(function* () {
      const found: string[] = []
      for (const directory of new Set([location.directory, location.project.directory])) {
        const pointer = path.join(directory, ".git")
        if (!(yield* fs.isFile(pointer))) continue
        const text = yield* fs.readFileStringSafe(pointer).pipe(Effect.orElseSucceed(() => undefined))
        const gitdir = text?.match(/^gitdir:\s*(.+?)\s*$/m)?.[1]
        if (!gitdir) continue
        const resolved = path.resolve(directory, gitdir)
        found.push(resolved)
        const common = (yield* fs
          .readFileStringSafe(path.join(resolved, "commondir"))
          .pipe(Effect.orElseSucceed(() => undefined)))?.trim()
        if (common) found.push(path.resolve(resolved, common))
      }
      return yield* Effect.forEach(found, (root) => paths.canonical(root).pipe(Effect.orElseSucceed(() => root)))
    })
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
    // Permission retries use the same private execution object. Only an explicit host check
    // of this execution can relax the course baseline, and only while its checker is active.
    const approved = new WeakMap<Execution, Outlet>()
    const codeModeHTTP = (input: Input) =>
      input.action === "webfetch" && input.execution?.type === "fetch" && input.execution.codeModeHTTP === true
    const authorizeOutlet: Interface["authorizeOutlet"] = Effect.fnUntraced(function* (input) {
      const baseline = yield* JolliSessionGate.outlet(database.db, input)
      if (baseline.effect === "allow" || !input.execution) return baseline
      const execution = input.execution
      if (execution.type !== input.action && !(execution.type === "fetch" && input.action === "webfetch"))
        return baseline
      if (execution.type !== "shell" && execution.type !== "websearch" && execution.type !== "fetch") return baseline
      approved.delete(execution)
      const outlet = yield* activeOutlet
      if (!outlet) return baseline
      const result = yield* outlet.authorize(input)
      if (!outlets.has(outlet) || !(yield* outlet.enabled)) return baseline
      if (result.effect === "allow" && !codeModeHTTP(input)) approved.set(execution, outlet)
      return result
    })
    // JOLLI: an external directory request inside the session's writable roots, such as reading truncated tool output.
    const builtIn = (input: Input) => {
      if (input.action !== "external_directory") return Effect.succeed(false)
      const directories = input.resources.map((resource) => resource.replace(/[\\/]\*$/, ""))
      if (!directories.every((directory) => path.isAbsolute(directory))) return Effect.succeed(false)
      return Effect.forEach(directories, (directory) => roots.contains(directory, input.sessionID)).pipe(
        Effect.map((inside) => inside.every(Boolean)),
        Effect.orElseSucceed(() => false),
      )
    }
    const evaluate: Interface["evaluate"] = (input) =>
      Effect.gen(function* () {
        const version = revision
        const execution = input.execution
        const baseline: Constraint =
          input.action === modelSwitchAction && execution?.type === "model-switch"
            ? confirmationChannel && (yield* execution.valid)
              ? { effect: "interactive-required", key: execution.key, message: execution.message }
              : { effect: "mandatory-deny", message: "Switching the course model needs your own confirmation." }
            : HAND_IN_PERMISSIONS.has(input.action)
              ? execution?.type === "course-submit" && confirmationChannel && (yield* execution.valid)
                ? { effect: "interactive-required", key: execution.key, message: execution.message }
                : {
                    effect: "mandatory-deny",
                    message:
                      input.action === HAND_IN_CHAT_PERMISSION
                        ? "Handing in a chat needs you to check the preview and confirm it yourself."
                        : input.action === TURN_IN_PERMISSION
                          ? "Turning in an assignment needs you to check what goes in and confirm it yourself."
                          : "Submitting a task needs you to check the preview and confirm it yourself.",
                  }
              : (codeModeHTTP(input) && (yield* activeOutlet)) ||
                  (input.execution &&
                    approved.has(input.execution) &&
                    approved.get(input.execution) === (yield* activeOutlet) &&
                    (input.execution.type === input.action ||
                      (input.execution.type === "fetch" && input.action === "webfetch")))
                ? { effect: "allow" }
                : yield* JolliSessionGate.outlet(database.db, input)
        // JOLLI: a managed service has the person confirm each shell command and outside directory themselves, every
        // time (v1 #99 once-only approvals): configured and saved allow rules do not settle them and nothing is
        // remembered. The session's own writable roots outside the project (plans, tool output, memory) keep the
        // ordinary rules, as v1's built-in directories did.
        // Workspace shells and the internal Code Mode API use normal permission policy.
        // The API adapter separately enforces availability and same-user isolation.
        const workspace =
          location.workspaceID !== undefined &&
          ((execution?.type === "shell" && execution.environment === location.workspaceID) ||
            (execution?.type === "fetch" && execution.apiWorkspace === location.workspaceID))
        const restricted = !managed && !workspace && input.action === "shell" && (yield* trust.restricted)
        const onceOnly: Constraint = restricted
          ? {
              effect: confirmationChannel ? "interactive-required" : "mandatory-deny",
              message:
                "This project is restricted. Each shell command requires local approval. Run jollicode trust in the project directory to review it.",
              key: "restricted-shell",
            }
          : managed && (input.action === "shell" || input.action === "external_directory") && !(yield* builtIn(input))
            ? confirmationChannel
              ? {
                  effect: "interactive-required",
                  message: "Managed Jolli Code needs your own confirmation for this, each time.",
                  key: "managed-once-only",
                }
              : {
                  effect: "mandatory-deny",
                  message: "Managed Jolli Code needs a local interactive client to approve this.",
                  key: "managed-once-only",
                }
            : { effect: "allow" }
        const registered = yield* Effect.forEach(Array.from(callbacks.values()), (callback) =>
          callback
            .evaluate(input)
            .pipe(Effect.map((result) => ({ effect: result.effect, message: result.message, key: result.key }))),
        )
        const filePolicy = yield* Effect.gen(function* (): Effect.fn.Return<Constraint, Error> {
          if (!isolation.active() || !input.paths?.length) return { effect: "allow" }
          const write = ["edit", "write", "session.move", "cd"].includes(input.action)
          const kinds = yield* Effect.forEach(input.paths, (file) =>
            paths.classify(file, input.action === "read" ? "read" : undefined),
          )
          if (kinds.some((kind) => kind === "secret" || (write && kind === "readonly")))
            return {
              effect: "mandatory-deny",
              message: "This path is protected by same-user isolation.",
              key: "isolation-protected-path",
            }
          // JOLLI: file tools never change repository metadata. `.git/config` can name programs the user's own Git
          // runs, so a link into `.git` counts as well.
          if (write && input.action !== "cd") {
            const separate = yield* separateMetadata
            const metadata = yield* Effect.forEach(input.paths, (file) =>
              paths
                .canonical(file)
                .pipe(
                  Effect.map(
                    (physical) =>
                      gitMetadata(file) ||
                      gitMetadata(physical) ||
                      separate.some((root) => FSUtil.contains(root, physical)),
                  ),
                ),
            )
            if (metadata.some(Boolean))
              return {
                effect: "mandatory-deny",
                message: "Git metadata is read-only for file tools.",
                key: "isolation-git-metadata",
              }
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
        const decisions = [baseline, filePolicy, onceOnly, ...registered]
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
                        : input.execution?.type === "websearch"
                          ? { ...input.execution, query: Hash.sha256(input.execution.query) }
                          : input.execution && { ...input.execution, command: Hash.sha256(input.execution.command) },
              },
            ]),
          ),
        }
      })
    return Service.of({ register, requiresPayload, evaluate, registerOutlet, authorizeOutlet })
  }),
)

function gitMetadata(file: string) {
  return path
    .resolve(file)
    .split(/[\\/]/)
    .some((part) => part.toLowerCase() === ".git")
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Database.node,
    ProjectTrust.node,
    confirmationChannelNode,
    Isolation.node,
    ProtectedPaths.node,
    WritableRoots.node,
    Location.node,
    FSUtil.node,
  ],
})
