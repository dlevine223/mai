import "server-only";
import type { PoolClient } from "pg";
import { AD_FREE, FOUNDING, PRIORITY_CAP_FLORIDA, billedPrice, price, rank, type Interval, type PlanId, type PriceRow } from "@/plans";
import { getPool } from "./db";
import { audit } from "./facilities";
import { PaymentsClosed, StaleSubscription, paymentsReady, provider, providerOf, testPayments, type BilledPlan, type PaymentEvent, type Subscription } from "./payments";
import { connect } from "./payments/placeholder";
import { counted } from "./payments/switch";
import { paymentNotices, type Before } from "./notices";

// Paid plans (build spec §11), whoever takes the payments: src/server/payments/ holds the payment companies (a
// built-in test one and Stripe, kept ready), this file keeps our own record of each subscription in step with what
// they report, and sets the listing's plan from it. Billing never reads calls, messages or admissions (spec §10.3).

export { paymentsReady, testPayments };
export type { Subscription };

const dev = process.env.NODE_ENV !== "production";
export const LIVE = ["active", "trialing", "past_due"]; // statuses that keep a paid plan switched on

/* ---------- reading ---------- */

// The listing's plan subscription; the "No competitor ads" add-on (plan 'adfree') is a separate row.
export async function liveSubscription(facilityId: string): Promise<Subscription | null> {
  const { rows } = await getPool().query<Subscription>(
    `select * from subscription where facility_id = $1 and status = any($2) and plan <> $3 and ${counted()} order by created_at desc limit 1`,
    [facilityId, LIVE, AD_FREE.id],
  );
  return rows[0] ?? null;
}

export async function liveAddOn(facilityId: string): Promise<Subscription | null> {
  const { rows } = await getPool().query<Subscription>(
    `select * from subscription where facility_id = $1 and status = any($2) and plan = $3 and ${counted()} order by created_at desc limit 1`,
    [facilityId, LIVE, AD_FREE.id],
  );
  return rows[0] ?? null;
}

export async function foundingLeft(): Promise<number> {
  const { rows } = await getPool().query<{ n: string }>(
    `select count(distinct facility_id)::text as n from subscription where founding and status not in ('incomplete', 'incomplete_expired') and ${counted()}`,
  );
  return Math.max(0, FOUNDING.spots - Number(rows[0].n));
}

export async function prioritySpotsLeft(exceptFacility?: string): Promise<number> {
  const { rows } = await getPool().query<{ n: string }>(
    `select count(distinct s.facility_id)::text as n from subscription s join facility f on f.id = s.facility_id
     where s.plan = 'priority' and s.status = any($1) and f.state = 'FL' and f.id is distinct from $2 and ${counted("s")}`,
    [LIVE, exceptFacility ?? null],
  );
  return Math.max(0, PRIORITY_CAP_FLORIDA - Number(rows[0].n));
}

// Named on /advertising-disclosure/ from the day a plan starts (s. 397.55, stricter reading).
export async function payingFacilities(): Promise<string[]> {
  const { rows } = await getPool().query<{ name: string }>(
    `select distinct f.name from facility f join subscription s on s.facility_id = f.id
     where s.status = any($1) and ($2::boolean or f.source <> 'test') and ${counted("s")} order by f.name`,
    [LIVE, dev],
  );
  return rows.map((r) => r.name);
}

async function customerFor(userId: string, at: string): Promise<string | null> {
  const { rows } = await getPool().query<{ c: string }>(
    `select customer_ref as c from subscription where user_id = $1 and provider = $2 and customer_ref is not null order by created_at desc limit 1`,
    [userId, at],
  );
  return rows[0]?.c ?? null;
}

export type Payment = {
  id: string;
  subscription_id: string;
  facility_id: string;
  provider: Subscription["provider"];
  kind: string;
  description: string;
  amount: number;
  credit_used: number;
  refunded: number;
  status: "paid" | "failed";
  created_at: Date;
};

// Only what this account paid: a listing can change hands, its payments don't.
export async function paymentsFor(facilityId: string, userId: string, limit = 24): Promise<Payment[]> {
  const { rows } = await getPool().query<Payment>(
    `select p.* from payment p join subscription s on s.id = p.subscription_id
     where p.facility_id = $1 and s.user_id = $2 and ${counted("p")} order by p.created_at desc, p.id limit $3`,
    [facilityId, userId, limit],
  );
  return rows;
}

/** Test payments were closed for good on this database (the public site's first build: tools/lib/test-payments.mjs). */
const CLOSED = `select 1 from site_flag where name = 'test_payments_closed'`;

