import { expect } from "bun:test"
import { Isolation } from "@opencode/core/isolation"
import { Jolli } from "@opencode/schema/jolli"
import { Context, Effect, Schema } from "effect"
import { withEnv } from "../../core/test/fixture/env"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import type { ServerOptions } from "../src/options"
import { serveRoutes } from "./fixture/routes"

// JOLLI: the managed policy comes only from the options frozen at server start.
const serve = (jolli: NonNullable<NonNullable<ServerOptions["experimental"]>["jolli"]>) =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const routes = yield* serveRoutes({
      app: { channel: "latest" },
      experimental: { jolli },
      database: { path: ":memory:" },
      config: { directory: directory.path, claude: false },
      fs: { filewatcher: false },
      models: { fetch: false },
      password: "test-secret",
    })
    const response = yield* Effect.promise(() =>
      routes.handler(
        new Request("http://opencode.local/api/experimental/jolli/policy?managed=true", {
          headers: { authorization: `Basic ${btoa("jolli:test-secret")}` },
        }),
      ),
    )
    expect(response.status).toBe(200)
    return {
      policy: Schema.decodeUnknownSync(Jolli.ServicePolicy)(yield* Effect.promise(() => response.json())),
      isolation: Context.get(routes.context, Isolation.Service),
    }
  })

it.live("reports the managed policy frozen from the startup options", () =>
  withEnv({ JOLLICODE_FLAGS: undefined, OPENCODE_FLAGS: undefined, JOLLICODE_MANAGED_CLI: "1" }, () =>
    Effect.gen(function* () {
      // The service process's own environment does not make it managed; only the startup option does.
      const ordinary = yield* serve({ mode: "cli", release: true })
      expect(ordinary.policy).toEqual({ managed: false, policyVersion: Jolli.MANAGED_POLICY_VERSION })
      expect(Isolation.managed(ordinary.isolation)).toBe(false)
      const managed = yield* serve({ mode: "cli", release: true, managed: true })
      expect(managed.policy).toEqual({ managed: true, policyVersion: Jolli.MANAGED_POLICY_VERSION })
      expect(managed.isolation.reason()).toContain("managed-launcher")
    }),
  ),
)
