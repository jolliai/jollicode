import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ConfigPermissionV1 } from "@opencode-ai/core/v1/config/permission"
import { InstanceState } from "@/effect/instance-state"
import { Wildcard } from "@opencode-ai/core/util/wildcard"
import { Deferred, Effect, Layer, Context } from "effect"
import os from "os"
import { Approver } from "@opencode-ai/core/permission/approver"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { SessionStore } from "@opencode-ai/core/session/store"
import { EventV2Bridge } from "@/event-v2-bridge"
import { HAND_IN_PERMISSIONS } from "@opencode-ai/core/jolli/assignment"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Config } from "@/config/config"
import { InstanceTrust } from "@/project/instance-trust"
import { ShellID } from "@/tool/shell/id"

export const Event = PermissionV1.Event

/** Attached by the local tool path check after canonical containment. */
export const BuiltInExternalDirectory = Symbol("BuiltInExternalDirectory")

/**
 * Attached by the caller that books the ask on a tool call's activity record.
 *
 * ⚠ CALLED SYNCHRONOUSLY, RIGHT BEFORE `Event.Asked` IS PUBLISHED, AND ONLY WHEN A PROMPT IS SHOWN. An ask an
 * allow rule answers, or a deny rule refuses, never calls it; the ask's own exit is what ends the prompt it opened.
 */
export const AskShown = Symbol("AskShown")

/**
 * Attached by a code-mode program's tool call: the execution id of the child its prompt is booked on.
 *
 * ⚠ A SYMBOL, NOT METADATA. The ask's metadata is published with the prompt to every client and plugin; this local
 * id is the activity report's alone.
 */
export const CodeModeChild = Symbol("CodeModeChild")

/** Attached by a tool call, which is told by this signal, not by an interrupt, that the user stopped the reply. */
export const AskStopped = Symbol("AskStopped")

export type AskInput = Omit<PermissionV1.AskInput, "ruleset"> & {
  /**
   * An effect when the rules come from an agent: a project may have lost its trust since the caller read them, and what
   * the project allowed ends with it.
   */
  readonly ruleset: PermissionV1.Ruleset | Effect.Effect<PermissionV1.Ruleset>
  [BuiltInExternalDirectory]?: {
    grant: string
    aliases: ReadonlyMap<string, string>
  }
  [AskShown]?: () => void
  [AskStopped]?: AbortSignal
  [CodeModeChild]?: string
}

export interface Interface {
  readonly ask: (input: AskInput) => Effect.Effect<void, PermissionV1.Error>
  readonly reply: (input: PermissionV1.ReplyInput) => Effect.Effect<void, PermissionV1.NotFoundError>
  readonly list: () => Effect.Effect<ReadonlyArray<PermissionV1.Request>>
}

/** The rejections the shutdown finalizer raised: nobody refused these asks, the instance closed with them open. */
const closedAtShutdown = new WeakSet<PermissionV1.RejectedError>()

/**
 * Whether `error` is the rejection of an ask the instance closed with still open, rather than anyone's refusal.
 * Callers that must not tell the two apart see the same `RejectedError` either way.
 */
export function rejectedAtShutdown(error: unknown): boolean {
  return error instanceof PermissionV1.RejectedError && closedAtShutdown.has(error)
}

type Refusal = PermissionV1.RejectedError | PermissionV1.CorrectedError | PermissionV1.UnansweredError

interface PendingEntry {
  info: PermissionV1.Request
  deferred: Deferred.Deferred<void, Refusal>
  onceOnly: boolean
}

interface State {
  pending: Map<PermissionV1.ID, PendingEntry>
  approved: PermissionV1.Rule[]
}

export function evaluate(permission: string, pattern: string, ...rulesets: PermissionV1.Ruleset[]): PermissionV1.Rule {
  return evaluateRule(permission, pattern, undefined, rulesets.flat())
}

