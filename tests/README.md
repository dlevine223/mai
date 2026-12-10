# Browser tests

End-to-end checks that drive real Chrome (puppeteer-core) against a local copy of the site.
They use made-up `example.com` accounts and the made-up test facilities only, never real data.
Run every command from the `nexus-engine` folder. The last argument is an optional screenshot folder.

Moved here on 2026-11-23 from temporary session folders, so they can't be wiped.

## Suites that need the dev server (port 3000)

Start these first, in their own terminals:

```
npm.cmd run db:local
npm.cmd run db:migrate
node tools/dev-seed-facilities.mjs
npm.cmd run dev
```

| File | What it checks |
|---|---|
| `account-test.mjs` | Register, confirm email, log in, two-step sign-in, reset password, delete account |
| `facility-test.mjs` | Claim a listing, add a facility, the listing editor and the staff review queue |
| `billing-test.mjs` | Pricing, Stripe webhooks (self-signed test events), retries, plan changes. Start the dev server with `PAYMENTS=off` |
| `messaging-test.mjs` | Shortlist, messages, callback requests, inboxes, spam reports, license checks |
| `staff-test.mjs` | Admin facility tools, audit log, counts, data export |
| `media-test.mjs` | Logo, photos, offer cards, bed availability and their review (uses `media-pics/`) |
| `team-test.mjs` | Team invites, message routing, out-of-hours reply, reminders, video |
| `payments-test.mjs` | The built-in test payments, as owner, stranger and staff (plain dev server) |
| `names-test.mjs` | Readable listing names: rules, every listing, search, profile, staff's own names (plain dev server) |
| `trust-device-test.mjs` | Two-step sign-in's "Remember this computer" box: unticked by default, remembered only when ticked (plain dev server) |
| `family-fixes-test.mjs <base URL> <shots>` | The family walk-through fixes (0.6.6): every Florida town and ZIP, "Did you mean", county links keep filters, county from position (Boca Recovery Center in Palm Beach), Marchman Act from facilities' own sites and the never-empty Marchman search, detox overnight/daily wording, the keyword search ("won't go to rehab", fentanyl, "we live in"), header, sign-up back to the facility with `?save=1`, shortlist (program line, summary, first choice), account pages. Dev server with no ANTHROPIC_API_KEY; base URL defaults to http://localhost:3000 |
| `filing-pages-test.mjs <base URL> <shots>` | The law joins the list (0.6.7): 67 county filing pages (blank, noindex, out of the sitemap), unknown county 404, three steps, MALC offer, one red button, /forms/ county chooser, the How-to-file guide's new section and next steps, Get Help Now, the county page link, the softened receiving-facilities wording |
| `test-accounts-test.mjs <base URL> <shots>` | One-click test family accounts at `/test-accounts/`: sign in, shortlist, sign back in, `next=`, delete all, noindex. Any private copy (dev server, or STAGING_PASSWORD set); the base URL defaults to http://localhost:3000 |
| `adfree-test.mjs` | The "No competitor ads" add-on. Start the dev server with the stand-in for Stripe instead (command in the file's first lines) |
| `emails-0610-test.mjs [shots]` | The 0.6.10 emails: staff told of claims, add requests, listing changes, logos and offers, purchases, plan changes and failed payments; applicants and facilities told of decisions (one email per emptied queue); receipts, failed payments, plan endings, the "ends soon" notice; closing a paid listing stops its renewals; the support form's copy; the daily summary once a day. A plain dev server with NO `STAFF_EMAIL` and no `RESEND_API_KEY`. Part B (`--resend`: a refused email never undoes the action, and the support form's sender) needs the dev server started with the stand-in for Resend instead (`resend-standin.mjs`; command in the file's first lines) |

Delete the `.next` folder before starting the dev server again (after a hard stop it can reload pages endlessly). Click like a person: a script click (`el.click()`) hides a covered button.

Example: `node tests/account-test.mjs ..\marchmanactinfo-rebuild\build-checks\<date>-<topic>`

## Suites that start their own production copy

Build first with the local database switched on: `DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/postgres` and `npm.cmd run build:info`.

| File | What it checks |
|---|---|
| `cards-profile-check.mjs <nexus-engine folder> <shots>` | Directory cards and profile layout (starts `next start` on port 3107) |
| `directory-060-test.mjs <nexus-engine folder> <shots>` | Insurer search, guided start, map, compare, Ask box, sponsored cards, reviews (starts its own copy on :3108) |
| `payments-guard-test.mjs <nexus-engine folder>` | Test plans never count on a public copy (its own copies on :3111) |
| `review-061-test.mjs <nexus-engine folder> <shots>` | The faults the 2026-12-01 screen review found: compare names, fixed bars, guided start, landing on results (its own copy on :3110) |
| `ask-ai-test.mjs <nexus-engine folder>` | The Ask box's AI path with a stand-in AI (its own copy on :3109) |
| `family-060-test.mjs <shots>` | Signed-in family: shared shortlist, review. Needs `next start -p 3000` with `REVIEWS_ON=1`, and `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `EMAIL_TEST_MODE=1` at build and start |
| `courthouse-message-test.mjs <nexus-engine folder> <shots>` | The homepage message that comes in with the courthouse photo during the scroll moment and fades as it leaves; still page on phones and with reduced motion (its own copy on :3112, no database needed) |
| `ai-search-test.mjs <shots>` | AI site search. Needs an AI copy on :3100 pointed at the stand-in AI (`node tests/mock-claude.mjs <log file>` on :45010 via `ANTHROPIC_BASE_URL`) and a keyword copy with no key on :3101 |

## New suites

Each new feature adds its own `*-test.mjs` here, following the same pattern: a `check(name, ok, detail)` list, a PASS/FAIL line per check, and a non-zero exit code when anything fails.
