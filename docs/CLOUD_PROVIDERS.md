# Cloud inference providers

Nexus runs against the local appliance by default. Cloud providers are opt-in, selected explicitly by the operator,
and use their own credentials. Nothing in this document changes how the appliance is reached.

| Provider id | Protocol | Default base URL | Credential variable |
|---|---|---|---|
| `openrouter` | OpenAI Chat Completions (+ usage/cost reporting) | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| `openai` | OpenAI Responses (stateless, `store: false`) | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| `anthropic` | Anthropic Messages | `https://api.anthropic.com/v1` | `ANTHROPIC_API_KEY` |
| `compatible` | OpenAI Chat Completions, any service | none — must be configured | `NEXUS_COMPATIBLE_API_KEY` |
| `chatgpt` | OpenAI Responses via the ChatGPT Codex backend | `https://chatgpt.com/backend-api/codex` | sign-in only (**unofficial**) |
| `copilot` | Chat Completions (Responses for `gpt-5*`) | `https://api.githubcopilot.com` | sign-in only (**unofficial**) |

## Catalog providers (OpenAI-compatible, shipped as data)

`cli/src/providers.catalog.json` declares these in the same schema as `providers.json`; select one with
`--provider <id>` and give its key in the listed variable. `nexus providers` marks them `catalog`.

| Provider id | Base URL | Key variable |
|---|---|---|
| `mistral` | `https://api.mistral.ai/v1` | `MISTRAL_API_KEY` |
| `groq` | `https://api.groq.com/openai/v1` | `GROQ_API_KEY` |
| `togetherai` | `https://api.together.ai/v1` | `TOGETHER_API_KEY` |
| `deepseek` | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` |
| `xai` | `https://api.x.ai/v1` | `XAI_API_KEY` |
| `fireworks-ai` | `https://api.fireworks.ai/inference/v1` | `FIREWORKS_API_KEY` |
| `cerebras` | `https://api.cerebras.ai/v1` | `CEREBRAS_API_KEY` |
| `perplexity` | `https://api.perplexity.ai` | `PERPLEXITY_API_KEY` |
| `gemini` | `https://generativelanguage.googleapis.com/v1beta/openai` | `GEMINI_API_KEY` |
| `cloudflare-workers-ai` | yours: `https://api.cloudflare.com/client/v4/accounts/<account id>/ai/v1` | `CLOUDFLARE_API_KEY` |
| `azure-openai` | yours: `https://<resource>.openai.azure.com/openai/deployments/<deployment>` (sends `api-key`, `api-version=2024-10-21`) | `AZURE_OPENAI_API_KEY` |
| `bedrock-openai` | yours: `https://bedrock-runtime.<region>.amazonaws.com/openai/v1` (bearer API key) | `AWS_BEARER_TOKEN_BEDROCK` |

Providers marked "yours" depend on an account, resource or region: set `NEXUS_<ID>_BASE_URL` (the id in upper case, `-` as
`_`, for example `NEXUS_AZURE_OPENAI_BASE_URL`) or pass `--base-url`. A definition of the same id in your own
`providers.json` replaces the catalog entry. Each entry has a recorded-fixture test (text, tool call, reasoning,
truncation, error) against a local mock; none was exercised against the live service.

## Finding a server on your network (`nexus connect`)

`nexus connect` without a provider, and the first start of a session with nothing configured, look for a model server for
at most half a second: first a gateway that announces itself on the local network (mDNS service `_nexus-llm._tcp`), then
llama.cpp on port 8080 and Ollama on port 11434 of this computer. A provider or endpoint set in the environment, for
example with `NEXUS_BASE_URL` or `OPENAI_BASE_URL`, turns both searches off. A saved provider, or `NEXUS_NO_AUTODETECT=1`,
turns off only the one at the first start: `nexus connect` still looks, and asks before it changes the saved provider.
The half second is for that search alone. Each request for the description of a gateway that was found may take three
seconds more. A self-signed certificate means two such requests: Nexus reads the certificate, for at most a second and a
half, and asks you about it in between. When no gateway was set up, the first start also asks the usual local servers, LM
Studio on port 1234 and vLLM on port 8000 among them, for a quarter of a second.

- **You are asked first.** Any device on a network can announce itself, so a server that was found is used only after a
  yes. The question names the server, its address and its model, and says so when the connection is not encrypted. At the first
  start, a server on this computer that has no manifest is offered in the usual list instead.