function evaluateRule(
  permission: string,
  pattern: string,
  alias: string | undefined,
  ruleset: PermissionV1.Ruleset,
): PermissionV1.Rule {
  return lastMatch(permission, pattern, alias, ruleset) ?? { action: "ask", permission, pattern: "*" }
}

function lastMatch(permission: string, pattern: string, alias: string | undefined, ruleset: PermissionV1.Ruleset) {
  return ruleset.findLast(
    (rule) =>
      Wildcard.match(permission, rule.permission) &&
      (Wildcard.match(pattern, rule.pattern) || (alias !== undefined && Wildcard.match(alias, rule.pattern))),
  )
}

/** Interrupts once the signal is given. */
const stopped = (signal: AbortSignal | undefined) =>
  Effect.callback<never>((resume) => {
    if (!signal) return
    const stop = () => resume(Effect.interrupt)
    if (signal.aborted) return stop()
    signal.addEventListener("abort", stop, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", stop))
  })

export class Service extends Context.Service<Service, Interface>()("@opencode/Permission") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const config = yield* Config.Service
    const trust = yield* InstanceTrust.Service
    const sessions = yield* SessionStore.Service
    const state = yield* InstanceState.make<State>(
      Effect.fn("Permission.state")(function* (ctx) {
        void ctx
        const state = {
          pending: new Map<PermissionV1.ID, PendingEntry>(),
          approved: [],
        }

        // What the user is asked now, a project may have caused that is not trusted any more.
        yield* (yield* trust.get()).lost.pipe(
          Effect.andThen(
            Effect.suspend(() =>
              Effect.forEach([...state.pending.values()], (item) => refuse(state, item), { discard: true }),
            ),
          ),
          Effect.forkScoped,
        )

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            for (const item of state.pending.values()) {
              const error = new PermissionV1.RejectedError()
              closedAtShutdown.add(error)
              yield* Deferred.fail(item.deferred, error)
            }
            state.pending.clear()
          }),
        )

        return state
      }),
    )

    /** Ends a request without an answer from the user. */
    const refuse = Effect.fnUntraced(function* (
      state: State,
      item: PendingEntry,
      error: Refusal = new PermissionV1.RejectedError(),
    ) {
      if (!state.pending.delete(item.info.id)) return
      yield* events.publish(Event.Replied, {
        sessionID: item.info.sessionID,
        requestID: item.info.id,
        reply: "reject",
      })
      yield* Deferred.fail(item.deferred, error)
    })

    const ask = Effect.fn("Permission.ask")(function* (input: AskInput) {
      const current = yield* InstanceState.get(state)
      const { approved, pending } = current
      const guard = yield* trust.get()
      const restricted = (yield* guard.recorded) === "restricted"
      const { ruleset: rules, ...request } = input
      const ruleset = Effect.isEffect(rules) ? yield* rules : rules
      const project = restricted ? restrictions(yield* config.get()) : []
      // A shell command can do anything the user can, so in a restricted project no earlier answer covers it.
      const untrusted = restricted && request.permission === ShellID.ToolID
      const onceOnly = (Flag.JOLLICODE_MANAGED_CLI && PermissionV1.isManagedPermission(request.permission)) || untrusted
      const builtIn =
        onceOnly && request.permission === "external_directory" ? input[BuiltInExternalDirectory] : undefined
      const builtInGranted =
        builtIn !== undefined &&
        ruleset.some(
          (rule) =>
            rule.permission === "external_directory" && rule.pattern === builtIn.grant && rule.action === "allow",
        )
      const patterns = onceOnly && request.patterns.length === 0 ? ["*"] : request.patterns
      const evaluationRules = onceOnly ? ruleset : merge(ruleset, approved)
      let needsAsk = false

      for (const pattern of patterns) {
        const alias = builtIn?.aliases.get(pattern)
        const rule = evaluateRule(request.permission, pattern, alias, evaluationRules)
        yield* Effect.logInfo("evaluated", {
          permission: request.permission,
          pattern: logged(request.permission, pattern),
          action: rule,
        })
        const limit = lastMatch(request.permission, pattern, undefined, project)?.action
        if (rule.action === "deny" || limit === "deny") {
          return yield* new PermissionV1.DeniedError({
            ruleset: [...ruleset, ...project].filter((rule) => Wildcard.match(request.permission, rule.permission)),
          })
        }
        const remembered = lastMatch(request.permission, pattern, undefined, approved) !== undefined
        if (
          rule.action === "allow" &&
          (limit !== "ask" || remembered) &&
          (!onceOnly || (builtInGranted && alias !== undefined))
        )
          continue
        needsAsk = true
      }

      if (!needsAsk) return
      const directory = (yield* InstanceState.context).directory
      const parent = untrusted ? (yield* sessions.get(request.sessionID))?.parentID : undefined
      const asked = { directory, sessions: parent ? [request.sessionID, parent] : [request.sessionID] }
      if (untrusted && !(yield* Approver.present(asked))) {
        return yield* new PermissionV1.UnansweredError({ reason: Approver.REFUSED })
      }

      const id = request.id ?? PermissionV1.ID.ascending()
      const info: PermissionV1.Request = {
        id,
        sessionID: request.sessionID,
        permission: request.permission,
        patterns,
        metadata: {
          ...request.metadata,
          ...(onceOnly ? { requireExplicitApproval: true } : {}),
          ...(untrusted ? { untrustedProject: true } : {}),
        },
        always: onceOnly ? [] : request.always,
        tool: request.tool,
      }
      yield* Effect.logInfo("asking", {
        id,
        permission: info.permission,
        patterns: info.patterns.map((pattern) => logged(info.permission, pattern)),
      })

      const deferred = yield* Deferred.make<void, Refusal>()
      const item: PendingEntry = { info, deferred, onceOnly }
      pending.set(id, item)
      input[AskShown]?.()
      yield* events.publish(Event.Asked, info)
      const answer = Deferred.await(deferred)
      return yield* Effect.ensuring(
        (untrusted
          ? answer.pipe(
              Effect.raceFirst(
                Approver.absent(asked).pipe(
                  Effect.andThen(refuse(current, item, new PermissionV1.UnansweredError({ reason: Approver.REFUSED }))),
                  Effect.andThen(answer),
                ),
              ),
              Effect.raceFirst(stopped(input[AskStopped])),
              // The reply was stopped. The clients still show the request.
              Effect.onInterrupt(() => refuse(current, item)),
            )
          : answer
        ).pipe(
          // The answer may have taken long. Trust can be gone by now.
          Effect.andThen(guard.recorded),
          Effect.flatMap((state) =>
            state === "restricted" && !restricted ? Effect.fail(new PermissionV1.RejectedError()) : Effect.void,
          ),
        ),
        Effect.sync(() => {
          pending.delete(id)
        }),
      )
    })

    const reply = Effect.fn("Permission.reply")(function* (input: PermissionV1.ReplyInput) {
      const { approved, pending } = yield* InstanceState.get(state)
      const existing = pending.get(input.requestID)
      if (!existing) return yield* new PermissionV1.NotFoundError({ requestID: input.requestID })
      const reply = existing.onceOnly && input.reply === "always" ? "once" : input.reply

      pending.delete(input.requestID)
      yield* events.publish(Event.Replied, {
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
        reply,
      })

      if (reply === "reject") {
        yield* Deferred.fail(
          existing.deferred,
          input.message
            ? new PermissionV1.CorrectedError({ feedback: input.message })
            : new PermissionV1.RejectedError(),
        )

        for (const [id, item] of pending.entries()) {
          if (item.info.sessionID !== existing.info.sessionID) continue
          pending.delete(id)
          yield* events.publish(Event.Replied, {
            sessionID: item.info.sessionID,
            requestID: item.info.id,
            reply: "reject",
          })
          yield* Deferred.fail(item.deferred, new PermissionV1.RejectedError())
        }
        return
      }

      yield* Deferred.succeed(existing.deferred, undefined)
      if (reply === "once") return

      for (const pattern of existing.info.always) {
        approved.push({
          permission: existing.info.permission,
          pattern,
          action: "allow",
        })
      }

      for (const [id, item] of pending.entries()) {
        if (item.onceOnly || item.info.sessionID !== existing.info.sessionID) continue
        const ok = item.info.patterns.every(
          (pattern) => evaluate(item.info.permission, pattern, approved).action === "allow",
        )
        if (!ok) continue
        pending.delete(id)
        yield* events.publish(Event.Replied, {
          sessionID: item.info.sessionID,
          requestID: item.info.id,
          reply: "always",
        })
        yield* Deferred.succeed(item.deferred, undefined)
      }
    })

    const list = Effect.fn("Permission.list")(function* () {
      const pending = (yield* InstanceState.get(state)).pending
      return Array.from(pending.values(), (item) => item.info)
    })

    return Service.of({ ask, reply, list })
  }),
)

