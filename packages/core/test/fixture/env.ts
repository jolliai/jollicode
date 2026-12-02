import { Effect } from "effect"

export const childEnvFixture = {
  JOLLICODE_PASSWORD: "jolli-password",
  OPENCODE_SERVER_PASSWORD: "legacy-password",
  JOLLICODE_JOLLI_TOKEN: "jolli-token",
  CHILD_ENV_TEST_KEEP: "retained",
}

export function withEnv<A, E, R>(variables: Record<string, string | undefined>, effect: () => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]))
      Object.entries(variables).forEach(([key, value]) => {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      })
      return previous
    }),
    effect,
    (previous) =>
      Effect.sync(() => {
        Object.entries(previous).forEach(([key, value]) => {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        })
      }),
  )
}
