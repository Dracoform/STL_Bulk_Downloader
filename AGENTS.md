# Repository instructions

## Release sequence (mandatory)

When cutting any release or prerelease on this repository:

1. Review and stage the intended files.
2. Commit the implementation and regression test changes.
3. Update `package.json`, `package-lock.json`, `CHANGELOG.md` and
   `docs/RELEASE_NOTES_<version>.md` for the new version.
4. Run all applicable regression tests, preserving their exit codes.
5. Commit the release preparation.
6. Push `develop` normally.
7. Verify that the intended release tag does not already exist locally
   (`git tag -l`) or remotely (`git ls-remote --tags origin`).
8. Create the annotated release tag at the final commit
   (`git tag -a vX.Y.Z -m "..."`).
9. Push the tag exactly once, without force.

Rules:

- Release tags are immutable once pushed. Never delete, replace, move or
  force-recreate a published remote tag — not for failed CI runs, not for
  red builds, not when no installer or GitHub release exists. A failed
  release number is consumed permanently: record the failure, fix the
  problem on `develop`, and publish the next version (`alpha.N+1`).
- Never delete a remote tag with `git push origin :refs/tags/<tag>` and
  never `git tag -f` or `git push -f` for releases; if a tag points at
  the wrong commit, cut a new version instead.
- Verify CI on `develop` BEFORE creating and pushing a release tag: a tag
  must only be pushed once its commit has a green Windows CI run.
- Do not pipe Git output through `tail`/`head` in ways that mask failures.
- Ship unverified live functionality as `X.Y.Z-alpha.N` prereleases; do not
  merge to `main` or open upstream PRs until the user's live test passes.
