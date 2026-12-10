import { record, text } from "./context"

export function github(token: string, base = process.env.GITHUB_API_URL ?? "https://api.github.com") {
  return async (route: string, method = "GET", body?: object) => {
    const response = await fetch(`${base}${route}`, {
      signal: AbortSignal.timeout(30_000),
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "jollicode-action",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    if (!response.ok) throw new Error(`GitHub ${method} ${route} returned HTTP ${response.status}`)
    return response.status === 204 ? undefined : ((await response.json()) as unknown)
  }
}

export async function readComments(api: ReturnType<typeof github>, route: string) {
  const items: unknown[] = []
  for (const page of [1, 2, 3, 4, 5, 6]) {
    const next = await api(`${route}/comments?per_page=100&page=${page}`)
    if (!Array.isArray(next)) throw new Error("Invalid GitHub comments response")
    if (page === 6) return { items, truncated: next.length > 0 }
    items.push(...next)
    if (next.length < 100) return { items, truncated: false }
  }
  return { items, truncated: false }
}

export async function repositoryToken(useGithubToken: string, oidcBase: string) {
  if (useGithubToken === "true") {
    const token = process.env.GITHUB_TOKEN
    if (!token) throw new Error("GITHUB_TOKEN is required")
    return token
  }
  if (useGithubToken !== "false") throw new Error("use_github_token must be true or false")
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL
  const token = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  if (!url || !token) throw new Error("GitHub App exchange requires id-token: write")
  const endpoint = new URL(url)
  endpoint.searchParams.set("audience", "jollicode-github-action")
  const id = await fetch(endpoint, {
    signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!id.ok) throw new Error(`OIDC returned HTTP ${id.status}`)
  const exchange = await fetch(`${oidcBase.replace(/\/$/, "")}/exchange_github_app_token`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${text(record(await id.json()).value)}` },
  })
  if (!exchange.ok) throw new Error(`Jolli GitHub App exchange returned HTTP ${exchange.status}`)
  return text(record(await exchange.json()).token)
}
