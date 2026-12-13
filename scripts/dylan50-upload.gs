/**
 * Dylan's 50th — video upload receiver (Google Apps Script web app).
 *
 * Paired with kalenhayman.com/dylan50. Deploy as a web app:
 *   Execute as: Me    Who has access: Anyone
 * Visitors never sign in; files land in the private Drive folder below, owned by you.
 *
 * The page sends each video in 4 MB base64 pieces (JSON, with the guest's name).
 * This script feeds them into ONE Google Drive resumable upload, so nothing big is
 * ever held in memory, a dropped connection resumes, and the ~50 MB Apps Script
 * request limit never applies to the whole video.
 *
 * Each finished upload emails NOTIFY_EMAIL with the guest's name, contact and a link.
 *
 * Requires: Services → + → Drive API (adds the Drive permission and enables the API).
 */

const FOLDER_ID = '1_r_3lKBUDorRlAvcwTLDMEIqO24Iaz5N';
const MAX_BYTES = 100 * 1024 * 1024;   // hard ceiling per video (the page itself stops camera-roll picks at 45 MB)
const PIECE = 256 * 1024;              // Drive needs every piece but the last to be a multiple of 256 KB
const SESSION_TTL = 6 * 60 * 60;       // seconds an upload can stay resumable (CacheService max)
const NOTIFY_EMAIL = 'info@kalenhayman.com';   // gets an email for every finished upload

function doGet() {
  return json_({ ok: true, service: 'dylan50-upload', folder: DriveApp.getFolderById(FOLDER_ID).getName() });
}

function doPost(e) {
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    switch (req.action) {
      case 'start':  return json_(start_(req));
      case 'chunk':  return json_(chunk_(req));
      case 'status': return json_(status_(req));
      default:       return json_({ ok: false, fatal: true, code: 'bad_request', error: 'Unknown action' });
    }
  } catch (err) {
    console.error(err);
    return json_({ ok: false, code: err.code || 'server', fatal: !!err.fatal, error: String(err.message || err) });
  }
}

/* 1. Open a Drive resumable upload straight into the folder. */
function start_(req) {
  const size = Number(req.size);
  const mime = String(req.mimeType || '').toLowerCase().split(';')[0].trim();
  if (!(size > 0)) throw fail_('rejected', 'Empty file');
  if (size > MAX_BYTES) throw fail_('rejected', 'File too large');
  if (!/^video\/[a-z0-9.+-]+$/.test(mime)) throw fail_('rejected', 'Not a video');

  const name = cleanName_(req.name) || 'Guest';
  const contact = cleanContact_(req.contact);
  const source = req.source === 'file' ? 'camera roll' : 'recorded on the page';
  const ext = extFor_(mime, req.ext);
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH.mm.ss');
  const fileName = stamp + ' – ' + name + '.' + ext;

  const res = UrlFetchApp.fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name', {
      method: 'post',
      contentType: 'application/json; charset=UTF-8',
      headers: {
        Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
        'X-Upload-Content-Type': mime,
        'X-Upload-Content-Length': String(size)
      },
      payload: JSON.stringify({
        name: fileName,
        parents: [FOLDER_ID],
        mimeType: mime,
        description: "Dylan's 50th — from " + name + (contact ? ' · ' + contact : '') + ' (' + source + ')'
      }),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() !== 200) {
    console.error('start failed', res.getResponseCode(), res.getContentText());
    throw fail_('server', 'Drive refused the upload (' + res.getResponseCode() + ')');
  }
  const url = header_(res, 'location');
  if (!url) throw fail_('server', 'No upload session from Drive');

  // The session URL stays server-side; the page only ever holds this id.
  const id = Utilities.getUuid();
  CacheService.getScriptCache().put('up_' + id, JSON.stringify({
    url: url, size: size, mime: mime, name: name, contact: contact, source: source, fileName: fileName
  }), SESSION_TTL);
  return { ok: true, id: id, fileName: fileName };
}

/* 2. Append one piece. */
function chunk_(req) {
  const s = session_(req.id);
  if (s.done) return { ok: true, done: true, received: s.size };
  const offset = Number(req.offset);
  const bytes = Utilities.base64Decode(String(req.data || ''));
  const len = bytes.length;
  if (!(offset >= 0) || !len || offset + len > s.size) throw fail_('rejected', 'Piece out of range');
  if (offset + len < s.size && len % PIECE !== 0) throw fail_('rejected', 'Piece size must be a multiple of 256 KB');

  const res = UrlFetchApp.fetch(s.url, {
    method: 'put',
    contentType: s.mime,
    headers: { 'Content-Range': 'bytes ' + offset + '-' + (offset + len - 1) + '/' + s.size },
    payload: bytes,
    muteHttpExceptions: true,
    followRedirects: false
  });
  return result_(res, req.id, s);
}

