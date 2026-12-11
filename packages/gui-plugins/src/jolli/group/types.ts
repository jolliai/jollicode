import type { Plugin, ServerRef } from "@opencode/plugin/gui"
import type definition from "../index"

export type GroupContext = Parameters<Plugin.Setup<typeof definition>>[0]

export type GroupApi = ServerRef["client"]["experimental"]["jolli"]["groupChat"]

export type GroupResult = Awaited<ReturnType<GroupApi["get"]>>

export type GroupChat = NonNullable<GroupResult["chat"]>

export type GroupMessage = GroupChat["messages"][number]
