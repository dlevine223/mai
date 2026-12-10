import type { Interval, PlanId, PriceRow } from "@/plans";

// What a payment company has to be able to do for this site (Daniel, 2026-12-01: the company isn't chosen yet).
// To add one: write a file like stripe.ts that fills PaymentProvider, choose it in index.ts and switch.ts, and, if it
// sends messages by web, give it a route that turns each one into a PaymentEvent for applyPaymentEvent() (../billing.ts).
// Everything else (plans, pages, limits, the advertising disclosure) only knows these types.

export type ProviderId = "stripe" | "placeholder";
export type BilledPlan = PlanId | "adfree";

export type Subscription = {
  id: string;
  facility_id: string;
  user_id: string | null; // who pays: only this account (and staff) may see or change the payments
  provider: ProviderId;
  plan: PlanId;
  interval: Interval;
  price_row: PriceRow;
  amount: number | null; // cents per period, before any founding discount
  status: string; // incomplete / active / trialing / past_due / unpaid / canceled
  founding: boolean;
  scheduled_plan: PlanId | null; // a downgrade waiting for the end of the paid period
  customer_ref: string | null;
  subscription_ref: string | null;
  started_at: Date | null; // the first payment
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
  version: number;
  created_at: Date;
};

export type Checkout = {
  row: string; // our subscription row, already stored as 'incomplete'
  userId: string;
  email: string;
  facilityId: string;
  plan: BilledPlan;
  interval: Interval;
  priceRow: PriceRow;
  amount: number; // cents per period
  founding: boolean;
  customer: string | null; // this account's reference at the provider, if it has paid before
};

// One change reported by a provider. It is applied once (by id), all of it or none of it.
export type PaymentEvent = {
  id: string;
  type: string;
  provider: ProviderId;
  at?: Date; // when it happened at the provider: an older message never undoes a newer one
  checkout?: { row: string; subscriptionRef: string | null; customerRef: string | null };
  subscription?: {
    row: string;
    version?: number; // the copy this change was made from: if the row has changed since, it is refused (StaleSubscription)
    subscriptionRef: string;
    customerRef: string;
    status: string;
    plan: BilledPlan;
    scheduled: PlanId | null;
    periodEnd: Date | null;
    cancelAtPeriodEnd: boolean;
    startedAt?: Date;
    amount?: number;
  };
  payment?: { row: string; kind: "first" | "renewal" | "upgrade" | "credit"; description: string; amount: number; creditUsed?: number; status: "paid" | "failed" };
  credit?: { customer: string; change: number }; // the account's unused credit, up or down (test payments)
};

// The card was refused: nothing changed, and the person can be told so.
export class PaymentDeclined extends Error {}
// Someone, or the daily job, changed the plan in the meantime: nothing was done, look again.
export class StaleSubscription extends Error {}

// Test payments were closed for good on this database (the public site's first build).
export class PaymentsClosed extends Error {}

export interface PaymentProvider {
  id: ProviderId;
  /** Who handles the payment, in words for the person paying. */
  label: string;
  /** True when the company emails its own receipts: this site then sends none (no double receipts). */
  sendsReceipts: boolean;
  /** Opens the provider's payment page for a stored, unpaid subscription row. */
  startCheckout(c: Checkout): Promise<{ url: string; ref: string }>;
  /** Up: at once, the difference charged now. Down: from the end of the paid period. Throws PaymentDeclined. */
  changePlan(sub: Subscription, plan: PlanId, amount: number, up: boolean): Promise<PaymentEvent>;
  /** Stop (or carry on) at the end of the paid period. */
  setCancel(sub: Subscription, cancel: boolean): Promise<PaymentEvent>;
  /** Ends it today and credits the unused days (the add-on, when a plan that includes it starts). True when it ended. */
  endNow(sub: Subscription): Promise<boolean>;
  /** The page where the payer changes the card, sees payments, cancels or comes back. */
  manageUrl(sub: Subscription): Promise<string>;
}
