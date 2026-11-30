/* ============================================================
   DebtFree Coach — Blueprint cover-name tests.
   The guest (/debt-free-date) flow collects an optional first
   name before the $19 checkout and carries it through the order
   payload into buildBlueprintDataFromParts, so the PDF cover
   prints "Prepared for <name>". With no name, the cover data
   must carry NO placeholder — the header prints just the date.
   (Regression: the fallback used to be the literal word "there",
   so guest PDFs shipped reading "Prepared for there".)
   ============================================================ */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dfc-blueprint-name-'));
process.env.DB_PATH = path.join(tmp, 'test.db');

const bp = require('../blueprint');

/* The public example set from /debt-free-date (page prefill minimums). */
const EXAMPLE = {
  debts: [
    { id: 'd0', name: 'Store card', balance: 3400, apr: 26.99, min: 95 },
    { id: 'd1', name: 'Credit card', balance: 7800, apr: 21.99, min: 195 },
    { id: 'd2', name: 'Personal loan', balance: 6500, apr: 11.49, min: 145 },
    { id: 'd3', name: 'Second card', balance: 4100, apr: 24.99, min: 110 },
  ],
  extra: 200,
  strategy: 'avalanche',
};

test('guest data with a first name carries it into the cover data', () => {
  const data = bp.buildBlueprintDataFromParts({ ...EXAMPLE, name: 'Alex' });
  assert.ok(data, 'expected a printable plan');
  assert.equal(data.name, 'Alex');
});

test('guest first name is trimmed and whitespace-collapsed', () => {
  const data = bp.buildBlueprintDataFromParts({ ...EXAMPLE, name: '  Alex   ' });
  assert.equal(data.name, 'Alex');
});

test('guest data without a name carries no placeholder text', () => {
  for (const missing of [undefined, null, '', '   ']) {
    const data = bp.buildBlueprintDataFromParts({ ...EXAMPLE, name: missing });
    assert.ok(data, 'expected a printable plan');
    assert.equal(data.name, '', `name=${JSON.stringify(missing)} must yield empty cover name`);
    assert.notEqual(data.name.toLowerCase(), 'there');
  }
  const noKey = bp.buildBlueprintDataFromParts({ ...EXAMPLE });
  assert.equal(noKey.name, '');
});

test('blueprint PDF still generates with and without a name', async () => {
  const named = await bp.generateBlueprintPDF(
    bp.buildBlueprintDataFromParts({ ...EXAMPLE, name: 'Alex' }));
  const anon = await bp.generateBlueprintPDF(
    bp.buildBlueprintDataFromParts({ ...EXAMPLE }));
  for (const pdf of [named, anon]) {
    assert.ok(Buffer.isBuffer(pdf) && pdf.length > 1000, 'expected a real PDF buffer');
    assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-');
  }
});
