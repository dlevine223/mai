// 0.6.10 emails, start to finish, on the local dev site (http://localhost:3000) with the made-up test facilities and
// example.com / .example accounts only (src/server/notices.ts): staff are told when something needs them, applicants
// and facilities get their decisions (one email per emptied review queue), payers get receipts and plan notices, the
// support form's writer gets a short copy that never repeats what they typed, and the daily summary goes once a day.
//
// Part A (default). A plain dev server with NO STAFF_EMAIL and no RESEND_API_KEY, so every email lands in .data/outbox/.
// Fresh .next, PGlite started with --max-connections=8, migrated (0016) and seeded:
//   npm.cmd run db:local; npm.cmd run db:migrate; node tools/dev-seed-facilities.mjs; npm.cmd run dev
//   node tests/emails-0610-test.mjs [shots]
// Optional: set DEV_LOG to the file the dev server's output goes to, for the "nobody to send to" log line check.
//
// Part B (--resend): a refused email never undoes the action, and the support form's sender. Start the dev server with
// the stand-in for Resend instead (tests/resend-standin.mjs: nothing ever reaches the real Resend):
//   $env:RESEND_API_KEY="re_standin_not_real"; $env:EMAIL_FROM="Marchman Act Info <no-reply@referencenexus.com>"; $env:SUPPORT_TO="support-inbox@example.com"; $env:STAFF_EMAIL="fail-mail@example.com"; $env:NODE_OPTIONS="--import ./tests/resend-standin.mjs"; npm.cmd run dev
//   node tests/emails-0610-test.mjs [shots] --resend
import { createRequire } from "node:module";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

const require = createRequire(path.join(process.cwd(), "package.json"));
const puppeteer = require("puppeteer-core");
const pg = require("pg");
const U = "http://localhost:3000";
const OUTBOX = path.join(process.cwd(), ".data", "outbox");
const STANDIN = path.join(process.cwd(), ".data", "resend-standin.jsonl");
const UPLOADS = path.join(process.cwd(), ".data", "uploads");
const LOGO = path.join(process.cwd(), "tests", "media-pics", "logo.png");
const args = process.argv.slice(2);
const RESEND = args.includes("--resend");
const OUT = args.find((a) => !a.startsWith("--"));
if (OUT) mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function totp(base32) {
  const al = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of base32.replace(/=+$/, "").toUpperCase()) bits += al.indexOf(c).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const ctr = Buffer.alloc(8);
  ctr.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac("sha1", key).update(ctr).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0");
}

/* ---------- the outbox (Part A) ---------- */

/** Emails to an address written after a moment, newest first: [{ subject, text }]. */
function mailsTo(to, after) {
  if (!existsSync(OUTBOX)) return [];
  return readdirSync(OUTBOX)
    .filter((x) => x.includes(to))
    .map((x) => ({ x, t: statSync(path.join(OUTBOX, x)).mtimeMs }))
    .filter((y) => y.t > after)
    .sort((a, b) => b.t - a.t)
    .map(({ x }) => {
      const raw = readFileSync(path.join(OUTBOX, x), "utf8");
      return { subject: raw.match(/^Subject: (.*)$/m)?.[1] ?? "", text: raw.split(/\r?\n\r?\n/).slice(1).join("\n\n") };
    });
}
/** Waits up to 10 s for an email whose subject contains `part`; null if none came. */
async function waitMail(to, after, part) {
  for (let i = 0; i < 50; i++) {
    const m = mailsTo(to, after).find((x) => x.subject.includes(part));
    if (m) return m;
    await sleep(200);
  }
  return null;
}
const count = (to, after, part) => mailsTo(to, after).filter((x) => x.subject.includes(part)).length;
const linkIn = (text) => text?.match(/https?:\/\/\S+/)?.[0] ?? null;

/* ---------- the stand-in's record (Part B) ---------- */