- **Self-signed certificates.** For an address on the local network, Nexus shows the certificate's SHA-256 fingerprint and
  asks whether to trust it. The answer is kept in `~/.config/nexus/known_hosts.json` (mode 0600), and only that
  certificate is accepted from then on. Compare the fingerprint with the one on the server. If the server gets a new
  certificate, or the entry has no readable fingerprint, Nexus refuses the connection until you remove the entry from that
  file. An expired certificate, or one of a public address, is never offered for trust.
- **What the server decides.** A gateway describes itself in `/.well-known/nexus-provider.json`: name, models, limits and
  timeouts. Its address has to be on the server that sent it, and it cannot take the id of a provider in the tables above. The
  variable it names for its key has to start with `HOMELAB_` and end with `_API_KEY`.
- **Where its settings apply.** Limits, timeouts and the fast model belong to that gateway. A planner, coder or role on
  another address does not get them, and neither does a session that moves to another provider. The fast model has its own
  limits, and serves the search, memory and shell summary roles unless you route them yourself.
- **Changes.** At the start of a session Nexus reads the description again and takes over models, limits and timeouts. A
  new id or address needs `nexus connect`, which asks before a saved address or key goes to another server. When
  the description cannot be read, Nexus says why and keeps the saved settings.

The result is saved in `config.json` (`provider`) and `providers.json`; other settings in these files are kept.

## Your own providers (`~/.config/nexus/providers.json`)

Any service that speaks one of the supported wire protocols can be declared without code. The file is read only from the
operator's home directory; a `providers.json` in a project is never consulted. An invalid file is reported by
`nexus doctor` (`config.valid`) and no provider is registered from it. Built-in ids cannot be redefined. Every error
names the field (for example `providers.azure-openai.authHeader`).

```json
{
  "providers": {
    "azure-openai": {
      "label": "Azure OpenAI",
      "protocol": "openai-chat",
      "baseUrl": "https://{resource}.openai.azure.com/openai/deployments/{deployment}",
      "variables": { "resource": "acme", "deployment": "gpt-4o" },
      "query": { "api-version": "2024-10-21" },
      "auth": "header",
      "authHeader": "api-key",
      "credentialEnv": "AZURE_OPENAI_API_KEY"
    }
  }
}
```

| Field | Meaning |
|---|---|
| id (the key) | 1-32 characters of `a-z`, `0-9`, `-`, starting with a letter. Its base-URL override setting is `NEXUS_<ID>_BASE_URL` with `-` as `_`. |
| `label` | Short display name. |
| `protocol` | `openai-chat` (default), `openai-responses`, `anthropic-messages`, `gemini-generate-content` or `bedrock-converse`. |
| `baseUrl` | Optional (when omitted the operator supplies it through `NEXUS_<ID>_BASE_URL` or `--base-url`). Absolute URL; `{name}` placeholders are filled from `variables` (letters, digits, `.`, `_`, `-` only, so a value cannot change the host or path structure). `https` is required unless the destination is local (loopback, private network, or listed in `NEXUS_LOCAL_ORIGINS`). No credentials, fragment or other scheme. |
| `allowHttp` | `true` allows `http` for this provider's own `baseUrl` when it is on this computer or the local network, such as a `.local` name. `nexus connect` sets it for an unencrypted address you accepted. |
| `query` | Fixed query parameters added to every request URL. |
| `headers` | Extra static headers. `Host`, framing headers, cookies, forwarding headers and credential headers are refused; values may not contain line breaks. |
| `auth` | `bearer` (default), `x-api-key`, `header` (with `authHeader`, the header that carries the key) or `none`. |
| `credentialEnv` | Environment variable holding the key; required unless `auth` is `none`. The key is sent only to this provider's own origin. |
| `streamOnly`, `omitParams`, `usage` | Backend quirks: streamed requests only, parameters it rejects, how usage is reported. |

A declared provider is a cloud destination for disclosure purposes, like every named provider. `nexus providers` lists it
with a `providers.json` marker; `nexus doctor` (`config.providers_file`) warns when a declared provider has no credential.

## Choosing a model and connecting providers in the live view

- `/model` opens the picker: **Recent**, then the appliance and each connected provider with its models (the current
  one marked ●) and where its credential comes from; providers not yet connected show **+ Connect …**. Type to
  filter by provider or model, ↑↓ to move, Enter to switch. The switch applies to every role and the next turn.
