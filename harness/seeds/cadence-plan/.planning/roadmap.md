# Roadmap: Text utilities

## Overview

One phase, one plan, four helpers. The seed for the test-cadence A/B: the project is
complete when all four helpers exist with passing tests.

## Phases

- [ ] **Phase 1: Helpers** - Implement four helpers with tests

## Phase Details

### Phase 1: Helpers
**Goal:** Ship the four helpers with passing `node --test` coverage.
**Depends on:** Nothing (first phase)
**Requirements:** REQ-01, REQ-02, REQ-03, REQ-04
**Success Criteria** (what must be TRUE):
  1. `slugify('  Hello World ')` returns `hello-world`
  2. `clamp(12, 0, 10)` returns `10` and `clamp(-1, 0, 10)` returns `0`
  3. `capitalize('ada')` returns `Ada`
  4. `sum([1, 2, 3])` returns `6` and `sum([])` returns `0`
  5. `npm test` passes with a test for each helper
**Plans:** 1 plan

Plans:
- [ ] 01-01: Implement the four helpers with their tests
