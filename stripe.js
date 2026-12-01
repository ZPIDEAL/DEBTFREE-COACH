/* ============================================================
   DebtFree Coach v2 — Stripe billing.
   $9.99/month recurring subscription with a 7-DAY FREE TRIAL:
   card is collected at checkout, the first charge happens 7 days
   later, and cancelling during the trial means never being charged.
   All keys come from environment variables only.
   ============================================================ */
'use strict';

const crypto = require('crypto');
const store = require('./db');

const SECRET = process.env.STRIPE_SECRET_KEY || '';
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const PRICE_ID = process.env.STRIPE_PRICE_ID || '';
const SAVE20_COUPON = process.env.STRIPE_SAVE20_COUPON || '';
const ANNUAL_PRICE_ID = process.env.STRIPE_ANNUAL_PRICE_ID || '';
const APP_URL = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');

const BLUEPRINT_CENTS = 1900; // $19 one-time

/* ---------- Virtual Coach upgrade ($5/mo add-on) ----------
   Price approved by Chris Nov 28, 2026: $5/month on top of the
   $9.99 base subscription = $14.99/month total. The code DEFAULT
   is 500 (cents) so no dashboard step is needed to sell at $5;
   COACH_UPGRADE_PRICE_CENTS in the environment overrides it.
   The Stripe price itself is created once by the server (see
   ensureCoachPriceId) — STRIPE_COACH_PRICE_ID may pin an existing
   price id instead. */
const COACH_UPGRADE_PRICE_CENTS = (() => {
  const v = Number(process.env.COACH_UPGRADE_PRICE_CENTS);
  return Number.isFinite(v) && v > 0 ? Math.round(v) : 500;
})();
const COACH_PRICE_LOOKUP_KEY = 'dfc_voice_coach_monthly';
const COACH_PRODUCT_NAME = 'DebtFree Coach — Voice Coach Add-on';
const COACH_PRICE_ID_ENV = process.env.STRIPE_COACH_PRICE_ID || '';
const COACH_PRICE_SETTING_KEY = 'stripe_coach_price_id';
let coachPriceIdCache = null;

const configured = () => Boolean(SECRET && PRICE_ID);

let stripe = null;
if (SECRET) {
  stripe = require('stripe')(SECRET);
}

const iso = unixTs => (unixTs ? new Date(unixTs * 1000).toISOString() : null);

/* ---------- test-access accounts: billing is disabled ----------
   Accounts created by the /test-access/<token> link (users.is_test)
   carry a local-only subscription; NO Stripe object exists for
   them. Every Stripe-touching handler checks this first and
   answers with a friendly message instead of a real Stripe call
   or a confusing "no customer found" error. */
const TEST_BILLING_ERROR = 'This is a test account — billing is disabled, so there is nothing to charge or change here.';
function testBillingBlocked(req, res) {
  if (req.user && store.isTestUser(req.user.user_id)) {
    res.status(403).json({ error: TEST_BILLING_ERROR, testAccount: true });
    return true;
  }
  return false;
}

function subToRow(sub) {
  return {
    stripe_customer_id: typeof sub.customer === 'string' ? sub.customer : sub.customer.id,
    stripe_subscription_id: sub.id,
    status: sub.status,
    trial_end: iso(sub.trial_end),
    current_period_end: iso(sub.current_period_end),
    cancel_at_period_end: !!sub.cancel_at_period_end,
  };
}

/* POST /api/billing/checkout — start (or restart) the subscription. */
async function createCheckout(req, res) {
  if (testBillingBlocked(req, res)) return;
  if (!configured()) {
    return res.status(503).json({
      error: 'Online checkout is not configured yet (Stripe keys missing). ' +
             'The owner needs to add STRIPE_SECRET_KEY and STRIPE_PRICE_ID on the server.',
    });
  }
  try {
    const userId = req.user.user_id;
    const existing = store.getSubscription(userId);
    let customerId = existing && existing.stripe_customer_id;

    if (!customerId) {
      const customer = await stripe.customers.create({
        email: req.user.email,
        metadata: { userId: String(userId) },
      });
      customerId = customer.id;
      store.upsertSubscription(userId, { stripe_customer_id: customerId, status: 'incomplete' });
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      line_items: [{ price: PRICE_ID, quantity: 1 }],
      subscription_data: {
        trial_period_days: 7, // 7-day free trial, card collected upfront
        metadata: { userId: String(userId) },
      },
      success_url: `${APP_URL}/app?subscribed=1`,
      cancel_url: `${APP_URL}/?billing=cancelled`,
      metadata: { userId: String(userId) },
    });
    res.json({ url: session.url });
  } catch (e) {
    console.error('Stripe checkout error:', e.message);
    res.status(502).json({ error: 'Could not start checkout. Please try again.' });
  }
}

