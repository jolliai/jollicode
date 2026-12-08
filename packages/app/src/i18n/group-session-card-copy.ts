/**
 * Shared-session cards in a group's task chat, and sharing a session into one. Translated in Chinese and Spanish;
 * other locales use this English fallback.
 */
export const GROUP_SESSION_CARD_ENGLISH = {
  "groupChat.card.kind": "Coding session",
  "groupChat.card.untitled": "Untitled session",
  "groupChat.card.messages": "Messages: {{count}}",
  "groupChat.card.asOf": "As of {{time}}",
  "groupChat.card.frozen": "No longer updating",
  "groupChat.card.live": "Live",
  "groupChat.card.open": "Open",
  "groupChat.card.withdraw": "Withdraw",
  "groupChat.card.withdrawn": "Shared a coding session, then withdrew it",
  "groupChat.card.withdrawTitle": "Withdraw this shared session?",
  "groupChat.card.withdrawDetail":
    "The group will see a notice in the chat and lose access through this card. If you shared this session in another card too, they can still read it through that one until you withdraw it as well. You can't undo the withdrawal.",
  "groupChat.event.card_withdrawn": "{{actor}} withdrew a shared session",
  "groupChat.refusal.sessionNotShareable":
    "Only your own Jolli Code session at this task can be shared, before your group hands it in.",
  "groupChat.refusal.cardNotWithdrawable":
    "Only the person who shared this session can withdraw it, while they are in the group and before it is handed in.",
  "groupChat.sharedSession.title": "{{name}}'s coding session",
  "groupChat.sharedSession.someone": "A classmate",
  "groupChat.sharedSession.readOnly": "Read only",
  "groupChat.sharedSession.loading": "Opening the session…",
  "groupChat.sharedSession.failed": "This session could not be opened. Try again.",
  "groupChat.sharedSession.unavailable": "This session can no longer be read here.",
  "groupChat.sharedSession.empty": "Nothing has been written in this session yet.",
  "groupChat.sharedSession.agent": "Agent",
  "groupChat.sharedSession.openWeb": "Open in browser",
  "session.groupShare.action": "Share with group",
  "session.groupShare.confirmTitle": "Share this session with {{group}}?",
  "session.groupShare.confirmDetail":
    "Everyone in {{group}} ({{members}}), and anyone who joins later, can read this whole session, including what you write in it later, until the task is handed in. If you leave the group, they keep reading it as it stood when you left. Your teacher sees it when the group hands in. Until then, while you are still in the group, you can withdraw it from the group chat, even after the due date.",
  "session.groupShare.confirm": "Share",
  "session.groupShare.done": "Shared with {{group}}",
  "session.groupShare.openChat": "Open group chat",
  "session.groupShare.failed": "This session could not be shared. Try again.",
  "session.groupShare.unsupported": "Your school's Jolli can't take shared sessions yet.",
  "session.groupShare.shared": "Shared with your group",
  "session.groupShare.sharedAsOf": "Shared as of {{time}}. Share again to add what you wrote since.",
  "session.groupShare.sharedFrozen": "Shared as it stood at the hand-in. Share again to add what you wrote since.",
  "session.groupShare.again": "Share again",
} as const

/** Chinese for {@link GROUP_SESSION_CARD_ENGLISH}. */
export const GROUP_SESSION_CARD_CHINESE = {
  "groupChat.card.kind": "编程会话",
  "groupChat.card.untitled": "未命名会话",
  "groupChat.card.messages": "消息数：{{count}}",
  "groupChat.card.asOf": "截至 {{time}}",
  "groupChat.card.frozen": "不再更新",
  "groupChat.card.live": "实时",
  "groupChat.card.open": "打开",
  "groupChat.card.withdraw": "撤回",
  "groupChat.card.withdrawn": "分享了一个编程会话，随后撤回了",
  "groupChat.card.withdrawTitle": "撤回这个分享的会话？",
  "groupChat.card.withdrawDetail":
    "组员会在聊天里看到一条提示，并且不能再通过这张卡片阅读这个会话。如果你还在别的卡片里分享过这个会话，在你把那张也撤回之前，他们仍能通过它阅读。撤回后无法恢复。",
  "groupChat.event.card_withdrawn": "{{actor}} 撤回了分享的会话",
  "groupChat.refusal.sessionNotShareable": "只能分享你自己在这个任务上的 Jolli Code 会话，而且要在小组提交之前。",
  "groupChat.refusal.cardNotWithdrawable": "只有分享这个会话的人可以撤回它，而且要在他还在组里、任务提交之前。",
  "groupChat.sharedSession.title": "{{name}} 的编程会话",
  "groupChat.sharedSession.someone": "一位组员",
  "groupChat.sharedSession.readOnly": "只读",
  "groupChat.sharedSession.loading": "正在打开会话…",
  "groupChat.sharedSession.failed": "无法打开这个会话，请重试。",
  "groupChat.sharedSession.unavailable": "这个会话在这里已经无法阅读。",
  "groupChat.sharedSession.empty": "这个会话里还没有内容。",
  "groupChat.sharedSession.agent": "Agent",
  "groupChat.sharedSession.openWeb": "在浏览器中打开",
  "session.groupShare.action": "分享到小组",
  "session.groupShare.confirmTitle": "把这个会话分享给 {{group}}？",
  "session.groupShare.confirmDetail":
    "{{group}} 的所有人（{{members}}），以及之后加入的人，都能读到这整个会话，包括你之后在里面写的内容，直到任务提交为止。如果你离开小组，他们仍能读到你离开时为止的内容。小组提交时老师会看到它。在那之前，只要你还在组里，就可以在小组聊天里撤回，过了截止时间也可以。",
  "session.groupShare.confirm": "分享",
  "session.groupShare.done": "已分享给 {{group}}",
  "session.groupShare.openChat": "打开小组聊天",
  "session.groupShare.failed": "无法分享这个会话，请重试。",
  "session.groupShare.unsupported": "你学校的 Jolli 还不支持分享会话。",
  "session.groupShare.shared": "已分享给小组",
  "session.groupShare.sharedAsOf": "已分享，截至 {{time}}。再分享一次，才能包含之后写的内容。",
  "session.groupShare.sharedFrozen": "已按提交时的样子分享。再分享一次，才能包含之后写的内容。",
  "session.groupShare.again": "再分享一次",
} as const satisfies Record<keyof typeof GROUP_SESSION_CARD_ENGLISH, string>

