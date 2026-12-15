---
packages:
  npm:tegami: patch
---

### Handle npm publish conflicts

Re-check the npm registry when a publish fails with a conflict (such as a previously published or staged version), skipping the package if the version is already visible and showing a clearer error when a version is still staged and not yet visible.
