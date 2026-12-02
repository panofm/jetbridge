---
'jetbridge': minor
---

`ota.publisher`: `link` can hand a build to a server instead of your own bucket.

- Set `ota.publisher` (`url`, and a `token` variable name) in place of `ota.storage`. The server keeps the builds and serves the manifest and the install page. The upload goes straight to the URLs the server returns.
- jetbridge still checks that the phone can fetch the manifest, and `postLink` receives the server's URLs.
- The build record carries the full commit and the repository, so the server can link the build to its pull request.
- The protocol is in `docs/publisher.md`. Configs that use `ota.storage` behave as before.
- `postLink` receives the publisher's build id as `JETBRIDGE_PUBLISH_ID` (Figura: `bld_…`).
- `jetbridge init --ota-publisher <url>` writes `ota.publisher` with no bucket questions, so a build service can configure a repository that has no config yet.
