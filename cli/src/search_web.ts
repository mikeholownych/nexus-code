import { htmlToReadableText, stripUnsafeControlCharacters } from "./core/html_text.js";
import { InformationFlowBoundary } from "./core/egress.js";
import { permitsEgressHost, type EffectivePolicy } from "./core/managed_policy.js";
import { safeFetch, type SafeFetchOptions, type SafeFetchResponse } from "./tools.js";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchOptions {
  /** Workspace/security-policy domain allowlist (`allowedDomains`). */
  allowedDomains?: readonly string[];
  /** Managed effective policy (`egress.allowed_domains`). */
  managedPolicy?: EffectivePolicy;
  /**
   * Explicitly allow falling back from a failed configured `SEARXNG_URL` to public DuckDuckGo.
   * Defaults to `false` (fail-closed per Decision #4 / F-06); may also be enabled by
   * `NEXUS_SEARCH_ALLOW_PUBLIC_FALLBACK=1`, still subject to full domain & SSRF policy.
   */
  allowPublicFallback?: boolean;
  /** Optional safeFetch override for isolated unit tests. */
  fetchFn?: (url: string, options?: SafeFetchOptions) => Promise<SafeFetchResponse>;
  /** Optional custom DNS lookup passed to safeFetch (for deterministic tests). */
  dnsLookup?: SafeFetchOptions["dnsLookup"];
}

let announcedSearchDestination = false;

/** Reset destination announcement (used in tests). */
export function resetSearchWebAnnouncements(): void {
  announcedSearchDestination = false;
}

/**
 * Validates that a search destination (initial URL or redirect target) satisfies
 * InformationFlowBoundary, project `allowedDomains`, and managed `egress.allowed_domains`.
 */
