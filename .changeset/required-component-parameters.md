---
"@markout-lang/core": minor
---

A bare `::name` on a `<:define>` now requires callers to pass that parameter. To keep the previous default, write `::name=${true}`. Bare arguments at usage sites still pass `true`.
