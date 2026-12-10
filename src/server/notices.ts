import "server-only";
import { getPool } from "./db";
import { config } from "./config";
import { getSite } from "@/sites";
import { accountEmail, sendEmail } from "./email";
import { providerOf, type PaymentEvent, type Subscription } from "./payments";
import { counted } from "./payments/switch";
import { FIELD_LABELS, queueCounts, type EditableField } from "./facilities";
import { billedName, dollars, rank } from "@/plans";

// The site's own emails about facilities' and families' business (0.6.10, audit build list steps 4 and 5):
// - staff: a facility claimed a listing, asked to add one, sent listing changes, a logo, a photo or an offer card,
//   bought, upgraded, downgraded or canceled a plan or the add-on, or a payment failed; plus a short daily summary;
// - facilities: claim and add-a-facility decisions, listing-change and picture/offer decisions (one email once that
//   facility's queue of that kind is empty, not one per item), receipts, failed payments, plan changes, cancellations,
//   a notice a few days before a plan ends and when it has ended;
// - people who use the support form: a short "we have your message" that never repeats what they typed.
// Staff = the addresses in STAFF_EMAIL (comma-separated) if it is set, otherwise every admin account with a confirmed
// email. Staff emails name the facility, the kind of request and a link: never an applicant's name, phone, job title or
// email, and never a family's message text (no email here carries one).
// Every email is sent after the work it reports on is stored. A failed email is logged in one line and never undoes
// anything: every export catches everything and never throws.
// Not "use server" on purpose: every export of such a file can be called from a browser.

const LIVE = ["active", "trialing", "past_due"]; // the same as billing.ts LIVE (billing imports this file, so not from there)

const base = () => config.authUrl ?? `https://www.${getSite().domain}`;
const link = (path: string) => `${base()}${path}`;
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, " "); // a subject line is one line
const day = (d: Date | string | null) =>
  d ? new Date(d).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" }) : "the end of the paid time";
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

const STAFF = () => `You get this email because you're on the staff of ${getSite().name}.`;
const MANAGER = () => `You get this email because you manage this listing on ${getSite().name}.`;
const APPLICANT = () => `You get this email because you asked to manage a listing on ${getSite().name}.`;
const PAYER = () => `You get this email because you pay for this plan on ${getSite().name}.`;
const SUPPORT = () => "We use what you send only to answer you. We don't sell or share it.";

type Body = { heading: string; intro: string; details?: string[]; action: string; url: string; outro: string };

async function emailOf(userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const { rows } = await getPool().query<{ email: string }>(`select email from "user" where id = $1`, [userId]);
  return rows[0]?.email ?? null;
}

// One email. Never throws; the address is not logged.
async function mail(to: string, subject: string, body: Body, what: string): Promise<void> {
  try {
    const { text, html } = accountEmail(body);
    await sendEmail({ to, subject: oneLine(subject), text, html });
  } catch (err) {
    console.error(`[email] ${what} not sent: ${message(err)}`);
  }
}

async function staffEmails(): Promise<string[]> {
  const set = [
    ...new Set(
      (process.env.STAFF_EMAIL ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)),
    ),
  ];
  if (set.length) return set;
  const { rows } = await getPool().query<{ email: string }>(`select email from "user" where role = 'admin' and "emailVerified" order by email`);
  return rows.map((r) => r.email);
}

async function tellStaff(subject: string, body: Omit<Body, "outro">): Promise<void> {
  const to = await staffEmails();
  if (!to.length) {
    console.log(`[staff email] nobody to send to: ${oneLine(subject)}`);
    return;
  }
  for (const address of to) await mail(address, subject, { ...body, outro: STAFF() }, "staff email");
}

/* ---------- step 4: staff ---------- */

