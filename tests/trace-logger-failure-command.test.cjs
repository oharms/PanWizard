/**
 * What a traced tool failure says (field reports 2026-12-23, triage F1 and F2).
 *
 * Fourteen projects found that a failed call was traced with the first line it printed
 * (a grep match, a table header, a date stamp, a lone `{`) and never the command that
 * ran, and twelve that a search or comparison answering "no" (grep exit 1) was counted
 * as an error. The failure now carries the head of the command that ran, the message
 * is the line that reads as the error, and exit 1 from a search or comparison is counted
 * apart as an expected exit.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { extractToolFailures, classifyToolError, expectsNonZeroExit } = require('../hooks/pan-trace-logger.js');

let n = 0;
/** One assistant tool call and its failed result, as Claude Code writes them. */
function call(name, input, resultText) {
  const id = `toolu_fixture_${++n}`;
  return [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: [{ type: 'text', text: resultText }] }] } },
  ];
}

const HOME = 'C:\\Users\\someone';
const PROJECT = 'C:\\work\\proj';

describe('a traced tool failure names what ran and what failed', () => {
  test('the four field cases: the message is the error line, not the first output line, and the command head is kept', () => {
    const records = [
      ...call('Bash', { command: 'grep -rn TODO src && node build.js' }, 'Exit code 2\nsrc/a.js:3: // TODO tidy\nError: Cannot find module \'./missing\''),
      ...call('Bash', { command: 'date -u; npm run migrate' }, 'Exit code 1\nTue Dec 23 12:00:00 UTC 2026\nfatal: migration 7 failed to apply'),
      ...call('Bash', { command: 'node -e "JSON.parse(x)" data.json' }, 'Exit code 1\n{\nSyntaxError: Unexpected token } in JSON at position 41'),
      ...call('Bash', { command: 'python tools/report.py' }, 'Exit code 1\nloading rows\nTraceback (most recent call last):\n  File "tools/report.py", line 9'),
    ];
    const out = extractToolFailures(records, HOME, PROJECT);
    assert.equal(out.toolErrors, 4);
    const byCmd = Object.fromEntries(out.groups.map((g) => [g.cmdHead, g.message]));
    assert.equal(byCmd['grep -rn TODO src && node build.js'], "Error: Cannot find module './missing'");
    assert.equal(byCmd['date -u; npm run migrate'], 'fatal: migration 7 failed to apply');
    assert.equal(byCmd['node -e "JSON.parse(x)" data.json'], 'SyntaxError: Unexpected token } in JSON at position 41');
    assert.equal(byCmd['python tools/report.py'], 'Traceback (most recent call last):');
  });

  test('with no line that reads as an error, the first output line is still the message', () => {
    assert.deepEqual(classifyToolError('Exit code 3\nsomething odd happened\nand more'), { errorClass: 'exit_code', exitCode: 3, message: 'something odd happened' });
  });

  test('an edit that failed names its file', () => {
    const out = extractToolFailures(call('Edit', { file_path: 'C:\\work\\proj\\src\\app.js', old_string: 'a', new_string: 'b' }, '<tool_use_error>String to replace not found in file.</tool_use_error>'), HOME, PROJECT);
    assert.equal(out.groups[0].cmdHead, './src/app.js'.replace(/\//g, '\\'));
    assert.equal(out.groups[0].errorClass, 'edit_precondition');
  });

  test('the command head is redacted and capped like the message', () => {
    const secret = ['sk', 'fixture0123456789abcdef'].join('-');
    const out = extractToolFailures(call('Bash', { command: `curl -H "Authorization: Bearer ${secret}" https://api.example.com/v1?key=abc ${'x'.repeat(300)}` }, 'Exit code 7\ncurl: (7) Failed to connect'), HOME, PROJECT);
    const head = out.groups[0].cmdHead;
    assert.ok(!head.includes(secret), head);
    assert.ok(head.length <= 120, `length ${head.length}`);
  });

  test('credentials a command carries are redacted before the head is cut', () => {
    const pw = ['hun', 'ter2'].join('');
    const tok = ['ghp', '_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6'].join('');
    const cmd = 'GITHUB_TOKEN=abcdEFGH1234 PGPASSWORD=' + pw + ' curl -u admin:s3cr3tpass https://user:pw@example.com/x --password=' + pw + ' && mysql -pTopSecret';
    const head = extractToolFailures(call('Bash', { command: cmd }, 'Exit code 1\nerror: denied'), HOME, PROJECT).groups[0].cmdHead;
    for (const leak of ['abcdEFGH1234', pw, 's3cr3tpass', 'user:pw@', 'TopSecret']) assert.ok(!head.includes(leak), leak + ' in ' + head);
    const straddle = extractToolFailures(call('Bash', { command: 'x'.repeat(105) + ' ' + tok }, 'Exit code 1\nerror: bad'), HOME, PROJECT).groups[0].cmdHead;
    assert.ok(!straddle.includes('ghp_a1B2'), straddle);
    assert.equal(extractToolFailures(call('Bash', { command: 'mkdir -p build && make' }, 'Exit code 2\nmake: *** error'), HOME, PROJECT).groups[0].cmdHead, 'mkdir -p build && make');
  });

  test('the same failure from two different commands is two groups', () => {
    const records = [
      ...call('Bash', { command: 'npm test' }, 'Exit code 1\nError: 3 tests failed'),
      ...call('Bash', { command: 'npm run lint' }, 'Exit code 1\nError: 3 tests failed'),
    ];
    assert.equal(extractToolFailures(records, HOME, PROJECT).groups.length, 2);
  });
});

describe('exit 1 from a search or comparison is an expected exit, not an error', () => {
  test('grep, rg, diff, cmp, test and git diff --quiet answering no are counted apart', () => {
    const records = [
      ...call('Bash', { command: 'git log --oneline | grep -q fixup' }, 'Exit code 1'),
      ...call('Bash', { command: 'rg -n "TODO" src' }, 'Exit code 1'),
      ...call('Bash', { command: 'diff -u a.txt b.txt' }, 'Exit code 1\n--- a.txt\n+++ b.txt'),
      ...call('Bash', { command: 'test -f build/out.js' }, 'Exit code 1'),
      ...call('Bash', { command: 'git diff --quiet HEAD -- src' }, 'Exit code 1'),
      ...call('Bash', { command: 'npm test' }, 'Exit code 1\nError: 1 test failed'),
    ];
    const out = extractToolFailures(records, HOME, PROJECT);
    assert.equal(out.expectedExits, 5);
    assert.equal(out.toolErrors, 1);
    assert.deepEqual(out.groups.map((g) => g.cmdHead), ['npm test']);
  });

  test('exit 2 from grep is still an error (a missing file, a bad pattern)', () => {
    const out = extractToolFailures(call('Bash', { command: 'grep -q bar missing.txt' }, 'Exit code 2\ngrep: missing.txt: No such file or directory'), HOME, PROJECT);
    assert.equal(out.expectedExits, 0);
    assert.equal(out.toolErrors, 1);
    assert.equal(out.groups[0].errorClass, 'exit_code');
  });

  test('a search that is not the last step does not excuse the step after it', () => {
    assert.equal(expectsNonZeroExit('grep -q x f && npm test'), false);
    assert.equal(expectsNonZeroExit('npm test | grep -q passed'), false, 'grep answering no may mean the tests failed');
    assert.equal(expectsNonZeroExit('git log --oneline | grep -q fixup'), true);
    assert.equal(expectsNonZeroExit('grep -q x f\nnpm run build'), false, 'a later line may be what failed');
    assert.equal(expectsNonZeroExit('npm run build && grep -q ok out.txt'), false);
    assert.equal(expectsNonZeroExit('node build.js; diff a b'), false);
    assert.equal(expectsNonZeroExit('set -o pipefail; cat f | grep x'), false);
    assert.equal(expectsNonZeroExit('LC_ALL=C grep -c x f'), true);
    assert.equal(expectsNonZeroExit(null), false);
    assert.equal(expectsNonZeroExit('git diff HEAD'), false);
  });
});