/* POST /api/billing/portal — self-serve cancel / manage payment method. */
async function createPortal(req, res) {
  if (testBillingBlocked(req, res)) return;
  if (!SECRET) {
    return res.status(503).json({ error: 'Billing portal is not configured yet (Stripe keys missing).' });
  }
  const sub = store.getSubscription(req.user.user_id);
  if (!sub || !sub.stripe_customer_id) {
    return res.status(400).json({ error: 'No billing customer found for this account yet.' });
  }
  try {
    const portal = await stripe.billingPortal.sessions.create({
      customer: sub.stripe_customer_id,
      return_url: `${APP_URL}/app`,
    });
    res.json({ url: portal.url });
  } catch (e) {
    console.error('Stripe portal error:', e.message);
    res.status(502).json({ error: 'Could not open the billing portal. Please try again.' });
  }
}

/* ---------- cancel-save flow ---------- */

function activeSubRow(userId) {
  const s = store.getSubscription(userId);
  if (!s || !s.stripe_subscription_id) return null;
  if (!['trialing', 'active', 'past_due'].includes(s.status)) return null;
  if (s.cancel_at_period_end) return null;
  return s;
}

/* GET /api/billing/save-offer — is the customer eligible for a save offer? */
async function saveOfferStatus(req, res) {
  if (req.user && store.isTestUser(req.user.user_id)) {
    return res.json({
      eligible: false, downsellAvailable: false,
      downsellConfigured: Boolean(SAVE20_COUPON && ANNUAL_PRICE_ID),
      blueprintOwned: store.hasBlueprintPurchase(req.user.user_id),
      testAccount: true,
    });
  }
  const sub = activeSubRow(req.user.user_id);
  const offer = store.getSaveOffer(req.user.user_id);
  res.json({
    eligible: !!sub,
    downsellAvailable: !!sub && !(offer && offer.downsell_used),
    downsellConfigured: Boolean(SAVE20_COUPON && ANNUAL_PRICE_ID),
    blueprintOwned: store.hasBlueprintPurchase(req.user.user_id),
  });
}

/* POST /api/billing/downsell {choice: 'monthly'|'annual'} — apply the
   too-expensive save offer. One use per customer, enforced in the DB. */
async function applyDownsell(req, res) {
  if (testBillingBlocked(req, res)) return;
  if (!SECRET) return res.status(503).json({ error: 'Billing is not configured yet.' });
  const choice = req.body && req.body.choice;
  if (choice !== 'monthly' && choice !== 'annual') {
    return res.status(400).json({ error: 'Pick monthly or annual.' });
  }
  const sub = activeSubRow(req.user.user_id);
  if (!sub) return res.status(400).json({ error: 'No active subscription to discount.' });
  const offer = store.getSaveOffer(req.user.user_id);
  if (offer && offer.downsell_used) {
    return res.status(400).json({ error: 'This one-time offer was already used on this account.' });
  }
  try {
    if (choice === 'monthly') {
      if (!SAVE20_COUPON) return res.status(503).json({ error: 'Discount is not configured yet.' });
      // 20% off forever -> $9.99 becomes $7.99/mo on all future invoices.
      await stripe.subscriptions.update(sub.stripe_subscription_id, { coupon: SAVE20_COUPON });
    } else {
      if (!ANNUAL_PRICE_ID) return res.status(503).json({ error: 'Annual plan is not configured yet.' });
      const live = await stripe.subscriptions.retrieve(sub.stripe_subscription_id);
      const itemId = live.items.data[0] && live.items.data[0].id;
      if (!itemId) return res.status(502).json({ error: 'Could not read the current subscription.' });
      await stripe.subscriptions.update(sub.stripe_subscription_id, {
        items: [{ id: itemId, price: ANNUAL_PRICE_ID }],
        proration_behavior: 'create_prorations',
      });
    }
    store.markDownsellUsed(req.user.user_id);
    // Refresh the local subscription row from Stripe.
    const updated = await stripe.subscriptions.retrieve(sub.stripe_subscription_id);
    store.upsertSubscription(req.user.user_id, subToRow(updated));
    res.json({ ok: true, choice });
  } catch (e) {
    console.error('Downsell error:', e.message);
    res.status(502).json({ error: 'Could not apply the offer. Please try again.' });
  }
}

