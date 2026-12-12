<!-- Provider catalog lane. Base: the current release branch named in AGENTS.md. -->
## Provider

- Provider id and label:
- Public API documentation (link):
- Base URL (HTTPS), or "operator-supplied" for account- or region-specific endpoints:
- Credential environment variable:
- Linked provider issue:

## Verification

- How the endpoint and model ids were verified, without committing any key:
- `cd cli && HOME=$(mktemp -d) node --import tsx --test test/providers_catalog.test.ts` result:
- Does the provider need a new or changed host pin in `cli/src/providers.pins.json`? (The maintainer makes pin changes.)

After release, someone runs the released `nexus` once to confirm the provider is listed, and records it here.

## Checklist

- [ ] I edited no maintainer-owned or generated file, and every lane my paths fall into is satisfied (see CONTRIBUTING.md).
- [ ] Every commit is signed off (`git commit -s`).
- [ ] I read the exact text of this PR and removed local paths, host names, user names, credentials, tokens and private context.
- [ ] Fixtures, examples and test data use invented names.

## AI assistance

Tool or agent used and what it produced, or "None". Do not paste transcripts, shell history or prompts.

<!-- Maintainer only: do not edit below this line. -->
## Second review (maintainer)

- Head commit reviewed:
- CodeRabbit review:
- Findings and disposition (fix commit or written reply for each, including findings in the review body):
- `@coderabbitai resolve` / `approve` used: no
