/**
 * A GROUP'S WORK IS TURNED IN BY THE LAST OF ITS MEMBERS TO SAY IT'S READY, so turning the assignment in means "I'm
 * ready" there, and turns it in only when nobody else still has to say so.
 */
import type { StudentAssignment } from "./gateway-wire.js"

type Group = NonNullable<StudentAssignment["group"]>

export type GroupReady = NonNullable<ReturnType<typeof groupReadyOf>>

/**
 * Whether the viewer has said so, and the other members who have and who haven't. Undefined where one member turns in
 * for everyone — individual work, and a gateway that names nobody as having to — and for an unknown viewer, whose own
 * word can't be told from a classmate's (see {@link readyUnknown}).
 */
export function groupReadyOf(group: Group | undefined, viewerId: number | undefined) {
  if (!group?.ready || viewerId === undefined) return undefined
  const names = new Map(group.members.map((member) => [member.id, member.name]))
  const named = (ready: boolean) =>
    (group.ready ?? [])
      .filter((member) => member.id !== viewerId && (member.readyAt !== null) === ready)
      .map((member) => names.get(member.id) ?? "a group member")
  return {
    said: group.ready.some((member) => member.id === viewerId && member.readyAt !== null),
    ready: named(true),
    waitingOn: named(false),
  }
}

/** Every member has to say it's ready, and the viewer couldn't be read: what turning in would do can't be told. */
export function readyUnknown(group: Group | undefined, viewerId: number | undefined) {
  return group?.ready !== undefined && viewerId === undefined
}

export const READY_UNKNOWN =
  "Couldn't check who in your group is ready. Try again in a minute, or turn it in on the web."

/** What a student who has said so is told while others haven't: "You're ready. Lab 4 is turned in once Ben says ready too." */
export function readyMessage(title: string, waitingOn: readonly string[]) {
  return `You're ready. ${title} is turned in once ${onceReady(waitingOn)}.`
}

/**
 * Who is ready, as turning in shows it: that this is the last word and turns the work in now, or that others still have
 * to say so.
 *
 * `everyChat` names the tasks still to submit that take every chat. A member who only says they're ready is told here
 * that theirs go in: the last member's turn-in submits them without asking this one again.
 */
export function groupReadyLines(group: Pick<Group, "name">, ready: GroupReady, everyChat: readonly string[] = []) {
  if (ready.waitingOn.length > 0)
    return [
      [
        ...(ready.ready.length > 0 ? [`Ready: ${ready.ready.join(", ")}`] : []),
        `Not yet: ${ready.waitingOn.join(", ")}`,
      ].join(" · "),
      `This says you're ready. It's turned in for ${group.name} once ${onceReady(ready.waitingOn)}.`,
      ...everyChat.map(
        (task) => `When it's turned in, every chat you started from ${task} goes in too, handed in or not.`,
      ),
    ]
  return [
    ...(ready.ready.length > 0
      ? [`Ready: ${ready.ready.join(", ")} · ${ready.said ? "everyone is ready" : "you're the last one"}`]
      : []),
    `This turns it in for ${group.name} now.`,
  ]
}

function onceReady(names: readonly string[]) {
  if (names.length === 1) return `${names[0]} says ready too`
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)} say ready too`
}
