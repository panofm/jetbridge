# jetbridge

## 0.1.0-rc.12

### Patch Changes

- [#26](https://github.com/panofm/jetbridge/pull/26) [`d5e55b7`](https://github.com/panofm/jetbridge/commit/d5e55b789a0660e25a2433bfc065911d93c28141) Thanks [@adamazad](https://github.com/adamazad)! - An app with an extension now works with the bundle ids the guide documents, `io.acme.app.dev$(JETBRIDGE_SUFFIX)` and `io.acme.app.dev$(JETBRIDGE_SUFFIX).uploadwidget`. Before, any build setting in an id made it unreadable, so `install`, `link` and `bundles` failed with "no build configuration in the project gives every target a PRODUCT_BUNDLE_IDENTIFIER" unless one configuration spelled every id out.

  `$(NAME)` and `${NAME}` are resolved from the project file. An id that still depends on another setting, or that only an `.xcconfig` sets, is still refused, and the error now names the target and says where to set it. `jetbridge init` treats `${NAME}` like `$(NAME)` too: it asks for a bundle id it cannot resolve instead of offering the raw text.

- [#28](https://github.com/panofm/jetbridge/pull/28) [`f1436c9`](https://github.com/panofm/jetbridge/commit/f1436c969083fe620de67a09a4e7e2c04a9b2f11) Thanks [@adamazad](https://github.com/adamazad)! - `jetbridge link` without `--suffix` now works with `ota.exportMethod: "ad-hoc"` when the configuration signs automatically but names a distribution identity. Before, xcodebuild refused it with "has conflicting provisioning settings", although the same project linked with `--suffix`.

  jetbridge makes or reuses an `IOS_APP_ADHOC` profile (`Ad Hoc <bundle id>`, every enabled device) for the app and every extension, and signs the archive and the export with them. It creates no certificate and registers no bundle id. A project whose own signing xcodebuild accepts is signed as before.

## 0.1.0-rc.11

### Minor Changes

- [#22](https://github.com/panofm/jetbridge/pull/22) [`b8dc6a0`](https://github.com/panofm/jetbridge/commit/b8dc6a0e19eeee231bde88df723babb88ba7eacb) Thanks [@adamazad](https://github.com/adamazad)! - `ota.exportMethod: "app-store"`: `link` exports an App Store–signed `.ipa` of the project's own app and hands it to `ota.publisher`.

  - It makes or reuses an `IOS_APP_STORE` profile (`App Store <bundle id>`, no devices) for the app and every extension, over the distribution certificate in the keychain. It never creates a certificate or registers a bundle id, and xcodebuild gets no `-allowProvisioningUpdates`.
  - The archive signs each app and extension target with its profile through build settings scoped per bundle id, so the project needs no change and Swift packages keep their own settings.
  - The export uses manual signing and the `app-store-connect` method (`app-store` before Xcode 15.3), with `destination` `export`. Nothing is uploaded to Apple.
  - The publish record carries `method`. For `app-store`, the server may return no install, manifest or index URL, and jetbridge fetches no manifest. `app-store` with `ota.storage` is a config error.

  `link --marketing-version <x.y.z> --build-number <n>` sets `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION`, writes them into any archived Info.plist that spells its versions out, and fails if a bundle in the `.ipa` reports another value.

## 0.1.0-rc.10

### Minor Changes

- [#23](https://github.com/panofm/jetbridge/pull/23) [`83606a8`](https://github.com/panofm/jetbridge/commit/83606a8b1da0352924410246bc735331063e64d2) Thanks [@adamazad](https://github.com/adamazad)! - `--build-host-shared` (`JETBRIDGE_BUILD_HOST_SHARED`) points every variant's tree on the build Mac at one Xcode compilation cache (`~/.jetbridge/cache`), with each tree's paths mapped so cache keys match across trees. A new variant, or a teammate who builds as the same host user, compiles from that cache instead of from scratch, and builds still run side by side. In a large app, a new tree built in 35 s instead of 115 s. It leaves the cache's size limit to the project and Xcode. Without the flag nothing changes.

  New `jetbridge trees ls / rm / prune --build-host <dest>` manages this project's trees on the build host, in the shape of `bundles`: `ls` lists them with their size, `rm <slug>` removes named ones, and `prune` removes the ones whose git branch is gone from the remote. Deleting is a dry run until `-y`.

## 0.1.0-rc.9

### Patch Changes

- [#20](https://github.com/panofm/jetbridge/pull/20) [`1080dc2`](https://github.com/panofm/jetbridge/commit/1080dc2ab95af58bfc00c5ee0a41eebbbde4e7ae) Thanks [@adamazad](https://github.com/adamazad)! - `install --build-host` copies the last file in its sync list to the build Mac again. macOS's rsync (openrsync) ignores the last line of a rules file that has no final newline, so one file was always left off the host: a generated resource failed the build, and an optional `#include?` xcconfig was silently dropped.

## 0.1.0-rc.8

### Minor Changes

- [#18](https://github.com/panofm/jetbridge/pull/18) [`65ec06f`](https://github.com/panofm/jetbridge/commit/65ec06fff684ad0a22d683a96b06ccde2dff1cc4) Thanks [@adamazad](https://github.com/adamazad)! - `install --device --build-host <ssh-host>` compiles on another Mac and installs from this one. The build Mac compiles with signing off and receives no keys or App Store Connect credentials; this Mac signs the app with its own identity and the variant's profiles. Needs a variant (`--suffix`). `--build-host-ssh-key` (`JETBRIDGE_BUILD_HOST_SSH_KEY`) picks the SSH key. Before it copies anything, it checks the host has Xcode with the iOS platform, 20 GB free and rsync. `JETBRIDGE_BUILD_HOST` sets the host for every run.

## 0.1.0-rc.7

### Patch Changes

- [#16](https://github.com/panofm/jetbridge/pull/16) [`17584ad`](https://github.com/panofm/jetbridge/commit/17584ad1f8fbc97694189b6a87afe1ba9141a1e3) Thanks [@adamazad](https://github.com/adamazad)! - Provisioning now picks the signing certificate whose private key is in this keychain by its SHA-1 thumbprint, not by its name.

  Two Macs of one person each hold a certificate named "Apple Development: <name>". Matching by name could pick the other Mac's certificate, so every profile was created over a certificate this Mac cannot sign with, and the signing cache never hit. The build then reprovisioned on every run.

## 0.1.0-rc.6

### Patch Changes

- [#14](https://github.com/panofm/jetbridge/pull/14) [`314def2`](https://github.com/panofm/jetbridge/commit/314def2e844b3a72567b30e6ab31934cce5b4faa) Thanks [@adamazad](https://github.com/adamazad)! - `link` reuses a variant's provisioning profile instead of recreating it on every build.

  A profile is kept while it is active, not within a week of expiry, and still covers the bundle id, the local certificate and every enabled device. Otherwise it is deleted and recreated as before, so a newly registered phone is still picked up.

## 0.1.0-rc.5

### Patch Changes

- [`575bdaa`](https://github.com/panofm/jetbridge/commit/575bdaa31c8293713dccfbcccefb1918acbf4a35) Thanks [@adamazad](https://github.com/adamazad)! - A command that is missing, killed or timed out now fails its step. Before, `link` and `install` could report `xcodegen` as done on a machine that does not have it.

## 0.1.0-rc.4

### Minor Changes

- [#9](https://github.com/panofm/jetbridge/pull/9) [`6dd05f2`](https://github.com/panofm/jetbridge/commit/6dd05f27f19b3dfb054d1bdee085f9f7ae52c569) Thanks [@adamazad](https://github.com/adamazad)! - `ota.publisher`: `link` can hand a build to a server instead of your own bucket.

  - Set `ota.publisher` (`url`, and a `token` variable name) in place of `ota.storage`. The server keeps the builds and serves the manifest and the install page. The upload goes straight to the URLs the server returns.
  - jetbridge still checks that the phone can fetch the manifest, and `postLink` receives the server's URLs.
  - The build record carries the full commit and the repository, so the server can link the build to its pull request.
  - The protocol is in `docs/publisher.md`. Configs that use `ota.storage` behave as before.
  - `postLink` receives the publisher's build id as `JETBRIDGE_PUBLISH_ID` (Figura: `bld_…`).
  - `jetbridge init --ota-publisher <url>` writes `ota.publisher` with no bucket questions, so a build service can configure a repository that has no config yet.

- [#8](https://github.com/panofm/jetbridge/pull/8) [`cd1645f`](https://github.com/panofm/jetbridge/commit/cd1645fe20c075fcab5a0b6efd5b7996f425beec) Thanks [@adamazad](https://github.com/adamazad)! - `postInstall` and `postLink` hooks, and every build now carries its commit.

  - `hooks.postInstall` runs once for each device or simulator that took the build in `install`, after every install has run. It reads the device name, model and UDID, the bundle id, the build number and the commit from `JETBRIDGE_*` environment variables, so a hook can record where a build landed — for example, a commit status on the pull request.
  - `hooks.postLink` runs after `link` has published a build and confirmed its link is live. It reads the install, manifest and index URLs, the bundle id, version, build number, branch and commit from `JETBRIDGE_*` environment variables.
  - `JETBRIDGE_GIT_SHA` was documented but never passed: `install` and `link` now stamp every build with the short commit, suffixed `-dirty` when tracked files had changes.

## 0.1.0-rc.3

### Patch Changes

- [#7](https://github.com/panofm/jetbridge/pull/7) [`b1f3247`](https://github.com/panofm/jetbridge/commit/b1f32473c9c19ddc5927c9776bba7d1d49f12b2c) Thanks [@adamazad](https://github.com/adamazad)! - `install` and `install --device` now find the built app by its product name, not by the scheme's name.

  The path was `<scheme>.app`, so a project whose `PRODUCT_NAME` differs from its scheme — scheme `Acme`, app `Wave.app` — failed with "produced no app". Worse, right after such a rename the cached DerivedData still holds the old `<scheme>.app`, and that stale build is what would have installed. jetbridge now asks `xcodebuild -showBuildSettings` for the scheme's one application product after the build, shown as its own step (a few seconds). When xcodebuild cannot answer, it falls back to `<scheme>.app` and says so. `link` was never affected: it reads the app's path out of the archive.

## 0.1.0-rc.2

### Patch Changes

- [`014e58b`](https://github.com/panofm/jetbridge/commit/014e58b7b9f4870080bba2bedd09c3aacce7ef2c) Thanks [@adamazad](https://github.com/adamazad)! - `bundles ls` and `bundles prune` now read every page from App Store Connect.

  Apple caps a listing at 200 entries and returns a link to the next page. Reading only the first page looks correct on a small account and is quietly partial on a large one — which is the worst shape for a destructive command: `prune` classified only what it had seen, so it deleted fewer variants than it reported, and the listing did not shrink when one was removed. Found on an account with more than 200 registered ids.

## 0.1.0-rc.1

### Minor Changes

First release candidate. Build, sign and deliver iOS dev builds from one config file.

- `jetbridge install` puts a build on a simulator, or on a cabled phone with `--device`. `jetbridge link` uploads it and prints a link anyone can install from. `jetbridge init` writes the config by reading your Xcode project.
- Variant builds give a branch its own bundle id and home-screen label, so two branches install side by side instead of overwriting each other.
- Over-the-air delivery uploads to any S3-compatible bucket you own, and fetches the manifest back over HTTPS before printing a link — a bucket that is not publicly readable answers 403, and iOS reports only "Cannot connect".
- `jetbridge bundles ls / provision / rm / prune` manages what those variants register with Apple. Deleting is a dry run by default, and pruning aborts if the git remote cannot be reached, because offline must never read as "every branch is gone".
- Bundle ids, capabilities and provisioning profiles are registered through the App Store Connect API directly, because `xcodebuild -allowProvisioningUpdates` cannot register a new bundle id headlessly.
- The config holds decisions only. Build configurations, each target's entitlements and bundle-id segment, and the capabilities to register are read from the Xcode project itself. Secrets are referenced as `${VAR}` and never held.
- Your project consumes five fixed build settings: `JETBRIDGE_SUFFIX`, `JETBRIDGE_DISPLAY_NAME`, `JETBRIDGE_SIGN_STYLE`, `JETBRIDGE_GIT_SHA` and `JETBRIDGE_PROFILE_<TARGET>`.
- Every command reports timed steps while it works, prints the identity and signing decision before anything slow, and takes `--json` for scripts and agents.
- Every command runs unattended: no `CI` variable to set, nothing prompts when there is nobody to ask, and no child process can inherit an open stdin and hang.

Verified end to end against a real project: a cabled variant install to two devices, and an over-the-air build uploaded and served from its bucket.