- **ctrl+p** in the picker (or `/connect`) opens **Connect a provider**: ✓/○ status per provider, then its methods:
  - **API key** — paste or type it (shown as •••• only); Nexus lists the provider's models with it and saves it only
    if that works.
  - **Sign in with OpenRouter** — OpenRouter's official PKCE flow for apps; it issues a user API key.
  - **Sign in with ChatGPT (unofficial)** — the Codex CLI's browser sign-in, for ChatGPT Plus/Pro plans.
  - **Sign in with GitHub (unofficial)** — the VS Code Copilot device-code sign-in, for Copilot subscriptions.
  After connecting, the picker reopens on that provider's models. **ctrl+d** removes Nexus's saved credential.
- Without the live view: `/model` lists everything as text, `/model <provider> <model>` switches
  (`/model appliance qwen2.5-coder` returns to the appliance), `nexus connect <provider> [--method <id>]` (key typed
  hidden or piped on stdin) and `nexus disconnect <provider>`.

**Unofficial sign-ins** reuse another vendor's OAuth client identity (Codex CLI, VS Code Copilot), as opencode and
crush do. OpenAI and GitHub do not offer these to third-party apps; their terms may not permit it. They are labelled
in the UI and were included at the operator's explicit request.

## Where credentials come from

In order: the provider's environment variable → Nexus's store `~/.config/nexus/credentials.json` (mode 0600,
written atomically) → a connection already registered in another client, read in place:

| Client | File | Used for |
|---|---|---|
| Codex CLI | `~/.codex/auth.json` | `chatgpt` |
| opencode | `~/.local/share/opencode/auth.json` | API keys (`openrouter`, `openai`, `anthropic`), `openai` OAuth → `chatgpt`, `github-copilot` → `copilot` |
| crush | `~/.local/share/crush/crush.json` | `providers.*.api_key` (not `$VAR` references), OAuth tokens |
| GitHub Copilot plugins | `~/.config/github-copilot/apps.json`, `hosts.json` | `copilot` (GitHub token) |

Nexus never writes those files and never refreshes another client's OAuth token (refresh tokens rotate, so doing so
would sign that client out). An expired token is re-read on each request; if it is still expired, Nexus asks you to
use that client once or sign in from Nexus. A Copilot GitHub token from a plugin is exchanged for a short-lived
Copilot token in memory (nothing rotates). Nexus-owned sign-ins are refreshed before expiry, and once more after a 401.

## Setup

1. Prefer `nexus connect <provider>` to enter a provider key. Nexus stores saved API keys in macOS Keychain or Linux
   libsecret when available. If the OS keychain is unavailable, Nexus uses the protected `config.env` fallback described
   below. A legacy key in `config.env` migrates to the keychain the next time Nexus reads it when the OS keychain is
   available; Nexus removes its plaintext assignment after the migration succeeds.
   You can also supply a provider key through the operator's shell environment; that is an explicit environment-based
   credential and is not copied into the OS keychain.
2. Select a provider and model, per run or as your default:

   ```bash
   nexus run --provider anthropic --model claude-sonnet-4-5 "..."
   # or in ~/.config/nexus/config.env for non-secret operator settings
   NEXUS_PROVIDER=openrouter
   NEXUS_MODEL=anthropic/claude-sonnet-4.5
   ```

   Model ids are passed verbatim (slashes and `:free`-style suffixes are fine). There is no auto-detected cloud
   model: an unset model is a configuration error.
3. Check it: `nexus providers` shows each provider, whether its credential is set (never its value), each role's
   destination and the authorized cloud destinations. `nexus providers verify --provider <id> --model <m>` performs a
   live check — a streamed completion and a tool round trip — sending no workspace content.

Roles: `--planner-provider/--planner-model` and `--coder-provider/--coder-model` (or `PLANNER_LLM_PROVIDER`,
`CODER_LLM_PROVIDER`) bind a role to a provider. A role without its own provider uses its own `--*-endpoint` if
given, else the main connection. Subagents, the LLM compaction summary and scheduled work units inherit the main
connection unless an operation spec resource names `"providerId"`. Embeddings are never sent to a cloud provider
(search falls back to lexical).

Other settings: `--base-url` / `NEXUS_<ID>_BASE_URL` (override, e.g. a regional endpoint; required for
`compatible`), `NEXUS_COMPATIBLE_AUTH=none` (declare an auth-less compatible service), `NEXUS_REASONING_EFFORT`
(OpenAI reasoning effort), `NEXUS_ANTHROPIC_THINKING_BUDGET` (Anthropic extended thinking, ≥ 1024),
`--context-limit` (cloud models keep the conservative 65536 default unless you set the real window).

## Authority and disclosure

