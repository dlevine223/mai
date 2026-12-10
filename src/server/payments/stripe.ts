import "server-only";
import Stripe from "stripe";
import { AD_FREE, FOUNDING, PLANS, ROW_LABELS, type PlanId, type PriceRow } from "@/plans";
import { config } from "../config";
import { stripeKey, stripeTestAllowed } from "./switch";
import { PaymentDeclined, type BilledPlan, type PaymentEvent, type PaymentProvider } from "./types";

// Stripe, kept ready but not chosen (Daniel, 2026-12-01). It takes over when STRIPE_SECRET_KEY is set. Stripe holds
// the card and sends the bills. Its webhook must point at https://<site>/api/stripe/webhook/ (with the final slash:
// Stripe does not follow redirects) and send: checkout.session.completed, customer.subscription.created,
// customer.subscription.updated, customer.subscription.deleted. Never run against the real Stripe yet. BEFORE IT IS
// EVER USED: try proration and declined upgrades for real; choosing the current plan to take back a downgrade, and
// upgrading after a scheduled one, need a look (previous_plan, price already lowered); remove plans bought with a test key.

// On this PC only, a fixed value lets the tests sign their own made-up Stripe events.
export const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET ?? (process.env.NODE_ENV !== "production" ? "whsec_local_development_only" : undefined);

const shared = globalThis as unknown as { __nexusStripe?: Stripe };
export function getStripe(): Stripe {
  // Checking a webhook's signature needs no key; calling Stripe does.
  shared.__nexusStripe ??= new Stripe(stripeKey ?? "sk_test_signature_checks_only", { appInfo: { name: "nexus-engine" } });
  return shared.__nexusStripe;
}

/* ---------- products and the founding coupon (created once, on first use) ---------- */

async function ensureProduct(plan: BilledPlan, row: PriceRow): Promise<string> {
  const id = `mai_${plan}_${row}`;
  const stripe = getStripe();
  try {
    await stripe.products.retrieve(id);
  } catch {
    const name =
      plan === "adfree"
        ? `Marchman Act Info: ${AD_FREE.name.toLowerCase()} on a Base listing (${ROW_LABELS[row].toLowerCase()})`
        : `Marchman Act Info ${PLANS[plan].name} listing (${ROW_LABELS[row].toLowerCase()})`;
    await stripe.products.create({ id, name });
  }
  return id;
}

async function ensureFoundingCoupon(): Promise<string> {
  const stripe = getStripe();
  try {
    await stripe.coupons.retrieve(FOUNDING.coupon);
  } catch {
    await stripe.coupons.create({
      id: FOUNDING.coupon,
      percent_off: FOUNDING.percentOff,
      duration: "repeating",
      duration_in_months: FOUNDING.months,
      name: `Founding facility: ${FOUNDING.percentOff}% off for ${FOUNDING.months} months`,
    });
  }
  return FOUNDING.coupon;
}

/* ---------- Stripe's messages, in our words ---------- */

// The plan a subscription gives right now. A downgrade waits for plan_effective_at (the period end).
function effectivePlan(meta: Stripe.Metadata): { plan: BilledPlan; scheduled: PlanId | null } {
  const plan = (meta.plan ?? "base") as BilledPlan;
  const previous = meta.previous_plan as PlanId | undefined;
  const at = Number(meta.plan_effective_at || 0);
  if (previous && at && Date.now() / 1000 < at) return { plan: previous, scheduled: plan as PlanId };
  return { plan, scheduled: null };
}

function subscriptionEvent(s: Stripe.Subscription, id: string, type: string, at?: Date, amount?: number): PaymentEvent {
  const row = s.metadata.subscription_row;
  if (!row) return { id, type, provider: "stripe" };
  const { plan, scheduled } = effectivePlan(s.metadata);
  const end = s.items.data[0]?.current_period_end ?? null;
  return {
    id,
    type,
    provider: "stripe",
    at,
    subscription: {
      row,
      amount,
      subscriptionRef: s.id,
      customerRef: typeof s.customer === "string" ? s.customer : s.customer.id,
      status: s.status,
      plan,
      scheduled,
      periodEnd: end ? new Date(end * 1000) : null,
      cancelAtPeriodEnd: s.cancel_at_period_end,
    },
  };
}

