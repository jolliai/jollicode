export * as ConfigVariable from "./variable"

import path from "path"
import { Filesystem } from "@/util/filesystem"
import { ConfigSubstitution } from "@opencode-ai/core/config/substitution"
import { Global } from "@opencode-ai/core/global"
import { InvalidError } from "@opencode-ai/core/v1/config/error"

type ParseSource =
  | {
      type: "path"
      path: string
    }
  | {
      type: "virtual"
      source: string
      dir: string
    }

type SubstituteInput = ParseSource & {
  text: string
  missing?: "error" | "empty"
  env?: Record<string, string>
}

function source(input: ParseSource) {
  return input.type === "path" ? input.path : input.source
}

function dir(input: ParseSource) {
  return input.type === "path" ? path.dirname(input.path) : input.dir
}

/** Apply {env:VAR} and {file:path} substitutions to config text. */
export function substitute(input: SubstituteInput) {
  const missing = input.missing ?? "error"
  return ConfigSubstitution.substitute({
    text: input.text,
    directory: dir(input),
    home: Global.Path.home,
    env: input.env,
    read: (file) =>
      Filesystem.readText(file.path).catch((error: NodeJS.ErrnoException) => {
        if (missing === "empty") return ""

        const errMsg = `bad file reference: "${file.token}"`
        throw new InvalidError(
          {
            path: source(input),
            message: error.code === "ENOENT" ? errMsg + ` ${file.path} does not exist` : errMsg,
          },
          { cause: error },
        )
      }),
  })
}
