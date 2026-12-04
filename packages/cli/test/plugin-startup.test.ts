import { OpenCode } from "@opencode/client"
import { Agent } from "@opencode/schema/agent"
import { Integration } from "@opencode/schema/integration"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { expect, test } from "bun:test"
import { Clock, Effect, Fiber } from "effect"
import { it } from "../../core/test/lib/effect"
import { advance } from "../../core/test/lib/clock"
import {
  expectedCatalogs,
  REQUIRED_CATALOG_WAIT,
  waitForIntegration,
  waitForModelCatalog,
} from "../src/services/plugin-startup"
import { prepareRunTarget } from "../src/run/target"
import { loadIntegrations, loadPolicies } from "../src/commands/handlers/auth/shared"

const location = { directory: "/project", project: { id: "project", directory: "/project", canonical: "/project" } }
const response = (data: unknown) => Response.json({ data, location })
const integration = (catalog?: Integration.ModelCatalog, id = "managed") => ({
  id,
  name: id,
  methods: [{ id: "login", type: "oauth", label: "Sign in" }],
  connections: [],
  ...(catalog ? { experimental: { modelCatalog: catalog } } : {}),
})
const catalog = (status: Integration.ModelCatalog["status"], generation = "one"): Integration.ModelCatalog => ({
  providerIDs: ["gateway"],
  generation,
  status,
})

function client(answer: (url: URL) => Response) {
  return OpenCode.make({
    baseUrl: "https://catalog.test",
    fetch: Object.assign(
      async (input: string | URL | Request) => answer(new URL(input instanceof Request ? input.url : input)),
      { preconnect: fetch.preconnect },
    ),
  })
}

it.effect("untargeted auth waits for ordinary cold plugins even with no product feature flags", () =>
  Effect.gen(function* () {
    let plugins = 0
    const sdk = client((url) => {
      if (url.pathname === "/api/plugin") return response(++plugins < 3 ? [] : [{ id: "fixture" }])
      if (url.pathname === "/api/experimental/flag") return response({})
      if (url.pathname === "/api/integration") return response(plugins >= 3 ? [integration(undefined, "ordinary")] : [])
      throw new Error(`Unexpected request: ${url}`)
    })
    const waiting = yield* loadIntegrations(sdk).pipe(Effect.forkChild({ startImmediately: true }))
    yield* advance(() => waiting.pollUnsafe() !== undefined)
    expect(yield* Fiber.join(waiting)).toMatchObject([{ id: "ordinary" }])
    expect(plugins).toBe(3)
  }),
)

it.effect("old servers retain conservative credential policy while other failures remain visible", () =>
  Effect.gen(function* () {
    expect(yield* loadPolicies(client(() => new Response("Not found", { status: 404 })))).toMatchObject([
      { integrationID: "jolli", export: false, create: false, import: false, logout: true },
    ])
    expect(
      yield* loadPolicies(client(() => new Response("Unavailable", { status: 503 }))).pipe(Effect.flip),
    ).toBeInstanceOf(Error)
  }),
)

it.effect("a disabled product provider fails promptly instead of spending the directory budget", () =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis
    const sdk = client((url) =>
      url.pathname === "/api/integration"
        ? response([])
        : Response.json(
            { _tag: "ProviderNotFoundError", providerID: "jolli-openai", message: "Not found" },
            { status: 404 },
          ),
    )
    expect(
      yield* waitForModelCatalog(sdk, { location, providerID: "jolli-openai", flags: { jolli_login: false } }),
    ).toEqual([])
    expect(yield* Clock.currentTimeMillis).toBe(start)
  }),
)

it.effect("waits through missing integration and 404 until a six-second cold catalog publishes", () =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const started = clock.currentTimeMillisUnsafe()
    const paths: string[] = []
    const sdk = client((url) => {
      paths.push(url.pathname)
      if (paths.length === 1)
        return Response.json(
          { _tag: "IntegrationNotFoundError", integrationID: "managed", message: "Not found" },
          { status: 404 },
        )
      if (clock.currentTimeMillisUnsafe() - started < 6_000) return response(integration(catalog("loading")))
      return response(integration(catalog("ready")))
    })
    const waiting = yield* waitForModelCatalog(sdk, { location, integrationID: "managed" }).pipe(
      Effect.forkChild({ startImmediately: true }),
    )
    yield* advance(() => waiting.pollUnsafe() !== undefined)
    expect(yield* Fiber.join(waiting)).toMatchObject([{ experimental: { modelCatalog: { status: "ready" } } }])
    expect(clock.currentTimeMillisUnsafe() - started).toBeGreaterThanOrEqual(6_000)
    expect(paths.length).toBeGreaterThan(2)
    expect(new Set(paths)).toEqual(new Set(["/api/integration/managed"]))
  }),
)

