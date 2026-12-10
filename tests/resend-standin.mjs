// Loaded into the local dev server only, for Part B of emails-0610-test.mjs (NODE_OPTIONS=--import ...; the command is
// in that file's first lines). LOCAL ONLY: never used online, and never with a real key (the test uses the made-up
// "re_standin_not_real"). Every request to https://api.resend.com/ is answered here and is NEVER forwarded: its JSON
// body is added as one line to .data/resend-standin.jsonl ({at, from, to, reply_to, subject, text}), and the answer is
// 500 when any address contains "fail-mail" (a refused email), otherwise 200 {id}. Everything else goes to the real fetch.
// Unverified: whether Next.js's own fetch patch keeps this wrapper. If it doesn't, nothing is recorded, and the suite
// FAILs with "stand-in recorded nothing".
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const FILE = path.join(process.cwd(), ".data", "resend-standin.jsonl");
mkdirSync(path.dirname(FILE), { recursive: true });

const realFetch = globalThis.fetch;
globalThis.fetch = async function standInFetch(input, init) {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input?.url ?? "");
  if (!String(url).startsWith("https://api.resend.com/")) return realFetch(input, init);
  let body = {};
  try {
    const raw = typeof init?.body === "string" ? init.body : input instanceof Request ? await input.clone().text() : "{}";
    body = JSON.parse(raw);
  } catch {
    body = {};
  }
  const to = Array.isArray(body.to) ? body.to : [body.to].filter(Boolean);
  appendFileSync(FILE, JSON.stringify({ at: Date.now(), from: body.from, to, reply_to: body.reply_to, subject: body.subject, text: body.text }) + "\n");
  const headers = { "content-type": "application/json" };
  if (to.some((t) => String(t).includes("fail-mail"))) return new Response(JSON.stringify({ message: "stand-in: refused on purpose" }), { status: 500, headers });
  return new Response(JSON.stringify({ id: `standin_${Date.now()}` }), { status: 200, headers });
};