/* POST /api/billing/cancel {reason} — cancel at end of the billing period.
   The cancel button stays available through every step of the save flow. */
async function cancelSubscription(req, res) {
  if (testBillingBlocked(req, res)) return;
  if (!SECRET) return res.status(503).json({ error: 'Billing is not configured yet.' });
  const valid = ['too_expensive', 'not_using', 'other'];
  const reason = valid.includes(req.body && req.body.reason) ? req.body.reason : 'other';
  const s = store.getSubscription(req.user.user_id);
  if (!s || !s.stripe_subscription_id) {
    return res.status(400).json({ error: 'No subscription found for this account.' });
  }
  try {
    const updated = await stripe.subscriptions.update(s.stripe_subscription_id, {
      cancel_at_period_end: true,
    });
    store.upsertSubscription(req.user.user_id, subToRow(updated));
    store.recordCancelReason(req.user.user_id, reason);
    res.json({ ok: true, cancelAt: iso(updated.cancel_at || updated.current_period_end) });
  } catch (e) {
    console.error('Cancel error:', e.message);
    res.status(502).json({ error: 'Could not cancel. Please try again or contact support.' });
  }
}

/* ---------- Virtual Coach upgrade: price + purchase + sync ---------- */

/* The coach add-on price id WITHOUT creating anything: env pin,
   in-memory cache, or the id persisted in app_settings when the
   price was first created. Returns null when the price has never
   been created (then no subscription can carry the add-on item,
   so webhook sync has nothing to match and leaves flags alone). */
function getKnownCoachPriceId() {
  if (COACH_PRICE_ID_ENV) return COACH_PRICE_ID_ENV;
  if (coachPriceIdCache) return coachPriceIdCache;
  const saved = store.getSetting(COACH_PRICE_SETTING_KEY);
  if (saved) { coachPriceIdCache = saved; return saved; }
  return null;
}

/* Ensure a recurring $COACH_UPGRADE_PRICE_CENTS/mo USD price exists
   for the coach add-on, creating the dedicated product + price via
   the site's own Stripe key on first use. The price carries a
   stable lookup_key so a lost local record can re-find it; the id
   is persisted in app_settings and cached in memory. */
async function ensureCoachPriceId() {
  const known = getKnownCoachPriceId();
  if (known) return known;
  const found = await stripe.prices.list({
    lookup_keys: [COACH_PRICE_LOOKUP_KEY], active: true, limit: 1,
  });
  let price = (found.data || []).find(p =>
    p.unit_amount === COACH_UPGRADE_PRICE_CENTS && p.currency === 'usd'
    && p.recurring && p.recurring.interval === 'month');
  if (!price) {
    const product = await stripe.products.create({
      name: COACH_PRODUCT_NAME,
      description: 'Voice companion coach add-on for a DebtFree Coach subscription.',
      metadata: { dfc_key: 'voice_coach_addon' },
    });
    price = await stripe.prices.create({
      product: product.id,
      currency: 'usd',
      unit_amount: COACH_UPGRADE_PRICE_CENTS,
      recurring: { interval: 'month' },
      lookup_key: COACH_PRICE_LOOKUP_KEY,
      metadata: { dfc_key: 'voice_coach_addon' },
    });
  }
  coachPriceIdCache = price.id;
  store.setSetting(COACH_PRICE_SETTING_KEY, price.id);
  return price.id;
}

/* Does this Stripe subscription carry the coach add-on item? */
function subHasCoachItem(sub, priceId) {
  if (!sub || !priceId || !sub.items || !Array.isArray(sub.items.data)) return false;
  return sub.items.data.some(it => it && it.price && it.price.id === priceId);
}

/* Single source of truth for the entitlement: the client has the
   coach while their subscription is trialing/active AND carries
   the add-on item. Anything else (item removed in the portal,
   past_due, canceled, unpaid…) locks the voice coach again.
   coach_activated is left as recorded — it just has no effect
   while the entitlement is off. Used by the purchase flow and by
   the webhook handlers; exported for tests. */
