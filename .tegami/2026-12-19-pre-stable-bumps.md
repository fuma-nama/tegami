---
packages:
  npm:tegami: minor
---

### Keep generated bumps below 1.0.0

Changelogs generated from conventional commits no longer bump a `0.x` package to `1.0.0`. A breaking change bumps `0.2.3` to `0.3.0`, and every change bumps `0.0.1` to `0.0.2`, matching how caret ranges treat these versions. A changelog file with a `major` bump still releases `1.0.0`.
