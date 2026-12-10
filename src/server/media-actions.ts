"use server";

import { refresh } from "next/cache";
import { OFFER_LIMIT, hasBeds, photoLimit, type PlanId } from "@/plans";
import { getPool } from "./db";
import { audit, getFacility, type Facility } from "./facilities";
import type { ActionState } from "./facility-actions";
import { ALT_MAX, BEDS, MAX_UPLOAD, OFFER_BODY_MAX, OFFER_TITLE_MAX } from "@/media-limits";
import { usage, type Offer, type Photo } from "./media";
import { decisionsDone, listingSent } from "./notices";
import { requireRole } from "./session";
import { prepareImage, removeImage, storageReady, storeImage } from "./storage";

// The portal's logo, photo, offer and bed forms, and the staff decisions on photos and offers.
// Every action checks who is signed in and that the listing is theirs (Next.js 16: every Server
// Function can be called directly, so the page hiding a button is not a check).

const text = (form: FormData, name: string, max = 200) => String(form.get(name) ?? "").trim().slice(0, max);
const fail = (error: string, field?: string): ActionState => ({ error, field });

async function ownListing(form: FormData): Promise<{ me: { id: string; role: string }; facility: Facility | null }> {
  const me = await requireRole(["facility", "professional", "admin"], "/portal/");
  const facility = await getFacility({ id: text(form, "facility", 60) });
  if (!facility || (facility.claimed_by !== me.id && me.role !== "admin")) return { me, facility: null };
  return { me, facility };
}
const NOT_YOURS = "You can only change listings you run.";

/* ---------- logo and photos ---------- */

