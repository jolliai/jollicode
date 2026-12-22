/**
 * WHAT THE APP KNOWS ABOUT THE TRUST OF PROJECTS ON ONE SERVER.
 *
 * Kept for as long as the server is connected and not by the page that shows it, because pages come and go with every
 * tab: a question the user closed must not come back when they return to the project.
 */
import { ProjectTrustPrompt } from "@opencode-ai/core/project/trust-prompt"
import type { ProjectTrustInfo } from "@opencode-ai/sdk/v2/client"
import { createStore, produce } from "solid-js/store"
import type { ServerSDK } from "@/context/server-sdk"
import { pathKey, type PathKey } from "@/utils/path-key"
import type { ServerProtocol } from "@/utils/server-protocol"

export type TrustAction = "close" | "decline" | "trust" | "reopen" | "revoke"
type Step = "checking" | "installing"
type Status = "ready" | "unsupported" | "failed"
type Answer = {
  readonly status: Status
  readonly info?: ProjectTrustInfo
  /** How often the project had been opened when this was asked. */
  readonly loads: number
}

type ProjectTrustServer = {
  readonly protocol: Promise<ServerProtocol>
  readonly get: (directory: string) => Promise<unknown>
  readonly listen: (
    listener: (event: { name: string; details: { type: string; properties: unknown } }) => void,
  ) => unknown
}

export function createProjectTrust(server: ProjectTrustServer) {
  const [store, setStore] = createStore({
    answers: {} as Record<string, Answer | undefined>,
    preparing: {} as Record<string, Step | undefined>,
  })
  // By key, because the app and the server may spell the path of a project differently.
  const watched = new Map<PathKey, { readonly directory: string; readonly count: number }>()
  const requests = new Map<PathKey, number>()
  const loads = new Map<PathKey, number>()
  const prompt = ProjectTrustPrompt.create()

  /** Only the newest answer counts: an earlier one may describe the project as it was before it was opened again. */
  async function refresh(directory: string) {
    const key = pathKey(directory)
    const request = (requests.get(key) ?? 0) + 1
    const opened = loads.get(key) ?? 0
    requests.set(key, request)
    const answer = await server.protocol
      // Only a v1 server has this route.
      .then((kind) => (kind === "v1" ? server.get(directory) : undefined))
      .then(
        (value): Answer =>
          ProjectTrustPrompt.supported(value)
            ? { status: "ready", info: value as ProjectTrustInfo, loads: opened }
            : { status: "unsupported", loads: opened },
        (): Answer => ({ status: "failed", loads: opened }),
      )
    if (requests.get(key) !== request) return
    if (answer.status === "failed" && store.answers[key]?.info) return
    // Replaced and never merged, because the user decides about exactly what is on screen.
    setStore(
      "answers",
      produce((answers) => {
        answers[key] = answer
      }),
    )
  }

  function refreshAll() {
    watched.forEach(({ directory }) => void refresh(directory))
  }

  server.listen(({ name, details }) => {
    if (details.type === "project.trust.updated") return refreshAll()
    if (details.type === "server.connected") {
      setStore("preparing", (preparing) => Object.fromEntries(Object.keys(preparing).map((key) => [key, undefined])))
      return refreshAll()
    }
    const key = pathKey(name)
    if (details.type === "project.preparing") {
      const { step } = details.properties as { step: Step | "done" }
      return setStore("preparing", key, step === "done" ? undefined : step)
    }
    if (details.type === "server.instance.disposed") {
      loads.set(key, (loads.get(key) ?? 0) + 1)
      prompt.loaded(key)
    }
    if (details.type !== "server.instance.disposed" && details.type !== "session.idle") return
    const project = watched.get(key)
    if (project) void refresh(project.directory)
  })

  return {
    /** Undefined until the server has answered. */
    status: (directory: string) => store.answers[pathKey(directory)]?.status,
    /** Undefined until the server has answered, and for one that does not know about trust. */
    info: (directory: string) => store.answers[pathKey(directory)]?.info,
    preparing: (directory: string) => store.preparing[pathKey(directory)],
    refresh,
    /** Keeps what is known about a project current until the returned function is called. */
    watch(directory: string) {
      const key = pathKey(directory)
      watched.set(key, { directory, count: (watched.get(key)?.count ?? 0) + 1 })
      void refresh(directory)
      return () => {
        const count = (watched.get(key)?.count ?? 1) - 1
        if (count) return void watched.set(key, { directory, count })
        watched.delete(key)
      }
    },
    /** Whether to ask about the project now, without the user having asked for it. */
    ask(directory: string) {
      const key = pathKey(directory)
      const answer = store.answers[key]
      if (!answer?.info || answer.loads !== (loads.get(key) ?? 0)) return false
      return prompt.ask(key, answer.info)
    },
    /** The user closed the question without an answer. */
    dismissed(directory: string) {
      const key = pathKey(directory)
      const fingerprint = store.answers[key]?.info?.fingerprint
      if (fingerprint) prompt.dismissed(key, fingerprint)
    },
    /** Something else took the place of the question before the user could answer. */
    replaced: (directory: string) => prompt.replaced(pathKey(directory)),
  }
}

export type ProjectTrust = ReturnType<typeof createProjectTrust>

const servers = new WeakMap<ServerSDK, ProjectTrust>()

export function projectTrustFor(sdk: ServerSDK) {
  const existing = servers.get(sdk)
  if (existing) return existing
  const trust = createProjectTrust({
    protocol: sdk.protocol,
    get: (directory) =>
      sdk
        .createClient({ directory, throwOnError: true })
        .project.trust.get()
        .then((response) => response.data),
    listen: sdk.event.listen,
  })
  servers.set(sdk, trust)
  return trust
}

/** What the user can do. The first is the default, and never one that runs anything. */
export function trustActions(view: ProjectTrustPrompt.View): readonly [TrustAction, ...TrustAction[]] {
  switch (view) {
    case "question":
      return ["decline", "trust"]
    case "pending":
    case "reopen":
      return ["close", "reopen"]
    case "trusted":
      return ["close", "revoke"]
    default:
      return ["close"]
  }
}