/** A claim or an "add my facility" request was sent (or a claim approved at once by its work email). */
export async function claimSent(claimId: string): Promise<void> {
  try {
    const { rows } = await getPool().query<{ kind: string; status: string; facility_id: string | null; name: string | null }>(
      `select c.kind, c.status, c.facility_id, coalesce(f.name, c.proposed->>'name') as name from claim c left join facility f on f.id = c.facility_id where c.id = $1`,
      [claimId],
    );
    const c = rows[0];
    if (!c) return;
    const name = c.name ?? "A facility";
    // an "add" request's name is the applicant's own typing, so it stays out of the subject line and is quoted as theirs
    if (c.kind === "add")
      await tellStaff("New facility to check", {
        heading: "A facility asked to be added",
        intro: `Someone asked to add a facility to the directory. The applicant named it “${name}”. Please check its state license, then approve or reject the request.`,
        action: "Open the requests",
        url: link("/admin/listings/#claims"),
      });
    else if (c.status === "approved")
      await tellStaff(`Listing claimed: ${name}`, {
        heading: "A listing was claimed and approved at once",
        intro: `${name} was claimed by someone whose confirmed email is on the facility's own website, so it was approved at once. Nothing is waiting for you; this is so you know.`,
        action: "Open the listing",
        url: link(`/admin/facilities/?id=${encodeURIComponent(c.facility_id ?? "")}`),
      });
    else if (c.status === "pending")
      await tellStaff(`Claim to check: ${name}`, {
        heading: "A facility claimed a listing",
        intro: `Someone asked to manage ${name}. Please phone the listing's listed number to check, then approve or reject the claim.`,
        action: "Open the claims",
        url: link("/admin/listings/#claims"),
      });
  } catch (err) {
    console.error(`[email] claimSent failed: ${message(err)}`);
  }
}

/** A facility sent listing changes (one email per save), a logo, a photo or an offer card for review. */
export async function listingSent(facility: { id: string; name: string }, what: "changes" | "logo" | "photo" | "offer", count: number): Promise<void> {
  try {
    const name = facility.name;
    if (what === "changes")
      await tellStaff(`Listing changes to check: ${name}`, {
        heading: "A facility sent listing changes",
        intro: `${name} sent ${count} change${count === 1 ? "" : "s"} to its listing. Families see the current listing until you approve ${count === 1 ? "it" : "them"}.`,
        action: "Open the review queue",
        url: link("/admin/listings/#changes"),
      });
    else if (what === "offer")
      await tellStaff(`Offer card to check: ${name}`, {
        heading: "A facility sent an offer card",
        intro: `${name} sent an offer card. Families see it once you approve it.`,
        action: "Open the review queue",
        url: link("/admin/listings/#offers"),
      });
    else
      await tellStaff(`New ${what} to check: ${name}`, {
        heading: `A facility sent a new ${what}`,
        intro: `${name} sent a new ${what}. Families see it once you approve it.`,
        action: "Open the review queue",
        url: link("/admin/listings/#media"),
      });
  } catch (err) {
    console.error(`[email] listingSent failed: ${message(err)}`);
  }
}

/** The daily job's last step: what is waiting for staff and what was bought in the last day. True when it was sent. */
export async function staffSummary(): Promise<boolean> {
  try {
    const q = await queueCounts();
    const { rows: sales } = await getPool().query<{ plan: string; interval: string; provider: string; name: string }>(
      `select s.plan, s.interval, s.provider, f.name from subscription s join facility f on f.id = s.facility_id
       where s.started_at > now() - interval '1 day' and ($1::boolean or f.source <> 'test') and ${counted("s")}
       order by s.started_at`,
      [process.env.NODE_ENV !== "production"],
    );
    const waiting = q.claims + q.changes + q.media;
    if (!waiting && !sales.length) return false;
    // Once a day, claimed in one step. payments-test runs the job 12 times in a row: this stops repeat summaries.
    // (payments-test and payments-guard-test wipe site_flag at the start, which is harmless here.)
    const { rowCount } = await getPool().query(
      `insert into site_flag (name) values ('staff_summary_sent')
       on conflict (name) do update set set_at = now() where site_flag.set_at < now() - interval '20 hours'
       returning name`,
    );
    if (!rowCount) return false;
    const details = [
      q.claims ? `Claims and new facilities waiting: ${q.claims}` : "",
      q.changes ? `Listing changes waiting: ${q.changes}` : "",
      q.media ? `Logos, photos and offer cards waiting: ${q.media}` : "",
      ...sales
        .slice(0, 20)
        .map((s) => `Bought: ${billedName(s.plan)} for ${s.name}, paid ${s.interval === "year" ? "yearly" : "monthly"}${s.provider === "placeholder" ? " (test payments: no real money)" : ""}`),
      sales.length > 20 ? `…and ${sales.length - 20} more` : "",
    ].filter(Boolean);
    await tellStaff(`Daily summary: ${waiting} waiting, ${sales.length} new purchase${sales.length === 1 ? "" : "s"}`, {
      heading: "Your daily summary",
      intro: "Here is what is waiting for staff, and what was bought in the last day.",
      details,
      action: waiting ? "Open the review queue" : "Open payments",
      url: link(waiting ? "/admin/listings/" : "/admin/payments/"),
    });
    return true;
  } catch (err) {
    console.error(`[email] staffSummary failed: ${message(err)}`);
    return false;
  }
}

