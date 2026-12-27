# jetbridge

Build, sign and deliver iOS dev builds — to a simulator, down a cable, or over the air to your own bucket.

One config file, one command per destination, and no service in the middle: the `.ipa` goes to a bucket you own, and the phone installs from a link.

```sh
npm install --save-dev jetbridge
```

**Contents** — [Quick start](#quick-start) · [Commands](#commands) · [Variants](#variants) · [Configuration](#configuration) · [Credentials](#credentials) · [Unattended runs](#unattended-runs) · [JSON output](#json-output) · [Guides](#guides)

## Quick start

```sh
npx jetbridge init        # writes jetbridge.config.json by reading your Xcode project
npx jetbridge install     # builds and launches on a simulator
```

Start there deliberately: a simulator validates no code signature, so that second command needs no Apple credentials, no provisioning and no paired phone. Once it works, add [credentials](#credentials) and move to a real device.

```sh
npx jetbridge install --device     # over the cable
npx jetbridge link                 # upload, and print a link anyone can install from
```

## Commands

| Command                       | What it does                                      | Needs Apple credentials |
| ----------------------------- | ------------------------------------------------- | ----------------------- |
| `jetbridge init`              | write the config by inspecting your Xcode project | no                      |
| `jetbridge install`           | build and launch on a simulator                   | no                      |
| `jetbridge install --device`  | build and install over the cable                  | only with `--suffix`    |
| `jetbridge link`              | archive, upload, print an install link            | yes                     |
| `jetbridge bundles ls`        | what this project has registered with Apple       | yes                     |
| `jetbridge bundles provision` | refresh profiles without building                 | yes                     |
| `jetbridge bundles rm <slug>` | remove named variants                             | yes                     |
| `jetbridge bundles prune`     | remove variants whose git branch is gone          | yes                     |
| `jetbridge trees ls`          | this project's trees on a `--build-host` Mac      | no                      |
| `jetbridge trees rm <slug>`   | remove named trees from the build host            | no                      |
| `jetbridge trees prune`       | remove build-host trees whose git branch is gone  | no                      |
| `jetbridge reindex`           | rebuild the build index page from the bucket      | no                      |

The destination is a flag, not a separate command: `--device` means the cable, and `--device "Dev's iPhone"` means that one phone. Same for `--simulator`.

To compile on another Mac and install from this one:

1. On the build Mac: install Xcode with the iOS platform in `/Applications`, and keep 20 GB free.
2. On this Mac: make sure `ssh <user>@<host> true` works without a password prompt.
3. Run `jetbridge install --device --suffix --build-host <user>@<host>`.

| Flag                   | Environment variable           | Value                                                        |
| ---------------------- | ------------------------------ | ------------------------------------------------------------ |
| `--build-host`         | `JETBRIDGE_BUILD_HOST`         | `user@host`, or a `~/.ssh/config` alias                      |
| `--build-host-ssh-key` | `JETBRIDGE_BUILD_HOST_SSH_KEY` | private key path; default: `~/.ssh/config` and the ssh agent |
| `--build-host-shared`  | `JETBRIDGE_BUILD_HOST_SHARED`  | one compilation cache for every tree on the host (see below) |

Before it copies files, jetbridge checks the build Mac for ssh access, Xcode, the iOS platform, free space and rsync, and stops with the reason. The build Mac compiles with signing off and gets no keys or credentials. This Mac signs and installs.

Each variant builds in its own tree on the build Mac (`~/.jetbridge/builds/<baseBundleId>/<suffix>`), so a new variant starts cold. With `--build-host-shared`, every tree uses one Xcode compilation cache (`~/.jetbridge/cache`), so a new variant or a teammate's build compiles from it instead of from scratch, and builds still run side by side. Give your team one build account on the host to share that cache. Trees stay until you remove them: `jetbridge trees ls --build-host <user>@<host>` lists them with their size, `trees rm <slug>` removes named ones, and `trees prune` removes the ones whose git branch is gone from the remote. A build running in a removed tree fails. jetbridge sets no cache size: the project's `COMPILATION_CACHE_LIMIT_SIZE` or `COMPILATION_CACHE_LIMIT_PERCENT` applies, else Xcode's default.

Deleting anything is a dry run by default — `bundles rm`, `bundles prune`, `trees rm` and `trees prune` print the plan and stop until you pass `-y`. Apple restores nothing.

## Variants

Two branches installing dev builds overwrite each other, because both carry the same bundle id. A variant gives a branch its own bundle id and its own home-screen label, so both apps sit side by side and stay distinguishable.

```sh
jetbridge install --device --suffix seeded-feed
  → io.acme.app.dev.seededfeed, home-screen "Acme Seeded Feed"

jetbridge install --device --suffix
  → the same, named after the current git branch
```

Every variant registers a bundle id and a profile with Apple, permanently. `jetbridge bundles prune` clears out the ones whose branch has since been merged or deleted.

## Configuration

`jetbridge.config.json` sits at the root of your project, and `jetbridge init` writes it for you. Editors autocomplete it from the `$schema` key.

```jsonc
{
  "$schema": "https://unpkg.com/jetbridge/schema/v1.json",
  "configVersion": 1,

  "project": {
    "iosDir": "ios",
    "scheme": "Acme",
    "teamId": "ABCDE12345",
    "baseBundleId": "io.acme.app.dev",
  },

  "variant": {
    "displayName": "Acme Dev",
    "targets": [{ "name": "Acme" }, { "name": "UploadWidget" }],
  },

  "credentials": {
    "ascKeyId": "${ASC_API_KEY_ID}",
    "ascIssuerId": "${ASC_API_ISSUER_ID}",
  },

  "ota": {
    "storage": {
      "bucket": "acme-builds",
      "region": "eu-central-1",
      "publicBaseUrl": "https://builds.example.com",
      "accessKeyId": "${JETBRIDGE_S3_ACCESS_KEY_ID}",
      "secretAccessKey": "${JETBRIDGE_S3_SECRET_ACCESS_KEY}",
    },
  },
}
```

To publish through a server instead of your own bucket, for example Figura, set `ota.publisher` in place of `ota.storage`. See **[Publishing through a server](https://github.com/panofm/jetbridge/blob/main/docs/publisher.md)**.

### `ota.exportMethod`

How `link` signs and exports the `.ipa`:

| Value                   | Certificate  | Installs on                       |
| ----------------------- | ------------ | --------------------------------- |
| `development` (default) | development  | every registered device           |
| `ad-hoc`                | distribution | every registered device           |
| `enterprise`            | distribution | your organization's devices       |
| `app-store`             | distribution | none: it is for App Store Connect |

`app-store` builds the project's own bundle ids for the archive configuration, never a variant, so it takes no `--suffix` or `--name`. It needs `ota.publisher`, the App Store Connect key, and an Apple Distribution certificate with its private key in the keychain. jetbridge never creates a certificate or registers a bundle id. It makes or reuses an App Store profile (`App Store <bundle id>`, no devices) for the app and every extension, signs the archive and the export with them, and lets xcodebuild create nothing. The export uses the `app-store-connect` method (`app-store` before Xcode 15.3). jetbridge does not upload to Apple. The publisher receives the `.ipa` with `"method": "app-store"`, and jetbridge checks no install manifest.

An `ad-hoc` link without `--suffix` uses the project's own signing. xcodebuild refuses a configuration that pairs `CODE_SIGN_STYLE = Automatic` with a distribution `CODE_SIGN_IDENTITY`, so for that one jetbridge signs as it does for `app-store`, with an ad hoc profile (`Ad Hoc <bundle id>`, every enabled device) for the app and every extension.

Set the versions with `link --marketing-version 1.4.0 --build-number 42`. Each takes one to three dot-separated integers, for every export method. jetbridge passes them as `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION`, writes them into any archived Info.plist that spells its versions out, and fails if a bundle in the `.ipa` reports another value. Without `--build-number`, the build number is the current Unix time.

Nothing secret belongs in this file. Every credential is a `${VAR}` reference to the environment, never a value, so the config is safe to commit — and a bare `"ASC_API_KEY_ID"` is rejected rather than guessed at, because it reads as either a name or the secret.

Your project also has to consume a few build settings that jetbridge passes on the command line — appending the variant suffix to the bundle id, and pointing at the generated profile. The names are fixed: `JETBRIDGE_SUFFIX`, `JETBRIDGE_DISPLAY_NAME`, `JETBRIDGE_SIGN_STYLE`, `JETBRIDGE_GIT_SHA`, and one `JETBRIDGE_PROFILE_<TARGET>` per target. Those lines, and the reduced entitlements a variant needs, are in **[Adopting jetbridge](https://github.com/panofm/jetbridge/blob/main/docs/adopting.md)**.

## Credentials

Registering a variant bundle id or minting a profile goes through the App Store Connect API, so those commands need an API key with the **App Manager** role. `install` on a simulator needs nothing, and a plain `install --device` signs against a profile you already have.

```sh
export ASC_API_KEY_ID=ABCD123456
export ASC_API_ISSUER_ID=69a6de70-0000-0000-0000-000000000000
# key file at ~/.appstoreconnect/private_keys/AuthKey_ABCD123456.p8
```

Making the key, where to put it, which role fails and why, and registering your device: **[Credentials](https://github.com/panofm/jetbridge/blob/main/docs/credentials.md)**.

## Unattended runs

Every command works with nobody watching — a script, a pipe, CI, or an AI agent. **You never need to set `CI=1`.**

No terminal means no questions: jetbridge falls back to the flag-driven path and, where an answer is genuinely required, fails immediately naming the flag that supplies it. It never waits for input it cannot receive, because a command that hangs prints nothing at all.

```sh
jetbridge init --yes --scheme Acme --team-id ABCDE12345 | cat
```

`--yes` supplies consent: to writing the config, and to a deletion in `bundles rm` / `bundles prune` / `trees rm` / `trees prune`. If you are on a terminal and want the unattended path anyway, `CI=1` and `JETBRIDGE_NON_INTERACTIVE=1` both force it — neither is ever required.

## JSON output

Every command takes `--json`. Machine output goes to **stdout**, one JSON object per line; every human line goes to **stderr**. So a script parses stdout while a person still watches the run.

```sh
jetbridge install --device --json | jq -c 'select(.event == "step" and .phase == "end")'
```

```jsonc
{"event":"start","command":"install","destination":"device","bundleId":"io.acme.app.dev.wave","displayName":"Acme Wave","configuration":"Debug","suffix":"wave"}
{"event":"devices","devices":[{"id":"10BFE051","name":"Dev's 17 Pro","udid":"…","transport":"wired"}]}
{"event":"signing","decision":"cached","profiles":["Acme wave app","Acme wave uploadwidget"]}
{"event":"step","step":"build","phase":"start"}
{"event":"step","step":"build","phase":"end","ok":true,"durationMs":72000,"buildNumber":"1786437647","configuration":"Debug"}
{"event":"step","step":"settings","phase":"end","ok":true,"durationMs":5000,"product":"Acme.app"}
{"event":"step","step":"install","phase":"end","ok":true,"durationMs":18000,"device":{"id":"10BFE051","name":"Dev's 17 Pro"},"bundleId":"io.acme.app.dev.wave"}
{"event":"done","ok":true,"durationMs":113000,"devices":1,"bundleId":"io.acme.app.dev.wave"}
```

Every object has an `event`. `start` names the run, `devices` and `signing` carry the header facts, each `step` appears twice (`phase` `start` then `end`, the second with `durationMs` and `ok`), and `done` closes the stream with `ok` and the total. `jetbridge link` adds `link`, with the install, index and manifest URLs. A failure emits `error` with the message, then `done` with `"ok":false`, and the exit code is non-zero — so a reader can loop until `done` and never hang.

Every command opens with `start` and closes with `done`, so a reader can loop until `done` and never hang. `init` and `reindex` carry no header rows and add one event of their own (`init`, `reindex`) before closing.

`bundles ls --json` and `trees ls --json` are the exceptions: each prints a single array (of variants, of trees) and nothing else — no `start`, no `done`. Read it with `JSON.parse` on the whole stream, not line by line.

Without `--json`, stdout carries only a command's own payload (the `bundles ls` or `trees ls` table); the progress you read while it runs is stderr either way. On a terminal a step rewrites its own line as it finishes; redirected to a file, each step prints one plain line and no escape codes.

## Guides

- **[Adopting jetbridge](https://github.com/panofm/jetbridge/blob/main/docs/adopting.md)** — an existing app from nothing to a working variant install: what `init` infers, the xcconfig wiring, reduced entitlements, extensions.
- **[Credentials](https://github.com/panofm/jetbridge/blob/main/docs/credentials.md)** — creating the App Store Connect key, where it lives, registering devices.
- **[Troubleshooting](https://github.com/panofm/jetbridge/blob/main/docs/troubleshooting.md)** — organised by the symptom you see, because the visible error rarely names the cause.
- **[Releasing](https://github.com/panofm/jetbridge/blob/main/docs/releasing.md)** — how a change reaches npm.

## Requirements

- macOS with Xcode and its command line tools
- Node 20 or newer
- An Apple Developer account, for anything that signs for a device

## License

MIT
