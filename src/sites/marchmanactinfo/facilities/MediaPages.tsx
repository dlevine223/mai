import { Suspense } from "react";
import { accountsReady } from "@/server/db";
import { PLAN_NAMES, getFacility, type Facility } from "@/server/facilities";
import { bedsFresh, mediaFor, pendingMedia, usage, type Offer, type Photo, type PublicMedia } from "@/server/media";
import { requireRole } from "@/server/session";
import { storageReady } from "@/server/storage";
import { BEDS, BEDS_FRESH_DAYS } from "@/media-limits";
import { OFFER_LIMIT, hasBeds, photoLimit, type PlanId } from "@/plans";
import { Arrow } from "../icons";
import { TextPage } from "../pages/TextPage";
import a from "../account/account.module.css";
import { BedsForm, ImageUpload, MediaDecision, OfferForm, PhotoTools, RemoveOffer } from "./MediaForms";
import s from "./facilities.module.css";

// Logo, photos, offer cards and bed availability (build spec §5.1 table): the portal page
// /portal/photos/, the staff queue sections on /admin/listings/, and what the public profile shows.

type Search = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const day = (d: Date) => new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York" });

// Pictures are already resized WebP files (src/server/storage.ts), so a plain <img> with its real size
// is enough: no layout jump, lazy below the fold.
function Picture({ photo, className, eager = false }: { photo: Pick<Photo, "url" | "width" | "height" | "alt">; className?: string; eager?: boolean }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={photo.url} width={photo.width} height={photo.height} alt={photo.alt ?? ""} className={className} loading={eager ? "eager" : "lazy"} decoding="async" />;
}

const STATUS: Record<string, [string, string]> = {
  pending: ["Waiting for review", s.badgeWarn],
  approved: ["On your listing", ""],
  rejected: ["Not approved", s.badgeNo],
};
function Status({ item }: { item: { status: string; review_reason: string | null } }) {
  const [label, tone] = STATUS[item.status] ?? [item.status, ""];
  return (
    <>
      <span className={`${s.badge} ${tone}`}>{label}</span>
      {item.status === "rejected" && item.review_reason && <span className={s.reason}>Reason: {item.review_reason}</span>}
    </>
  );
}

function Locked({ children }: { children: React.ReactNode }) {
  return (
    <p className={a.notice}>
      {children} <a href="/portal/billing/">See your plan</a>.
    </p>
  );
}

/* ---------- /portal/photos/ ---------- */

function PhotoCard({ f, photo, main }: { f: Facility; photo: Photo; main: boolean }) {
  return (
    <li className={s.mediaCard}>
      {photo.status !== "rejected" ? <Picture photo={photo} className={s.thumb} /> : <div className={s.thumbGone}>Picture deleted</div>}
      <p>
        {main && photo.kind === "photo" && <b>Main photo · </b>}
        {photo.alt}
      </p>
      <div className={s.row}>
        <Status item={photo} />
      </div>
      {photo.status !== "rejected" && <PhotoTools facilityId={f.id} id={photo.id} canMakeMain={photo.kind === "photo" && !main} />}
    </li>
  );
}

function OfferCard({ offer, children }: { offer: Pick<Offer, "title" | "body" | "link">; children?: React.ReactNode }) {
  return (
    <li className={s.offer}>
      <h3>{offer.title}</h3>
      <p>{offer.body}</p>
      {offer.link && (
        <p>
          <a href={offer.link} rel="sponsored noopener">
            Read more <Arrow />
          </a>
        </p>
      )}
      {children}
    </li>
  );
}