function records(after) {
  if (!existsSync(STANDIN)) return [];
  return readFileSync(STANDIN, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((r) => r && r.at > after);
}
async function waitRecord(after, test) {
  for (let i = 0; i < 50; i++) {
    const r = records(after).find(test);
    if (r) return r;
    await sleep(200);
  }
  return null;
}

/* ---------- the database ---------- */

const db = new pg.Client("postgresql://postgres:postgres@127.0.0.1:5433/postgres");
await db.connect();
const one = async (sql, a = []) => (await db.query(sql, a)).rows[0];
const testIds = `(select id from facility where source = 'test')`;
async function reset() {
  await db.query('delete from "rateLimit"');
  await db.query("delete from form_limit");
  await db.query(`delete from site_flag where name = 'staff_summary_sent'`);
  await db.query(`delete from listing_change where facility_id in ${testIds}`);
  await db.query(`delete from claim where facility_id in ${testIds} or (kind = 'add' and proposed->>'name' like '%(test)%')`);
  await db.query(`delete from facility where source = 'added' and name like '%(test)%'`);
  const { rows } = await db.query(`delete from facility_photo where facility_id in ${testIds} returning url`);
  for (const r of rows)
    if (r.url.startsWith("/uploads/"))
      try {
        unlinkSync(path.join(UPLOADS, path.basename(r.url)));
      } catch {}
  await db.query(`delete from facility_offer where facility_id in ${testIds}`);
  await db.query(`delete from subscription where facility_id in ${testIds}`); // their payments go with them
  await db.query(`update facility set claimed_by = null, claimed_at = null, description = null, status = 'active', plan = 'base', ad_free = false where source = 'test'`);
}
const sampleRow = await one(`select id, phone, website from facility where slug = 'test-sample-recovery-center'`);
const sample = sampleRow.id;
await db.query(`update facility set website = 'https://www.samplerecovery.example' where id = $1`, [sample]); // the owner's work email matches it

/* ---------- the browser ---------- */

const tag = randomBytes(3).toString("hex");
const pass = `Test-${randomBytes(6).toString("hex")}`;
const browser = await puppeteer.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
let page;
const pages = {};
const as = (who) => {
  page = pages[who];
};
const fresh = async () => {
  const p = await (await browser.createBrowserContext()).newPage();
  await p.setViewport({ width: 1280, height: 900 });
  return p;
};
const go = (where) => page.goto(U + where, { waitUntil: "networkidle0" });
const text = () => page.$eval("main", (m) => m.innerText);
const waitText = (t, timeout = 15000) => page.waitForFunction((t) => document.querySelector("main")?.innerText.includes(t), { timeout }, t);
const waitPath = (p, timeout = 15000) => page.waitForFunction((p) => location.pathname === p, { timeout }, p);
const shot = (n) => OUT && page.screenshot({ path: path.join(OUT, `${n}.png`), fullPage: true });
const fill = async (selector, v) => {
  await page.$eval(selector, (el) => (el.value = ""));
  await page.type(selector, v);
};
const press = async (label) => {
  const b = await page.waitForSelector(`xpath/.//main//button[contains(., "${label}")]`, { timeout: 15000 });
  await b.evaluate((e) => e.scrollIntoView({ block: "center" }));
  await b.click();
};
const clickOn = async (selector) => {
  const el = await page.waitForSelector(selector, { timeout: 15000 });
  await el.evaluate((e) => e.scrollIntoView({ block: "center" }));
  await el.click();
};

/** Signs up at a page; the confirm link comes from `linkFor(email, since)`. */
async function register(at, email, name, linkFor) {
  await go(at);
  await page.type('main [name="name"]', name);
  await page.type('main [name="email"]', email);
  await page.type('main [name="password"]', pass);
  await page.click('main [name="agree"]');
  const t0 = Date.now() - 5;
  await page.click('main button[type="submit"]');
  await waitText("Check your email");
  const link = await linkFor(email, t0);
  if (!link) throw new Error(`no confirm link for ${email}`);
  await page.goto(link, { waitUntil: "networkidle0" });
}
const fromOutbox = async (email, t0) => {
  for (let i = 0; i < 50; i++) {
    const m = mailsTo(email, t0)[0];
    if (m) return linkIn(m.text);
    await sleep(200);
  }
  return null;
};
async function twoStep() {
  await go("/me/settings/");
  await page.type("#two-step [name=password]", pass);
  await page.click("#two-step button[type=submit]");
  await page.waitForSelector("#two-step svg", { timeout: 15000 });
  const secret = await page.$eval("#two-step span", (el) => el.textContent.trim());
  await page.type("#two-step [name=code]", totp(secret));
  await page.click("#two-step button[type=submit]");
  await page.waitForFunction(() => location.search.includes("two-step=on"), { timeout: 15000 });
}
async function claimForm() {
  await page.type('main [name="job_title"]', "Director");
  await page.type('main [name="work_phone"]', "(954) 555-0111");
  await page.click('main [name="agree"]');
  await page.click('main button[type="submit"]');
}
const pickPlan = async (plan, interval = "month") => {
  await go("/portal/billing/");
  if (await page.$('main form:has(input[name="plan"]) [name="price_row"]')) await page.select('main form:has(input[name="plan"]) [name="price_row"]', "residential");
  await page.click(`main input[name="interval"][value="${interval}"]`);
  await page.click(`main input[name="plan"][value="${plan}"]`);
  await press("Continue to secure payment");
  await page.waitForFunction(() => location.pathname === "/portal/test-payment/", { timeout: 20000 });
  await waitText("Due today");
};
const payGood = async () => {
  await page.click('main [name="card"][value="good"]');
  await Promise.all([press("Pay "), page.waitForFunction(() => location.search.includes("checkout=done"), { timeout: 20000 })]);
};
const manage = (id) => go(`/portal/test-payment/manage/?id=${id}`);
const changePlan = async (plan) => {
  await go("/portal/billing/");
  await page.select('main select[name="plan"]', plan);
  await press("Change plan");
};
/** A staff decision on /admin/listings/: the item is found by its id (claim, listing change, picture or offer). */
async function decide(id, decision, { reason, license } = {}) {
  await go("/admin/listings/");
  const form = `main form:has(input[name="id"][value="${id}"])`;
  const item = await page.$(`main li:has(input[name="id"][value="${id}"])`);
  if (!item) throw new Error(`queue item not found: ${id}`);
  if (reason) await page.type(`${form} [name="reason"]`, reason);
  if (license) await clickOn(`${form} [name="license_checked"]`);
  await clickOn(`${form} button[value="${decision}"]`);
  const h = await page.waitForFunction((el) => el.querySelector("[role=status]")?.textContent || el.querySelector("[role=alert]")?.textContent || null, { timeout: 20000 }, item);
  return h.jsonValue();
}
const cron = () => fetch(`${U}/api/cron/daily/`, { headers: { authorization: "Bearer local_cron_only" } }).then((r) => r.json());
const ip = `203.0.113.${1 + Math.floor(Math.random() * 250)}`;
const support = (body) =>
  fetch(`${U}/api/support/`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify(body) });

