/**
 * Single source of truth for Jolli Code product identity.
 * Dependency-free on purpose: safe to import from anywhere in the monorepo,
 * including modules that run at import time (e.g. global.ts).
 */
export const Brand = {
  /** User-facing product/app name. */
  name: "Jolli Code",
  /** Name shown in window titles and the titlebar menu. */
  windowTitle: "JolliCode",
  /**
   * The platform an account belongs to, as every sign-in surface names it.
   *
   * ⚠ DELIBERATELY NOT `name`. A student signs in to Jolli — the courses, the tenant, the model
   * grant all live there — and Jolli Code is only the app they signed in from. "Sign in to Jolli
   * Code" names the wrong thing, and names something that needs no sign-in.
   */
  platform: "Jolli",
  /** Command / executable name. */
  bin: "jollicode",
  /** Published npm package. */
  npm: "@jolli.ai/jollicode",
  /** Short slug: provider id and worktree branch prefix. The on-disk directory segment is `bin`. */
  short: "jolli",
  /** HTTP Basic username shared by v2 clients, SSH services, and WSL sidecars. */
  authUsername: "opencode",
  tagline: "AI coding agent for learning",
  /**
   * Canonical site origin. Keep it a bare `https://host` with no port or path:
   * `packages/server/src/cors.ts` derives its allowed-origin regex from this host.
   */
  url: "https://jolli.ai",
  /** Hosted web app (GUI) origin the server proxies when the embedded web UI is disabled. */
  appUrl: "https://app.jolli.ai",
  /**
   * Product documentation site. It is the shared Jolli docs site, which has no Jolli Code
   * section yet, so link its root rather than deep paths that would 404.
   */
  docsUrl: "https://docs.jolli.ai",
  /** Support inbox for feedback, bug reports, and crash reports. */
  supportEmail: "support@jolli.ai",
  /** GitHub org for releases / upgrade / taps. */
  org: "jolliai",
  /** Desktop URL scheme: jollicode://. */
  protocol: "jollicode",
  /** Desktop bundle id (reverse-DNS). prod uses this; dev/beta append .dev/.beta. */
  appId: "ai.jolli.desktop",
  /** Base URL of the Jolli gateway (multi-protocol LLM proxy). */
  gatewayUrl: "https://api.jolli.ai",
  /** Canonical env-var prefix. OPENCODE_ is a deprecated read-alias. */
  envPrefix: "JOLLICODE_",
  /** Enable when Jolli release feeds are configured. */
  updatesEnabled: false,
  /**
   * The app's tab layout, fixed for this brand: tabs in the vertical sidebar, whose built-in sections list courses and
   * assignments. The app hides its layout choice while this is set.
   */
  tabLayout: "vertical",
  /**
   * The vertical sidebar shows the built-ins' sections alone, as v1 drew it: no Home, search, automations and new
   * session rows, and no list of open tabs. The built-ins navigate instead: courses, recent sessions and projects.
   */
  builtinSidebar: true,
  /**
   * Build the runtime HTTP User-Agent from the brand prefix plus caller-supplied
   * parts, e.g. `Brand.userAgent(version)` -> "jollicode/1.2.3" and
   * `Brand.userAgent(channel, version, client)` -> "jollicode/latest/1.2.3/cli".
   *
   * Callers pass version/channel/client as arguments so Brand stays
   * dependency-free (it must NOT import InstallationVersion/Channel itself).
   */
  userAgent(...parts: string[]): string {
    return [Brand.bin, ...parts.filter(Boolean)].join("/")
  },
} as const
