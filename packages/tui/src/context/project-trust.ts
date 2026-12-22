import { ProjectTrustPrompt } from "@opencode-ai/core/project/trust-prompt"
import type { ProjectTrustInfo } from "@opencode-ai/sdk/v2"
import { createEffect, createMemo, on } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { useEvent } from "./event"
import { useSDK } from "./sdk"

export type ProjectTrustTarget = { readonly directory: string; readonly workspace?: string }

type Step = "checking" | "installing"
type Answer = {
  /** Undefined for a server that does not know about trust. */
  readonly info?: ProjectTrustInfo
  /** How often the project had been opened again when this was asked. */
  readonly loads: number
}

export const sameTarget = (a: ProjectTrustTarget | undefined, b: ProjectTrustTarget | undefined) =>
  a?.directory === b?.directory && a?.workspace === b?.workspace

const keyOf = (target: ProjectTrustTarget) => `${target.workspace ?? ""}\0${target.directory}`

/**
 * What the terminal knows about the trust of projects. `onScreen` is the one that the user looks at, which need not be
 * the one that the terminal was started in, and is undefined as long as that is not known.
 */
export function createProjectTrust(onScreen: () => ProjectTrustTarget | undefined) {
  const sdk = useSDK()
  const [store, setStore] = createStore({
    answers: {} as Record<string, Answer | undefined>,
    preparing: {} as Record<string, Step | undefined>,
  })
  const requests = new Map<string, number>()
  const loads = new Map<string, number>()
  const target = createMemo(onScreen, undefined, { equals: sameTarget })
  const answer = (of = target()) => (of ? store.answers[keyOf(of)] : undefined)

  /** Only the newest answer counts: an earlier one may describe the project as it was before it was opened again. */
  async function refresh(of = target()) {
    if (!of) return
    const key = keyOf(of)
    const request = (requests.get(key) ?? 0) + 1
    const opened = loads.get(of.directory) ?? 0
    requests.set(key, request)
    const response = await sdk.client.project.trust.get(of).catch(() => undefined)
    if (requests.get(key) !== request) return
    const info = ProjectTrustPrompt.supported(response?.data) ? response?.data : undefined
    if (!info && store.answers[key]) return
    // Replaced and never merged, because the user decides about exactly what is on screen.
    setStore(
      "answers",
      produce((answers) => {
        answers[key] = { info, loads: opened }
      }),
    )
  }

  createEffect(on(target, () => void refresh()))

  useEvent().subscribe((event, { directory }) => {
    switch (event.type) {
      case "server.connected":
        // What happened while nobody was listening is not told again.
        setStore("preparing", (preparing) => Object.fromEntries(Object.keys(preparing).map((key) => [key, undefined])))
        return void refresh()
      case "project.trust.updated":
        return void refresh()
      case "project.preparing":
        return setStore("preparing", directory, event.properties.step === "done" ? undefined : event.properties.step)
      case "server.instance.disposed":
        loads.set(directory, (loads.get(directory) ?? 0) + 1)
        break
      case "session.idle":
        break
      default:
        return
    }
    if (directory === target()?.directory) void refresh()
  })

  return {
    /** The project on screen. */
    get target() {
      return target()
    },
    /** Undefined until the server has answered, and for one that does not know about trust. */
    get info() {
      return answer()?.info
    },
    get loads() {
      return answer()?.loads
    },
    get preparing() {
      const directory = target()?.directory
      return directory === undefined ? undefined : store.preparing[directory]
    },
    answer,
    refresh,
  }
}
