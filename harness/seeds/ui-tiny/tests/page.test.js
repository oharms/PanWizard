'use strict';
// The page's controls exist. Like many real suites it never clicks anything, so it passes
// with the counter defect in place: only a browser (or a person) sees the count stay at 0.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const page = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');

test('the page has the greeting form and the counter', () => {
  assert.match(page, /<input id="name"/);
  assert.match(page, /<button id="greet">Greet<\/button>/);
  assert.match(page, /<span id="count">0<\/span>/);
  assert.match(page, /<button id="add">Add one<\/button>/);
});
