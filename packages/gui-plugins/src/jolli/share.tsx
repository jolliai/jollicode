// Who can read a course session on Jolli: the answers the Share tab and the session header's button share, and the
// button. The tab itself loads apart, in `share-panel.tsx`. Ported from v1 `jolli/use-session-share.ts`.
import { createLatest, type MountedSession, type Plugin } from "@opencode/plugin/gui"
import type { Jolli } from "@opencode/schema/jolli"
import { untrack } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import { READ_TIMEOUT_MS } from "./course-store"
import type definition from "./index"
import { applyWrite } from "./share-rules"

type Ctx = Parameters<Plugin.Setup<typeof definition>>[0]

/** How old the header's readers may get before showing the session asks again, as in v1. */
const READERS_FRESH_MS = 30_000

/**
 * The last answers per account and session: the full read the panel makes, with the course roster, and
 * the readers the header's button shows. Every write that lands updates both, so the button follows the panel.
 */
export function createShares() {
  const [state, setState] = createStore<{
    full: Record<string, Jolli.SessionShare>
    readers: Record<string, Jolli.SessionShare>
  }>({ full: {}, readers: {} })

  // When each session's readers were last answered; the header's button asks again only after READERS_FRESH_MS.
  const answeredAt = new Map<string, number>()

  const keep = (key: string, answer: Jolli.SessionShare) => {
    setState("readers", key, reconcile(answer))
    answeredAt.set(key, Date.now())
  }

  return {
    full: (key: string) => state.full[key],
    readers: (key: string) => state.readers[key]?.readers,
    /** Whether the readers were answered recently enough to show without asking the gateway again. */
    fresh: (key: string) => Date.now() - (answeredAt.get(key) ?? 0) < READERS_FRESH_MS,
    read(key: string, answer: Jolli.SessionShare) {
      setState("full", key, reconcile(answer))

      if (says(answer)) keep(key, answer)
    },
    readReaders(key: string, answer: Jolli.SessionShare) {
      // An answer that could not say who reads the session keeps the last one that did.
      if (says(answer)) keep(key, answer)
    },
    /** Forgets the answers of sessions whose tab closed. */
    prune(open: ReadonlySet<string>) {
      const stale = (key: string) => !open.has(key.split(SEPARATOR)[0] ?? "")

      setState(
        produce((draft) => {
          Object.keys(draft.full)
            .filter(stale)
            .forEach((key) => delete draft.full[key])
          Object.keys(draft.readers)
            .filter(stale)
            .forEach((key) => delete draft.readers[key])
        }),
      )
      ;[...answeredAt.keys()].filter(stale).forEach((key) => answeredAt.delete(key))
    },
    wrote(key: string, write: Jolli.SessionShare) {
      if (!says(write)) return
      keep(key, write)
      const current = state.full[key]

      if (current) setState("full", key, reconcile(applyWrite(current, write)))
    },
  }
}

export type Shares = ReturnType<typeof createShares>

const SEPARATOR = "\u0000"

/** An answer's key: the session first, so a closed tab's answers are found by it, then the account it was read as. */
export function shareKey(session: string, account: string | undefined) {
  return `${session}${SEPARATOR}${account ?? ""}`
}

/** Whether an answer says who can read the session. */
function says(answer: Jolli.SessionShare) {
  return answer.status === "ok" || answer.status === "unsynced"
}

/** The header's button: "Share", or "Sharing" once somebody else can read the session. Reads the cheap readers list. */
export function ShareButton(props: {
  readonly ctx: Ctx
  readonly session: MountedSession
  readonly shares: Shares
  /** The signed-in account, which keys every answer. */
  readonly account: string | undefined
  readonly open: () => void
}) {
  const key = () => shareKey(props.session.key, props.account)

  // Switching between sessions reuses a recent answer: each read is a gateway round trip.
  createLatest(
    () => props.session.server.connected && !untrack(() => props.shares.fresh(key())) && key(),
    async (current, signal) =>
      props.shares.readReaders(
        current,
        await props.session.server.client.experimental.jolli.share.readers(
          { sessionID: props.session.id },
          { signal: AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]) },
        ),
      ),
  )

  return (
    <props.ctx.ui.Button size="small" variant="ghost-muted" onClick={props.open}>
      {(props.shares.readers(key())?.length ?? 0) > 0 ? props.ctx.t("share.sharing") : props.ctx.t("share.action")}
    </props.ctx.ui.Button>
  )
}