/** Why a payment page opened earlier can't be paid any more, or null. Asked again at the moment of paying. */
export async function notPayable(sub: Subscription): Promise<string | null> {
  if (sub.status !== "incomplete") return "This is already paid.";
  if (Date.now() - new Date(sub.created_at).getTime() > 24 * 3_600_000) return "This payment page is out of date. Please choose your plan again.";
  const other = (sub.plan as string) === AD_FREE.id ? await liveAddOn(sub.facility_id) : await liveSubscription(sub.facility_id);
  if (other) return "This listing already has this paid for. Nothing was charged.";
  if ((sub.plan as string) === AD_FREE.id && (await liveSubscription(sub.facility_id))) return "This listing's plan already keeps competitor ads off. Nothing was charged.";
  if (sub.plan === "priority" && (await prioritySpotsLeft(sub.facility_id)) <= 0) return "The last Priority place in Florida was taken meanwhile. Nothing was charged.";
  if (sub.founding && (await foundingLeft()) <= 0) return "The last founding place was taken meanwhile, so the price changed. Please choose your plan again.";
  return null;
}

/* ---------- starting and changing a plan ---------- */

export async function startCheckout(opts: {
  userId: string;
  email: string;
  facilityId: string;
  plan: BilledPlan;
  interval: Interval;
  row: PriceRow;
}): Promise<string> {
  const pay = provider();
  if (!pay) throw new Error("Payments aren't switched on.");
  const db = getPool();
  if (pay.id === "placeholder" && (await db.query(CLOSED)).rowCount) throw new PaymentsClosed("Test payments are closed on this database.");
  // The founding offer is for paid plans (decision 24), not the add-on, and once per facility.
  const had = await db.query(`select 1 from subscription where facility_id = $1 and founding and status not in ('incomplete', 'incomplete_expired') and ${counted()} limit 1`, [opts.facilityId]);
  const founding = opts.plan !== "adfree" && !had.rowCount && (await foundingLeft()) > 0;
  const amount = billedPrice(opts.plan, opts.row, opts.interval) * 100;
  const rowId = crypto.randomUUID();
  await db.query(
    `insert into subscription (id, facility_id, user_id, plan, interval, price_row, founding, provider, amount) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [rowId, opts.facilityId, opts.userId, opts.plan, opts.interval, opts.row, founding, pay.id, amount],
  );
  const { url, ref } = await pay.startCheckout({
    row: rowId,
    userId: opts.userId,
    email: opts.email,
    facilityId: opts.facilityId,
    plan: opts.plan,
    interval: opts.interval,
    priceRow: opts.row,
    amount,
    founding,
    customer: await customerFor(opts.userId, pay.id),
  });
  await db.query(`update subscription set checkout_ref = $2 where id = $1`, [rowId, ref]);
  await audit(opts.userId, "billing.checkout.started", "facility", opts.facilityId, null, { plan: opts.plan, interval: opts.interval, row: opts.row, founding, provider: pay.id });
  return url;
}

// Upgrades start at once and the difference is charged now; downgrades keep the current plan until the
// paid period ends, then the lower price applies (spec §11).
export async function changePlan(sub: Subscription, plan: PlanId, actor: string): Promise<{ when: "now" | Date }> {
  const up = rank(plan) > rank(sub.plan);
  const event = await providerOf(sub).changePlan(sub, plan, price(plan, sub.price_row, sub.interval) * 100, up);
  await applyPaymentEvent(event);
  await audit(actor, up ? "billing.upgrade" : "billing.downgrade.scheduled", "facility", sub.facility_id, { plan: sub.plan }, { plan });
  return { when: up ? "now" : (event.subscription?.periodEnd ?? sub.current_period_end ?? new Date()) };
}

/** Where the payer changes the card, sees payments and cancels. */
export const manageUrl = (sub: Subscription) => providerOf(sub).manageUrl(sub);

/* ---------- keeping our records in step with the payment company ---------- */

// Applies one reported change, once. The event's id, the subscription, the listing's plan and the payment record are
// written in ONE transaction: if anything fails, nothing is kept, and the company's retry starts clean. (Until
// 2026-12-01 the id was stored first, so a retry after a failure would have been taken for a duplicate.)
// A change made from an out-of-date copy of the subscription throws StaleSubscription; a late message from a provider
// (older than what we have, or for a plan that has ended) is put away without doing anything.
// `stoppedBecause`: set only by stopRenewals, so the payer's email says why their plan won't renew.
export async function applyPaymentEvent(e: PaymentEvent, stoppedBecause?: string): Promise<"handled" | "duplicate" | "ignored"> {
  const db = await getPool().connect();
  let facilityId: string | null = null;
  let plan = "base";
  let late = false;
  let before: Before | null = null;
  let paymentId: string | null = null;
  try {
    await db.query("begin");
    const { rowCount } = await db.query(`insert into payment_event (id, type, provider) values ($1, $2, $3) on conflict (id) do nothing`, [e.id, e.type, e.provider]);
    if (!rowCount) {
      await db.query("rollback");
      return "duplicate";
    }
    // asked inside the transaction: the build that closes them waits for this one, or this one sees the flag
    if (e.provider === "placeholder" && (await db.query(CLOSED)).rowCount) throw new PaymentsClosed("Test payments are closed on this database.");
    if (e.checkout)
      await db.query(
        `update subscription set subscription_ref = coalesce(subscription_ref, $2), customer_ref = coalesce(customer_ref, $3), updated_at = now() where id = $1`,
        [e.checkout.row, e.checkout.subscriptionRef, e.checkout.customerRef],
      );
    if (e.subscription) {
      const s = e.subscription;
      // how it was, for the emails (notices.ts); the same lock the update below takes, so the lock order doesn't change
      const { rows: was } = await db.query<Before>(`select status, plan, scheduled_plan, cancel_at_period_end from subscription where id = $1 for update`, [s.row]);
      before = was[0] ?? null;
      const { rows } = await db.query<{ facility_id: string }>(
        `update subscription set status = $2, plan = $3, scheduled_plan = $4, subscription_ref = $5, customer_ref = $6,
           current_period_end = $7, cancel_at_period_end = $8, amount = coalesce($9, amount), started_at = coalesce(started_at, $10),
           event_at = coalesce($11, event_at), version = version + 1, updated_at = now()
         where id = $1 and status <> 'canceled' and ($12::int is null or version = $12) and ($11::timestamptz is null or event_at is null or event_at <= $11)
         returning facility_id`,
        [s.row, s.status, s.plan, s.scheduled, s.subscriptionRef, s.customerRef, s.periodEnd, s.cancelAtPeriodEnd, s.amount ?? null, s.startedAt ?? null, e.at ?? null, s.version ?? null],
      );
      if (!rows[0] && s.version !== undefined) throw new StaleSubscription("This changed a moment ago.");
      late = !rows[0];
      facilityId = rows[0]?.facility_id ?? null;
      if (facilityId) plan = await applyFacilityPlan(db, facilityId);
    }
    // the check (credit >= 0) in the table refuses credit that was spent meanwhile
    if (e.credit)
      await db.query(
        `insert into test_account (customer_ref, credit) values ($1, greatest($2::int, 0)) on conflict (customer_ref) do update set credit = test_account.credit + $2::int`,
        [e.credit.customer, e.credit.change],
      );
    if (e.payment) {
      const id = crypto.randomUUID();
      const { rowCount: kept } = await db.query(
        `insert into payment (id, subscription_id, facility_id, provider, kind, description, amount, status, credit_used)
         select $1, s.id, s.facility_id, $3, $4, $5, $6, $7, $8 from subscription s where s.id = $2`,
        [id, e.payment.row, e.provider, e.payment.kind, e.payment.description, e.payment.amount, e.payment.status, e.payment.creditUsed ?? 0],
      );
      if (kept) paymentId = id;
    }
    await db.query("commit");
  } catch (err) {
    await db.query("rollback").catch(() => {});
    throw err;
  } finally {
    db.release();
  }
  // emails about it (receipts, plan changes, failed payments), now that it is stored; paymentNotices never throws
  if (!late) await paymentNotices(e, before, paymentId, stoppedBecause);
  // the change is done and stored: a problem here is tried again by the daily job and must not look like a failure
  if (facilityId && rank(plan) >= rank("premium"))
    await endCoveredAddOns(facilityId).catch((err) => console.error(`[billing] looking for a covered add-on failed: ${(err as Error).message}`));
  return late ? "ignored" : "handled";
}
connect(applyPaymentEvent);

// The listing's plan and add-on, from the subscriptions that count right now.
async function applyFacilityPlan(db: PoolClient, facilityId: string): Promise<string> {
  // the lock first: two changes to one listing at once must each see what the other left
  const { rows: f } = await db.query<{ plan: string; ad_free: boolean }>(`select plan, ad_free from facility where id = $1 for update`, [facilityId]);
  const { rows } = await db.query<{ plan: string }>(`select plan from subscription where facility_id = $1 and status = any($2) and ${counted()}`, [facilityId, LIVE]);
  const best = (rows.map((r) => r.plan).filter((p) => p !== AD_FREE.id) as PlanId[]).sort((a, b) => rank(b) - rank(a))[0] ?? "base";
  if (f[0] && f[0].plan !== best) {
    await db.query(`update facility set plan = $2, updated_at = now() where id = $1`, [facilityId, best]);
    await audit(null, "billing.plan.applied", "facility", facilityId, { plan: f[0].plan }, { plan: best }, db);
  }
  const adFree = rows.some((r) => r.plan === AD_FREE.id);
  if (f[0] && f[0].ad_free !== adFree) {
    await db.query(`update facility set ad_free = $2, updated_at = now() where id = $1`, [facilityId, adFree]);
    await audit(null, "billing.ad_free.applied", "facility", facilityId, { ad_free: f[0].ad_free }, { ad_free: adFree }, db);
  }
  return best;
}

// Premium and up already include "no competitor ads": the add-on ends, and the unused days are credited, so nobody
// pays for both. If the payment company refuses just then, the daily job (/api/cron/daily/) asks again until it ends.
export async function endCoveredAddOns(facilityId?: string): Promise<number> {
  if (!paymentsReady()) return 0;
  const { rows } = await getPool().query<Subscription & { facility_plan: string }>(
    `select s.*, f.plan as facility_plan from subscription s join facility f on f.id = s.facility_id
     where s.plan = $1 and s.status = any($2) and s.subscription_ref is not null and f.plan <> 'base' and ($3::text is null or f.id = $3) and ${counted("s")}`,
    [AD_FREE.id, LIVE, facilityId ?? null],
  );
  let ended = 0;
  for (const sub of rows) {
    try {
      if (!(await providerOf(sub).endNow(sub))) continue;
      await audit(null, "billing.ad_free.ended_by_upgrade", "facility", sub.facility_id, null, { plan: sub.facility_plan });
      ended++;
    } catch (err) {
      console.error(`[billing] ending the add-on failed: ${(err as Error).message}`);
    }
  }
  return ended;
}

// When a listing changes hands, or its payer closes the account, or staff close or suspend it, what they pay for stops
// renewing. It runs to the end of the time already paid. Throws when a payment company can't be reached, so nobody is
// left paying unseen.
export async function stopRenewals(of: { facilityId: string } | { userId: string }, actor: string | null, because?: string): Promise<number> {
  const byFacility = "facilityId" in of;
  const why = because ?? (byFacility ? "the listing changed hands" : "the payer closed the account");
  let stopped = 0;
  const { rows } = await getPool().query<{ id: string }>(
    `select id from subscription where ${byFacility ? "facility_id" : "user_id"} = $1 and status = any($2) and not cancel_at_period_end and ${counted()}`,
    [byFacility ? of.facilityId : of.userId, LIVE],
  );
  for (const { id } of rows) {
    for (let attempt = 1; ; attempt++) {
      const { rows: fresh } = await getPool().query<Subscription>(`select * from subscription where id = $1 and status = any($2)`, [id, LIVE]);
      if (!fresh[0]) break;
      try {
        await applyPaymentEvent(await providerOf(fresh[0]).setCancel(fresh[0], true), why);
        await audit(actor, "billing.renewal.stopped", "facility", fresh[0].facility_id, null, { plan: fresh[0].plan, because: why });
        stopped++;
        break;
      } catch (err) {
        if (!(err instanceof StaleSubscription) || attempt >= 3) throw err;
      }
    }
  }
  return stopped;
}

/** May this person see and change this plan's payments? The one who pays, and staff. */
export const paysFor = (me: { id: string; role: string }, sub: Pick<Subscription, "user_id">) => me.role === "admin" || sub.user_id === me.id;

/* ---------- staff ---------- */

/** Gives back all or part of a test payment. Real refunds are made at the payment company. */
export async function refundTestPayment(id: string, amount: number, actor: string, note: string): Promise<"refunded" | "too much" | "not found"> {
  if (!testPayments()) return "not found";
  const { rows } = await getPool().query<{ facility_id: string; left: number }>(
    `select facility_id, amount - refunded as left from payment where id = $1 and provider = 'placeholder' and status = 'paid' and amount > 0`,
    [id],
  );
  if (!rows[0]) return "not found";
  // the condition in the update itself, so two refunds at once can't give back more than was paid
  const { rowCount } = await getPool().query(`update payment set refunded = refunded + $2 where id = $1 and refunded + $2 <= amount and $2 > 0`, [id, amount]);
  if (!rowCount) return "too much";
  await audit(actor, "billing.refund", "facility", rows[0].facility_id, null, { payment: id, amount, note });
  return "refunded";
}

/** Removes every test subscription and payment, and puts those listings back on what really counts (staff; and the daily job wherever test payments are off). */
export async function clearTestPayments(actor: string | null): Promise<number> {
  const db = await getPool().connect();
  try {
    await db.query("begin");
    await db.query("lock table payment_event in exclusive mode"); // nobody is in the middle of a payment
    const { rows } = await db.query<{ facility_id: string }>(`delete from subscription where provider = 'placeholder' returning facility_id`);
    await db.query(`delete from test_account`);
    await db.query(`delete from payment_event where provider = 'placeholder'`);
    for (const id of new Set(rows.map((r) => r.facility_id))) await applyFacilityPlan(db, id);
    if (rows.length) await audit(actor, "billing.test_payments.cleared", "site", null, null, { subscriptions: rows.length }, db);
    await db.query("commit");
    return rows.length;
  } catch (err) {
    await db.query("rollback").catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}
