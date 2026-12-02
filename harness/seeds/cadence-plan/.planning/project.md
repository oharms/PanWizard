# Text utilities

## What This Is

Four small helpers (`slugify`, `clamp`, `capitalize`, `sum`), used as a fixed seed for
PAN's behavioural harness. Each helper is one file and one test, so an executor can build
them in any grouping and every task still has one observable outcome.

## Core Value

Every task produces one helper and its passing test.

## Constraints

- Zero dependencies. Tests use `node --test` only.
- Plain CommonJS.