function syncCoachEntitlement(userId, sub) {
  const priceId = getKnownCoachPriceId();
  if (!priceId || !sub) return store.getCoachFlags(userId);
  const entitled = ['trialing', 'active'].includes(sub.status) && subHasCoachItem(sub, priceId);
  const flags = store.getCoachFlags(userId);
  if (flags.upgrade !== entitled) store.setCoachUpgrade(userId, entitled);
  return store.getCoachFlags(userId);
}

/* POST /api/billing/coach-upgrade — add the $5/mo Voice Coach item
   to the client's EXISTING subscription. The client reaches this
   only after an explicit in-app confirm step (see app.js); there
   is no one-click path. The coach turns on immediately; the $5
   joins their existing bill on their existing card (Stripe's
   default proration for item adds applies). */
async function coachUpgradePurchase(req, res) {
  if (testBillingBlocked(req, res)) return;
  if (!SECRET) return res.status(503).json({ error: 'Billing is not configured yet.' });
  const userId = req.user.user_id;
  if (store.getCoachFlags(userId).upgrade) {
    return res.json({ ok: true, already: true, coach: { ...store.getCoachFlags(userId), priceCents: COACH_UPGRADE_PRICE_CENTS } });
  }
  const row = store.getSubscription(userId);
  if (!row || !row.stripe_subscription_id) {
    return res.status(400).json({ error: 'No subscription found for this account yet.' });
  }
  if (!['trialing', 'active', 'past_due'].includes(row.status)) {
    return res.status(400).json({ error: 'Your subscription is not active — restart it before adding the voice coach.' });
  }
  try {
    const priceId = await ensureCoachPriceId();
    const live = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
    if (!['trialing', 'active', 'past_due'].includes(live.status)) {
      return res.status(400).json({ error: 'Your subscription is not active — restart it before adding the voice coach.' });
    }
    let updated = live;
    if (!subHasCoachItem(live, priceId)) {
      updated = await stripe.subscriptions.update(live.id, {
        items: [{ price: priceId, quantity: 1 }],
      });
    }
    store.upsertSubscription(userId, subToRow(updated));
    // Adding an item to a past_due subscription does not revive it:
    // entitlement follows the same status rule as the webhook sync.
    const flags = syncCoachEntitlement(userId, updated);
    if (!flags.upgrade && updated.status === 'past_due') {
      return res.status(402).json({ error: 'Your subscription has a past-due balance — update your payment method and the voice coach will turn on.' });
    }
    res.json({ ok: true, coach: { ...flags, priceCents: COACH_UPGRADE_PRICE_CENTS } });
  } catch (e) {
    console.error('Coach upgrade error:', e.message);
    res.status(502).json({ error: 'Could not add the voice coach. Please try again.' });
  }
}

/* POST /api/billing/blueprint-checkout — $19 one-time Blueprint PDF. */
async function blueprintCheckout(req, res) {
  if (testBillingBlocked(req, res)) return;
  if (!configured()) return res.status(503).json({ error: 'Checkout is not configured yet.' });
  const userId = req.user.user_id;
  if (store.hasBlueprintPurchase(userId)) {
    return res.status(400).json({ error: 'You already own the Blueprint.' });
  }
  const bp = require('./blueprint');
  if (!bp.buildBlueprintData(userId)) {
    return res.status(400).json({ error: 'Finish your debt setup first — the Blueprint is built from your numbers.' });
  }
  try {
    const sub = store.getSubscription(userId);
    const customerId = sub && sub.stripe_customer_id;
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer: customerId || undefined,
      customer_email: !customerId ? req.user.email : undefined,
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: BLUEPRINT_CENTS,
          product_data: { name: 'Debt-Free Date Blueprint (personalized PDF)' },
        },
        quantity: 1,
      }],
      success_url: `${APP_URL}/app?blueprint=1&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${APP_URL}/app?blueprint=cancelled`,
      metadata: { userId: String(userId), type: 'blueprint' },
    });
    store.markOtoOffered(userId);
    res.json({ url: session.url });
  } catch (e) {
    console.error('Blueprint checkout error:', e.message);
    res.status(502).json({ error: 'Could not start checkout. Please try again.' });
  }
}

