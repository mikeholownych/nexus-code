import { isIP } from "node:net";
import { domainToASCII } from "node:url";

/** Registry and source hosts available through the default sandbox proxy policy. */
export const DEFAULT_SANDBOX_NETWORK_HOSTS = Object.freeze([
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "github.com",
  "raw.githubusercontent.com",
] as const);

const MAX_CONFIGURED_HOSTS = 256;

export interface SandboxNetworkAllowlist {
  readonly exactHosts: readonly string[];
  /** DNS suffixes without the leading dot; each matches one or more whole labels. */
  readonly wildcardSuffixes: readonly string[];
}

/**
 * Parse operator additions onto the fixed default set. Configured entries are DNS names, not URLs, authorities,
 * IP literals or shell patterns. A wildcard must be explicit (`*.example.org`) and never matches its apex.
 */
export function parseSandboxNetworkAllowlist(configured: unknown = []): SandboxNetworkAllowlist {
  if (!Array.isArray(configured) || configured.some((entry) => typeof entry !== "string")) {
    throw new Error("Nexus sandbox network allowlist must be a list of host strings.");
  }
  if (configured.length > MAX_CONFIGURED_HOSTS) {
    throw new Error(`Nexus sandbox network allowlist may contain at most ${MAX_CONFIGURED_HOSTS} entries.`);
  }

  const exactHosts = new Set<string>(DEFAULT_SANDBOX_NETWORK_HOSTS);
  const wildcardSuffixes = new Set<string>();
  for (const [index, entry] of (configured as string[]).entries()) {
    const wildcard = entry.startsWith("*.");
    const candidate = wildcard ? entry.slice(2) : entry;
    const normalized = normalizeSandboxNetworkHost(candidate);
    if (!normalized) throw new Error(`Invalid sandbox network allowlist entry ${index + 1}.`);
    if (wildcard) wildcardSuffixes.add(normalized);
    else exactHosts.add(normalized);
  }

  return Object.freeze({
    exactHosts: Object.freeze([...exactHosts]),
    wildcardSuffixes: Object.freeze([...wildcardSuffixes]),
  });
}

/** Match a DNS hostname against the policy. Invalid authorities and IP literals always fail closed. */
export function isSandboxNetworkHostAllowed(hostname: string, policy: SandboxNetworkAllowlist): boolean {
  const normalized = normalizeSandboxNetworkHost(hostname);
  if (!normalized) return false;
  if (policy.exactHosts.includes(normalized)) return true;
  return policy.wildcardSuffixes.some((suffix) => normalized.endsWith(`.${suffix}`));
}

function normalizeSandboxNetworkHost(host: string): string | undefined {
  if (!host || host !== host.trim() || host.includes("*") || host.includes("%") || /[\s/:?#@\\]/u.test(host)) return undefined;
  const withoutTrailingDot = host.endsWith(".") ? host.slice(0, -1) : host;
  if (!withoutTrailingDot || withoutTrailingDot.endsWith(".")) return undefined;

  const ascii = domainToASCII(withoutTrailingDot).toLowerCase();
  if (!ascii || ascii.length > 253 || isIP(ascii)) return undefined;
  // WHATWG URL parsing recognizes legacy numeric IPv4 spellings (for example 127.1 and 0x7f.1)
  // that `net.isIP` does not. Reject these too so host matching cannot grant an IP literal by disguise.
  try {
    if (isIP(new URL(`https://${ascii}`).hostname)) return undefined;
  } catch {
    return undefined;
  }
  const labels = ascii.split(".");
  if (labels.some((label) =>
    label.length === 0 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
  )) return undefined;
  return ascii;
}
