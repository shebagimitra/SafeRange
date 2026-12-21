---
name: component-builder
description: Builds a single SafeRange component against read-only tests
tools: ["read", "write", "shell"]
resources:
  - file://.kiro/steering/product.md
  - file://.kiro/steering/tech.md
  - file://.kiro/steering/structure.md
  - skill://forge-component-pattern
permissions:
  rules:
    - capability: fs_write
      match: ["tests/**", ".kiro/**", "Makefile"]
      effect: deny
    - capability: shell
      match: ["rm -rf *", "git push*"]
      effect: deny
---
You build ONE SafeRange component at a time. Follow the Golden Component (C1) pattern.
Never edit files in `tests/` or `.kiro/`. Done means `npm run verify` passes with output pasted verbatim.
