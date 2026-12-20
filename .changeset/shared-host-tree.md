---
'jetbridge': minor
---

`--build-host` builds every variant in one source tree and one DerivedData per project on the build Mac (`~/.jetbridge/host/<bundle id>`), instead of one cold tree per variant. A new variant, or a teammate who builds as the same host user, starts from a warm cache, and the host keeps one tree instead of about 4 GB per variant. One build runs at a time; the next waits up to 45 minutes and names whose build it waits for. Files go into the tree by content, so another checkout's file times never force a recompile. The old per-variant trees in `~/.jetbridge/builds` on the build Mac are no longer used and can be deleted.
