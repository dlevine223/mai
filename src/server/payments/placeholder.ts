import "server-only";
import { FOUNDING, billedName, billedPrice, dollars, rank, type Interval, type PlanId } from "@/plans";
import { getPool } from "../db";
import { testPayments } from "./switch";
import { PaymentDeclined, type BilledPlan, type PaymentEvent, type PaymentProvider, type Subscription } from "./types";

// The built-in test payments: everything a real payment company does, with no company and no money (Daniel,
// 2026-12-01). Nobody types a card: each account has a pretend card that either works or is declined, and time can
// be moved to the next payment. Every change goes through applyPaymentEvent() exactly as a real company's messages
// do, so what is tested here is the code that will run for real. Runs only where switch.ts allows it.

export const GIVE_UP_AFTER = 4; // failed tries of one payment before the plan ends (the first and three retries)

export const customerOf = (userId: string) => `testcus_${userId}`;

/* ---------- dates and money ---------- */

/** The same day, n months on, or that month's last day. Always from the start day, so 31 January → 28 February → 31 March. */
export function addMonths(from: Date, n: number): Date {
  const d = new Date(from);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}
const months = (interval: Interval) => (interval === "year" ? 12 : 1);

/** The period a moment falls in, counted from the first payment. */
export function periodAt(started: Date, interval: Interval, at: Date): { start: Date; end: Date } {
  let n = 1;
  while (addMonths(started, n * months(interval)) <= at) n++;
  return { start: addMonths(started, (n - 1) * months(interval)), end: addMonths(started, n * months(interval)) };
}

const fullAmount = (plan: BilledPlan, sub: Pick<Subscription, "price_row" | "interval">) => billedPrice(plan, sub.price_row, sub.interval) * 100;

/** What one period costs at that moment: the founding discount runs for the 12 months after the first payment. */
export function dueAt(amount: number, sub: Pick<Subscription, "founding" | "started_at">, at: Date): number {
  const until = addMonths(sub.started_at ?? at, FOUNDING.months);
  return sub.founding && at < until ? Math.round((amount * (100 - FOUNDING.percentOff)) / 100) : amount;
}

// The share of the period being paid for that is still ahead, for upgrades and credits.
function ahead(sub: Subscription, now: Date): number {
  if (!sub.current_period_end || !sub.started_at) return 0;
  const end = new Date(sub.current_period_end);
  const { start } = periodAt(new Date(sub.started_at), sub.interval, new Date(end.getTime() - 1));
  return Math.max(0, Math.min(1, (end.getTime() - now.getTime()) / (end.getTime() - start.getTime())));
}

/* ---------- the pretend account ---------- */

export type TestAccount = { card: "good" | "declined"; credit: number };
export async function accountOf(customer: string | null): Promise<TestAccount> {
  if (!customer) return { card: "good", credit: 0 };
  const { rows } = await getPool().query<TestAccount>(`select card, credit from test_account where customer_ref = $1`, [customer]);
  return rows[0] ?? { card: "good", credit: 0 };
}
export async function setCard(customer: string, card: "good" | "declined"): Promise<void> {
  await getPool().query(`insert into test_account (customer_ref, card) values ($1, $2) on conflict (customer_ref) do update set card = $2`, [customer, card]);
}
/** A charge, lowered by credit not used yet. */
export const withCredit = (due: number, account: TestAccount) => {
  const used = Math.min(due, account.credit);
  return { pay: due - used, used };
};
const customer = (sub: Subscription) => sub.customer_ref ?? customerOf(sub.user_id ?? sub.id);

type Change = Partial<{ status: string; plan: BilledPlan; scheduled: PlanId | null; periodEnd: Date | null; cancel: boolean; amount: number; startedAt: Date }>;
// A subscription as it is, with some things changed, as one event made from that copy of it. `once` makes doing it
// twice impossible; the version makes doing it from an out-of-date copy impossible.
function event(sub: Subscription, type: string, change: Change | null, more: Pick<PaymentEvent, "payment" | "credit"> = {}, once?: string): PaymentEvent {
  return {
    id: once ?? `test_${crypto.randomUUID()}`,
    type,
    provider: "placeholder",
    ...(change && {
      subscription: {
        row: sub.id,
        version: sub.version,
        subscriptionRef: sub.subscription_ref ?? `testsub_${sub.id}`,
        customerRef: customer(sub),
        status: change.status ?? sub.status,
        plan: change.plan ?? sub.plan,
        scheduled: change.scheduled === undefined ? sub.scheduled_plan : change.scheduled,
        periodEnd: change.periodEnd === undefined ? sub.current_period_end : change.periodEnd,
        cancelAtPeriodEnd: change.cancel ?? sub.cancel_at_period_end,
        startedAt: change.startedAt,
        amount: change.amount,
      },
    }),
    ...more,
  };
}

