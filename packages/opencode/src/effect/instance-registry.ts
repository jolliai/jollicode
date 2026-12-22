/** `reopened`: the project's trust changed and the instance is loaded again at once, so what the user runs in it goes on. */
export type Reason = "closed" | "reopened"
type Disposer = (directory: string, reason: Reason) => Promise<void>

const disposers = new Set<Disposer>()

export function registerDisposer(disposer: Disposer) {
  disposers.add(disposer)
  return () => {
    disposers.delete(disposer)
  }
}

export async function disposeInstance(directory: string, reason: Reason = "closed") {
  await Promise.allSettled([...disposers].map((disposer) => disposer(directory, reason)))
}