- Only the operator selects a cloud destination: command-line flags, the operator's own environment, or
  `~/.config/nexus/config.env`. A project `.env` cannot set `NEXUS_PROVIDER`, `*_LLM_PROVIDER` or a provider base URL
  (it is ignored with a warning). A cloud endpoint that only a project `.env` chose is refused before anything is sent.
- Workspace `.env` isolation: project `.env` files are parsed into an isolated effective configuration layer and
  are never written into `process.env`. Only allowlisted keys (`LOCAL_LLM_ENDPOINT`, `LOCAL_LLM_MODEL`,
  `LOCAL_LLM_TASK_CLASS`, `NEXUS_CONTEXT_LIMIT`, and `NEXUS_PROJECT_*`) are accepted from project `.env`. All other
  keys—including provider credentials, `NODE_TLS_REJECT_UNAUTHORIZED`, `HTTPS_PROXY`, `HOME`, timeouts, recovery
  policies, and fallback endpoints—are ignored.
- **Locality classification (REQ-SEC-111)**: Nexus distinguishes local appliances from external/cloud destinations
  strictly from parsed IP literals and CIDR blocks:
  - IP literals are classified by CIDR: loopback (`127.0.0.0/8`, `::1`), RFC-1918 private subnets (`10.0.0.0/8`,
    `172.16.0.0/12`, `192.168.0.0/16`), Carrier-grade NAT (`100.64.0.0/10`), link-local (`169.254.0.0/16`, `fe80::/10`),
    and IPv6 Unique Local Addresses (`fc00::/7`). IPv4-mapped IPv6 addresses (`::ffff:...`) are unwrapped and checked
    against the same CIDRs.
  - Hostnames are treated as external destinations unless the host is `localhost`, matches the operator's configured
    endpoint, or is explicitly listed in `NEXUS_LOCAL_ORIGINS`.
  - DNS resolution is explicitly never used to grant local status to hostnames, preventing DNS-rebinding attacks where an
    external domain resolves to a private IP to bypass disclosure.
  - **`NEXUS_LOCAL_ORIGINS`**: Operators with LAN or Tailscale inference servers (e.g. `gpubox:8000`, `lan-llm.home`) can
    declare them local by setting `NEXUS_LOCAL_ORIGINS="gpubox:8000,lan-llm.home"` in their environment or in
    `~/.config/nexus/config.env`. This setting is operator-only; project `.env` cannot set it.
  - The first outbound request and `nexus doctor` report the classification reason code:
    - `loopback_ip`: Loopback address (`127.0.0.0/8`, `::1`).
    - `private_ip`: RFC-1918 private IPv4 or IPv4-mapped equivalent.
    - `cgnat_ip`: CGNAT address (`100.64.0.0/10`).
    - `ula_ip`: IPv6 Unique Local Address (`fc00::/7`).
    - `operator_local_origin`: Origin/host explicitly listed in `NEXUS_LOCAL_ORIGINS`.
    - `operator_endpoint`: Host matches the operator-configured local appliance endpoint.
    - `hostname_external`: Hostname not declared local by the operator (requires disclosure).
- The first request to each cloud origin prints a notice that task content (prompts, tool results, file excerpts) is
  sent there, along with the classification reason. Secret tokenization (`InformationFlowBoundary`) still applies to every
  outbound request.
- Local-to-cloud fallback is off: a fallback endpoint that is a cloud destination is skipped unless its origin is in
  `NEXUS_CLOUD_DISCLOSURE_ORIGINS`. Provider connections never use the appliance fallback list.
- `NEXUS_CLOUD_ROUTED_ORIGINS` marks local-looking origins that forward to a cloud service; they are then treated as
  cloud destinations (authorization required).

## Credentials

Each provider's key is bound to its connection's origin. A provider connection never receives the appliance gateway
token, `LOCAL_LLM_API_KEY`, or another provider's key, and the appliance never receives a cloud key. Provider requests
refuse redirects so a key cannot follow a server to another origin. Keys are never persisted in sessions, task state
or receipts; provider error bodies are bounded and redacted.

When you save a provider API key with `nexus connect`, Nexus uses macOS Keychain or Linux libsecret when its OS service
is available. If the service is unavailable (for example, libsecret has no user D-Bus session), Nexus stores the key in
`~/.config/nexus/config.env`. A legacy API key entered there is migrated to the OS keychain on its next read when the
service is available; Nexus removes the plaintext assignment after a successful migration. Until then, and whenever
the service is unavailable or explicitly disabled, the fallback key is plaintext in the protected file. Use
`nexus connect` to avoid writing a new key there when the keychain is available. Nexus creates missing config
directories with mode `0700` and stores the file with mode `0600`; existing directories are accepted only when they are
not group/world writable. Set `NEXUS_DISABLE_KEYCHAIN=1` to opt out of OS keychain use and use that protected-file
fallback. A keychain write error while the service is available fails instead of silently storing the key in plaintext.