type Apply = (e: PaymentEvent) => Promise<"handled" | "duplicate" | "ignored">; // applyPaymentEvent, handed in by billing.ts
let apply: Apply = async () => {
  throw new Error("The billing code isn't loaded.");
};
export const connect = (a: Apply) => {
  apply = a;
};

const spend = (sub: Subscription, n: number) => (n ? { credit: { customer: customer(sub), change: -n } } : {});
const less = (n: number) => (n ? `, less ${dollars(n)} credit` : "");

/* ---------- what the person does on the test payment pages ---------- */

export async function payCheckout(sub: Subscription, card: "good" | "declined"): Promise<"paid" | "declined"> {
  if (!testPayments() || sub.provider !== "placeholder") throw new Error("Test payments aren't on here.");
  const now = new Date();
  const amount = sub.amount ?? fullAmount(sub.plan, sub);
  const due = dueAt(amount, sub, now);
  const { pay, used } = withCredit(due, await accountOf(customer(sub)));
  const payment = {
    row: sub.id,
    kind: "first" as const,
    description: `${billedName(sub.plan)}, first ${sub.interval}${due < amount ? ` (founding ${FOUNDING.percentOff}% off)` : ""}${less(used)}`,
    amount: pay,
    creditUsed: used,
  };
  if (card === "declined") {
    await apply(event(sub, "payment.failed", null, { payment: { ...payment, creditUsed: 0, status: "failed" } })); // a declined card is never kept
    return "declined";
  }
  // one id for this checkout: pressing Pay twice can't charge or start it twice
  const result = await apply(
    event(
      sub,
      "checkout.paid",
      { status: "active", startedAt: now, periodEnd: periodAt(now, sub.interval, now).end, amount },
      { payment: { ...payment, status: "paid" }, ...spend(sub, used) },
      `test_checkout_${sub.id}`,
    ),
  );
  if (result === "handled") await setCard(customer(sub), card);
  return "paid";
}

/** The payment at the end of a period (or a retry of a failed one): the daily job, or "move to the next payment". */
export async function renew(sub: Subscription): Promise<"ended" | "paid" | "failed"> {
  const at = new Date(sub.current_period_end ?? Date.now());
  if (sub.cancel_at_period_end) {
    await apply(event(sub, "ended", { status: "canceled", scheduled: null }, {}, `test_end_${sub.id}_${at.getTime()}`));
    return "ended";
  }
  const plan = (sub.scheduled_plan ?? sub.plan) as BilledPlan;
  const amount = sub.scheduled_plan ? fullAmount(plan, sub) : (sub.amount ?? fullAmount(plan, sub));
  const account = await accountOf(customer(sub));
  const { pay, used } = withCredit(dueAt(amount, sub, at), account);
  const payment = { row: sub.id, kind: "renewal" as const, description: `${billedName(plan)}, next ${sub.interval}${less(used)}`, amount: pay, creditUsed: used };
  if (account.card === "good" || pay === 0) {
    const started = new Date(sub.started_at ?? sub.created_at);
    await apply(
      event(
        sub,
        "payment.paid",
        { status: "active", plan, scheduled: null, amount, periodEnd: periodAt(started, sub.interval, at).end },
        { payment: { ...payment, status: "paid" }, ...spend(sub, used) },
        `test_renew_${sub.id}_${at.getTime()}`,
      ),
    );
    return "paid";
  }
  const { rows } = await getPool().query<{ n: number }>(
    `select count(*)::int as n from payment where subscription_id = $1 and status = 'failed' and kind = 'renewal'
       and created_at > coalesce((select max(created_at) from payment where subscription_id = $1 and status = 'paid'), 'epoch')`,
    [sub.id],
  );
  const tries = rows[0].n + 1;
  const last = tries >= GIVE_UP_AFTER;
  await apply(
    event(
      sub,
      "payment.failed",
      { status: last ? "canceled" : "past_due", ...(last && { scheduled: null }) },
      { payment: { ...payment, creditUsed: 0, status: "failed" } },
      `test_fail_${sub.id}_${at.getTime()}_${tries}`, // the same try counted twice uses up one, not two
    ),
  );
  return last ? "ended" : "failed";
}

