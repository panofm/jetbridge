---
'jetbridge': patch
---

`link` reuses a variant's provisioning profile instead of recreating it on every build.

A profile is kept while it is active, not within a week of expiry, and still covers the bundle id, the local certificate and every enabled device. Otherwise it is deleted and recreated as before, so a newly registered phone is still picked up.
