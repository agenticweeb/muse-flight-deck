// GitHub panel data: fetched server-side, cached in the DO, shown during
// runs (not only after silence). ETag conditional requests keep the panel
// fresh without burning rate limit; a failed refresh keeps the last good
// row and marks it stale instead of blanking it.
export interface GithubRepo {
  repo: string; sha: string; msg: string; actions: string; ok: boolean;
  stale?: boolean;
  /** ms epoch this repo last answered (200/304); null = never */
  fetched_at?: number | null;
  /** ms epoch of the head commit */
  commit_at?: number | null;
  /** why this row is stale/unreachable/failing, plain text (cause) */
  reason?: string;
  /** what Mystic should do about it, plain text */
  action?: string;
  repo_url?: string; commit_url?: string; actions_url?: string;
}
export const GITHUB_CACHE_MS = 120_000;
export const DEFAULT_REPOS =
  "agenticweeb/muse-flight-deck,agenticweeb/TRADING_OS,agenticweeb/muse-operator-os";

export function parseRepos(csv: string | undefined): string[] {
  return (csv || DEFAULT_REPOS).split(",").map((x) => x.trim())
    .filter((x) => /^[\w-]+\/[\w.-]+$/.test(x) && !x.includes("..")).slice(0, 6);
}

/** href allowlist: API html_url is untrusted input. Only https://github.com
 *  links reach the page; anything else (javascript:, data:, lookalike
 *  hosts) falls back to a constructed github.com URL. */
export function safeGithubHref(url: unknown, fallback: string): string {
  if (typeof url !== "string") return fallback;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === "github.com" ? u.href : fallback;
  } catch { return fallback; }
}

export function shapeRepo(repo: string, commits: unknown, runs: unknown): GithubRepo {
  const c = Array.isArray(commits) ? (commits[0] as Record<string, any>) : undefined;
  const run = (runs as Record<string, any>)?.workflow_runs?.[0];
  const commitMs = Date.parse(c?.commit?.committer?.date || c?.commit?.author?.date || "");
  return {
    repo,
    sha: typeof c?.sha === "string" ? c.sha.slice(0, 7) : "",
    msg: String(c?.commit?.message || "").split("\n")[0]?.slice(0, 120) ?? "",
    actions: run ? `${run.name} ${run.status}/${run.conclusion || "—"}` : "none",
    ok: Boolean(c),
    fetched_at: Date.now(),
    commit_at: Number.isFinite(commitMs) ? commitMs : null,
    reason: run?.conclusion === "failure" || run?.conclusion === "timed_out"
      ? `cause: latest Actions run ${run.conclusion}` : "",
    action: run?.conclusion === "failure" || run?.conclusion === "timed_out"
      ? "action: open the Actions run and read the failing step" : "",
    repo_url: `https://github.com/${repo}`,
    commit_url: safeGithubHref(c?.html_url,
      c?.sha ? `https://github.com/${repo}/commit/${c.sha}` : `https://github.com/${repo}`),
    actions_url: safeGithubHref(run?.html_url, `https://github.com/${repo}/actions`),
  };
}

interface Part { data: unknown; etag: string | null; notModified: boolean }

async function getJson(
  url: string, fetchFn: typeof fetch, etag: string | undefined,
): Promise<Part> {
  const r = await fetchFn(url, {
    headers: {
      "User-Agent": "muse-flight-deck", Accept: "application/vnd.github+json",
      ...(etag ? { "If-None-Match": etag } : {}),
    },
    signal: AbortSignal.timeout(9000),
  });
  if (r.status === 304) return { data: null, etag: etag ?? null, notModified: true };
  if (!r.ok) throw new Error(`github ${r.status} ${(await r.text()).slice(0,80)}`);
  return { data: await r.json(), etag: r.headers?.get?.("etag") ?? null, notModified: false };
}

export interface GithubFetchResult {
  rows: GithubRepo[];
  etags: Record<string, string>;
  /** true when at least one repo answered (200 or 304) this round */
  reached: boolean;
}

export async function fetchGithub(
  repos: string[],
  opts: {
    prev?: GithubRepo[];
    etags?: Record<string, string>;
    fetchFn?: typeof fetch;
  } = {},
): Promise<GithubFetchResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const prevBy = new Map((opts.prev ?? []).map((r) => [r.repo, r]));
  const etags: Record<string, string> = { ...(opts.etags ?? {}) };
  let reached = false;
  const rows = await Promise.all(repos.map(async (repo) => {
    const prev = prevBy.get(repo);
    const cUrl = `https://api.github.com/repos/${repo}/commits?per_page=1`;
    const rUrl = `https://api.github.com/repos/${repo}/actions/runs?per_page=1`;
    try {
      const [commits, runs] = await Promise.all([
        getJson(cUrl, fetchFn, etags[cUrl]),
        getJson(rUrl, fetchFn, etags[rUrl]),
      ]);
      reached = true;
      if (commits.etag) etags[cUrl] = commits.etag;
      if (runs.etag) etags[rUrl] = runs.etag;
      if (commits.notModified && runs.notModified && prev) {
        return { ...prev, stale: false, fetched_at: Date.now(),
          reason: prev.reason?.startsWith("cause: latest") ? prev.reason : "",
          action: prev.reason?.startsWith("cause: latest") ? prev.action : "" };
      }
      const shaped = shapeRepo(
        repo,
        commits.notModified ? [{ sha: prev?.sha ?? "", commit: { message: prev?.msg ?? "" } }] : commits.data,
        runs.notModified ? null : runs.data,
      );
      if (runs.notModified && prev) { shaped.actions = prev.actions; shaped.actions_url = prev.actions_url; }
      if (commits.notModified && prev) {
        shaped.sha = prev.sha; shaped.msg = prev.msg; shaped.ok = prev.ok;
        shaped.commit_at = prev.commit_at ?? null; shaped.commit_url = prev.commit_url;
      }
      return shaped;
    } catch (e) {
      // Keep last good; only a repo that never succeeded shows unreachable.
      // Reason names the failure (HTTP status / timeout), age stays honest.
      const reason = e instanceof Error && /github \d+/.test(e.message)
        ? `GitHub ${e.message.replace("github ", "HTTP ")}`
        : "network/timeout reaching GitHub";
      if (prev && prev.ok) return { ...prev, stale: true,
        reason: `cause: refresh failed (${reason}); last good row shown`,
        action: "action: wait for the next 2min refresh; if it persists, open the repo on GitHub" };
      const priv = /HTTP 404/.test(reason);
      return { repo, sha: "", msg: "", ok: false,
        actions: priv ? "private — no public CI" : "unreachable",
        fetched_at: null, commit_at: null,
        reason: priv
          ? "cause: private or missing repo — public GitHub API returns HTTP 404 without a token"
          : `cause: ${reason}; repo never fetched successfully`,
        action: priv
          ? "action: open the repo link (signed in); to show CI here, make it public or remove it from GITHUB_WATCH_REPOS"
          : "action: check the repo name exists and GitHub is reachable; open the repo link",
        repo_url: `https://github.com/${repo}`,
        commit_url: `https://github.com/${repo}`,
        actions_url: `https://github.com/${repo}/actions` };
    }
  }));
  return { rows, etags, reached };
}
