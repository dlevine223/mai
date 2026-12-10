"use server";

import { redirect } from "next/navigation";
import { refresh } from "next/cache";
import { getPool } from "./db";
import {
  ACCREDITORS,
  COST_PERIODS,
  DESCRIPTION_LIMIT,
  EDITABLE,
  FIELD_LABELS,
  audit,
  getFacility,
  giveFacilityTo,
  hasOpenClaim,
  insertClaim,
  setFamilyToFacility,
  uniqueSlug,
  workEmailMatches,
  type EditableField,
  type Facility,
  PREMIUM_FIELDS,
  FEATURED_FIELDS,
} from "./facilities";
import { rank } from "@/plans";
import { parseVideo } from "@/video";
import { INSURER_SLUGS } from "@/sites/marchmanactinfo/directory/insurers";
import { stopRenewals } from "./billing";
import { claimDecided, claimSent, decisionsDone, listingSent } from "./notices";
import { tooManyFrom } from "./limits";
import { getSignedIn, requireRole } from "./session";

// The facility side's form actions. Each one checks who is signed in and what they may do before
// touching anything (Next.js 16 guide: every Server Function is reachable by a direct request).

export type ActionState = { error?: string; field?: string; ok?: string; link?: string } | null; // link: a shortlist's share link

const text = (form: FormData, name: string, max = 200) => String(form.get(name) ?? "").trim().slice(0, max);
const digits = (s: string) => s.replace(/\D/g, "");
const fail = (error: string, field?: string): ActionState => ({ error, field });

/* ---------- claim a listing, or ask for one to be added (spec §6) ---------- */

export async function submitClaim(_prev: ActionState, form: FormData): Promise<ActionState> {
  const me = await getSignedIn();
  if (!me) return fail("Please log in first: your session may have ended.");

  const kind = form.get("kind") === "add" ? "add" : "claim";
  const applicant_name = text(form, "applicant_name", 120);
  const job_title = text(form, "job_title", 120);
  const work_phone = text(form, "work_phone", 30);
  const license_number = text(form, "license_number", 60) || null;
  const note = text(form, "note", 1000) || null;

  let proposed: Record<string, string> | null = null;
  if (kind === "add") {
    proposed = {
      name: text(form, "f_name", 160),
      street: text(form, "f_street", 160),
      city: text(form, "f_city", 80),
      zip: text(form, "f_zip", 10),
      phone: text(form, "f_phone", 30),
      website: text(form, "f_website", 200),
    };
    for (const [key, label] of [["name", "Facility name"], ["street", "Street address"], ["city", "City"], ["zip", "ZIP code"], ["phone", "Facility phone"]] as const)
      if (!proposed[key]) return fail(`Please fill in “${label}”.`, `f_${key}`);
    if (!/^\d{5}$/.test(proposed.zip)) return fail("Please use a 5-digit ZIP code.", "f_zip");
    if (digits(proposed.phone).length !== 10) return fail("Please give the facility phone as 10 digits, for example (954) 555-0100.", "f_phone");
  }
  if (!applicant_name) return fail("Please fill in “Your name”.", "applicant_name");
  if (!job_title) return fail("Please fill in “Your job title”.", "job_title");
  if (digits(work_phone).length !== 10) return fail("Please give a work phone of 10 digits that our staff can call.", "work_phone");
  if (!form.get("agree")) return fail("Please tick the box to confirm you may act for this facility.", "agree");

  let auto = false;
  let facility: Facility | null = null;
  if (kind === "claim") {
    facility = await getFacility({ slug: text(form, "facility") });
    if (!facility) return fail("We couldn't find that listing any more. Please search for it again.");
    if (facility.claimed_by === me.id) redirect("/portal/");
    if (await hasOpenClaim(me.id, facility.id)) return fail("Your claim for this listing is already waiting for review. We'll email you when it's decided.");
    auto = !facility.claimed_by && workEmailMatches(me.email, facility.website);
  }
  // each request emails every staff member, so one account can't flood their inboxes (or use up the day's emails)
  if (await tooManyFrom(me.id, "claim", 5, 24 * 60 * 60))
    return fail("You've sent several requests today. Please try again tomorrow, or write to us from our Support page.");

  const claimId = await insertClaim({
    kind,
    facility_id: facility?.id ?? null,
    user_id: me.id,
    method: auto ? "work_email" : "staff_review",
    status: auto ? "approved" : "pending",
    applicant_name,
    job_title,
    work_phone,
    license_number,
    note,
    proposed,
  });
  if (auto && facility) await giveFacilityTo(facility.id, me.id);
  if (me.role === "family") await setFamilyToFacility(me.id);
  await audit(me.id, auto ? "claim.approved.work_email" : `${kind}.submitted`, "claim", claimId, null, { facility: facility?.slug ?? proposed?.name });
  await claimSent(claimId); // staff are told; never throws, so the redirect below always happens

  redirect(`/portal/?claim=${auto ? "approved" : "pending"}`);
}

