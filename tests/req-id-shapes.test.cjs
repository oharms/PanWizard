/**
 * Requirement ids with segments and dotted numbers parse everywhere (field reports
 * 2026-12-23, F15): `REQ-DAT-01.03` matched none of the requirement parsers.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { REQ_ID_RE } = require('../pan-wizard-core/bin/lib/constants.cjs');
const { parseRequirements } = require('../pan-wizard-core/bin/lib/requirements-lint.cjs');

describe('one requirement id pattern', () => {
  test('accepts the shapes projects use, rejects what is not an id', () => {
    for (const id of ['AUTH-01', 'REQ-DAT-01.03', 'SEC2-7', 'REQ-DAT-PII-4.1.2']) assert.ok(REQ_ID_RE.test(id), id);
    for (const id of ['auth-01', 'REQ-', 'REQ-DAT', '01-AUTH', 'REQ-01.']) assert.ok(!REQ_ID_RE.test(id), id);
  });

  test('parseRequirements reads a segmented, dotted id', () => {
    const reqs = parseRequirements('## v1\n\n- [ ] **REQ-DAT-01.03**: WHEN a record is erased THE SYSTEM SHALL remove its copies\n- [x] **AUTH-01**: WHEN a user logs in THE SYSTEM SHALL start a session\n');
    assert.deepEqual(reqs.map((r) => r.id), ['REQ-DAT-01.03', 'AUTH-01']);
  });
});
