// GitHub panel data: fetched server-side, cached in the DO, shown during
// runs (not only after silence). Pure parse helpers are unit-tested.
export interface GithubRepo {
  repo: string; sha: string; msg: string; actions: string; ok: boolean;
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

async function getJson(url: string, fetchFn: typeof fetch): Promise<unknown> {
  const r = await fetchFn(url, {
    headers: { "User-Agent": "muse-flight-deck", Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(4000),
  });
  if (!r.ok) throw new Error(`github ${r.status}`);
  return r.json();
}

export async function fetchGithub(
  repos: string[], fetchFn: typeof fetch = fetch,
): Promise<GithubRepo[]> {
  return Promise.all(repos.map(async (repo) => {
    try {
      const [commits, runs] = await Promise.all([
        getJson(`https://api.github.com/repos/${repo}/commits?per_page=1`, fetchFn),
        getJson(`https://api.github.com/repos/${repo}/actions/runs?per_page=1`, fetchFn),
      ]);
      return shapeRepo(repo, commits, runs);
    } catch {
      return { repo, sha: "", msg: "", actions: "unreachable", ok: false };
    }
  }));
}
