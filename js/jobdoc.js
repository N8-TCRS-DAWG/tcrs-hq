/* Job documents: ONE estimate, quote or invoice for the whole job (every product + delivery, install, tax).
   Sources, best first, per product:
     1. a quote saved from the Cabinet / Countertop Quote Tool (customers.data.toolQuotes) → firm, itemized
     2. HQ's own quote lines (custQuote): mode "quote" → firm; quick-estimate lines → rough
   Estimate = price ranges for everything. Quote = itemized firm prices (rough products only as clearly
   labeled allowances, if you tick that). Invoice = the quote + payments received + balance due. */
import { S, esc, $, n, r2, money, money0, settings, todayISO, addDays, fmtDateLong, custQuote, custFiles, optionCalc, lineCalc, estRange, logEvent, patchCustomer, toast, stageIdx } from './core.js?v=20261210141128';
import * as D from './data.js?v=20261210141128';
import { htmlToPdf, downloadBlob } from './quote.js?v=20261210141128';
import { modal, moveStage } from './customer.js?v=20261210141128';

const TOOLPROD = { cabinets: 'Cabinets', countertops: 'Countertops' };
const KIND_LABEL = { estimate: 'Estimate', quote: 'Quote', invoice: 'Invoice' };

// "B6//BP9636" + "B6//BP9636 (SKIN PANEL)" → "B6//BP9636 · (SKIN PANEL)"; "ASSEMBLY" + "ASSEMBLY FEE" → "ASSEMBLY FEE"
function itemText(l) {
  const code = String(l.code || '').trim(), d = String(l.desc || '').trim();
  if (!code) return d;
  if (!/\d/.test(code)) return d || code;
  const rest = d.startsWith(code) ? d.slice(code.length).trim() : d;
  return rest ? `${code} · ${rest}` : code;
}
export function jobParts(c) {
  const st = settings(); const parts = [];
  for (const [tool, x] of Object.entries(c.data?.toolQuotes || {})) {
    if (x.kind === 'Receipt' || !(Number(x.total) > 0)) continue;
    parts.push({
      product: TOOLPROD[tool] || tool, firm: true, src: `${tool === 'cabinets' ? 'Cabinet' : 'Countertop'} quote${x.number ? ' ' + x.number : ''}`,
      lines: (x.lines || []).filter((l) => Number(l.qty) > 0).map((l) => ({ desc: itemText(l), group: l.section || '', qty: Number(l.qty), unit: Number(l.price) || 0, amount: r2((Number(l.price) || 0) * Number(l.qty)) })),
      extras: [['Delivery', x.delivery], ['Installation', x.install], ['Sales tax', x.tax]].filter(([, v]) => Number(v) > 0).map(([label, v]) => ({ label, amount: Number(v) })),
      price: Number(x.total), cost: Number(x.cost) || 0, hasLines: !!(x.lines || []).length,
    });
  }
  const q = custQuote(c.id);
  for (const s of q?.sections || []) {
    if (parts.some((p) => p.product === s.product)) continue;          // a tool quote wins for that product
    const o = s.options.find((x) => x.id === s.chosen) || s.options[0];
    if (!o?.lines?.length) continue;
    const t = optionCalc(o, st); if (!(t.price > 0)) continue;
    const firm = q.mode === 'quote' && !o.lines.some((l) => l.quick);
    parts.push({
      product: s.product, firm, src: firm ? `HQ quote ${q.number || ''}`.trim() : 'Rough estimate', note: s.note || '',
      lines: o.lines.filter((l) => l.deal !== 'referral').map((l) => { const y = lineCalc(l, st); return { desc: l.desc || '', group: '', qty: y.qty, unitTxt: l.unit || '', unit: y.unitPrice || 0, amount: y.price || 0 }; }).filter((l) => l.amount),
      extras: [], price: t.price, cost: t.cost, hasLines: true,
    });
  }
  const order = (p) => { const i = ['Cabinets', 'Countertops', 'Flooring', 'Appliances'].indexOf(p.product); return i < 0 ? 9 : i; };
  parts.sort((a, b) => order(a) - order(b));
  const missing = (c.products || []).filter((p) => !parts.some((x) => x.product === p));
  return { parts, missing };
}

