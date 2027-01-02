import { describe, expect } from "bun:test"
import { ai } from "@opencode/ai/effect"
import { compileRequest } from "@opencode/ai/testing"
import { LLMClient, RequestExecutor } from "@opencode/ai/route"
import { SUPPORTED_PROTOCOLS } from "@opencode/jolli/gateway-config"
import { Document, Info } from "@opencode/schema/config"
import { Effect, Layer, Stream } from "effect"
import { HttpClientResponse } from "effect/http"
import { JolliProviderConfig } from "../../../src/plugin/jolli/provider-config.js"
import { type CatalogSnapshot } from "../../../src/plugin/jolli/cache.js"
import { ModelResolver } from "../../../src/model-resolver.js"
import { ManagedPolicy } from "../../../src/managed-policy.js"
import { Credential } from "../../../src/credential.js"
import { Integration } from "../../../src/integration.js"
import { Provider } from "../../../src/provider.js"
import { Model } from "../../../src/model.js"
import { it } from "../../lib/effect.js"

const snapshot: CatalogSnapshot = {
  courses: [],
  assistants: {},
  models: SUPPORTED_PROTOCOLS.map((protocol) => ({
    id: protocol,
    name: "upstream-model",
    protocol,
    vendor: "Fixture",
    category: "Premium",
    description: null,
    isActive: true,
  })),
}

describe("Jolli provider config", () => {
  it.effect("uses the gateway vendor labels within each protocol without changing model routing", () =>
    Effect.sync(() => {
      const group = (...vendors: string[]) =>
        JolliProviderConfig.providers(
          {
            ...snapshot,
            models: vendors.map((vendor, index) => ({
              ...snapshot.models[0],
              protocol: "google",
              id: "m" + index,
              vendor,
            })),
          },
          "https://school.jolli.ai",
          { mode: "cli" },
        )[0]
      expect(group("Pine").info.name).toBe("Pine")
      expect(group("Pine", "Elm", "Pine").info.name).toBe("Elm / Pine")
      expect(group("Pine", "Elm", "Willow").info.name).toBe("Elm +2")
      expect(group("").info.name).toBe("google")
      expect(group("Pine").info.id).toBe(Provider.ID.make("jolli-google"))
    }),
  )

  it.effect("uses text for empty modality metadata and preserves explicit image support", () =>
    Effect.sync(() => {
      for (const inputModalities of [[], ["text", "image"]]) {
        const providers = JolliProviderConfig.providers(
          { ...snapshot, models: snapshot.models.map((model) => ({ ...model, inputModalities })) },
          "https://school.jolli.ai",
          { mode: "cli" },
        )
        providers.forEach((provider) =>
          provider.models.forEach((model) => {
            expect(model.capabilities.input).toEqual(inputModalities.length ? inputModalities : ["text"])
          }),
        )
      }
    }),
  )
  it.effect("does not advertise image input when the gateway omits modality metadata", () =>
    Effect.sync(() => {
      const providers = JolliProviderConfig.providers(snapshot, "https://school.jolli.ai", { mode: "cli" })
      expect(providers).toHaveLength(4)
      providers.forEach((provider) =>
        provider.models.forEach((model) => {
          expect(model.capabilities.input).toEqual(["text"])
        }),
      )
    }),
  )
  it.effect("constructs real native routes for all four protocols, with their gateway path conventions", () =>
    Effect.gen(function* () {
      const providers = JolliProviderConfig.providers(snapshot, "https://school.jolli.ai/classroom", { mode: "cli" })
      expect(providers).toHaveLength(4)
      const paths: string[] = []
      for (const provider of providers) {
        const model = yield* ModelResolver.fromCatalogModel(
          {
            ...provider.models[0],
            package: provider.info.package,
            settings: provider.info.settings,
          },
          Credential.OAuth.make({
            type: "oauth",
            methodID: Integration.MethodID.make("oauth"),
            access: "jwt",
            refresh: "",
            expires: 0,
          }),
        )
        const request = ai.request({ model, prompt: "Hello" })
        const compiled = yield* compileRequest(request)
        expect(JSON.stringify(compiled.body)).not.toContain("jwt")
        yield* Effect.gen(function* () {
          const llm = yield* LLMClient.Service
          yield* llm.stream(request).pipe(Stream.runDrain, Effect.ignore)
        }).pipe(
          Effect.provide(
            LLMClient.layer.pipe(
              Layer.provide(
                Layer.succeed(RequestExecutor.Service, {
                  execute: (request) =>
                    Effect.sync(() => {
                      paths.push(new URL(request.url).pathname)
                      return HttpClientResponse.fromWeb(request, Response.json({ error: "fixture" }, { status: 400 }))
                    }),
                }),
              ),
            ),
          ),
        )
        expect(JSON.stringify(provider)).not.toContain("jwt")
      }
      expect(paths).toEqual([
        "/api/v1/messages",
        "/api/v1/responses",
        "/api/v1beta/models/upstream-model:streamGenerateContent",
        "/api/v1/chat/completions",
      ])
    }),
  )

  it.effect("filters grants before registering models and selects only legal fallback candidates", () =>
    Effect.sync(() => {
      const providers = JolliProviderConfig.providers(
        {
          ...snapshot,
          assistants: {
            course: [
              {
                id: 1,
                name: "Tutor",
                blurb: "",
                icon: "bot",
                accent: 1,
                worksThroughProblems: false,
                answersFromMaterialsOnly: false,
                showCitations: false,
                modelId: "google",
                allowedModelIds: ["google"],
              },
            ],
          },
        },
        "https://school.jolli.ai",
        { mode: "cli" },
      )
      expect(providers.map((provider) => String(provider.info.id))).toEqual(["jolli-google"])
      expect(JolliProviderConfig.select(providers, { providerID: "jolli-openai", modelID: "not-granted" })).toEqual({
        providerID: Provider.ID.make("jolli-google"),
        modelID: Model.ID.make("google"),
      })
      expect(
        JolliProviderConfig.providers({ ...snapshot, models: [] }, "https://school.jolli.ai", { mode: "cli" }),
      ).toEqual([])
      expect(
        JolliProviderConfig.providers(
          { ...snapshot, models: [{ ...snapshot.models[0], protocol: "unknown" }] },
          "https://school.jolli.ai",
          { mode: "cli" },
        ),
      ).toEqual([])
    }),
  )

  // JOLLI (D2): a Desktop build's gateway pin reaches the host only through the frozen startup options.
  it.effect("takes a valid Desktop gateway pin from startup options, never in a managed service", () =>
    Effect.sync(() => {
      expect(JolliProviderConfig.startup({ mode: "cli", release: true })).toEqual({
        mode: "cli",
        release: true,
        gatewayURL: undefined,
        defaults: true,
      })
      expect(
        JolliProviderConfig.startup({ mode: "cli", release: true, gatewayURL: "https://gateway.example/api/" })
          .gatewayURL,
      ).toBe("https://gateway.example/api")
      expect(
        JolliProviderConfig.startup({ mode: "cli", managed: true, gatewayURL: "https://gateway.example/api" })
          .gatewayURL,
      ).toBeUndefined()
      for (const invalid of [
        "ftp://gateway.example",
        "https://user:secret@gateway.example",
        "https://gateway.example/?tenant=x",
        "https://gateway.example/#x",
        "not a url",
      ])
        expect(JolliProviderConfig.startup({ mode: "cli", gatewayURL: invalid }).gatewayURL).toBeUndefined()
      // The release lock still applies: the pin only changes which gateway the Jolli providers use.
      const pinned = JolliProviderConfig.startup({ mode: "cli", release: true, gatewayURL: "https://gateway.example" })
      expect(ManagedPolicy.decision(JolliProviderConfig.policies(pinned), "provider.use", "openai")).toBe("deny")
      expect(JolliProviderConfig.gateway("https://evil.example", pinned.gatewayURL)).toEqual({
        baseURL: "https://gateway.example",
        tenantSlug: undefined,
      })
    }),
  )

  it.effect("retains CLI defaults while Desktop policy limits providers and managed policy remains authoritative", () =>
    Effect.sync(() => {
      expect(JolliProviderConfig.policies({ mode: "cli" })).toEqual([])
      const desktop = new Document({
        type: "document",
        info: new Info({ policies: JolliProviderConfig.policies({ mode: "desktop" }) }),
      })
      const user = new Document({
        type: "document",
        info: new Info({ policies: [{ action: "provider.use", resource: "*", effect: "allow" }] }),
      })
      expect(ManagedPolicy.decision(ManagedPolicy.statements([desktop, user]), "provider.use", "openai")).toBe("deny")
      expect(ManagedPolicy.decision(ManagedPolicy.statements([desktop, user]), "provider.use", "jolli-openai")).toBe(
        "allow",
      )
      const managed = new Document({
        type: "document",
        info: new Info({ policies: [{ action: "provider.use", resource: "jolli-openai", effect: "deny" }] }),
      })
      expect(
        ManagedPolicy.decision(ManagedPolicy.statements([managed, desktop, user]), "provider.use", "jolli-openai"),
      ).toBe("deny")
    }),
  )
})