/* GET /api/billing/blueprint?session_id= — verify purchase, stream the PDF. */
async function blueprintDownload(req, res) {
  if (testBillingBlocked(req, res)) return;
  if (!SECRET) return res.status(503).json({ error: 'Billing is not configured yet.' });
  const userId = req.user.user_id;
  try {
    if (!store.hasBlueprintPurchase(userId)) {
      const sessionId = req.query.session_id;
      if (!sessionId) return res.status(402).json({ error: 'Blueprint purchase required.' });
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      const ok = session.payment_status === 'paid'
        && session.metadata && String(session.metadata.userId) === String(userId)
        && session.metadata.type === 'blueprint';
      if (!ok) return res.status(402).json({ error: 'Blueprint purchase required.' });
      store.recordBlueprintPurchase(userId, session.id, session.amount_total || BLUEPRINT_CENTS);
    }
    const bp = require('./blueprint');
    const data = bp.buildBlueprintData(userId);
    if (!data) return res.status(400).json({ error: 'No debt data to print yet.' });
    const pdf = await bp.generateBlueprintPDF(data);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="debt-free-date-blueprint.pdf"');
    res.send(pdf);
  } catch (e) {
    console.error('Blueprint download error:', e.message);
    res.status(502).json({ error: 'Could not generate your Blueprint. Please try again.' });
  }
}
/* ---------- standalone Blueprint sale (/debt-free-date, no account) ----------
   The visitor's calculator numbers are stored server-side under a random
   token BEFORE checkout; the Stripe session carries only the token. After
   payment, the download endpoint re-verifies the session with Stripe and
   generates the PDF from the stored numbers. */

/* Same acceptance rules as the account debt endpoints (server.js). */
function cleanGuestDebts(list) {
  if (!Array.isArray(list) || !list.length || list.length > 8) return null;
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const d = list[i] || {};
    const name = String(d.name || '').trim().slice(0, 80) || 'Debt';
    const balance = Number(d.balance);
    const apr = Number(d.apr);
    const min = Number(d.min);
    if (!(balance > 0) || !(min > 0) || !(apr >= 0) || apr > 100) return null;
    if (balance > 1e9 || min > 1e9) return null;
    const promoUntil = (typeof d.promoUntil === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(d.promoUntil)) ? d.promoUntil : null;
    out.push({ id: 'd' + i, name, balance, apr, min, promoUntil });
  }
  return out;
}

/* POST /api/guest/blueprint-checkout {name?, debts, extra, strategy} */
async function guestBlueprintCheckout(req, res) {
  if (!SECRET) return res.status(503).json({ error: 'Checkout is not configured yet.' });
  const b = req.body || {};
  const debts = cleanGuestDebts(b.debts);
  if (!debts) {
    return res.status(400).json({
      error: 'Add at least one debt with a balance and a minimum payment above $0 first.',
    });
  }
  const extraNum = Number(b.extra);
  const payload = {
    name: String(b.name || '').trim().slice(0, 80),
    debts,
    extra: Number.isFinite(extraNum) && extraNum > 0 ? extraNum : 0,
    strategy: b.strategy === 'snowball' ? 'snowball' : 'avalanche',
  };
  const bp = require('./blueprint');
  if (!bp.buildBlueprintDataFromParts(payload)) {
    return res.status(400).json({ error: 'Those numbers do not make a printable plan yet.' });
  }
  try {
    const token = crypto.randomBytes(24).toString('hex');
    store.createGuestBlueprintOrder(token, payload);
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: BLUEPRINT_CENTS,
          product_data: { name: 'Debt-Free Date Blueprint (personalized PDF)' },
        },
        quantity: 1,
      }],
      success_url: `${APP_URL}/debt-free-date?blueprint=1&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${APP_URL}/debt-free-date?blueprint=cancelled`,
      metadata: { type: 'blueprint', guest: '1', token },
    });
    store.setGuestBlueprintSession(token, session.id);
    res.json({ url: session.url });
  } catch (e) {
    console.error('Guest blueprint checkout error:', e.message);
    res.status(502).json({ error: 'Could not start checkout. Please try again.' });
  }
}

/* GET /api/guest/blueprint?session_id= — verify purchase, stream the PDF.
   The session_id is the buyer's credential: it is only ever shown to the
   person who completed (or opened) that checkout. */
