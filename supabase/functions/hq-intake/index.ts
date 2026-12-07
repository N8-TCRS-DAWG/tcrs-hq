// TCRS HQ — customer intake form receiver (Supabase Edge Function "hq-intake", public).
// The form at n8-tcrs-dawg.github.io/tcrs-hq/intake.html posts here. We find the lead (personal link ?l=<id>,
// else same email or phone), or create one, fill blank fields, save photos/plans to the lead's Files tab,
// log every answer, tick the "Send intake form" step and add "Review intake + send quick estimate".
// Public endpoint: honeypot, minimum fill time, size caps and a rate limit keep junk out.
import { decodeBase64 } from "jsr:@std/encoding@1/base64";

const ORIGINS = ["https://n8-tcrs-dawg.github.io", "http://localhost:8766"];
const PRODUCTS = ["Cabinets", "Countertops", "Flooring", "Appliances", "Doors & trim", "Garage doors", "Sauna / plunge", "Furniture", "Other"];
const SERVICES = ["Delivery", "Installation", "Design / layout", "Removal"];
const CTYPES = ["Homeowner", "Contractor", "Flipper", "Landlord", "Designer"];
const MAX_FILES = 10, MAX_FILE = 10 * 1024 * 1024, MAX_TOTAL = 30 * 1024 * 1024;