/* ---------- step 5: applicants and facilities ---------- */

/** Staff approved or rejected a claim or an "add my facility" request: the applicant is told, with staff's reason. */
export async function claimDecided(claimId: string): Promise<void> {
  try {
    const { rows } = await getPool().query<{ kind: string; status: string; review_reason: string | null; facility_id: string | null; name: string | null; email: string }>(
      `select c.kind, c.status, c.review_reason, c.facility_id, coalesce(f.name, c.proposed->>'name') as name, u.email
       from claim c left join facility f on f.id = c.facility_id join "user" u on u.id = c.user_id where c.id = $1`,
      [claimId],
    );
    const c = rows[0];
    if (!c || (c.status !== "approved" && c.status !== "rejected")) return;
    const name = c.name ?? "your facility";
    const reason = c.review_reason ?? "";
    const approved = c.status === "approved";
    const [subject, heading, intro] =
      c.kind === "add"
        ? approved
          ? [`${name} is now listed`, "Your facility is listed", `${name} is now in our directory, and you manage its listing. You can add the details families look for in your portal.`]
          : [`About your request to add ${name}`, "We couldn't add your facility", `We couldn't add ${name} to our directory. Our staff wrote: “${reason}”`]
        : approved
          ? [`Your claim is approved: ${name}`, "You can manage your listing now", `Good news: your claim for ${name} is approved. You can update the listing in your portal now.`]
          : [
              `About your claim: ${name}`,
              "We couldn't approve your claim",
              `We couldn't approve your claim for ${name}. Our staff wrote: “${reason}” You can see this in your portal, and send a new claim if something has changed.`,
            ];
    await mail(c.email, subject, { heading, intro, action: "Open your portal", url: link("/portal/"), outro: APPLICANT() }, "claim decision");
  } catch (err) {
    console.error(`[email] claimDecided failed: ${message(err)}`);
  }
}

type Decided = { label: string; status: string; review_reason: string | null; reviewed_at: Date | null };

/** After a staff decision (or the facility removing a waiting item): once nothing of that kind waits for this
 *  facility any more, its manager gets ONE email listing every decision not emailed yet. */
