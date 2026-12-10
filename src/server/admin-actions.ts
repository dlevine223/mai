"use server";

import { getPool } from "./db";
import { stopRenewals } from "./billing";
import { audit, uniqueSlug, clearTeam } from "./facilities";
import { requireRole } from "./session";
import type { ActionState } from "./facility-actions";
import { tidyName } from "@/sites/marchmanactinfo/directory/tidy-names.mjs";

// Staff actions on any facility (build spec §16). Every one needs a note and lands in the audit log.

const text = (form: FormData, name: string, max = 200) => String(form.get(name) ?? "").trim().slice(0, max);
const fail = (error: string, field?: string): ActionState => ({ error, field });
const digits = (s: string) => s.replace(/\D/g, "");

export async function setFacilityStatus(_prev: ActionState, form: FormData): Promise<ActionState> {
  const me = await requireRole(["admin"], "/admin/facilities/");
  const id = text(form, "id", 60);
  const status = text(form, "status", 20);
  const note = text(form, "note", 300);
  if (!["active", "closed", "suspended"].includes(status)) return fail("Please choose a status.");
  if (!note) return fail("Please add a short note: why.", "note");
  const { rows } = await getPool().query<{ status: string }>(`select status from facility where id = $1`, [id]);
  if (!rows[0]) return fail("Facility not found.");
  // a closed or suspended listing's paid plan runs out; it doesn't renew behind the payer's back
  let stopped = 0;
  if (status !== "active") {
    try {
      stopped = await stopRenewals({ facilityId: id }, me.id, status === "closed" ? "the listing was closed" : "the listing was suspended");
    } catch (err) {
      console.error(`[billing] stopping renewals failed: ${(err as Error).message}`);
      return fail("We couldn't stop this listing's payments just now, so nothing was changed. Please try again in a minute.");
    }
  }
  await getPool().query(`update facility set status = $2, updated_at = now() where id = $1`, [id, status]);
  await audit(me.id, "facility.status", "facility", id, { status: rows[0].status }, { status, note });
  return {
    ok:
      status === "active"
        ? "Active: the page is public again."
        : "Saved. The page now answers “not found”, and the listing leaves search results. Nothing is deleted." +
          (stopped ? " Its paid plan won't renew: it stays on until the end of the time already paid." : ""),
  };
}

// The name families see. Staff's words stay until staff change them: no import and no rule touches them again.
export async function setListingName(_prev: ActionState, form: FormData): Promise<ActionState> {
  const me = await requireRole(["admin"], "/admin/facilities/");
  const id = text(form, "id", 60);
  const back = form.get("back") === "yes";
  const { rows } = await getPool().query<{ name: string; name2: string | null; source_name: string | null; source_name2: string | null; claimed_by: string | null }>(
    `select name, name2, source_name, source_name2, claimed_by from facility where id = $1`,
    [id],
  );
  const was = rows[0];
  if (!was) return fail("Facility not found.");
  if (was.claimed_by) return fail("This listing has a manager: its name is theirs to change, in the listing editor.");
  if (back && !was.source_name) return fail("This listing didn't come from FindTreatment.gov, so there is no automatic name to go back to.");
  const name = text(form, "name", 160);
  const now = back ? tidyName(was.source_name!, was.source_name2) : { name, name2: text(form, "name2", 160) || null };
  if (!now.name) return fail("Please give the name families should see.", "name");
  const { rowCount } = await getPool().query(`update facility set name = $2, name2 = $3, name_by = $4, updated_at = now() where id = $1 and claimed_by is null`, [
    id,
    now.name,
    now.name2,
    back ? "tidy" : "staff",
  ]);
  if (!rowCount) return fail("Someone claimed this listing a moment ago: its name is theirs to change now.");
  await audit(me.id, back ? "facility.name.automatic" : "facility.name.staff", "facility", id, { name: was.name, name2: was.name2 }, now);
  return { ok: back ? `Back to the automatic name: ${[now.name, now.name2].filter(Boolean).join(", ")}.` : "Saved. Families see this name now, and imports won't change it." };
}

export async function releaseClaim(_prev: ActionState, form: FormData): Promise<ActionState> {
  const me = await requireRole(["admin"], "/admin/facilities/");
  const id = text(form, "id", 60);
  const note = text(form, "note", 300);
  if (!note) return fail("Please add a short note: why the manager is removed.", "note");
  const { rows } = await getPool().query<{ claimed_by: string | null }>(`select claimed_by from facility where id = $1`, [id]);
  if (!rows[0]?.claimed_by) return fail("Nobody manages this listing.");
  try {
    await stopRenewals({ facilityId: id }, me.id); // the manager's plan runs out; it doesn't renew behind their back
  } catch (err) {
    console.error(`[billing] stopping renewals failed: ${(err as Error).message}`);
    return fail("We couldn't stop this listing's payments just now, so nothing was changed. Please try again in a minute.");
  }
  await getPool().query(`update facility set claimed_by = null, claimed_at = null, updated_at = now() where id = $1`, [id]);
  await clearTeam(id);
  await audit(me.id, "facility.claim.released", "facility", id, { claimed_by: rows[0].claimed_by }, { claimed_by: null, note });
  return { ok: "The manager was removed. The listing is unclaimed; anyone who runs it can claim it again." };
}

// Spec §6: "staff add them only with a verified state license (source 'added')".
export async function addFacility(_prev: ActionState, form: FormData): Promise<ActionState> {
  const me = await requireRole(["admin"], "/admin/facilities/");
  const f = {
    name: text(form, "name", 160),
    street: text(form, "street", 160),
    city: text(form, "city", 80),
    county: text(form, "county", 80),
    zip: text(form, "zip", 10),
    phone: text(form, "phone", 30),
    website: text(form, "website", 200),
    license: text(form, "license", 60),
    lookup: text(form, "lookup", 300),
  };
  for (const [key, label] of [["name", "Facility name"], ["street", "Street address"], ["city", "City"], ["zip", "ZIP code"], ["phone", "Phone"], ["license", "DCF license number"]] as const)
    if (!f[key]) return fail(`Please fill in “${label}”.`, key);
  if (!/^\d{5}$/.test(f.zip)) return fail("Please use a 5-digit ZIP code.", "zip");
  if (digits(f.phone).length !== 10) return fail("Please give the phone as 10 digits.", "phone");
  if (!/^https?:\/\//i.test(f.lookup)) return fail("Please paste the address of the DCF page that shows this license.", "lookup");
  const id = crypto.randomUUID();
  const slug = await uniqueSlug(`${f.name} ${f.city}`);
  await getPool().query(
    `insert into facility (id, slug, name, street, city, county, zip, phone, website, source, license_number, license_verified_at, license_verified_by, license_lookup_url)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'added', $10, now(), $11, $12)`,
    [id, slug, f.name, f.street, f.city, f.county || null, f.zip, f.phone, f.website || null, f.license, me.id, f.lookup],
  );
  await audit(me.id, "facility.added.by_staff", "facility", id, null, { slug, license: f.license });
  return { ok: `Added. Its page is /facilities/${slug}/.` };
}
