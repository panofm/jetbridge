---
'jetbridge': patch
---

Provisioning now picks the signing certificate whose private key is in this keychain by its SHA-1 thumbprint, not by its name.

Two Macs of one person each hold a certificate named "Apple Development: <name>". Matching by name could pick the other Mac's certificate, so every profile was created over a certificate this Mac cannot sign with, and the signing cache never hit. The build then reprovisioned on every run.
