---
'jetbridge': minor
---

A `postInstall` hook, and every build now carries its commit.

- `hooks.postInstall` runs once for each device or simulator that took the build in `install`, after every install has run. It reads the device name, model and UDID, the bundle id, the build number and the commit from `JETBRIDGE_*` environment variables, so a hook can record where a build landed — for example, a commit status on the pull request.
- `JETBRIDGE_GIT_SHA` was documented but never passed: `install` and `link` now stamp every build with the short commit, suffixed `-dirty` when tracked files had changes.
