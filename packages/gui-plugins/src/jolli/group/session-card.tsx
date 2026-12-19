// A member's shared Jolli Code session as its card shows in the group's task chat. Ported from v1 #101 and #105
// (`components/group-chat-session-card.tsx`).
import { Show } from "solid-js"
import { cardTime, type SessionCard } from "./cards"
import type { GroupContext } from "./types"

/**
 * The card: its title and how much the group can read, a Live mark while the group reads it as it grows or "As of"
 * once frozen, and one muted line once withdrawn. The writer's own standing card offers Withdraw.
 */
export function SessionCardView(props: {
  readonly ctx: GroupContext
  readonly card: SessionCard
  readonly withdrawable: boolean
  readonly withdrawing: boolean
  readonly onOpen: () => void
  readonly onWithdraw: () => void
}) {
  const t = props.ctx.t

  return (
    <Show
      when={props.card.state !== "withdrawn"}
      fallback={<p class="text-12 text-v2-text-text-tertiary">{t("groupChat.card.withdrawn")}</p>}
    >
      <section
        class="flex max-w-md flex-col gap-1 rounded border border-v2-border-border-muted px-3 py-2"
        aria-label={t("groupChat.card.kind")}
      >
        <div class="flex flex-wrap items-center gap-2 text-12 text-v2-text-text-tertiary">
          <span>{t("groupChat.card.kind")}</span>
          <span>
            {props.card.state === "live"
              ? t("groupChat.card.live")
              : props.card.frozenAt
                ? t("groupChat.card.asOf", { time: cardTime(props.card.frozenAt) })
                : t("groupChat.card.frozen")}
          </span>
        </div>
        <strong class="break-words text-13-medium">{props.card.title || t("groupChat.card.untitled")}</strong>
        <Show when={props.card.messageCount !== undefined}>
          <span class="text-12 text-v2-text-text-tertiary">
            {t("groupChat.card.messages", { count: props.card.messageCount ?? 0 })}
          </span>
        </Show>
        <div class="flex flex-wrap gap-2">
          <props.ctx.ui.Button size="small" variant="ghost-muted" onClick={() => props.onOpen()}>
            {t("groupChat.card.open")}
          </props.ctx.ui.Button>
          <Show when={props.withdrawable}>
            <props.ctx.ui.Button
              size="small"
              variant="ghost-muted"
              disabled={props.withdrawing}
              onClick={() => props.onWithdraw()}
            >
              {t("groupChat.card.withdraw")}
            </props.ctx.ui.Button>
          </Show>
        </div>
      </section>
    </Show>
  )
}
