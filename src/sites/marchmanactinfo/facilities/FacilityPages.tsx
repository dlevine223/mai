import { Suspense } from "react";
import type { Metadata } from "next";
import { accountsReady, databaseReady } from "@/server/db";
import {
  ACCREDITORS,
  COST_PERIODS,
  DESCRIPTION_LIMIT,
  FIELD_LABELS,
  PLAN_NAMES,
  claimsBy,
  facilitiesOwnedBy,
  getFacility,
  pendingChanges,
  pendingChangesFor,
  pendingClaims,
  licensesToCheck,
  recentlyRejectedFor,
  searchFacilities,
  workEmailMatches,
  type EditableField,
  type Facility,
} from "@/server/facilities";
import { getSignedIn, requireRole } from "@/server/session";
import { memberOf } from "@/server/team";
import { rank } from "@/plans";
import { insurerNames } from "../directory/insurers";
import { Arrow } from "../icons";
import { TextPage } from "../pages/TextPage";
import { RegisterForm } from "../account/AccountForms";
import a from "../account/account.module.css";
import { ClaimForm } from "./ClaimForm";
import { DecisionForm } from "./DecisionForm";
import { LicenseDecision } from "./MessageForms";
import { ListingEditor, type EditorFacility } from "./ListingEditor";
import { MediaQueue } from "./MediaPages";
import s from "./facilities.module.css";

// The facility side (site map v1, 3.6 and 3.7; build spec §5.1, §6, §16): find and claim a listing,
// join, manage the listing in the portal, and the staff queue that approves claims and changes.

type Search = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const DCF_LICENSING = "https://www.myflfamilies.com/services/licensing/samh/";

export const facilityMetadata = (title: string, index = false): Metadata => ({
  title: { absolute: `${title} | MarchmanActInfo.com` },
  ...(index ? { alternates: { canonical: "https://www.marchmanactinfo.com/for-facilities/claim/" } } : { robots: { index: false, follow: false } }),
});

function Loading() {
  return <p className={a.lede}>Loading…</p>;
}

function NotOpen({ what }: { what: string }) {
  return (
    <p className={a.notice} role="status">
      <strong>{what} isn&apos;t switched on yet on this copy of the site.</strong> It opens with the facility directory.
    </p>
  );
}

