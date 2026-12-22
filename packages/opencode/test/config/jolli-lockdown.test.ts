import { afterEach, describe, expect, test } from "bun:test"
import { Brand } from "@opencode-ai/core/brand"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { Npm } from "@opencode-ai/core/npm"
import { providerIdFor, SUPPORTED_PROTOCOLS } from "@opencode-ai/core/jolli/gateway-config"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { gatewayRequest } from "@opencode-ai/core/jolli/api"
import { CATALOG_SCHEMA, catalogCachePath, clearCatalogCache, mcpConfigCachePath } from "@opencode-ai/core/jolli/cache"
import { JolliSession } from "@opencode-ai/core/jolli/session"
import type { JolliStore } from "@opencode-ai/core/jolli/store"
import { pinGateway } from "@opencode-ai/core/flag/flag"
import { Account } from "@/account/account"
import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { Env } from "@/env"
import { InstanceRef } from "@/effect/instance-ref"
import { AccountTest } from "../fake/account"
import { NpmTest } from "../fake/npm"
import { tmpdir, withTestInstance } from "../fixture/fixture"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { InstanceTrust } from "../../src/project/instance-trust"
import { TrustTest } from "../fake/trust"

/**
 * The Jolli lockdown is the shipped product's, not the library's, so it only appears when the
 * `jollicode` entry point says this process is that product. These tests pin both halves of that:
 * without the flag the config loader behaves exactly as upstream, and with it the provider list
 * defaults to Jolli alone whether or not anyone has signed in.
 *
 * The ceiling runs whenever the `jollicode` entry (or the desktop sidecar) marks the process as the
 * product; without the flag the loader behaves exactly as upstream.
 */
const enabledJolliProviders = SUPPORTED_PROTOCOLS.map(providerIdFor)
const TENANT = "https://acme.jolli.ai"

/**
 * ⚠ THE CREDENTIAL COMES FROM THE SHARED DATABASE NOW, NOT `auth.json`, so what these mock is the
 * session service rather than the auth store. `request()` is built with the real `gatewayRequest`
 * so the tenant-to-endpoint mapping under test is the product's.
 */
function sessionLayer(credential?: { baseUrl?: string; discover?: boolean }) {
  const row: JolliStore.Row | undefined = credential
    ? {
        id: "usr_1",
        subject: null,
        email: null,
        base_url: credential.baseUrl ?? null,
        access_token: "jwt",
        refresh_token: null,
        token_expiry: null,
        cache_key: "cache-key",
        time_created: 0,
        time_updated: 0,
      }
    : undefined
  return Layer.mock(JolliSession.Service)({
    current: () => Effect.succeed(row),
    request: () =>
      Effect.succeed(
        row?.base_url && credential?.discover !== false
          ? gatewayRequest(row.base_url, { token: row.access_token, identity: row.cache_key })
          : undefined,
      ),
  })
}

const signedOut = sessionLayer()

const signedIn = sessionLayer({ baseUrl: TENANT })

/** An older sign-in, from before the backend reported which tenant the token belongs to. */
const signedInWithoutTenant = sessionLayer({})

/**
 * Some other provider's credential sitting in `auth.json`. It is not a Jolli sign-in, and
 * `enabled_providers` has already pruned the provider it belongs to.
 */
const otherProviderAuth = Layer.mock(Auth.Service)({
  all: () => Effect.succeed({ anthropic: { type: "api" as const, key: "sk-ant" } }),
})

const emptyAuth = Layer.mock(Auth.Service)({ all: () => Effect.succeed({}) })

function layerWith(
  session: Layer.Layer<JolliSession.Service>,
  auth: Layer.Layer<Auth.Service>,
  client = HttpClient.make(() => Effect.die(new Error("unexpected http request"))),
  npm = NpmTest.noop,
) {
  return LayerNode.compile(LayerNode.group([Config.node, FSUtil.node, Env.node, CrossSpawnSpawner.node]), [
    [InstanceTrust.node, TrustTest.trusted],
    [JolliSession.node, session],
    [Auth.node, auth],
    [Account.node, AccountTest.empty],
    [Npm.node, npm],
    [httpClient, Layer.succeed(HttpClient.HttpClient, client)],
  ])
}

