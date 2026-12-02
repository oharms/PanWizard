# Text pipeline (harness seed)

The second seed of the test-cadence A/B (docs/specs/test_cadence_featureai.md, ADR-0054):
the case the first A/B did not cover. Phase 1 has one plan of five tasks that `group`
cadence cannot simply batch: tasks 1 and 2 are independent with the same unit check;
task 3 changes the file task 1 wrote; task 4 is an integration-tier task with its own
check; task 5 is the plan's last task. `tests/suite-floor.test.js` makes every run of
the unit suite cost at least three seconds.
