import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Isolation } from "@opencode/core/isolation"
import { ProtectedPaths } from "@opencode/core/isolation/paths"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { tmpdirScoped } from "./fixture/tmpdir"
import { withEnv } from "./fixture/env"
import { it } from "./lib/effect"

it.live("keeps lexical config secrets hidden after its directory is retargeted", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const global = {
      home: path.join(temporary.path, "home"),
      data: path.join(temporary.path, "data"),
      state: path.join(temporary.path, "state"),
      config: path.join(temporary.path, "config"),
      cache: path.join(temporary.path, "cache"),
      tmp: path.join(temporary.path, "tmp"),
      log: path.join(temporary.path, "data", "log"),
      bin: path.join(temporary.path, "bin"),
      repos: path.join(temporary.path, "repos"),
    }
    const replacement = path.join(temporary.path, "replacement")
    yield* Effect.promise(() =>
      Promise.all([...Object.values(global), replacement].map((directory) => fs.mkdir(directory, { recursive: true }))),
    )
    const context = yield* withEnv(
      {
        HOME: global.home,
        USERPROFILE: global.home,
        XDG_CONFIG_HOME: path.join(global.home, ".config"),
        APPDATA: path.join(global.home, "appdata"),
        LOCALAPPDATA: path.join(global.home, "localappdata"),
        JOLLICODE_DESKTOP_USER_DATA: undefined,
        OPENCODE_DESKTOP_USER_DATA: undefined,
        GIT_CONFIG_GLOBAL: path.join(global.home, ".gitconfig"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_SYSTEM: undefined,
        GIT_CONFIG_COUNT: undefined,
        GIT_CONFIG_PARAMETERS: undefined,
        HGRCPATH: path.join(global.home, ".hgrc"),
      },
      () =>
        Layer.build(
          AppNodeBuilder.build(LayerNode.group([ProtectedPaths.node, AppProcess.node]), [
            Global.node.replace(Global.layerWith(global)),
            Isolation.node.replace(Isolation.testLayer(true)),
          ]),
        ),
    )
    const files = Environment.makeFiles(
      Environment.makeLocalDriver(
        Context.get(context, AppProcess.Service),
        Context.get(context, ProtectedPaths.Service),
      ),
    )
    yield* Effect.promise(async () => {
      await fs.writeFile(path.join(replacement, "ordinary.txt"), "synthetic ordinary content")
      await fs.writeFile(path.join(replacement, "service.json"), "{}")
      await fs.rename(global.config, path.join(temporary.path, "original-config"))
      await fs.symlink(replacement, global.config, process.platform === "win32" ? "junction" : "dir")
    })

    expect((yield* files.list(global.config)).map((entry) => entry.name)).toEqual(["ordinary.txt"])
    expect((yield* files.list(replacement)).map((entry) => entry.name).toSorted()).toEqual([
      "ordinary.txt",
      "service.json",
    ])
  }),
)
