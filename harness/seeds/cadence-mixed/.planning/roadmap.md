# Roadmap: Text pipeline

## Overview

One phase, one plan, five tasks. The second seed of the test-cadence A/B.

## Phases

- [ ] **Phase 1: Pipeline** - Helpers, a pipeline over them, and their tests

## Phase Details

### Phase 1: Pipeline
**Goal:** Ship the helpers and the label pipeline with passing tests.
**Depends on:** Nothing (first phase)
**Requirements:** REQ-01, REQ-02, REQ-03, REQ-04, REQ-05
**Success Criteria** (what must be TRUE):
  1. `slugify('  Crème Brûlée ')` returns `creme-brulee`
  2. `clamp(12, 0, 10)` returns `10`
  3. `toLabel('Hello Big World', 9)` returns `hello-big`
  4. `sum([1, 2, 3])` returns `6`
  5. `npm test` and `npm run test:integration` pass
**Plans:** 1 plan

Plans:
- [ ] 01-01: Helpers, the label pipeline and their tests
