---
'jetbridge': patch
---

`install --build-host` copies the last file in its sync list to the build Mac again. macOS's rsync (openrsync) ignores the last line of a rules file that has no final newline, so one file was always left off the host: a generated resource failed the build, and an optional `#include?` xcconfig was silently dropped.