export async function uploadImage(_prev: ActionState, form: FormData): Promise<ActionState> {
  const { me, facility } = await ownListing(form);
  if (!facility) return fail(NOT_YOURS);
  if (!storageReady()) return fail("Photo storage isn't switched on for this copy of the site yet.");
  const kind = form.get("kind") === "logo" ? "logo" : "photo";

  const used = await usage(facility.id);
  const limit = photoLimit(facility.plan);
  if (kind === "photo" && !limit) return fail("Photos come with the Premium plan and above. Your logo is free on every plan.");
  if (kind === "photo" && used.photos >= limit)
    return fail(`Your plan shows up to ${limit} photos and you have ${used.photos}. Remove one first, or move to a larger plan.`);

  const alt = kind === "logo" ? `${facility.name} logo` : text(form, "alt", ALT_MAX);
  if (!alt) return fail("Please describe the photo in a few words, for example “Front entrance” or “Shared lounge”. It's read aloud to people who can't see it.", "alt");

  const file = form.get("file");
  if (!(file instanceof File) || !file.size) return fail("Please choose a picture first.", "file");
  if (file.size > MAX_UPLOAD) return fail("That picture is too large. Please choose a smaller one (under 3 MB).", "file");

  const ready = await prepareImage(Buffer.from(await file.arrayBuffer()), kind);
  if ("error" in ready) return fail(ready.error, "file");
  const id = crypto.randomUUID();
  const url = await storeImage(id, ready.data);

  const db = getPool();
  if (kind === "logo") {
    // One logo waits at a time: a new one replaces the one still waiting.
    const { rows } = await db.query<Photo>(`delete from facility_photo where facility_id = $1 and kind = 'logo' and status = 'pending' returning url`, [facility.id]);
    for (const old of rows) await removeImage(old.url);
  }
  const { rows: pos } = await db.query<{ next: number }>(`select coalesce(max(position) + 1, 0)::int as next from facility_photo where facility_id = $1`, [facility.id]);
  await db.query(
    `insert into facility_photo (id, facility_id, kind, url, width, height, alt, position, uploaded_by) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, facility.id, kind, url, ready.width, ready.height, alt, pos[0].next, me.id],
  );
  await audit(me.id, `media.${kind}.uploaded`, "facility", facility.id, null, { photo: id, alt });
  if (me.role !== "admin") await listingSent(facility, kind, 1);
  refresh();
  return { ok: `Sent for review. Our staff usually check within one working day; families see the ${kind} once it's approved.` };
}

export async function removePhoto(_prev: ActionState, form: FormData): Promise<ActionState> {
  const { me, facility } = await ownListing(form);
  if (!facility) return fail(NOT_YOURS);
  const { rows } = await getPool().query<Photo>(`delete from facility_photo where id = $1 and facility_id = $2 returning *`, [text(form, "id", 60), facility.id]);
  if (rows[0]) {
    await removeImage(rows[0].url);
    await audit(me.id, `media.${rows[0].kind}.removed`, "facility", facility.id, { photo: rows[0].id, alt: rows[0].alt }, null);
    if (rows[0].status === "pending") await decisionsDone(facility.id, "media"); // removing the last waiting item empties the queue too
  }
  refresh();
  return { ok: "Removed." };
}

// The main photo is the first one; this moves a photo to the front.
export async function makeMainPhoto(_prev: ActionState, form: FormData): Promise<ActionState> {
  const { me, facility } = await ownListing(form);
  if (!facility) return fail(NOT_YOURS);
  const id = text(form, "id", 60);
  await getPool().query(
    `update facility_photo set position = (select coalesce(min(position), 0) - 1 from facility_photo where facility_id = $2) where id = $1 and facility_id = $2 and kind = 'photo'`,
    [id, facility.id],
  );
  await audit(me.id, "media.photo.main", "facility", facility.id, null, { photo: id });
  refresh();
  return { ok: "Done." };
}

/* ---------- offer cards (Featured 1, Priority 3) ---------- */

export async function addOffer(_prev: ActionState, form: FormData): Promise<ActionState> {
  const { me, facility } = await ownListing(form);
  if (!facility) return fail(NOT_YOURS);
  const limit = OFFER_LIMIT[facility.plan as PlanId] ?? 0;
  if (!limit) return fail("Offer cards come with the Featured and Priority plans.");
  if ((await usage(facility.id)).offers >= limit)
    return fail(`Your plan shows ${limit === 1 ? "one offer card" : `up to ${limit} offer cards`}. Remove one first, or move to a larger plan.`);

  const title = text(form, "title", OFFER_TITLE_MAX + 1);
  const body = String(form.get("body") ?? "").trim();
  let link = text(form, "link", 300) || null;
  if (!title) return fail("Please give the offer a short title.", "title");
  if (title.length > OFFER_TITLE_MAX) return fail(`Please keep the title to ${OFFER_TITLE_MAX} characters.`, "title");
  if (!body) return fail("Please describe the offer.", "body");
  if (body.length > OFFER_BODY_MAX) return fail(`Please keep the description to ${OFFER_BODY_MAX} characters. This one has ${body.length}.`, "body");
  if (link) {
    link = /^https?:\/\//i.test(link) ? link : `https://${link}`;
    try {
      if (!new URL(link).hostname.includes(".")) throw new Error("no domain");
    } catch {
      return fail("Please check the link: it should look like https://www.example.com/offer.", "link");
    }
  }
  const id = crypto.randomUUID();
  await getPool().query(`insert into facility_offer (id, facility_id, title, body, link, created_by) values ($1, $2, $3, $4, $5, $6)`, [
    id,
    facility.id,
    title,
    body,
    link,
    me.id,
  ]);
  await audit(me.id, "media.offer.submitted", "facility", facility.id, null, { offer: id, title });
  if (me.role !== "admin") await listingSent(facility, "offer", 1);
  refresh();
  return { ok: "Sent for review. Families see the offer once our staff approve it, usually within one working day." };
}

export async function removeOffer(_prev: ActionState, form: FormData): Promise<ActionState> {
  const { me, facility } = await ownListing(form);
  if (!facility) return fail(NOT_YOURS);
  const { rows } = await getPool().query<Offer>(`delete from facility_offer where id = $1 and facility_id = $2 returning *`, [text(form, "id", 60), facility.id]);
  if (rows[0]) await audit(me.id, "media.offer.removed", "facility", facility.id, { offer: rows[0].id, title: rows[0].title }, null);
  if (rows[0]?.status === "pending") await decisionsDone(facility.id, "media");
  refresh();
  return { ok: "Removed." };
}

/* ---------- bed availability (Featured and up): shows at once ---------- */

export async function setBeds(_prev: ActionState, form: FormData): Promise<ActionState> {
  const { me, facility } = await ownListing(form);
  if (!facility) return fail(NOT_YOURS);
  if (!hasBeds(facility.plan)) return fail("Bed availability comes with the Featured and Priority plans.");
  const value = text(form, "beds", 20);
  const beds = BEDS.some(([k]) => k === value) ? value : null;
  if (value && !beds) return fail("Please choose one of the options.", "beds");
  await getPool().query(`update facility set beds = $2, beds_updated_at = case when $2::text is null then null else now() end, updated_at = now() where id = $1`, [
    facility.id,
    beds,
  ]);
  await audit(me.id, "facility.beds", "facility", facility.id, { beds: facility.beds }, { beds });
  refresh();
  return { ok: beds ? "Updated. Families see it now, with today's date." : "Cleared. Families no longer see bed availability." };
}

/* ---------- staff decisions (spec §16: one obvious button per item) ---------- */

export async function decidePhoto(_prev: ActionState, form: FormData): Promise<ActionState> {
  const me = await requireRole(["admin"], "/admin/listings/");
  const id = text(form, "id", 60);
  const reason = text(form, "reason", 500);
  const db = getPool();
  const { rows } = await db.query<Photo>(`select * from facility_photo where id = $1 and status = 'pending'`, [id]);
  const photo = rows[0];
  if (!photo) {
    refresh();
    return fail("This was already decided.");
  }
  if (form.get("decision") === "reject") {
    if (!reason) return fail("Please write the reason. The facility sees it.", `reason-${id}`);
    await removeImage(photo.url); // a rejected picture is never kept
    await db.query(`update facility_photo set status = 'rejected', review_reason = $2, reviewed_by = $3, reviewed_at = now() where id = $1`, [id, reason, me.id]);
    await audit(me.id, `media.${photo.kind}.rejected`, "facility", photo.facility_id, null, { photo: id, reason });
    await decisionsDone(photo.facility_id, "media");
    return { ok: "Rejected. The facility sees your reason in its portal." };
  }
  if (photo.kind === "logo") {
    // The new logo replaces the old one.
    const { rows: old } = await db.query<Photo>(`delete from facility_photo where facility_id = $1 and kind = 'logo' and status = 'approved' returning url`, [photo.facility_id]);
    for (const o of old) await removeImage(o.url);
  }
  await db.query(`update facility_photo set status = 'approved', reviewed_by = $2, reviewed_at = now() where id = $1`, [id, me.id]);
  await audit(me.id, `media.${photo.kind}.approved`, "facility", photo.facility_id, null, { photo: id });
  await decisionsDone(photo.facility_id, "media");
  return { ok: `Approved: the ${photo.kind} is now on the listing.` };
}

export async function decideOffer(_prev: ActionState, form: FormData): Promise<ActionState> {
  const me = await requireRole(["admin"], "/admin/listings/");
  const id = text(form, "id", 60);
  const reason = text(form, "reason", 500);
  const db = getPool();
  const { rows } = await db.query<Offer>(`select * from facility_offer where id = $1 and status = 'pending'`, [id]);
  const offer = rows[0];
  if (!offer) {
    refresh();
    return fail("This was already decided.");
  }
  if (form.get("decision") === "reject") {
    if (!reason) return fail("Please write the reason. The facility sees it.", `reason-${id}`);
    await db.query(`update facility_offer set status = 'rejected', review_reason = $2, reviewed_by = $3, reviewed_at = now() where id = $1`, [id, reason, me.id]);
    await audit(me.id, "media.offer.rejected", "facility", offer.facility_id, null, { offer: id, reason });
    await decisionsDone(offer.facility_id, "media");
    return { ok: "Rejected. The facility sees your reason in its portal." };
  }
  await db.query(`update facility_offer set status = 'approved', reviewed_by = $2, reviewed_at = now() where id = $1`, [id, me.id]);
  await audit(me.id, "media.offer.approved", "facility", offer.facility_id, null, { offer: id });
  await decisionsDone(offer.facility_id, "media");
  return { ok: "Approved: the offer is now on the listing." };
}