/* ---------- edit a listing: every change waits for staff review (spec §6) ---------- */

type Value = string | number | boolean | string[] | null;

function readFields(form: FormData, plan: string): { values: Partial<Record<EditableField, Value>>; error?: ActionState } {
  const values: Partial<Record<EditableField, Value>> = {};
  const str = (name: string, max: number) => text(form, name, max) || null;
  values.name = str("name", 160);
  values.street = str("street", 160);
  values.city = str("city", 80);
  values.zip = str("zip", 10);
  values.phone = str("phone", 30);
  values.description = String(form.get("description") ?? "").trim() || null;
  values.license_number = str("license_number", 60);
  const money = (name: string) => {
    const raw = digits(text(form, name, 12));
    return raw ? Number(raw) : null;
  };
  values.cost_min = money("cost_min");
  values.cost_max = money("cost_max");
  const period = text(form, "cost_period", 20);
  values.cost_period = COST_PERIODS.some(([k]) => k === period) ? period : null;
  const marchman = text(form, "accepts_marchman", 5);
  values.accepts_marchman = marchman === "yes" ? true : marchman === "no" ? false : null;
  values.accreditation = form
    .getAll("accreditation")
    .map(String)
    .filter((a) => ACCREDITORS.some(([k]) => k === a))
    .sort();
  // Premium and up only (spec §5.1). On Base these boxes are locked, so nothing is read for them.
  const premium = rank(plan) >= rank("premium");
  if (premium) {
    const site = text(form, "website", 200);
    values.website = site ? (/^https?:\/\//i.test(site) ? site : `https://${site}`) : null;
    values.intake_details = String(form.get("intake_details") ?? "").trim().slice(0, 2000) || null;
    values.insurer_keys = form
      .getAll("insurer_keys")
      .map(String)
      .filter((k) => INSURER_SLUGS.includes(k))
      .sort();
    values.insurers = text(form, "insurers", 400) || null;
  }
  // Featured and up (spec §5.1): a YouTube or Vimeo link, stored in one standard form.
  const featured = rank(plan) >= rank("featured");
  let videoError = false;
  if (featured) {
    const raw = text(form, "video_url", 300);
    const video = parseVideo(raw);
    values.video_url = video?.url ?? null;
    videoError = Boolean(raw && !video);
  }

  const limit = DESCRIPTION_LIMIT[plan] ?? 140;
  if (!values.name) return { values, error: fail("Please keep a facility name.", "name") };
  if (values.zip && !/^\d{5}$/.test(String(values.zip))) return { values, error: fail("Please use a 5-digit ZIP code.", "zip") };
  if (values.phone && digits(String(values.phone)).length !== 10)
    return { values, error: fail("Please give the phone as 10 digits, for example (954) 555-0100.", "phone") };
  if (values.description && String(values.description).length > limit)
    return { values, error: fail(`Your plan allows a description of up to ${limit} characters. This one has ${String(values.description).length}.`, "description") };
  if (values.cost_min !== null && values.cost_max !== null && Number(values.cost_min) > Number(values.cost_max))
    return { values, error: fail("“Cost: from” should be lower than “Cost: up to”.", "cost_min") };
  if ((values.cost_min !== null || values.cost_max !== null) && !values.cost_period)
    return { values, error: fail("Please choose what the cost covers (per day, week, month or the whole program).", "cost_period") };
  if (premium && values.website) {
    try {
      const u = new URL(String(values.website));
      if (!u.hostname.includes(".")) throw new Error("no domain");
    } catch {
      return { values, error: fail("Please check the website address: it should look like https://www.example.com.", "website") };
    }
  }
  if (videoError) return { values, error: fail("Please paste a YouTube or Vimeo link, for example https://www.youtube.com/watch?v=… or https://vimeo.com/….", "video_url") };
  if (premium && values.intake_details && String(values.intake_details).length > 600)
    return { values, error: fail("Please keep hours and intake details to 600 characters.", "intake_details") };
  return { values };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export async function saveListing(_prev: ActionState, form: FormData): Promise<ActionState> {
  const me = await requireRole(["facility", "professional", "admin"], "/portal/");
  const facility = await getFacility({ id: text(form, "id", 60) });
  if (!facility || (facility.claimed_by !== me.id && me.role !== "admin")) return fail("You can only edit listings you run.");

  const { values, error } = readFields(form, facility.plan);
  if (error) return error;

  const db = getPool();
  let count = 0;
  for (const field of EDITABLE) {
    if (PREMIUM_FIELDS.includes(field) && rank(facility.plan) < rank("premium")) continue;
    if (FEATURED_FIELDS.includes(field) && rank(facility.plan) < rank("featured")) continue;
    const before = facility[field as keyof Facility] as Value;
    const after = values[field] ?? null;
    if (same(before, after)) continue;
    await db.query(`update listing_change set status = 'replaced' where facility_id = $1 and field = $2 and status = 'pending'`, [facility.id, field]);
    const id = crypto.randomUUID();
    await db.query(`insert into listing_change (id, facility_id, user_id, field, before, after) values ($1, $2, $3, $4, $5, $6)`, [
      id,
      facility.id,
      me.id,
      field,
      JSON.stringify(before ?? null),
      JSON.stringify(after),
    ]);
    await audit(me.id, "listing.change.submitted", "facility", facility.id, { [field]: before }, { [field]: after });
    count++;
  }
  // one email to staff per save, not one per field; staff editing a listing aren't told about their own edit
  if (count && me.role !== "admin") await listingSent(facility, "changes", count);
  refresh();
  if (!count) return { ok: "Nothing has changed since your last save." };
  return { ok: `${count} change${count === 1 ? "" : "s"} sent for review. Our staff usually check within one working day; until then families see the current listing.` };
}

/* ---------- staff decisions (spec §16: one obvious button per item) ----------
   A decided item stays on screen with its green "Approved"/"Rejected" note (no page refresh), so staff
   see what they just did; it drops off the queue the next time the page loads. */

export async function decideClaim(_prev: ActionState, form: FormData): Promise<ActionState> {
  const me = await requireRole(["admin"], "/admin/listings/");
  const id = text(form, "id", 60);
  const decision = text(form, "decision", 10);
  const reason = text(form, "reason", 500);
  const db = getPool();
  const { rows } = await db.query(`select * from claim where id = $1 and status = 'pending'`, [id]);
  const claim = rows[0];
  if (!claim) {
    refresh();
    return fail("This request was already decided.");
  }

  if (decision === "reject") {
    if (!reason) return fail("Please write the reason. The applicant sees it.", `reason-${id}`);
    await db.query(`update claim set status = 'rejected', review_reason = $2, reviewed_by = $3, reviewed_at = now() where id = $1`, [id, reason, me.id]);
    await audit(me.id, `${claim.kind}.rejected`, "claim", id, null, { reason });
    await claimDecided(id);
    return { ok: "Rejected. The applicant will see your reason in their portal." };
  }

  if (claim.kind === "add") {
    if (form.get("license_checked") !== "yes")
      return fail("Check the DCF license first, then tick the box: staff add a facility only with a verified license (spec §6).", `license-${id}`);
    const p = claim.proposed as Record<string, string>;
    const facilityId = crypto.randomUUID();
    const slug = await uniqueSlug(`${p.name} ${p.city}`);
    await db.query(
      `insert into facility (id, slug, name, street, city, zip, phone, website, source, license_number, license_verified_at, claimed_by, claimed_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'added', $9, now(), $10, now())`,
      [facilityId, slug, p.name, p.street, p.city, p.zip, p.phone, p.website || null, claim.license_number, claim.user_id],
    );
    await db.query(`update claim set status = 'approved', facility_id = $2, reviewed_by = $3, reviewed_at = now() where id = $1`, [id, facilityId, me.id]);
    await audit(me.id, "add.approved", "facility", facilityId, null, { slug, claim: id });
  } else {
    const { rows: f } = await db.query(`select claimed_by from facility where id = $1`, [claim.facility_id]);
    // another account's plan on this listing runs out; it doesn't renew behind their back
    if (f[0]?.claimed_by && f[0].claimed_by !== claim.user_id) {
      try {
        await stopRenewals({ facilityId: claim.facility_id }, me.id);
      } catch (err) {
        console.error(`[billing] stopping renewals failed: ${(err as Error).message}`);
        return fail("We couldn't stop the current manager's payments just now, so nothing was changed. Please try again in a minute.");
      }
    }
    await giveFacilityTo(claim.facility_id, claim.user_id);
    await db.query(`update claim set status = 'approved', reviewed_by = $2, reviewed_at = now() where id = $1`, [id, me.id]);
    await audit(me.id, "claim.approved", "facility", claim.facility_id, { claimed_by: f[0]?.claimed_by ?? null }, { claimed_by: claim.user_id });
  }
  await setFamilyToFacility(claim.user_id);
  await claimDecided(id);
  return { ok: "Approved. The facility can now manage its listing in the portal." };
}

const COLUMN: Record<EditableField, string> = Object.fromEntries(EDITABLE.map((f) => [f, f])) as Record<EditableField, string>;

export async function decideChange(_prev: ActionState, form: FormData): Promise<ActionState> {
  const me = await requireRole(["admin"], "/admin/listings/");
  const id = text(form, "id", 60);
  const decision = text(form, "decision", 10);
  const reason = text(form, "reason", 500);
  const db = getPool();
  const { rows } = await db.query(`select * from listing_change where id = $1 and status = 'pending'`, [id]);
  const change = rows[0];
  if (!change) {
    refresh();
    return fail("This change was already decided.");
  }
  if (decision === "reject") {
    if (!reason) return fail("Please write the reason. The facility sees it.", `reason-${id}`);
    await db.query(`update listing_change set status = 'rejected', review_reason = $2, reviewed_by = $3, reviewed_at = now() where id = $1`, [id, reason, me.id]);
    await audit(me.id, "listing.change.rejected", "facility", change.facility_id, null, { field: change.field, reason });
    await decisionsDone(change.facility_id, "changes");
    return { ok: "Rejected." };
  }
  const column = COLUMN[change.field as EditableField];
  if (!column) return fail("Unknown field.");
  // A new license number has to be verified again (completeness score, spec §5.3).
  // A name approved here is a person's choice: no import or naming rule changes it back.
  const extra = column === "license_number" ? ", license_verified_at = null" : column === "name" ? ", name_by = 'staff'" : "";
  await db.query(`update facility set ${column} = $2, updated_at = now()${extra} where id = $1`, [change.facility_id, change.after]);
  await db.query(`update listing_change set status = 'approved', reviewed_by = $2, reviewed_at = now() where id = $1`, [id, me.id]);
  await audit(me.id, "listing.change.approved", "facility", change.facility_id, { [change.field]: change.before }, { [change.field]: change.after });
  await decisionsDone(change.facility_id, "changes");
  return { ok: `Approved: ${FIELD_LABELS[change.field as EditableField] ?? change.field} is now live.` };
}
