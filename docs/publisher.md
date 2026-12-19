# Publishing through a server

By default `jetbridge link` uploads to a bucket you own (`ota.storage`). Set `ota.publisher` instead, and a server keeps the builds and serves the manifest and the install page. jetbridge still archives, exports and uploads, and it still checks that the phone can fetch the manifest.

```jsonc
"ota": {
  "publisher": {
    "url": "https://api.figura.so/v1/ota/builds",
    "token": "${FIGURA_TOKEN}"
  }
}
```

`jetbridge init --yes --ota-publisher <url> [--ota-publisher-token <VAR>]` writes this block without prompts, which lets a build service set up a repository that has no config yet.

`token` is the name of an environment variable, never its value. The default is `${JETBRIDGE_PUBLISH_TOKEN}`. Set exactly one of `ota.storage` and `ota.publisher`. `jetbridge reindex` works only with `ota.storage`.

## The protocol

Any server can implement it. Each call to the server sends `Authorization: Bearer <token>`. A non-2xx response with `{ "error": "…" }` stops the run, and jetbridge prints the `error`.

1. `POST <url>` with `{ "record": {…}, "icon": true }`. The record has `buildId`, `appName`, `bundleId`, `version`, `build`, `versionTag`, `variantBadge`, `branch`, `commit`, `dirty`, `builtAt`, `ipaSizeBytes`, `commitSha` (the full commit), `repository` (`host/owner/name` from the configured remote, credentials dropped; empty outside git) and `method` (`ota.exportMethod`). A server can use `commitSha` and `repository` to find the pull request a build came from. `bundleId`, `version` and `build` are what the exported `.ipa` reports. A server must ignore fields it does not know. It returns:
   ```json
   {
     "id": "…",
     "ipaUpload": { "url": "https://…", "headers": { "Content-Type": "application/octet-stream" } },
     "iconUpload": { "url": "https://…", "headers": { "Content-Type": "image/png" } },
     "completeUrl": "https://…/complete"
   }
   ```
   `iconUpload` appears only when `icon` is true.
2. `PUT` the `.ipa` to `ipaUpload.url`, and the icon to `iconUpload.url`. jetbridge sends only the listed headers, so the URLs carry their own authorization, for example presigned S3 URLs. The token never goes to them.
3. `POST <completeUrl>` with `{}`. The server returns `{ "installUrl", "manifestUrl", "indexUrl", "id"?, "builds"? }`.
4. jetbridge sends `HEAD <manifestUrl>` without auth, and fails if the response is not 2xx. iOS reports an unreachable manifest only as "Cannot connect".

When `method` is `app-store`, the build installs on no device. The complete response may leave out `installUrl`, `manifestUrl` and `indexUrl`, and jetbridge skips step 4.

The complete response may also carry `id`, the server's own id for the build (Figura returns `bld_…`). Without it, jetbridge uses the `id` from step 1. The `postLink` hook receives it as `JETBRIDGE_PUBLISH_ID`, with these URLs.