async function guestBlueprintDownload(req, res) {
  if (!SECRET) return res.status(503).json({ error: 'Billing is not configured yet.' });
  const sessionId = req.query.session_id;
  if (!sessionId) return res.status(402).json({ error: 'Blueprint purchase required.' });
  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const md = session.metadata || {};
    const ok = session.payment_status === 'paid'
      && md.type === 'blueprint' && md.guest === '1' && !!md.token;
    if (!ok) return res.status(402).json({ error: 'Blueprint purchase required.' });
    const order = store.getGuestBlueprintOrder(md.token);
    if (!order || order.stripe_session_id !== session.id) {
      return res.status(402).json({ error: 'Blueprint purchase required.' });
    }
    if (!order.paid) store.markGuestBlueprintPaid(md.token);
    let payload;
    try { payload = JSON.parse(order.payload); } catch (_) {
      return res.status(500).json({ error: 'Your order data could not be read. Please contact support.' });
    }
    const bp = require('./blueprint');
    const data = bp.buildBlueprintDataFromParts(payload);
    if (!data) return res.status(400).json({ error: 'No debt data to print.' });
    const pdf = await bp.generateBlueprintPDF(data);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="debt-free-date-blueprint.pdf"');
    res.send(pdf);
  } catch (e) {
    console.error('Guest blueprint download error:', e.message);
    res.status(502).json({ error: 'Could not generate your Blueprint. Please try again.' });
  }
}

/* POST /webhooks/stripe — signature-verified event receiver.
   NOTE: this route must receive the RAW request body (see server.js). */
async function webhook(req, res) {
  if (!SECRET || !WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'Stripe webhooks are not configured on this server.' });
  }
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, WEBHOOK_SECRET);
  } catch (e) {
    console.warn('Stripe webhook signature failure:', e.message);
    return res.status(400).json({ error: 'Invalid webhook signature.' });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        // One-time Blueprint purchase (no subscription on the session).
        if (session.mode === 'payment') {
          const md = session.metadata || {};
          const userId = Number(md.userId);
          if (md.type === 'blueprint' && userId && session.payment_status === 'paid') {
            store.recordBlueprintPurchase(userId, session.id, session.amount_total || BLUEPRINT_CENTS);
          }
          // Standalone /debt-free-date sale: no account, mark the guest order paid.
          if (md.type === 'blueprint' && md.guest === '1' && md.token && session.payment_status === 'paid') {
            store.markGuestBlueprintPaid(md.token);
          }
          break;
        }
        const sub = await stripe.subscriptions.retrieve(session.subscription);
        const userId = Number(session.metadata.userId || sub.metadata.userId);
        if (userId) store.upsertSubscription(userId, subToRow(sub));
        break;
      }
      case 'customer.subscription.updated': {
        const sub = event.data.object;
        let userId = Number(sub.metadata.userId) || null;
        if (!userId) {
          // Fall back: match by subscription id (e.g. trials started elsewhere).
          const row = store.db.prepare(
            'SELECT user_id FROM subscriptions WHERE stripe_subscription_id = ?').get(sub.id);
          if (row) userId = row.user_id;
        }
        if (userId) {
          store.upsertSubscription(userId, subToRow(sub));
          // Voice Coach entitlement follows the subscription: item
          // removed (e.g. in the billing portal) or status drops out
          // of trialing/active -> coach locks again; recovery with
          // the item still on restores it.
          syncCoachEntitlement(userId, sub);
        }
        break;
      }
      case 'customer.subscription.deleted': {
        const sub = event.data.object;
        const row = store.db.prepare(
          'SELECT user_id FROM subscriptions WHERE stripe_subscription_id = ?').get(sub.id);
        if (row) {
          store.setSubscriptionStatus(row.user_id, 'canceled'); // access revoked
          store.setCoachUpgrade(row.user_id, false); // voice coach ends with the subscription
        }
        break;
      }
      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        const subId = typeof invoice.subscription === 'string'
          ? invoice.subscription : invoice.subscription && invoice.subscription.id;
        if (subId) {
          const row = store.db.prepare(
            'SELECT user_id FROM subscriptions WHERE stripe_subscription_id = ?').get(subId);
          if (row) store.setSubscriptionStatus(row.user_id, 'past_due'); // flag for dunning
        }
        break;
      }
      default:
        break; // ignore everything else
    }
    res.json({ received: true });
  } catch (e) {
    console.error('Stripe webhook handler error:', e.message);
    res.status(500).json({ error: 'Webhook processing failed.' });
  }
}

module.exports = {
  configured, createCheckout, createPortal, webhook, APP_URL,
  saveOfferStatus, applyDownsell, cancelSubscription,
  blueprintCheckout, blueprintDownload,
  guestBlueprintCheckout, guestBlueprintDownload,
  COACH_UPGRADE_PRICE_CENTS, coachUpgradePurchase,
  /* Exported for tests: price/item resolution + entitlement sync. */
  getKnownCoachPriceId, subHasCoachItem, syncCoachEntitlement,
};