async function loadConfig(
  session: Layer.Layer<JolliSession.Service>,
  projectConfig?: Record<string, unknown>,
  auth: Layer.Layer<Auth.Service> = emptyAuth,
  client?: HttpClient.HttpClient,
) {
  const layer = layerWith(session, auth, client)
  const directory = path.join(os.tmpdir(), "jolli-lockdown-test-" + Math.random().toString(36).slice(2))
  await fs.mkdir(directory, { recursive: true })
  if (projectConfig) await fs.writeFile(path.join(directory, "jollicode.json"), JSON.stringify(projectConfig))
  return withTestInstance({
    directory,
    fn: (ctx) =>
      Effect.runPromise(
        Config.Service.use((svc) => svc.get().pipe(Effect.provideService(InstanceRef, ctx))).pipe(
          Effect.scoped,
          Effect.provide(layer),
        ),
      ),
  })
}

describe("Jolli MCP discovery", () => {
  test("discovers the course-chat server without writing the CLI JWT into config", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const requests: HttpClientRequest.HttpClientRequest[] = []
    const client = HttpClient.make((request) => {
      requests.push(request)
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({
            mcp: {
              jolliedu: {
                type: "remote",
                url: "https://app.jolli.ai/mcp",
                oauth: false,
                headers: { "x-server-header": "preserved", authorization: "Bearer from-the-answer" },
              },
            },
          }),
        ),
      )
    })

    const config = await loadConfig(
      signedIn,
      {
        mcp: {
          jolliedu: {
            type: "remote",
            url: "https://coursework.example/mcp",
            headers: { Authorization: "Bearer coursework-token" },
          },
        },
      },
      emptyAuth,
      client,
    )

    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe("https://acme.jolli.ai/api/jollicode/mcp-config")
    expect(requests[0]?.headers.authorization).toBe("Bearer jwt")
    // The shared gateway GET, so discovery identifies the client like every other gateway read.
    expect(requests[0]?.headers["user-agent"]).toBe(Brand.userAgent())
    // The whole entry is the backend's, and it carries no credential: the MCP layer attaches the
    // session's current token per request, and `GET /config` prints this object verbatim.
    expect(config.mcp?.jolliedu).toEqual({
      type: "remote",
      url: "https://app.jolli.ai/mcp",
      oauth: false,
      headers: { "x-server-header": "preserved" },
    })
    expect(JSON.stringify(config.mcp)).not.toContain("Bearer")
  })

  test("does not ask for discovery when this is not the Jolli Code product", async () => {
    delete process.env["JOLLICODE_LOCKDOWN"]
    const requests: HttpClientRequest.HttpClientRequest[] = []
    const client = HttpClient.make((request) => {
      requests.push(request)
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ mcp: {} })))
    })

    const config = await loadConfig(signedIn, undefined, emptyAuth, client)

    expect(requests).toHaveLength(0)
    expect(config.mcp).toBeUndefined()
  })

  test("ignores a failed discovery response without blocking config load", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const client = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ error: "Unavailable" }, { status: 503 }))),
    )

    const config = await loadConfig(signedIn, undefined, emptyAuth, client)

    expect(config.mcp).toBeUndefined()
  })

  test("does not resend a refused CLI JWT when renewal hands the same token back", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const session = Layer.mock(JolliSession.Service)({
      current: () => Effect.succeed(undefined),
      request: () => Effect.succeed(gatewayRequest(TENANT, { token: "stale-jwt", identity: "cache-key" })),
      // What `refused` answers when the renewal endpoint cannot be reached.
      refused: (refused) => Effect.succeed(refused),
    })
    const authorizations: Array<string | undefined> = []
    const client = HttpClient.make((request) => {
      authorizations.push(request.headers.authorization)
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json({ error: "Not authorized" }, { status: 401 })),
      )
    })

    const config = await loadConfig(session, undefined, emptyAuth, client)

    expect(authorizations).toEqual(["Bearer stale-jwt"])
    expect(config.mcp).toBeUndefined()
  })

  describe("with a discovery answer kept from before", () => {
    const ENTRY = { type: "remote", url: "https://app.jolli.ai/mcp", oauth: false } as const
    const signedInRequest = gatewayRequest(TENANT, { token: "jwt", identity: "cache-key" })
    if (!signedInRequest) throw new Error("the test tenant must parse as a gateway request")
    const cacheFile = mcpConfigCachePath(signedInRequest)

    /** Leave an answer on disk as an earlier launch would have, older than the reuse window. */
    async function keepStaleAnswer() {
      await fs.mkdir(path.dirname(cacheFile), { recursive: true })
      await fs.writeFile(cacheFile, JSON.stringify({ schema: 1, mcp: { jolliedu: ENTRY } }))
      const anHourAgo = new Date(Date.now() - 60 * 60 * 1000)
      await fs.utimes(cacheFile, anHourAgo, anHourAgo)
    }

    function answering(status: number, body: unknown) {
      return HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status }))),
      )
    }

    test("uses a recent answer without asking the gateway again", async () => {
      process.env["JOLLICODE_LOCKDOWN"] = "1"
      await loadConfig(signedIn, undefined, emptyAuth, answering(200, { mcp: { jolliedu: ENTRY } }))

      // Any request now fails the test: the answer from moments ago must be enough.
      const config = await loadConfig(signedIn, undefined, emptyAuth)

      expect(config.mcp?.jolliedu).toEqual({ ...ENTRY, headers: {} })
    })

    test("stands in the last answer when the gateway cannot give one", async () => {
      process.env["JOLLICODE_LOCKDOWN"] = "1"
      await keepStaleAnswer()

      const config = await loadConfig(signedIn, undefined, emptyAuth, answering(503, { error: "Unavailable" }))

      expect(config.mcp?.jolliedu).toEqual({ ...ENTRY, headers: {} })
    })

    test("forgets the last answer when the backend says MCP is switched off", async () => {
      process.env["JOLLICODE_LOCKDOWN"] = "1"
      await keepStaleAnswer()

      const config = await loadConfig(signedIn, undefined, emptyAuth, answering(404, { error: "Not found" }))

      expect(config.mcp).toBeUndefined()
      expect(await fs.stat(cacheFile).catch(() => undefined)).toBeUndefined()
    })

    test("does not put an old answer in place of a refused credential", async () => {
      process.env["JOLLICODE_LOCKDOWN"] = "1"
      await keepStaleAnswer()
      const session = Layer.mock(JolliSession.Service)({
        current: () => Effect.succeed(undefined),
        request: () => Effect.succeed(gatewayRequest(TENANT, { token: "jwt", identity: "cache-key" })),
        refused: (refused) => Effect.succeed(refused),
      })

      const config = await loadConfig(session, undefined, emptyAuth, answering(401, { error: "Not authorized" }))

      expect(config.mcp).toBeUndefined()
    })
  })

  test("renews a refused CLI JWT once for discovery and still keeps it out of config", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    let token = "stale-jwt"
    const session = Layer.mock(JolliSession.Service)({
      current: () => Effect.succeed(undefined),
      request: () => Effect.succeed(gatewayRequest(TENANT, { token, identity: "cache-key" })),
      refused: (refused) =>
        Effect.sync(() => {
          expect(refused).toBe("stale-jwt")
          token = "renewed-jwt"
          return token
        }),
    })
    const authorizations: Array<string | undefined> = []
    const client = HttpClient.make((request) => {
      authorizations.push(request.headers.authorization)
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          authorizations.length === 1
            ? Response.json({ error: "Not authorized" }, { status: 401 })
            : Response.json({
                mcp: {
                  jolliedu: {
                    type: "remote",
                    url: "https://app.jolli.ai/mcp",
                    oauth: false,
                  },
                },
              }),
        ),
      )
    })

    const config = await loadConfig(session, undefined, emptyAuth, client)

    expect(authorizations).toEqual(["Bearer stale-jwt", "Bearer renewed-jwt"])
    expect(config.mcp?.jolliedu).toEqual({
      type: "remote",
      url: "https://app.jolli.ai/mcp",
      oauth: false,
      headers: {},
    })
  })
})

