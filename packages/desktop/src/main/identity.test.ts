import { expect, test } from "bun:test"
import { isCollidingDevShortcut, resolveIdentity } from "./identity"

test.each([
  {
    channel: "dev",
    packaged: true,
    appName: "Jolli Code Dev",
    appID: "ai.jolli.desktop.dev",
    appUserModelID: "ai.jolli.desktop.dev",
  },
  {
    channel: "beta",
    packaged: true,
    appName: "Jolli Code Beta",
    appID: "ai.jolli.desktop.beta",
    appUserModelID: "ai.jolli.desktop.beta",
  },
  {
    channel: "prod",
    packaged: true,
    appName: "Jolli Code",
    appID: "ai.jolli.desktop",
    appUserModelID: "ai.jolli.desktop",
  },
  {
    channel: "local",
    packaged: false,
    appName: "Jolli Code Dev",
    appID: "ai.jolli.desktop.dev",
    appUserModelID: "ai.jolli.desktop.local",
  },
  {
    channel: "dev",
    packaged: false,
    appName: "Jolli Code Dev",
    appID: "ai.jolli.desktop.dev",
    appUserModelID: "ai.jolli.desktop.local",
  },
] as const)(
  "identity for $channel (packaged=$packaged) isolates unpackaged AUMID from installed channels",
  ({ channel, packaged, appName, appID, appUserModelID }) => {
    expect(resolveIdentity(channel, packaged)).toEqual({ appName, appID, appUserModelID })
  },
)

const installedExe = "C:\\Users\\user\\AppData\\Local\\Programs\\ai.jolli.desktop.dev\\Jolli Code Dev.exe"

const devElectron = "D:\\repo\\node_modules\\electron\\dist\\electron.exe"

test.each([
  {
    name: "unpackaged Electron.lnk claiming the installed dev AUMID",
    shortcut: { appUserModelId: "ai.jolli.desktop.dev", target: devElectron },
    expected: true,
  },
  {
    name: "case-insensitive AUMID match",
    shortcut: { appUserModelId: "AI.Jolli.Desktop.Dev", target: devElectron },
    expected: true,
  },
  {
    name: "unpackaged Electron.lnk with the isolated local AUMID",
    shortcut: { appUserModelId: "ai.jolli.desktop.local", target: devElectron },
    expected: false,
  },
  {
    name: "upstream OpenCode Dev shortcut",
    shortcut: { appUserModelId: "ai.opencode.desktop.dev", target: devElectron },
    expected: false,
  },
  {
    name: "shortcut without an AUMID",
    shortcut: { target: devElectron },
    expected: false,
  },
  {
    name: "shortcut targeting the installed executable itself",
    shortcut: { appUserModelId: "ai.jolli.desktop.dev", target: installedExe.toLowerCase() },
    expected: false,
  },
])("isCollidingDevShortcut returns $expected for $name", ({ shortcut, expected }) => {
  expect(isCollidingDevShortcut(shortcut, "ai.jolli.desktop.dev", installedExe)).toBe(expected)
})