/** A webhook message, or null when it isn't one we use. The signature was checked before this. */
export function fromStripe(event: Stripe.Event): PaymentEvent | null {
  if (event.livemode === false && !stripeTestAllowed) return null; // Stripe's pretend payments never count on the public site
  const at = event.created ? new Date(event.created * 1000) : undefined;
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      if (!session.client_reference_id) return null;
      return {
        id: event.id,
        type: event.type,
        provider: "stripe",
        checkout: {
          row: session.client_reference_id,
          subscriptionRef: typeof session.subscription === "string" ? session.subscription : (session.subscription?.id ?? null),
          customerRef: typeof session.customer === "string" ? session.customer : (session.customer?.id ?? null),
        },
      };
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return subscriptionEvent(event.data.object, event.id, event.type, at);
    default:
      return null;
  }
}

export const stripeProvider: PaymentProvider = {
  id: "stripe",
  label: "Stripe",
  // Stripe sends them when "Successful payments" emails are switched on in its settings (it never fills e.payment anyway)
  sendsReceipts: true,

  async startCheckout(c) {
    const stripe = getStripe();
    const product = await ensureProduct(c.plan, c.priceRow);
    const metadata = { subscription_row: c.row, facility_id: c.facilityId, plan: c.plan, interval: c.interval, price_row: c.priceRow };
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      client_reference_id: c.row,
      ...(c.customer ? { customer: c.customer } : { customer_email: c.email }),
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: c.amount, recurring: { interval: c.interval }, product } }],
      ...(c.founding ? { discounts: [{ coupon: await ensureFoundingCoupon() }] } : {}),
      subscription_data: { metadata },
      metadata,
      success_url: `${config.authUrl}/portal/billing/?checkout=done`,
      cancel_url: `${config.authUrl}/portal/billing/?checkout=cancelled`,
    });
    if (!session.url) throw new Error("Stripe did not return a checkout address.");
    return { url: session.url, ref: session.id };
  },

  async changePlan(sub, plan, amount, up) {
    if (!sub.subscription_ref) throw new Error("This plan has no Stripe subscription yet.");
    const stripe = getStripe();
    const current = await stripe.subscriptions.retrieve(sub.subscription_ref);
    const item = current.items.data[0];
    const product = await ensureProduct(plan, sub.price_row);
    const metadata = up
      ? { ...current.metadata, plan, previous_plan: "", plan_effective_at: "" }
      : { ...current.metadata, plan, previous_plan: sub.plan, plan_effective_at: String(item.current_period_end) };
    try {
      const updated = await stripe.subscriptions.update(sub.subscription_ref, {
        items: [{ id: item.id, price_data: { currency: "usd", unit_amount: amount, recurring: { interval: sub.interval }, product } }],
        proration_behavior: up ? "always_invoice" : "none",
        ...(up && { payment_behavior: "error_if_incomplete" as const }), // a declined upgrade changes nothing
        metadata,
      });
      return subscriptionEvent(updated, `change_${crypto.randomUUID()}`, "plan.changed", new Date(), up ? amount : undefined);
    } catch (err) {
      if (err instanceof Stripe.errors.StripeCardError) throw new PaymentDeclined("The card was declined.");
      throw err;
    }
  },

  async setCancel(sub, cancel) {
    if (!sub.subscription_ref) throw new Error("This plan has no Stripe subscription yet.");
    const updated = await getStripe().subscriptions.update(sub.subscription_ref, { cancel_at_period_end: cancel });
    return subscriptionEvent(updated, `cancel_${crypto.randomUUID()}`, "cancel", new Date());
  },

  async endNow(sub) {
    if (!sub.subscription_ref) return false;
    await getStripe().subscriptions.cancel(sub.subscription_ref, { prorate: true, invoice_now: true });
    return true;
  },

  async manageUrl(sub) {
    if (!sub.customer_ref) throw new Error("There are no payment details yet.");
    const session = await getStripe().billingPortal.sessions.create({ customer: sub.customer_ref, return_url: `${config.authUrl}/portal/billing/` });
    return session.url;
  },
};
