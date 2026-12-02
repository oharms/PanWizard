# Text utilities (harness seed)

The seed of the test-cadence A/B (docs/specs/test_cadence_featureai.md, C6). Phase 1 has
one plan of four independent tasks: four small string and number helpers, each in its own
file with its own test, each verified with `npm test`. `tests/suite-floor.test.js` waits
three seconds, so every run of the suite costs at least that: the cadence shows in the
timings, not only in the counts.
