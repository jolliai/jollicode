type WindowsInteraction = {
  readonly port: number
  readonly sealedKey: string
}

/** Connection details for a local OpenCode service. */
export type Endpoint = {
  /** Base URL of the service. */
  readonly url: string
  /** Owner-only local transport for interactive requests. */
  readonly interactionSocket?: string
  /** Windows loopback transport with a signing key sealed to the current user. */
  readonly interactionWindows?: WindowsInteraction
  /** Authentication required by the service, when configured. */
  readonly auth?: {
    /** HTTP authentication scheme. */
    readonly type: "basic"
    /** Basic authentication username. */
    readonly username: string
    /** Basic authentication password. */
    readonly password: string
  }
}

/** Options used to discover the local OpenCode service. */
export type DiscoverOptions = {
  /** Absolute registration file path. Defaults to the XDG state directory. */
  readonly file?: string
  /** Required exact service version or compatibility predicate. */
  readonly version?: string | ((version: string) => boolean)
}

/** Reason ensuring the service requires a new process. */
export type EnsureReason = "missing" | "version-mismatch"

/** Options used to ensure the local OpenCode service is running. */
export type EnsureOptions = DiscoverOptions & {
  /** Respect a deliberate stop when reconnecting an existing client. */
  readonly reconnect?: boolean
  /** Service command and arguments. Defaults to `jollicode serve --service`. */
  readonly command?: ReadonlyArray<string>
  /** Environment variables added to the inherited service process environment. */
  readonly env?: Readonly<Record<string, string>>
  /** Called once before spawning a new service process. */
  readonly onStart?: (reason: EnsureReason, previousVersion?: string) => void
}

/** Options used to stop the local OpenCode service. */
export type StopOptions = {
  /** Absolute registration file path. Defaults to the XDG state directory. */
  readonly file?: string
  /** How to handle persistent terminals before stopping the service. */
  readonly pty?: "clear" | "handoff"
  /** Leave the service stopped until a new client explicitly starts it. */
  readonly preventAutomaticRestart?: boolean
}

/** Contents of the local service registration file. */
export type Info = {
  /** Unique service instance identifier. */
  readonly id?: string
  /** OpenCode version served by the process. */
  readonly version?: string
  /** Base URL advertised by the service. */
  readonly url: string
  /** Operating system process identifier. */
  readonly pid: number
  /** A replacement is still retiring its predecessor or binding its service port. */
  readonly pending?: boolean
  readonly interactionSocket?: string
  readonly interactionWindows?: WindowsInteraction
  /** Private service password, when authentication is enabled. */
  readonly password?: string
}

/** Private launch environment used by the Desktop client and its bundled CLI. */
export const ServiceReplacementEnv = "OPENCODE_SERVICE_REPLACE"

/** Private launch environment for a contender started by an automatic reconnect. */
export const ServiceReconnectEnv = "OPENCODE_SERVICE_RECONNECT"
