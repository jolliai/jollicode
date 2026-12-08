import { afterEach, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { JOLLI_PROVIDER_IDS } from "@opencode-ai/core/jolli/gateway-config"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { Effect } from "effect"
import { disposeAllInstances } from "../fixture/fixture"
import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { Env } from "../../src/env"
import { Plugin } from "../../src/plugin/index"
import { Provider } from "@/provider/provider"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { testEffect } from "../lib/effect"

const originalEnv = new Map<string, string | undefined>()

const set = (k: string, v: string) =>
  Effect.gen(function* () {
    if (!originalEnv.has(k)) originalEnv.set(k, process.env[k])
    process.env[k] = v
    yield* Env.use.set(k, v)
  })

afterEach(async () => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  originalEnv.clear()
  await disposeAllInstances()
})

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      Provider.node,
      FSUtil.node,
      Env.node,
      Config.node,
      Auth.node,
      Plugin.node,
      ModelsDev.node,
      RuntimeFlags.node,
    ]),
    [[RuntimeFlags.node, RuntimeFlags.layer({})]],
  ),
)

const personalKeys = Effect.gen(function* () {
  yield* set("ANTHROPIC_API_KEY", "sk-env")
  yield* set("OPENAI_API_KEY", "sk-env")
  const auth = yield* Auth.Service
  // ⚠ REMOVED WHEN THE TEST ENDS. The auth file is shared by every test file in the process, so a key
  // left here turns a later file's env-sourced provider into a stored one (`source: "api"`).
  yield* Effect.addFinalizer(() => Effect.all([auth.remove("anthropic"), auth.remove("openrouter")]).pipe(Effect.ignore))
  yield* auth.set("anthropic", { type: "api", key: "sk-auth" })
  yield* auth.set("openrouter", { type: "api", key: "sk-other" })
})

const config = {
  enabled_providers: ["anthropic", "openai", "openrouter"],
  provider: { anthropic: { options: { apiKey: "sk-config" } } },
}

it.instance(
  "only Jolli providers are offered on the CLI, whatever keys exist",
  Effect.gen(function* () {
    yield* set("JOLLICODE_LOCKDOWN", "1")
    yield* personalKeys
    const ids = Object.keys(yield* Provider.use.list())
    expect(ids.filter((id) => !JOLLI_PROVIDER_IDS.includes(id))).toEqual([])
  }),
  { config },
)

it.instance(
  "without the product flag the library still lists a personal-key provider",
  Effect.gen(function* () {
    yield* personalKeys
    expect(Object.keys(yield* Provider.use.list())).toContain("anthropic")
  }),
  { config },
)
