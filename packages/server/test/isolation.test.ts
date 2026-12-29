import { expect } from "bun:test"
import path from "node:path"
import { CodeModeApi } from "@opencode/core/codemode/api"
import { Flag } from "@opencode/core/flag"
import { Isolation } from "@opencode/core/isolation"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { ManagedCredential } from "@opencode/core/managed-credential"
import { JolliCredentialIdentity } from "@opencode/core/plugin/jolli/credential-identity"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Global } from "@opencode/util/global"
import { Context, Effect } from "effect"
import { withEnv } from "../../core/test/fixture/env"
import { approvedProject } from "../../core/test/fixture/project-trust"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

it.live(
  "shares frozen isolation across the real server and Locations and refuses the authenticated Code Mode bridge",
  () =>
    withEnv({ JOLLICODE_FLAGS: undefined, OPENCODE_FLAGS: undefined }, () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        const routes = yield* serveRoutes({
          app: { channel: "latest" },
          database: { path: ":memory:" },
          config: {
            directory: directory.path,
            claude: false,
            content: '{"experimental":{"same_user_isolation":true,"machines":true,"opencode_api":true}}',
          },
          fs: { filewatcher: false },
          models: { fetch: false },
          password: "test-secret",
        })
        const isolation = Context.get(routes.context, Isolation.Service)
        expect(isolation.active()).toBe(true)
        const locations = Context.get(routes.context, LocationServiceMap.Service)
        for (const name of ["first", "second"]) {
          const project = path.join(directory.path, name)
          yield* Effect.promise(() =>
            Bun.write(
              path.join(project, "jollicode.json"),
              '{"experimental":{"same_user_isolation":false,"machines":true,"opencode_api":true}}',
            ),
          )
          yield* Effect.gen(function* () {
            const flags = yield* Flag.Service
            expect(yield* flags.enabled("same_user_isolation")).toBe(true)
            expect(yield* flags.enabled("machines")).toBe(false)
            expect(yield* flags.enabled("opencode_api")).toBe(false)
          }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(project) }))))
          const url = new URL("http://opencode.local/api/experimental/flag")
          url.searchParams.set("location[directory]", project)
          const response = yield* Effect.promise(() =>
            routes.handler(
              new Request(url, {
                headers: { authorization: `Basic ${btoa("jolli:test-secret")}` },
              }),
            ),
          )
          expect(response.status).toBe(200)
          expect(yield* Effect.promise(() => response.json())).toMatchObject({ data: { same_user_isolation: true } })
        }
        const bridge = Context.get(routes.context, CodeModeApi.Service)
        expect(
          (yield* bridge.fetch(new Request("http://opencode.local/api/info")).pipe(Effect.flip)).message,
        ).toContain("disabled by same-user isolation")
      }).pipe(Effect.provideService(Flag.Overrides, "machines,opencode_api,-same_user_isolation")),
    ),
)

it.live("requires restart for a Jolli feature enabled after a non-isolated server starts", () =>
  withEnv({ JOLLICODE_FLAGS: undefined, OPENCODE_FLAGS: undefined }, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const globals = Global.node.replace(
        Global.layerWith({
          home: path.join(directory.path, "home"),
          data: path.join(directory.path, "data"),
          config: path.join(directory.path, "config"),
          state: path.join(directory.path, "state"),
          cache: path.join(directory.path, "cache"),
          tmp: path.join(directory.path, "tmp"),
          bin: path.join(directory.path, "bin"),
          log: path.join(directory.path, "log"),
          repos: path.join(directory.path, "repos"),
        }),
      )
      const options = {
        app: { channel: "latest" },
        experimental: { jolli: { mode: "cli" } },
        database: { path: path.join(directory.path, "service.db") },
        config: { directory: directory.path, claude: false },
        fs: { filewatcher: false },
        models: { fetch: false },
      } as const
      const routes = yield* serveRoutes(options, [globals, approvedProject])
      const isolation = Context.get(routes.context, Isolation.Service)
      expect(isolation.active()).toBe(false)
      const project = path.join(directory.path, "late-project")
      yield* Effect.promise(() =>
        Bun.write(
          path.join(project, "jollicode.json"),
          '{"experimental":{"jolli_login":true,"jolli_session":true,"same_user_isolation":true}}',
        ),
      )
      const locations = Context.get(routes.context, LocationServiceMap.Service)
      yield* Effect.gen(function* () {
        const flags = yield* Flag.Service
        expect(yield* flags.enabled("jolli_login")).toBe(true)
        expect(yield* flags.enabled("jolli_session")).toBe(true)
        expect(yield* flags.enabled("same_user_isolation")).toBe(false)
      }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(project) }))))
      const managed = Context.get(routes.context, ManagedCredential.Service)
      expect(yield* managed.preflight(JolliCredentialIdentity.integrationID).pipe(Effect.flip)).toEqual(
        new Error(Isolation.restartMessage),
      )
      expect(isolation.active()).toBe(false)
      const restarted = Context.get(
        (yield* serveRoutes(options, [globals, approvedProject])).context,
        Isolation.Service,
      )
      expect(restarted.active()).toBe(true)
      expect(restarted.reason()).toContain("restart-requested")
    }).pipe(Effect.provideService(Flag.Overrides, undefined)),
  ),
)
