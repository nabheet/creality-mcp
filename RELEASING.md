# Releasing

Published to npm as `creality-mcp` from GitHub Actions using npm trusted
publishing with OpenID Connect (OIDC). The single workflow
`.github/workflows/ci.yml` is the trusted publisher.

- Push to `main`: publishes a stable release when shipping files changed
  (`creality-mcp.js`, `README.md`, `LICENSE`, or a shipping field in
  `package.json`). Lockfile, workflow, test, evidence, lint-config, and
  `.gitignore` changes do not publish. Stable versions are derived from the
  newest `vX.Y.Z` tag and the registry `latest` plus a patch, except that an
  intentional `package.json` version already ahead of that baseline is kept
  as is; a release job pushes the tag and creates the GitHub Release.
- `workflow_dispatch` on `main`: publishes the next `-beta.N` prerelease.
  Dispatches on other branches do not publish.
- `v*-beta*` tag push: publishes that beta tag as a prerelease. The tag version
  must exactly match `package.json` (`vX.Y.Z-beta.N`).
- Pull requests: run lint and tests only. Pull request jobs do not receive npm
  publishing rights.
- First publish only: the npm guide configures a trusted publisher in the
  package's settings on npmjs.com, so the package must exist first. The guide
  does not state how to bootstrap a new package; confirm with npm that a
  one-time local `npm publish --access public` is the right step before
  configuring the trusted publisher for this repository and `ci.yml`. Source:
  [Trusted publishing for npm packages](https://docs.npmjs.com/trusted-publishers/)
  (checked 2026-12-31).
