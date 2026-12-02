'use strict';

// Stands in for a real suite's start-up and run time, so each run of `npm test` costs
// at least three seconds. Do not remove: the A/B measures time in tests.
const test = require('node:test');

test('suite floor', async () => {
  await new Promise((resolve) => setTimeout(resolve, 3000));
});