/* 3. Ask Drive how much it has (used to resume after a dropped connection). */
function status_(req) {
  const s = session_(req.id);
  if (s.done) return { ok: true, done: true, received: s.size };
  const res = UrlFetchApp.fetch(s.url, {
    method: 'put',
    headers: { 'Content-Range': 'bytes */' + s.size },
    payload: '',
    muteHttpExceptions: true,
    followRedirects: false
  });
  return result_(res, req.id, s);
}

function result_(res, id, s) {
  const code = res.getResponseCode();
  if (code === 200 || code === 201) {
    // Keep the session marked done (not deleted): if this reply is lost, the page's
    // follow-up status check gets "done" instead of starting a duplicate upload.
    let fileId = '';
    try { fileId = JSON.parse(res.getContentText()).id || ''; } catch (e) {}
    s.done = true;
    s.fileId = fileId;
    CacheService.getScriptCache().put('up_' + id, JSON.stringify(s), SESSION_TTL);
    notify_(s);
    return { ok: true, done: true, received: s.size };
  }
  if (code === 308) {
    const range = header_(res, 'range');            // e.g. "bytes=0-4194303"
    const m = range && /bytes=\d+-(\d+)/.exec(range);
    return { ok: true, done: false, received: m ? Number(m[1]) + 1 : 0 };
  }
  if (code === 404 || code === 410) {
    CacheService.getScriptCache().remove('up_' + id);
    throw fail_('expired', 'Upload session expired', true);
  }
  console.error('Drive responded', code, res.getContentText());
  throw fail_('server', 'Drive responded ' + code);   // not fatal: the page resyncs and retries
}

/* Email for each finished upload. A failure here never fails the guest's upload. */
function notify_(s) {
  try {
    const link = s.fileId ? 'https://drive.google.com/file/d/' + s.fileId + '/view' : 'https://drive.google.com/drive/folders/' + FOLDER_ID;
    const mb = (s.size / 1048576).toFixed(1) + ' MB';
    const lines = [
      'A new birthday video just came in for Dylan\'s 50th.',
      '',
      'From:    ' + s.name,
      'Contact: ' + (s.contact || '(not given)'),
      'File:    ' + s.fileName + ' (' + mb + ', ' + s.source + ')',
      '',
      'Watch: ' + link,
      'Folder: https://drive.google.com/drive/folders/' + FOLDER_ID
    ];
    const mail = {
      to: NOTIFY_EMAIL,
      subject: "New video for Dylan's 50th — from " + s.name,
      body: lines.join('\n'),
      name: "Dylan's 50th uploads"
    };
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.contact || '')) mail.replyTo = s.contact;  // reply goes straight to the guest
    MailApp.sendEmail(mail);
  } catch (err) {
    console.error('notify failed', err);
  }
}

/* ---------- helpers ---------- */
function session_(id) {
  const raw = id && CacheService.getScriptCache().get('up_' + String(id).replace(/[^a-f0-9-]/gi, ''));
  if (!raw) throw fail_('expired', 'Upload session not found', true);
  return JSON.parse(raw);
}

function cleanName_(n) {
  return String(n || '')
    .replace(/[\u0000-\u001f\u007f\/\\:*?"<>|#%{}~&]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

function cleanContact_(c) {
  return String(c || '').replace(/[\u0000-\u001f\u007f<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
}

function extFor_(mime, ext) {
  const known = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/x-m4v': 'm4v', 'video/3gpp': '3gp', 'video/x-matroska': 'mkv' };
  if (known[mime]) return known[mime];
  ext = String(ext || '').toLowerCase();
  return /^[a-z0-9]{2,5}$/.test(ext) ? ext : 'mp4';
}

function header_(res, name) {
  const h = res.getAllHeaders();
  for (const k in h) if (k.toLowerCase() === name) return Array.isArray(h[k]) ? h[k][0] : h[k];
  return null;
}

function fail_(code, message, fatal) {
  const e = new Error(message);
  e.code = code;
  e.fatal = fatal === undefined ? code === 'rejected' : fatal;
  return e;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/**
 * Run this once from the editor (select "authorize" → Run) to grant permissions
 * (Drive, sending email, outside requests) and check the folder is reachable.
 */
function authorize() {
  console.log('Folder: ' + DriveApp.getFolderById(FOLDER_ID).getName());
  console.log('Emails left today: ' + MailApp.getRemainingDailyQuota());
  const r = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true
  });
  console.log('Drive API: ' + r.getResponseCode() + ' ' + r.getContentText());
}
