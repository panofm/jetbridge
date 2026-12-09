---
'jetbridge': minor
---

`install --device --build-host <ssh-host>` compiles on another Mac and installs from this one. The build Mac compiles with signing off and receives no keys or App Store Connect credentials; this Mac signs the app with its own identity and the variant's profiles. Needs a variant (`--suffix`). `JETBRIDGE_BUILD_HOST` sets the host for every run.
