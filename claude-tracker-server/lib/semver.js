'use strict';

// Strict semver (optionally with a pre-release tag). The value is later embedded in
// `npm install -g <pkg>@<version>` on clients, so anything else must be rejected.
const SEMVER = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z][0-9A-Za-z.-]{0,30})?$/;

function isValidVersion(v) {
  return typeof v === 'string' && SEMVER.test(v);
}

module.exports = { isValidVersion };
