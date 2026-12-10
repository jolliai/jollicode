import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { mkdir } from "node:fs/promises"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { App } from "@opencode/core/app"
import { Config } from "@opencode/core/config"
import { JolliHost } from "@opencode/core/plugin/jolli/host"
import { JolliEnvironment } from "@opencode/core/plugin/jolli/environment"
import type { JolliProviderConfig } from "@opencode/core/plugin/jolli/provider-config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { ManagedPolicy } from "@opencode/core/managed-policy"
import { WellKnown } from "@opencode/core/wellknown"
import { FlagResolve } from "@opencode/core/flag/resolve"
import { emptyWellknownNode } from "../fixture/config-nodes"
import { location } from "../fixture/location"
import { tmpdirScoped } from "../fixture/tmpdir"
import { it } from "../lib/effect"

const configuration = (
  options: JolliProviderConfig.Options,
  input: {
    readonly user?: unknown
    readonly managed?: unknown
    readonly flags?: string
  } = {},
) =>
  Effect.gen(function* () {
    const root = yield* tmpdirScoped()
    if (input.user) yield* Effect.promise(() => Bun.write(`${root.path}/jollicode.json`, JSON.stringify(input.user)))
    if (input.managed) {
      yield* Effect.promise(() => mkdir(`${root.path}/managed`))
      yield* Effect.promise(() => Bun.write(`${root.path}/managed/jollicode.json`, JSON.stringify(input.managed)))
    }
    return yield* Effect.gen(function* () {
      const config = yield* Config.Service
      return ManagedPolicy.statements(yield* config.entries())
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(LayerNode.group([Config.node]), [
          Config.node.replace(
            Config.configured({ global: true, system: input.managed ? `${root.path}/managed` : false }),
          ),
          JolliHost.node.replace(JolliHost.configured(options)),
          App.node.replace(App.layer({ channel: "dev" })),
          Location.node.replace(
            Layer.succeed(Location.Service, location(Location.Ref.make({ directory: AbsolutePath.make(root.path) }))),
          ),
          Global.node.replace(
            Global.layerWith({
              home: root.path,
              config: `${root.path}/global`,
              cache: `${root.path}/cache`,
              state: `${root.path}/state`,
              data: `${root.path}/data`,
            }),
          ),
          WellKnown.node.replace(emptyWellknownNode),
          Watcher.node.replace(Watcher.testLayer),
        ]),
      ),
      Effect.provideService(FlagResolve.Overrides, input.flags),
    )
  })

it.live("installs an overridable CLI provider floor only for a product host", () =>
  Effect.gen(function* () {
    expect(ManagedPolicy.decision(yield* configuration({ mode: "cli" }), "provider.use", "openai")).toBe("allow")
    expect(
      ManagedPolicy.decision(yield* configuration({ mode: "cli", defaults: true }), "provider.use", "openai"),
    ).toBe("deny")
    expect(
      ManagedPolicy.decision(
        yield* configuration(
          { mode: "cli", defaults: true },
          {
            user: { policies: [{ action: "provider.use", resource: "openai", effect: "allow" }] },
          },
        ),
        "provider.use",
        "openai",
      ),
    ).toBe("allow")
  }),
)

it.live("keeps Desktop's ceiling above project policies and managed policy above that ceiling", () =>
  Effect.gen(function* () {
    const user = { policies: [{ action: "provider.use", resource: "*", effect: "allow" }] }
    expect(ManagedPolicy.decision(yield* configuration({ mode: "desktop" }, { user }), "provider.use", "openai")).toBe(
      "deny",
    )
    expect(
      ManagedPolicy.decision(yield* configuration({ mode: "desktop" }, { user }), "provider.use", "jolli-openai"),
    ).toBe("allow")
    expect(
      ManagedPolicy.decision(
        yield* configuration(
          { mode: "desktop" },
          {
            user,
            managed: { policies: [{ action: "provider.use", resource: "jolli-openai", effect: "deny" }] },
          },
        ),
        "provider.use",
        "jolli-openai",
      ),
    ).toBe("deny")
  }),
)

it.live("omits CLI defaults when disabled while the explicit Desktop ceiling stays enforced", () =>
  Effect.gen(function* () {
    expect(
      ManagedPolicy.decision(
        yield* configuration({ mode: "cli", defaults: true }, { flags: "-jolli_login" }),
        "provider.use",
        "openai",
      ),
    ).toBe("allow")
    expect(
      ManagedPolicy.decision(
        yield* configuration(
          { mode: "desktop" },
          {
            user: { experimental: { jolli_login: false } },
          },
        ),
        "provider.use",
        "openai",
      ),
    ).toBe("deny")
  }),
)

// JOLLI: release builds lock the CLI's ceiling as Desktop's, but it still follows `jolli_login`.
it.live("locks a release build's ceiling against user policies while it follows jolli_login", () =>
  Effect.gen(function* () {
    const release = { mode: "cli", defaults: true, release: true } as const
    const user = { policies: [{ action: "provider.use", resource: "openai", effect: "allow" }] }
    expect(ManagedPolicy.decision(yield* configuration(release, { user }), "provider.use", "openai")).toBe("deny")
    expect(ManagedPolicy.decision(yield* configuration(release, { user }), "provider.use", "jolli-openai")).toBe(
      "allow",
    )
    expect(
      ManagedPolicy.decision(
        yield* configuration(release, {
          managed: { policies: [{ action: "provider.use", resource: "jolli-openai", effect: "deny" }] },
        }),
        "provider.use",
        "jolli-openai",
      ),
    ).toBe("deny")
    expect(
      ManagedPolicy.decision(yield* configuration(release, { user, flags: "-jolli_login" }), "provider.use", "openai"),
    ).toBe("allow")
  }),
)

it.live("branch and unknown channels enforce the ceiling while explicit development channels remain overridable", () =>
  Effect.gen(function* () {
    for (const channel of ["local", "dev", "pr", "jolli-release", "detached", "unknown"]) {
      const allowed = JolliEnvironment.allowsDeveloperOverrides(channel)
      const policies = yield* configuration(
        { mode: "cli", defaults: true, release: !allowed },
        { user: { policies: [{ action: "provider.use", resource: "openai", effect: "allow" }] } },
      )
      expect(ManagedPolicy.decision(policies, "provider.use", "openai")).toBe(allowed ? "allow" : "deny")
    }
  }),
)
