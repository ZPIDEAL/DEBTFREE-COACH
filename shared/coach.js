/* ============================================================
   DebtFree Coach v2 — rule-based, data-aware coach.
   Pure function: coachReply(message, {profile, debts}) -> HTML string.
   No DOM here; the browser and server both call it.
   Ported exactly from v1's coach logic.
   ============================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./payoff'));
  } else {
    root.DFCCoach = factory(root.DFCPayoff);
  }
}(typeof self !== 'undefined' ? self : this, function (P) {
  'use strict';

  const { esc, money, monthName, activeDebts, totalDebt, totalMins, priorityOrder, simulatePayoff } = P;

  const CHIPS = [
    'What if I pay $200 extra?',
    "What's my next win?",
    'Avalanche vs snowball?',
    'How am I doing?',
    'Talk me through a rough month',
    'Should I invest or pay debt?',
    'Why do I keep overspending?',
    'Motivate me 💪'
  ];

  /* ---------- personal plan context (virtual coach companion) ----------
     One computed picture of the client's real plan, shared by the
     companion replies and the activation brief. Every figure comes
     from simulatePayoff on the client's stored debts — nothing here
     is estimated or invented. `payments` is the logged-payment
     history (the server passes it; demo mode may omit it). */
  function planContext(profile, debts, payments) {
    const p = profile || {};
    const all = Array.isArray(debts) ? debts : [];
    const active = activeDebts(all);
    const strategy = p.strategy || 'avalanche';
    const extra = p.extra || 0;
    const sim = simulatePayoff(active, extra, strategy);
    const base = simulatePayoff(active, 0, strategy);
    const order = priorityOrder(active, strategy);
    const target = order[0] || null;
    const eliminated = all.filter(d => !(Number(d.balance) > 0.005));
    const pays = Array.isArray(payments) ? payments : [];
    const paidLogged = pays.reduce((a, x) => a + (Number(x.amount) || 0), 0);
    const payoffMonth = d => sim.payoff[String(d.id)] || null;
    /* Next win = the active debt projected to be paid off soonest. */
    let nextWin = null;
    for (const d of active) {
      const m = payoffMonth(d);
      if (m && (!nextWin || m < nextWin.month)) nextWin = { debt: d, month: m };
    }
    /* What rolls onto the next target when the current target is paid off:
       the next debt's own minimum + the plan's extra + every minimum
       freed by debts already gone by then — the simulator's own math.
       No card company does this roll for the client. */
    let roll = null;
    if (target) {
      const tMonth = payoffMonth(target);
      if (tMonth) {
        const freed = active
          .filter(d => (payoffMonth(d) || Infinity) <= tMonth)
          .reduce((a, d) => a + d.min, 0);
        const next = order.find(d =>
          String(d.id) !== String(target.id) && (payoffMonth(d) || Infinity) > tMonth) || null;
        if (next) roll = { next, amount: next.min + extra + freed, month: tMonth };
      }
    }
    return {
      strategy, extra, active, order, target, sim, base,
      total: totalDebt(all), totalActive: totalDebt(active),
      eliminated, paymentsCount: pays.length, paidLogged,
      nextWin, roll, payoffMonth,
      savedVsMinimums: (!sim.stalled && !base.stalled)
        ? Math.max(0, base.interest - sim.interest) : null,
    };
  }

  /* One month at minimums only, then the plan resumes — mirrors the
     payoff engine's loop for that first month, then defers to it. */
  function simulateRoughMonth(debts, extra, strategy) {
    const ds = activeDebts(debts).map(d => ({ ...d }));
    let interest = 0;
    ds.forEach(d => { const i = d.balance * d.apr / 100 / 12; d.balance += i; interest += i; });
    ds.forEach(d => {
      if (d.balance > 0.005) { d.balance -= Math.min(d.min, d.balance); if (d.balance < 0.005) d.balance = 0; }
    });
    const rest = simulatePayoff(ds, extra, strategy);
    return { months: rest.stalled ? Infinity : rest.months + 1, interest: interest + rest.interest, stalled: rest.stalled };
  }

  /* The activation greeting: a personal status brief built entirely
     from the client's real numbers. Used by POST /api/coach/activate
     (server) — the client's name appears only here, inside their own
     app session; it is never sent to the AI provider. */
  function companionBrief(ctx) {
    const p = (ctx && ctx.profile) || {};
    const name = esc(p.name || 'friend');
    const c = planContext(p, ctx && ctx.debts, ctx && ctx.payments);
    if (!c.active.length) {
      return c.eliminated.length
        ? `Hey ${name} — your virtual coach is on. 🎙️<br><br>And here's the best part: <strong>you have no active debts left.</strong> Every balance on your list is at zero. From here I can help you point that freed-up money at investing — ask me about index funds or your Roth whenever you're ready.`
        : `Hey ${name} — your virtual coach is on. 🎙️<br><br>Add your first debt on the Plan tab and I'll build your personal brief from your real numbers — payoff order, dates, and your next win.`;
    }
    const lines = [
      `Hey ${name} — your virtual coach is on. 🎙️ Here's where you stand:`,
      '',
      `💳 Still to go: <strong>${money(c.totalActive)}</strong> across ${c.active.length} debt${c.active.length === 1 ? '' : 's'} (${c.strategy} order)`,
    ];
    if (c.target) {
      const tm = c.payoffMonth(c.target);
      lines.push(`🎯 Current target: <strong>${esc(c.target.name)}</strong> — ${money(c.target.balance)} at ${c.target.apr}% APR${tm ? `, gone <strong>${monthName(tm)}</strong>` : ''}`);
    }
    if (c.nextWin && (!c.target || String(c.nextWin.debt.id) !== String(c.target.id))) {
      lines.push(`🏆 Next win: <strong>${esc(c.nextWin.debt.name)}</strong> — paid off <strong>${monthName(c.nextWin.month)}</strong>. That's your next celebration`);
    }
    if (!c.sim.stalled) {
      lines.push(`📅 Debt-free: <strong>${monthName(c.sim.months)}</strong> — ${c.sim.months} month${c.sim.months === 1 ? '' : 's'} to go`);
      if (c.savedVsMinimums !== null) lines.push(`💸 Your plan saves <strong>${money(c.savedVsMinimums)}</strong> in interest vs. paying minimums only`);
    } else {
      lines.push(`📅 Honest note: at the current payment level the math doesn't close yet — the minimums don't cover the interest. Ask me "what if I pay $X extra?" and we'll find the number that gives you a real date.`);
    }
    if (c.eliminated.length) lines.push(`✅ Already eliminated: <strong>${c.eliminated.map(d => esc(d.name)).join(', ')}</strong>`);
    if (c.paidLogged > 0) lines.push(`🧾 You've logged <strong>${money(c.paidLogged)}</strong> in payments so far — that's real ground covered`);
    lines.push('', `Ask me "What's my next win?", "When will this card be paid off?", or tap the mic and talk to me. I'm with you the whole way.`);
    return lines.join('<br>');
  }

  function coachReply(input, ctx) {
    const t = String(input || '').toLowerCase();
    const p = ctx.profile, debts = ctx.debts || [];
    const name = esc(p.name || 'friend');
    const total = totalDebt(debts);
    const plan = simulatePayoff(activeDebts(debts), p.extra || 0, p.strategy || 'avalanche');
    const hiApr = debts.length ? Math.max(...debts.map(d => d.apr)) : 0;
    const order = priorityOrder(activeDebts(debts), p.strategy || 'avalanche');
    const target = order[0];
    /* Personal plan picture for the companion replies below. */
    const pc = planContext(p, debts, ctx.payments);

    const has = (...ws) => ws.some(w => t.includes(w));
    const numMatch = t.match(/\$?\s*(\d[\d,]*)\s*(extra|more|additional|a month)/) || t.match(/what if.*?\$?\s*(\d[\d,]*)/);
    const num = n => parseInt(String(n).replace(/,/g, ''), 10);

    /* what-if extra payment */
    if (has('what if', 'whatif') || (numMatch && has('extra', 'pay'))) {
      const x = numMatch ? num(numMatch[1]) : 200;
      if (!(x > 0)) return `Give me a number, ${name} — like "what if I pay $200 extra?"`;
      const alt = simulatePayoff(activeDebts(debts), x, p.strategy);
      const base = simulatePayoff(activeDebts(debts), 0, p.strategy);
      if (!isFinite(alt.months)) return `Even with ${money(x)}/mo extra, your minimums don't cover the interest right now — the balance would keep growing. We need a bigger number or a call to your creditors about hardship options. Want to try a larger amount?`;
      const saved = Math.max(0, base.interest - alt.interest);
      return `With <strong>${money(x)}/mo extra</strong> (${p.strategy}):<br>📅 Debt-free <strong>${monthName(alt.months)}</strong> (${alt.months} months)<br>💸 Interest saved vs. minimums: <strong>${money(saved)}</strong><br><br>That's the power of extra payments, ${name}. Want me to make ${money(x)} your new monthly target?`;
    }
    /* windfall */
    if (has('bonus', 'windfall', 'refund', 'inheritance', 'came into', 'extra cash', 'stimulus')) {
      const m = t.match(/\$?\s*(\d[\d,]*)/);
      if (!m) return `Nice — found money is a debt-killer. How much are we talking? (e.g. "I got a $1,500 bonus")`;
      const amt = num(m[1]);
      const ds = activeDebts(debts).map(d => ({ ...d }));
      const pri = priorityOrder(ds, p.strategy);
      let left = amt;
      for (const d of pri) { if (left <= 0) break; const pay = Math.min(left, d.balance); d.balance -= pay; left -= pay; }
      const alt = simulatePayoff(ds, p.extra, p.strategy);
      const saved = Math.max(0, plan.interest - alt.interest);
      return `If you throw that <strong>${money(amt)}</strong> at your debt (${p.strategy} order):<br>📅 New debt-free date: <strong>${isFinite(alt.months) ? monthName(alt.months) : '—'}</strong><br>💸 Interest saved: <strong>${money(saved)}</strong><br><br>Lump sums are the fastest shortcut there is, ${name}. Do it before lifestyle creep finds it. 😄`;
    }
    /* invest vs debt */
    if (has('invest')) {
      if (hiApr >= 15) return `With a <strong>${hiApr}% APR</strong> in the mix, ${name}: paying that down is a guaranteed ${hiApr}% return. The stock market has averaged ~10% with plenty of down years. <strong>Kill the high-APR debt first</strong> — then invest. The one exception: still grab your full 401(k) employer match if you have one. That's free money.`;
      if (hiApr >= 10) return `Your highest APR is <strong>${hiApr}%</strong> — right on the borderline. The textbook move: finish debts above ~10% first (guaranteed return), then split extra cash between remaining debt and investing. Check the "Debt vs. Investing" lesson in the Academy for the full math.`;
      return `Good news, ${name} — your highest APR is ${hiApr}%, so you're in the zone where investing while finishing debt makes sense. Keep minimums on everything, then split extra cash: some to debt, some automated into diversified index funds in a tax-advantaged account. The Academy's investing track walks you through it.`;
    }
    /* 401k / match */
    if (has('401', '403b', 'tsp', 'match')) {
      if (p.has401k === 'yes' && p.match !== 'yes') return `You told me you're <strong>not getting your full match</strong>, ${name} — that's the first thing to fix. A 100% match is an instant 100% return; nothing else you do with money beats it. Bump your contribution to the full match amount, then attack debt with the rest.`;
      return `The 401(k) match is free money, ${name} — often 50–100% of your contribution. Always contribute enough to capture 100% of it before sending extra to debt. Open the "Free Money" lesson in the Academy for the details.`;
    }
    /* roth */
    if (has('roth')) return `Roth = pay tax now, never pay tax on the growth. For most people starting out, a <strong>Roth IRA</strong> is the classic first investing account: tax-free growth, and you can withdraw contributions (not earnings) anytime without penalty. Annual limits apply — the Academy's Roth lesson has the details.`;
    /* index funds */
    if (has('index', 'etf', 's&p', 'diversif', 'mutual fund')) return `Index funds = owning a slice of hundreds of companies in one purchase. Why they work: instant diversification, tiny fees (look for expense ratios under ~0.2%), and no stock-picking needed — most pros fail to beat the index anyway. Automate a fixed amount each paycheck and let time do the work. Full lesson in the Academy. 📚`;
    /* emergency fund */
    if (has('emergency', 'rainy day', 'safety net')) return p.savings >= 1000
      ? `You've got ${money(p.savings)} saved — nice, that covers your starter safety net, ${name}. 🛟 Once debt is gone, grow it to 3–6 months of expenses (${money(p.expenses * 3)}–${money(p.expenses * 6)} for you) in a separate high-yield savings account.`
      : `You have ${money(p.savings)} saved, ${name}. Priority one: build a <strong>$1,000 starter safety net</strong> in a separate savings account — before extra debt payments. It stops the next surprise bill from becoming new 24% APR debt.`;
    /* APR explainer */
    if (has('what is apr', 'apr mean', "what's apr")) return `APR = Annual Percentage Rate — the yearly cost of borrowing. A 24% APR on a $4,000 balance costs you roughly <strong>$80/month in interest alone</strong> ($4,000 × 24% ÷ 12). That's why minimum payments feel like running on a treadmill. 🏃`;
    /* minimum payment trap */
    if (has('minimum', 'min payment', 'only the min')) return `Minimum payments are designed to keep you in debt, ${name} — on a high-APR card they can be 90%+ interest. Your minimums total about <strong>${money(totalMins(debts))}/mo</strong>. Every dollar above that attacks principal directly. Try the what-if slider on your Plan tab and watch the interest melt. 📉`;
    /* autopay / automatic payments */
    if (has('autopay', 'auto-pay', 'auto pay', 'automatic', 'automate')) return `Yes — automate it, ${name}. ⚙️ Set <strong>automatic payments for at least the minimum on every debt</strong>, timed a day or two after payday. Why it matters:<br><br>1️⃣ You never miss a due date — no $30 late fees, no penalty APR hikes<br>2️⃣ On-time payments protect your payment history (the biggest slice of a credit score)<br>3️⃣ Your plan keeps working in your busiest, most distracted months<br><br>Two guardrails: keep a small <strong>buffer in checking</strong> so autopay never overdrafts, and check the first automated statement to confirm it actually ran. Want to go further? Automate your extra payment to <strong>${target ? esc(target.name) : 'your top target'}</strong> too — then the whole plan runs itself. Set it up and claim your ⚙️ Autopilot badge on the Plan tab!<br><br>Not comfortable with autopay? Grab <strong>calendar reminders</strong> from the Plan tab instead — monthly alerts 3 days and 1 day before each payment, ready for Google, Apple, or Outlook calendars.`;
    /* ---- virtual coach companion: personal plan questions ---- */
    /* next win */
    if (has('next win', 'first to go', 'paid off first', 'paid off next', 'first payoff', 'next payoff', "what's my next payoff", 'which debt gets paid off next', 'next milestone', 'next debt gone')) {
      if (!pc.active.length) return `Nothing left to win, ${name} — every debt is at zero. 🎉`;
      if (pc.nextWin) return `Your next win is <strong>${esc(pc.nextWin.debt.name)}</strong> 🏆 — ${money(pc.nextWin.debt.balance)} at ${pc.nextWin.debt.apr}% APR, projected to hit zero in <strong>${monthName(pc.nextWin.month)}</strong> (${pc.nextWin.month} month${pc.nextWin.month === 1 ? '' : 's'} from now). Circle that month, ${name} — that's your next celebration.`;
      return `Your plan needs a fix before I can call the next win, ${name} — at the current payment level the balances never reach zero. Ask me a what-if with an extra amount and we'll put a date on it.`;
    }
    /* when is a specific debt paid off? (named in the message, or "this card" = current target) */
    const namedDebt = pc.active.find(d => d.name && String(d.name).length >= 3 && t.includes(String(d.name).toLowerCase()));
    const askedDebt = namedDebt || (has('this card', 'this debt', 'my card', 'my target', 'that card', 'that debt') ? pc.target : null);
    if (askedDebt && has('when', 'gone', 'paid off', 'pay off', 'be paid', 'payoff', 'zero', 'done', 'done with', 'finish paying', 'finished paying', 'finish')) {
      const m = pc.payoffMonth(askedDebt);
      if (m) return `<strong>${esc(askedDebt.name)}</strong> (${money(askedDebt.balance)} at ${askedDebt.apr}% APR) is projected to hit zero in <strong>${monthName(m)}</strong> — month ${m} of your ${pc.strategy} plan.${pc.target && String(askedDebt.id) === String(pc.target.id) && pc.roll ? ` And when it's paid off, <strong>${money(pc.roll.amount)}/mo</strong> rolls onto <strong>${esc(pc.roll.next.name)}</strong> — ask me "what happens when it's paid off?" for that part.` : ''}`;
      return `On the current plan, <strong>${esc(askedDebt.name)}</strong> never reaches zero, ${name} — the payment level is too low for the math to close. A what-if with more extra will show you the version where it gets paid off.`;
    }
    /* what happens when the target is paid off — the roll */
    if (has('roll it', 'roll the', 'rolling', 'rolls to', 'roll onto', 'what happens when', 'what happens after', 'frees up', 'free up', 'goes to the next', 'move it to the next')) {
      if (!pc.target) return `No active debts, ${name} — there's nothing left to roll. 🎉`;
      const tm = pc.payoffMonth(pc.target);
      if (!tm) return `First we need the math to close, ${name} — right now your target <strong>${esc(pc.target.name)}</strong> never reaches zero at this payment level, so there's no roll to plan yet. A what-if with an extra amount is the fix.`;
      if (!pc.roll) return `When <strong>${esc(pc.target.name)}</strong> is paid off in <strong>${monthName(tm)}</strong>, that's the finish line, ${name} — it's your last active debt. Its ${money(pc.target.min)} minimum plus your ${money(pc.extra)} extra becomes money you keep (or invest) every month from then on. 🎉`;
      return `Here's where the plan accelerates, ${name}. 🚀 When <strong>${esc(pc.target.name)}</strong> is paid off in <strong>${monthName(pc.roll.month)}</strong>, its ${money(pc.target.min)} minimum doesn't disappear — it moves to the next debt. From that month, <strong>${esc(pc.roll.next.name)}</strong> gets <strong>${money(pc.roll.amount)}/mo</strong> (its own ${money(pc.roll.next.min)} minimum + your ${money(pc.extra)} extra + every freed minimum). That's why every debt you pay off makes the next one go faster.<br><br>The one catch: <strong>no card company does the roll for you.</strong> When a card is paid off, its payment doesn't move on its own — you move that payment onto the next debt yourself, that same week.`;
    }
    /* rough month: one month at minimums only, then the plan resumes */
    if (has('rough month', 'tight month', 'bad month', 'hard month', 'tough month', 'minimums only', 'minimums-only', 'skip the extra', 'skip extra', "can't pay extra", 'cant pay extra', "can't do extra", 'one month off', 'skip a month')) {
      if (!pc.active.length) return `No debts, no rough-month math, ${name} — you're clear. 🎉`;
      if (pc.sim.stalled) return `Real talk, ${name}: your plan is already at the edge — the minimums alone don't cover the interest, so there's no extra payment to pause. A rough month for you means protecting the minimums themselves: pay every one on time, and if that's at risk, call the creditor <em>before</em> the due date and ask about a hardship program. Then let's find any extra amount to give this plan a real date.`;
      if (pc.extra <= 0) return `You're already running at minimums only, ${name} — so a rough month doesn't change your plan; there's no extra payment to pause. Your debt-free date stays <strong>${monthName(pc.sim.months)}</strong>. The lever for you is finding any extra at all — even $25 moves the date.`;
      const rough = simulateRoughMonth(debts, pc.extra, pc.strategy);
      if (!isFinite(rough.months)) return `I ran your numbers, ${name}, and one minimums-only month actually breaks the plan's math — the balances wouldn't recover. That tells us your extra payment is load-bearing. Protect it if you possibly can; if a month is truly impossible, pay every minimum on time and let's rebuild the plan together the month after.`;
      const delta = rough.months - pc.sim.months;
      const extraInterest = Math.max(0, Math.round(rough.interest - pc.sim.interest));
      return delta > 0
        ? `Deep breath, ${name} — here's the real math on one rough month. 💛<br><br>If you pay <strong>minimums only for one month</strong> (pause the ${money(pc.extra)} extra, then restart it):<br>📅 Debt-free moves from <strong>${monthName(pc.sim.months)}</strong> to <strong>${monthName(rough.months)}</strong> — about ${delta} month${delta === 1 ? '' : 's'} later<br>💸 Extra interest cost: about <strong>${money(extraInterest)}</strong><br><br>That's it. Not a disaster, not a derailment — a small, known price. Pay every minimum on time (that part is non-negotiable — it protects you from late fees and penalty APRs), pause the extra without guilt, and restart it next month. A rough month is a detour, not the end of the road.`
        : `Good news, ${name} 💛 — I ran it: one month at minimums only (pausing your ${money(pc.extra)} extra, then restarting it) <strong>doesn't even move your debt-free date</strong>. It stays <strong>${monthName(pc.sim.months)}</strong>, and the extra interest is only about ${money(extraInterest)}. Pay every minimum on time, take the month you need, and restart the extra next month. Your plan can absorb this.`;
    }
    /* avalanche vs snowball */
    if (has('avalanche', 'snowball', 'which first', 'which debt', 'what order', 'strategy')) {
      const a = simulatePayoff(activeDebts(debts), p.extra, 'avalanche'), s = simulatePayoff(activeDebts(debts), p.extra, 'snowball');
      const diff = (isFinite(a.interest) && isFinite(s.interest)) ? Math.max(0, s.interest - a.interest) : 0;
      return `<strong>Avalanche ⚡</strong> (highest APR first): cheapest, fastest. <strong>Snowball ⛄</strong> (smallest balance first): quick wins, more motivation.<br><br>On <em>your</em> numbers, avalanche saves about <strong>${money(diff)}</strong> in interest vs. snowball. You're on <strong>${p.strategy}</strong> now — switch anytime on the Plan tab. Both beat minimums by a mile.`;
    }
    /* slipped / discouraged */
    if (has('slip', 'missed', 'late payment', 'fell off', 'gave up', 'discourag', 'depress', 'ashamed', 'embarrass')) {
      return `Hey — breathe, ${name}. 💛 One missed payment or rough month doesn't erase your plan; it just moves the date. Here's the reset:<br><br>1️⃣ Make at least the minimums <em>today</em> to stop fees<br>2️⃣ Call the creditor — hardship programs exist and they want your money, not your fees<br>3️⃣ Re-run your plan tomorrow with fresh eyes<br><br>If debt ever feels unmanageable, nonprofit credit counselors (like NFCC member agencies) help for free or nearly free. No shame in getting a co-pilot.`;
    }
    /* ---- behavioral traps: the habits that build unmanageable debt ---- */
    /* emotional spending */
    if (!has('motivat') && has('emotional', 'overspend', 'stress spend', 'stressed', 'boredom', 'bored', 'retail therapy', 'shopping when', 'sad spend')) {
      return `The spending usually isn't about the thing, ${name} — it's about the feeling underneath. That's not a character flaw; it's how brains are wired. The fix isn't willpower, it's a pause:<br><br>🛑 <strong>The 24-hour rule:</strong> want it? Wait a day. Still want it tomorrow? Then it was a real want, not a feeling.<br>📝 <strong>Name it first:</strong> "I'm stressed, not under-accessorized." Feelings pass faster once they're named.<br>🔁 <strong>Swap the hit:</strong> the dopamine comes from the <em>buying</em>, not the owning — a walk, a finished chore, or a call with someone you like gives the same lift for free.<br><br>For one week, jot down what you were feeling before each unplanned purchase. You'll see your pattern — and patterns can be redesigned. What's been triggering yours lately?`;
    }
    /* lifestyle inflation / keeping up */
    if (has('lifestyle', 'keeping up', 'deserve it', 'i deserve', 'lifestyle creep')) {
      return `Lifestyle inflation is the quietest debt-builder there is, ${name} — every raise becomes a nicer car, a bigger place, a fancier brunch, and the debt-free date never moves closer. Try the <strong>50/50 rule</strong>: half of every raise, bonus, or new income goes to your debt target; you keep the other half to enjoy. You still feel the raise — but your finish line moves too.<br><br>The reframe: it's not "I can't have nice things." It's "I'm buying my freedom date first, then the nice things with cash." Which upgrade has been tempting you most? Let's run what killing it does to your date. 📅`;
    }
    /* money avoidance */
    if (has('afraid', 'scared to look', 'head in the sand', 'avoid looking', "haven't looked", 'too scared', 'anxiety about money')) {
      return `You're not alone in this, ${name} — most people with growing debt avoid looking at it, and avoiding it is exactly what lets it grow. Here's the way back in:<br><br>📅 <strong>The 10-minute money date:</strong> same time every week, just <em>look</em> — balances, due dates, nothing else. No fixing, no judging. Looking is the brave part; the numbers are just numbers.<br><br>Your debt grows in the dark and shrinks the moment you turn the light on. You already did the hardest part by opening this app. Want to do this week's money date together right now?`;
    }
    /* BNPL stacking */
    if (has('afterpay', 'klarna', 'affirm', 'bnpl', 'pay in 4', 'buy now pay later', 'split it into payments')) {
      return `Buy-now-pay-later feels like free money because each plan is "only" $35 — but six plans at once is a $210 invisible bill with four different due dates, ${name}. That's the stacking trap.<br><br>Do this today:<br>1️⃣ List every active split-payment plan with its remaining payments<br>2️⃣ Add the total — that's a real debt; add it to your list in the app so your plan sees it<br>3️⃣ New rule: <strong>no new split payments until the existing ones are paid off</strong><br><br>BNPL isn't evil — it's just debt wearing a friendly costume. Once it's all in one place, your payoff order handles it like everything else. How many active plans do you have right now?`;
    }
    /* social pressure spending */
    if (has('fomo', 'peer pressure', 'keeping up with', 'brunch', 'everyone else is', 'they all have', "can't afford the trip", 'girls trip', 'bachelor')) {
      return `Real talk, ${name}: most people respect a boundary way more than we fear they'll judge it. And the brunch you can't afford is forgotten in a week — the interest on it isn't. Keep these in your pocket:<br><br>💬 <strong>"Not in the budget this month — next time!"</strong> (a complete sentence, no apology needed)<br>💬 <strong>"I'll sit this one out, but let's do [cheaper thing] Saturday?"</strong> — you keep the friendship, skip the bill<br><br>The people worth keeping don't keep score on your spending. And every "no" to a $80 brunch is $80 closer to never needing to say no again. Which invitation has been stressing you out?`;
    }
    /* all-or-nothing thinking */
    if (has('blew it', 'ruined everything', 'all or nothing', 'messed up', 'off the wagon', 'one mistake', 'whats the point')) {
      return `Your plan isn't glass, ${name} — it's a road. One detour doesn't total the car. Let's do the actual math instead of the shame math: a $200 overspend on a $20,000 payoff plan moves your debt-free date by roughly <strong>two weeks</strong> — not to "never."<br><br>The danger was never the slip; it's the story "I already blew it, so why bother" — <em>that's</em> what turns $200 into $2,000. So:<br>1️⃣ Log what happened (no judgment, just data)<br>2️⃣ Look at your date — it's still there<br>3️⃣ Keep driving<br><br>Perfection was never the plan. Persistence is. What tripped you up?`;
    }
    /* procrastination */
    if (has('procrastinat', "i'll start", 'i will start', 'someday', 'start tomorrow', "haven't started", 'never get around')) {
      return `Here's the secret about motivation, ${name}: it follows action, it doesn't come before it. You don't need to feel ready — you need a first step so small it feels silly:<br><br>⏱️ <strong>The 10-minute start:</strong> enter just <em>one</em> debt in the app. That's it. One debt, ten minutes, done.<br><br>Starting imperfectly beats planning perfectly, because "someday" has no debt-free date and today does. Your date is already calculated — it's just waiting for you to start the clock. Want to enter that first debt together right now?`;
    }
    /* progress */
    if (has('how am i', 'progress', 'status', 'am i doing')) {
      const progressLines = `${pc.eliminated.length ? `<br>✅ Debts eliminated so far: <strong>${pc.eliminated.length}</strong> (${pc.eliminated.map(d => esc(d.name)).join(', ')})` : ''}${pc.paidLogged > 0 ? `<br>🧾 Payments you've logged: <strong>${money(pc.paidLogged)}</strong>` : ''}${pc.nextWin ? `<br>🏆 Next win: <strong>${esc(pc.nextWin.debt.name)}</strong> — gone ${monthName(pc.nextWin.month)}` : ''}`;
      return isFinite(plan.months)
        ? `You're on track, ${name}! 💪<br>💳 Remaining: <strong>${money(total)}</strong><br>📅 Debt-free: <strong>${monthName(plan.months)}</strong> (${plan.months} months)<br>💸 Total interest ahead: <strong>${money(plan.interest)}</strong>${progressLines}<br><br>${target ? `Current target: <strong>${esc(target.name)}</strong> (${money(target.balance)} at ${target.apr}% APR).` : 'Every debt is cleared!'}`
        : `Right now your minimums don't cover the monthly interest, ${name} — the balance would grow. Let's fix the math: can you find any extra monthly amount, or should we talk about calling creditors for hardship rates?`;
    }
    /* debt-free date */
    if (has('debt-free', 'debt free', 'when will', 'when am i done', 'finish', 'payoff date'))
      return isFinite(plan.months)
        ? `On your current plan (${p.strategy}, ${money(p.extra)}/mo extra): <strong>${monthName(plan.months)}</strong> — ${plan.months} months from now, with ${money(plan.interest)} in total interest. Want to see it sooner? Ask "what if I pay $X extra?"`
        : `At minimums only, the math doesn't close right now, ${name}. Tell me any extra monthly amount and I'll give you a real date.`;
    /* motivation */
    if (has('motivat', 'encourage', 'inspire', 'keep going', 'tired', 'burnout', 'quit'))
      return `${name}, remember: every payment is buying back your future income. 💪<br><br>You're <strong>${money(total)}</strong> in debt today — but you're also ${money(totalMins(debts) + (p.extra || 0))}/mo closer every single month. Future-you is already grateful. One payment at a time. What's one small win we can log today?`;
    /* which debt first (generic) */
    if (has('which') && has('debt'))
      return target ? `Attack <strong>${esc(target.name)}</strong> first — ${money(target.balance)} at ${target.apr}% APR. That's your ${p.strategy} target. Minimums on everything else, every spare dollar here.` : `You're debt-free, ${name}! Time to point that payment at investing. 🎉`;
    /* greeting */
    if (/^(hi|hey|hello|yo|sup|good (morning|afternoon|evening))\b/.test(t))
      return `Hey ${name}! 👋 Ask me things like:<br>• "What if I pay $300 extra?"<br>• "Should I invest or pay debt?"<br>• "How am I doing?"<br>• "I got a $1,000 bonus — where should it go?"`;
    if (has('thank')) return `Anytime, ${name}! That's what I'm here for. 💪`;
    if (has('help', 'what can you'))
      return `I can:<br>📊 Run <strong>what-if scenarios</strong> ("what if I pay $300 extra?")<br>🏆 Call your <strong>next win</strong> and each debt's payoff date from your plan<br>💰 Tell you where a <strong>windfall</strong> hits hardest<br>⚖️ Explain <strong>avalanche vs snowball</strong> on your numbers<br>📈 Teach <strong>investing basics</strong> matched to your situation<br>💛 Talk you through a <strong>rough month</strong> — with the real cost in dates and dollars<br>📝 Log payments from the Plan tab<br><br>Try one!`;
    /* fallback */
    return `Hmm, I'm a debt + investing-education coach, ${name} — money questions are my whole thing, but I didn't quite catch that one. 🤔<br><br>Try: "What if I pay $250 extra?", "Should I invest or pay debt?", or tap a suggestion below.`;
  }

  return { CHIPS, coachReply, planContext, companionBrief };
}));
