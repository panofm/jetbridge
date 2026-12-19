---
'jetbridge': minor
---

`install --device --build-host <ssh-host>` compiles on another Mac and installs from this one. The build Mac compiles with signing off and receives no keys or App Store Connect credentials; this Mac signs the app with its own identity and the variant's profiles. Needs a variant (`--suffix`). `--build-host-ssh-key` (`JETBRIDGE_BUILD_HOST_SSH_KEY`) picks the SSH key. Before it copies anything, it checks the host has Xcode with the iOS platform, 20 GB free and rsync. `JETBRIDGE_BUILD_HOST` sets the host for every run.
