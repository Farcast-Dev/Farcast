import { FarcastError, redactSecrets, type ArtifactsBrowseAccess, type ArtifactsReadToken } from "@farcast/core";
import { createArtifactsHandler, createCloudflareTransport, type AuthorizeRule } from "@cloudflare/artifacts/server";

export const ARTIFACTS_BASE_PATH = "/api/artifacts";

// The SDK's REST transport is pointed at this unroutable host; `contentFetch` answers every request
// itself, so neither this placeholder nor an account token ever goes on the wire.
const REST_BASE_URL = "https://artifacts-rest.invalid/client/v4";
const REST_ACCOUNT = "farcast";
const REST_REPOS_PREFIX = `/client/v4/accounts/${REST_ACCOUNT}/artifacts/namespaces/`;
// Cloudflare serves these REST repo routes, with the same queries and response shapes, under
// `/content/<namespace>/<repo>/` on the repo's git host, authenticated by a repo-scoped read token.
const CONTENT_ROUTES = new Set(["refs", "log", "commit", "tree", "blob", "file", "raw"]);
const TOKEN_REFRESH_MARGIN_MS = 60_000;

export interface ArtifactsProxy {
  namespace: string;
  handle(request: Request): Promise<Response>;
  /** Revokes the read tokens it still holds. Best effort: they expire on their own. */
  close(): Promise<void>;
}

function envelope(status: number, message: string): Response {
  return Response.json({ success: false, errors: [{ code: 10000, message }], messages: [], result: null }, { status });
}

/**
 * The monitor's read-only Artifacts proxy: the SDK handler, with its REST reads sent to each attempt
 * repo's `/content` routes using a short-lived read token minted for that repo alone.
 */
export function createArtifactsProxy(access: ArtifactsBrowseAccess, fetchImpl: typeof fetch = fetch): ArtifactsProxy {
  const cached = new Map<string, Promise<ArtifactsReadToken>>();
  const live = new Map<string, ArtifactsReadToken>();
  const secrets = () => [...live.values()].map((t) => t.token);

  async function tokenFor(repo: string, rejected?: string): Promise<ArtifactsReadToken> {
    const pending = cached.get(repo);
    if (pending) {
      const current = await pending.catch(() => null);
      if (current && current.token !== rejected && current.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) {
        return current;
      }
      if (cached.get(repo) !== pending) return tokenFor(repo, rejected);
      if (current) live.delete(current.tokenId);
    }
    const next = access.mintReadToken(repo).then((token) => {
      live.set(token.tokenId, token);
      return token;
    });
    cached.set(repo, next);
    next.catch(() => {
      if (cached.get(repo) === next) cached.delete(repo);
    });
    return next;
  }

  function contentTarget(url: URL): { repo: string; path: string } | null {
    if (url.origin !== new URL(REST_BASE_URL).origin || !url.pathname.startsWith(REST_REPOS_PREFIX)) return null;
    const [namespace, kind, repo, route, ...rest] = url.pathname.slice(REST_REPOS_PREFIX.length).split("/");
    if (kind !== "repos" || !namespace || !repo || !route || !CONTENT_ROUTES.has(route)) return null;
    let name: string;
    try {
      if (decodeURIComponent(namespace) !== access.namespace) return null;
      name = decodeURIComponent(repo);
    } catch {
      return null;
    }
    return access.hasRepo(name) ? { repo: name, path: [route, ...rest].join("/") } : null;
  }

  const contentFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const target = method === "GET" ? contentTarget(url) : null;
    if (!target) return envelope(403, "The monitor only reads attempt repos through their read-only /content routes");

    const send = (token: ArtifactsReadToken) => {
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${token.token}`);
      return fetchImpl(`${token.contentBaseUrl}/${target.path}${url.search}`, {
        method: "GET",
        headers,
        signal: init?.signal,
        redirect: "manual",
      });
    };
    const mintFailure = (err: unknown) => {
      const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets());
      return envelope(err instanceof FarcastError && err.code === "NOT_FOUND" ? 404 : 502, message);
    };

    let token: ArtifactsReadToken;
    try {
      token = await tokenFor(target.repo);
    } catch (err) {
      return mintFailure(err);
    }
    const first = await send(token);
    if (first.status !== 401) return first;
    await first.body?.cancel();
    try {
      token = await tokenFor(target.repo, token.token);
    } catch (err) {
      return mintFailure(err);
    }
    return send(token);
  };

  const canRead: AuthorizeRule = (_request, route) =>
    route.namespace === access.namespace && !!route.repo && access.hasRepo(route.repo);
  const handler = createArtifactsHandler({
    transport: createCloudflareTransport({
      accountId: REST_ACCOUNT,
      apiToken: "unused",
      baseUrl: REST_BASE_URL,
      fetch: contentFetch as typeof fetch,
    }),
    basePath: ARTIFACTS_BASE_PATH,
    authorize: {
      namespaces: false,
      namespace: false,
      repos: false,
      repo: false,
      tokens: false,
      fork: false,
      import: false,
      "from-template": false,
      log: { GET: canRead },
      refs: { GET: canRead },
      paths: { GET: canRead },
      commit: { GET: canRead },
      tree: { GET: canRead },
      blob: { GET: canRead },
      file: { GET: canRead },
      raw: { GET: canRead },
    },
  });

  return {
    namespace: access.namespace,
    async handle(request) {
      try {
        return await handler(request);
      } catch (err) {
        return Response.json(
          { error: redactSecrets(err instanceof Error ? err.message : String(err), secrets()) },
          { status: 502 },
        );
      }
    },
    async close() {
      const tokens = [...live.values()];
      live.clear();
      cached.clear();
      await Promise.allSettled(tokens.map((t) => access.revokeReadToken(t.tokenId)));
    },
  };
}
