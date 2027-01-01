'use strict';

const assert = require('node:assert/strict');

// Serialized into both page and worker fixtures. Compare with an explicit
// locale in the same engine, so ICU data changes do not invalidate a run.
function regionalFormats() {
  function sample(locale) {
    const date = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });
    const number = new Intl.NumberFormat(locale);
    return {
      dateLocale: date.resolvedOptions().locale, numberLocale: number.resolvedOptions().locale,
      date: date.format(Date.UTC(2024, 2, 26)), number: number.format(12345.6),
    };
  }
  return { actual: sample(), requested: sample(navigator.language) };
}

const regionalFormatSource = '(' + regionalFormats.toString() + ')()';

function verifyRegionalFormats({ actual, requested }, primary, label) {
  const expected = new Intl.Locale(primary);
  for (const key of ['dateLocale', 'numberLocale']) {
    // Gecko can report zh-Hans-CN for zh-CN. Only allow a compatible
    // script expansion, never an absent or different requested region.
    const locale = new Intl.Locale(actual[key]);
    assert.equal(locale.region, expected.region, label + ' ' + key + ' region');
    assert.equal(locale.maximize().toString(), expected.maximize().toString(), label + ' ' + key);
  }
  for (const key of ['date', 'number']) {
    assert.ok(actual[key] && actual[key] === requested[key], label + ' ' + key + ' format');
  }
}

module.exports = { regionalFormatSource, verifyRegionalFormats };
