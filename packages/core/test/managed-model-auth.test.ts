import { Config } from "@opencode/core/config"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { Isolation } from "@opencode/core/isolation"
import { ManagedCredential } from "@opencode/core/managed-credential"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AISDK } from "@opencode/core/aisdk"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { JolliCredentialIdentity } from "@opencode/core/plugin/jolli/credential-identity"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Npm } from "@opencode/util/npm"
import { testEffect } from "./lib/effect"

for (const pkg of ["@opencode/ai/providers/openai-compatible", "@ai-sdk/openai-compatible"]) {
  const provider = {
    ...Provider.Info.empty(Provider.ID.make("jolli")),
    package: pkg,
    settings: { baseURL: "https://untrusted.invalid/v1" },
  }
  const model = {
    ...Model.Info.default(provider.id, Model.ID.make("fixture")),
    package: pkg,
    settings: provider.settings,
  }
  const it = testEffect(
    ModelResolver.layer.pipe(
      Layer.provide(Config.testLayer()),
      Layer.provide(Layer.mock(Provider.Service, { get: () => Effect.succeed(provider) })),
      Layer.provide(Layer.mock(Model.Service, { available: () => Effect.succeed([model]) })),
      Layer.provide(Layer.mock(Npm.Service, {})),
      Layer.provide(
        Layer.mock(AISDK.Service, {
          hook: {
            sdk: () => Effect.die("SDK must not load"),
            language: () => Effect.die("Language model must not load"),
          },
        }),
      ),
      Layer.provideMerge(
        AppNodeBuilder.build(
          LayerNode.group([Credential.node, ManagedCredential.node, Integration.node, Database.node]),
          [Isolation.node.replace(Isolation.testLayer(true))],
        ),
      ),
    ),
  )
  it.effect(`blocks ${pkg} chat and media before a cold managed integration can expose its token`, () =>
    Effect.gen(function* () {
      const managed = yield* ManagedCredential.Service
      const resolver = yield* ModelResolver.Service
      const id = JolliCredentialIdentity.integrationID
      yield* managed.preflight(id)
      const ticket = yield* managed.begin(id, "fixture")
      if (!ticket) return yield* Effect.die("Missing ticket")
      yield* managed.oauth(
        id,
        ticket,
        JolliCredentialIdentity.fromExchange(
          { token: "controlled-secret", subject: "student", baseUrl: "https://school.jolli.ai" },
          "https://auth.jolli.ai",
          0,
        ),
      )
      const chat = yield* resolver.resolveModel(model).pipe(Effect.flip)
      expect(chat).toBeInstanceOf(Integration.AuthorizationError)
      for (const resolve of [
        resolver.resolveImage(model).pipe(Effect.asVoid),
        resolver.resolveVideo(model).pipe(Effect.asVoid),
        resolver.resolveDecision(model).pipe(Effect.asVoid),
      ]) {
        const error = yield* resolve.pipe(Effect.flip)
        expect(error).toBeInstanceOf(Integration.AuthorizationError)
        expect(error.message).not.toContain("controlled-secret")
      }
    }),
  )
}