const cors = (req: Request) => {
  const o = req.headers.get("origin") || "";
  return { "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0], "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "content-type", Vary: "Origin" };
};
function serverKey(): string {
  try { const k = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); const f = Object.values(k)[0]; if (typeof f === "string" && f) return f; } catch { /* */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
}
const URL_ = Deno.env.get("SUPABASE_URL")!;
async function db(path: string, init: RequestInit = {}) {
  const key = serverKey();
  const r = await fetch(`${URL_}/rest/v1/${path}`, { ...init, headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: "return=representation", ...(init.headers || {}) } });
  const t = await r.text();
  if (!r.ok) throw new Error(`${path}: ${r.status} ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : null;
}
const post = (t: string, b: unknown) => db(t, { method: "POST", body: JSON.stringify(b) });
const patch = (t: string, id: string, b: unknown) => db(`${t}?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(b) });
const str = (v: unknown, max = 300) => String(v ?? "").replace(/\s+$/g, "").slice(0, max).trim();
const digits = (s: string) => String(s || "").replace(/\D/g, "").slice(-10);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  const H = cors(req);
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...H, "Content-Type": "application/json" } });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: H });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  let b: any;
  try { b = await req.json(); } catch { return json({ error: "Bad form data" }, 400); }

  // ── junk filters ──
  if (str(b.hp)) return json({ ok: true });                                   // bots fill the hidden field
  if (!(Number(b.ms) >= 4000)) return json({ error: "Please take a moment to fill out the form." }, 400);
  const a = b.a || {};
  const first = str(a.first, 60), last = str(a.last, 60), phone = str(a.phone, 30), email = str(a.email, 120).toLowerCase();
  if (!first || (!digits(phone) && !email)) return json({ error: "Please add your name and a phone number or email." }, 400);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "That email address doesn't look right." }, 400);
  const recent = await db(`logs?select=id&src=eq.intake&at=gte.${new Date(Date.now() - 10 * 60000).toISOString()}`);
  if (recent.length >= 20) return json({ error: "Too many submissions right now. Please try again in a few minutes or call us." }, 429);

  try {
    const products = (Array.isArray(a.products) ? a.products : []).filter((p: string) => PRODUCTS.includes(p));
    const services = (Array.isArray(a.services) ? a.services : []).filter((p: string) => SERVICES.includes(p));
    const ans = {
      name: `${first} ${last}`.trim(), phone, email, contact: str(a.contact, 20), address: str(a.address, 160), city: str(a.city, 60), zip: str(a.zip, 10),
      ctype: CTYPES.includes(a.ctype) ? a.ctype : null, products, services, description: str(a.description, 4000), finishes: str(a.finishes, 600),
      budget: str(a.budget, 40), timeline: str(a.timeline, 60), condition: str(a.condition, 60), heard: str(a.heard, 80),
    };
    const budgetNum = ({ "Under $5,000": 4000, "$5,000 – $15,000": 10000, "$15,000 – $30,000": 22500, "$30,000 – $60,000": 45000, "$60,000+": 75000 } as Record<string, number>)[ans.budget] ?? null;
    const now = new Date().toISOString();

    // ── which lead? personal link, then same email/phone, else new ──
    const cols = "id,name,email,phone,address,city,zip,source,ctype,budget,timeline,products,services,stage,lost,data";
    let c: any = null;
    if (UUID.test(str(b.l, 40))) c = (await db(`customers?select=${cols}&id=eq.${str(b.l, 40)}`))[0] || null;
    if (!c) {
      const all = await db(`customers?select=${cols}&lost=is.null`);
      const byEmail = email ? all.filter((x: any) => (x.email || "").toLowerCase() === email) : [];
      const byPhone = digits(phone).length === 10 ? all.filter((x: any) => digits(x.phone) === digits(phone)) : [];
      const m = byEmail.length === 1 ? byEmail : byPhone.length === 1 ? byPhone : [];
      c = m[0] || null;
    }
    let created = false;
    if (!c) {
      const ins = await post("customers", {
        name: ans.name, phone: phone || null, email: email || null, address: ans.address || null, city: ans.city || null, zip: ans.zip || null,
        source: ans.heard || "Intake form", ctype: ans.ctype, budget: budgetNum, timeline: ans.timeline || null, products, services,
        first_contact: now.slice(0, 10), stage: "intake", intake_complete: true, tldr: ans.description ? `${ans.name}: ${ans.description.slice(0, 220)}` : null,
        data: { intake: { ...ans, at: now }, ...(ans.finishes ? { finishes: ans.finishes } : {}), auto: { at: now, src: "intake form" }, needsReview: true },
      });
      c = ins[0]; created = true;
    } else {
      const p: any = {}; const changes: any[] = [];
      const set: Record<string, unknown> = { name: ans.name, phone, email, address: ans.address, city: ans.city, zip: ans.zip, ctype: ans.ctype, budget: budgetNum, timeline: ans.timeline, source: ans.heard };
      for (const [k, v] of Object.entries(set)) {
        if (v == null || v === "") continue;
        if (!c[k]) p[k] = v;
        else if (["phone", "email", "address"].includes(k) && String(c[k]).toLowerCase().trim() !== String(v).toLowerCase().trim()) changes.push({ field: k, old: c[k], new: v, at: now });
      }
      for (const k of ["products", "services"]) { const u = [...new Set([...(c[k] || []), ...(k === "products" ? products : services)])]; if (u.length !== (c[k] || []).length) p[k] = u; }
      if (c.stage === "new") p.stage = "intake";
      p.intake_complete = true;
      p.data = { ...(c.data || {}), intake: { ...ans, at: now }, ...(ans.finishes ? { finishes: ans.finishes } : {}), ...(changes.length ? { changes: [...((c.data || {}).changes || []), ...changes].slice(-20) } : {}) };
      p.updated_at = now;
      await patch("customers", c.id, p);
    }

    // ── photos / plans → Files tab (the 9am/9pm run has Claude read unread photos and PDFs) ──
    const key = serverKey(); let total = 0, saved = 0;
    for (const f of (Array.isArray(b.files) ? b.files : []).slice(0, MAX_FILES)) {
      const bytes = decodeBase64(String(f.b64 || ""));
      total += bytes.length;
      if (!bytes.length || bytes.length > MAX_FILE || total > MAX_TOTAL) continue;
      const type = /^(image\/(jpeg|png|webp|gif|heic)|application\/pdf)$/.test(f.type) ? f.type : "application/octet-stream";
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).map((x) => x.toString(16).padStart(2, "0")).join("");
      if ((await db(`files?select=id&customer_id=eq.${c.id}&hash=eq.${hash}`)).length) continue;
      const safe = str(f.name, 120).replace(/[^\w.\-]+/g, "_") || "file";
      const path = `${c.id}/${Date.now()}-${safe}`;
      const r = await fetch(`${URL_}/storage/v1/object/files/${path}`, { method: "POST", headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": type }, body: bytes as unknown as BodyInit });
      if (!r.ok) continue;
      const ftype = /layout|plan|drawing|sketch|elevation/i.test(safe) ? "Layout" : type.startsWith("image/") ? "Photo" : "Other";
      const prev = await db(`files?select=version&customer_id=eq.${c.id}&ftype=eq.${encodeURIComponent(ftype)}&order=version.desc&limit=1`);
      await post("files", { customer_id: c.id, path, name: str(f.name, 200) || safe, ftype, version: (prev[0]?.version || 0) + 1, size: bytes.length, mime: type, hash, src: "intake form", by: null });
      saved++;
    }

    // ── history, steps ──
    const lines = [
      ["Name", ans.name], ["Phone", phone], ["Email", email], ["Best contact", ans.contact], ["Project address", [ans.address, ans.city, ans.zip].filter(Boolean).join(", ")],
      ["I am a", ans.ctype], ["Products", products.join(", ")], ["Services", services.join(", ")], ["Project + dimensions", ans.description],
      ["Finish / style", ans.finishes], ["Budget", ans.budget], ["Timeline", ans.timeline], ["Space right now", ans.condition], ["Heard about us", ans.heard], ["Files", saved ? `${saved} uploaded` : ""],
    ].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join("\n");
    await post("logs", { customer_id: c.id, kind: "note", at: now, who: "customer", src: "intake", summary: `📝 Intake form submitted${products.length ? `: ${products.join(", ")}` : ""}${saved ? ` + ${saved} file${saved > 1 ? "s" : ""}` : ""}`, body: lines });
    if (created) await post("logs", { customer_id: c.id, kind: "system", at: now, summary: "Lead created from the intake form — please check" });
    const open = await db(`actions?select=id,title&customer_id=eq.${c.id}&done=eq.false`);
    for (const x of open) if (/intake/i.test(x.title) && !/review intake/i.test(x.title)) await patch("actions", x.id, { done: true, done_at: now });
    if (!open.some((x: any) => /review intake/i.test(x.title))) await post("actions", { customer_id: c.id, title: "Review intake + send quick estimate", due: now.slice(0, 10), waiting_on: "us", done: false });
    return json({ ok: true, files: saved });
  } catch (e) {
    console.error("intake failed", String(e).slice(0, 400));
    return json({ error: "Something went wrong saving your answers. Please call or email us instead." }, 500);
  }
});
