import { Effect, Scope } from "effect"
import { FetchHttpClient } from "effect/http"
import path from "node:path"
import { make } from "../../../src/plugin/jolli/cache.js"

export function makeCacheForTest(directory: string, scope: Scope.Scope) {
  return make({ directory, lockDirectory: path.join(directory, "locks") }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(Scope.Scope, scope),
    Effect.runSync,
  )
}
