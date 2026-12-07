import { describe, expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigShellPlugin } from "@opencode/core/config/plugin/shell"
import { ConfigTrust } from "@opencode/core/config/trust"
import { Isolation } from "@opencode/core/isolation"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ShellSelect } from "@opencode/core/shell/select"
import { Document, Event, Info } from "@opencode/schema/config"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Layer } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "../plugin/fixture"

const it = testEffect(Layer.mergeAll(PluginTestLayer, AppNodeBuilder.build(ShellSelect.node), Isolation.testLayer()))

describe("ConfigShellPlugin.Plugin", () => {
  it.live("ignores an untrusted shell override while isolated", () =>
    Effect.gen(function* () {
      const shell = yield* ShellSelect.Service
      const plugins = yield* Plugin.Service
      yield* ConfigShellPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))
      const configured = process.platform === "win32" ? FSUtil.windowsPath(process.execPath) : process.execPath
      expect(yield* shell.resolve({ priority: "config" })).toBe(configured)
    }).pipe(
      Effect.provide(
        Config.testLayer([
          ConfigTrust.trust(new Document({ type: "document", info: new Info({ shell: process.execPath }) })),
          new Document({ type: "document", info: new Info({ shell: "/untrusted/shell" }) }),
        ]),
      ),
      Effect.provide(Isolation.testLayer(true)),
    ),
  )

  it.live("applies the preferred shell and reloads changed config", () =>
    Effect.gen(function* () {
      const shell = yield* ShellSelect.Service
      const bus = yield* Bus.Service
      const config = yield* Config.Test
      const plugins = yield* Plugin.Service
      yield* ConfigShellPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))

      const configured = process.platform === "win32" ? FSUtil.windowsPath(process.execPath) : process.execPath
      expect(yield* shell.resolve({ priority: "config" })).toBe(configured)

      yield* config.setEntries([])
      yield* bus.publish(Event.Updated, {})
      for (let attempt = 0; attempt < 200; attempt++) {
        if ((yield* shell.resolve({ priority: "config" })) !== configured) return
        yield* Effect.sleep("10 millis")
      }
      yield* Effect.die(new Error("Timed out waiting for shell config reload"))
    }).pipe(
      Effect.provide(
        Config.testLayer([new Document({ type: "document", info: new Info({ shell: process.execPath }) })]),
      ),
    ),
  )
})
