// Branded PDF output for daily reports (Judibas G.O.C colors + logo).
const PDFDocument = require('pdfkit');

const LOGO = require('./pdf-logo'); // PNG bytes, embedded so it works inside a Netlify Function too
const TIME_ZONE = process.env.APP_TIMEZONE || 'Asia/Karachi';
const NAVY = '#03033a', VIOLET = '#8b55f5', ORCHID = '#d064de', MUTED = '#6b6a85', LINE = '#e7e3f1', SOFT = '#f7f5fc';
const ROLE_LABEL = {
  super_admin: 'Super Admin', director: 'Director', asst_director: 'Asst. Director',
  management: 'C-D & Management', hr: 'HR', team_lead: 'Team Lead', employee: 'Employee',
};
const MARGIN = 50;

// The built-in PDF font covers Western characters only; swap the few common
// extras and replace anything else so the PDF never shows garbage.
const WINANSI_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');
function clean(s) {
  return String(s ?? '')
    .replace(/[★✓✔]/g, '*').replace(/[☆]/g, '-').replace(/\r\n?/g, '\n')
    .replace(/[^\n\x20-\x7e\xa0-\xff]/g, (ch) => (WINANSI_EXTRA.has(ch) ? ch : '?'));
}
function fmtDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}
function fmtTime(sqlUtc) {
  return sqlUtc ? new Date(sqlUtc.replace(' ', 'T') + 'Z').toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: TIME_ZONE }) : '';
}
function answerText(f, v) {
  if (f.type === 'checkboxes') return (v || []).join(', ');
  if (f.type === 'yesno') return v === 'yes' ? 'Yes' : v === 'no' ? 'No' : '';
  if (f.type === 'rating') return v ? `${v} / 5` : '';
  if (f.type === 'date') return v ? fmtDate(v) : '';
  return String(v ?? '').replace(/@\[([^\]\n]{1,80})\]\((\d+)\)/g, '@$1'); // @mentions as plain @Name
}

const width = (doc) => doc.page.width - MARGIN * 2;
const bottomLimit = (doc) => doc.page.height - MARGIN - 20;
function ensureSpace(doc, needed) { if (doc.y + needed > bottomLimit(doc)) doc.addPage(); }

function brandBand(doc) {
  const g = doc.linearGradient(0, 0, doc.page.width, 0);
  g.stop(0, VIOLET).stop(1, ORCHID);
  doc.save().rect(0, 0, doc.page.width, 6).fill(g).restore();
}
function pageHeader(doc, title, subtitle) {
  brandBand(doc);
  doc.image(LOGO, MARGIN, 24, { height: 58 });
  doc.font('Helvetica-Bold').fontSize(18).fillColor(NAVY).text(clean(title), MARGIN + 70, 32, { width: width(doc) - 70 });
  if (subtitle) doc.font('Helvetica').fontSize(10).fillColor(MUTED).text(clean(subtitle), MARGIN + 70, doc.y + 2, { width: width(doc) - 70 });
  doc.y = Math.max(doc.y, 92) + 8;
  doc.x = MARGIN;
}

function writeReport(doc, r) {
  pageHeader(doc, 'Daily Report', `${r.company_name}  ·  ${r.department_name}`);

  // person / date box
  const boxY = doc.y, w = width(doc);
  doc.save().roundedRect(MARGIN, boxY, w, 50, 6).fill(SOFT).restore();
  doc.save().rect(MARGIN, boxY, 4, 50).fill(VIOLET).restore();
  doc.font('Helvetica-Bold').fontSize(13).fillColor(NAVY).text(clean(r.user_name), MARGIN + 16, boxY + 10, { width: w * 0.6 });
  doc.font('Helvetica').fontSize(9.5).fillColor(MUTED).text(clean(ROLE_LABEL[r.user_role] || ''), MARGIN + 16, boxY + 29, { width: w * 0.6 });
  doc.font('Helvetica-Bold').fontSize(11).fillColor(NAVY).text(fmtDate(r.report_date), MARGIN + w * 0.55, boxY + 12, { width: w * 0.45 - 16, align: 'right' });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(`Submitted ${fmtTime(r.created_at)}`, MARGIN + w * 0.4, boxY + 29, { width: w * 0.6 - 16, align: 'right' });
  doc.x = MARGIN; doc.y = boxY + 64;

  for (const f of r.fields) {
    if (f.type === 'section') {
      ensureSpace(doc, 60);
      doc.moveDown(0.6);
      doc.font('Helvetica-Bold').fontSize(12).fillColor(VIOLET).text(clean(f.label), MARGIN, doc.y, { width: w });
      const ly = doc.y + 3;
      doc.save().moveTo(MARGIN, ly).lineTo(MARGIN + w, ly).lineWidth(1.2).strokeColor('#eadcff').stroke().restore();
      doc.y = ly + 8;
      continue;
    }
    const a = clean(answerText(f, r.data[f.id]));
    if (!a) {
      // unanswered: one compact line so empty questions don't waste a page
      ensureSpace(doc, 22);
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor(MUTED).text(clean(f.label).toUpperCase(), MARGIN, doc.y, { width: w, characterSpacing: 0.3, continued: true })
        .font('Helvetica-Oblique').fillColor('#a9a7c0').text('   not answered', { characterSpacing: 0 });
      doc.moveDown(0.6);
    } else {
      ensureSpace(doc, 40);
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor(MUTED).text(clean(f.label).toUpperCase(), MARGIN, doc.y, { width: w, characterSpacing: 0.3 });
      doc.moveDown(0.15);
      doc.font('Helvetica').fontSize(11).fillColor(NAVY).text(a, MARGIN, doc.y, { width: w, lineGap: 2 });
      doc.moveDown(0.55);
    }
    doc.save().moveTo(MARGIN, doc.y - 4).lineTo(MARGIN + w, doc.y - 4).lineWidth(0.5).strokeColor(LINE).stroke().restore();
  }
  if (r.updated_at !== r.created_at) {
    ensureSpace(doc, 20);
    doc.moveDown(0.3).font('Helvetica-Oblique').fontSize(8.5).fillColor(MUTED).text(`Last edited ${fmtTime(r.updated_at)}`, MARGIN, doc.y, { width: w });
  }
}

