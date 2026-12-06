import { Effect } from "effect"

export function withEnv<A, E, R>(values: Record<string, string | undefined>, run: () => Effect.Effect<A, E, R>) {
  const set = (entries: ReadonlyArray<readonly [string, string | undefined]>) =>
    entries.forEach(([key, value]) => {
      if (value === undefined) delete process.env[key]
      if (value !== undefined) process.env[key] = value
    })
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = Object.keys(values).map((key) => [key, process.env[key]] as const)
      set(Object.entries(values))
      return previous
    }),
    run,
    (previous) => Effect.sync(() => set(previous)),
  )
}