With a locked keychain, a key in `config.env` is used only when it is known to be the current one. If the keychain
refuses to take the key, Nexus keeps using the copy in the file and prints a notice. If the keychain cannot be read and
may hold a newer key, Nexus sends no key and says why. Unlock the keychain, or set `NEXUS_DISABLE_KEYCHAIN=1` to use the copy in `config.env`.

Removing a key while the OS
keychain is unavailable removes any Nexus file fallback and reports that a keychain copy could not be ruled out; retry
the removal when the keychain service is available.

## Failures and recovery

Provider failures are typed: `AUTH_FAILURE` (401/403), `QUOTA_EXHAUSTED` (402, `insufficient_quota`, billing),
`RATE_LIMITED` (429, honours `Retry-After`), `OVERLOADED` (529/503, overloaded error events), `CAPACITY_REJECTED`
(context too long), `REQUEST_REJECTED`, transport timeouts/interruptions. Temporary conditions are waited out by the
existing bounded recovery loop for the same target; auth, quota and request errors stop the turn. A response is used
only when the provider's terminal event arrives: an incomplete stream, `max_tokens` truncation or an error frame
discards the partial output and no tool call from it runs. A refusal or provider filter also fails the request (its text is shown with the
error); once a stream has stated a refusal, a later error frame or dropped connection does not turn it into a retry. Gemini text that arrives together with its refusal is not streamed (text already streamed before a refusal stays on screen). A Gemini reply with no finish reason counts as incomplete, streamed or not (only an affirmative completion reason completes a reply: a non-streamed Anthropic or Bedrock reply without a stop reason, or a stop reason Nexus does not know, is incomplete too). Explicit selections are strict — there is no automatic
switch to another provider or model, including after a refusal.

## Usage, cost and limits

Every provider request (main, planner/coder, subagent, compaction, verification) records a receipt in
`<workspace>/.nexus/inference_receipts.jsonl`: role, provider, selected and effective model, origin, protocol,
outcome, provider request id, reported usage, and cost confidence. Cost is recorded only when the provider reports it
(OpenRouter); otherwise it is `unknown` — never estimated. `/tokens` and `nexus run` show a cloud usage summary;
`run -j` adds `cloudUsage`.

Process-wide limits, shared by all roles and subagents and enforced before each provider-connection request (a plain
`--endpoint` that happens to be a cloud host is disclosure-gated but neither metered nor limited):
`NEXUS_CLOUD_MAX_REQUESTS`, `NEXUS_CLOUD_MAX_TOKENS` (reported tokens plus in-flight reservations),
`NEXUS_CLOUD_MAX_COST_USD` (only for providers that report cost; with any other provider the request is refused
rather than guessed). If an earlier cloud request that may have been billed has no known cost (the provider reported usage
without a cost, or the request was interrupted, timed out or failed after the provider could have started it), the next cloud
request is refused with `NEXUS_CLOUD_MAX_COST_USD cannot be enforced: N earlier cloud request(s) have no known cost; restart the
process or remove NEXUS_CLOUD_MAX_COST_USD, or use NEXUS_CLOUD_MAX_TOKENS`; the message gives only the limit name and a count, and the
refusal reserves nothing. A reported cost of zero is a known cost; a negative or non-finite cost is treated as unknown. Requests that
demonstrably did not run add no unknown cost and no uncertainty: HTTP 4xx and 429 answers (including 408, which the client types as not executed), 503 and
connection failures before any byte was sent. They are still requests that were sent, so they count in `requests` and toward the request limits. Aborted requests, 5xx answers, timeouts and failures after response bytes also count toward unknown cost.
Local calls and requests refused before sending are not counted at all. The global cap never substitutes a price from the models snapshot. These are budgets, not a
guarantee of the provider's invoice.

Each request sent counts toward the request limits, including a resend after a rejected parameter, a refreshed sign-in or
an empty stream, even when a later attempt is refused. A receipt covering more than one send, or a send followed by a
refusal, records the number as `executions`. When an empty stream is followed by a successful re-request, the receipt adds the
usage of both sends (a cost is shown only if both reported one), while the answer's own usage alone sizes the context.
The re-request is admitted on top of the first send: the tokens and cost the first send reported (its admitted estimate when it reported none, and an unknown cost as one a cost cap cannot enforce) stay committed beside the new estimate, for this request and for concurrent ones. A receipt that may include a send with nothing reported is never priced from its partial tokens for a per-provider cost cap.

