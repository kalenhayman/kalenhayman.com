/* Renders portfolio-deck.html to assets/docs/kalen-hayman-portfolio.pdf (16:9, one slide per page).
   Run from the repo root:  node scripts/portfolio-pdf.js
   Needs Playwright with Chromium, and internet for the Google Fonts.
   Each photo is resampled to about the size it shows at and re-encoded as JPEG before printing,
   which keeps the PDF small enough to email (target: under 2 MB). Tune with PDF_SCALE / PDF_QUALITY. */
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'assets/docs/kalen-hayman-portfolio.pdf');
const SCALE = +(process.env.PDF_SCALE || 1.1), QUALITY = +(process.env.PDF_QUALITY || 0.62), LIMIT = 2 * 1048576;
const TYPES = { '.html': 'text/html', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.ico': 'image/x-icon', '.js': 'text/javascript', '.css': 'text/css' };

const server = http.createServer((req, res) => {
  const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(p).toLowerCase()] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});

server.listen(0, async () => {
  const port = server.address().port;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    const missing = [];
    page.on('response', r => { if (r.status() >= 400) missing.push(r.status() + ' ' + r.url()); });
    await page.goto(`http://localhost:${port}/portfolio-deck.html?print`, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.fonts.ready);
    const broken = await page.evaluate(() => [...document.images].filter(i => !i.naturalWidth).map(i => i.getAttribute('src')));
    if (broken.length || missing.length) { console.error('Missing:', broken, missing); process.exitCode = 1; }
    /* shrink every image to ~its on-page size, as JPEG */
    await page.evaluate(async ({ k, q }) => {
      for (const img of [...document.images]) {
        if (!img.naturalWidth) continue;
        const r = img.getBoundingClientRect();
        const s = Math.min(1, Math.max(r.width / img.naturalWidth, r.height / img.naturalHeight) * k);
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.naturalWidth * s)); c.height = Math.max(1, Math.round(img.naturalHeight * s));
        const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
        g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
        g.drawImage(img, 0, 0, c.width, c.height);
        img.src = c.toDataURL('image/jpeg', q);
        await img.decode();
      }
    }, { k: SCALE, q: QUALITY });
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    await page.pdf({ path: OUT, width: '1920px', height: '1080px', printBackground: true, preferCSSPageSize: true });
    const size = fs.statSync(OUT).size;
    console.log('Wrote', path.relative(ROOT, OUT), (size / 1048576).toFixed(2) + ' MB');
    if (size > LIMIT) { console.error('Over 2 MB: lower PDF_SCALE or PDF_QUALITY'); process.exitCode = 1; }
  } finally { await browser.close(); server.close(); }
});
