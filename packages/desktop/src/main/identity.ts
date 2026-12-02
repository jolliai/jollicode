import { Brand } from "@opencode/util/brand"
import path from "node:path"

export type Channel = "local" | "dev" | "beta" | "prod"

const appNames: Record<Channel, string> = {
  local: Brand.name + " Dev",
  dev: Brand.name + " Dev",
  beta: Brand.name + " Beta",
  prod: Brand.name,
}

const appIDs: Record<Channel, string> = {
  local: Brand.appId + ".dev",
  dev: Brand.appId + ".dev",
  beta: Brand.appId + ".beta",
  prod: Brand.appId,
}

// Unpackaged dev runs keep the dev profile directory (`appID`), but use a separate Windows
// AppUserModelID: Electron writes a Start Menu `Electron.lnk` with the active AUMID on the first
// toast, which would otherwise shadow the installed Jolli Code Dev shortcut and route its toast
// clicks to bare `electron.exe`.
const LOCAL_APP_USER_MODEL_ID = Brand.appId + ".local"

export function resolveIdentity(channel: Channel, packaged: boolean) {
  return {
    appName: packaged ? appNames[channel] : appNames.dev,
    appID: packaged ? appIDs[channel] : appIDs.dev,
    appUserModelID: packaged ? appIDs[channel] : LOCAL_APP_USER_MODEL_ID,
  }
}

export function isCollidingDevShortcut(
  shortcut: { readonly appUserModelId?: string; readonly target: string },
  appUserModelID: string,
  execPath: string,
) {
  if (!shortcut.appUserModelId) return false

  if (shortcut.appUserModelId.toLowerCase() !== appUserModelID.toLowerCase()) return false

  return path.win32.normalize(shortcut.target).toLowerCase() !== path.win32.normalize(execPath).toLowerCase()
}
