/* ============================================================
   DebtFree Coach — coach tests (node --test).
   Regression checks on the original rule-based replies, plus the
   virtual-coach companion replies (Nov 28, 2026): every personal
   figure is asserted against simulatePayoff on the same fixture,
   so the coach can never drift from the plan math.
   ============================================================ */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const P = require('../shared/payoff');
const { coachReply, planContext, companionBrief } = require('../shared/coach');
const AI = require('../ai-coach');

/* Fixture: snowball client with one debt already eliminated and
   two logged payments. */
const profile = {
  name: 'Casey', extra: 150, strategy: 'snowball',
  savings: 500, expenses: 2000, has401k: 'no', match: 'unknown',
};
const debts = [
  { id: '1', name: 'Store Card', balance: 600, apr: 26.99, min: 25 },
  { id: '2', name: 'Credit Card', balance: 7800, apr: 21.99, min: 156 },
  { id: '3', name: 'Personal Loan', balance: 6500, apr: 11.49, min: 141 },
  { id: '4', name: 'Old Card', balance: 0, apr: 19.99, min: 30 },
];
const payments = [{ amount: 200 }, { amount: 150 }];
const ctx = { profile, debts, payments };

const sim = P.simulatePayoff(P.activeDebts(debts), profile.extra, profile.strategy);
const order = P.priorityOrder(P.activeDebts(debts), profile.strategy);
const target = order[0];

/* ---------- regression: original replies still work ---------- */

test('regression: what-if reply gives a debt-free date', () => {
  const r = coachReply('What if I pay $200 extra?', ctx);
  assert.match(r, /Debt-free/);
  assert.ok(!AI.isFallbackReply(r));
});

test('regression: avalanche vs snowball comparison', () => {
  const r = coachReply('Avalanche vs snowball?', ctx);
  assert.match(r, /Avalanche/);
  assert.match(r, /Snowball/);
});

test('regression: gibberish hits the generic fallback (AI routing signal)', () => {
  const r = coachReply('zxqv wobble flibberty', ctx);
  assert.ok(AI.isFallbackReply(r));
});

test('regression: invest reply is education-only, names no products', () => {
  const r = coachReply('Should I invest or pay debt?', ctx);
  assert.match(r, /APR/);
  assert.ok(!/buy (a|the|some)|ticker/i.test(r));
});

/* ---------- companion: plan context math ---------- */

test('planContext: target, next win, roll, saved — all from the simulator', () => {
  const pc = planContext(profile, debts, payments);
  assert.equal(pc.target.id, target.id);
  assert.equal(pc.nextWin.debt.id, target.id); // target is paid off first in this fixture
  assert.equal(pc.nextWin.month, sim.payoff[target.id]);
  // Roll = next debt's minimum + extra + minimums freed by the target's payoff month
  const freed = P.activeDebts(debts)
    .filter(d => (sim.payoff[d.id] || Infinity) <= sim.payoff[target.id])
    .reduce((a, d) => a + d.min, 0);
  assert.equal(pc.roll.amount, pc.roll.next.min + profile.extra + freed);
  const base = P.simulatePayoff(P.activeDebts(debts), 0, profile.strategy);
  assert.equal(Math.round(pc.savedVsMinimums), Math.round(base.interest - sim.interest));
  assert.equal(pc.eliminated.length, 1);
  assert.equal(pc.paidLogged, 350);
});

/* ---------- companion: the new personal replies ---------- */

test('next win: names the soonest-paid-off debt with its payoff month', () => {
  const r = coachReply("What's my next win?", ctx);
  assert.ok(r.includes('Store Card'), r);
  assert.ok(r.includes(P.monthName(sim.payoff['1'])), r);
});

test('named debt: "when will the Store Card be paid off?" answers from the sim', () => {
  const r = coachReply('When will the Store Card be paid off?', ctx);
  assert.ok(r.includes('Store Card'), r);
  assert.ok(r.includes(P.monthName(sim.payoff['1'])), r);
  assert.ok(r.includes('month 4'), r);
});

test('"this card" resolves to the current target debt', () => {
  const r = coachReply('When will this card be paid off?', ctx);
  assert.ok(r.includes(target.name), r);
  assert.ok(r.includes(P.monthName(sim.payoff[target.id])), r);
});

test('roll: states the exact amount that lands on the next debt', () => {
  const pc = planContext(profile, debts, payments);
  const r = coachReply("What happens when it's paid off — where does the money roll?", ctx);
  assert.ok(r.includes(P.money(pc.roll.amount)), r);
  assert.ok(r.includes(pc.roll.next.name), r);
  assert.match(r, /no card company does the roll for you/i);
});

/* ---------- companion: natural phrasing (Nov 28, 2026) ----------
   Clients say "paid off", never "when does this card die". Every
   natural phrasing must land on the right companion reply, and no
   reply may describe a debt as dying/dead. */

test('natural phrasings: "when is / am I done with / finish paying" hit the payoff-date reply', () => {
  for (const q of [
    'When is this card paid off?',
    'When am I done with this card?',
    'When do I finish paying off the Store Card?',
    'When will the Store Card be paid off?',
  ]) {
    const r = coachReply(q, ctx);
    assert.ok(r.includes('Store Card'), `${q} -> ${r}`);
    assert.ok(r.includes(P.monthName(sim.payoff['1'])), `${q} -> ${r}`);
  }
});

