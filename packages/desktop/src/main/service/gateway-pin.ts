export * as DesktopGatewayPin from "./gateway-pin"

import { GatewayPin } from "@opencode/util/gateway-pin"

/**
 * JOLLI: the Jolli gateway this Desktop build is pinned to. electron-vite writes it from the build environment's
 * `JOLLICODE_GATEWAY_URL`; it is deliberately never read from the runtime environment, which the student's login
 * shell feeds. A pinned gateway is exempt from the Jolli origin allowlist and receives the student's credential.
 */
export const buildPin = import.meta.env.JOLLICODE_GATEWAY_URL || undefined

/** The `serve --service` arguments that hand a valid pin to the background service Desktop starts. */
export function serviceArguments(pin = buildPin) {
  const url = GatewayPin.parse(pin)

  return url ? ["--jolli-gateway", url] : []
}

/**
 * Removes inherited gateway variables so the build's pin is the only one the service can receive, and the managed
 * launcher switch (v1 #99 `createSidecarEnv`), so a student's shell never makes the service Desktop starts managed.
 */
export function scrubInherited(env: NodeJS.ProcessEnv = process.env) {
  for (const key of ["JOLLICODE_GATEWAY_URL", "OPENCODE_GATEWAY_URL", "JOLLICODE_MANAGED_CLI", "OPENCODE_MANAGED_CLI"])
    delete env[key]
}
