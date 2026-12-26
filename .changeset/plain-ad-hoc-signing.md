---
'jetbridge': patch
---

`jetbridge link` without `--suffix` now works with `ota.exportMethod: "ad-hoc"` when the configuration signs automatically but names a distribution identity. Before, xcodebuild refused it with "has conflicting provisioning settings", although the same project linked with `--suffix`.

jetbridge makes or reuses an `IOS_APP_ADHOC` profile (`Ad Hoc <bundle id>`, every enabled device) for the app and every extension, and signs the archive and the export with them. It creates no certificate and registers no bundle id. A project whose own signing xcodebuild accepts is signed as before.
