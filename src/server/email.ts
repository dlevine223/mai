import "server-only";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { getSite } from "@/sites";

// Account emails (confirm your email, reset your password) through Resend (build spec §2), the same
// service MALC uses. Until RESEND_API_KEY is set:
// - on this PC, each email is written to .data/outbox/ (and the link printed) so every step can be tested;
// - online, sending fails with a clear message instead of pretending (never fail silently).
type Mail = { to: string; subject: string; text: string; html: string };

// Test family accounts (src/server/test-accounts.ts) live on this reserved domain, which no mail server accepts
// (RFC 2606), so nothing is ever sent to them: a bounce would hurt the sending domain's reputation.
export const TEST_ACCOUNT_DOMAIN = "test-accounts.invalid";
export const isTestAccountEmail = (email: string) => email.toLowerCase().endsWith(`@${TEST_ACCOUNT_DOMAIN}`);

export async function sendEmail(mail: Mail): Promise<void> {
  if (isTestAccountEmail(mail.to)) {
    console.log(`[test account] "${mail.subject}" to ${mail.to}: not sent (test accounts get no email)`);
    return;
  }
  const key = process.env.RESEND_API_KEY;
  const site = getSite();
  const from = process.env.EMAIL_FROM ?? `${site.name} <no-reply@${site.domain}>`;

  if (!key) {
    if (process.env.NODE_ENV === "production" && process.env.EMAIL_TEST_MODE !== "1") {
      throw new Error("Email is not connected on this copy of the site yet.");
    }
    const dir = path.join(process.cwd(), ".data", "outbox");
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(dir, `${stamp}-${mail.to.replace(/[^a-z0-9@._-]/gi, "_")}.txt`);
    await writeFile(file, `To: ${mail.to}\nFrom: ${from}\nSubject: ${mail.subject}\n\n${mail.text}\n`, "utf8");
    console.log(`[email test mode] "${mail.subject}" to ${mail.to}: saved in ${file}`);
    return;
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [mail.to], subject: mail.subject, text: mail.text, html: mail.html }),
    // a hung mail service must not hang the action that sent the email: after 10 s it is an error, which callers catch
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Email could not be sent (Resend answered ${res.status}).`);
}

// One plain layout for every account email: a short line, one button-like link, and the same link written out.
// `details` (optional) is a short list after the intro: batch decisions and the staff's daily summary.
export function accountEmail(opts: { heading: string; intro: string; details?: string[]; action: string; url: string; outro: string }) {
  const site = getSite();
  const list = opts.details?.length ? "\n\n" + opts.details.map((d) => `- ${d}`).join("\n") : "";
  const text = `${opts.heading}\n\n${opts.intro}${list}\n\n${opts.action}: ${opts.url}\n\n${opts.outro}\n\n${site.name}\nhttps://www.${site.domain}/`;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#F3F8FC;font-family:Arial,Helvetica,sans-serif;color:#1f2a3d">
<div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:28px">
<p style="margin:0 0 16px;font-size:13px;font-weight:700;color:#2B4E8D">${esc(site.name)}</p>
<h1 style="margin:0 0 12px;font-size:22px;line-height:1.25;color:#213E72">${esc(opts.heading)}</h1>
<p style="margin:0 0 20px;font-size:16px;line-height:1.5">${esc(opts.intro)}</p>
${opts.details?.length ? `<ul style="margin:0 0 20px;padding-left:20px;font-size:16px;line-height:1.5">${opts.details.map((d) => `<li style="margin:0 0 6px">${esc(d)}</li>`).join("")}</ul>\n` : ""}<p style="margin:0 0 20px"><a href="${esc(opts.url)}" style="display:inline-block;padding:12px 20px;border-radius:8px;background:#2B4E8D;color:#ffffff;font-weight:700;text-decoration:none">${esc(opts.action)}</a></p>
<p style="margin:0 0 8px;font-size:13px;line-height:1.5;color:#55627a">If the button doesn't work, copy this address into your browser:<br>${esc(opts.url)}</p>
<p style="margin:16px 0 0;font-size:13px;line-height:1.5;color:#55627a">${esc(opts.outro)}</p>
</div></body></html>`;
  return { text, html };
}