Token limits count the input the provider charged, once per protocol. Anthropic and Bedrock report input apart from cache reads
and cache writes, so base input, cache reads and cache writes are all counted (writes count even when no reads were reported);
protocols whose input already includes cached tokens (`openai-chat`, `openai-responses`, `gemini-generate-content`) are counted once. A negative or non-finite provider count is treated as 0 so it can never lower a total. For example,
100 base + 300 read + 100 written + 10 output is 510 tokens, and so is an inclusive report of 500 input + 10 output. The same
charged input is used by the process-wide and per-provider limits, with receipts on or off (`NEXUS_RECEIPTS=0`), and it is the
`input` figure in the usage summary and `cloudUsage`.

Prompt caching is opt-in: with `NEXUS_PROMPT_CACHE=1`, the built-in Anthropic provider (the only one that declares `promptCache: "anthropic"`) sends `cache_control` breakpoints on the system prompt and the pinned ledger. It has not been verified against the live API and Anthropic ignores a prefix below its minimum cacheable length, so a short prompt shows no cache hits. Other protocols cache automatically on the provider side (OpenAI, Gemini) or need provider-specific markers not implemented here (Bedrock `cachePoint`). The usage summary reports `cached N of M input tokens (P%)` whenever a provider reported cache counts.

Per-provider limits (`NEXUS_CLOUD_LIMITS`) are a JSON object keyed by provider id, applied on top of the process-wide limits:
`NEXUS_CLOUD_LIMITS='{"openrouter":{"maxCostUsd":5,"maxTokens":2000000},"groq":{"maxRequests":200}}'`. Keys per provider are
`maxRequests`, `maxTokens` and `maxCostUsd`; each counts only that provider's requests. A provider that reports no cost is priced
from the models snapshot (price per million tokens for the model that ran); the refusal says how many requests were estimated.
When neither the provider nor the snapshot gives a price (or an earlier request of that provider had none), `maxCostUsd` is
refused as unenforceable rather than ignored; `maxTokens` still works. A value that does not parse refuses every cloud request
with the reason, so a mistyped limit never silently disappears.

## Troubleshooting

| Message | Meaning |
|---|---|
| `No credential for provider 'x': set X_API_KEY` | The provider's own key is missing; nothing was sent. |
| `Refusing to send task content to ...: cloud destination the operator has not authorized` | Selected by a project `.env`, a fallback, or a cloud-routed origin: select it explicitly or list it in `NEXUS_CLOUD_DISCLOSURE_ORIGINS`. |
| `Notice: cloud inference destination ... (hostname_external)` | Hostname is not loopback, private IP, or configured endpoint. If it is a LAN/Tailscale server, set `NEXUS_LOCAL_ORIGINS` in your environment or `~/.config/nexus/config.env`. |
| `Notice: ignoring project .env key '...'` | Key is not on the project allowlist. Move credentials, proxies, or operator flags to `~/.config/nexus/config.env`. |
| `Cloud spending limit: ...` | A `NEXUS_CLOUD_MAX_*` limit was reached. |
| `reasoning state owned by another provider/model ... not replayed` | History came from another model; its opaque reasoning is dropped, text and tool calls kept. |
| `Provider 'x' needs an explicit model` | Pass `--model` or set `NEXUS_MODEL`. |

## Amazon Bedrock (native Converse, SigV4)

Declare a provider in `~/.config/nexus/providers.json` with `"protocol": "bedrock-converse"` and `"auth": "sigv4"`; no
`credentialEnv` is needed:

```json
{ "providers": { "bedrock": { "label": "Amazon Bedrock", "protocol": "bedrock-converse", "auth": "sigv4",
  "baseUrl": "https://bedrock-runtime.us-east-1.amazonaws.com" } } }
```

Use the Bedrock model id (or inference-profile id) as the model. Requests go to `/model/<id>/converse` or
`/converse-stream` and are signed with AWS Signature Version 4, implemented on `node:crypto` (no AWS SDK). Streamed
responses use the AWS event-stream framing; every frame's checksums are verified, and a stream that ends before
`messageStop` is incomplete (no tool call from it runs). `toolUse` and `toolResult` map to Nexus tool calls and results;
`reasoningContent` is kept as opaque state replayed only to the same provider and model.