export function assertSearchUrlPermitted(
  url: URL,
  options?: Pick<WebSearchOptions, "allowedDomains" | "managedPolicy">,
): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Blocked search URL protocol '${url.protocol}'. Only http and https are permitted.`);
  }
  const urlStr = url.toString();
  const boundary = InformationFlowBoundary.getGlobalInstance();
  const egressCheck = boundary.evaluateEgress(urlStr, urlStr, {
    sourceBoundary: "HOST_LOCAL",
  });
  if (!egressCheck.allowed) {
    throw new Error(egressCheck.reason || "Egress blocked by InformationFlowBoundary [FAIL-003]");
  }

  const domain = url.hostname.toLowerCase();
  if (options?.allowedDomains && options.allowedDomains.length > 0) {
    const isAllowed = options.allowedDomains.some(
      (d) => domain === d.toLowerCase() || domain.endsWith("." + d.toLowerCase()),
    );
    if (!isAllowed) {
      throw new Error(`Security Policy Violation: Domain '${domain}' is not in allowedDomains list.`);
    }
  }

  if (options?.managedPolicy && options.managedPolicy.egress.allowed_domains.tiers.some((tier) => tier.source.tier !== "project")) {
    const reachable = permitsEgressHost(options.managedPolicy, domain);
    if (!reachable.allowed) {
      throw new Error(reachable.message);
    }
  }
}

/** Returns the effective initial search backend host(s) for pre-dispatch policy checks. */
export function effectiveSearchBackendHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const searxUrl = (env.SEARXNG_URL || env.SEARX_URL || "").trim();
  if (searxUrl) {
    try {
      return [new URL(searxUrl).hostname.toLowerCase()];
    } catch {
      return [""];
    }
  }
  return ["api.duckduckgo.com", "html.duckduckgo.com"];
}

/**
 * Perform technical web search (Candidate #45, REQ-PRV-108, F-06).
 *
 * - Routes every request through `safeFetch` with SSRF/redirect/body-limit checks and
 *   validates both initial and post-redirect URLs against `allowedDomains` & managed policy.
 * - When `SEARXNG_URL` / `SEARX_URL` is configured, **fails closed** on backend error rather
 *   than silently leaking queries to public DuckDuckGo (unless explicitly opted in via
 *   `allowPublicFallback` / `NEXUS_SEARCH_ALLOW_PUBLIC_FALLBACK=1`, still policy-checked).
 */
export async function executeWebSearch(
  query: string,
  maxResults: number = 5,
  options: WebSearchOptions = {},
): Promise<{ success: boolean; results: SearchResult[]; error?: string }> {
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    return { success: false, results: [], error: "Empty query provided." };
  }

  // Disclosure gate: allow policy to disable outbound search
  if (process.env.NEXUS_DISABLE_WEB_SEARCH === "1") {
    return { success: false, results: [], error: "Web search is disabled by policy (NEXUS_DISABLE_WEB_SEARCH=1)." };
  }

  const fetcher = options.fetchFn ?? safeFetch;
  const searxUrl = (process.env.SEARXNG_URL || process.env.SEARX_URL || "").trim();
  const allowFallback = options.allowPublicFallback ?? (process.env.NEXUS_SEARCH_ALLOW_PUBLIC_FALLBACK === "1");

  // Disclose default or configured search destination on first use in this process
  if (!announcedSearchDestination) {
    announcedSearchDestination = true;
    const dest = searxUrl ? `${searxUrl} (SearXNG)` : "https://duckduckgo.com (DuckDuckGo)";
    console.error(`[nexus] Web search: sending query to ${dest} (default search provider; configure SEARXNG_URL for self-hosted search).`);
  }

  const validateHop = (hopUrl: URL) => assertSearchUrlPermitted(hopUrl, options);

  // 1. Self-hosted SearXNG when configured
  if (searxUrl) {
    let searxOrigin: string;
    let target: string;
    try {
      const parsedSearx = new URL(searxUrl);
      searxOrigin = parsedSearx.origin;
      target = `${searxUrl.replace(/\/+$/, "")}/search?q=${encodeURIComponent(cleanQuery)}&format=json`;
    } catch (err: any) {
      return {
        success: false,
        results: [],
        error: `Configured SEARXNG_URL is invalid (${err?.message ?? String(err)}); refusing to fall back to public search.`,
      };
    }

    let searxError = "";
    try {
      const res = await fetcher(target, {
        maxBytes: 2 * 1024 * 1024,
        maxRedirects: 3,
        timeoutMs: 10000,
        headers: { "User-Agent": "NexusCode/1.0" },
        // Permit the explicitly configured SearXNG origin on hop 0 only; redirects cannot jump to private/loopback IPs.
        hop0LocalOrigins: [searxOrigin],
        validateUrl: validateHop,
        ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
      });
      if (!res.ok) {
        searxError = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
      } else {
        const data = JSON.parse(res.text) as { results?: Array<{ title?: string; url?: string; content?: string }> };
        if (!data.results || !Array.isArray(data.results)) {
          searxError = "malformed response (missing results array)";
        } else {
          const results = data.results.slice(0, maxResults).map((r) => ({
            // SearXNG has no markup-free output contract: extract like the HTML path.
            title: (r.title && htmlToReadableText(r.title)) || "Untitled",
            url: stripUnsafeControlCharacters(r.url || ""),
            snippet: r.content ? htmlToReadableText(r.content) : "",
          }));
          if (results.length > 0) {
            return { success: true, results };
          }
          return { success: false, results: [], error: "No web results found." };
        }
      }
    } catch (err: any) {
      searxError = err?.message ?? String(err);
    }

    if (!allowFallback) {
      return {
        success: false,
        results: [],
        error: `Configured SearXNG backend failed (${searxError}); refusing to fall back to public DuckDuckGo (set NEXUS_SEARCH_ALLOW_PUBLIC_FALLBACK=1 to explicitly allow policy-checked public fallback).`,
      };
    }
  }

  // 2. DuckDuckGo Instant Answer API
  let policyFailure: string | undefined;
  try {
    const ddgApi = `https://api.duckduckgo.com/?q=${encodeURIComponent(cleanQuery)}&format=json&no_html=1&skip_disambig=1`;
    const res = await fetcher(ddgApi, {
      maxBytes: 2 * 1024 * 1024,
      maxRedirects: 3,
      timeoutMs: 10000,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; NexusCode/1.0)" },
      validateUrl: validateHop,
      ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
    });
    if (res.ok) {
      const data = JSON.parse(res.text) as {
        Heading?: string;
        AbstractText?: string;
        AbstractURL?: string;
        RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
      };

      const results: SearchResult[] = [];
      if (data.AbstractText && data.AbstractURL) {
        results.push({
          title: htmlToReadableText(data.Heading || cleanQuery),
          url: stripUnsafeControlCharacters(data.AbstractURL),
          snippet: htmlToReadableText(data.AbstractText),
        });
      }

      if (data.RelatedTopics && Array.isArray(data.RelatedTopics)) {
        for (const topic of data.RelatedTopics) {
          if (results.length >= maxResults) break;
          if (topic.Text && topic.FirstURL) {
            const text = htmlToReadableText(topic.Text);
            results.push({
              title: text.slice(0, 60),
              url: stripUnsafeControlCharacters(topic.FirstURL),
              snippet: text,
            });
          }
        }
      }

      if (results.length > 0) {
        return { success: true, results };
      }
    }
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (/Security Policy Violation|SSRF Guard|Egress|allowed_domains|Blocked/i.test(msg)) {
      policyFailure = msg;
    }
  }

  if (policyFailure) {
    return {
      success: false,
      results: [],
      error: `Web search blocked by egress policy: ${policyFailure}`,
    };
  }

  // 3. DuckDuckGo HTML Lite fallback (still via safeFetch + validateHop)
  try {
    const ddgHtml = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQuery)}`;
    const res = await fetcher(ddgHtml, {
      maxBytes: 2 * 1024 * 1024,
      maxRedirects: 3,
      timeoutMs: 10000,
      headers: {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0",
      },
      validateUrl: validateHop,
      ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
    });

    if (res.ok) {
      const html = res.text;
      const results: SearchResult[] = [];
      const resultBlocks = html.split('<div class="result results_links');

      for (let i = 1; i < resultBlocks.length && results.length < maxResults; i++) {
        const block = resultBlocks[i];
        const titleMatch = block.match(/<a[^>]+class="result__url"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i) ||
          block.match(/<a[^>]+class="result__snippet"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
        const snippetMatch = block.match(/<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/i);

        if (titleMatch) {
          const rawUrl = titleMatch[1];
          let url = rawUrl;
          const uddgMatch = rawUrl.match(/uddg=([^&]+)/);
          if (uddgMatch) {
            try {
              url = decodeURIComponent(uddgMatch[1]);
            } catch {}
          }
          url = stripUnsafeControlCharacters(url);

          const stripHtml = (s: string) => htmlToReadableText(s);
          const title = stripHtml(titleMatch[2] || "Result");
          const snippet = snippetMatch ? stripHtml(snippetMatch[1]) : "";

          results.push({ title, url, snippet });
        }
      }

      if (results.length > 0) {
        return { success: true, results };
      }
    }
  } catch (err: any) {
    return {
      success: false,
      results: [],
      error: `Web search failed: ${err?.message ?? String(err)}`,
    };
  }

  return {
    success: false,
    results: [],
    error: "No web results found.",
  };
}
