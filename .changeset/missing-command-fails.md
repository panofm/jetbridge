---
'jetbridge': patch
---

A command that is missing, killed or timed out now fails its step. Before, `link` and `install` could report `xcodegen` as done on a machine that does not have it.