Credentials are read, never written, in this order: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and optional
`AWS_SESSION_TOKEN`; then the profile named by `AWS_PROFILE` (default `default`) in `AWS_SHARED_CREDENTIALS_FILE`
(default `~/.aws/credentials`), then in `AWS_CONFIG_FILE` (default `~/.aws/config`). The region comes from the
`bedrock-runtime.<region>.amazonaws.com` host, else `AWS_REGION`, `AWS_DEFAULT_REGION` or the profile's `region`.
Credential values are never printed, logged or put in error messages. Not supported: SSO, assume-role,
`credential_process`, instance or container metadata, and Bedrock API keys; use the OpenAI-compatible `bedrock-openai`
catalog entry for the last. Verified against recorded fixtures and the published SigV4 test vectors only; no live call.

## Google Vertex AI (Gemini protocol, application default credentials)

Declare a provider in `~/.config/nexus/providers.json` with `"protocol": "gemini-generate-content"` and
`"auth": "gcp-adc"`; no `credentialEnv` and no `baseUrl` are needed:

```json
{ "providers": { "vertex": { "label": "Vertex AI", "protocol": "gemini-generate-content", "auth": "gcp-adc" } } }
```

Set `GOOGLE_CLOUD_LOCATION` (for example `us-central1`, or `global`) and `GOOGLE_CLOUD_PROJECT` (else the key file's
`project_id` is used). The default base URL is `https://<location>-aiplatform.googleapis.com` (`global` uses
`https://aiplatform.googleapis.com`); `--base-url` or `NEXUS_<ID>_BASE_URL` (for example `NEXUS_VERTEX_BASE_URL`) overrides the host only. Requests go to
`/v1/projects/<project>/locations/<location>/publishers/google/models/<model>:generateContent` or
`:streamGenerateContent?alt=sse`. Location must match `^[a-z0-9-]+$` and project `^[a-z][a-z0-9-]{4,28}[a-z0-9]$`, so
neither can change the host or path. The request and response mapping is the Gemini one (see above).

Authentication, in this order: `GOOGLE_APPLICATION_CREDENTIALS` naming a service-account JSON key file (an RS256 JWT
assertion, scope `https://www.googleapis.com/auth/cloud-platform`, signed with `node:crypto` and exchanged at
`https://oauth2.googleapis.com/token`); otherwise the output of `gcloud auth print-access-token`, run without a shell
and killed after 15 s. Tokens are cached and refreshed one minute before expiry; concurrent requests share one refresh;
a gcloud token, whose expiry is unknown, is trusted for 30 minutes. A key file that is set but unreadable is an error,
never a silent fall back to gcloud. The private key, the assertion and the tokens are never printed, logged or put in an
error message; errors name only the variable, the file or Google's error code. Not supported: authorized-user ADC files,
workload identity federation, the metadata server, and Anthropic models on Vertex. Verified against fixtures and a local
mock only; no live call.

## Shared operation capacity

Concurrent Nexus operations share a host-local admission limit for each canonical provider, endpoint, model or serving
pool, and account identity. The default is one active work unit per identity. To raise that limit, set
`NEXUS_MAX_SHARED_RESOURCE_UNITS` in the operator's `~/.config/nexus/config.env` or the operator process environment to
an integer from 1 to 64. This is a limit per resource identity, not a total cap across providers or the whole host; set
it only as high as the provider or local inference service can safely handle. A resource limit in a workspace operation
spec may lower the operator limit, but cannot raise it. This coordinates Nexus processes on one host and does not cap
provider-side work that continues after a connection is lost. Nexus retains at most 1,024 distinct resource identities
for admission; once that bound is reached, new identities are refused while existing ones remain available. Only reset
the admission state after confirming that no operation is active.

For an additional host-wide cap across all provider identities, set `NEXUS_MAX_SHARED_OPERATION_UNITS` to an integer
from 1 to 64. The default is four active durable-operation work units across Nexus processes sharing the same operator
state directory. This limit is independent of the provider-identity limit above; both must admit a unit before it
starts. If either limit is full, the operation waits and retries. Changing the configured capacity while a lease is
active fails closed until the current leases are released. Operations already running in an older Nexus process do not
hold this new aggregate lease and are not counted until that process exits; the cap applies to work admitted by
versions implementing this setting.

## Limitations

