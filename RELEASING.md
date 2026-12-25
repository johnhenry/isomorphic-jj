# Releasing

isomorphic-jj publishes under two npm names, kept permanently in lockstep at the same
version: the scoped `@johnhenry/isomorphic-jj` (the canonical name) and the unscoped
`isomorphic-jj` (kept alive as a first-class mirror, not a deprecated legacy pointer).
One release process drives both.

1. In a pull request, bump `version` in `package.json` and `package-lock.json`, and add an
   entry to `CHANGELOG.md`.
2. Merge it into `main`. That releases both packages. Do not push a tag or run
   `gh release create`: no workflow listens for either.

Both workflows run on every push to `main`, and can be started by hand with
`workflow_dispatch`:

- [`.github/workflows/publish.yml`](.github/workflows/publish.yml) runs
  lint/format/typecheck/tests/build and publishes `@johnhenry/isomorphic-jj` with
  `--provenance`. It then creates the `v<version>` tag and the GitHub Release.
- [`.github/workflows/publish-unscoped.yml`](.github/workflows/publish-unscoped.yml) runs
  the same checks in its own job, sets only `name` in its copy of `package.json`, and
  publishes the same build as `isomorphic-jj` with `--provenance --access public`. It
  creates no tag or Release. It runs in the `npm-publish` GitHub Environment, so it waits
  for approval if that environment has required reviewers.

Both first check that the version is not lower than the one either package has on npm.
Each skips a version that is already published. So if one succeeds and the other fails,
re-running is safe: it only publishes the one that is still missing.

`publish-unscoped.yml` needs `secrets.NPM_TOKEN` to cover `isomorphic-jj`. `publish.yml` uses
the token if there is one, and npm trusted publishing otherwise.

## Verifying a publish

- `npm view <package>@<version>` — confirm the version, dist tags, and provenance metadata
  landed as expected (`npm view <package>@<version> dist.integrity`, etc.).
- Compare the published tarball to the git tree it was built from:

  ```sh
  npm pack <package>@<version>
  git archive --format=tar HEAD | tar -xO > /tmp/git-archive-check
  tar -tf <package>-<version>.tgz | sort > /tmp/tarball-files.txt
  git ls-files | sort > /tmp/git-files.txt
  diff /tmp/tarball-files.txt /tmp/git-files.txt
  ```

  Some divergence is expected (npm's `package/` prefix, `.npmignore`/`files` filtering,
  build output that isn't committed) — use this to sanity-check nothing unexpected is
  missing or included, not for an exact match.
