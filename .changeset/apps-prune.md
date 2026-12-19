---
'jetbridge': minor
---

`jetbridge apps ls | rm | prune` lists and uninstalls variant apps on your paired devices in one go. `prune` removes variants whose git branch is gone; `prune --all` removes every variant and keeps the plain build. Dry run by default; `-y` uninstalls.
