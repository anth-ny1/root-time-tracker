/**
 * @file Entry-point shim so `node --test tests/` works on every Node 22 build.
 *
 * Node 22.22 resolves a directory argument to `--test` as a module to execute
 * rather than a directory to search, so `node --test tests/` fails with
 * `Cannot find module .../tests` unless the directory itself resolves. This
 * file is that resolution target: Node loads it as the test file and it pulls
 * in the real suites.
 *
 * It is deliberately not named `*.test.js`, so a Node build that *does* walk
 * the directory (or the `node --test "tests/**\/*.test.js"` invocation) picks
 * up the suites directly and never runs them twice. Adding a new test file
 * means adding one import line here.
 */

import './engine.test.js';
