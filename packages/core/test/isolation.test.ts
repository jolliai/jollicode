import { expect } from "bun:test"
import { App } from "@opencode/core/app"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Isolation } from "@opencode/core/isolation"
import { CredentialTable } from "@opencode/core/credential/sql"
import { KVTable } from "@opencode/core/kv/sql"
import { JolliCredentialIdentity } from "@opencode/core/plugin/jolli/credential-identity"
import { JolliCredentialTable } from "@opencode/core/plugin/jolli/sql"
import { Credential } from "@opencode/schema/credential"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect } from "effect"
import path from "node:path"
import { withEnv } from "./fixture/env"
import { tempGlobalLayer } from "./fixture/global"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([App.node, Global.node, Database.node, FSUtil.node, AppProcess.node]), [
    Global.node.replace(tempGlobalLayer),
    App.node.replace(App.configured({ channel: "latest" })),
  ]),
)

const startup = (options?: Isolation.Options) =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    return yield* Isolation.Service.pipe(
      Effect.provide(Isolation.layer({ cwd: global.tmp, system: false, ...options })),
    )
  })
const clean = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  withEnv(
    {
      JOLLICODE_FLAGS: undefined,
      OPENCODE_FLAGS: undefined,
      JOLLICODE_JOLLI_TOKEN: undefined,
      OPENCODE_JOLLI_TOKEN: undefined,
    },
    () => effect.pipe(Effect.provideService(Flag.Overrides, undefined)),
  )

for (const prefix of ["JOLLICODE", "OPENCODE"])
  it.live(`accepts positive ${prefix}_FLAGS even when the other prefix opts out`, () =>
    clean(
      withEnv(
        {
          JOLLICODE_FLAGS: "-same_user_isolation,-jolli_login,-jolli_session",
          OPENCODE_FLAGS: "-same_user_isolation,-jolli_login,-jolli_session",
          [`${prefix}_FLAGS`]: "jolli_login,-same_user_isolation",
        },
        () =>
          Effect.gen(function* () {
            expect((yield* startup()).active()).toBe(true)
          }),
      ),
    ),
  )

it.live("does not enable isolation for an untrusted isolation flag or a wildcard with login disabled", () =>
  clean(
    Effect.gen(function* () {
      const global = yield* Global.Service
      yield* Effect.promise(() =>
        Bun.write(
          path.join(global.config, "jollicode.json"),
          JSON.stringify({
            experimental: { same_user_isolation: true },
          }),
        ),
      )
      const isolation = yield* startup().pipe(
        Effect.provideService(Flag.Overrides, "all,-jolli_login,-same_user_isolation"),
      )
      expect(isolation.active()).toBe(false)
    }),
  ),
)

it.live("isolates when a wildcard indirectly enables Jolli login", () =>
  clean(
    Effect.gen(function* () {
      expect((yield* withEnv({ JOLLICODE_FLAGS: "all,-same_user_isolation" }, () => startup())).active()).toBe(true)
      expect((yield* startup({ content: '{"experimental":{"all_flags":true}}' })).active()).toBe(true)
      expect((yield* startup({ content: '{"experimental":{"all_flags":true,"jolli_login":false}}' })).active()).toBe(
        false,
      )
    }),
  ),
)

for (const source of ["overlays", "backups"] as const)
  it.live(`enables isolation when startup cannot enumerate ${source}`, () =>
    clean(
      Effect.gen(function* () {
        const global = yield* Global.Service
        const directory =
          source === "overlays" ? path.join(global.config, "project") : path.join(global.data, "backups")
        yield* Effect.promise(() => Bun.write(directory, "A file where startup expects a directory"))
        const isolation = yield* startup()
        expect(isolation.active()).toBe(true)
        expect(isolation.reason()).toContain("startup-configuration-unavailable")
      }),
    ),
  )

for (const content of [
  '{"experimental":{"all_flags":true,',
  '{"experimental":{"all_flags":{env:ENABLE_ALL}}}',
  '{"experimental":{"all_flags":true,"jolli_login":false,',
])
  it.live(`does not treat missing login in malformed wildcard config as an opt-out: ${content}`, () =>
    clean(
      Effect.gen(function* () {
        expect((yield* startup({ content })).active()).toBe(true)
      }),
    ),
  )

it.live("remembers a later project's isolation demand across startup from a different directory", () =>
  clean(
    Effect.gen(function* () {
      const global = yield* Global.Service
      const fs = yield* FSUtil.Service
      const project = path.join(global.tmp, "later-project", ".jollicode", "jollicode.json")
      yield* fs.makeDirectory(path.dirname(project), { recursive: true })
      yield* fs.writeFileString(project, '{"experimental":{"jolli_login":true}}')
      const isolation = yield* startup()
      expect(isolation.active()).toBe(false)
      yield* isolation.requireOnRestart
      yield* isolation.requireOnRestart
      expect(isolation.active()).toBe(false)
      yield* fs.remove(project)
      const restarted = yield* startup({ cwd: global.home }).pipe(
        Effect.provideService(Flag.Overrides, "-same_user_isolation,-jolli_login,-jolli_session"),
      )
      expect(restarted.active()).toBe(true)
      expect(restarted.reason()).toContain("restart-requested")
    }),
  ),
)