it.effect("unknown grants never expose the complete model index or widen verified cached grants", () =>
  Effect.sync(() => {
    const choice = {
      id: 1,
      name: "Tutor",
      blurb: "",
      icon: "bot",
      accent: 1,
      worksThroughProblems: false,
      answersFromMaterialsOnly: false,
      showCitations: false,
      modelId: "google",
      allowedModelIds: ["google"],
    }
    const publish = (
      assistants: CatalogSnapshot["assistants"],
      assistantsUnknown: string[],
      unavailable?: CatalogSnapshot["unavailable"],
    ) =>
      JolliProviderConfig.providers(
        { ...snapshot, assistants, assistantsUnknown, unavailable },
        "https://school.jolli.ai",
        { mode: "cli" },
      ).flatMap((provider) => provider.models.map((model) => String(model.id)))
    expect(publish({ unknown: [] }, ["unknown"])).toEqual([])
    expect(publish({ known: [choice], unknown: [] }, ["unknown"])).toEqual(["google"])
    expect(publish({ known: [] }, [], [{ tenantSlug: "school", orgSlug: "offline" }])).toEqual([])
    expect(publish({ known: [] }, [])).toHaveLength(4)
    expect(publish({ known: [{ ...choice, allowedModelIds: [] }], unknown: [] }, ["unknown"])).toHaveLength(4)
    expect(
      JolliProviderConfig.providers(
        { ...snapshot, assistants: { old: [] }, assistantsKept: ["old"] },
        "https://school.jolli.ai",
        { mode: "cli" },
      ),
    ).toEqual([])
  }),
)
