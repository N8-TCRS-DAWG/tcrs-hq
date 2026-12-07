// TCRS HQ — next-step cleanup (Supabase Edge Function "hq-tidy"). Admin only.
// For each open lead, Claude reads the lead's recent history + open steps and returns: which steps to keep
// (reworded, correct "whose move", a due date) and which to close (duplicate, already done, out of date).
// POST {apply:false} = dry run (returns the plan). {apply:true, plan} = applies a plan returned by the dry run.
// Body {offset, limit} pages through leads so one call stays under the time limit.

const MODEL = "claude-sonnet-5-5";
const WHOSE = ["us", "customer", "supplier", "contractor"];
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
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
const patch = (t: string, id: string, b: unknown) => db(`${t}?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(b) });

const SYS = `You tidy the next-step list for one lead at Twin Cities Remodeling Supply (TCRS: cabinets, countertops, flooring, appliances; Minnesota). "Us" = TCRS staff (Nathan, Trevor, Lee).
Stages in order: new, intake, estimate, quote, accepted, paid (sale made), installed (delivery + install follow-up after the sale).
You get the lead, its recent history (newest first) and its open steps. Return ONLY JSON:
{"keep":[{"id":"step id","title":"short imperative step, under 90 chars","whose":"us|customer|supplier|contractor","due":"YYYY-MM-DD"}],
 "close":[{"id":"step id","why":"duplicate|done|stale"}]}
Rules:
- Every open step id appears exactly once, in keep or close.
- Duplicates: steps that mean the same thing (even worded differently, or written from the other side, e.g. "Get TJ's choice of panel" and "TJ to answer Nathan about the panel") → keep ONE (the clearest), close the rest as duplicate.
- done: the history shows it already happened. stale: no longer relevant (superseded, the job moved past it, e.g. pre-sale steps on a paid/installed job).
- Keep at most 3 steps, the ones that actually move the sale or the job forward. Close the rest as stale.
- whose = who must act NEXT on that step. Our job to send/quote/order/call/follow up → "us". Waiting for the customer to decide/send/reply → "customer". Supplier (J&K, Twin Rivers, vendors) owes us something → "supplier". Installer/contractor/designer owes us something → "contractor". Word the title from the actor's side: "us" titles start with a verb for us ("Send…", "Call…"); waiting titles say who and what ("Customer: pick cabinet color").
- due: every kept step gets one. Use a stated date if there is one. Otherwise: "us" = next business day after today; waiting on someone else = the date WE should follow up: 3 business days after the last contact in the history, but never before today. Never earlier than today unless a stated deadline has already passed (keep that past date so it shows as late).
- Never invent facts. Keep names, quote numbers and amounts that were in the original titles.`;

async function claude(user: string) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": Deno.env.get("ANTHROPIC_API_KEY")!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 4000, system: [{ type: "text", text: SYS, cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: user }] }),
  });
  const out = await r.json();
  if (!r.ok) throw new Error("Claude: " + JSON.stringify(out).slice(0, 200));
  const m = (out.content || []).map((c: any) => c.text || "").join("").match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) : null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  const role = await fetch(`${URL_}/rest/v1/rpc/my_role`, { method: "POST", headers: { Authorization: req.headers.get("Authorization") ?? "", apikey: req.headers.get("apikey") ?? "", "Content-Type": "application/json" }, body: "{}" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (role !== "admin") return json({ error: "Only an HQ admin can run the cleanup" }, 403);
  const b = await req.json().catch(() => ({}));
  const now = new Date().toISOString(), today = now.slice(0, 10);

  // ── apply a reviewed plan ──
  if (b.apply) {
    let closed = 0, updated = 0;
    for (const p of b.plan || []) {
      for (const x of p.close || []) { await patch("actions", x.id, { done: true, done_at: now }); closed++; }
      for (const k of p.keep || []) {
        const u: any = {};
        if (k.title) u.title = String(k.title).slice(0, 300);
        if (WHOSE.includes(k.whose)) u.waiting_on = k.whose;
        if (/^\d{4}-\d{2}-\d{2}$/.test(k.due || "")) u.due = k.due;
        if (Object.keys(u).length) { await patch("actions", k.id, u); updated++; }
      }
      if ((p.close || []).length) await db("logs", { method: "POST", body: JSON.stringify({ customer_id: p.customer_id, kind: "system", at: now, summary: `🧹 Steps tidied: ${p.close.length} closed (duplicate / done / out of date), ${(p.keep || []).length} kept` }) });
    }
    return json({ ok: true, closed, updated });
  }

  // ── dry run: build the plan for a page of leads ──
  const offset = Number(b.offset) || 0, limit = Math.min(Number(b.limit) || 8, 15);
  const open = await db(`actions?select=id,customer_id,title,due,waiting_on,created_at&done=eq.false&order=created_at.asc`);
  const leads = await db(`customers?select=id,name,stage,tldr,lost,data&lost=is.null`);
  const ids = leads.filter((c: any) => open.some((a: any) => a.customer_id === c.id)).map((c: any) => c.id).sort();
  const page = Array.isArray(b.only) ? ids.filter((x: string) => b.only.includes(x)) : ids.slice(offset, offset + limit);
  const plan: any[] = [];
  await Promise.all(page.map(async (cid: string) => {
    const c = leads.find((x: any) => x.id === cid);
    const steps = open.filter((a: any) => a.customer_id === cid);
    const logs = await db(`logs?select=at,who,summary&customer_id=eq.${cid}&order=at.desc&limit=15`);
    const user = `Today: ${today}.\nLead: ${JSON.stringify({ name: c.name, stage: c.stage, cold: !!c.data?.cold, tldr: c.tldr })}\nHistory (newest first):\n${logs.map((l: any) => `${String(l.at).slice(0, 10)} ${l.who || "-"}: ${l.summary}`).join("\n")}\nOpen steps:\n${JSON.stringify(steps.map((s: any) => ({ id: s.id, title: s.title, whose: s.waiting_on, due: s.due, created: String(s.created_at).slice(0, 10) })))}`;
    try {
      const j = await claude(user);
      const valid = new Set(steps.map((s: any) => s.id));
      const keep = (j?.keep || []).filter((k: any) => valid.has(k.id));
      const close = (j?.close || []).filter((k: any) => valid.has(k.id) && !keep.some((x: any) => x.id === k.id));
      const seen = new Set([...keep, ...close].map((x: any) => x.id));
      for (const s of steps) if (!seen.has(s.id)) keep.push({ id: s.id });   // anything unmentioned stays as is
      plan.push({ customer_id: cid, name: c.name, stage: c.stage, before: steps.map((s: any) => ({ id: s.id, title: s.title, whose: s.waiting_on, due: s.due })), keep, close });
    } catch (e) { plan.push({ customer_id: cid, name: c.name, error: String(e).slice(0, 200) }); }
  }));
  return json({ total: ids.length, offset, next: offset + limit < ids.length ? offset + limit : null, plan });
});