async function PhotosBody({ searchParams }: { searchParams: Search }) {
  const me = await requireRole(["facility", "professional", "admin"], "/portal/photos/");
  const id = one((await searchParams).id);
  const f = id ? await getFacility({ id }) : null;
  if (!f || (f.claimed_by !== me.id && me.role !== "admin"))
    return (
      <p className={a.notice} role="status">
        This isn&apos;t one of your listings. <a href="/portal/">Back to your portal</a>.
      </p>
    );

  const [{ photos, offers }, used] = await Promise.all([mediaFor(f.id), usage(f.id)]);
  const logos = photos.filter((p) => p.kind === "logo");
  const pictures = photos.filter((p) => p.kind === "photo");
  const firstShown = pictures.find((p) => p.status !== "rejected")?.id;
  const limit = photoLimit(f.plan);
  const offerLimit = OFFER_LIMIT[f.plan as PlanId] ?? 0;
  const storage = storageReady();
  const noStorage = (
    <p className={a.notice} role="status">
      Picture uploads aren&apos;t switched on for this copy of the site yet.
    </p>
  );
  const bedsOld = !bedsFresh(f);

  return (
    <>
      <p className={a.lede}>
        <strong>{f.name}</strong> <span className={s.badge}>{PLAN_NAMES[f.plan] ?? f.plan}</span> Our staff check every logo, photo and offer before
        families see it, usually within one working day.
      </p>

      <h2 className={a.section}>Logo</h2>
      <p className={a.alt}>Free on every plan. It shows at the top of your listing.</p>
      {logos.length > 0 && (
        <ul className={s.mediaGrid}>
          {logos.map((p) => (
            <PhotoCard key={p.id} f={f} photo={p} main={false} />
          ))}
        </ul>
      )}
      {storage ? <ImageUpload facilityId={f.id} kind="logo" /> : noStorage}

      <h2 className={`${a.section} ${s.spaced}`}>
        Photos{limit ? ` (${used.photos} of ${limit})` : ""}
      </h2>
      {limit ? (
        <>
          <p className={a.alt}>
            The first photo is your main photo. Three or more approved photos add 5 points to your listing&apos;s completeness score.
          </p>
          {pictures.length > 0 && (
            <ul className={s.mediaGrid}>
              {pictures.map((p) => (
                <PhotoCard key={p.id} f={f} photo={p} main={p.id === firstShown} />
              ))}
            </ul>
          )}
          {storage ? (
            <ImageUpload
              facilityId={f.id}
              kind="photo"
              full={used.photos >= limit ? `You're using all ${limit} photo places on your plan. Remove one to add another.` : undefined}
            />
          ) : (
            noStorage
          )}
        </>
      ) : (
        <Locked>A main photo and 3 more come with Premium; Featured shows 6, Priority 12.</Locked>
      )}

      <h2 className={`${a.section} ${s.spaced}`}>
        Offer cards{offerLimit ? ` (${used.offers} of ${offerLimit})` : ""}
      </h2>
      {offerLimit ? (
        <>
          <p className={a.alt}>A short card on your listing about something you offer families, such as a free orientation or a family program.</p>
          {offers.length > 0 && (
            <ul className={s.offers}>
              {offers.map((o) => (
                <OfferCard key={o.id} offer={o}>
                  <div className={s.row}>
                    <Status item={o} />
                    {o.status !== "rejected" && <RemoveOffer facilityId={f.id} id={o.id} />}
                  </div>
                </OfferCard>
              ))}
            </ul>
          )}
          <OfferForm facilityId={f.id} full={used.offers >= offerLimit ? "To change an offer, remove it and send a new one." : undefined} />
        </>
      ) : (
        <Locked>One offer card comes with Featured, three with Priority.</Locked>
      )}

      <h2 className={`${a.section} ${s.spaced}`}>Bed availability</h2>
      {hasBeds(f.plan) ? (
        <>
          <p className={a.alt}>
            Shows on your listing at once, with the date you set it. Families stop seeing it {BEDS_FRESH_DAYS} days after your last update, so
            it&apos;s never out of date.
            {f.beds && f.beds_updated_at && (
              <>
                {" "}
                Now: <strong>{BEDS.find(([k]) => k === f.beds)?.[1]}</strong>, set {day(f.beds_updated_at)}
                {bedsOld ? " (no longer shown: please update it)" : ""}.
              </>
            )}
          </p>
          <BedsForm facilityId={f.id} current={f.beds ?? ""} />
        </>
      ) : (
        <Locked>Bed availability comes with Featured and Priority.</Locked>
      )}

      <p className={`${a.alt} ${s.spaced}`}>
        <a href={`/portal/listing/?id=${encodeURIComponent(f.id)}`}>Edit the listing details</a> · <a href={`/facilities/${f.slug}/`}>See your listing</a> ·{" "}
        <a href="/portal/">Back to your portal</a>
      </p>
    </>
  );
}