/**
 * A pattern as the log may keep it.
 *
 * ⚠ A HAND-IN'S LINES ARE THE STUDENT'S WORK, NOT A PATH OR A COMMAND. Its reflection is written for
 * their teacher and its project line names their repository; a local log is not where either belongs
 * whole, so only the start of each line is kept — enough to tell one request from another.
 */
function logged(permission: string, pattern: string) {
  if (!HAND_IN_PERMISSIONS.has(permission) || pattern.length <= 24) return pattern
  return `${pattern.slice(0, 24)}… (${pattern.length} chars)`
}

function expand(pattern: string): string {
  if (pattern.startsWith("~/")) return os.homedir() + pattern.slice(1)
  if (pattern === "~") return os.homedir()
  if (pattern.startsWith("$HOME/")) return os.homedir() + pattern.slice(5)
  if (pattern.startsWith("$HOME")) return os.homedir() + pattern.slice(5)
  return pattern
}

export function fromConfig(permission: ConfigPermissionV1.Info) {
  const ruleset: PermissionV1.Rule[] = []
  for (const [key, value] of Object.entries(permission)) {
    if (typeof value === "string") {
      ruleset.push({ permission: key, action: value, pattern: "*" })
      continue
    }
    ruleset.push(
      ...Object.entries(value).map(([pattern, action]) => ({ permission: key, pattern: expand(pattern), action })),
    )
  }
  return ruleset
}