test('natural phrasings: "next payoff / paid off next" hit the next-win reply', () => {
  for (const q of ["What's my next payoff?", 'Which debt gets paid off next?']) {
    const r = coachReply(q, ctx);
    assert.ok(r.includes('Store Card'), `${q} -> ${r}`);
    assert.ok(r.includes(P.monthName(sim.payoff['1'])), `${q} -> ${r}`);
  }
});

test('natural phrasing: "what happens when it\'s paid off?" hits the roll reply', () => {
  const pc = planContext(profile, debts, payments);
  const r = coachReply("What happens when it's paid off?", ctx);
  assert.ok(r.includes(P.money(pc.roll.amount)), r);
  assert.ok(r.includes(pc.roll.next.name), r);
  assert.match(r, /doesn't move on its own/i);
});

test('no reply describes a debt as dying or dead', () => {
  const dieWording = /\b(die|dies|died|dying|dead)\b/i;
  const questions = [
    "What's my next win?",
    "What's my next payoff?",
    'Which debt gets paid off next?',
    'When will this card be paid off?',
    'When is the Store Card paid off?',
    'When am I done with this card?',
    "What happens when it's paid off?",
    'Talk me through a rough month',
    'How am I doing?',
    'I use Afterpay a lot',
    'Should I invest or pay debt?',
  ];
  for (const q of questions) {
    const r = coachReply(q, ctx);
    assert.ok(!dieWording.test(r), `${q} -> ${r}`);
  }
  assert.ok(!dieWording.test(companionBrief(ctx)), 'brief must not use die wording');
});

test('rough month: date and interest cost match an independent rough simulation', () => {
  // Replicate the rough month independently: one interest+minimums
  // month with no extra, then the normal simulation resumes.
  const ds = P.activeDebts(debts).map(d => ({ ...d }));
  let interest = 0;
  ds.forEach(d => { const i = d.balance * d.apr / 100 / 12; d.balance += i; interest += i; });
  ds.forEach(d => { if (d.balance > 0.005) { d.balance -= Math.min(d.min, d.balance); if (d.balance < 0.005) d.balance = 0; } });
  const rest = P.simulatePayoff(ds, profile.extra, profile.strategy);
  const roughMonths = rest.months + 1;
  const roughInterest = interest + rest.interest;

  const r = coachReply('Talk me through a rough month', ctx);
  assert.ok(r.includes(P.monthName(roughMonths)), r);
  assert.ok(r.includes(P.money(Math.max(0, Math.round(roughInterest - sim.interest)))), r);
  assert.match(r, /minimums only for one month|minimums only \(pausing/i);
});

test('progress: includes eliminated debts and logged payments', () => {
  const r = coachReply('How am I doing?', ctx);
  assert.ok(r.includes('Old Card'), r);
  assert.ok(r.includes('$350'), r);
  assert.ok(r.includes(P.monthName(sim.months)), r);
});

test('companion brief: personal greeting from real numbers', () => {
  const b = companionBrief(ctx);
  assert.ok(b.includes('Casey'), b);
  assert.ok(b.includes(target.name), b);
  assert.ok(b.includes(P.monthName(sim.months)), b);
  assert.ok(b.includes(P.money(Math.round(planContext(profile, debts, payments).savedVsMinimums))), b);
  assert.ok(b.includes('Old Card'), b);
});

test('companion replies stay honest when the plan stalls', () => {
  const stalledProfile = { ...profile, extra: 0 };
  const stalledDebts = [{ id: '9', name: 'Big Card', balance: 25000, apr: 29, min: 200 }];
  const r = coachReply("What's my next win?", { profile: stalledProfile, debts: stalledDebts, payments: [] });
  assert.match(r, /never reach zero|needs a fix/i);
  const b = companionBrief({ profile: stalledProfile, debts: stalledDebts, payments: [] });
  assert.match(r.length > 0 ? b : '', /doesn't close|do not cover|don't cover/i);
});

/* ---------- AI fallback summary: personal, but private ---------- */

test('planSummary: per-debt picture + progress, never name or email', () => {
  const plan = {
    months: sim.months, interest: Math.round(sim.interest * 100) / 100,
    payoff: sim.payoff, totalDebt: P.totalDebt(debts), totalMins: P.totalMins(debts),
    extra: profile.extra, strategy: profile.strategy,
  };
  const s = AI.planSummary(profile, debts, plan, payments);
  assert.ok(s.includes('Store Card'), s);
  assert.ok(s.includes(P.monthName(sim.payoff['1'])), s); // target payoff date present
  assert.match(s, /Interest saved vs paying minimums only/);
  assert.match(s, /350/); // logged payments total
  assert.ok(s.includes('Old Card'), s); // eliminated debt named
  assert.ok(!s.includes('Casey'), 'summary must never carry the client name');
  assert.ok(!/@/.test(s), 'summary must never carry an email');
});