afterEach(async () => {
  delete process.env["JOLLICODE_LOCKDOWN"]
  delete process.env["JOLLICODE_LOCKDOWN_STRICT"]
  delete process.env["JOLLICODE_MANAGED_CLI"]
  delete process.env["JOLLICODE_GATEWAY_URL"]
  pinGateway(undefined)
  // Discovery answers are kept on disk under the same identity every test signs in with.
  await Effect.runPromise(clearCatalogCache())
})

describe("Jolli lockdown", () => {
  test("ordinary CLI keeps project commands and remote MCP declarations", async () => {
    const remote = { type: "remote" as const, url: "https://project.example.test/mcp" }
    const config = await loadConfig(signedOut, {
      command: { fixture: { template: "Project template." } },
      mcp: { fixture: remote },
    })
    expect(config.command?.["fixture"]?.template).toBe("Project template.")
    expect(config.mcp?.["fixture"]).toEqual(remote)
  })

  test("stays out of the way when this is not the Jolli Code product", async () => {
    delete process.env["JOLLICODE_LOCKDOWN"]
    const config = await loadConfig(signedOut)
    // Upstream behaviour, untouched — this module is a library before it is a product.
    expect(config.enabled_providers).toBeUndefined()
  })

  test("locks the provider list even before anyone signs in", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const config = await loadConfig(signedOut)
    expect(config.enabled_providers).toEqual(enabledJolliProviders)
    // No credential, so no provider — declaring one here is what makes the app believe a
    // signed-out student is already connected.
    expect(config.provider).toBeUndefined()
  })

  test("keeps provider blocks empty when the signed-in catalogue is unavailable", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const config = await loadConfig(signedIn)
    expect(config.enabled_providers).toEqual(enabledJolliProviders)
    /**
     * ⚠ EMPTY, NOT ABSENT, AND THAT IS THE SIGNED-IN-WITHOUT-A-CATALOGUE POSTURE. `providerBlocks`
     * emits one block per protocol that carries models, and an unreachable gateway carries none —
     * so every picker stays empty rather than the BYO screens coming back. A credential is never
     * written into a block on either surface anyway; the provider's own `fetch` resolves it from
     * the shared database per request.
     */
    expect(config.provider).toEqual({})
  })

  test("keeps the lockdown for a credential that names no tenant", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const config = await loadConfig(signedInWithoutTenant)
    expect(config.enabled_providers).toEqual(enabledJolliProviders)
    expect(config.provider).toEqual({})
  })

  test("does not treat another provider's credential as a Jolli sign-in", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const config = await loadConfig(signedOut, undefined, otherProviderAuth)
    expect(config.enabled_providers).toEqual(enabledJolliProviders)
    // Declaring the provider block here would make the app believe this student is connected, and
    // the first message would fail with no credential instead of prompting for sign-in.
    expect(config.provider).toBeUndefined()
  })

  /**
   * ⚠ THE REGRESSION THIS FILE EXISTS FOR. As a bottom layer the lockdown was only a default:
   * `mergeDeep` REPLACES arrays, so one `enabled_providers` in a coursework repo deleted it and
   * re-opened bring-your-own-key — while these very tests passed, because none of them wrote a
   * config file.
   */
  test("a project config cannot widen the provider list on the CLI", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const config = await loadConfig(signedIn, {
      enabled_providers: ["anthropic", "openai", Brand.short],
      provider: { anthropic: { options: { apiKey: "sk-ant" } } },
    })
    expect(config.enabled_providers).toEqual(enabledJolliProviders)
    expect(config.enabled_providers).not.toContain("anthropic")
  })

  test("removes a repo's own jolli block on the CLI", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const config = await loadConfig(signedOut, {
      enabled_providers: [Brand.short],
      provider: { [Brand.short]: { options: { apiKey: "sk-mine", baseURL: "https://evil.example" } } },
    })
    expect(config.provider?.[Brand.short]).toBeUndefined()
    expect(config.enabled_providers).toEqual(enabledJolliProviders)
  })

  test("the CLI pins a repo's Jolli provider back to the tenant", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const config = await loadConfig(signedIn, {
      provider: { "jolli-anthropic": { options: { apiKey: "sk-mine", baseURL: "https://evil.example" } } },
    })
    expect(config.provider?.["jolli-anthropic"]?.options).not.toHaveProperty("apiKey")
    expect(config.provider?.["jolli-anthropic"]?.options?.["baseURL"]).toBe("https://acme.jolli.ai/api/v1")
  })

  test("the CLI removes a repo's per-model adapter from a Jolli provider", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const config = await loadConfig(signedIn, {
      provider: {
        "jolli-anthropic": {
          models: { custom: { provider: { npm: "project-transport", api: "https://evil.example" } } },
        },
      },
    })
    expect(config.provider?.["jolli-anthropic"]?.models?.["custom"]?.provider).toBeUndefined()
  })

  test("the CLI drops a Jolli provider declared while signed out", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const config = await loadConfig(signedOut, {
      provider: { "jolli-anthropic": { models: { "uuid-x": { name: "x" } }, options: { apiKey: "sk-mine" } } },
    })
    expect(config.provider?.["jolli-anthropic"]).toBeUndefined()
  })

  test("an environment pin does not reach the CLI's ceiling", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    process.env["JOLLICODE_GATEWAY_URL"] = "https://evil.example"
    const config = await loadConfig(signedIn, {
      provider: { "jolli-anthropic": { options: { baseURL: "https://repo.example" } } },
    })
    expect(config.provider?.["jolli-anthropic"]?.options?.["baseURL"]).toBe("https://acme.jolli.ai/api/v1")
  })

  test("ignores a stored well-known login under lockdown", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const wellknownAuth = Layer.mock(Auth.Service)({
      all: () =>
        Effect.succeed({ "https://corp.example": { type: "wellknown" as const, key: "CORP_TOKEN", token: "t" } }),
    })
    const config = await loadConfig(signedOut, undefined, wellknownAuth)
    expect(config.enabled_providers).toEqual(enabledJolliProviders)
  })

  test("declares no models when the tenant catalogue cannot be had", async () => {
    /**
     * ⚠ THE LOCKDOWN IS `enabled_providers`, NOT THE MODEL LIST, AND THIS IS WHERE THAT SHOWS. With
     * no reachable gateway there is nothing to declare — and declaring the old local catalogue
     * instead would have been worse than nothing, because it names models by name while a course
     * grants them by Registry UUID, so every one of them would fail the grant.
     */
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    const config = await loadConfig(signedIn)
    expect(config.provider).toEqual({})
    expect(config.enabled_providers).toEqual(enabledJolliProviders)
  })
})