/* ================================ Part A ================================ */

const staff = `staff.${tag}@example.com`;
const owner = `owner.${tag}@samplerecovery.example`;
const manager = `manager.${tag}@example.com`;
const writer = `writer.${tag}@example.com`;
const managerName = `Morgan Applicant${tag}`;
const addName = "Emails Test Place (test)";
const offerTitle = `Family evening ${tag}`;

async function partA() {
  await reset();

  /* 1. staff first, so every staff email has someone to go to */
  pages.admin = await fresh();
  as("admin");
  await register("/register/", staff, "Sam Staff", fromOutbox);
  check("staff account made admin", execFileSync("node", ["tools/make-admin.mjs", staff], { encoding: "utf8" }).includes("admin"));
  await twoStep();
  const admins = (await db.query(`select email from "user" where role = 'admin' and "emailVerified" order by email`)).rows.map((r) => r.email);
  const onlyAdmin = admins.length === 1;
  console.log(`      (staff emails go to ${admins.length} admin account(s): ${onlyAdmin ? "only this suite's" : "this suite's and others"})`);

  /* 2. a claim approved at once: staff are told, the owner gets no claim email */
  pages.owner = await fresh();
  as("owner");
  await register("/for-facilities/join/?facility=test-sample-recovery-center", owner, "Olive Owner", fromOutbox);
  await waitText("approved as soon as you send this");
  let t = Date.now() - 5;
  await claimForm();
  await waitPath("/me/settings/");
  let m = await waitMail(staff, t, "Listing claimed:");
  check("auto claim: staff get “Listing claimed:” with a link to the listing", m && m.text.includes(`/admin/facilities/?id=${sample}`), m?.subject);
  await sleep(1500);
  check("…and the owner gets no claim email (they see it on screen)", mailsTo(owner, t).length === 0, mailsTo(owner, t).map((x) => x.subject).join(" | "));
  await twoStep();

  /* 3. a claim that waits for staff */
  pages.manager = await fresh();
  as("manager");
  await register("/for-facilities/join/?facility=test-sunrise-detox", manager, managerName, fromOutbox);
  await waitText("calling the facility's listed phone number");
  t = Date.now() - 5;
  await claimForm();
  await waitPath("/me/settings/");
  m = await waitMail(staff, t, "Claim to check:");
  check("pending claim: staff get “Claim to check:” with a link to the claims", m && m.text.includes("/admin/listings/#claims"), m?.subject);
  const leaked = m ? [manager, "Director", "555-0111", managerName, "Morgan"].filter((x) => `${m.subject}\n${m.text}`.includes(x)) : ["no email"];
  check("…naming no applicant details (address, job title, phone, name)", leaked.length === 0, leaked.join(", "));
  await twoStep();
  await go("/for-facilities/join/?facility=test-sunrise-detox");
  await claimForm();
  await waitText("We'll email you when it's decided.");
  check("sending the claim again: “We'll email you when it's decided.” (2c)", true);

  /* 4. an "add my facility" request */
  await go("/for-facilities/join/?new=1");
  await page.type('main [name="f_name"]', addName);
  await page.type('main [name="f_street"]', "10 Test Way");
  await page.type('main [name="f_city"]', "Miami");
  await page.type('main [name="f_zip"]', "33101");
  await page.type('main [name="f_phone"]', "(305) 555-0144");
  await page.type('main [name="license_number"]', "TEST-0610");
  t = Date.now() - 5;
  await claimForm();
  await waitPath("/portal/");
  m = await waitMail(staff, t, "New facility to check");
  // the applicant typed the name, so it is quoted in the email and kept out of the subject line
  check(
    "add request: staff get “New facility to check”, the applicant's name for it quoted inside, not in the subject",
    m && m.text.includes("/admin/listings/#claims") && m.text.includes(`“${addName}”`) && !m.subject.includes(addName),
    m?.subject,
  );

  /* 5. staff decide the claim and the request: the applicant is told */
  as("admin");
  const sunriseClaim = await one(`select c.id from claim c join facility f on f.id = c.facility_id where f.slug = 'test-sunrise-detox' and c.status = 'pending'`);
  const addClaim = await one(`select id from claim where kind = 'add' and proposed->>'name' = $1 and status = 'pending'`, [addName]);
  const reason = "We could not reach you at the listed number";
  t = Date.now() - 5;
  let said = await decide(sunriseClaim.id, "reject", { reason });
  m = await waitMail(manager, t, "About your claim:");
  check("claim rejected: the applicant gets staff's reason and a link to the portal", said.startsWith("Rejected") && m && m.text.includes(reason) && m.text.includes("/portal/"), m?.subject ?? said);
  await shot("e01-admin-claim-rejected");
  t = Date.now() - 5;
  said = await decide(addClaim.id, "approve", { license: true });
  m = await waitMail(manager, t, `${addName} is now listed`);
  check("add request approved: the applicant gets “… is now listed”", said.startsWith("Approved") && Boolean(m), m?.subject ?? said);

  /* 6. listing changes: one staff email per save, one decision email once the queue is empty */
  as("owner");
  const phone = sampleRow.phone === "(954) 555-0177" ? "(954) 555-0178" : "(954) 555-0177";
  await go(`/portal/listing/?id=${sample}`);
  await fill('main [name="phone"]', phone);
  await fill('main textarea[name="description"]', `Emails test ${tag}.`);
  t = Date.now() - 5;
  await clickOn('main form:has([name="description"]) button[type="submit"]');
  await waitText("2 changes sent for review");
  await waitMail(staff, t, "Listing changes to check:");
  await sleep(1500);
  check("two fields saved: exactly ONE “Listing changes to check:” to staff", count(staff, t, "Listing changes to check:") === 1, String(count(staff, t, "Listing changes to check:")));
  as("admin");
  const changeOf = async (field) => (await one(`select id from listing_change where facility_id = $1 and field = $2 and status = 'pending'`, [sample, field])).id;
  t = Date.now() - 5;
  said = await decide(await changeOf("phone"), "approve");
  await sleep(1500);
  check("one decided, one still waiting: no email to the facility yet", said.startsWith("Approved") && count(owner, t, "were reviewed") === 0, said);
  said = await decide(await changeOf("description"), "reject", { reason: "Please say more about the program" });
  m = await waitMail(owner, t, "Your listing changes were reviewed");
  await sleep(1500);
  check("queue empty: exactly one “Your listing changes were reviewed” to the facility", count(owner, t, "Your listing changes were reviewed") === 1, String(count(owner, t, "Your listing changes were reviewed")));
  // the editor calls the phone field "Main phone number" (FIELD_LABELS), so that is the line's label
  check("…listing each decision, with staff's reason", m && m.text.includes("Main phone number: approved") && m.text.includes("Description: not approved. Our staff wrote:"), m?.text.split("\n").filter((l) => l.startsWith("- ")).join(" | "));
  await go(`/portal/listing/?id=${sample}`);
  await fill('main textarea[name="description"]', `Staff edit ${tag}.`);
  t = Date.now() - 5;
  await clickOn('main form:has([name="description"]) button[type="submit"]');
  await waitText("1 change sent for review");
  await sleep(1500);
  check("staff editing a listing: no staff email about it", count(staff, t, "Listing changes to check:") === 0);
  await decide(await changeOf("description"), "approve");

  /* 7. the sponsored-place wording (2b), on Base */
  as("owner");
  await go(`/portal/listing/?id=${sample}`);
  let page7 = await text();
  check("Base editor: “Sponsored places” with the Featured and Priority line", page7.includes("Sponsored places") && page7.includes("Featured and Priority:"));
  check("…and no “Coming to paid plans”", !page7.includes("Coming to paid plans"));

  /* 8. money, with the built-in test payments */
  // a. Premium, paid
  t = Date.now() - 5;
  await pickPlan("premium");
  await payGood();
  const sub = await one(`select * from subscription where facility_id = $1 and plan = 'premium' order by created_at desc limit 1`, [sample]);
  m = await waitMail(owner, t, "Receipt: Premium for");
  const newest = await one(`select id from payment where facility_id = $1 and status = 'paid' order by created_at desc limit 1`, [sample]);
  const receiptId = m?.text.match(/\/portal\/receipt\/\?id=([\w-]+)/)?.[1];
  check("paid: the owner gets “Receipt: Premium for …”", Boolean(m), m?.subject);
  check("…marked as a test payment (subject “Test: …”, “no real money moves”)", m && m.subject.startsWith("Test: ") && m.text.includes("no real money moves"), m?.subject);
  check("…whose receipt link is the newest paid payment", receiptId && receiptId === newest?.id, `${receiptId} / ${newest?.id}`);
  await go(`/portal/receipt/?id=${receiptId}`);
  check("…and opens, signed in as the owner, saying Paid", (await text()).includes("Paid"));
  m = await waitMail(staff, t, "New purchase:");
  check("…and staff get “New purchase:”", m && m.text.includes("/admin/payments/"), m?.subject);

  // b. upgrade
  t = Date.now() - 5;
  await changePlan("featured");
  await waitText("You're now on Featured");
  check("upgrade: the owner gets “You're now on Featured”", Boolean(await waitMail(owner, t, "You're now on Featured")));
  check("…and staff get “Plan upgraded:”", Boolean(await waitMail(staff, t, "Plan upgraded:")));
  await go(`/portal/listing/?id=${sample}`);
  check("Featured editor: “Your plan includes a labeled “Sponsored” place”", (await text()).includes("Your plan includes a labeled “Sponsored” place"));

  // c. an offer card and a logo: staff told of each, the facility told once both are decided
  await go(`/portal/photos/?id=${sample}`);
  await page.type('main form:has([name="title"]) [name="title"]', offerTitle);
  await page.type('main form:has([name="title"]) [name="body"]', "Families can meet the team on Tuesday evenings.");
  t = Date.now() - 5;
  await clickOn('main form:has([name="title"]) button[type="submit"]');
  await waitText("Families see the offer once our staff approve it");
  m = await waitMail(staff, t, "Offer card to check:");
  check("offer sent: staff get “Offer card to check:” linking #offers", m && m.text.includes("/admin/listings/#offers"), m?.subject);
  await go(`/portal/photos/?id=${sample}`);
  await (await page.$('main form:has(input[name="kind"][value="logo"]) input[type=file]')).uploadFile(LOGO);
  t = Date.now() - 5;
  await clickOn('main form:has(input[name="kind"][value="logo"]) button[type="submit"]');
  await waitText("families see the logo once");
  m = await waitMail(staff, t, "New logo to check:");
  check("logo sent: staff get “New logo to check:” linking #media", m && m.text.includes("/admin/listings/#media"), m?.subject);
  as("admin");
  const offerRow = await one(`select id from facility_offer where facility_id = $1 and status = 'pending'`, [sample]);
  const logoRow = await one(`select id from facility_photo where facility_id = $1 and kind = 'logo' and status = 'pending'`, [sample]);
  t = Date.now() - 5;
  said = await decide(offerRow.id, "approve");
  await sleep(1500);
  check("offer approved, logo still waiting: no email to the facility yet", said.startsWith("Approved") && count(owner, t, "pictures and offers were reviewed") === 0, said);
  said = await decide(logoRow.id, "reject", { reason: "Please send a sharper logo" });
  m = await waitMail(owner, t, "Your pictures and offers were reviewed");
  await sleep(1500);
  check("queue empty: exactly one “Your pictures and offers were reviewed”", count(owner, t, "Your pictures and offers were reviewed") === 1);
  check("…with both decisions", m && m.text.includes(`Offer card “${offerTitle}”: approved`) && m.text.includes("Logo: not approved"), m?.text.split("\n").filter((l) => l.startsWith("- ")).join(" | "));
  await shot("e02-admin-media-decided");

  // d. downgrade, then taken back
  as("owner");
  t = Date.now() - 5;
  await changePlan("premium");
  await waitText("Until then you keep Featured");
  check("downgrade: the owner gets “Your plan change is set”", Boolean(await waitMail(owner, t, "Your plan change is set")));
  check("…and staff get “Plan going down:”", Boolean(await waitMail(staff, t, "Plan going down:")));
  t = Date.now() - 5;
  await changePlan("featured");
  await waitText("Your plan changes to Featured");
  check("choosing Featured again: “You're staying on Featured”", Boolean(await waitMail(owner, t, "You're staying on Featured")));

  // e. cancel, and keep it after all
  t = Date.now() - 5;
  await manage(sub.id);
  await press("Cancel at the end of the paid period");
  await waitText("It stops at the end");
  check("cancel: the owner gets “Your plan won't renew”", Boolean(await waitMail(owner, t, "Your plan won't renew")));
  check("…and staff get “Plan canceled:”", Boolean(await waitMail(staff, t, "Plan canceled:")));
  t = Date.now() - 5;
  await manage(sub.id);
  await press("Keep it after all");
  await waitText("It carries on");
  check("keep it: “Your plan carries on”", Boolean(await waitMail(owner, t, "Your plan carries on")));

  // f. a few days before a canceled plan ends
  await manage(sub.id);
  await press("Cancel at the end of the paid period");
  await waitText("It stops at the end");
  await db.query(`update subscription set current_period_end = now() + interval '3 days' where id = $1`, [sub.id]);
  t = Date.now() - 5;
  let job = await cron();
  m = await waitMail(owner, t, "Your plan ends on");
  check("daily job, 3 days before the end: “Your plan ends on …”", Boolean(m) && job.endNotices >= 1, `endNotices ${job.endNotices}`);
  job = await cron();
  await sleep(1500);
  check("…once: the next run sends no second one", count(owner, t, "Your plan ends on") === 1, `endNotices ${job.endNotices}`);
  await manage(sub.id);
  await press("Keep it after all");
  await waitText("It carries on");

  // g. a renewal
  t = Date.now() - 5;
  await manage(sub.id);
  await press("Move to the next payment");
  await waitText("it went through");
  m = await waitMail(owner, t, "Receipt: Featured for");
  check("renewal: “Receipt: Featured for …” with a receipt link", m && m.text.includes("/portal/receipt/?id="), m?.subject);

  // h. four failed payments, then Base
  await manage(sub.id);
  await page.click('main [name="card"][value="declined"]');
  await press("Use this card");
  await waitText("will be declined");
  t = Date.now() - 5;
  for (let i = 0; i < 4; i++) {
    await manage(sub.id);
    await press("Move to the next payment");
    await waitText(i < 3 ? "the card was declined" : "the plan has stopped");
  }
  await waitMail(owner, t, "Your Featured plan has ended");
  await sleep(1500);
  const failed = mailsTo(owner, t).filter((x) => x.subject.includes("Your payment didn't go through"));
  check("3 failed tries: 3 × “Your payment didn't go through”, linking /portal/billing/", failed.length === 3 && failed.every((x) => x.text.includes("/portal/billing/")), String(failed.length));
  const ended = mailsTo(owner, t).filter((x) => x.subject.includes("Your Featured plan has ended"));
  check("…then 1 × “Your Featured plan has ended” saying the listing is on the free Base plan", ended.length === 1 && ended[0].text.includes("free Base plan"), String(ended.length));
  check("staff: 3 × “Payment failed:” and 1 × “Plan ended, unpaid:”", count(staff, t, "Payment failed:") === 3 && count(staff, t, "Plan ended, unpaid:") === 1, `${count(staff, t, "Payment failed:")} / ${count(staff, t, "Plan ended, unpaid:")}`);

  // i. closing a paid listing stops its plan renewing (2a)
  await pickPlan("premium");
  await payGood();
  as("admin");
  await go(`/admin/facilities/?id=${sample}`);
  await page.select('main select[name="status"]', "closed");
  await page.type('main form:has(select[name="status"]) [name="note"]', "Test: closed for the emails suite");
  t = Date.now() - 5;
  await clickOn('main form:has(select[name="status"]) button');
  await waitText("won't renew");
  check("closing a paid listing: staff are told its plan won't renew", true);
  await shot("e03-admin-closed");
  const closedSub = await one(`select * from subscription where facility_id = $1 and plan = 'premium' order by created_at desc limit 1`, [sample]);
  check("…the plan stays on until its end, and won't renew", closedSub.cancel_at_period_end === true && closedSub.status === "active" && closedSub.plan === "premium", JSON.stringify({ cancel: closedSub.cancel_at_period_end, status: closedSub.status }));
  check(
    "…logged as stopped because the listing was closed",
    Boolean(await one(`select 1 from audit_log where action = 'billing.renewal.stopped' and entity_id = $1 and after->>'because' = 'the listing was closed'`, [sample])),
  );
  m = await waitMail(owner, t, "Your plan won't renew");
  check("…the payer gets “Your plan won't renew”", Boolean(m));
  check("…saying staff closed the listing, without offering to keep the plan", m && m.text.includes("Our staff closed this listing") && !m.text.includes("Changed your mind"), m?.text.split("\n")[2]);
  check("…and staff get “Plan canceled:”", Boolean(await waitMail(staff, t, "Plan canceled:")));
  await page.select('main select[name="status"]', "active");
  await clickOn('main form:has(select[name="status"]) button');
  await waitText("Active: the page is public again");

  /* 9. the support form's copy to the writer */
  const msg = { name: `Sam ${tag}`, email: writer, topic: `Question ${tag}`, message: `UNIQUE-${tag} call 555-0199 http://spam.example/buy` };
  t = Date.now() - 5;
  let r = await support(msg);
  const j = await r.json();
  check("support form: answered 200 in test mode", r.status === 200 && j.mode === "test", JSON.stringify(j));
  m = await waitMail(writer, t, "We have your message");
  await sleep(1500);
  check("…the writer gets exactly 1 “We have your message”", count(writer, t, "We have your message") === 1);
  const repeated = m ? [`UNIQUE-${tag}`, `Sam ${tag}`, `Question ${tag}`, "spam.example", "555-0199"].filter((x) => `${m.subject}\n${m.text}`.includes(x)) : ["no email"];
  check("…repeating none of what they typed", repeated.length === 0, repeated.join(", "));
  r = await support({ ...msg, company: "Robot Inc" });
  await sleep(1500);
  check("honeypot filled: 200 and no copy", r.status === 200 && count(writer, t, "We have your message") === 1);
  for (let i = 0; i < 4; i++) await support(msg);
  r = await support(msg);
  await sleep(1500);
  check(
    "4 more messages: still 1 copy (one a day per address), and the 6th within the hour is held back (429)",
    r.status === 429 && count(writer, t, "We have your message") === 1,
    `${r.status}, ${count(writer, t, "We have your message")} copies`,
  );

  /* 10. the daily summary */
  as("owner");
  await go(`/portal/listing/?id=${sample}`);
  await fill('main textarea[name="description"]', `Waiting change ${tag}.`);
  await clickOn('main form:has([name="description"]) button[type="submit"]');
  await waitText("1 change sent for review");
  await db.query(`delete from site_flag where name = 'staff_summary_sent'`);
  const waitingChanges = (await one(`select count(*)::int as n from listing_change where status = 'pending'`)).n;
  t = Date.now() - 5;
  job = await cron();
  m = await waitMail(staff, t, "Daily summary:");
  check("daily job: staff get one “Daily summary:”", Boolean(m) && job.summary === true, m?.subject);
  check(
    "…with the waiting listing change and the Premium sale",
    m && m.text.includes(`Listing changes waiting: ${waitingChanges}`) && waitingChanges >= 1 && m.text.includes("Bought: Premium for"),
    m?.text.split("\n").filter((l) => l.startsWith("- ")).join(" | "),
  );
  job = await cron();
  await sleep(1500);
  check("…once a day: the next run sends none", count(staff, t, "Daily summary:") === 1 && job.summary === false, `summary ${job.summary}`);

  /* 11. nobody to send to: the facility's action still works */
  if (onlyAdmin) {
    await db.query(`update "user" set role = 'facility' where email = $1`, [staff]);
    try {
      await go(`/portal/listing/?id=${sample}`);
      await fill('main textarea[name="description"]', `Nobody to tell ${tag}.`);
      t = Date.now() - 5;
      await clickOn('main form:has([name="description"]) button[type="submit"]');
      await waitText("1 change sent for review");
      await sleep(1500);
      check("no staff at all: the change is still sent, and no email goes", mailsTo(staff, t).length === 0);
      if (process.env.DEV_LOG) check("…the dev log says “[staff email] nobody to send to”", readFileSync(process.env.DEV_LOG, "utf8").includes("[staff email] nobody to send to"));
    } finally {
      await db.query(`update "user" set role = 'admin' where email = $1`, [staff]);
    }
  } else console.log("      (step 11 skipped: other admin accounts exist on this database, so there is always someone to tell)");
}