export function merge(...rulesets: PermissionV1.Ruleset[]): PermissionV1.Rule[] {
  return rulesets.flat()
}

/**
 * The rules of a project that the user did not trust. They have to be judged on their own: the last match wins, so among
 * the user's rules a project's `allow` would replace them.
 */
export function restrictions(config: { readonly project_permission?: ConfigPermissionV1.Info }) {
  return fromConfig(config.project_permission ?? {})
}

export function disabled(
  tools: string[],
  ruleset: PermissionV1.Ruleset,
  restrictions: PermissionV1.Ruleset = [],
): Set<string> {
  const edits = ["edit", "write", "apply_patch"]
  const reads = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]
  return new Set(
    tools.filter((tool) => {
      const permission = edits.includes(tool) ? "edit" : reads.includes(tool) ? "read" : tool
      return [ruleset, restrictions].some((rules) => {
        const rule = rules.findLast((rule) => Wildcard.match(permission, rule.permission))
        return rule?.pattern === "*" && rule.action === "deny"
      })
    }),
  )
}

export function visibleTools<T>(
  tools: Record<string, T>,
  ruleset: PermissionV1.Ruleset,
  restrictions: PermissionV1.Ruleset = [],
): Record<string, T> {
  const hidden = disabled(Object.keys(tools), ruleset, restrictions)
  return Object.fromEntries(Object.entries(tools).filter(([name]) => !hidden.has(name)))
}

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [EventV2Bridge.node, Config.node, InstanceTrust.node, SessionStore.node],
})

export * as Permission from "."
