# Text pipeline

## What This Is

Small text helpers and a pipeline that combines them, used as a fixed seed for PAN's
behavioural harness. The plan's tasks overlap on purpose: one revisits an earlier file,
one is checked by an integration test.

## Core Value

Every task produces working code and a passing test.

## Constraints

- Zero dependencies. Tests use `node --test` only.
- Plain CommonJS.