const address = (f: Pick<Facility, "street" | "city" | "zip" | "state">) => [f.street, f.city, [f.state, f.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");

/* ---------- /for-facilities/claim/ ---------- */

async function Results({ searchParams }: { searchParams: Search }) {
  const params = await searchParams;
  const q = one(params.q);
  const zip = one(params.zip);
  const found = q || zip ? await searchFacilities(q, zip) : null;
  return (
    <>
      <form className={s.search} action="/for-facilities/claim/" method="get" role="search">
        <label>
          <span>Facility name</span>
          <input name="q" defaultValue={q} autoComplete="organization" />
        </label>
        <label>
          <span>ZIP code</span>
          <input name="zip" defaultValue={zip} inputMode="numeric" maxLength={5} />
        </label>
        <button className="btn btn-red" type="submit">
          Search
        </button>
      </form>
      {found && (
        <>
          <h2 className={a.section}>{found.length ? `${found.length} listing${found.length === 1 ? "" : "s"} found` : "No listing matched"}</h2>
          {found.length ? (
            <ul className={s.results}>
              {found.map((f) => (
                <li key={f.id} className={s.result}>
                  <div>
                    <h3>{f.name}</h3>
                    <p>
                      {address(f)}
                      {f.phone ? ` · ${f.phone}` : ""}
                    </p>
                    {f.claimed_by && <span className={s.badge}>Claimed</span>}
                  </div>
                  <a href={`/for-facilities/join/?facility=${encodeURIComponent(f.slug)}`}>
                    {f.claimed_by ? "I run this facility" : "Claim this listing"} <Arrow />
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p className={a.lede}>Try fewer words from the name, or search by ZIP code alone.</p>
          )}
        </>
      )}
      <p className={a.notice}>
        <strong>Not listed?</strong> The directory comes from FindTreatment.gov&apos;s Florida listings. If you can&apos;t find your facility,{" "}
        <a href="/for-facilities/join/?new=1">ask us to add it</a>. Our staff add a facility once its DCF license is checked.
      </p>
    </>
  );
}

export function ClaimSearchPage({ searchParams }: { searchParams: Search }) {
  return (
    <TextPage
      title="Claim your listing"
      subtitle="Free for every Florida facility. Claim your listing to correct it, add your own details and see how families find you."
    >
      {databaseReady() ? (
        <Suspense fallback={<Loading />}>
          <Results searchParams={searchParams} />
        </Suspense>
      ) : (
        <NotOpen what="Claiming" />
      )}
    </TextPage>
  );
}

/* ---------- /for-facilities/join/ ---------- */

function Steps({ now }: { now: 1 | 2 }) {
  const items = ["Create your account", "Tell us about you and your facility", "Turn on two-step sign-in", "Manage your listing"];
  return (
    <ol className={s.steps} aria-label="Steps">
      {items.map((label, i) => (
        <li key={label} className={i + 1 === now ? s.now : i + 1 < now ? s.done : undefined} aria-current={i + 1 === now ? "step" : undefined}>
          {label}
        </li>
      ))}
    </ol>
  );
}

function FacilitySummary({ f }: { f: Facility }) {
  return (
    <div className={s.summary}>
      <h2>{f.name}</h2>
      <p>
        {address(f)}
        {f.phone ? ` · ${f.phone}` : ""}
        {f.website ? ` · ${f.website.replace(/^https?:\/\//, "")}` : ""}
      </p>
    </div>
  );
}

async function JoinBody({ searchParams }: { searchParams: Search }) {
  const params = await searchParams;
  const slug = one(params.facility);
  const isNew = one(params.new) === "1";
  const here = slug ? `/for-facilities/join/?facility=${encodeURIComponent(slug)}` : "/for-facilities/join/?new=1";

  if (!slug && !isNew) {
    return (
      <ul className={a.cards}>
        <li className={a.card}>
          <h2>My facility is listed</h2>
          <p>Find it by name or ZIP code, then claim it.</p>
          <a href="/for-facilities/claim/">
            Find my listing <Arrow />
          </a>
        </li>
        <li className={a.card}>
          <h2>My facility isn&apos;t listed</h2>
          <p>Tell us about it. Our staff add it once its DCF license is checked.</p>
          <a href="/for-facilities/join/?new=1">
            Ask to add it <Arrow />
          </a>
        </li>
      </ul>
    );
  }

  const facility = slug ? await getFacility({ slug }) : null;
  if (slug && !facility) {
    return (
      <p className={a.notice} role="status">
        We couldn&apos;t find that listing. <a href="/for-facilities/claim/">Search for it again</a>, or{" "}
        <a href="/for-facilities/join/?new=1">ask us to add your facility</a>.
      </p>
    );
  }

  const me = await getSignedIn();
  if (!me) {
    return (
      <>
        <Steps now={1} />
        {facility && <FacilitySummary f={facility} />}
        <p className={a.lede}>
          First, your own account. Use your work email: if it matches the facility&apos;s website, your claim is approved
          straight away.
        </p>
        <RegisterForm callbackURL={here} submitLabel="Create account and continue" />
      </>
    );
  }

  if (facility && facility.claimed_by === me.id) {
    return (
      <p className={a.notice} role="status">
        You already manage <strong>{facility.name}</strong>. <a href="/portal/">Open your portal</a>.
      </p>
    );
  }

  const instant = facility && !facility.claimed_by && workEmailMatches(me.email, facility.website);
  return (
    <>
      <Steps now={2} />
      {facility && <FacilitySummary f={facility} />}
      <p className={a.lede}>
        {!facility
          ? "Tell us about the facility and about you. Our staff check its DCF license and call the facility, usually within one working day."
          : facility.claimed_by
            ? "This listing is already managed by someone else. If you run it, send this form: our staff will look into it and contact you."
            : instant
              ? `Your email (${me.email}) is on the same domain as the facility's website, so your claim is approved as soon as you send this.`
              : "Our staff check each claim by calling the facility's listed phone number and asking for you, usually within one working day."}
      </p>
      <ClaimForm kind={facility ? "claim" : "add"} facilitySlug={facility?.slug} defaultName={me.name} />
    </>
  );
}

export function JoinPage({ searchParams }: { searchParams: Search }) {
  return (
    <TextPage title="Manage your facility's listing" subtitle="Free on every plan. You never pay per call, per message or per family.">
      {accountsReady() ? (
        <Suspense fallback={<Loading />}>
          <JoinBody searchParams={searchParams} />
        </Suspense>
      ) : (
        <NotOpen what="Joining" />
      )}
    </TextPage>
  );
}

/* ---------- /portal/ ---------- */

async function PortalBody({ searchParams }: { searchParams: Search }) {
  const me = await requireRole(["facility", "professional", "admin"], "/portal/");
  const flag = one((await searchParams).claim);
  const [mine, claims, teams] = await Promise.all([facilitiesOwnedBy(me.id), claimsBy(me.id), memberOf(me.id)]);
  const open = claims.filter((c) => c.status !== "approved");
  const pendingCounts = await Promise.all(mine.map((f) => pendingChangesFor(f.id).then((r) => r.length)));
  return (
    <>
      {flag === "approved" && (
        <p className={a.ok} role="status">
          Your claim is approved. You can manage the listing below.
        </p>
      )}
      {flag === "pending" && (
        <p className={a.ok} role="status">
          Thank you. Our staff will check your request, usually within one working day. The answer appears on this page.
        </p>
      )}
      <p className={a.lede}>
        Signed in as <strong>{me.email}</strong>.
      </p>
      {/* the portal's places, as tiles at the top (they were a line of links at the foot until 2026-12-03) */}
      <nav aria-label="Facility portal">
        <ul className={`${a.cards} ${a.tools}`}>
          {[
            ["/portal/inbox/", "Inbox"],
            ["/portal/results/", "Results"],
            ["/portal/billing/", "Plan and billing"],
            ["/for-facilities/claim/", "Claim another listing"],
            ["/for-facilities/join/?new=1", "Ask us to add a facility"],
          ].map(([href, label]) => (
            <li key={href} className={a.card}>
              <a href={href}>
                {label} <Arrow />
              </a>
            </li>
          ))}
        </ul>
      </nav>

      <h2 className={a.section}>Your listings</h2>
      {mine.length ? (
        <ul className={s.results}>
          {mine.map((f, i) => (
            <li key={f.id} className={s.facilityCard}>
              <div>
                <h3>{f.name}</h3>
                <p>{address(f)}</p>
                <p>
                  <span className={s.badge}>{PLAN_NAMES[f.plan] ?? f.plan}</span>{" "}
                  {pendingCounts[i] > 0 && (
                    <span className={`${s.badge} ${s.badgeWarn}`}>
                      {pendingCounts[i]} change{pendingCounts[i] === 1 ? "" : "s"} waiting for review
                    </span>
                  )}
                </p>
              </div>
              <p className={s.cardLinks}>
                <a href={`/portal/listing/?id=${encodeURIComponent(f.id)}`}>
                  Edit listing <Arrow />
                </a>
                <a href={`/portal/photos/?id=${encodeURIComponent(f.id)}`}>
                  Logo, photos and offers <Arrow />
                </a>
                <a href={`/portal/team/?id=${encodeURIComponent(f.id)}`}>
                  Team and messages <Arrow />
                </a>
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className={a.lede}>No listing yet.</p>
      )}

      {teams.length > 0 && (
        <>
          <h2 className={a.section}>Listings you answer messages for</h2>
          <ul className={s.results}>
            {teams.map((t) => (
              <li key={t.id} className={s.facilityCard}>
                <div>
                  <h3>{t.name}</h3>
                  <p>
                    {t.active ? (
                      <span className={s.badge}>On the team</span>
                    ) : (
                      <span className={`${s.badge} ${s.badgeWarn}`}>Paused: the listing&apos;s plan includes fewer people</span>
                    )}
                  </p>
                </div>
                <a href="/portal/inbox/">
                  Inbox <Arrow />
                </a>
              </li>
            ))}
          </ul>
        </>
      )}

      {open.length > 0 && (
        <>
          <h2 className={a.section}>Your requests</h2>
          <ul className={s.results}>
            {open.map((c) => (
              <li key={c.id} className={s.facilityCard}>
                <div>
                  <h3>{c.facility_name ?? c.proposed?.name ?? "Facility"}</h3>
                  <p>
                    {c.kind === "add" ? "Asked to add this facility" : "Claimed this listing"} on{" "}
                    {new Date(c.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York" })}
                  </p>
                  {c.status === "rejected" && c.review_reason && <p>Reason: {c.review_reason}</p>}
                </div>
                <span className={`${s.badge} ${c.status === "rejected" ? s.badgeNo : s.badgeWarn}`}>
                  {c.status === "pending" ? "Waiting for review" : "Not approved"}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}

    </>
  );
}

export function PortalPage({ searchParams }: { searchParams: Search }) {
  return (
    <TextPage title="Facility portal">
      {accountsReady() ? (
        <Suspense fallback={<Loading />}>
          <PortalBody searchParams={searchParams} />
        </Suspense>
      ) : (
        <NotOpen what="The facility portal" />
      )}
    </TextPage>
  );
}

/* ---------- /portal/listing/ ---------- */

function show(field: string, value: unknown): string {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length)) return "(empty)";
  if (field === "accepts_marchman") return value ? "Yes" : "No";
  if (field === "accreditation") return (value as string[]).map((v) => ACCREDITORS.find(([k]) => k === v)?.[1] ?? v).join(", ");
  if (field === "insurer_keys") return insurerNames(value as string[]).join(", ") || "(empty)";
  if (field === "cost_period") return COST_PERIODS.find(([k]) => k === value)?.[1] ?? String(value);
  if (field === "cost_min" || field === "cost_max") return `$${Number(value).toLocaleString("en-US")}`;
  return String(value);
}

async function ListingBody({ searchParams }: { searchParams: Search }) {
  const me = await requireRole(["facility", "professional", "admin"], "/portal/listing/");
  const id = one((await searchParams).id);
  const facility = id ? await getFacility({ id }) : null;
  if (!facility || (facility.claimed_by !== me.id && me.role !== "admin")) {
    return (
      <p className={a.notice} role="status">
        This isn&apos;t one of your listings. <a href="/portal/">Back to your portal</a>.
      </p>
    );
  }
  const [pending, rejected] = await Promise.all([pendingChangesFor(facility.id), recentlyRejectedFor(facility.id)]);
  // Show what they last sent, not the live value, for fields still waiting for review.
  const latest = new Map(pending.map((c) => [c.field, c.after]));
  const v = (field: EditableField) => (latest.has(field) ? latest.get(field) : facility[field as keyof Facility]);
  const str = (field: EditableField) => {
    const x = v(field);
    return x === null || x === undefined ? "" : String(x);
  };
  const editor: EditorFacility = {
    id: facility.id,
    name: str("name"),
    street: str("street"),
    city: str("city"),
    zip: str("zip"),
    phone: str("phone"),
    description: str("description"),
    cost_min: str("cost_min"),
    cost_max: str("cost_max"),
    cost_period: str("cost_period"),
    accepts_marchman: v("accepts_marchman") === true ? "yes" : v("accepts_marchman") === false ? "no" : "",
    license_number: str("license_number"),
    accreditation: (v("accreditation") as string[] | null) ?? [],
    website: str("website"),
    intake_details: str("intake_details"),
    insurers: str("insurers"),
    insurer_keys: (v("insurer_keys") as string[] | null) ?? [],
    video_url: str("video_url"),
  };
  const premium = rank(facility.plan) >= rank("premium");
  const featured = rank(facility.plan) >= rank("featured");

  return (
    <>
      <p className={a.lede}>
        <span className={s.badge}>{PLAN_NAMES[facility.plan] ?? facility.plan}</span> Families see the current listing until our
        staff approve each change, usually within one working day.
      </p>
      {pending.length > 0 && (
        <div className={s.pending} role="status">
          <strong>Waiting for review:</strong>
          <ul>
            {pending.map((c) => (
              <li key={c.id}>
                {FIELD_LABELS[c.field as EditableField] ?? c.field}: {show(c.field, c.after)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {rejected.length > 0 && (
        <div className={s.pending}>
          <strong>Not approved in the last 30 days:</strong>
          <ul>
            {rejected.map((c) => (
              <li key={c.id}>
                {FIELD_LABELS[c.field as EditableField] ?? c.field}: {c.review_reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      <ListingEditor facility={editor} descriptionLimit={DESCRIPTION_LIMIT[facility.plan] ?? 140} accreditors={ACCREDITORS} periods={COST_PERIODS} premium={premium} featured={featured} />

      <h2 className={`${a.section} ${s.spaced}`}>Sponsored places</h2>
      {featured ? (
        <p>Your plan includes a labeled “Sponsored” place in the search results your listing matches, and on the pages of free listings nearby.</p>
      ) : (
        <ul className={s.locked}>
          <li>Featured and Priority: a labeled “Sponsored” place in the search results your listing matches, and on the pages of free listings nearby</li>
        </ul>
      )}
      <p className={a.alt}>
        <a href={`/portal/photos/?id=${encodeURIComponent(facility.id)}`}>Logo, photos, offers and beds</a> · <a href="/portal/inbox/">Inbox</a> ·{" "}
        <a href="/portal/billing/">Your plan and billing</a> · <a href="/pricing/">Compare plans</a>
      </p>
    </>
  );
}

export function ListingPage({ searchParams }: { searchParams: Search }) {
  return (
    <TextPage title="Edit your listing">
      {accountsReady() ? (
        <Suspense fallback={<Loading />}>
          <ListingBody searchParams={searchParams} />
        </Suspense>
      ) : (
        <NotOpen what="The facility portal" />
      )}
    </TextPage>
  );
}

/* ---------- /admin/listings/ ---------- */

const when = (d: Date) => new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/New_York" });

async function AdminListingsBody() {
  await requireRole(["admin"], "/admin/listings/");
  const [claims, changes, licenses] = await Promise.all([pendingClaims(), pendingChanges(), licensesToCheck()]);
  return (
    <>
      <h2 className={a.section} id="claims">Claims and new facilities ({claims.length})</h2>
      {claims.length ? (
        <ul className={s.queue}>
          {claims.map((c) => (
            <li key={c.id} className={s.item}>
              <h3>
                {c.kind === "add" ? `New facility: ${c.proposed?.name}` : c.facility_name}{" "}
                {c.facility_owner && <span className={`${s.badge} ${s.badgeWarn}`}>Already managed by {c.facility_owner}</span>}
              </h3>
              <dl className={s.facts}>
                {c.kind === "add" ? (
                  <>
                    <dt>Address</dt>
                    <dd>{[c.proposed?.street, c.proposed?.city, `FL ${c.proposed?.zip ?? ""}`].filter(Boolean).join(", ")}</dd>
                    <dt>Facility phone</dt>
                    <dd>{c.proposed?.phone}</dd>
                    <dt>Website</dt>
                    <dd>{c.proposed?.website || "(none given)"}</dd>
                  </>
                ) : (
                  <>
                    <dt>Listing</dt>
                    <dd>
                      {[c.facility_city, c.facility_zip].filter(Boolean).join(" ")} · listed phone {c.facility_phone ?? "(none)"} ·{" "}
                      {c.facility_website ?? "no website"}
                    </dd>
                  </>
                )}
                <dt>Applicant</dt>
                <dd>
                  {c.applicant_name}, {c.job_title}
                </dd>
                <dt>Account email</dt>
                <dd>{c.email}</dd>
                <dt>Work phone given</dt>
                <dd>{c.work_phone}</dd>
                <dt>DCF license</dt>
                <dd>{c.license_number ?? "(not given)"}</dd>
                {c.note && (
                  <>
                    <dt>Note</dt>
                    <dd>{c.note}</dd>
                  </>
                )}
                <dt>Sent</dt>
                <dd>{when(c.created_at)}</dd>
              </dl>
              <p className={a.alt}>
                {c.kind === "add" ? (
                  <>
                    Check the license on <a href={DCF_LICENSING}>DCF&apos;s licensing page</a>, then call the facility phone above and ask for{" "}
                    {c.applicant_name}.
                  </>
                ) : (
                  <>Call the listed phone number (not the number they gave) and ask for {c.applicant_name}.</>
                )}
              </p>
              <DecisionForm kind="claim" id={c.id} needsLicenseCheck={c.kind === "add"} />
            </li>
          ))}
        </ul>
      ) : (
        <p className={a.lede}>Nothing waiting.</p>
      )}

      <LicenseChecks list={licenses} />

      <h2 className={`${a.section} ${s.spaced}`} id="changes">Listing changes ({changes.length})</h2>
      {changes.length ? (
        <ul className={s.queue}>
          {changes.map((c) => (
            <li key={c.id} className={s.item}>
              <h3>
                {c.facility_name}: {FIELD_LABELS[c.field as EditableField] ?? c.field}
              </h3>
              <div className={s.beforeAfter}>
                <div>
                  <b>Now</b>
                  {show(c.field, c.before)}
                </div>
                <div>
                  <b>Proposed</b>
                  {show(c.field, c.after)}
                </div>
              </div>
              <p className={a.alt}>
                From {c.email ?? "a deleted account"}, {when(c.created_at)}
              </p>
              <DecisionForm kind="change" id={c.id} />
            </li>
          ))}
        </ul>
      ) : (
        <p className={a.lede}>Nothing waiting.</p>
      )}

      <MediaQueue />
    </>
  );
}

function LicenseChecks({ list }: { list: Awaited<ReturnType<typeof licensesToCheck>> }) {
  return (
    <>
      <h2 className={a.section}>License checks ({list.length})</h2>
      <p className={a.alt}>
        Look each number up on <a href={DCF_LICENSING}>DCF&apos;s licensing page</a>. When it matches this facility, paste the address of
        the page that shows it. A verified license is worth 25 points toward being listed in search engines (spec §5.3).
      </p>
      {list.length ? (
        <ul className={s.queue}>
          {list.map((f) => (
            <li key={f.id} className={s.item}>
              <h3>
                <a href={`/facilities/${f.slug}/`}>{f.name}</a>
                {f.city ? `, ${f.city}` : ""}
              </h3>
              <p className={a.alt}>
                DCF license number: <strong>{f.license_number}</strong> {f.claimed ? "(given by the facility)" : "(from the records)"}
              </p>
              <LicenseDecision facilityId={f.id} />
            </li>
          ))}
        </ul>
      ) : (
        <p className={a.lede}>Nothing waiting.</p>
      )}
    </>
  );
}

export function AdminListingsPage() {
  return (
    <TextPage title="Listings: claims and changes">
      {accountsReady() ? (
        <Suspense fallback={<Loading />}>
          <AdminListingsBody />
        </Suspense>
      ) : (
        <NotOpen what="Admin" />
      )}
    </TextPage>
  );
}