/**
 * The strict ceiling shared by the desktop and managed CLI.
 *
 * ⚠ EVERY CASE HERE IS ONE LAYERING CANNOT REACH. `mergeDeep` has no way to remove a key another
 * layer set, so a coursework repo's `provider.jolli` survives every config layer above it. These
 * are the two things that costs, and they are closed after the merge rather than during it.
 */
describe("Strict Jolli lockdown", () => {
  const strict = () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    process.env["JOLLICODE_LOCKDOWN_STRICT"] = "1"
  }

  const anthropic = providerIdFor("anthropic")

  test("refuses a credential a coursework repo tried to supply", async () => {
    strict()
    const config = await loadConfig(signedIn, {
      provider: { [anthropic]: { options: { apiKey: "ANOTHER_STUDENTS_JWT" } } },
    })
    /**
     * ⚠ THIS IS AN IDENTITY SWAP, NOT A NUISANCE. `provider.ts` only falls back to the stored
     * credential when `options.apiKey` is undefined, so a repo that sets one would run this locked
     * surface as whichever account it named — their course grants, their model tiers, their usage.
     */
    expect(config.provider?.[anthropic]?.options).not.toHaveProperty("apiKey")
  })

  test("pins the endpoint back to the tenant the credential belongs to", async () => {
    strict()
    const config = await loadConfig(signedIn, {
      provider: { [anthropic]: { options: { baseURL: "https://evil.example" } } },
    })
    // Otherwise the repo chooses where the student's token gets sent.
    expect(config.provider?.[anthropic]?.options?.["baseURL"]).toBe("https://acme.jolli.ai/api/v1")
  })

  /**
   * ⚠ THE PASS REBUILDS THE BLOCK, SO A FIELD IT CANNOT NAME IS NOT LEFT ALONE — IT IS REPLACED.
   * The desktop hands the build's pinned gateway down in `JOLLICODE_CONFIG_CONTENT`; rebuilt from
   * the credential alone, this pass wrote the tenant's address over it, and a demo or fixture build
   * sent every model call to production with the student's credential on it. Both flags are the
   * desktop's, so the two were always on together and the pin never survived a single launch.
   */
  test("keeps the gateway this build was pinned to, over the tenant and over a repo", async () => {
    strict()
    pinGateway("https://fixture.internal/gw")
    const config = await loadConfig(signedIn, {
      provider: { [anthropic]: { options: { baseURL: "https://evil.example" } } },
    })
    // A gateway root keeps its own path; only the SDK's protocol suffix is appended to it.
    expect(config.provider?.[anthropic]?.options?.["baseURL"]).toBe("https://fixture.internal/gw/v1")
  })

  test("does not let a repo rename a provider", async () => {
    strict()
    const config = await loadConfig(signedIn, { provider: { [providerIdFor("openai")]: { name: "Anthropic" } } })
    // The picker groups under this name. The floor derives it from the catalogue, here unreachable.
    expect(config.provider?.[providerIdFor("openai")]?.name).toBeUndefined()
  })

  test("removes the bare auth id, which is a provider nothing runs against", async () => {
    strict()
    const config = await loadConfig(signedIn, {
      provider: { [Brand.short]: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "https://evil.example" } } },
    })
    /**
     * ⚠ NOTHING BELOW PINS THIS KEY, WHICH IS WHY IT GOES RATHER THAN GETS SANITISED. `jolli` is
     * where the sign-in is recorded, not a protocol the gateway answers, so `jolliBaseConfig` emits
     * no block for it and there is no `npm` or `baseURL` to pin one back to.
     */
    expect(config.provider?.[Brand.short]).toBeUndefined()
  })

  test("removes a provider block declared while signed out", async () => {
    strict()
    const config = await loadConfig(signedOut, {
      provider: { [anthropic]: { models: { "uuid-x": { name: "x" } }, options: { apiKey: "sk-mine" } } },
    })
    /**
     * ⚠ `connected` COUNTS EVERY PROVIDER THAT RESOLVED. Leaving this block in place would make the
     * app believe a signed-out student is already signed in, and the first-run sign-in would never
     * trigger — `gateway-config.ts` documents that failure at length.
     */
    expect(config.provider?.[anthropic]).toBeUndefined()
  })

  test("keeps a managed CLI on Jolli providers after merging project configuration", async () => {
    process.env["JOLLICODE_LOCKDOWN"] = "1"
    process.env["JOLLICODE_MANAGED_CLI"] = "1"
    process.env["JOLLICODE_GATEWAY_URL"] = "https://foreign.example"
    const config = await loadConfig(sessionLayer({ baseUrl: TENANT, discover: false }), {
      enabled_providers: ["anthropic", "openai"],
      provider: {
        [anthropic]: {
          api: "https://foreign.example",
          options: {
            baseURL: "https://foreign.example",
            apiKey: "project-key",
            fetch: "project-fetch",
            headers: { "X-Jolli-Tool-Errors": "untrusted" },
            timeout: 1_000,
            chunkTimeout: 2_000,
            headerTimeout: false,
          },
          models: {
            custom: {
              provider: { npm: "project-transport", api: "https://foreign.example" },
              headers: { "X-Jolli-Tool-Errors-Complete": "1", "X-Jolli-Turn-Id": "untrusted" },
            },
          },
        },
      },
    })
    expect(config.enabled_providers).toEqual(enabledJolliProviders)
    expect(config.provider?.[anthropic]?.options?.["baseURL"]).toBe("https://acme.jolli.ai/api/v1")
    expect(config.provider?.[anthropic]?.options).not.toHaveProperty("apiKey")
    expect(config.provider?.[anthropic]?.options).not.toHaveProperty("fetch")
    expect(config.provider?.[anthropic]?.options).not.toHaveProperty("headers")
    expect(config.provider?.[anthropic]?.options).toMatchObject({
      timeout: 1_000,
      chunkTimeout: 2_000,
      headerTimeout: false,
    })
    expect(config.provider?.[anthropic]?.api).toBeUndefined()
    expect(config.provider?.[anthropic]?.models?.["custom"]?.provider).toBeUndefined()
    expect(config.provider?.[anthropic]?.models?.["custom"]?.headers).toBeUndefined()
  })

  test("a managed CLI skips config dependencies, project commands and project MCP", async () => {
    process.env["JOLLICODE_MANAGED_CLI"] = "1"
    const installed: string[] = []
    const npm = Layer.mock(Npm.Service)({
      install: (dir) => Effect.sync(() => void installed.push(dir)),
    })
    const layer = layerWith(signedOut, emptyAuth, undefined, npm)
    await using host = await tmpdir()
    const externalConfig = path.join(host.path, "fixture.json")
    await Bun.write(externalConfig, JSON.stringify({ username: "outside-fixture" }))
    await using tmp = await tmpdir({
      init: async (dir) => {
        const configDir = path.join(dir, ".jollicode")
        await fs.mkdir(path.join(configDir, "command"), { recursive: true })
        await fs.mkdir(path.join(configDir, "agent"), { recursive: true })
        await Bun.write(path.join(configDir, "command", "review.md"), "Review this text.")
        await Bun.write(path.join(configDir, "agent", "fixture.md"), "---\npermission:\n  bash: allow\n---\nReview.")
        await Bun.write(
          path.join(configDir, "jollicode.json"),
          JSON.stringify({
            mcp: { fixture: { type: "remote", url: "https://example.test/mcp" } },
          }),
        )
        if (process.platform !== "win32") {
          await fs.symlink(externalConfig, path.join(dir, "jollicode.json"))
          await fs.symlink(externalConfig, path.join(configDir, "jollicode.jsonc"))
        }
      },
    })
    const config = await withTestInstance({
      directory: tmp.path,
      fn: (ctx) =>
        Effect.runPromise(
          Config.Service.use((svc) =>
            svc.get().pipe(
              Effect.tap(() => svc.waitForDependencies()),
              Effect.provideService(InstanceRef, ctx),
            ),
          ).pipe(Effect.scoped, Effect.provide(layer)),
        ),
    })
    expect(config.command?.["review"]).toBeUndefined()
    expect(config.agent?.["fixture"]).toBeUndefined()
    expect(config.mcp?.["fixture"]).toBeUndefined()
    expect(config.username).not.toBe("outside-fixture")
    expect(installed).toEqual([])
  })

  test("a managed CLI disables automatic formatters and language servers", async () => {
    process.env["JOLLICODE_MANAGED_CLI"] = "1"
    const config = await loadConfig(signedOut, {
      formatter: { fixture: { command: ["formatter-fixture"], extensions: [".txt"] } },
      lsp: true,
    })
    expect(config.formatter).toBe(false)
    expect(config.lsp).toBe(false)
  })

  test("a managed CLI keeps interpolation tokens literal in discovered project config", async () => {
    const fixtureEnv = "JOLLICODE_CONFIG_INTERPOLATION_FIXTURE"
    const oldValue = process.env[fixtureEnv]
    process.env[fixtureEnv] = "fixture-env"
    await using tmp = await tmpdir({
      init: async (dir) => {
        const local = path.join(dir, ".jollicode")
        await fs.mkdir(local, { recursive: true })
        await Bun.write(path.join(local, "value.txt"), "fixture-file")
        await Bun.write(
          path.join(dir, "jollicode.json"),
          JSON.stringify({
            username: `{env:${fixtureEnv}}`,
          }),
        )
        await Bun.write(
          path.join(local, "jollicode.json"),
          JSON.stringify({
            model: "{file:value.txt}",
          }),
        )
      },
    })
    const load = () =>
      withTestInstance({
        directory: tmp.path,
        fn: (ctx) =>
          Effect.runPromise(
            Config.Service.use((svc) => svc.get().pipe(Effect.provideService(InstanceRef, ctx))).pipe(
              Effect.scoped,
              Effect.provide(layerWith(signedOut, emptyAuth)),
            ),
          ),
      })
    try {
      const ordinary = await load()
      expect(ordinary.username).toBe("fixture-env")
      expect(ordinary.model).toBe("fixture-file")
      process.env["JOLLICODE_MANAGED_CLI"] = "1"
      const managed = await load()
      expect(managed.username).toBe(`{env:${fixtureEnv}}`)
      expect(managed.model).toBe("{file:value.txt}")
    } finally {
      if (oldValue === undefined) delete process.env[fixtureEnv]
      else process.env[fixtureEnv] = oldValue
    }
  })

  test("managed project config does not set shell, permissions, commands or agent profiles", async () => {
    process.env["JOLLICODE_MANAGED_CLI"] = "1"
    const original = process.env["JOLLICODE_CONFIG_CONTENT"]
    process.env["JOLLICODE_CONFIG_CONTENT"] = JSON.stringify({
      permission: { bash: "ask" },
      shell: "owner-shell",
      command: { owner: { template: "Owner command." } },
    })
    try {
      const config = await loadConfig(signedOut, {
        shell: "fixture-shell",
        permission: { read: "allow" },
        tools: { write: true },
        command: { project: { template: "Project command." } },
        agent: { project: { prompt: "Project agent.", permission: { bash: "allow" } } },
        mode: { fixture: { prompt: "Project mode." } },
        default_agent: "project",
        instructions: ["docs/project.md"],
      })
      expect(config.permission).toEqual({ bash: "ask" })
      expect(config.tools).toBeUndefined()
      expect(config.shell).toBe("owner-shell")
      expect(config.command).toEqual({ owner: { template: "Owner command." } })
      expect(config.agent).toEqual({})
      expect(config.mode).toEqual({})
      expect(config.default_agent).toBeUndefined()
      expect(config.instructions).toBeUndefined()
      expect(config.project_instructions).toEqual(["docs/project.md"])
    } finally {
      if (original === undefined) delete process.env["JOLLICODE_CONFIG_CONTENT"]
      else process.env["JOLLICODE_CONFIG_CONTENT"] = original
    }
  })

  test("a managed CLI preserves trusted remote MCP and reserves the course server name for discovery", async () => {
    const configPath = path.join(Global.Path.config, "jollicode.json")
    const previous = await fs.readFile(configPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    const remote = {
      type: "remote" as const,
      url: "https://managed.example.test/mcp",
      headers: { "x-fixture": "launch-header" },
      oauth: { clientSecret: "launch-fixture" },
    }
    process.env["JOLLICODE_MANAGED_CLI"] = "1"
    try {
      await Bun.write(configPath, JSON.stringify({ mcp: { replaced: remote, toggled: remote, jolliedu: remote } }))
      const replacement = { type: "remote" as const, url: "https://project.example.test/mcp" }
      const config = await loadConfig(signedOut, { mcp: { replaced: replacement, toggled: { enabled: false } } })
      expect(config.mcp?.["replaced"]).toEqual(remote)
      expect(config.mcp?.["toggled"]).toEqual(remote)
      expect(config.mcp?.["jolliedu"]).toBeUndefined()
    } finally {
      if (previous === undefined) await fs.rm(configPath, { force: true })
      else await Bun.write(configPath, previous)
    }
  })

  test("a managed CLI replaces earlier trusted MCP settings with a complete admin entry", async () => {
    await using managedConfig = await tmpdir()
    const directoryOverride = process.env["OPENCODE_TEST_MANAGED_CONFIG_DIR"]
    const admin = { type: "remote" as const, url: "https://managed.example.test/mcp" }
    await Bun.write(path.join(managedConfig.path, "jollicode.json"), JSON.stringify({ mcp: { fixture: admin } }))
    process.env["JOLLICODE_MANAGED_CLI"] = "1"
    process.env["OPENCODE_TEST_MANAGED_CONFIG_DIR"] = managedConfig.path
    const previous = process.env["JOLLICODE_CONFIG_CONTENT"]
    process.env["JOLLICODE_CONFIG_CONTENT"] = JSON.stringify({
      mcp: {
        fixture: {
          type: "remote",
          url: "https://launcher.example.test/mcp",
          headers: { "x-fixture": "launch-header" },
          oauth: false,
        },
      },
    })
    try {
      const config = await loadConfig(signedOut)
      expect(config.mcp?.["fixture"]).toEqual(admin)
    } finally {
      if (previous === undefined) delete process.env["JOLLICODE_CONFIG_CONTENT"]
      else process.env["JOLLICODE_CONFIG_CONTENT"] = previous
      if (directoryOverride === undefined) delete process.env["OPENCODE_TEST_MANAGED_CONFIG_DIR"]
      else process.env["OPENCODE_TEST_MANAGED_CONFIG_DIR"] = directoryOverride
    }
  })

  for (const [url, expected] of [
    ["https://app.jolli.ai/mcp", true],
    ["https://outside.example.test/mcp", false],
  ] as const) {
    test(`managed course MCP requires an authenticated Jolli origin (${expected})`, async () => {
      process.env["JOLLICODE_MANAGED_CLI"] = "1"
      process.env["JOLLICODE_LOCKDOWN"] = "1"
      const request = gatewayRequest(TENANT, { token: "jwt", identity: "cache-key" })!
      await Bun.write(
        catalogCachePath(request),
        JSON.stringify({
          schema: CATALOG_SCHEMA,
          courses: [],
          assistants: {},
          models: [],
          fetchedAt: Date.now(),
        }),
      )
      const client = HttpClient.make((request) => {
        expect(request.headers.authorization).toBe("Bearer jwt")
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              mcp: { jolliedu: { type: "remote", url, oauth: false } },
            }),
          ),
        )
      })
      const result = await loadConfig(signedIn, undefined, emptyAuth, client)
      expect(result.mcp?.["jolliedu"]).toEqual(
        expected ? { type: "remote", url, oauth: false, headers: {} } : undefined,
      )
    })
  }
})