/* ================================ Part B ================================ */

async function partB() {
  await db.query('delete from "rateLimit"');
  await db.query("delete from form_limit");
  await db.query(`delete from claim where facility_id = $1`, [sample]);
  await db.query(`update facility set claimed_by = null, claimed_at = null where id = $1`, [sample]);

  /* B1. the support form sends from the verified sender, replies go to the writer, and the writer gets a short copy */
  const msg = { name: `Sam ${tag}`, email: writer, topic: `Question ${tag}`, message: `UNIQUE-${tag} please call me back` };
  let t = Date.now() - 5;
  const r = await support(msg);
  const j = await r.json();
  check("B1 support form: 200 {ok:true}, not test mode", r.status === 200 && j.ok === true && !("mode" in j), JSON.stringify(j));
  const sent = await waitRecord(t, (x) => x.to?.includes("support-inbox@example.com"));
  check("stand-in recorded something", records(t).length > 0, records(t).length ? "" : "stand-in recorded nothing: Next's own fetch may not keep the wrapper");
  check(
    "…to SUPPORT_TO, from EMAIL_FROM, Reply-To the writer, subject and message",
    sent && sent.from === "Marchman Act Info <no-reply@referencenexus.com>" && sent.reply_to === writer && sent.subject === `Support: ${msg.topic}` && sent.text?.includes(msg.message),
    sent ? JSON.stringify({ from: sent.from, reply_to: sent.reply_to, subject: sent.subject }) : "no record",
  );
  const copy = await waitRecord(t, (x) => x.to?.includes(writer));
  const typed = copy ? [msg.message, msg.name, msg.topic, `UNIQUE-${tag}`].filter((x) => `${copy.subject}\n${copy.text}`.includes(x)) : ["no record"];
  check("…and the writer's copy “We have your message: Marchman Act Info” repeats nothing they typed", copy?.subject === "We have your message: Marchman Act Info" && typed.length === 0, typed.join(", "));

  /* B2. a refused staff email (STAFF_EMAIL = fail-mail, answered 500) never undoes the claim */
  const owner2 = `owner2.${tag}@samplerecovery.example`;
  page = await fresh();
  const fromStandin = async (email, since) => linkIn((await waitRecord(since, (x) => x.to?.includes(email)))?.text);
  await register("/for-facilities/join/?facility=test-sample-recovery-center", owner2, "Owen Owner", fromStandin);
  await waitText("approved as soon as you send this");
  t = Date.now() - 5;
  await claimForm();
  await waitPath("/me/settings/");
  check("B2 auto claim with the staff email refused: the page still goes on to /me/settings/", new URL(page.url()).pathname === "/me/settings/");
  const f = await one(`select f.claimed_by, u.email from facility f left join "user" u on u.id = f.claimed_by where f.id = $1`, [sample]);
  const c = await one(`select status from claim where facility_id = $1 order by created_at desc limit 1`, [sample]);
  check("…the listing is theirs and the claim approved", f?.email === owner2 && c?.status === "approved", JSON.stringify({ manager: f?.email, claim: c?.status }));
  check("…and the staff email was tried and refused (500)", Boolean(await waitRecord(t, (x) => x.to?.includes("fail-mail@example.com"))));
  await db.query(`delete from claim where facility_id = $1`, [sample]);
  await db.query(`update facility set claimed_by = null, claimed_at = null where id = $1`, [sample]);
}

/* ================================ run ================================ */

try {
  if (RESEND) await partB();
  else await partA();
} catch (err) {
  check("test run", false, err.stack?.split("\n").slice(0, 4).join(" "));
  if (OUT && page) await page.screenshot({ path: path.join(OUT, "ezz-failure.png"), fullPage: true }).catch(() => {});
} finally {
  await browser.close();
  await db.query(`update "user" set role = 'admin' where email = $1`, [staff]).catch(() => {});
  await db.query(`delete from test_account where customer_ref in (select 'testcus_' || id from "user" where email like $1)`, [`%.${tag}@samplerecovery.example`]);
  await db.query(`delete from "user" where email like $1 or email like $2`, [`%.${tag}@example.com`, `%.${tag}@samplerecovery.example`]);
  if (!RESEND) {
    await reset();
    await db.query(`update facility set phone = $2 where id = $1`, [sample, sampleRow.phone]);
  }
  await db.query(`update facility set website = $2 where id = $1`, [sample, sampleRow.website]);
  await db.query("delete from form_limit");
  await db.end();
  const failedCount = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failedCount} passed, ${failedCount} failed`);
  process.exitCode = failedCount ? 1 : 0;
}