/** The daily job: every test plan whose period is over is paid, retried or ended. One that fails doesn't stop the rest. */
export async function placeholderTick(): Promise<number> {
  if (!testPayments()) return 0;
  const db = getPool();
  const { rows } = await db.query<{ id: string }>(
    `select id from subscription where provider = 'placeholder' and status in ('active', 'past_due') and current_period_end <= now() order by current_period_end`,
  );
  let done = 0;
  for (const { id } of rows) {
    try {
      const { rows: fresh } = await db.query<Subscription>(`select * from subscription where id = $1 and status in ('active', 'past_due') and current_period_end <= now()`, [id]);
      if (!fresh[0]) continue;
      await renew(fresh[0]);
      done++;
    } catch (err) {
      console.error(`[test payments] ${id}: ${(err as Error).message}`);
    }
  }
  return done;
}

/* ---------- the provider ---------- */

const here = () => {
  if (!testPayments()) throw new Error("Test payments aren't on here.");
};

export const placeholderProvider: PaymentProvider = {
  id: "placeholder",
  label: "our test payment page",
  sendsReceipts: false,

  async startCheckout(c) {
    here();
    return { url: `/portal/test-payment/?id=${encodeURIComponent(c.row)}`, ref: `testcheckout_${c.row}` };
  },

  async changePlan(sub, plan, amount, up) {
    here();
    const now = new Date();
    if (!up) return event(sub, "downgrade.scheduled", { scheduled: rank(plan) < rank(sub.plan) ? plan : null });
    const before = dueAt(sub.amount ?? fullAmount(sub.plan, sub), sub, now);
    const difference = Math.max(0, Math.round((dueAt(amount, sub, now) - before) * ahead(sub, now)));
    const account = await accountOf(customer(sub));
    const { pay, used } = withCredit(difference, account);
    const payment = { row: sub.id, kind: "upgrade" as const, description: `${billedName(plan)}, the rest of this ${sub.interval}${less(used)}`, amount: pay, creditUsed: used };
    if (account.card === "declined" && pay > 0) {
      await apply(event(sub, "payment.failed", null, { payment: { ...payment, creditUsed: 0, status: "failed" } }));
      throw new PaymentDeclined(`The card was declined for ${dollars(pay)}.`);
    }
    // an upgrade means carrying on: a cancellation asked for before is taken back
    return event(
      sub,
      "plan.changed",
      { plan, scheduled: null, amount, cancel: false },
      { payment: { ...payment, status: "paid" }, ...spend(sub, used) },
      `test_upgrade_${sub.id}_${sub.version}_${plan}`,
    );
  },

  async setCancel(sub, cancel) {
    return event(sub, cancel ? "cancel.asked" : "cancel.taken_back", { cancel });
  },

  async endNow(sub) {
    const now = new Date();
    // never more than what was really paid for this period
    const { rows } = await getPool().query<{ left: number }>(
      `select amount + credit_used - refunded as left from payment where subscription_id = $1 and status = 'paid' and kind in ('first', 'renewal') order by created_at desc limit 1`,
      [sub.id],
    );
    const worth = Math.round(dueAt(sub.amount ?? fullAmount(sub.plan, sub), sub, now) * ahead(sub, now));
    const credit = Math.max(0, Math.min(worth, rows[0]?.left ?? 0));
    const result = await apply(
      event(
        sub,
        "ended.early",
        { status: "canceled", scheduled: null },
        credit
          ? {
              payment: { row: sub.id, kind: "credit", description: `${billedName(sub.plan)}: unused days, taken off the next payment`, amount: -credit, status: "paid" },
              credit: { customer: customer(sub), change: credit },
            }
          : {},
        `test_endnow_${sub.id}`,
      ),
    );
    return result === "handled";
  },

  async manageUrl(sub) {
    return `/portal/test-payment/manage/?id=${encodeURIComponent(sub.id)}`;
  },
};