it.effect("returns a confirmed empty catalog and preserves safe failure details", () =>
  Effect.gen(function* () {
    expect(
      yield* waitForModelCatalog(
        client(() => response(integration(catalog("empty")))),
        {
          location,
          integrationID: "managed",
        },
      ),
    ).toMatchObject([{ experimental: { modelCatalog: { status: "empty" } } }])
    const failed = client(() =>
      response(
        integration({ ...catalog("failed"), error: { code: "offline", message: "Sign-in service unavailable" } }),
      ),
    )
    expect(yield* Effect.flip(waitForModelCatalog(failed, { location, integrationID: "managed" }))).toMatchObject({
      code: "failed",
      message: "Model catalog for managed failed: Sign-in service unavailable",
    })
  }),
)

it.effect("changing catalog generations does not restart a required directory's budget", () =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const started = clock.currentTimeMillisUnsafe()
    const generations = new Set<string>()
    const sdk = client(() => {
      const generation = String(Math.floor((clock.currentTimeMillisUnsafe() - started) / 1_000))
      generations.add(generation)
      return response(integration(catalog("loading", generation)))
    })
    const waiting = yield* waitForModelCatalog(sdk, { location, integrationID: "managed" }).pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    )
    yield* advance(() => waiting.pollUnsafe() !== undefined)
    expect(yield* Fiber.join(waiting)).toMatchObject({ code: "timeout" })
    expect(clock.currentTimeMillisUnsafe() - started).toBe(REQUIRED_CATALOG_WAIT)
    expect(generations.size).toBeGreaterThan(5)
  }),
)

it.effect("a required directory waits past the optional budget for the server's own verdict", () =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const started = clock.currentTimeMillisUnsafe()
    // The server fails a refresh at its 45-second deadline; the CLI must still be waiting then.
    const sdk = client(() =>
      response(
        integration(
          clock.currentTimeMillisUnsafe() - started < 45_000
            ? catalog("loading")
            : { ...catalog("failed"), error: { code: "timeout", message: "Directory refresh timed out" } },
        ),
      ),
    )
    const waiting = yield* waitForModelCatalog(sdk, { location, integrationID: "managed" }).pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    )
    yield* advance(() => waiting.pollUnsafe() !== undefined)
    expect(yield* Fiber.join(waiting)).toMatchObject({
      code: "failed",
      message: "Model catalog for managed failed: Directory refresh timed out",
    })
    expect(clock.currentTimeMillisUnsafe() - started).toBeGreaterThanOrEqual(45_000)
    expect(clock.currentTimeMillisUnsafe() - started).toBeLessThan(REQUIRED_CATALOG_WAIT)
  }),
)

it.effect("does not treat an empty integration list as a ready expected catalog", () =>
  Effect.gen(function* () {
    const sdk = client((url) =>
      url.pathname === "/api/integration"
        ? response([])
        : Response.json(
            { _tag: "ProviderNotFoundError", providerID: "gateway", message: "Not found" },
            { status: 404 },
          ),
    )
    const waiting = yield* waitForModelCatalog(sdk, { location, providerID: "jolli-openai" }).pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    )
    yield* advance(() => waiting.pollUnsafe() !== undefined)
    expect(yield* Fiber.join(waiting)).toMatchObject({ code: "timeout" })
  }),
)

