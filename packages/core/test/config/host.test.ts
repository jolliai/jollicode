import { approvedProject } from "../fixture/project-trust"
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
import { Isolation } from "@opencode/core/isolation"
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
    readonly isolation?: readonly string[]
    readonly wellknown?: WellKnown.Interface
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
          approvedProject,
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
          WellKnown.node.replace(
            input.wellknown ? Layer.succeed(WellKnown.Service, input.wellknown) : emptyWellknownNode,
          ),
          Watcher.node.replace(Watcher.testLayer),
          ...(input.isolation ? [Isolation.node.replace(Isolation.testLayer(input.isolation))] : []),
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

// JOLLI: release builds lock to Jolli unconditionally (decision Q1 = A): no flag, user or project policy lifts it.
it.live("locks a release build's ceiling against user policies whatever jolli_login says", () =>
  Effect.gen(function* () {
    const release = { mode: "cli", defaults: true, release: true } as const
    const user = {
      policies: [
        { action: "provider.use", resource: "openai", effect: "allow" },
        { action: "integration.connect", resource: "*", effect: "allow" },
      ],
    }
    for (const flags of [undefined, "-jolli_login", "jolli_login"]) {
      const policies = yield* configuration(release, { user, flags })
      expect(ManagedPolicy.decision(policies, "provider.use", "openai")).toBe("deny")
      expect(ManagedPolicy.decision(policies, "provider.use", "jolli-openai")).toBe("allow")
      // Personal keys and custom login URLs are integrations of their own.
      expect(ManagedPolicy.decision(policies, "integration.connect", "anthropic")).toBe("deny")
      expect(ManagedPolicy.decision(policies, "integration.connect", "https://example.com")).toBe("deny")
      expect(ManagedPolicy.decision(policies, "integration.connect", "jolli")).toBe("allow")
    }
    expect(
      ManagedPolicy.decision(
        yield* configuration(release, {
          managed: { policies: [{ action: "provider.use", resource: "jolli-openai", effect: "deny" }] },
        }),
        "provider.use",
        "jolli-openai",
      ),
    ).toBe("deny")
  }),
)

it.live("evaluates a managed service's built-in policy before organization and user policies", () =>
  Effect.gen(function* () {
    const user = {
      policies: [
        { action: "provider.use", resource: "*", effect: "allow" },
        { action: "plugin.use", resource: "*", effect: "allow" },
      ],
    }
    const managed = { policies: [{ action: "plugin.use", resource: "trusted-plugin", effect: "allow" }] }
    // A local/dev build keeps overridable defaults, but a managed launcher locks it as a release build.
    const policies = yield* configuration(
      { mode: "cli", defaults: true },
      { user, managed, isolation: ["development-build", "managed-launcher"] },
    )
    expect(ManagedPolicy.decision(policies, "provider.use", "openai")).toBe("deny")
    expect(ManagedPolicy.decision(policies, "provider.use", "jolli-anthropic")).toBe("allow")
    expect(ManagedPolicy.decision(policies, "integration.connect", "openai")).toBe("deny")
    expect(ManagedPolicy.decision(policies, "plugin.use", "trusted-plugin")).toBe("deny")
    expect(ManagedPolicy.decision(policies, "plugin.use", "/repo/.jollicode/plugins/tool")).toBe("deny")
    const unmanaged = yield* configuration({ mode: "cli", defaults: true }, { user, isolation: ["development-build"] })
    expect(ManagedPolicy.decision(unmanaged, "plugin.use", "/repo/.jollicode/plugins/tool")).toBe("allow")
  }),
)

it.live("never fetches a saved well-known login in a locked build", () =>
  Effect.gen(function* () {
    const wellknown = WellKnown.Service.of({
      entries: () => Effect.die("a locked build fetched a well-known source"),
      snapshot: () => [],
      refresh: () => Effect.die("a locked build refreshed a well-known source"),
      add: () => Effect.die("unused Wellknown.add"),
      remove: () => Effect.die("unused Wellknown.remove"),
      resolve: () => Effect.die("unused Wellknown.resolve"),
      cached: () => Effect.succeed([]),
      clearCached: () => Effect.void,
    })
    for (const isolation of [["release-build"], ["managed-launcher"]]) {
      const policies = yield* configuration({ mode: "cli", defaults: true, release: true }, { isolation, wellknown })
      expect(ManagedPolicy.decision(policies, "provider.use", "openai")).toBe("deny")
    }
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
