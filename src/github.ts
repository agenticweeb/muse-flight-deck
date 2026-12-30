// GitHub panel data: fetched server-side, cached in the DO, shown during
// runs (not only after silence). ETag conditional requests keep the panel
// fresh without burning rate limit; a failed refresh keeps the last good
// row and marks it stale instead of blanking it.
export interface GithubRepo {
  repo: string; sha: string; msg: string; actions: string; ok: boolean;
  stale?: boolean;
}
export const GITHUB_CACHE_MS = 120_000;
export const DEFAULT_REPOS =
  "agenticweeb/muse-flight-deck,agenticweeb/TRADING_OS,agenticweeb/muse-operator-os";

export function parseRepos(csv: string | undefined): string[] {
  return (csv || DEFAULT_REPOS).split(",").map((x) => x.trim())
    .filter((x) => /^[\w-]+\/[\w.-]+$/.test(x) && !x.includes("..")).slice(0, 6);
}

export function shapeRepo(repo: string, commits: unknown, runs: unknown): GithubRepo {
  const c = Array.isArray(commits) ? (commits[0] as Record<string, any>) : undefined;
  const run = (runs as Record<string, any>)?.workflow_runs?.[0];
  return {
    repo,
    sha: typeof c?.sha === "string" ? c.sha.slice(0, 7) : "",
    msg: String(c?.commit?.message || "").split("\n")[0]?.slice(0, 120) ?? "",
    actions: run ? `${run.name} ${run.status}/${run.conclusion || "—"}` : "none",
    ok: Boolean(c),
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
    signal: AbortSignal.timeout(4000),
  });
  if (r.status === 304) return { data: null, etag: etag ?? null, notModified: true };
  if (!r.ok) throw new Error(`github ${r.status}`);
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
        return { ...prev, stale: false };
      }
      const shaped = shapeRepo(
        repo,
        commits.notModified ? [{ sha: prev?.sha ?? "", commit: { message: prev?.msg ?? "" } }] : commits.data,
        runs.notModified ? null : runs.data,
      );
      if (runs.notModified && prev) shaped.actions = prev.actions;
      if (commits.notModified && prev) { shaped.sha = prev.sha; shaped.msg = prev.msg; shaped.ok = prev.ok; }
      return shaped;
    } catch {
      // Keep last good; only a repo that never succeeded shows unreachable.
      if (prev && prev.ok) return { ...prev, stale: true };
      return { repo, sha: "", msg: "", actions: "unreachable", ok: false };
    }
  }));
  return { rows, etags, reached };
}
