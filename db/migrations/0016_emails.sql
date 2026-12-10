-- 0016 (0.6.10, 2026-12-10): emails. One decision email per facility once its review queue empties (notified_at),
-- and the "your plan ends soon" email once per paid period (end_notice_for = the period end it was sent for).
alter table listing_change add column notified_at timestamptz;
alter table facility_photo add column notified_at timestamptz;
alter table facility_offer add column notified_at timestamptz;
alter table subscription add column end_notice_for timestamptz;
-- decisions made before 0.6.10 were never emailed, and won't be now
update listing_change set notified_at = coalesce(reviewed_at, now()) where status <> 'pending';
update facility_photo set notified_at = coalesce(reviewed_at, now()) where status <> 'pending';
update facility_offer set notified_at = coalesce(reviewed_at, now()) where status <> 'pending';