// shorten text with "..." so it fits one table cell (uses the current font/size)
function fit(doc, s, maxW) {
  if (doc.widthOfString(s) <= maxW) return s;
  while (s.length > 1 && doc.widthOfString(s + '...') > maxW) s = s.slice(0, -1);
  return s.trimEnd() + '...';
}
function coverPage(doc, { title, subtitle, reports }) {
  pageHeader(doc, title, subtitle);
  const w = width(doc);
  doc.font('Helvetica').fontSize(10.5).fillColor(NAVY)
    .text(`${reports.length} report${reports.length === 1 ? '' : 's'} included. Each report starts on its own page.`, MARGIN, doc.y, { width: w });
  doc.moveDown(1);
  if (!reports.length) {
    doc.font('Helvetica-Oblique').fontSize(11).fillColor(MUTED).text('No reports found for this selection.', { width: w });
    return;
  }
  const cols = [{ k: 'Date', w: 0.22 }, { k: 'Member', w: 0.3 }, { k: 'Role', w: 0.18 }, { k: 'Department', w: 0.3 }];
  const row = (vals, bold, fill) => {
    ensureSpace(doc, 22);
    const y = doc.y;
    if (fill) doc.save().rect(MARGIN, y - 3, w, 18).fill(fill).restore();
    let x = MARGIN + 6;
    vals.forEach((v, i) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 8.5 : 9.5).fillColor(bold ? MUTED : NAVY)
        .text(fit(doc, clean(v), cols[i].w * w - 10), x, y, { lineBreak: false });
      x += cols[i].w * w;
    });
    doc.y = y + 18;
  };
  row(cols.map((c) => c.k.toUpperCase()), true, SOFT);
  reports.forEach((r, i) => row([fmtDate(r.report_date), r.user_name, ROLE_LABEL[r.user_role] || '', r.department_name], false, i % 2 ? '#fbfaff' : null));
}

function footers(doc) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // allow writing in the bottom margin without a new page
    doc.font('Helvetica').fontSize(8).fillColor(MUTED)
      .text(`Judibas G.O.C  ·  Daily Reports  ·  Page ${i + 1} of ${range.count}`, MARGIN, doc.page.height - 32, { width: width(doc), align: 'center', lineBreak: false });
    doc.page.margins.bottom = keep;
  }
}

function newDoc(title) {
  return new PDFDocument({ size: 'A4', margin: MARGIN, bufferPages: true, info: { Title: clean(title), Author: 'Judibas G.O.C Daily Reports' } });
}
function safeName(s) { return String(s).replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'report'; }

// Stream a single report.
function sendReportPdf(res, r) {
  const doc = newDoc(`${r.user_name} - ${r.report_date}`);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName(`${r.user_name}-${r.report_date}`)}.pdf"`);
  doc.pipe(res);
  writeReport(doc, r);
  footers(doc);
  doc.end();
}
// Stream several reports: a summary page, then one report per page.
function sendReportsPdf(res, { title, subtitle, filename, reports }) {
  const doc = newDoc(title);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName(filename)}.pdf"`);
  doc.pipe(res);
  coverPage(doc, { title, subtitle, reports });
  for (const r of reports) { doc.addPage(); writeReport(doc, r); }
  footers(doc);
  doc.end();
}

module.exports = { sendReportPdf, sendReportsPdf, fmtDate };
