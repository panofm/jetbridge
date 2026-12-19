---
'jetbridge': minor
---

`ota.exportMethod: "app-store"`: `link` exports an App Store–signed `.ipa` of the project's own app and hands it to `ota.publisher`.

- It makes or reuses an `IOS_APP_STORE` profile (`App Store <bundle id>`, no devices) for the app and every extension, over the distribution certificate in the keychain. It never creates a certificate or registers a bundle id, and xcodebuild gets no `-allowProvisioningUpdates`.
- The export uses manual signing and the `app-store-connect` method (`app-store` before Xcode 15.3), with `destination` `export`. Nothing is uploaded to Apple.
- A project that reads `JETBRIDGE_SIGN_STYLE`, `JETBRIDGE_PROFILE_<SEGMENT>` and the new `JETBRIDGE_SIGN_IDENTITY` in its archive configuration signs the archive with those profiles too.
- The publish record carries `method`. For `app-store`, the server may return no install, manifest or index URL, and jetbridge fetches no manifest. `app-store` with `ota.storage` is a config error.

`link --marketing-version <x.y.z> --build-number <n>` sets `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION`, writes them into any archived Info.plist that spells its versions out, and fails if a bundle in the `.ipa` reports another value.
