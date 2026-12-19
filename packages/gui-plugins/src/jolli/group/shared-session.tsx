// A classmate's session read through its card in the group's task chat, read only. Ported from v1 #101 and #105
// (`GroupChatSharedSessionDialog`).
import { createLatest } from "@opencode/plugin/gui"
import type { Jolli } from "@opencode/schema/jolli"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { createSignal, For, Match, Show, Switch } from "solid-js"
import { GroupMarkdown } from "./markdown"
import { confirmExternal } from "./references"
import { cardTime, frozenAsTheGroupReadsIt, sharedSessionView } from "./cards"
import type { GroupApi, GroupContext, GroupResult } from "./types"

export default function SharedSessionDialog(props: {
  readonly ctx: GroupContext
  readonly api: GroupApi
  readonly chatID: Jolli.GroupChatID
  readonly sessionID: Jolli.SharedSessionID
  readonly ownerName?: string
  /** The session's read-only page on the web, when the chat names its site. */
  readonly webUrl?: string
  /** When the card was frozen, if it was: the group reads the session as it stood then. */
  readonly frozenAt?: string
  /** Takes the answer as the chat does: a lost sign-in drops the chats, this dialog with them. */
  readonly accept: (answer: GroupResult) => void
}) {
  const t = props.ctx.t
  const [attempt, setAttempt] = createSignal(0)

  const read = createLatest(
    () => JSON.stringify([props.chatID, props.sessionID, attempt()]),
    async (_, signal) => {
      const answer = await props.api.sharedSession
        .get(
          { chatID: props.chatID, sharedSessionID: props.sessionID },
          { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) },
        )
        .catch(() => undefined)

      if (answer && !signal.aborted) props.accept(answer)

      return answer
    },
  )

  const view = () => (read.loading ? undefined : sharedSessionView(read.latest))

  const session = () => {
    const value = view()

    return value?.kind === "read" ? frozenAsTheGroupReadsIt(value.session, props.frozenAt) : undefined
  }

  const name = () => session()?.ownerName || props.ownerName || t("groupChat.sharedSession.someone")

  return (
    <Dialog size="large" fit>
      <DialogHeader closeLabel={t("dialog.close")}>
        <DialogTitleGroup title={t("groupChat.sharedSession.title", { name: name() })} />
      </DialogHeader>
      <DialogBody class="min-h-0">
        <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4 text-14-regular">
          <Switch>
            <Match when={!view()}>
              <p role="status">{t("groupChat.sharedSession.loading")}</p>
            </Match>
            <Match when={session()}>
              {(value) => (
                <>
                  <p class="break-words text-12 text-v2-text-text-tertiary">
                    {[
                      value().title,
                      t("groupChat.sharedSession.readOnly"),
                      value().frozenAt && t("groupChat.card.asOf", { time: cardTime(value().frozenAt ?? "") }),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                  <For
                    each={value().messages}
                    fallback={<p class="text-v2-text-text-tertiary">{t("groupChat.sharedSession.empty")}</p>}
                  >
                    {(message) => (
                      <article class="flex flex-col gap-1">
                        <h3 class="text-13-medium">
                          {message.role === "user"
                            ? name()
                            : value().assistantName || t("groupChat.sharedSession.agent")}
                          <Show when={message.timestamp}>
                            <span class="ms-2 text-12 text-v2-text-text-tertiary">{cardTime(message.timestamp)}</span>
                          </Show>
                        </h3>
                        <GroupMarkdown ctx={props.ctx} text={message.content} />
                      </article>
                    )}
                  </For>
                </>
              )}
            </Match>
            <Match when={view()?.kind === "unavailable"}>
              <p role="status">{t("groupChat.sharedSession.unavailable")}</p>
            </Match>
            <Match when={true}>
              <p role="status">{t("groupChat.sharedSession.failed")}</p>
            </Match>
          </Switch>
        </div>
      </DialogBody>
      <DialogFooter>
        <Show when={props.webUrl}>
          {(url) => (
            <props.ctx.ui.Button variant="ghost-muted" onClick={() => void confirmExternal(props.ctx, url())}>
              {t("groupChat.sharedSession.openWeb")}
            </props.ctx.ui.Button>
          )}
        </Show>
        <Show when={view()?.kind === "failed"}>
          <props.ctx.ui.Button variant="ghost-muted" onClick={() => setAttempt((value) => value + 1)}>
            {t("dialog.retry")}
          </props.ctx.ui.Button>
        </Show>
      </DialogFooter>
    </Dialog>
  )
}
