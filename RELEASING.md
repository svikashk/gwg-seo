# Release procedure

Public releases are published manually from a verified archive. There is no
publishing workflow. Preparing an archive does not make it public.

The owner approved the initial 0.1.0 public release on 2026-11-16 and the
0.2.0 release (92 reports, clean-room rewrite) on 2026-12-07. The owner approved the
0.3.0 release (anonymous, opt-out usage counts from the command; see PRIVACY.md)
on 2026-12-11. The owner approved the 0.4.0 release (`search.ai-features`: AI Overviews
and AI Mode traffic from Search Console's generative AI data, plus the exported
`analyzeAiFeatures()` and `searchConsoleAi()`) on 2026-12-12; like the other Google reports it
is verified against fixtures, with a live-account smoke test still pending. In 0.2.0, Google,
Bing, DataForSEO, IndexNow submission, and AI-provider integrations are verified
against fixtures only; live-account smoke tests are still pending. Google
integrations are explicitly marked as a preview without live-account validation.
Local checks cover Node 22.19.0 and 26.8.1; GitHub-hosted CI was unable to start.

The owner authorized the integrated 0.6.0 release on 2026-12-13. It includes
the unpublished 0.5.0 changes. Limited live service-account reads covered
Search Console and GA4. The GA4 control used page_view. The authorized
HubSpot sample contained no associated deals. Positive deal attribution,
business conversion outcomes and paid provider responses remain fixture-tested.
The local benchmark compares GWG builds only.

The owner published 0.7.0 on 2026-12-24. It added
194 agent skills (one per report, plus wide and task skills), optional anonymous
counts of report runs by skill (see PRIVACY.md), a new package description, and
updated dependencies. `npm run check` accepts one documented `domutils` advisory
group that this package cannot reach; `scripts/audit-dependencies.mjs` explains
why and fails if that changes.

The owner approved 0.7.1 on 2026-12-24. It counts only reports a person runs in
a terminal, so agent skills need no instruction about usage counts, and renames
the main skill to `seo-aeo-toolkit`.

0.7.2 was prepared on 2026-12-25. It corrects two checks in the answer readiness
score used by `ai.citation-readiness` and `ai.answer-compare`. The author check,
which `ai.answerability` also uses, now finds the bylines most published articles
use. The definition check accepts an abbreviation beside the term and rejects
ordinary sentences such as "And this is the first step".

The owner approved 0.7.3 on 2026-12-25. It adds a check for a newer release, at
most once a day, and `gwg-seo update` (see PRIVACY.md). It also reads pages that
send up to 64 KB of response headers. Sites above Node's 16 KB default, such as
webflow.com, used to fail with a network error.

The owner approved 0.7.4 on 2026-12-26. It adds one light line on stderr after a link
check that finds nothing broken. Only a person at a terminal sees it.

1. Review the replacement's implementation, evidence limits, license, README,
   privacy policy, and packed files. Run a live Google account and property smoke
   test if Google reports will be part of the release promise. Automated tests
   cover fixtures, pagination, errors, and real MCP transport, not live Google
   account permissions. Verify the CI matrix on the account's enabled runners.
2. Obtain the owner's approval of the completed replacement before changing
   repository visibility or removing the package's `private` flag. Never publish
   an unreviewed development archive.
3. Confirm the npm account owns or can publish under `getwickedgrowth`. Run
   `npm login --registry=https://registry.npmjs.org` interactively and complete
   the browser authentication. Do not save npm credentials in the repository.
4. Update the version with `npm version <version> --no-git-tag-version`. Remove
   `private: true` only in the reviewed release change. Update the README's install
   status and tarball example. Commit the release change.
5. Run `npm run release:prepare` on that exact committed checkout. Inspect the
   manifest in `release/`, compare its commit to `git rev-parse HEAD`, and retain
   the archive checksum. Verify its name and version are the intended release.
6. If the approved release includes public source, change the visibility of
   `svikashk/seo-aeo-toolkit` and verify it. Then publish the exact prepared archive with
   `npm publish ./release/<archive>.tgz --access public --registry=https://registry.npmjs.org`.
   Complete any account authentication or 2FA prompts locally. Do not publish a
   directory that may have changed after validation.
7. Fetch `npm view @getwickedgrowth/seo@<version> dist.integrity` and compare it
   with the prepared manifest. Run `npm run test:registry` from the release
   checkout to install that exact registry version into a fresh directory and
   check the CLI, library imports, MCP handshake, and skill files.
   Create the matching Git tag and GitHub release only after registry verification.
8. Restore the public installation page only with commands that work against the
   verified registry release. A GitHub source release alone is not an npm release.

Subsequent automated releases can use npm trusted publishing after it is
configured for the repository, workflow, and npm package. Follow the current
[npm trusted-publisher documentation](https://docs.npmjs.com/trusted-publishers/).
This repository currently prepares and verifies packages without storing a
publishing token or configuring an automated public release.