export async function decisionsDone(facilityId: string, kind: "changes" | "media"): Promise<void> {
  try {
    const db = getPool();
    const tables = kind === "changes" ? ["listing_change"] : ["facility_photo", "facility_offer"]; // media = one queue, as in queueCounts
    for (const table of tables) {
      const { rowCount } = await db.query(`select 1 from ${table} where facility_id = $1 and status = 'pending' limit 1`, [facilityId]);
      if (rowCount) return; // the queue isn't empty yet
    }
    // The update is the lock: two staff deciding the last items at the same moment can't both send. 'replaced' rows never count.
    const done = `set notified_at = now() where facility_id = $1 and status in ('approved', 'rejected') and notified_at is null`;
    const decided: Decided[] = [];
    if (kind === "changes") {
      const { rows } = await db.query<Omit<Decided, "label"> & { field: string }>(`update listing_change ${done} returning field, status, review_reason, reviewed_at`, [facilityId]);
      for (const r of rows) decided.push({ ...r, label: FIELD_LABELS[r.field as EditableField] ?? r.field });
    } else {
      const { rows: photos } = await db.query<Omit<Decided, "label"> & { kind: string; alt: string | null }>(
        `update facility_photo ${done} returning kind, alt, status, review_reason, reviewed_at`,
        [facilityId],
      );
      for (const r of photos) decided.push({ ...r, label: r.kind === "logo" ? "Logo" : `Photo “${r.alt ?? ""}”` });
      const { rows: offers } = await db.query<Omit<Decided, "label"> & { title: string }>(`update facility_offer ${done} returning title, status, review_reason, reviewed_at`, [
        facilityId,
      ]);
      for (const r of offers) decided.push({ ...r, label: `Offer card “${r.title}”` });
    }
    if (!decided.length) return;
    const { rows: f } = await db.query<{ name: string; email: string | null }>(
      `select f.name, u.email from facility f left join "user" u on u.id = f.claimed_by where f.id = $1`,
      [facilityId],
    );
    if (!f[0]?.email) {
      console.log("[email] decisions not sent: nobody manages this listing"); // the rows stay marked
      return;
    }
    const time = (d: Date | null) => (d ? new Date(d).getTime() : 0);
    const details = decided
      .sort((x, y) => time(x.reviewed_at) - time(y.reviewed_at))
      .map((d) => (d.status === "approved" ? `${d.label}: approved` : `${d.label}: not approved. Our staff wrote: “${d.review_reason ?? ""}”`));
    const name = f[0].name;
    const id = encodeURIComponent(facilityId);
    if (kind === "changes")
      await mail(
        f[0].email,
        `Your listing changes were reviewed: ${name}`,
        {
          heading: "We reviewed your listing changes",
          intro: `Our staff reviewed the changes sent for ${name}. Approved changes are on your listing now.`,
          details,
          action: "Open your listing",
          url: link(`/portal/listing/?id=${id}`),
          outro: MANAGER(),
        },
        "listing decisions",
      );
    else
      await mail(
        f[0].email,
        `Your pictures and offers were reviewed: ${name}`,
        {
          heading: "We reviewed your pictures and offer cards",
          intro: `Our staff reviewed what was sent for ${name}. Approved ones are on your listing now.`,
          details,
          action: "Open your pictures and offers",
          url: link(`/portal/photos/?id=${id}`),
          outro: MANAGER(),
        },
        "picture and offer decisions",
      );
  } catch (err) {
    console.error(`[email] decisionsDone failed: ${message(err)}`);
  }
}

/** The support form's copy to the person who wrote. Fixed words only: never their name, topic, page, phone, website
 *  or message, so the form can't be used to send spam to someone else's address. */
export async function supportCopy(to: string): Promise<void> {
  try {
    await mail(
      to,
      "We have your message: Marchman Act Info",
      {
        heading: "Thank you. We have your message.",
        intro: "A person on our team reads every message and answers by email. If someone is in danger right now, call 911. If you didn't write to us, you can ignore this email.",
        action: "Visit Marchman Act Info",
        url: link("/"),
        outro: SUPPORT(),
      },
      "support copy",
    );
  } catch (err) {
    console.error(`[email] supportCopy failed: ${message(err)}`);
  }
}

/* ---------- money: called by applyPaymentEvent (billing.ts) after the change is stored ---------- */

/** The subscription as it was just before the change. */
export type Before = { status: string; plan: string; scheduled_plan: string | null; cancel_at_period_end: boolean };

type Now = Subscription & { facility_name: string; facility_plan: string; email: string | null };

// Why renewals were stopped for the payer (billing.ts stopRenewals: staff closed or suspended the listing, it changed
// hands, or the payer closed the account), in words for the payer. They didn't ask for it, so their email says why and
// doesn't offer to keep the plan.
const STOPPED: Record<string, string> = {
  "the listing was closed": "Our staff closed this listing",
  "the listing was suspended": "Our staff suspended this listing",
  "the listing changed hands": "This listing's manager has changed",
  "the payer closed the account": "You closed your account",
};

// The built-in test payments (provider 'placeholder') say so, so nobody believes they were charged or their card failed.
const TEST_NOTE = " These are test payments: no real money moves.";
const testLabel = (provider: string) => (provider === "placeholder" ? { prefix: "Test: ", note: TEST_NOTE } : { prefix: "", note: "" });

/** At most one email to the payer and one to staff per payment event. "duplicate" events never get here, and a payment
 *  company's echo of our own change (the same state again) shows no change from before to after, so it sends nothing. */
