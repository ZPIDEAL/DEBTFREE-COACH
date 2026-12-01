/* ============================================================
   DebtFree Coach — 0% APR promo period tests.
   A debt may carry promoUntil ('YYYY-MM', the LAST month at 0%).
   The engine must charge 0% interest through that month and the
   stated APR after it, and the Blueprint schedule must agree
   with the shared simulator exactly (the standing invariant).
   Expected values below were hand-computed with an independent
   amortization loop before the engine change was written.
   ============================================================ */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const P = require('../shared/payoff');
const { buildBlueprintDataFromParts } = require('../blueprint');

const round2 = n => Math.round(n * 100) / 100;

test('effectiveApr: 0 inside the promo window, stated APR after it', () => {
  const d = { apr: 28.74, promoUntil: P.monthKey(3) };
  assert.equal(P.effectiveApr(d, 1), 0);
  assert.equal(P.effectiveApr(d, 3), 0);
  assert.equal(P.effectiveApr(d, 4), 28.74);
  assert.equal(P.effectiveApr({ apr: 28.74 }, 1), 28.74);
  assert.equal(P.effectiveApr({ apr: 28.74, promoUntil: null }, 1), 28.74);
});

test('full promo: zero interest, balance / payment months', () => {
  const debts = [{ id: 'a', name: 'Card', balance: 1200, apr: 24, min: 100, promoUntil: P.monthKey(24) }];
  const sim = P.simulatePayoff(debts, 0, 'avalanche');
  assert.equal(sim.months, 12);
  assert.equal(round2(sim.interest), 0);
});

test('no promo: unchanged legacy math ($1,200 @ 24%, $100 min)', () => {
  const debts = [{ id: 'a', name: 'Card', balance: 1200, apr: 24, min: 100 }];
  const sim = P.simulatePayoff(debts, 0, 'avalanche');
  assert.equal(sim.months, 14);
  assert.equal(round2(sim.interest), 185.98);
});

test('promo ending mid-plan: interest only after the promo window', () => {
  const debts = [{ id: 'a', name: 'Card', balance: 3000, apr: 30, min: 100, promoUntil: P.monthKey(3) }];
  const sim = P.simulatePayoff(debts, 50, 'avalanche');
  assert.equal(sim.months, 26);
  assert.equal(round2(sim.interest), 812.09);
  const noPromo = P.simulatePayoff([{ id: 'a', name: 'Card', balance: 3000, apr: 30, min: 100 }], 50, 'avalanche');
  assert.equal(noPromo.months, 29);
  assert.equal(round2(noPromo.interest), 1210.78);
  assert.ok(sim.interest < noPromo.interest, 'promo must reduce total interest');
});

test('avalanche order: a card in its 0% window is not the first target', () => {
  const debts = [
    { id: 'promo', name: 'Promo card', balance: 2000, apr: 29.99, min: 60, promoUntil: P.monthKey(6) },
    { id: 'plain', name: 'Plain card', balance: 2000, apr: 19.99, min: 60 },
  ];
  const order = P.priorityOrder(debts, 'avalanche');
  assert.equal(order[0].id, 'plain');
});

test('blueprint data matches the simulator with a promo debt', () => {
  const debts = [
    { id: 'd0', name: 'Promo card', balance: 3000, apr: 30, min: 100, promoUntil: P.monthKey(3) },
    { id: 'd1', name: 'Loan', balance: 2500, apr: 11.5, min: 90 },
  ];
  const data = buildBlueprintDataFromParts({ name: 'Test', debts, extra: 50, strategy: 'avalanche' });
  const sim = P.simulatePayoff(P.activeDebts(debts), 50, 'avalanche');
  assert.equal(data.plan.months, sim.months);
  assert.equal(data.plan.interest, round2(sim.interest));
  assert.equal(data.debts[0].promoUntil, P.monthKey(3));
});

test('invalid promoUntil values are ignored by the blueprint normalizer', () => {
  const debts = [{ id: 'd0', name: 'Card', balance: 1000, apr: 20, min: 50, promoUntil: 'not-a-date' }];
  const data = buildBlueprintDataFromParts({ name: 'Test', debts, extra: 0, strategy: 'avalanche' });
  assert.equal(data.debts[0].promoUntil, null);
});