export function PhotosPage({ searchParams }: { searchParams: Search }) {
  return (
    <TextPage title="Logo, photos and offers">
      {accountsReady() ? (
        <Suspense fallback={<p className={a.lede}>Loading…</p>}>
          <PhotosBody searchParams={searchParams} />
        </Suspense>
      ) : (
        <p className={a.notice} role="status">
          <strong>The facility portal isn&apos;t switched on yet on this copy of the site.</strong>
        </p>
      )}
    </TextPage>
  );
}

/* ---------- /admin/listings/: the photo and offer queue ---------- */

const when = (d: Date) => new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/New_York" });

export async function MediaQueue() {
  const { photos, offers } = await pendingMedia();
  return (
    <>
      <h2 className={`${a.section} ${s.spaced}`} id="media">
        Logos and photos ({photos.length})
      </h2>
      <p className={a.alt}>
        Approve only pictures of this facility. Reject anything showing a client or a person who may not have agreed, papers with private
        details, or someone else&apos;s logo.
      </p>
      {photos.length ? (
        <ul className={s.queue}>
          {photos.map((p) => (
            <li key={p.id} className={s.item}>
              <h3>
                <a href={`/facilities/${p.facility_slug}/`}>{p.facility_name}</a>: {p.kind === "logo" ? "new logo" : "photo"}
              </h3>
              <Picture photo={p} className={s.reviewPicture} />
              {p.kind === "photo" && <p className={a.alt}>Described as: “{p.alt}”</p>}
              <p className={a.alt}>
                From {p.email ?? "a deleted account"}, {when(p.created_at)} · {p.width} × {p.height}
              </p>
              <MediaDecision kind="photo" id={p.id} />
            </li>
          ))}
        </ul>
      ) : (
        <p className={a.lede}>Nothing waiting.</p>
      )}

      <h2 className={`${a.section} ${s.spaced}`} id="offers">Offer cards ({offers.length})</h2>
      <p className={a.alt}>Reject promises of results, gifts, free travel, or payment to anyone for choosing the facility.</p>
      {offers.length ? (
        <ul className={s.queue}>
          {offers.map((o) => (
            <li key={o.id} className={s.item}>
              <h3>
                <a href={`/facilities/${o.facility_slug}/`}>{o.facility_name}</a>: offer card
              </h3>
              <ul className={s.offers}>
                <OfferCard offer={o} />
              </ul>
              {o.link && <p className={a.alt}>Link: {o.link}</p>}
              <p className={a.alt}>
                From {o.email ?? "a deleted account"}, {when(o.created_at)}
              </p>
              <MediaDecision kind="offer" id={o.id} />
            </li>
          ))}
        </ul>
      ) : (
        <p className={a.lede}>Nothing waiting.</p>
      )}
    </>
  );
}

/* ---------- the public profile ---------- */

// The profile page loads the media once (publicMedia in src/server/media.ts) and passes it here.
export function ProfileLogo({ media: { logo } }: { media: PublicMedia }) {
  return logo ? <Picture photo={logo} className={s.logo} eager /> : null;
}

export function ProfileGallery({ media: { photos, beds }, name }: { media: PublicMedia; name: string }) {
  return (
    <>
      {beds && (
        <p className={`${s.beds} ${beds.key === "available" ? s.bedsOpen : ""}`}>
          <strong>{beds.label}</strong> <span>Updated by the facility {day(beds.at)}. Call to confirm.</span>
        </p>
      )}
      {photos.length > 0 && (
        <ul className={s.gallery} aria-label={`Photos of ${name}`}>
          {photos.map((p, i) => (
            <li key={p.id} className={i === 0 ? s.galleryMain : undefined}>
              <Picture photo={p} eager={i === 0} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function ProfileOffers({ media: { offers }, name }: { media: PublicMedia; name: string }) {
  return (
    <>
      {offers.length > 0 && (
        <section className={s.spaced}>
          <h2 className={a.section}>From {name}</h2>
          <ul className={s.offers}>
            {offers.map((o) => (
              <OfferCard key={o.id} offer={o} />
            ))}
          </ul>
          <p className={a.alt}>Written by the facility and checked by our staff. We don&apos;t endorse any provider.</p>
        </section>
      )}
    </>
  );
}
