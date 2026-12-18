export * as PluginHooks from "./hooks.js"

import type { AISDKHooks } from "@opencode/plugin/effect/aisdk"
import type { SessionFailures, SessionHooks } from "@opencode/plugin/effect/session"
import type { ShellHooks } from "@opencode/plugin/effect/shell"
import type { ToolFailures, ToolHooks } from "@opencode/plugin/effect/tool"
import type { ModelHookOptions } from "@opencode/plugin/effect/registration"
import type { PermissionHooks } from "@opencode/plugin/effect/permission"
import { Context, Effect, Layer, Scope } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { State } from "../state.js"

export interface Domains {
  readonly aisdk: AISDKHooks
  readonly session: SessionHooks
  readonly permission: PermissionHooks
  readonly shell: ShellHooks
  readonly tool: ToolHooks
}

type NoFailures<Spec> = { readonly [Name in keyof Spec]: never }

// Only explicit admission hooks may fail; transforms keep their existing never failure channel.
interface Failures extends Record<keyof Domains, unknown> {
  readonly aisdk: NoFailures<AISDKHooks>
  readonly session: SessionFailures
  readonly permission: NoFailures<PermissionHooks>
  readonly shell: NoFailures<ShellHooks>
  readonly tool: ToolFailures
}

type Callback<Event, Error> = (event: Event) => Effect.Effect<void, Error>
type Entry = {
  readonly callback: Function
  readonly options?: ModelHookOptions
  readonly capturesSessionEnvelope: boolean
}

const eventProviderID = (event: unknown) => {
  if (typeof event !== "object" || event === null || !("model" in event)) return undefined
  const model = event.model
  if (typeof model !== "object" || model === null || !("providerID" in model)) return undefined
  return typeof model.providerID === "string" ? model.providerID : undefined
}

export interface Interface {
  readonly has: <Domain extends keyof Domains>(
    domain: Domain,
    name: keyof Domains[Domain] & keyof Failures[Domain],
    providerID?: string,
  ) => Effect.Effect<boolean>
  readonly needsSessionEnvelope: (
    names: ReadonlyArray<keyof SessionHooks>,
    providerID: string,
  ) => Effect.Effect<boolean>
  readonly register: <Domain extends keyof Domains, Name extends keyof Domains[Domain] & keyof Failures[Domain]>(
    domain: Domain,
    name: Name,
    callback: Callback<Domains[Domain][Name], Failures[Domain][Name]>,
    options?: ModelHookOptions,
    capturesSessionEnvelope?: boolean,
  ) => Effect.Effect<State.Registration, never, Scope.Scope>
  readonly trigger: <Domain extends keyof Domains, Name extends keyof Domains[Domain] & keyof Failures[Domain]>(
    domain: Domain,
    name: Name,
    event: Domains[Domain][Name],
  ) => Effect.Effect<Domains[Domain][Name], Failures[Domain][Name]>
  /**
   * Runs every matching callback of a notification hook at once, each on its own: one that fails or is still running
   * never holds back another. Failures are logged, never returned; the caller bounds how long it waits.
   */
  readonly notify: <Domain extends keyof Domains, Name extends keyof Domains[Domain] & keyof Failures[Domain]>(
    domain: Domain,
    name: Name,
    event: Domains[Domain][Name],
  ) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PluginHooks") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const callbacks = new Map<string, Entry[]>()
    const key = (domain: keyof Domains, name: PropertyKey) => `${domain}.${String(name)}`

    const register: Interface["register"] = Effect.fn("PluginHooks.register")(function* (
      domain,
      name,
      callback,
      options,
      capturesSessionEnvelope = true,
    ) {
      const scope = yield* Scope.Scope
      const id = key(domain, name)
      let active = true
      const entry = {
        callback,
        options,
        capturesSessionEnvelope: capturesSessionEnvelope || name === "experimental.request.admit",
      }
      callbacks.set(id, [...(callbacks.get(id) ?? []), entry])
      const dispose = Effect.sync(() => {
        if (!active) return
        active = false
        const next = (callbacks.get(id) ?? []).filter((item) => item !== entry)
        if (next.length === 0) {
          callbacks.delete(id)
          return
        }
        callbacks.set(id, next)
      })
      yield* Scope.addFinalizer(scope, dispose)
      return { dispose }
    })

    const trigger: Interface["trigger"] = Effect.fnUntraced(function* (domain, name, event) {
      // Transforms may replace ordinary fields, but cannot replace the host's request identity for later policies.
      if (domain === "session" && typeof event === "object" && event !== null) {
        if ("envelope" in event)
          Object.defineProperty(event, "envelope", {
            value: event.envelope,
            enumerable: true,
            writable: false,
            configurable: false,
          })
        if (
          "experimental" in event &&
          typeof event.experimental === "object" &&
          event.experimental !== null &&
          "envelope" in event.experimental
        ) {
          Object.defineProperty(event.experimental, "envelope", {
            value: event.experimental.envelope,
            enumerable: true,
            writable: false,
            configurable: false,
          })
          Object.defineProperty(event, "experimental", {
            value: event.experimental,
            enumerable: true,
            writable: false,
            configurable: false,
          })
        }
      }
      const providerID = eventProviderID(event)
      for (const entry of callbacks.get(key(domain, name)) ?? []) {
        if (!matches(entry, providerID)) continue
        const result: Effect.Effect<void, Failures[typeof domain][typeof name]> = entry.callback(event)
        yield* result
      }
      return event
    })

    const notify: Interface["notify"] = (domain, name, event) =>
      Effect.forEach(
        (callbacks.get(key(domain, name)) ?? []).filter((entry) => matches(entry, eventProviderID(event))),
        (entry) => {
          const result: Effect.Effect<void, Failures[typeof domain][typeof name]> = entry.callback(event)
          return result.pipe(
            Effect.catchCause((cause) => Effect.logWarning("plugin hook failed", { hook: key(domain, name), cause })),
          )
        },
        { concurrency: "unbounded", discard: true },
      )

    const matches = (entry: Entry, providerID: string | undefined) =>
      entry.options?.providerID === undefined || entry.options.providerID === providerID
    const has: Interface["has"] = (domain, name, providerID) =>
      Effect.sync(() => (callbacks.get(key(domain, name)) ?? []).some((entry) => matches(entry, providerID)))
    const needsSessionEnvelope: Interface["needsSessionEnvelope"] = (names, providerID) =>
      Effect.sync(() =>
        names.some((name) =>
          (callbacks.get(key("session", name)) ?? []).some(
            (entry) => entry.capturesSessionEnvelope && matches(entry, providerID),
          ),
        ),
      )

    return Service.of({ has, needsSessionEnvelope, register, trigger, notify })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [] })