export async function paymentNotices(e: PaymentEvent, before: Before | null, paymentId: string | null, stoppedBecause?: string): Promise<void> {
  try {
    const row = e.subscription?.row ?? e.payment?.row;
    if (!row) return;
    // A declined first payment or declined upgrade (a payment-only event, so no "before") sends nothing: the person
    // sees the decline on screen at once, nothing changed, and each press of the button would send another email.
    if (!before) return;
    const { rows } = await getPool().query<Now>(
      `select s.*, f.name as facility_name, f.plan as facility_plan, u.email
       from subscription s join facility f on f.id = s.facility_id left join "user" u on u.id = s.user_id where s.id = $1`,
      [row],
    );
    const N = rows[0];
    if (!N) return;
    const P = before;
    const pay = e.payment;

    const liveP = LIVE.includes(P.status);
    const liveN = LIVE.includes(N.status);
    const started = P.status === "incomplete" && liveN;
    const ended = liveP && !liveN;
    const failedCause = pay?.status === "failed" || P.status === "past_due";
    const failedTry = !ended && ((pay?.status === "failed" && pay.kind === "renewal") || (P.status !== "past_due" && N.status === "past_due" && !pay));
    const upgraded = liveP && liveN && N.plan !== ("adfree" as string) && rank(N.plan) > rank(P.plan);
    const downApplied = !!P.scheduled_plan && N.plan === P.scheduled_plan && N.plan !== P.plan;
    const downScheduled = liveN && !!N.scheduled_plan && N.scheduled_plan !== P.scheduled_plan;
    const downTakenBack = liveN && !!P.scheduled_plan && !N.scheduled_plan && !downApplied && !upgraded;
    const cancelAsked = liveN && !P.cancel_at_period_end && N.cancel_at_period_end;
    const cancelTakenBack = liveN && P.cancel_at_period_end && !N.cancel_at_period_end && !upgraded;
    // a company that emails its own receipts gets no second one from us
    const receipt = !!paymentId && pay?.status === "paid" && !providerOf({ provider: N.provider }).sendsReceipts;

    const facility = N.facility_name;
    const plan = billedName(N.plan);
    const old = billedName(P.plan);
    const ends = day(N.current_period_end);
    const addOn = (N.plan as string) === "adfree";
    // the add-on ended because the listing's plan now includes no competitor ads (endCoveredAddOns), with or without a
    // credit payment (Stripe never sends one; none when nothing was left to credit)
    const covered = addOn && (pay?.kind === "credit" || rank(N.facility_plan) >= rank("premium"));
    const unpaid = failedCause && !covered;
    const { prefix, note } = testLabel(N.provider);
    const after = addOn ? "other programs' sponsored cards may show on your listing again" : "your listing moves to the free Base plan";
    const billing = { action: "Open your plan and billing", url: link("/portal/billing/") };
    const receiptLink = link(`/portal/receipt/?id=${encodeURIComponent(paymentId ?? "")}`);

    // the payer: the first that matches
    let payer: { subject: string; body: Omit<Body, "outro"> } | null = null;
    if (ended) {
      const credit = covered;
      let intro: string;
      if (unpaid) intro = `We couldn't take the payment for ${plan} on ${facility} after several tries, so the plan has ended.`;
      else if (credit)
        intro =
          "Your plan now includes no competitor ads, so the add-on has ended." +
          (pay?.kind === "credit" ? ` The unused days, ${dollars(-pay.amount)}, are credited to your next payment.` : "");
      else intro = `${plan} for ${facility} ended at the end of its paid time.`;
      if (!credit) {
        if (addOn) intro += " Other programs' sponsored cards may show on your listing again.";
        else if (N.facility_plan === "base") intro += " Your listing is on the free Base plan now and stays in the directory.";
        else intro += ` Your listing keeps ${billedName(N.facility_plan)}.`;
        intro += " You can choose a plan again at any time.";
      }
      payer = {
        subject: credit ? `Your No competitor ads add-on has ended: ${facility}` : `Your ${plan} plan has ended: ${facility}`,
        body: { heading: `Your ${plan} plan has ended`, intro, ...(receipt ? { action: "See the receipt", url: receiptLink } : billing) },
      };
    } else if (started && receipt)
      payer = {
        subject: `Receipt: ${plan} for ${facility}`,
        body: {
          heading: `Thank you: ${plan} is on`,
          intro: `Your payment of ${dollars(pay!.amount)} went through, and ${plan} is on for ${facility}. It renews on ${ends} unless you cancel.`,
          action: "See your receipt",
          url: receiptLink,
        },
      };
    else if (upgraded)
      payer = {
        subject: `You're now on ${plan}: ${facility}`,
        body: {
          heading: `You're now on ${plan}`,
          intro: `${facility} moved from ${old} to ${plan} today.${pay && pay.amount > 0 ? ` We charged ${dollars(pay.amount)} for the rest of this ${N.interval}.` : ""}`,
          ...(receipt ? { action: "See your receipt", url: receiptLink } : billing),
        },
      };
    else if (failedTry)
      payer = {
        subject: `Your payment didn't go through: ${facility}`,
        body: {
          heading: "We couldn't take your payment",
          intro: `The payment for ${plan} on ${facility} didn't go through. Your plan stays on for now, and we'll try again over the next few days. Please check the card you pay with.`,
          action: "Check your payment details",
          url: link("/portal/billing/"),
        },
      };
    else if (downScheduled)
      payer = {
        subject: `Your plan change is set: ${facility}`,
        body: {
          heading: `${plan} until ${ends}`,
          intro: `${facility} moves from ${plan} to ${billedName(N.scheduled_plan!)} on ${ends}. Until then you keep ${plan}.`,
          ...billing,
        },
      };
    else if (downTakenBack)
      payer = {
        subject: `You're staying on ${plan}: ${facility}`,
        body: { heading: `You're staying on ${plan}`, intro: `The plan change you asked for is canceled. ${facility} stays on ${plan}.`, ...billing },
      };
    else if (cancelAsked && stoppedBecause)
      payer = {
        subject: `Your plan won't renew: ${facility}`,
        body: {
          heading: `${plan} ends on ${ends}`,
          intro: `${STOPPED[stoppedBecause] ?? "This listing changed"}, so ${plan} for ${facility} won't renew. It stays on until ${ends}, and nothing more is charged for it.`,
          ...(stoppedBecause === "the payer closed the account"
            ? { action: `Visit ${getSite().name}`, url: link("/") }
            : { action: "Open your portal", url: link("/portal/") }),
        },
      };
    else if (cancelAsked)
      payer = {
        subject: `Your plan won't renew: ${facility}`,
        body: {
          heading: `${plan} ends on ${ends}`,
          intro: `${plan} for ${facility} won't renew. It stays on until ${ends}; then ${after}. Changed your mind? You can keep it from your plan and billing page.`,
          ...billing,
        },
      };
    else if (cancelTakenBack)
      payer = {
        subject: `Your plan carries on: ${facility}`,
        body: { heading: `${plan} carries on`, intro: `${plan} for ${facility} will carry on and renew on ${ends} as before.`, ...billing },
      };
    else if (receipt && pay!.kind === "renewal")
      payer = {
        subject: `Receipt: ${plan} for ${facility}`,
        body: {
          heading: "Thank you: your payment went through",
          intro:
            (pay!.amount > 0 ? `We received ${dollars(pay!.amount)} for ${plan} on ${facility}.` : `Your credit covered this payment for ${plan} on ${facility}.`) +
            ` It renews on ${ends}.` +
            (downApplied ? ` As you asked, your plan is ${plan} from now on.` : ""),
          action: "See your receipt",
          url: receiptLink,
        },
      };
    if (payer && N.email) await mail(N.email, prefix + payer.subject, { ...payer.body, intro: payer.body.intro + note, outro: PAYER() }, "payment email");

    // staff: the first that matches (plain renewals, natural endings and take-backs send nothing)
    const payments = { action: "Open payments", url: link("/admin/payments/") };
    const tellStaffAbout = (subject: string, body: Omit<Body, "outro">) => tellStaff(prefix + subject, { ...body, intro: body.intro + note });
    if (ended && unpaid)
      await tellStaffAbout(`Plan ended, unpaid: ${facility}, ${plan}`, {
        heading: "A plan ended unpaid",
        intro: `${plan} for ${facility} ended because its payment didn't go through after several tries.`,
        ...payments,
      });
    else if (started)
      await tellStaffAbout(`New purchase: ${facility}, ${plan}`, {
        heading: "A facility bought a plan",
        intro: `${facility} bought ${plan}, paid ${N.interval === "year" ? "yearly" : "monthly"}.`,
        ...payments,
      });
    else if (upgraded)
      await tellStaffAbout(`Plan upgraded: ${facility}`, { heading: "A facility upgraded its plan", intro: `${facility} moved from ${old} to ${plan}.`, ...payments });
    else if (failedTry)
      await tellStaffAbout(`Payment failed: ${facility}, ${plan}`, {
        heading: "A payment didn't go through",
        intro: `The payment for ${plan} on ${facility} didn't go through. The plan stays on while it is tried again.`,
        ...payments,
      });
    else if (downScheduled)
      await tellStaffAbout(`Plan going down: ${facility}`, {
        heading: "A facility's plan is going down",
        intro: `${facility} will move from ${plan} to ${billedName(N.scheduled_plan!)} on ${ends}.`,
        ...payments,
      });
    else if (cancelAsked)
      await tellStaffAbout(`Plan canceled: ${facility}, ${plan}`, { heading: "A plan was canceled", intro: `${plan} for ${facility} won't renew${stoppedBecause ? ` (${stoppedBecause})` : ""}. It stays on until ${ends}.`, ...payments });
  } catch (err) {
    console.error(`[email] paymentNotices failed: ${message(err)}`);
  }
}

