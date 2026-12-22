/**
 * Sent when subscribing to events by a client that shows permission requests to its user: `1` when it shows those of
 * every session, or the sessions that it shows, separated by commas. Their direct subagents are included.
 *
 * On `/api/event` it is about `permission.v2.asked`, and on the older routes about `permission.asked`.
 */
export const APPROVER_HEADER = "x-jolli-approver"

export const APPROVER_HEADERS = { [APPROVER_HEADER]: "1" }
