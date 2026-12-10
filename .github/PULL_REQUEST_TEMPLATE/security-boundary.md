<!-- Security-boundary lane. An accepted proposal is required first. Base: the current release branch named in AGENTS.md. -->
## Accepted proposal

Link:

## Threat statement

What an attacker controls, what this change permits or forbids, and what happens when an input is hostile, malformed or missing.

## Failure behavior

How the change fails when a dependency, file, process or network call is unavailable. State whether it fails closed.

## Validation

Exact commands, results and the commit they ran on, including hostile-input and fail-closed tests. Say which checks need isolation facilities you could not run.

## Compatibility and documentation

Configuration, persistence, permission and upgrade impact, and the docs updated.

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
