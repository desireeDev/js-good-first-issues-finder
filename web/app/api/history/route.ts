// -------------------
// Imports & Runtime
// -------------------
import { NextRequest, NextResponse } from "next/server";

// Indique à Next.js d’utiliser Node.js pour cette route
export const runtime = "nodejs";

// -------------------
// Types
// -------------------
/** Informations de repository GitHub */
type RepoRef = {
  owner: string;
  repo: string;
  branch: string;
};

/** Informations d’un commit */
type CommitInfo = {
  sha: string;
  date: string;
  subject: string;
};

// -------------------
// GitHub Utility Functions
// -------------------

/**
 * Résout le repository et la branche à utiliser.
 * 
 * Vérifie dans l’ordre :
 * 1. GITHUB_REPO ou GITHUB_REPOSITORY
 * 2. README_RAW_URL
 * 
 * @returns RepoRef { owner, repo, branch }
 * @throws Error si aucune info de repo trouvée
 */
function resolveRepo(): RepoRef {
  const repoEnv = process.env.GITHUB_REPO || process.env.GITHUB_REPOSITORY;
  const branchEnv = process.env.GITHUB_BRANCH || process.env.DEFAULT_BRANCH || "main";

  if (repoEnv) {
    const [owner, repo] = repoEnv.split("/");
    if (owner && repo) return { owner, repo, branch: branchEnv };
  }

  const readmeUrl = process.env.README_RAW_URL;
  if (readmeUrl) {
    try {
      const u = new URL(readmeUrl);
      const parts = u.pathname.split("/").filter(Boolean); // [owner, repo, branch, ...]
      const owner = parts[0];
      const repo = parts[1];
      const branch = parts[2] || branchEnv;
      if (owner && repo) return { owner, repo, branch };
    } catch { }
  }

  throw new Error("Repository not configured. Set GITHUB_REPO or README_RAW_URL.");
}

/**
 * Retourne les headers nécessaires pour les requêtes GitHub
 * @param json true pour JSON, false pour contenu brut
 */
function githubHeaders(json: boolean = true): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: json ? "application/vnd.github+json" : "application/vnd.github.raw",
  };

  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_PAT;
  if (token) headers.Authorization = `Bearer ${token}`;

  return headers;
}

/**
 * Récupère les commits affectant un fichier spécifique
 * @param ref RepoRef
 * @param path Chemin du fichier
 * @param limit Nombre maximal de commits
 */
async function fetchCommitsByFile(ref: RepoRef, path: string, limit: number) {
  const url = new URL(`https://api.github.com/repos/${ref.owner}/${ref.repo}/commits`);
  url.searchParams.set("sha", ref.branch);
  url.searchParams.set("per_page", String(Math.min(limit, 100)));
  url.searchParams.set("path", path);

  const response = await fetch(url, { headers: githubHeaders(true), next: { revalidate: 60 } });
  if (!response.ok) return [] as any[];

  return (await response.json()) as any[];
}

/**
 * Récupère le contenu d’un fichier à un commit donné
 * @param sha SHA du commit
 * @param filePath Chemin du fichier
 */
async function fetchFileAtCommit(sha: string, filePath: string): Promise<string> {
  const ref = resolveRepo();
  const url = `https://api.github.com/repos/${ref.owner}/${ref.repo}/contents/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(sha)}`;

  const response = await fetch(url, { headers: githubHeaders(false), next: { revalidate: 60 } });
  if (!response.ok) throw new Error(`Failed to fetch ${filePath} at ${sha}`);

  return await response.text();
}

// -------------------
// Business Logic
// -------------------

/**
 * Récupère les commits récents touchant "issues.json" et "README.md"
 * @param limit Nombre maximum de commits à retourner
 */
async function getCommits(limit: number = 20): Promise<CommitInfo[]> {
  const ref = resolveRepo();

  // Récupère les commits touchant issues.json et README.md
  const [issuesCommits, readmeCommits] = await Promise.all([
    fetchCommitsByFile(ref, "issues.json", limit),
    fetchCommitsByFile(ref, "README.md", limit),
  ]);

  // Fusionner et dédupliquer par SHA
  const merged = new Map<string, any>();
  for (const c of [...issuesCommits, ...readmeCommits]) merged.set(c.sha, c);

  // Trier par date et limiter
  const items = Array.from(merged.values())
    .sort(
      (a, b) =>
        new Date(b.commit?.author?.date || b.commit?.committer?.date || 0).getTime() -
        new Date(a.commit?.author?.date || a.commit?.committer?.date || 0).getTime()
    )
    .slice(0, limit)
    .map((c) => ({
      sha: c.sha as string,
      date: (c.commit?.author?.date || c.commit?.committer?.date) as string,
      subject: (c.commit?.message || "").split("\n")[0] as string,
    }));

  return items;
}

// -------------------
// API Route Handler
// -------------------

/**
 * GET /api/github
 * 
 * Paramètres query :
 * - sha : récupère le contenu du fichier à ce commit
 * - limit : nombre maximum de commits récents
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const sha = searchParams.get("sha");
    const limit = Number(searchParams.get("limit") || "20");

    if (sha) {
      // Priorité : issues.json → fallback README.md
      try {
        const jsonContent = await fetchFileAtCommit(sha, "issues.json");
        const parsed = JSON.parse(jsonContent);
        return NextResponse.json({ sha, file: "issues.json", json: parsed });
      } catch {
        const content = await fetchFileAtCommit(sha, "README.md");
        return NextResponse.json({ sha, file: "README.md", content });
      }
    }

    // Sinon retourne les commits récents
    const commits = await getCommits(limit);
    return NextResponse.json({ commits });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Unknown error" }, { status: 500 });
  }
}
