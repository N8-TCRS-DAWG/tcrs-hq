/* TCRS HQ adapter for the original quote tools (cabinets.html, countertops.html).
   Opened by HQ as  quote/<tool>.html?hq=1  inside a full-screen frame.
   HQ sends {type:'hq-load', customer, company, files:[{name,type,buf}], settings}; the tool imports the
   supplier PDF(s) exactly as it always has. "Save to customer" makes a PDF of the preview and hands it,
   with the totals and lines, back to HQ, which files it on the customer.
   Outside HQ (no ?hq=1) the tool works exactly as before, plus the TCRS logo on the letterhead. */
(function () {
  'use strict';
  const LOGO = new URL('../img/logo-cream.png', location.href).href;

  // ── TCRS logo on the letterhead (always) ──
  const fixLogo = () => {
    document.querySelectorAll('#preview .qp-letterhead-icon').forEach((el) => {
      if (el.dataset.tcrs) return;
      el.dataset.tcrs = '1';
      el.style.cssText = 'width:auto;height:auto;background:none;border-radius:0';
      el.innerHTML = `<img src="${LOGO}" alt="Twin Cities Remodeling Supply" style="height:84px;border-radius:6px;display:block">`;
    });
  };
  if (typeof renderPreview === 'function') {
    const orig = renderPreview;
    // eslint-disable-next-line no-global-assign
    renderPreview = function () { orig.apply(this, arguments); fixLogo(); };
  }
  fixLogo();

  const qs = new URLSearchParams(location.search);
  if (!qs.has('hq') || window.parent === window) return;

  // ── embedded look: HQ owns customers + company info ──
  const css = document.createElement('style');
  css.textContent = `
    #customers-trigger, #customers-content, #company-trigger, #company-content, .app-footer,
    #btn-save, #btn-customer-save, #btn-customer-clear, #customer-search-dropdown { display:none !important }
    .field:has(#f-customer-search) { display:none !important }
    section.card:has(#customers-trigger), section.card:has(#company-trigger) { display:none !important }
    .topbar-inner { padding:10px 18px }
    #hq-save { background:#AE6741; border-color:#AE6741; color:#fff; font-weight:600 }
    #hq-close { font-size:18px; line-height:1; padding:4px 10px }
    #hq-msg { font-size:12px; color:#2c5443; margin-right:6px }`;
  document.head.appendChild(css);

  const post = (m) => window.parent.postMessage(m, location.origin);
  const bar = document.querySelector('.topbar-actions');
  const msg = document.createElement('span'); msg.id = 'hq-msg';
  const save = document.createElement('button');
  save.className = 'btn btn-primary btn-sm'; save.id = 'hq-save'; save.type = 'button';
  save.textContent = '💾 Save to customer';
  const close = document.createElement('button');
  close.className = 'btn btn-ghost btn-sm'; close.id = 'hq-close'; close.type = 'button';
  close.title = 'Close (nothing is saved)'; close.setAttribute('aria-label', 'Close'); close.textContent = '×';
  bar.prepend(msg); bar.append(save, close);
  close.onclick = () => post({ type: 'hq-close' });

  // ── load from HQ ──
  window.addEventListener('message', async (e) => {
    if (e.origin !== location.origin || !e.data || e.data.type !== 'hq-load') return;
    const m = e.data;
    try {
      if (m.company) Object.assign(state.company, m.company);
      if (m.settings) Object.assign(state.settings, m.settings);
      const files = (m.files || []).map((f) => new File([f.buf], f.name, { type: f.type || 'application/pdf' }));
      if (files.length) {
        if (typeof handlePdfFiles === 'function') await handlePdfFiles(files);
        else for (const f of files.slice(0, 1)) await handlePdfFile(f);
      }
      // customer last, so an import can't overwrite it
      if (m.customer) state.customer = { ...state.customer, ...m.customer };
      if (!state.quoteDate) state.quoteDate = new Date().toISOString().slice(0, 10);
      if (!state.expirationDate) { const d = new Date(); d.setDate(d.getDate() + 30); state.expirationDate = d.toISOString().slice(0, 10); }
      populateFormFields();
      renderAll();
      msg.textContent = files.length ? `Imported ${state.items.length} line${state.items.length === 1 ? '' : 's'} from ${files.length > 1 ? files.length + ' PDFs' : files[0].name}` : '';
      post({ type: 'hq-loaded', count: state.items.length });
    } catch (err) {
      msg.textContent = 'Could not read the PDF: ' + (err.message || err);
      post({ type: 'hq-loaded', count: 0, error: String(err.message || err) });
    }
  });

  // ── PDF of the preview (letter pages, breaks between rows) ──
  const loadScript = (src) => new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => no(new Error('could not load ' + src)); document.head.appendChild(s); });
  async function previewPdf() {
    if (!window.html2canvas) await loadScript('https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js');
    if (!window.jspdf) await loadScript('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js');
    fixLogo();
    const root = document.querySelector('#preview');
    const wrap = document.querySelector('.preview-wrap');
    const prevW = wrap.style.width; wrap.style.width = '816px';   // letter width at 96 dpi
    try {
      const top = root.getBoundingClientRect().top;
      const scale = 2;
      const cv = await window.html2canvas(root, { scale, backgroundColor: '#ffffff', useCORS: true });
      const pageH = Math.floor(cv.width * (792 / 612));             // letter ratio in canvas px
      const cuts = [...root.querySelectorAll('tr, .qp-totals, .qp-footer, .qp-parties, .qp-header, .qp-section-row')]
        .map((el) => Math.round((el.getBoundingClientRect().bottom - top) * scale)).sort((a, b) => a - b);
      const pages = []; let y = 0;
      while (y < cv.height - 4) {
        let end = Math.min(y + pageH, cv.height);
        if (end < cv.height) { const c = cuts.filter((v) => v > y + pageH * 0.5 && v <= y + pageH).pop(); if (c) end = c; }
        pages.push([y, end]); y = end;
      }
      const pdf = new window.jspdf.jsPDF({ unit: 'pt', format: 'letter' });
      const k = 612 / cv.width;
      pages.forEach(([a, b], i) => {
        const part = document.createElement('canvas'); part.width = cv.width; part.height = b - a;
        part.getContext('2d').drawImage(cv, 0, a, cv.width, b - a, 0, 0, cv.width, b - a);
        if (i) pdf.addPage();
        pdf.addImage(part.toDataURL('image/jpeg', 0.92), 'JPEG', 0, i ? 24 : 0, 612, (b - a) * k);
        if (pages.length > 1) { pdf.setFontSize(8); pdf.setTextColor(120); pdf.text(`Page ${i + 1} of ${pages.length}`, 572, 778, { align: 'right' }); }
      });
      return pdf.output('blob');
    } finally { wrap.style.width = prevW; }
  }

  save.onclick = async () => {
    if (!state.items.length) { msg.textContent = 'Nothing to save yet: import a supplier PDF or add lines.'; return; }
    save.disabled = true; const label = save.textContent; save.textContent = 'Saving…';
    try {
      const c = compute();
      const blob = await previewPdf();
      post({
        type: 'hq-save', tool: location.pathname.includes('countertop') ? 'countertops' : 'cabinets', blob,
        number: state.quoteNumber || '', docType: state.docType || 'quote', markup: state.settings.markupPct ?? (typeof mkFromMargin === 'function' ? Math.round(mkFromMargin(state.settings.marginPct)) : null),
        totals: { total: c.total, sale: c.goodsSale, cost: c.goodsCost, profit: c.profit, delivery: c.delivery || 0, install: c.install || 0, tax: c.tax || 0 },
        lines: c.lineRows.map((r) => ({ section: r.section, code: r.code || '', desc: r.description || '', qty: r.qty, cost: r.unitCost, price: r.unitSale })),
      });
      msg.textContent = 'Saved to the customer ✓';
    } catch (err) {
      msg.textContent = 'Save failed: ' + (err.message || err);
    } finally { save.disabled = false; save.textContent = label; }
  };

  post({ type: 'hq-ready' });
})();
