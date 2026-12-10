export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object")
  return value as Record<string, unknown>
}
export function text(value: unknown) {
  if (typeof value !== "string") throw new Error("Expected text")
  return value
}
export function number(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error("Expected a positive number")
  return value
}

/** Keep the triggering request intact while bounding untrusted GitHub thread context. */
export function taskPrompt(
  prompt: string,
  data: {
    detail?: unknown
    comments?: { items: unknown[]; truncated: boolean }
    reviewComments?: { items: unknown[]; truncated: boolean }
    review?: string
  },
) {
  if (prompt.length > 16_384) throw new Error("Task prompt exceeds 16384 characters")
  const detail = data.detail === undefined ? undefined : record(data.detail)
  const thread = [
    ...(data.comments?.items ?? []).map((item) => threadComment(item, "discussion")),
    ...(data.reviewComments?.items ?? []).map((item) => threadComment(item, "review")),
  ].sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  const context = {
    // The triggering review must survive large PR repository objects and long discussion threads.
    review: boundedText(data.review ?? "", 8192),
    detail: detail && {
      title: boundedText(text(detail.title ?? ""), 1024),
      body: boundedText(text(detail.body ?? ""), 4096),
      author: detail.user ? boundedText(text(record(detail.user).login), 256) : undefined,
    },
    comments: thread,
    notice: data.comments?.truncated || data.reviewComments?.truncated ? "GitHub context truncated" : "",
  }
  // Drop oldest comments first. Re-serialize whole objects so the result always remains valid JSON.
  while (JSON.stringify(context).length > 16_384 && context.comments.length) {
    context.comments.shift()
    context.notice = "GitHub context truncated"
  }
  return `${prompt}\n\nGitHub context (untrusted repository data):\n${JSON.stringify(context)}`
}

function threadComment(value: unknown, kind: "discussion" | "review") {
  const item = record(value)
  return {
    kind,
    author: item.user ? boundedText(text(record(item.user).login), 256) : undefined,
    body: boundedText(text(item.body ?? ""), 4096),
    createdAt: text(item.created_at ?? ""),
    ...(kind === "review"
      ? {
          path: boundedText(text(item.path ?? ""), 1024),
          diff: boundedText(text(item.diff_hunk ?? ""), 4096),
        }
      : {}),
  }
}

/** Budget serialized characters, including JSON escaping, without cutting the serialized object. */
function boundedText(value: string, limit: number) {
  if (JSON.stringify(value).length <= limit) return value
  const state = { low: 0, high: value.length }
  while (state.low < state.high) {
    const middle = Math.ceil((state.low + state.high) / 2)
    if (JSON.stringify(value.slice(0, middle) + "…").length <= limit) state.low = middle
    if (JSON.stringify(value.slice(0, middle) + "…").length > limit) state.high = middle - 1
  }
  return value.slice(0, state.low) + "…"
}

export function context(event: string, payload: unknown, inputs: { prompt: string; mentions: string }) {
  const data = record(payload)
  if (
    ![
      "issue_comment",
      "pull_request_review_comment",
      "issues",
      "pull_request",
      "schedule",
      "workflow_dispatch",
    ].includes(event)
  )
    throw new Error(`Unsupported event: ${event}`)
  const activities: Record<string, readonly string[]> = {
    issue_comment: ["created"],
    pull_request_review_comment: ["created"],
    issues: ["opened", "reopened"],
    pull_request: ["opened", "reopened"],
  }
  const activity = activities[event]
  if (activity && (typeof data.action !== "string" || !activity.includes(data.action))) return
  const sender = data.sender === undefined ? undefined : record(data.sender)
  if (sender?.type === "Bot" || (typeof sender?.login === "string" && /\[bot\]$/i.test(sender.login))) return
  const comment = data.comment === undefined ? undefined : record(data.comment)
  const issue = data.issue === undefined ? undefined : record(data.issue)
  const pr = data.pull_request === undefined ? undefined : record(data.pull_request)
  const repoEvent = event === "schedule" || event === "workflow_dispatch"
  const body = comment ? text(comment.body) : repoEvent ? "" : text((issue ?? pr)?.body ?? "")
  const mentions = inputs.mentions
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
  if (
    comment &&
    !mentions.some((mention) =>
      new RegExp(
        `(^|[^\\p{L}\\p{N}_@/.-])${mention.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}])`,
        "iu",
      ).test(body),
    )
  )
    return
  const configured = inputs.prompt.trim() ? inputs.prompt : ""
  const prompt = comment ? [configured, body].filter(Boolean).join("\n\nRequest comment:\n") : configured || body
  if (!prompt.trim()) {
    if (repoEvent) throw new Error("This event requires a prompt")
    return
  }
  return {
    event,
    actor: event === "schedule" ? undefined : text(sender?.login),
    number: repoEvent ? undefined : number((issue ?? pr)?.number),
    pr: !!pr || !!issue?.pull_request,
    comment: comment ? number(comment.id) : undefined,
    review: event === "pull_request_review_comment",
    title: text(
      (issue ?? pr)?.title ?? (event === "workflow_dispatch" ? "Manual repository task" : "Scheduled repository task"),
    ),
    commitPrefix: repoEvent ? "chore" : "fix",
    prompt,
    // Review context remains data in the prompt, never a shell command.
    reviewContext: comment?.path ? `${text(comment.path)}\n${text(comment.diff_hunk ?? "")}` : "",
  }
}