- Implemented: OpenRouter, OpenAI (Responses), Anthropic (Messages), generic OpenAI-compatible, ChatGPT plan and
  GitHub Copilot (unofficial sign-ins), plus any bearer-, `x-api-key`- or custom-header-authenticated service
  declared in `providers.json` (Azure OpenAI and other OpenAI-compatible endpoints), and Amazon Bedrock over the native
  Converse protocol and Google Vertex AI over the Gemini protocol (see below). Not implemented: Anthropic Claude Pro/Max sign-in, GitHub Enterprise Copilot.
- The ChatGPT Codex backend and Copilot request formats follow crush's implementation and are verified against mocks
  only; they can change without notice.
- No cross-provider model-fallback chain; recovery stays on the selected target.
- Model catalog lists are cached per provider in `~/.cache/nexus/models` and used as fallback when offline; no embedded per-model pricing metadata: set `--context-limit` for large windows.
- Provider-hosted tools (web search, code execution) are not enabled; all tools run through Nexus authorization.
- Opaque reasoning state is replayed only to the exact provider+model that produced it and only if unaltered;
  persistence redaction can alter it, in which case it is dropped (not forwarded) after a restore.

## models.dev snapshot

`cli/src/providers.generated.json` is a dated, schema-validated snapshot of [models.dev](https://github.com/sst/models.dev)
(MIT), with the source commit sha in its header: per provider the id, display name, credential variable names, base URL
template (`${VAR}` kept verbatim), and wire-protocol class (`openai-chat`, `openai-responses`, `anthropic-messages`, or
`native:<npm package>`); per model the context, output and input limits, tool-call support, accepted `tool_choice`
modes, reasoning effort levels, and input/output price per million tokens. Only chat models that support tool calls
are kept; deprecated, alpha and websocket-only entries are dropped. `cli/src/core/models_snapshot.ts` reads it lazily
on first lookup (`snapshotDate`, `snapshotProvider`, `snapshotModel`, `resolveContext`, `acceptsToolChoice`, which
answers `"unknown"` when the snapshot has no data). `npm run build` copies the JSON into `dist`, so the release
tarball carries it.

Validation, in the generator (a violation aborts) and again in the loader (the entry is dropped):
- credential variable names must match `^[A-Z0-9][A-Z0-9_]{1,63}$`; `AWS_*`, `GOOGLE_APPLICATION_CREDENTIALS`, `*_SSH*`
  and `GITHUB_TOKEN` are refused except for amazon-bedrock, google-vertex(-anthropic) and github-copilot;
- a base URL is https (http only for localhost, 127.0.0.1, ::1), has no user or password, and its `${VAR}` names must be
  among that provider's own env names;
- well-known providers are host-pinned in `cli/src/providers.pins.json` (host suffixes, source link, and a curated
  default base URL for groq, mistral, xai, cerebras, deepinfra and togetherai); a refresh that moves a pinned provider
  off its suffix fails.

Base URL semantics: `hostFromEnv: true` means the host (or the whole URL) comes from an env variable (neon, databricks,
snowflake-cortex), so PR-2 and PR-5 must validate it after substitution. An absent `baseUrl` means unresolvable from
the snapshot: a native protocol, or `needsBaseUrl: true` (perplexity), which the operator must supply.

Nothing is fetched at runtime or in CI. The one exception is the operator's explicit `nexus models refresh`, which
fetches `https://models.dev/api.json` (no redirects, 30 MiB and 30 s limits), validates every provider with the rules
above, and writes `~/.cache/nexus/models-snapshot.json` (mode 600). The cache exists only after the operator ran
refresh. When present it overrides the bundled snapshot per provider; a refreshed model keeps the bundled model's
tool-choice modes (`api.json` carries none), and a failed refresh changes nothing. An unreadable cache is ignored.
`nexus providers` shows whether the bundled snapshot or a cache is in use, with its date. To regenerate the bundled file, fetch the data by hand, then run the offline generator:

```bash
curl -fsS https://models.dev/api.json -o /tmp/api.json
git clone --depth 1 https://github.com/sst/models.dev /tmp/models.dev   # optional: supplies tool_choice modes
node scripts/gen_models_snapshot.mjs /tmp/api.json --date YYYY-MM-DD --commit <sha> --tools-from /tmp/models.dev
```

`api.json` has no tool-choice data, so `--tools-from` reads it as text from the clone's TOML files; without it the
`toolChoice` field is absent and lookups answer `"unknown"`. Unknown flags, a missing value or a malformed `--commit`
exit 2. The output is deterministic. A check that the committed file equals the generator's output cannot run offline
without `api.json`; CI validates the committed file's schema and pins instead.
