'use strict';
// Once-per-run global setup (jest calls it once per run, never per test file). The used-database guard
// itself is the ONE shared module below, shared with the mcp-server vitest run; this entry only hands it
// this package's `pg` Client. It does nothing unless MANDREL_TEST_REQUIRE_FRESH_DB=1.
const { Client } = require('pg');
const guard = require('../shared/testDbFreshGuard.cjs');

module.exports = async function globalSetup() {
  await guard.enforce({ Client });
};