it.effect("an unrelated synchronous provider and auth never wait for model discovery", () =>
  Effect.gen(function* () {
    const clock = yield* Clock.currentTimeMillis
    const sdk = client((url) => {
      if (url.pathname === "/api/integration")
        return response([integration(catalog("loading")), integration(undefined, "other")])
      if (url.pathname === "/api/integration/managed") return response(integration(catalog("loading")))
      return response({ ...Provider.Info.empty(Provider.ID.make("other")), integrationID: "other" })
    })
    expect(yield* waitForModelCatalog(sdk, { location, providerID: "other" })).toMatchObject([{ id: "other" }])
    expect(
      yield* waitForIntegration(sdk, {
        location,
        integrationID: "managed",
        ready: (entry) => entry.methods.some((method) => "id" in method && method.id === "login"),
      }),
    ).toMatchObject({ id: "managed" })
    expect(yield* Clock.currentTimeMillis).toBe(clock)
  }),
)

it.effect("auth has its own five-second activation budget", () =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis
    const waiting = yield* waitForIntegration(
      client(() => response(integration(catalog("loading")))),
      {
        location,
        integrationID: "managed",
        ready: () => false,
      },
    ).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
    yield* advance(() => waiting.pollUnsafe() !== undefined)
    expect(yield* Fiber.join(waiting)).toMatchObject({ message: "Integration not found: managed" })
    expect((yield* Clock.currentTimeMillis) - started).toBe(5_000)
  }),
)

it.effect("targeted auth waits for a named method another plugin adds to a listed integration", () =>
  Effect.gen(function* () {
    let reads = 0
    const openai = () => ({
      ...integration(undefined, "openai"),
      methods: [
        { type: "key" },
        ...(++reads < 4 ? [] : [{ id: "chatgpt-browser", type: "oauth", label: "ChatGPT Pro/Plus (browser)" }]),
      ],
    })
    const sdk = client((url) => {
      if (url.pathname === "/api/integration") return response([openai()])
      if (url.pathname === "/api/integration/openai") return response(openai())
      throw new Error(`Unexpected request: ${url}`)
    })
    const waiting = yield* loadIntegrations(sdk, "openai", "chatgpt-browser").pipe(
      Effect.forkChild({ startImmediately: true }),
    )
    yield* advance(() => waiting.pollUnsafe() !== undefined)
    expect((yield* Fiber.join(waiting))[0]?.methods).toContainEqual(expect.objectContaining({ id: "chatgpt-browser" }))
  }),
)

it.effect("an unknown method leaves its listed integration for method resolution after the auth budget", () =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis
    const sdk = client((url) => {
      if (url.pathname === "/api/integration") return response([integration(undefined, "openai")])
      if (url.pathname === "/api/integration/openai") return response(integration(undefined, "openai"))
      throw new Error(`Unexpected request: ${url}`)
    })
    const waiting = yield* loadIntegrations(sdk, "openai", "missing").pipe(Effect.forkChild({ startImmediately: true }))
    yield* advance(() => waiting.pollUnsafe() !== undefined)
    expect(yield* Fiber.join(waiting)).toMatchObject([{ id: "openai" }])
    expect((yield* Clock.currentTimeMillis) - started).toBe(5_000)
    // Labels resolve methods too, so a method named by its label is already present and costs no wait.
    const labelled = yield* Clock.currentTimeMillis
    yield* loadIntegrations(sdk, "openai", "sign in")
    expect(yield* Clock.currentTimeMillis).toBe(labelled)
  }),
)

it.effect("cold auth waits for a human integration name without waiting for its catalog", () =>
  Effect.gen(function* () {
    const listed = { count: 0 }
    const sdk = client((url) => {
      if (url.pathname !== "/api/integration")
        return Response.json(
          { _tag: "IntegrationNotFoundError", integrationID: "Human name", message: "Not found" },
          { status: 404 },
        )
      listed.count++
      return response(listed.count === 1 ? [] : [{ ...integration(catalog("loading")), name: "Human name" }])
    })
    const waiting = yield* waitForIntegration(sdk, { location, integrationID: "human NAME" }).pipe(
      Effect.forkChild({ startImmediately: true }),
    )
    yield* advance(() => waiting.pollUnsafe() !== undefined)
    expect(yield* Fiber.join(waiting)).toMatchObject({ id: "managed", name: "Human name" })
  }),
)

