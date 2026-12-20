---
'jetbridge': minor
---

`--build-host-shared` (`JETBRIDGE_BUILD_HOST_SHARED`) points every variant's tree on the build Mac at one Xcode compilation cache (`~/.jetbridge/cache`), with each tree's paths mapped so cache keys match across trees. A new variant, or a teammate who builds as the same host user, compiles from that cache instead of from scratch, and builds still run side by side. In a large app, a new tree built in 35 s instead of 115 s. It leaves the cache's size limit to the project and Xcode. Without the flag nothing changes.

New `jetbridge trees ls / rm / prune --build-host <dest>` manages this project's trees on the build host, in the shape of `bundles`: `ls` lists them with their size, `rm <slug>` removes named ones, and `prune` removes the ones whose git branch is gone from the remote. Deleting is a dry run until `-y`.
