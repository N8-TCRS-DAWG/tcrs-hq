/* Quote tools inside HQ: opens quote/cabinets.html or quote/countertops.html (your original tools) in a
   full-screen frame, pre-loaded with the customer + supplier PDF(s) from their Files. "Save to customer"
   comes back here: the PDF goes into Files, the price onto the card, a line into History. */
import { S, esc, $, toast, logEvent, patchCustomer, settings, money0, custFiles, fmtPhone, addrLine } from './core.js?v=20261218162458';
import * as D from './data.js?v=20261218162458';

export const TOOLS = {
  cabinets: { label: 'Cabinet quote', file: 'quote/cabinets.html', icon: '🗄️' },
  countertops: { label: 'Countertop quote', file: 'quote/countertops.html', icon: '🪨' },
};

const isPdf = (f) => /pdf/i.test(f.mime || '') || /\.pdf$/i.test(f.name || '');
// Which tool a supplier PDF belongs to (by what Claude read in it, then the file name).
export function toolFor(f) {
  const t = `${f.name} ${f.summary || ''}`.toLowerCase();
  if (/countertop|quartz|granite|marble|quartzite|stone|slab|sq\.? ?ft|per sf|fabricat|wave/.test(t) && !/cabinetry|j&k|jk cab|qt\d{4}/.test(t)) return 'countertops';
  return 'cabinets';
}
// Supplier quote PDFs on this customer, newest first, each tagged with its tool.
export function supplierQuotes(c) {
  return custFiles(c.id).filter((f) => isPdf(f) && (f.ftype === 'Supplier quote' || /\bQT\d{4,}\b|quote|estimate/i.test(f.name) && f.ftype !== 'Quote' && f.ftype !== 'Estimate' && f.src !== 'quote tool'))
    .map((f) => ({ ...f, tool: toolFor(f) }));
}
// Quotes made with the tools (saved PDFs), newest first.
export const savedQuotes = (c) => custFiles(c.id).filter((f) => f.src === 'quote tool');

function company() {
  const co = settings().company || {};
  const parts = String(co.address || '').split(',').map((s) => s.trim()).filter(Boolean);
  const me = S.profiles.find((p) => p.id === S.me?.id);
  const email = /@tcremodelingsupply\.com$/i.test(S.me?.email || '') ? S.me.email : co.email;
  return {
    name: co.name || 'Twin Cities Remodeling Supply',
    addressLine1: parts.slice(0, Math.max(1, parts.length - 2)).join(', '),
    addressLine2: parts.slice(Math.max(1, parts.length - 2)).join(', '),
    phone: co.phone || '', email: email || '', web: co.web || '',
    contactName: me?.name && !/^zuggy$/i.test(me.name) ? me.name : (email || '').startsWith('nathan@') ? 'Nathan Abzug' : me?.name || '',
  };
}
const customerOf = (c) => ({
  name: c.name || '', phone: fmtPhone(c.phone || ''), email: c.email || '',
  ...(() => { const a = addrLine(c), i = a.indexOf(','); return i > 0 ? { addressLine1: a.slice(0, i).trim(), addressLine2: a.slice(i + 1).trim() } : { addressLine1: a, addressLine2: '' }; })(),
});

let frame = null;
export async function openTool(tool, c, files = []) {
  const T = TOOLS[tool]; if (!T) return;
  frame?.remove();
  frame = document.createElement('div');
  frame.className = 'tool-frame';
  frame.innerHTML = `<iframe title="${esc(T.label)} for ${esc(c.name || '')}" src="${T.file}?hq=1"></iframe><div class="tool-loading">Opening ${esc(T.label.toLowerCase())}${files.length ? ' and reading ' + esc(files.map((f) => f.name).join(', ')) : ''}…</div>`;
  document.body.appendChild(frame);
  const ifr = frame.querySelector('iframe');
  const onMsg = async (e) => {
    if (e.source !== ifr.contentWindow || e.origin !== location.origin) return;
    const m = e.data || {};
    if (m.type === 'hq-ready') {
      const payload = { type: 'hq-load', customer: customerOf(c), company: company(), files: [] };
      const bufs = [];
      for (const f of files) {
        const blob = await D.fileBlob(f.path);
        if (!blob) { toast(`Could not open ${f.name}.`); continue; }
        const buf = await blob.arrayBuffer();
        payload.files.push({ name: f.name, type: f.mime || 'application/pdf', buf }); bufs.push(buf);
      }
      ifr.contentWindow.postMessage(payload, location.origin, bufs);
    } else if (m.type === 'hq-loaded') {
      frame?.querySelector('.tool-loading')?.remove();
      if (m.error) toast('The tool could not read that PDF: ' + m.error);
    } else if (m.type === 'hq-save') {
      try { await saveFromTool(c, m); } catch (err) { console.error(err); toast('Save failed: ' + err.message); }
    } else if (m.type === 'hq-close') {
      window.removeEventListener('message', onMsg); frame?.remove(); frame = null;
    }
  };
  window.addEventListener('message', onMsg);
  setTimeout(() => frame?.querySelector('.tool-loading')?.remove(), 15000);
}

async function saveFromTool(c, m) {
  const T = TOOLS[m.tool] || TOOLS.cabinets;
  const kind = m.docType === 'receipt' ? 'Receipt' : 'Quote';
  const nm = `${(c.name || 'Customer').replace(/[^\w &'-]+/g, '').trim()} ${T.label.replace(' quote', '')} ${kind}${m.number ? ' ' + m.number : ''}.pdf`;
  const file = new File([m.blob], nm, { type: 'application/pdf' });
  const path = `${c.id}/${Date.now()}-${nm.replace(/[^\w.\-]+/g, '_')}`;
  await D.upload(file, path);
  const ftype = kind === 'Receipt' ? 'Agreement' : 'Quote';
  const v = Math.max(0, ...custFiles(c.id).filter((f) => f.ftype === ftype).map((f) => f.version)) + 1;
  const t = m.totals || {};
  const summary = `${T.label}${m.number ? ' ' + m.number : ''}: total ${money0(t.total)} · our cost ${money0(t.cost)} · profit ${money0(t.profit)} (markup ${m.markup}%)`;
  const row = await D.insert('files', { customer_id: c.id, path, name: nm, ftype, version: v, size: file.size, mime: 'application/pdf', by: S.me?.id, summary, src: 'quote tool' });
  if (row && !S.files.some((f) => f.id === row.id)) S.files.push(row);
  // price on the card = sum of the latest saved quote per tool
  const quotes = { ...(c.data?.toolQuotes || {}) };
  quotes[m.tool] = { number: m.number, total: t.total, cost: t.cost, profit: t.profit, markup: m.markup, at: new Date().toISOString(), file: row?.id, kind,
    delivery: t.delivery || 0, install: t.install || 0, tax: t.tax || 0, lines: (m.lines || []).slice(0, 300) };   // lines = customer prices, for the job documents
  const est = Object.values(quotes).filter((q) => q.kind !== 'Receipt').reduce((a, q) => a + (Number(q.total) || 0), 0);
  await patchCustomer(c, { data: { ...(c.data || {}), toolQuotes: quotes }, ...(est ? { est_price: Math.round(est) } : {}) });
  await logEvent(c.id, 'system', `💾 ${summary}`);
  toast(`Saved to ${c.name?.split(' ')[0] || 'the customer'}'s Files: ${nm}`);
}
