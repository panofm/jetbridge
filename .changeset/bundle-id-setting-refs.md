---
'jetbridge': patch
---

An app with an extension now works with the bundle ids the guide documents, `io.acme.app.dev$(JETBRIDGE_SUFFIX)` and `io.acme.app.dev$(JETBRIDGE_SUFFIX).uploadwidget`. Before, any build setting in an id made it unreadable, so `install`, `link` and `bundles` failed with "no build configuration in the project gives every target a PRODUCT_BUNDLE_IDENTIFIER" unless one configuration spelled every id out.

`$(NAME)` and `${NAME}` are resolved from the project file. An id that still depends on another setting, or that only an `.xcconfig` sets, is still refused, and the error now names the target and says where to set it. `jetbridge init` treats `${NAME}` like `$(NAME)` too: it asks for a bundle id it cannot resolve instead of offering the raw text.