test("product expectations stay centralized while configuration and agent candidates take precedence", () => {
  expect(expectedCatalogs([], { flags: { jolli_login: true } })).toEqual([{ integrationID: "jolli" }])
  expect(expectedCatalogs([], { flags: { jolli_login: false } })).toEqual([])
  expect(expectedCatalogs([], { providerID: "other" })).toEqual([{ providerID: "other" }])
  expect(expectedCatalogs([{ type: "document", info: { model: "configured/chat" } }])).toEqual([
    { providerID: "configured" },
  ])
  expect(
    expectedCatalogs([
      {
        type: "document",
        info: {
          default_agent: "review",
          model: { providerID: "default", model: "one" },
          agents: { review: { model: { providerID: "agent", model: "two" } } },
        },
      },
    ]),
  ).toEqual([{ providerID: "agent" }])
})

it.effect("run waits on its final location and keeps the agent default unpinned", () =>
  Effect.gen(function* () {
    const paths: string[] = []
    const sdk = client((url) => {
      paths.push(url.pathname)
      if (url.pathname === "/api/plugin") return response([{ id: "fixture" }])
      if (url.pathname === "/api/config")
        return Response.json([{ type: "document", info: { default_agent: "review" } }])
      if (url.pathname === "/api/experimental/flag") return response({ jolli_login: true })
      if (url.pathname === "/api/agent")
        return response([
          {
            ...Agent.Info.default(Agent.ID.make("review")),
            model: { providerID: "other", id: "agent-model" },
          },
        ])
      if (url.pathname === "/api/integration")
        return response([integration(catalog("loading")), integration(undefined, "other")])
      if (url.pathname === "/api/provider/other")
        return response({ ...Provider.Info.empty(Provider.ID.make("other")), integrationID: "other" })
      if (url.pathname === "/api/model/default")
        return response(Model.Info.default(Provider.ID.make("default"), Model.ID.make("global")))
      throw new Error(`Unexpected request: ${url}`)
    })
    expect(
      yield* prepareRunTarget({ client: sdk, location, session: undefined, model: undefined, agent: undefined }),
    ).toEqual({ model: undefined, agent: undefined })
    expect(paths.at(-1)).toBe("/api/model/default")
    expect(paths).not.toContain("/api/integration/jolli")
  }),
)

// Append to packages/cli/test/plugin-startup.test.ts using its existing helpers.
test("models ignores configured providers without a managed directory", () => {
  expect(
    expectedCatalogs([{ type: "document", info: { providers: { "jolli-openai": {}, ordinary: {} } } }], {
      all: true,
      flags: { jolli_login: false },
    }),
  ).toEqual([])
})

it.effect("an absent ordinary provider does not consume the catalog budget", () =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis
    const sdk = client((url) =>
      url.pathname === "/api/integration"
        ? response([])
        : Response.json(
            { _tag: "ProviderNotFoundError", providerID: "missing", message: "Not found" },
            { status: 404 },
          ),
    )
    expect(yield* waitForModelCatalog(sdk, { location, providerID: "missing" })).toEqual([])
    expect(yield* Clock.currentTimeMillis).toBe(started)
  }),
)

it.effect("untargeted auth does not require a product integration to register", () =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis
    const sdk = client((url) => {
      if (url.pathname === "/api/plugin") return response([{ id: "ordinary" }])
      if (url.pathname === "/api/integration") return response([integration(undefined, "ordinary")])
      throw new Error(`Unexpected request: ${url}`)
    })
    expect(yield* loadIntegrations(sdk)).toMatchObject([{ id: "ordinary" }])
    expect(yield* Clock.currentTimeMillis).toBe(started)
  }),
)

it.effect("optional failure is terminal while another directory still finishes loading", () =>
  Effect.gen(function* () {
    let reads = 0
    const sdk = client(() =>
      response([
        integration(catalog("failed"), "unavailable"),
        integration(catalog(++reads < 3 ? "loading" : "ready"), "available"),
      ]),
    )
    const waiting = yield* waitForModelCatalog(sdk, { location, required: false }).pipe(
      Effect.forkChild({ startImmediately: true }),
    )
    yield* advance(() => waiting.pollUnsafe() !== undefined)
    expect(yield* Fiber.join(waiting)).toHaveLength(2)
    expect(reads).toBe(3)
  }),
)

