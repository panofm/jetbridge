---
'jetbridge': minor
---

`--build-host-shared` (`JETBRIDGE_BUILD_HOST_SHARED`) builds every variant in one source tree and one DerivedData per project on the build Mac (`~/.jetbridge/host/<bundle id>`), instead of one cold tree per variant. A new variant, or a teammate who builds as the same host user, starts from a warm cache, and the host keeps one tree instead of about 4 GB per variant. Without the flag each variant keeps its own tree, as before. Either way one build runs in a tree at a time; the next waits up to 45 minutes and names whose build it waits for. Files go into the tree by content, so another checkout's file times never force a recompile.
