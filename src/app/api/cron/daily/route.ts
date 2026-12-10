import { timingSafeEqual } from "node:crypto";
import { clearTestPayments, endCoveredAddOns, testPayments } from "@/server/billing";
import { placeholderTick } from "@/server/payments/placeholder";
import { databaseReady } from "@/server/db";
import { cleanupOld } from "@/server/inquiries";
import { planEndNotices, staffSummary } from "@/server/notices";
import { remindWaiting } from "@/server/team";

// The daily job, run by Vercel Cron (vercel.json) once a day:
// - response-time reminders for Priority facilities (build spec §10.2);
// - deleting conversations 24 months after their last message (spec §13);
// - ending a "No competitor ads" add-on the listing's plan now includes, if the payment company refused at the upgrade;
// - where test payments are on: the payments that are due (a real payment company does this by itself);
// - where they are off: any test plan that got into this database is removed and its listing put back;
// - a notice to the payer a few days before a canceled plan ends (once per paid period);
// - last, a short summary for staff of what is waiting and what was bought, only when there is something to report.
// Vercel sends "Authorization: Bearer <CRON_SECRET>" when CRON_SECRET is set in the project's settings;
// without it the job refuses to run online. On this PC a fixed local value is used.
const dev = process.env.NODE_ENV !== "production";
const secret = process.env.CRON_SECRET ?? (dev ? "local_cron_only" : undefined);

function allowed(request: Request): boolean {
  if (!secret) return false;
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function GET(request: Request) {
  if (!allowed(request)) return Response.json({ error: "not allowed" }, { status: 401 });
  if (!databaseReady()) return Response.json({ skipped: "no database" });
  const reminders = await remindWaiting();
  const deleted = await cleanupOld();
  const testPaymentsDue = await placeholderTick();
  const testPlansRemoved = testPayments() ? 0 : await clearTestPayments(null);
  const addOnsEnded = await endCoveredAddOns();
  const endNotices = await planEndNotices();
  const summary = await staffSummary(); // last: never throws
  return Response.json({ reminders, deleted, addOnsEnded, testPaymentsDue, testPlansRemoved, endNotices, summary });
}
