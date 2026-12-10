import { getSite } from "@/sites";
import { addressOf, tooMany, tooManyFrom } from "@/server/limits";
import { turnstileOk, turnstileOn } from "@/server/turnstile";
import { config } from "@/server/config";
import { supportCopy } from "@/server/notices";

// The support form's sender. It sends through Resend once the site is online with RESEND_API_KEY set.
// Messages go to help@marchmanactinfo.com (Daniel's choice, 11 Nov 2026; SUPPORT_TO can override it).
// Until then it answers in "test mode" on this PC, and with a clear error online, so it never fails silently.
// help@marchmanactinfo.com has no mailbox yet (the domain has no mail delivery), so until it does, SUPPORT_TO must
// point at a real inbox (Daniel's setting in Vercel).
const SUPPORT_TO = "help@marchmanactinfo.com";
// Rate limit: 5 messages an hour from one network address (src/server/limits.ts; the address itself is
// never stored). Turnstile (AN build spec §2, spam protection) checks each message once its keys are set
// (src/server/turnstile.ts).
const LIMITS: Record<string, number> = { name: 200, email: 320, phone: 40, website: 300, topic: 80, page: 300, message: 5000 };
// Skill pass 08 (security): the longest honest message is about 6,500 characters (LIMITS above), so a body
// past 20,000 is refused before it is parsed; and one-line fields can't carry line breaks or other control
// characters, because the topic becomes the email's subject line (header injection).
const MAX_BODY = 20_000;
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f]+/g, " ");

// The writer's short copy (supportCopy), kept from becoming a way to mail strangers: one a day per email address (only
// a hash is kept, src/server/limits.ts). When the message really goes out (`sent`), also only with Turnstile on (on the
// public site) and only once SUPPORT_TO names a real inbox: help@marchmanactinfo.com has no mailbox yet, and the copy
// promises that a person reads the message. Never throws.
async function copyTo(email: string, sent: boolean): Promise<void> {
  if (sent && !process.env.SUPPORT_TO) {
    console.log("[support form] no copy sent: SUPPORT_TO isn't set, so nobody would read the message");
    return;
  }
  if (sent && process.env.NODE_ENV === "production" && !turnstileOn()) {
    console.log("[support form] no copy sent: Turnstile isn't switched on");
    return;
  }
  if (await tooManyFrom(email.toLowerCase(), "support-copy", 1, 24 * 60 * 60).catch(() => true)) return;
  await supportCopy(email);
}

export async function POST(request: Request) {
  if (getSite().id !== "marchmanactinfo") return Response.json({ error: "Not found" }, { status: 404 });

  const unreadable = () => Response.json({ error: "We couldn’t read that message. Please try again." }, { status: 400 });
  const tooLong = () =>
    Response.json({ error: "That message is too long for our form. Please shorten it to about 5,000 characters and send it again." }, { status: 413 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return tooLong();
  let data: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY) return tooLong();
    data = JSON.parse(raw);
  } catch {
    return unreadable();
  }
  // "null", a number or a list is valid JSON but not a message (a null body used to crash with a 500)
  if (!data || typeof data !== "object" || Array.isArray(data)) return unreadable();
  // a long message used to be cut at 5,000 characters without a word; now the family is told and keeps the text
  if (typeof data.message === "string" && data.message.trim().length > LIMITS.message) return tooLong();
  const field = (k: string) => {
    const value = typeof data[k] === "string" ? (data[k] as string).trim().slice(0, LIMITS[k] ?? 200) : "";
    return k === "message" ? value : oneLine(value);
  };
  if (field("company")) return Response.json({ ok: true }); // the robot trap was filled in: quietly drop it

  const msg = { name: field("name"), email: field("email"), phone: field("phone"), website: field("website"), topic: field("topic"), page: field("page"), message: field("message") };
  if (!msg.name || !msg.message || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(msg.email)) {
    return Response.json({ error: "Please fill in your name, a valid email address and your message." }, { status: 400 });
  }
  if (!(await turnstileOk(data["cf-turnstile-response"], addressOf(request.headers)))) {
    return Response.json(
      { error: "Please complete the quick check above the button (it shows you're a person), then send again. What you typed is still here." },
      { status: 400 },
    );
  }
  if (await tooMany(request, "support", 5, 60 * 60)) {
    return Response.json(
      { error: "You've sent several messages in a short time. Please wait an hour and try again. If someone is in danger, call 911." },
      { status: 429 },
    );
  }

  const key = process.env.RESEND_API_KEY;
  const to = process.env.SUPPORT_TO || SUPPORT_TO;
  if (!key) {
    if (process.env.NODE_ENV !== "production" || process.env.SUPPORT_TEST_MODE === "1") {
      console.log(`[support form, test mode] ${msg.topic} from ${msg.name}${msg.page ? ` about ${msg.page}` : ""}`);
      // the visitor's copy: on this PC it goes to .data/outbox/; on the preview (no email yet) nothing is sent
      if (config.emailReady) await copyTo(msg.email, false);
      return Response.json({ ok: true, mode: "test" });
    }
    return Response.json({ error: "Our message form isn’t connected yet. Please try again later." }, { status: 503 });
  }

  const text = [
    `Topic: ${msg.topic}`,
    `From: ${msg.name} <${msg.email}>`,
    msg.phone && `Phone: ${msg.phone}`,
    msg.website && `Website: ${msg.website}`,
    msg.page && `Page: ${msg.page}`,
    "",
    msg.message,
  ].filter((l) => l !== "" && l !== undefined && l !== null).join("\n");

  // Skill pass 08 (error handling): a network failure or a hung mail service gets the same clear answer as a
  // refusal, within 10 seconds, and the server log says which it was (status only, never what the family wrote).
  const notSent = () => Response.json({ error: "We couldn’t send your message just now. Please try again in a few minutes." }, { status: 502 });
  let res: Response;
  try {
    res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        // Resend refuses a sender whose domain isn't verified there; EMAIL_FROM is the verified sender (on the preview
        // "Marchman Act Info <no-reply@referencenexus.com>"). Without EMAIL_FROM it falls back to the old address, which
        // only works once marchmanactinfo.com is verified in Resend.
        from: process.env.EMAIL_FROM || "Marchman Act Info <support@marchmanactinfo.com>",
        to: [to],
        reply_to: msg.email,
        subject: `Support: ${msg.topic}`,
        text,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    console.error("[support form] could not reach Resend:", error instanceof Error ? error.name : "unknown error");
    return notSent();
  }
  if (!res.ok) {
    console.error(`[support form] Resend refused the message: HTTP ${res.status}`);
    return notSent();
  }
  await copyTo(msg.email, true); // a short "we have your message" that never repeats what they typed; never throws
  return Response.json({ ok: true });
}