/** Spanish for {@link GROUP_SESSION_CARD_ENGLISH}. */
export const GROUP_SESSION_CARD_SPANISH = {
  "groupChat.card.kind": "Sesión de programación",
  "groupChat.card.untitled": "Sesión sin título",
  "groupChat.card.messages": "Mensajes: {{count}}",
  "groupChat.card.asOf": "Hasta {{time}}",
  "groupChat.card.frozen": "Ya no se actualiza",
  "groupChat.card.live": "En directo",
  "groupChat.card.open": "Abrir",
  "groupChat.card.withdraw": "Retirar",
  "groupChat.card.withdrawn": "Compartió una sesión de programación y luego la retiró",
  "groupChat.card.withdrawTitle": "¿Retirar esta sesión compartida?",
  "groupChat.card.withdrawDetail":
    "El grupo verá un aviso en el chat y perderá el acceso desde esta tarjeta. Si también compartiste esta sesión en otra tarjeta, podrán seguir leyéndola desde esa hasta que la retires también. No podrás deshacer esta acción.",
  "groupChat.event.card_withdrawn": "{{actor}} retiró una sesión compartida",
  "groupChat.refusal.sessionNotShareable":
    "Solo puedes compartir tu propia sesión de Jolli Code de esta tarea, antes de que tu grupo la entregue.",
  "groupChat.refusal.cardNotWithdrawable":
    "Solo quien compartió esta sesión puede retirarla, mientras siga en el grupo y antes de la entrega.",
  "groupChat.sharedSession.title": "Sesión de programación de {{name}}",
  "groupChat.sharedSession.someone": "Un compañero",
  "groupChat.sharedSession.readOnly": "Solo lectura",
  "groupChat.sharedSession.loading": "Abriendo la sesión…",
  "groupChat.sharedSession.failed": "No se pudo abrir esta sesión. Inténtalo de nuevo.",
  "groupChat.sharedSession.unavailable": "Esta sesión ya no se puede leer aquí.",
  "groupChat.sharedSession.empty": "Todavía no hay nada escrito en esta sesión.",
  "groupChat.sharedSession.agent": "Agente",
  "groupChat.sharedSession.openWeb": "Abrir en el navegador",
  "session.groupShare.action": "Compartir con el grupo",
  "session.groupShare.confirmTitle": "¿Compartir esta sesión con {{group}}?",
  "session.groupShare.confirmDetail":
    "Todos en {{group}} ({{members}}), y quien se una después, podrán leer toda esta sesión, incluido lo que escribas más adelante, hasta que se entregue la tarea. Si sales del grupo, seguirán viéndola tal como estaba cuando saliste. Tu profesor la verá cuando el grupo entregue. Hasta entonces, mientras sigas en el grupo, puedes retirarla desde el chat del grupo, incluso después de la fecha de entrega.",
  "session.groupShare.confirm": "Compartir",
  "session.groupShare.done": "Compartida con {{group}}",
  "session.groupShare.openChat": "Abrir el chat del grupo",
  "session.groupShare.failed": "No se pudo compartir esta sesión. Inténtalo de nuevo.",
  "session.groupShare.unsupported": "El Jolli de tu centro todavía no admite sesiones compartidas.",
  "session.groupShare.shared": "Compartida con tu grupo",
  "session.groupShare.sharedAsOf":
    "Compartida hasta el {{time}}. Compártela de nuevo para añadir lo que escribiste después.",
  "session.groupShare.sharedFrozen":
    "Compartida tal como estaba en la entrega. Compártela de nuevo para añadir lo que escribiste después.",
  "session.groupShare.again": "Compartir de nuevo",
} as const satisfies Record<keyof typeof GROUP_SESSION_CARD_ENGLISH, string>
