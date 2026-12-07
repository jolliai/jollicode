import { createResource, For, Match, Show, Switch } from "solid-js"
import type { Jolli } from "@opencode-ai/schema/jolli"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode-ai/ui/v2/dialog-v2"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { Icon } from "@opencode-ai/ui/v2/icon"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Markdown } from "@opencode-ai/session-ui/markdown"
import type { ServerSDK } from "@/context/server-sdk"
import { useLanguage } from "@/context/language"
import { useExternalLinkConfirm } from "@/components/external-link-confirm"
import {
  decodeChatAnswer,
  frozenAsTheGroupReadsIt,
  sharedSessionView,
  useCloseOnGroupChatReset,
  type GroupSessionCard,
} from "@/jolli/group-chat"

/**
 * A member's shared Jolli Code session as its card shows in the task chat: its title and how much the group can read,
 * a Live mark while the group reads it as it grows or "As of" once frozen, and one muted line once withdrawn. The
 * writer's own standing card offers Withdraw.
 */
export function GroupChatSessionCard(props: {
  card: GroupSessionCard
  withdrawable: boolean
  withdrawing: boolean
  onOpen: () => void
  onWithdraw: () => void
}) {
  const language = useLanguage()
  return (
    <Show
      when={props.card.state !== "withdrawn"}
      fallback={
        <div class="group-chat-session-card" data-state="withdrawn">
          <Icon name="eye-off" class="group-chat-session-card-withdrawn-icon" />
          <span>{language.t("groupChat.card.withdrawn")}</span>
        </div>
      }
    >
      <article class="group-chat-session-card" data-state={props.card.state}>
        <div class="group-chat-session-card-head">
          <span class="group-chat-session-card-icon" aria-hidden="true">
            <Icon name="terminal" />
          </span>
          <span class="group-chat-session-card-kind">{language.t("groupChat.card.kind")}</span>
          <Show
            when={props.card.state === "frozen"}
            fallback={
              <span class="group-chat-session-card-state" data-state="live">
                <span class="group-chat-session-card-dot" aria-hidden="true" />
                {language.t("groupChat.card.live")}
              </span>
            }
          >
            <span class="group-chat-session-card-state" data-state="frozen">
              <Icon name="assistant-clock" class="group-chat-session-card-state-icon" />
              {props.card.frozenAt
                ? language.t("groupChat.card.asOf", { time: shownTime(props.card.frozenAt, language) })
                : language.t("groupChat.card.frozen")}
            </span>
          </Show>
        </div>
        <strong class="group-chat-session-card-title">
          {props.card.title || language.t("groupChat.card.untitled")}
        </strong>
        <Show when={props.card.messageCount !== undefined}>
          <span class="group-chat-session-card-meta">
            {language.t("groupChat.card.messages", { count: props.card.messageCount ?? 0 })}
          </span>
        </Show>
        <div class="group-chat-session-card-actions">
          <ButtonV2 variant="contrast" size="small" onClick={() => props.onOpen()}>
            {language.t("groupChat.card.open")}
          </ButtonV2>
          <Show when={props.withdrawable}>
            <ButtonV2 variant="ghost" size="small" disabled={props.withdrawing} onClick={() => props.onWithdraw()}>
              {language.t("groupChat.card.withdraw")}
            </ButtonV2>
          </Show>
        </div>
      </article>
    </Show>
  )
}

/**
 * A classmate's session read through its card, read only: what they wrote and the agent's answers, as the gateway
 * admits them through the card. A read the gateway refuses says only that this session can't be read here; the chat
 * stays open.
 */
