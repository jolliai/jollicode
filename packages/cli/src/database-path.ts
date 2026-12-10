import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { sharesDefaultDatabase } from "@opencode/util/channel"
import path from "node:path"
import { OPENCODE_CHANNEL } from "./version"

export function databasePath(data: string) {
  const filename =
    BrandEnv.get("DB") ??
    (sharesDefaultDatabase(OPENCODE_CHANNEL) || ["1", "true"].includes(BrandEnv.get("DISABLE_CHANNEL_DB") ?? "")
      ? `${Brand.bin}.db`
      : `${Brand.bin}-${OPENCODE_CHANNEL.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`)
  return filename === ":memory:" ? filename : path.resolve(data, filename)
}