for (const selected of [false, true]) {
  it.effect(`implicit run tolerates an unrelated failed directory (selected=${selected})`, () =>
    Effect.gen(function* () {
      const paths: string[] = []
      const sdk = client((url) => {
        paths.push(url.pathname)
        if (url.pathname === "/api/plugin") return response([{ id: "fixture" }])
        if (url.pathname === "/api/config")
          return Response.json(selected ? [{ type: "document", info: { model: "jolli-openai/chat" } }] : [])
        if (url.pathname === "/api/experimental/flag") return response({ jolli_login: true })
        if (url.pathname === "/api/agent") return response([])
        if (url.pathname === "/api/integration/jolli") return response(integration(catalog("failed"), "jolli"))
        if (url.pathname === "/api/integration")
          return response([integration({ ...catalog("failed"), providerIDs: ["jolli-openai"] }, "jolli")])
        if (url.pathname === "/api/model/default")
          return response(Model.Info.default(Provider.ID.make("ordinary"), Model.ID.make("chat")))
        throw new Error(`Unexpected request: ${url}`)
      })
      const result = yield* prepareRunTarget({
        client: sdk,
        location,
        session: undefined,
        model: undefined,
        agent: undefined,
      }).pipe(Effect.result)
      expect(result._tag).toBe(selected ? "Failure" : "Success")
      expect(paths.includes("/api/model/default")).toBe(!selected)
      if (result._tag === "Failure") expect(result.failure).toMatchObject({ code: "failed" })
    }),
  )
}

for (const directory of ["loading", "absent"] as const) {
  it.effect(`implicit run goes on without an optional directory that stays ${directory}`, () =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis
      const sdk = client((url) => {
        if (url.pathname === "/api/plugin") return response([{ id: "fixture" }])
        if (url.pathname === "/api/config") return Response.json([])
        if (url.pathname === "/api/experimental/flag") return response({ jolli_login: true })
        if (url.pathname === "/api/agent") return response([])
        if (url.pathname === "/api/integration/jolli")
          return directory === "loading"
            ? response(integration(catalog("loading"), "jolli"))
            : Response.json(
                { _tag: "IntegrationNotFoundError", integrationID: "jolli", message: "Not found" },
                { status: 404 },
              )
        if (url.pathname === "/api/model/default")
          return response(Model.Info.default(Provider.ID.make("ordinary"), Model.ID.make("chat")))
        throw new Error(`Unexpected request: ${url}`)
      })
      const preparing = yield* prepareRunTarget({
        client: sdk,
        location,
        session: undefined,
        model: undefined,
        agent: undefined,
      }).pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
      yield* advance(() => preparing.pollUnsafe() !== undefined)
      expect((yield* Fiber.join(preparing))._tag).toBe("Success")
      expect((yield* Clock.currentTimeMillis) - started).toBe(20_000)
    }),
  )
}

it.effect("a selected directory that never settles still fails the run at the budget", () =>
  Effect.gen(function* () {
    const sdk = client((url) => {
      if (url.pathname === "/api/plugin") return response([{ id: "fixture" }])
      if (url.pathname === "/api/experimental/flag") return response({ jolli_login: true })
      if (url.pathname === "/api/integration")
        return response([integration({ ...catalog("loading"), providerIDs: ["jolli-openai"] }, "jolli")])
      throw new Error(`Unexpected request: ${url}`)
    })
    const preparing = yield* prepareRunTarget({
      client: sdk,
      location,
      session: undefined,
      model: { providerID: "jolli-openai", id: "chat" },
      agent: undefined,
    }).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
    yield* advance(() => preparing.pollUnsafe() !== undefined)
    expect(yield* Fiber.join(preparing)).toMatchObject({ code: "timeout" })
  }),
)

it.effect("run preparation reports the server's failure instead of a generic wrapper", () =>
  Effect.gen(function* () {
    const sdk = client((url) => {
      if (url.pathname === "/api/plugin") return response([{ id: "fixture" }])
      if (url.pathname === "/api/experimental/flag") return response({})
      if (url.pathname === "/api/config") return new Response("Unavailable", { status: 503 })
      throw new Error(`Unexpected request: ${url}`)
    })
    const error = yield* prepareRunTarget({
      client: sdk,
      location,
      session: undefined,
      model: undefined,
      agent: undefined,
    }).pipe(Effect.flip)
    expect(error).toMatchObject({ message: "UnexpectedStatus: 503" })
  }),
)
