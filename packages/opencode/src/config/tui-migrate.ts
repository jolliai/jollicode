import path from "path"
import { type ParseError as JsoncParseError, applyEdits, modify, parse as parseJsonc } from "jsonc-parser"
import { unique } from "remeda"
import { Option, Schema } from "effect"
import { DiffStyle, ScrollAcceleration, ScrollSpeed } from "@opencode-ai/tui/config/option"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import { Brand } from "@opencode-ai/core/brand"
import { Filesystem } from "@/util/filesystem"
import * as ConfigPaths from "@/config/paths"

const TUI_SCHEMA_URL = "https://jolli.ai/tui.json"
export const BACKUP_SUFFIX = ".tui-migration.bak"

const decodeTheme = Schema.decodeUnknownOption(Schema.String)
const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))
const decodeScrollSpeed = Schema.decodeUnknownOption(ScrollSpeed)
const decodeScrollAcceleration = Schema.decodeUnknownOption(ScrollAcceleration)
const decodeDiffStyle = Schema.decodeUnknownOption(DiffStyle)

/**
 * Migrates tui-specific keys (theme, keybinds, tui) from jollicode.json files
 * into dedicated tui.json files. Migration is performed per-directory and
 * skips only locations where a tui.json already exists.
 */
export async function migrateTuiConfig(directories: readonly string[]) {
  const opencode = await opencodeFiles(directories)
  for (const file of opencode) {
    const source = await Filesystem.readText(file).catch(() => undefined)
    if (!source) continue
    const separated = separateTui(source)
    if (!separated) continue

    const target = path.join(path.dirname(file), "tui.json")
    const targetExists = await Filesystem.exists(target)
    if (targetExists) continue

    const wrote = await Filesystem.write(target, separated.tui)
      .then(() => true)
      .catch(() => false)
    if (!wrote) continue

    const stripped = await backupAndStripLegacy(file, source, separated.config)
    if (!stripped) continue
  }
}

/** Splits a config text into its terminal settings and the rest. Undefined when there are none to move. */
export function separateTui(source: string) {
  const errors: JsoncParseError[] = []
  const data = parseJsonc(source, errors, { allowTrailingComma: true })
  if (errors.length || !data || typeof data !== "object" || Array.isArray(data)) return

  const theme = Option.getOrUndefined(decodeTheme("theme" in data ? data.theme : undefined))
  const keybinds = Option.getOrUndefined(decodeRecord("keybinds" in data ? data.keybinds : undefined))
  const legacy = Option.getOrUndefined(decodeRecord("tui" in data ? data.tui : undefined))
  const tui = legacy ? normalizeTui(legacy) : undefined
  if (theme === undefined && keybinds === undefined && !tui) return

  const config = ["theme", "keybinds", "tui"].reduce((acc, key) => {
    const edits = modify(acc, [key], undefined, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
      },
    })
    if (!edits.length) return acc
    return applyEdits(acc, edits)
  }, source)

  return { config, tui: JSON.stringify({ $schema: TUI_SCHEMA_URL, theme, keybinds, ...tui }, null, 2) }
}

function normalizeTui(data: Record<string, unknown>):
  | {
      scroll_speed: number | undefined
      scroll_acceleration: { enabled: boolean } | undefined
      diff_style: "auto" | "stacked" | undefined
    }
  | undefined {
  const parsed = {
    scroll_speed: Option.getOrUndefined(decodeScrollSpeed(data.scroll_speed)),
    scroll_acceleration: Option.getOrUndefined(decodeScrollAcceleration(data.scroll_acceleration)),
    diff_style: Option.getOrUndefined(decodeDiffStyle(data.diff_style)),
  }
  return parsed.scroll_speed === undefined &&
    parsed.diff_style === undefined &&
    parsed.scroll_acceleration === undefined
    ? undefined
    : parsed
}

async function backupAndStripLegacy(file: string, source: string, text: string) {
  const backup = file + BACKUP_SUFFIX
  const hasBackup = await Filesystem.exists(backup)
  const backed = hasBackup
    ? true
    : await Filesystem.write(backup, source)
        .then(() => true)
        .catch(() => false)
  if (!backed) return false

  return Filesystem.write(file, text)
    .then(() => true)
    .catch(() => false)
}

async function opencodeFiles(directories: readonly string[]) {
  const files = [Global.Path.config, ...directories].flatMap((dir) => ConfigPaths.fileInDirectory(dir, Brand.bin))
  if (Flag.OPENCODE_CONFIG) files.push(Flag.OPENCODE_CONFIG)

  const existing = await Promise.all(
    unique(files).map(async (file) => {
      const ok = await Filesystem.exists(file)
      return ok ? file : undefined
    }),
  )
  return existing.filter((file): file is string => !!file)
}