export function GroupChatSharedSessionDialog(props: {
  sdk: ServerSDK
  chatID: Jolli.GroupChatID
  sessionID: Jolli.SharedSessionID
  ownerName?: string
  /** The session's read-only page on the web, when the chat names its site. */
  webUrl?: string
  /** When the card was frozen, if it was: the group reads the session as it stood then. */
  frozenAt?: string
  /** The read answered that the credential is gone; the window drops the server's chats, this dialog with them. */
  onSignedOut: () => void
}) {
  const language = useLanguage()
  const dialog = useDialog()
  // Over this dialog, so turning the link down, or opening it, comes back to the session.
  const openLink = useExternalLinkConfirm({ stacked: true })
  useCloseOnGroupChatReset()
  const [read, { refetch }] = createResource(
    () => props.sessionID,
    async (sharedSessionID) => {
      const answer = await props.sdk.client.jolli
        .groupChatSharedSession({ chatID: props.chatID, sharedSessionID })
        .then((response) => decodeChatAnswer(response.data))
        .catch(() => undefined)
      if (answer?.status === "signed-out") props.onSignedOut()
      return answer
    },
  )
  const view = () => sharedSessionView(read())
  const session = () => {
    const value = view()
    return value.kind === "read" ? frozenAsTheGroupReadsIt(value.session, props.frozenAt) : undefined
  }
  /** Turned away for good, in this app's words; asking again won't help. */
  const refused = () => {
    const value = view()
    return value.kind === "refused" ? value.key : undefined
  }
  const name = () => session()?.ownerName || props.ownerName || language.t("groupChat.sharedSession.someone")
  return (
    <Dialog fit>
      <DialogHeader>
        <DialogTitle>{language.t("groupChat.sharedSession.title", { name: name() })}</DialogTitle>
      </DialogHeader>
      <DialogBody class="group-chat-shared-session flex max-h-[min(640px,calc(100vh-160px))] w-[min(720px,calc(100vw-48px))] flex-col gap-3 overflow-y-auto px-4 pt-2 pb-2">
        <Switch>
          <Match when={read.loading}>
            <p class="group-chat-shared-session-note" role="status">
              {language.t("groupChat.sharedSession.loading")}
            </p>
          </Match>
          <Match when={session()}>
            {(value) => (
              <>
                <p class="group-chat-shared-session-note">
                  <Show when={value().title}>
                    <strong>{value().title}</strong>
                    {" · "}
                  </Show>
                  {language.t("groupChat.sharedSession.readOnly")}
                  <Show when={value().frozenAt}>
                    {(frozenAt) => (
                      <>
                        {" · "}
                        {language.t("groupChat.card.asOf", { time: shownTime(frozenAt(), language) })}
                      </>
                    )}
                  </Show>
                </p>
                <Show
                  when={value().messages.length > 0}
                  fallback={<p class="group-chat-shared-session-note">{language.t("groupChat.sharedSession.empty")}</p>}
                >
                  <For each={value().messages}>
                    {(message) => (
                      <article class="group-chat-shared-session-message" data-role={message.role}>
                        <div class="group-chat-shared-session-meta">
                          <strong>
                            {message.role === "user"
                              ? name()
                              : value().assistantName || language.t("groupChat.sharedSession.agent")}
                          </strong>
                          <Show when={message.timestamp}>
                            {(timestamp) => <time dateTime={timestamp()}>{shownTime(timestamp(), language)}</time>}
                          </Show>
                        </div>
                        <Markdown text={message.content} untrusted />
                      </article>
                    )}
                  </For>
                </Show>
              </>
            )}
          </Match>
          <Match when={refused()}>
            {(key) => (
              <p class="group-chat-shared-session-note" role="status">
                {language.t(key())}
              </p>
            )}
          </Match>
          <Match when={true}>
            <p class="group-chat-shared-session-note" role="status">
              {language.t("groupChat.sharedSession.failed")}
            </p>
          </Match>
        </Switch>
      </DialogBody>
      <DialogFooter>
        <Show when={props.webUrl}>
          {(url) => (
            <ButtonV2 variant="ghost" onClick={() => void openLink(url())}>
              {language.t("groupChat.sharedSession.openWeb")}
            </ButtonV2>
          )}
        </Show>
        <Show when={!read.loading && view().kind === "failed"}>
          <ButtonV2 variant="outline" onClick={() => void refetch()}>
            {language.t("groupChat.preview.retry")}
          </ButtonV2>
        </Show>
        <ButtonV2 onClick={() => dialog.close()}>{language.t("common.close")}</ButtonV2>
      </DialogFooter>
    </Dialog>
  )
}

function shownTime(iso: string, language: ReturnType<typeof useLanguage>) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(language.intl(), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
}