const docNo = (kind, c) => `${kind === 'invoice' ? 'INV' : kind === 'quote' ? 'JQ' : 'JE'}-${todayISO().slice(2).replace(/-/g, '')}-${c.id.slice(0, 4).toUpperCase()}`;

export function jobDocHTML(kind, c, { allowances = false, validDays = settings().quoteValidDays } = {}) {
  const st = settings(); const co = st.company || {};
  const { parts } = jobParts(c);
  const S1 = 'font-family:Inter,Arial,sans-serif;color:#1B2620;';
  const date = todayISO(), valid = addDays(date, validDays);
  const use = kind === 'estimate' ? parts : parts.filter((p) => p.firm || allowances);
  const cell = 'padding:5px 6px;border-bottom:1px solid #ECE5D9';
  let body = '', total = 0, cost = 0;
  if (kind === 'estimate') {
    body = use.map((p) => { const r = estRange(p.price, p.cost); total += p.price; cost += p.cost;
      return `<tr class="pdf-keep"><td style="${cell};font-weight:600">${esc(p.product)}</td><td style="${cell};color:#5D6A61;font-size:12px">${p.firm ? 'Based on supplier pricing' : 'From sizes / sketch'}</td><td style="${cell};text-align:right;font-weight:600">${money0(r.lo)} – ${money0(r.hi)}</td></tr>`; }).join('');
    const R = estRange(total, cost);
    body = `<table style="width:100%;border-collapse:collapse;font-size:13px"><tr><th style="text-align:left;padding:4px 6px;font-size:10px;letter-spacing:.06em;color:#5D6A61">PRODUCT</th><th></th><th style="text-align:right;padding:4px 6px;font-size:10px;letter-spacing:.06em;color:#5D6A61">ESTIMATED RANGE</th></tr>${body}</table>
      <div class="pdf-keep" style="background:#163126;color:#EEE5D8;border-radius:8px;padding:12px 16px;display:flex;justify-content:space-between;align-items:center;margin-top:12px"><span style="font:700 14px Cabin,Arial,sans-serif;letter-spacing:.06em">JOB ESTIMATE</span><span style="font:700 22px Cabin,Arial,sans-serif">${money0(R.lo)} – ${money0(R.hi)}</span></div>`;
  } else {
    const extras = {};
    body = use.map((p) => {
      total += p.price; cost += p.cost;
      p.extras.forEach((x) => (extras[x.label] = r2((extras[x.label] || 0) + x.amount)));
      const goods = p.firm ? p.lines : [{ desc: `${p.product} allowance (rough estimate; final price after measure + selections)`, qty: 1, unit: p.price, amount: p.price }];
      let lastG = null;
      const rows = goods.map((l) => { const g = l.group && l.group !== lastG ? `<tr class="pdf-keep"><td colspan="4" style="padding:8px 6px 2px;font:600 11px Cabin,Arial,sans-serif;color:#AE6741;letter-spacing:.1em;text-transform:uppercase">${esc(l.group)}</td></tr>` : ''; lastG = l.group || lastG;
        return `${g}<tr class="pdf-keep"><td style="${cell}">${esc(l.desc)}</td><td style="${cell};text-align:right">${esc(l.qty)} ${esc(l.unitTxt || '')}</td><td style="${cell};text-align:right">${money(l.unit)}</td><td style="${cell};text-align:right">${money(l.amount)}</td></tr>`; }).join('');
      const sub = p.firm ? r2(goods.reduce((a, l) => a + l.amount, 0)) : p.price;
      return `<div style="margin:0 0 14px"><div class="pdf-keep" style="font:700 15px Cabin,Arial,sans-serif;color:#163126;border-bottom:2px solid #163126;padding:4px 0;margin-bottom:2px;display:flex;justify-content:space-between"><span>${esc(p.product)}</span><span>${money(sub)}</span></div>
        <table style="width:100%;border-collapse:collapse;font-size:12.5px"><tr class="pdf-keep"><th style="text-align:left;padding:4px 6px;font-size:10px;letter-spacing:.06em;color:#5D6A61">ITEM</th><th style="text-align:right;padding:4px 6px;font-size:10px;color:#5D6A61">QTY</th><th style="text-align:right;padding:4px 6px;font-size:10px;color:#5D6A61">PRICE</th><th style="text-align:right;padding:4px 6px;font-size:10px;color:#5D6A61">AMOUNT</th></tr>${rows}</table>
        ${p.note ? `<div class="pdf-keep" style="font-size:11.5px;color:#5D6A61;margin-top:4px">${esc(p.note)}</div>` : ''}</div>`;
    }).join('');
    const ex = Object.entries(extras);
    const paid = kind === 'invoice' ? Number(c.paid?.amount) || 0 : 0;
    const line = (lab, v, bold) => `<div class="pdf-keep" style="display:flex;justify-content:space-between;padding:4px 0;${bold ? 'font-weight:700' : 'color:#5D6A61'}"><span>${lab}</span><span>${v}</span></div>`;
    body += `<div style="display:flex;justify-content:flex-end"><div style="width:320px;font-size:13px">
      ${ex.length ? line('Products', money(r2(total - ex.reduce((a, [, v]) => a + v, 0)))) + ex.map(([k, v]) => line(esc(k), money(v))).join('') : ''}
      <div class="pdf-keep" style="background:#163126;color:#EEE5D8;border-radius:8px;padding:10px 14px;display:flex;justify-content:space-between;align-items:center;margin-top:8px"><span style="font:700 13px Cabin,Arial,sans-serif;letter-spacing:.06em">JOB TOTAL</span><span style="font:700 20px Cabin,Arial,sans-serif">${money(total)}</span></div>
      ${kind === 'invoice' ? line(`Payments received`, '−' + money(paid)) + `<div class="pdf-keep" style="display:flex;justify-content:space-between;padding:8px 0;border-top:2px solid #163126;margin-top:4px;font:700 16px Cabin,Arial,sans-serif;color:${total - paid > 0.005 ? '#A13C2C' : '#2D7A4B'}"><span>${total - paid > 0.005 ? 'BALANCE DUE' : 'PAID IN FULL'}</span><span>${money(Math.max(0, r2(total - paid)))}</span></div>` : ''}
    </div></div>`;
  }
  const terms = kind === 'estimate'
    ? `This is an estimate, not a quote: ranges depend on final measurements and selections. An itemized job quote follows. Valid until ${fmtDateLong(valid)}.`
    : kind === 'quote' ? `Job quote valid until ${fmtDateLong(valid)}. Prices include only the items listed${use.some((p) => !p.firm) ? '; allowances are estimates and are finalized after measure and selections' : ''}. Final measurements are verified before ordering. Prepayment is required to place orders.`
    : `Due on receipt. Thank you for your business!`;
  const addr = [c.address, [c.city, c.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const html = `<div style="${S1}width:816px;padding:44px 52px 30px;background:#fff;box-sizing:border-box">
    <div class="pdf-keep" style="display:flex;justify-content:space-between;align-items:flex-start;gap:20px;border-bottom:3px solid #163126;padding-bottom:14px">
      <img src="img/logo-cream.png" alt="Twin Cities Remodeling Supply" style="height:96px;border-radius:6px">
      <div style="text-align:right;font-size:12px;line-height:1.5"><div style="font:700 26px Cabin,Arial,sans-serif;color:#163126;letter-spacing:.02em">JOB ${KIND_LABEL[kind].toUpperCase()}</div>
        <div><b>${docNo(kind, c)}</b></div><div>${fmtDateLong(date)}</div>${kind === 'invoice' ? '' : `<div>Valid until ${fmtDateLong(valid)}</div>`}</div></div>
    <div class="pdf-keep" style="display:flex;justify-content:space-between;gap:20px;margin:14px 0 18px;font-size:12px;line-height:1.5">
      <div><div style="font-size:10px;letter-spacing:.1em;color:#5D6A61">PREPARED FOR</div><b>${esc(c.name || '')}</b>${addr ? `<div>${esc(addr)}</div>` : ''}${c.phone ? `<div>${esc(c.phone)}</div>` : ''}${c.email ? `<div>${esc(c.email)}</div>` : ''}</div>
      <div style="text-align:right"><div style="font-size:10px;letter-spacing:.1em;color:#5D6A61">FROM</div><b>${esc(co.name || 'Twin Cities Remodeling Supply')}</b><div>${esc(co.address || '')}</div><div>${esc(co.phone || '')} · ${esc(co.email || '')}</div></div></div>
    ${body}
    <div class="pdf-keep" style="font-size:11px;color:#5D6A61;margin-top:16px;line-height:1.5">${esc(terms)}</div>
    <div class="pdf-keep" style="font-size:11px;color:#5D6A61;margin-top:6px">Questions? Call ${esc(co.phone || '')} or email ${esc(co.email || '')}.</div></div>`;
  return { html, total: r2(total), cost: r2(cost), number: docNo(kind, c), used: use };
}

export function openJobDoc(kind, c) {
  const { parts, missing } = jobParts(c);
  const firm = parts.filter((p) => p.firm), rough = parts.filter((p) => !p.firm);
  if (!parts.length) return toast(kind === 'estimate' ? 'Nothing priced yet: make a rough estimate or save a quote from a quote tool first.' : 'Nothing priced yet: save a quote from the Cabinet or Countertop tool first.');
  let allowances = kind !== 'estimate' && !firm.length;   // nothing firm yet → allowances on, so there's something to show
  const label = `Job ${KIND_LABEL[kind].toLowerCase()}`;
  const fname = (no) => `${(c.name || 'Customer').replace(/[^\w &'-]+/g, '').trim()} ${label.replace(/^\w/, (x) => x.toUpperCase())} ${no}.pdf`;
  modal(`<h2>${label.replace(/^\w/, (x) => x.toUpperCase())} for ${esc(c.name || '')}</h2>`, `
    <div class="small" id="jWhat"></div>
    <div style="overflow:auto;border:1px solid var(--line);border-radius:8px;background:#E9E4DA;padding:12px;max-height:60vh"><div id="jPrev" style="width:816px;margin:0 auto;box-shadow:0 2px 10px rgba(0,0,0,.15)"></div></div>
    <div class="row"><button class="btn primary" type="button" id="jSave">Save PDF to Files + download</button><button class="btn" type="button" id="jPdf">Download only</button><span class="small muted" id="jMsg"></span></div>`,
  (box, close) => {
    const draw = () => {
      const d = jobDocHTML(kind, c, { allowances });
      $('#jPrev', box).innerHTML = d.html;
      const inc = (p) => `<b>${esc(p.product)}</b> <span class="muted">(${esc(p.src)}${p.firm ? '' : ', rough'})</span> ${money0(p.price)}`;
      $('#jWhat', box).innerHTML = `<div>Includes: ${d.used.map(inc).join(' · ') || '<span class="muted">nothing yet</span>'}</div>
        ${kind !== 'estimate' && rough.length ? `<label class="row" style="gap:6px;margin-top:4px"><input type="checkbox" id="jAllow" ${allowances ? 'checked' : ''}> Include ${rough.map((p) => esc(p.product)).join(', ')} as allowance${rough.length > 1 ? 's' : ''} (rough numbers, labeled as such)</label>` : ''}
        ${missing.length ? `<div class="muted" style="margin-top:4px">⚠ No pricing yet for ${missing.map(esc).join(', ')}: not in this document.</div>` : ''}
        ${kind === 'invoice' ? `<div class="muted" style="margin-top:4px">Payments received come from Overview → Money & dates (${money0(Number(c.paid?.amount) || 0)} recorded).</div>` : ''}`;
      $('#jAllow', box)?.addEventListener('change', (e) => { allowances = e.target.checked; draw(); });
      return d;
    };
    let d = draw();
    $('#jPdf', box).onclick = async () => { $('#jMsg', box).textContent = 'Building PDF…'; try { d = draw(); downloadBlob(await htmlToPdf(d.html), fname(d.number)); $('#jMsg', box).textContent = 'Downloaded.'; } catch (e) { $('#jMsg', box).textContent = e.message; } };
    $('#jSave', box).onclick = async () => {
      $('#jMsg', box).textContent = 'Saving…';
      try {
        d = draw();
        const blob = await htmlToPdf(d.html);
        const name = fname(d.number);
        const path = `${c.id}/${Date.now()}-${name.replace(/[^\w.\-]+/g, '_')}`;
        await D.upload(new File([blob], name, { type: 'application/pdf' }), path);
        const ft = kind === 'estimate' ? 'Estimate' : kind === 'quote' ? 'Quote' : 'Agreement';
        const v = Math.max(0, ...custFiles(c.id).filter((f) => f.ftype === ft).map((f) => f.version)) + 1;
        const row = await D.insert('files', { customer_id: c.id, path, name, ftype: ft, version: v, size: blob.size, mime: 'application/pdf', by: S.me?.id, src: 'job doc', summary: `${label} ${d.number}: ${money0(d.total)} (${d.used.map((p) => p.product).join(', ')})` });
        if (row && !S.files.some((f) => f.id === row.id)) S.files.push(row);
        if (kind !== 'invoice' && d.total) await patchCustomer(c, { est_price: Math.round(d.total) });
        await logEvent(c.id, 'system', `📄 ${label} ${d.number} saved: ${money0(d.total)} (${d.used.map((p) => p.product).join(', ')})`);
        downloadBlob(blob, name);
        close();
        toast(`${label} saved to Files and downloaded.`);
        const to = kind === 'estimate' ? 'estimate' : kind === 'quote' ? 'quote' : null;
        if (to && stageIdx(c.stage) < stageIdx(to)) moveStage(c, to);
      } catch (e) { console.error(e); $('#jMsg', box).textContent = e.message; }
    };
  }, false);
}

// The little panel shown on the Estimate and Quote tabs.
export function jobPanelHTML(c) {
  const { parts, missing } = jobParts(c);
  const firm = parts.filter((p) => p.firm);
  const tot = parts.reduce((a, p) => a + p.price, 0);
  return `<section class="panel job-docs"><div class="row wrap" style="gap:8px;align-items:center">
      <h3 class="grow" style="margin:0">Whole job</h3>
      <button class="btn" type="button" data-job="estimate" ${parts.length ? '' : 'disabled'}>📊 Job estimate</button>
      <button class="btn primary" type="button" data-job="quote" ${parts.length ? '' : 'disabled'}>📄 Job quote</button>
      <button class="btn" type="button" data-job="invoice" ${firm.length ? '' : 'disabled'}>🧾 Invoice</button></div>
    <div class="small muted" style="margin-top:6px">${parts.length ? parts.map((p) => `${p.firm ? '✅' : '≈'} ${esc(p.product)} ${money0(p.price)}`).join(' · ') + ` · <b>${money0(tot)}</b>` : 'Nothing priced yet. Make a rough estimate, or save a quote from a quote tool, and the whole-job documents fill themselves.'}${missing.length ? ` · ⚠ not priced: ${missing.map(esc).join(', ')}` : ''}</div></section>`;
}
export function wireJobPanel(el, c) {
  el.querySelectorAll('[data-job]').forEach((b) => b.addEventListener('click', () => openJobDoc(b.dataset.job, c)));
}