const END_NOTICE_DAYS = 5; // "a few days" before a plan ends; the email gives the exact date

/** The daily job: a notice a few days before a canceled plan ends (and the listing drops to Base, or the add-on stops),
 *  once per paid period. Only cancel_at_period_end counts: a plan can be scheduled down only to another paid plan, and
 *  a drop after failed payments can't be foreseen (the failed-payment emails warn, the ended email says it happened). */
export async function planEndNotices(): Promise<number> {
  try {
    // claimed in one step, so it is never sent twice; a new period has a new end, so it can get a new notice
    const { rows } = await getPool().query<{
      plan: string;
      user_id: string | null;
      current_period_end: Date;
      provider: string;
      facility_name: string;
      facility_status: string;
      claimed_by: string | null;
    }>(
      `update subscription s set end_notice_for = s.current_period_end from facility f
       where f.id = s.facility_id and s.status = any($1) and s.cancel_at_period_end
         and s.current_period_end > now() and s.current_period_end <= now() + interval '${END_NOTICE_DAYS} days'
         and s.end_notice_for is distinct from s.current_period_end and ${counted("s")}
       returning s.plan, s.user_id, s.current_period_end, s.provider, f.name as facility_name, f.status as facility_status, f.claimed_by`,
      [LIVE],
    );
    for (const r of rows) {
      const to = await emailOf(r.user_id);
      if (!to) continue;
      const plan = billedName(r.plan);
      const ends = day(r.current_period_end);
      const after = r.plan === "adfree" ? "other programs' sponsored cards may show on your listing again" : "your listing moves to the free Base plan";
      // the payer asked for it only while the listing is open and theirs; otherwise renewals were stopped for them
      // (closed, suspended, changed hands), so the email doesn't offer to keep it
      const theirs = r.facility_status === "active" && r.claimed_by === r.user_id;
      const { prefix, note } = testLabel(r.provider);
      await mail(
        to,
        `${prefix}Your plan ends on ${ends}: ${r.facility_name}`,
        {
          heading: `${plan} ends on ${ends}`,
          intro:
            (theirs
              ? `${plan} for ${r.facility_name} ends on ${ends}, as asked. Then ${after}. To keep it, open your plan and billing page before then.`
              : `${plan} for ${r.facility_name} ends on ${ends}, and nothing more is charged for it.`) + note,
          ...(theirs ? { action: "Open your plan and billing", url: link("/portal/billing/") } : { action: "Open your portal", url: link("/portal/") }),
          outro: PAYER(),
        },
        "plan end notice",
      );
    }
    return rows.length;
  } catch (err) {
    console.error(`[email] planEndNotices failed: ${message(err)}`);
    return 0;
  }
}
