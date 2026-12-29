export * as ConfigAgentPlugin from "./agent.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Directory, Document, Entry } from "@opencode/schema/config"
import { Effect } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { ConfigEntryObserver } from "./entry-observer.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Permission } from "../../permission.js"
import { ConfigTrust } from "../trust.js"
import { Isolation } from "../../isolation.js"
import { ProtectedPaths } from "../../isolation/paths.js"
import { ConfigAgentFile } from "../agent-file.js"

// Directory entries survive a failed config scan and can outlive a plugin activation.
const snapshots = new WeakMap<Directory, Document[]>()

export const Plugin = define({
  id: "opencode.config.agent",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const isolation = yield* Isolation.Service
    const paths = yield* ProtectedPaths.Service
    const loadEntry = Effect.fnUntraced(function* (entry: Entry) {
      if (entry.type === "document") return ConfigTrust.limited.has(entry) ? [] : [entry]
      if (entry.type !== "directory") return []
      // JOLLI: a managed service loads no agents from project directories (v1 #99).
      if (entry.scope === "project" && Isolation.managed(isolation)) return []
      const restricted = ConfigTrust.restriction(entry)
      if (!restricted) return yield* ConfigAgentFile.load(entry, fs, paths)
      if (yield* restricted) {
        const previous = snapshots.get(entry)
        if (previous) return previous
        const files = yield* ConfigAgentFile.load(entry, fs, paths)
        ConfigTrust.limitedAgents.set(
          entry,
          files.map((file) => ({
            agents: ConfigAgentFile.limited(file.info.agents, global.home),
          })),
        )
        return []
      }
      const documents = yield* ConfigAgentFile.load(entry, fs, paths)
      ConfigTrust.limitedAgents.delete(entry)
      snapshots.set(entry, documents)
      return documents
    })
    const load = Effect.fn("ConfigAgentPlugin.load")(function* () {
      const documents = (yield* Effect.forEach(yield* config.entries(), loadEntry)).flat()
      if (isolation.active())
        yield* Effect.forEach(documents, (document) => {
          if (ConfigTrust.isTrusted(document)) return Effect.void
          const rules = [
            ...(document.info.permissions ?? []),
            ...Object.values(document.info.agents ?? {}).flatMap((agent) => agent.permissions ?? []),
          ]
          if (!rules.some((rule) => rule.effect === "allow")) return Effect.void
          return Effect.logWarning("untrusted configuration allow permissions ignored during isolation", {
            source: document.path,
          })
        })
      return documents
    })
    const loaded = yield* ConfigEntryObserver.observeSources({
      config,
      event: ctx.event,
      directories: ConfigAgentFile.sourceDirectories,
      load,
      reload: ctx.agent.reload(),
    })
    const permissions = (document: Document, rules: Permission.Ruleset) =>
      Permission.Policy.expand(
        isolation.active() && !ConfigTrust.isTrusted(document)
          ? rules.filter((rule) => rule.effect !== "allow")
          : rules,
        global.home,
      )
    yield* ctx.agent.transform((editor) => {
      const shared = loaded.documents.flatMap((document) => permissions(document, document.info.permissions ?? []))
      const configuredDefault = Config.latest(loaded.documents, "default_agent")
      if (configuredDefault !== undefined) editor.default(Agent.ID.make(configuredDefault))
      for (const current of editor.list()) {
        editor.update(current.id, (agent) => agent.permissions.push(...shared))
      }

      for (const document of loaded.documents) {
        for (const [id, item] of Object.entries(document.info.agents ?? {})) {
          const agentID = Agent.ID.make(id)
          if (item.disabled) {
            editor.remove(agentID)
            continue
          }

          const exists = editor.get(agentID) !== undefined
          editor.update(agentID, (agent) => {
            if (!exists) agent.permissions.push(...shared)
            if (item.model !== undefined)
              agent.model = {
                id: item.model.model,
                providerID: item.model.providerID,
                ...(item.model.variant === undefined ? {} : { variant: item.model.variant }),
              }
            if (item.request !== undefined) {
              Object.assign(agent.request.headers, item.request.headers ?? {})
              Object.assign(agent.request.body, item.request.body ?? {})
            }
            if (item.system !== undefined) agent.system = item.system
            if (item.description !== undefined) agent.description = item.description
            if (item.mode !== undefined) agent.mode = item.mode
            if (item.hidden !== undefined) agent.hidden = item.hidden
            if (item.color !== undefined) agent.color = item.color
            if (item.steps !== undefined) agent.steps = item.steps
            if (item.permissions !== undefined) {
              agent.permissions.push(...permissions(document, item.permissions))
            }
          })
        }
      }
    })
  }),
})