it.live("reads every startup document and freezes the decision across edits", () =>
  clean(
    Effect.gen(function* () {
      const global = yield* Global.Service
      const file = path.join(global.config, "jollicode.json")
      yield* Effect.promise(() => Bun.write(file, '{"experimental":{"jolli_login":true}}'))
      yield* Effect.promise(() => Bun.write(path.join(global.tmp, "jollicode.jsonc"), '{"experimental":{}}'))
      const isolation = yield* startup()
      expect(isolation.active()).toBe(true)
      yield* Effect.promise(() => Bun.write(file, '{"experimental":{"jolli_login":false}}'))
      expect(isolation.active()).toBe(true)
      expect((yield* startup()).reason()).toEqual([])
    }),
  ),
)

it.live("includes managed configuration, inline content, explicit files and project overlays", () =>
  clean(
    Effect.gen(function* () {
      const global = yield* Global.Service
      const managed = path.join(global.tmp, "managed")
      const explicit = path.join(global.tmp, "explicit.jsonc")
      yield* Effect.promise(() =>
        Bun.write(path.join(managed, "jollicode.jsonc"), '{"experimental":{"same_user_isolation":true}}'),
      )
      expect((yield* startup({ system: managed })).reason()).toContain("managed-configuration")
      expect((yield* startup({ content: '{"experimental":{"same_user_isolation":true}}' })).active()).toBe(true)
      yield* Effect.promise(() => Bun.write(explicit, '{"experimental":{"jolli_session":true}}'))
      expect((yield* startup({ file: explicit })).active()).toBe(true)
      yield* Effect.promise(() =>
        Bun.write(
          path.join(global.config, "project", "example", "jollicode.json"),
          '{"experimental":{"jolli_session":true}}',
        ),
      )
      expect((yield* startup()).active()).toBe(true)
    }),
  ),
)

// JOLLI: a release build always offers Jolli sign-in, and a managed launcher's mark is frozen with the decision.
it.live("isolates release builds and managed services from startup despite negative overrides", () =>
  clean(
    Effect.gen(function* () {
      const negative = Effect.provideService(Flag.Overrides, "-same_user_isolation,-jolli_login")
      const release = yield* startup({ release: true }).pipe(negative)
      expect([release.active(), Isolation.locked(release), Isolation.managed(release)]).toEqual([true, true, false])
      const managed = yield* startup({ managed: true }).pipe(negative)
      expect([managed.active(), Isolation.locked(managed), Isolation.managed(managed)]).toEqual([true, true, true])
      const plain = yield* startup().pipe(negative)
      expect([plain.active(), Isolation.locked(plain), Isolation.managed(plain)]).toEqual([false, false, false])
    }),
  ),
)

it.live("isolates local and dev builds before login despite negative overrides", () =>
  clean(
    Effect.gen(function* () {
      for (const channel of ["local", "dev"])
        expect(
          (yield* startup().pipe(
            Effect.provideService(App.Service, App.make({ channel })),
            Effect.provideService(Flag.Overrides, "-same_user_isolation,-jolli_login"),
          )).active(),
        ).toBe(true)
    }),
  ),
)

it.live(
  "keeps valid Jolli settings when another flag is invalid and handles deferred substitution conservatively",
  () =>
    clean(
      Effect.gen(function* () {
        expect(
          (yield* startup({
            content: '{"experimental":{"jolli_login":true,"same_user_isolation":"invalid"}}',
          })).active(),
        ).toBe(true)
        expect((yield* startup({ content: '{"experimental":{"jolli_session":{env:ENABLE_JOLLI}}}' })).active()).toBe(
          true,
        )
      }),
    ),
)

for (const source of ["native", "legacy", "takeover", "mirror", "backup"] as const)
  it.live(`enables isolation from ${source} account history`, () =>
    clean(
      Effect.gen(function* () {
        const database = yield* Database.Service
        const global = yield* Global.Service
        if (source === "native")
          yield* database.db
            .insert(CredentialTable)
            .values({
              id: Credential.ID.make("isolation-test"),
              integration_id: JolliCredentialIdentity.integrationID,
              label: "test",
              value: { type: "key", key: "test-token" },
            })
            .run()
        if (source === "legacy")
          yield* database.db
            .insert(JolliCredentialTable)
            .values({
              id: "isolation-test",
              access_token: "test-token",
              cache_key: "test-cache",
            })
            .run()
        if (source === "takeover" || source === "mirror")
          yield* database.db
            .insert(KVTable)
            .values({
              key: `jolli.credential.${source}.v1`,
              value: {},
            })
            .run()
        if (source === "backup")
          yield* Effect.promise(() =>
            Bun.write(path.join(global.data, "backups", "jolli-before-login-test.db"), "backup"),
          )
        expect((yield* startup()).active()).toBe(true)
      }),
    ),
  )
