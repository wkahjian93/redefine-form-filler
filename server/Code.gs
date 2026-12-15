/* REDEFINE Form Filler team server (Google Apps Script).
   Holds the OpenAI API key, checks the team code, and keeps the shared blank forms in a Drive folder.
   Customer details pass through to OpenAI and are never written to Drive or logged.

   Script properties (Project Settings > Script properties):
     OPENAI_API_KEY     required
    ANTHROPIC_API_KEY  optional, No Need Ask IO: Underwriting and Customer service knowledge-base questions go to Claude instead of OpenAI
    CLAUDE_MODEL       optional (default claude-opus-5-5)
     TEAM_CODE          required, the code agents sign in with
     OWNER_CODE         required, your own code; it can remove any form
     DAILY_LIMIT        optional, AI calls per day for the team (default 300)
     MODEL              optional (default gpt-6.1-terra)
     TRANSCRIBE_MODEL   optional, voice notes for REDEFINE On Field (default gpt-4o-transcribe, then whisper-1)
     LOGIN_API          REDEFINE Login address: agents sign in with phone + email + PIN
     LOGIN_KEY          REDEFINE Login read-only key: terminated agents are refused within about 10 minutes
     OWNER_EMAIL        optional, the owner's REDEFINE Login email: signing in with it gives owner powers (no owner code needed)
   TEAM_CODE keeps working for phones signed in the old way until the owner changes or removes it.
*/
var COLLECTIONS = ['teamforms', 'teamformfiles'];
var FOLDER_NAME = 'REDEFINE Form Filler Data';

function prop(k) { return PropertiesService.getScriptProperties().getProperty(k) || ''; }
function setProp(k, v) { PropertiesService.getScriptProperties().setProperty(k, String(v)); }
function reply(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function fail(code) { var e = new Error(code); e.appCode = code; throw e; }

function doGet() { return reply({ok: true, app: 'REDEFINE Form Filler'}); }

function doPost(e) {
  try {
    return reply(handle(JSON.parse(e.postData.contents)));
  } catch (err) {
    if (err.appCode) return reply({error: err.appCode});
    console.error('server error: ' + (err && err.name));
    return reply({error: 'upstream_error'});
  }
}

function roleOf(code, q) {
  // A REDEFINE Login session: 'rs1.' + 40 random letters, so it can never be a team or owner code.
  // A refused session does not count as a wrong try: a terminated agent's phone retrying in the
  // background must never lock the whole team out.
  if (code.indexOf(RS_PREFIX) === 0) {
    var s = rlSession(code); if (!s) fail('unauthorized');
    q.name = s.n;   // the name comes from REDEFINE Login, not from the phone
    return isOwnerEmail(s.e) ? 'owner' : 'agent';
  }
  var cache = CacheService.getScriptCache(), fails = +(cache.get('fails') || 0);
  if (fails >= 20) fail('locked');
  var owner = prop('OWNER_CODE'), team = prop('TEAM_CODE');
  if (owner && code === owner) return 'owner';
  if (team && code === team) return 'agent';
  cache.put('fails', String(fails + 1), 900);
  Utilities.sleep(800);
  fail('unauthorized');
}

/* ---------- REDEFINE Login (same phone + email + PIN on every REDEFINE app) ----------
   The phone signs in with the login service and sends its login token once (op 'rlsignin'). This server
   asks the login service who it is and gives the phone its own session for this team server, kept only as
   a hash in Script properties (name + login id, nothing else). Every call with a session is checked against
   the login service's agent list (read-only key, cached 10 minutes): terminated or deleted = refused,
   restored = works again. If the list cannot be read, nothing is refused. */
var RS_PREFIX = 'rs1.';
function hex(bytes) { return bytes.map(function (b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join(''); }
function sha256hex(t) { return hex(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, t, Utilities.Charset.UTF_8)); }
function rsKey(code) { return 'rs_' + sha256hex(code).slice(0, 40); }
function titleName(v) {
  v = String(v || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (v !== v.toUpperCase()) return v;   // already typed with care: keep it
  return v.toLowerCase().replace(/(^|[\s\-'(\/])([a-z])/g, function (m, a, b) { return a + b.toUpperCase(); });
}
function rlCheck(token) {   // {id, name, phone} for an active agent, else null
  var base = prop('LOGIN_API'); if (!base || !token) return null;
  try {
    var r = UrlFetchApp.fetch(base + '/api/check', {method: 'post', contentType: 'application/json', payload: JSON.stringify({token: token}), muteHttpExceptions: true});
    if (r.getResponseCode() !== 200) return null;
    var j = JSON.parse(r.getContentText() || '{}'); return j && j.ok && j.agent ? j.agent : null;
  } catch (e) { return null; }
}
function rlList() {   // [{id, s}] (s = status), cached 10 minutes; null when not set up or unreachable
  var c = CacheService.getScriptCache(), hit = c.get('rl_list');
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  var base = prop('LOGIN_API'), key = prop('LOGIN_KEY'); if (!base || !key) return null;
  try {
    var r = UrlFetchApp.fetch(base + '/svc/agents', {headers: {'x-service-key': key}, muteHttpExceptions: true});
    if (r.getResponseCode() !== 200) { console.warn('REDEFINE Login list: HTTP ' + r.getResponseCode()); return null; }
    var j = JSON.parse(r.getContentText() || '{}'); if (!j.ok || !j.agents) return null;
    var slim = j.agents.map(function (a) { return {id: String(a.id), s: a.status}; });
    c.put('rl_list', JSON.stringify(slim), 600);
    return slim;
  } catch (e) { console.warn('REDEFINE Login list failed'); return null; }
}
function rlSession(code) {
  if (!/^rs1\.[A-Za-z0-9]{40}$/.test(code)) return null;
  var raw = prop(rsKey(code)); if (!raw) return null;
  var s; try { s = JSON.parse(raw); } catch (e) { return null; }
  var list = rlList();
  if (list && list.length) {
    var a = list.filter(function (x) { return x.id === s.a; })[0];
    if (!a || a.s !== 'active') return null;   // terminated or deleted at REDEFINE Login (kept, so a restore works again)
  }
  return s;
}
// The owner signs in with REDEFINE Login like everyone; OWNER_EMAIL (their login email) gives the same powers as OWNER_CODE.
function isOwnerEmail(e) { var o = prop('OWNER_EMAIL').trim().toLowerCase(); return !!o && !!e && String(e).toLowerCase() === o; }
function rlSignIn(q) {
  var ag = rlCheck(String(q.rltoken || '').slice(0, 200));
  if (!ag || !ag.id) fail('login_failed');
  var token = RS_PREFIX + (Utilities.getUuid() + Utilities.getUuid()).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
  var name = titleName(ag.name);
  var email = String(ag.email || '').trim().toLowerCase();
  setProp(rsKey(token), JSON.stringify({a: String(ag.id), n: name, e: email, t: Utilities.formatDate(new Date(), 'Asia/Kuala_Lumpur', 'yyyy-MM-dd')}));
  return {ok: true, code: token, name: name, owner: isOwnerEmail(email)};
}

function handle(q) {
  if (q.op === 'rlsignin') return rlSignIn(q);
  var code = String(q.code || '');
  var role = roleOf(code, q);
  switch (q.op) {
    case 'login': return {ok: true, owner: role === 'owner', name: code.indexOf(RS_PREFIX) === 0 ? q.name : undefined};
    case 'signout': if (code.indexOf(RS_PREFIX) === 0) PropertiesService.getScriptProperties().deleteProperty(rsKey(code)); return {ok: true};
    case 'ai': return askAI(q);
    case 'ver': return {ver: prop('ver') || '0'};
    case 'list': return {docs: listDocs(checkColl(q.coll))};
    case 'get': return {doc: getDoc(checkColl(q.coll), checkId(q.id))};
    case 'set': setDoc(checkColl(q.coll), checkId(q.id), q.data); return {ok: true};
    case 'del': delDoc(checkColl(q.coll), checkId(q.id), role, String(q.name || '')); return {ok: true};
    case 'psget': return {items: vaultRead(checkVault(q.vault))};
    case 'psput': return {items: vaultMerge(checkVault(q.vault), q.items)};
    case 'kbget': return kbGet(String(q.have || ''));
    case 'kbput': if (role !== 'owner') fail('not_allowed'); return kbPut(q.text);
    case 'iopack': return ioPackGet(String(q.have || ''));
    case 'ioput': if (role !== 'owner') fail('not_allowed'); return ioPut(String(q.name || ''), q.text);
    case 'ioask': return ioAsk(q);
    case 'transcribe': return transcribe(q);
    case 'tallyput': return tallyPut(q);
    case 'tallyget': if (role !== 'owner') fail('not_allowed'); return {tally: tallyRead()};
    case 'convert': return convertFile(q);
  }
  fail('invalid_request');
}

function checkColl(c) { if (COLLECTIONS.indexOf(c) < 0) fail('invalid_request'); return c; }
function checkId(i) { if (!/^[\w.-]{1,120}$/.test(String(i))) fail('invalid_request'); return String(i); }

/* ---------- OpenAI ---------- */
function underDailyLimit() {
  var lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    var day = Utilities.formatDate(new Date(), 'Asia/Kuala_Lumpur', 'yyyy-MM-dd');
    var used = prop('day') === day ? +prop('used') : 0, limit = +prop('DAILY_LIMIT') || 300;
    if (used >= limit) fail('daily_limit');
    setProp('day', day); setProp('used', used + 1);
  } finally { lock.releaseLock(); }
}

function askAI(q, maxImages) {
  var key = prop('OPENAI_API_KEY'); if (!key) fail('no_api_key');
  underDailyLimit();
  var prompt = String(q.prompt || ''); if (!prompt) fail('invalid_request');
  var content = [{type: 'input_text', text: prompt}];
  (q.images || []).slice(0, maxImages || 5).forEach(function (b64) {
    content.push({type: 'input_image', image_url: 'data:image/jpeg;base64,' + b64, detail: 'high'});
  });
  var res = UrlFetchApp.fetch('https://api.openai.com/v1/responses', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: {Authorization: 'Bearer ' + key},
    payload: JSON.stringify({
      model: prop('MODEL') || 'gpt-6.1-terra',
      store: false,
      max_output_tokens: prompt.length > 30000 ? 32000 : 16000,
      reasoning: {effort: 'medium'},
      text: {format: {type: 'json_object'}},
      input: [{role: 'user', content: content}]
    })
  });
  var status = res.getResponseCode();
  if (status === 401) fail('bad_api_key');
  if (status === 404 || status === 403) fail('bad_model');
  if (status === 429) fail(/insufficient_quota/.test(res.getContentText()) ? 'no_credit' : 'rate_limited');
  if (status === 413) fail('prompt_too_large');
  if (status !== 200) { console.error('openai status ' + status); fail('upstream_error'); }
  var msg = JSON.parse(res.getContentText()), text = '';
  (msg.output || []).forEach(function (item) {
    if (item.type !== 'message') return;
    (item.content || []).forEach(function (c) {
      if (c.type === 'refusal') fail('refused');
      if (c.type === 'output_text') text += c.text;
    });
  });
  var why = msg.incomplete_details && msg.incomplete_details.reason;
  if (why === 'content_filter') fail('refused');
  if (!text) fail('empty_completion');
  return {text: text, truncated: msg.status === 'incomplete'};
}

/* ---------- PDF tools: convert Word, Excel, PowerPoint <-> PDF through Google Drive ----------
   The file is uploaded as a Google Doc, Sheet or Slides file, exported, and permanently deleted straight away.
   Needs the Drive API turned on for this project (Services > Drive API). Counts toward DAILY_LIMIT. */
var CONVERT_IN = {
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'document'], doc: ['application/msword', 'document'],
  odt: ['application/vnd.oasis.opendocument.text', 'document'], rtf: ['application/rtf', 'document'], txt: ['text/plain', 'document'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'spreadsheet'], xls: ['application/vnd.ms-excel', 'spreadsheet'],
  csv: ['text/csv', 'spreadsheet'], ods: ['application/vnd.oasis.opendocument.spreadsheet', 'spreadsheet'],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'presentation'], ppt: ['application/vnd.ms-powerpoint', 'presentation'],
  odp: ['application/vnd.oasis.opendocument.presentation', 'presentation'], pdf: ['application/pdf', 'document']
};
var CONVERT_OUT = {pdf: 'application/pdf', docx: CONVERT_IN.docx[0]};
function convertFile(q) {
  var ext = String(q.ext || '').toLowerCase(), to = String(q.to || ''), kind = CONVERT_IN[ext];
  if (!kind || !CONVERT_OUT[to] || (to === 'docx') !== (ext === 'pdf')) fail('invalid_request');
  var b64 = String(q.data || ''); if (!b64 || b64.length > 34000000) fail('too_large');
  underDailyLimit();
  var token = ScriptApp.getOAuthToken(), boundary = 'rff' + Date.now(), auth = {Authorization: 'Bearer ' + token};
  var head = '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify({name: 'rff-convert-' + Date.now(), mimeType: 'application/vnd.google-apps.' + kind[1]}) +
    '\r\n--' + boundary + '\r\nContent-Type: ' + kind[0] + '\r\n\r\n';
  var payload = Utilities.newBlob(head).getBytes().concat(Utilities.base64Decode(b64)).concat(Utilities.newBlob('\r\n--' + boundary + '--').getBytes());
  var up = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id' + (ext === 'pdf' ? '&ocrLanguage=en' : ''),
    {method: 'post', contentType: 'multipart/related; boundary=' + boundary, payload: payload, headers: auth, muteHttpExceptions: true});
  if (up.getResponseCode() !== 200) { console.error('convert upload ' + up.getResponseCode() + ' ' + up.getContentText().slice(0, 200)); fail(up.getResponseCode() === 403 ? 'convert_setup' : 'convert_failed'); }
  var id = JSON.parse(up.getContentText()).id;
  try {
    var ex = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id + '/export?mimeType=' + encodeURIComponent(CONVERT_OUT[to]), {headers: auth, muteHttpExceptions: true});
    if (ex.getResponseCode() !== 200) { console.error('convert export ' + ex.getResponseCode()); fail(ex.getResponseCode() === 403 ? 'too_large' : 'convert_failed'); }
    return {data: Utilities.base64Encode(ex.getContent()), mime: CONVERT_OUT[to]};
  } finally {
    UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id, {method: 'delete', headers: auth, muteHttpExceptions: true});
  }
}

/* ---------- REDEFINE On Field: voice notes to text ----------
   The agent's 1-2 minute voice note after a meeting (Malaysian Mandarin, Hokkien, Cantonese, English, Malay, often mixed).
   Audio passes through to OpenAI and is never stored. The hint lists local words so mixed speech is spelled right.
   Optional script property TRANSCRIBE_MODEL tries that model first. */
function transcribe(q) {
  var key = prop('OPENAI_API_KEY'); if (!key) fail('no_api_key');
  var b64 = String(q.audio || '');
  if (!b64 || b64.length > 30000000) fail('audio_too_large');
  var mime = String(q.mime || 'audio/mp4').split(';')[0].toLowerCase();
  if (!/^audio\/[\w.+-]+$/.test(mime)) mime = 'audio/mp4';
  var ext = {'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'm4a', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav'}[mime] || 'm4a';
  underDailyLimit();
  var bytes = Utilities.base64Decode(b64);
  var models = [prop('TRANSCRIBE_MODEL'), 'gpt-4o-transcribe', 'whisper-1'].filter(function (m, i, a) { return m && a.indexOf(m) === i; });
  for (var i = 0; i < models.length; i++) {
    var res = UrlFetchApp.fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'post', muteHttpExceptions: true, headers: {Authorization: 'Bearer ' + key},
      payload: {file: Utilities.newBlob(bytes, mime, 'note.' + ext), model: models[i], response_format: 'json', prompt: String(q.hint || '').slice(0, 900)}
    });
    var status = res.getResponseCode(), body = res.getContentText();
    if (status === 200) return {text: String(JSON.parse(body).text || ''), model: models[i]};
    if (status === 401) fail('bad_api_key');
    if (status === 429) fail(/insufficient_quota/.test(body) ? 'no_credit' : 'rate_limited');
    if ((status === 400 || status === 403 || status === 404) && /model/i.test(body)) continue;   // try the next model
    if (status === 400 || status === 413) fail('audio_rejected');
    console.error('transcribe status ' + status); fail('upstream_error');
  }
  fail('bad_model');
}

/* ---------- REDEFINE On Field: daily 三访 numbers for the GM ----------
   Numbers only: agent name, date, how many people met, presentations, closed. No client names or details.
   One Drive file onfield_tally.json = {agentKey: {name, days: {YYYY-MM-DD: {met, pres, closed}}}}, last 120 days kept. */
function tallyFile() { var it = folder().getFilesByName('onfield_tally.json'); return it.hasNext() ? it.next() : null; }
function tallyRead() { var f = tallyFile(); return f ? JSON.parse(f.getBlob().getDataAsString()) : {}; }
function tallyPut(q) {
  var name = String(q.name || '').trim().slice(0, 60), date = String(q.date || '');
  if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(date)) fail('invalid_request');
  var n = function (v) { v = Math.floor(+v || 0); return v < 0 ? 0 : v > 50 ? 50 : v; };
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    var t = tallyRead(), key = name.toLowerCase().replace(/\s+/g, ' ');
    t[key] = t[key] || {name: name, days: {}};
    t[key].name = name;
    t[key].days[date] = {met: n(q.met), pres: n(q.pres), closed: n(q.closed)};
    var cutoff = Utilities.formatDate(new Date(Date.now() - 120 * 864e5), 'Asia/Kuala_Lumpur', 'yyyy-MM-dd');
    Object.keys(t[key].days).forEach(function (d) { if (d < cutoff) delete t[key].days[d]; });
    var f = tallyFile(), text = JSON.stringify(t);
    if (f) f.setContent(text); else folder().createFile('onfield_tally.json', text, MimeType.PLAIN_TEXT);
    return {ok: true};
  } finally { lock.releaseLock(); }
}

/* ---------- shared blank forms, one Drive file per document ---------- */
function folder() {
  var id = prop('FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) {} }
  var f = DriveApp.createFolder(FOLDER_NAME); setProp('FOLDER_ID', f.getId()); return f;
}
function fileName(coll, id) { return coll + '__' + id + '.json'; }
function findFile(coll, id) { var it = folder().getFilesByName(fileName(coll, id)); return it.hasNext() ? it.next() : null; }
function bump() { setProp('ver', (+prop('ver') || 0) + 1); }

function listDocs(coll) {
  var out = [], prefix = coll + '__', it = folder().searchFiles("title contains '" + prefix + "'");
  while (it.hasNext()) {
    var f = it.next(), n = f.getName();
    if (n.indexOf(prefix) !== 0) continue;
    out.push({id: n.slice(prefix.length, -5), data: JSON.parse(f.getBlob().getDataAsString())});
  }
  return out;
}
function getDoc(coll, id) { var f = findFile(coll, id); return f ? JSON.parse(f.getBlob().getDataAsString()) : null; }
function setDoc(coll, id, data) {
  if (!data || typeof data !== 'object') fail('invalid_request');
  var text = JSON.stringify(data), f = findFile(coll, id);
  if (f) f.setContent(text); else folder().createFile(fileName(coll, id), text, MimeType.PLAIN_TEXT);
  if (coll === 'teamforms') bump();
}
function delDoc(coll, id, role, name) {
  var f = findFile(coll, id); if (!f) return;
  if (coll === 'teamforms' && role !== 'owner') {
    var d = JSON.parse(f.getBlob().getDataAsString());
    if (d.savedBy !== name) fail('not_allowed');
  }
  f.setTrashed(true);
  if (coll === 'teamforms') bump();
}

/* ---------- Policy Summary Power Tools: device sync ----------
   Each agent's clients are encrypted on their own device with their personal sync passphrase.
   The server only ever sees the vault id (derived from the passphrase) and scrambled data; it cannot read clients.
   One Drive file per agent vault: pspt__<vault>.json = {caseId: {u: updated, d: deleted?, iv, ct}} */
function checkVault(v) { if (!/^[0-9a-f]{64}$/.test(String(v))) fail('invalid_request'); return String(v); }
function vaultFile(v) { var it = folder().getFilesByName('pspt__' + v + '.json'); return it.hasNext() ? it.next() : null; }
function vaultRead(v) { var f = vaultFile(v); return f ? JSON.parse(f.getBlob().getDataAsString()) : {}; }
function vaultMerge(v, items) {
  if (!items || typeof items !== 'object') fail('invalid_request');
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    var cur = vaultRead(v), n = 0;
    Object.keys(items).forEach(function (id) {
      if (!/^[\w-]{1,40}$/.test(id) || ++n > 500) fail('invalid_request');
      var it = items[id];
      if (!it || typeof it.u !== 'string' || (!it.d && (typeof it.ct !== 'string' || typeof it.iv !== 'string'))) fail('invalid_request');
      if (!cur[id] || cur[id].u < it.u) cur[id] = it.d ? {u: it.u, d: true} : {u: it.u, iv: it.iv, ct: it.ct};
    });
    var text = JSON.stringify(cur);
    if (text.length > 20000000) fail('vault_full');
    var f = vaultFile(v);
    if (f) f.setContent(text); else folder().createFile('pspt__' + v + '.json', text, MimeType.PLAIN_TEXT);
    return cur;
  } finally { lock.releaseLock(); }
}

/* ---------- What-If Fund Projector: GE ILP rate tables ----------
   GE internal agency material. Kept as one file in the (private) Drive folder; only signed-in agents can read it,
   only the owner code can replace it. "have" lets a phone skip the download when it already has this version. */
var KB_FILE = 'ge_ilp_knowledge.json';
function kbFile() { var it = folder().getFilesByName(KB_FILE); return it.hasNext() ? it.next() : null; }
function kbGet(have) {
  var f = kbFile(); if (!f) fail('no_kb');
  var ver = prop('kbver') || '1';
  if (have && have === ver) return {same: true, ver: ver};
  return {ver: ver, text: f.getBlob().getDataAsString()};
}
function kbPut(text) {
  text = String(text || '');
  if (text.length < 1000 || text.length > 5000000) fail('invalid_request');
  var k; try { k = JSON.parse(text); } catch (e) { fail('invalid_request'); }
  if (!k || !k.coi_tables || !k.products || !k.medical_riders || !k.other_riders) fail('invalid_request');
  var f = kbFile();
  if (f) f.setContent(text); else folder().createFile(KB_FILE, text, MimeType.PLAIN_TEXT);
  var ver = String(Date.now()); setProp('kbver', ver);
  return {ok: true, ver: ver};
}

/* ---------- No Need Ask IO: ePartner guides + AI answers ----------
   nnaio_pack.json   = guides + screenshots, downloaded by signed-in phones ("have" skips repeat downloads).
   nnaio_lib_N.json  = ePartner text library (internal PDFs); never leaves the server, only searched here.
   Both are uploaded by the owner code from the app. Questions are not stored. */
function ioFile(name) { var it = folder().getFilesByName(name); return it.hasNext() ? it.next() : null; }
/* Reads several files of the data folder at once (Drive API in parallel) instead of one after another.
   File ids are remembered for an hour (a missing file for 10 minutes), so the slow name lookup runs rarely.
   Same text as getBlob().getDataAsString(); null = no such file. Falls back to the plain one-by-one read. */
function ioReadMany(names) {
  var cache = CacheService.getScriptCache(), ids = names.map(function (n) { return cache.get('fid:' + n); });
  if (ids.some(function (id) { return !id; })) {
    var found = {}, it = folder().searchFiles("title contains 'nnaio_' and trashed = false");
    while (it.hasNext()) { var x = it.next(); if (!found[x.getName()]) found[x.getName()] = x.getId(); }
    ids = names.map(function (n) { var id = found[n] || 'none'; cache.put('fid:' + n, id, id === 'none' ? 600 : 3600); return id; });
  }
  var slow = function () { return names.map(function (n) { var x = ioFile(n); return x ? x.getBlob().getDataAsString() : null; }); };
  if (cache.get('io_noapi')) return slow();
  var auth = {Authorization: 'Bearer ' + ScriptApp.getOAuthToken()}, reqs = [], at = [], out = names.map(function () { return null; });
  ids.forEach(function (id, i) { if (id !== 'none') { at.push(i); reqs.push({url: 'https://www.googleapis.com/drive/v3/files/' + id + '?alt=media', headers: auth, muteHttpExceptions: true}); } });
  var res = reqs.length ? UrlFetchApp.fetchAll(reqs) : [], bad = 0;
  res.forEach(function (r, k) { if (r.getResponseCode() === 200) out[at[k]] = r.getContentText('UTF-8'); else { bad = r.getResponseCode(); } });
  if (!bad) return out;
  console.error('io read ' + bad);
  names.forEach(function (n) { cache.remove('fid:' + n); });
  if (bad === 403 || bad === 401) cache.put('io_noapi', '1', 21600); // Drive API not allowed here: use the plain read for 6 hours
  return slow();
}
function ioForgetIds(names) { var c = CacheService.getScriptCache(); names.forEach(function (n) { c.remove('fid:' + n); }); }
function ioPackGet(have) {
  var f = ioFile('nnaio_pack.json'); if (!f) fail('no_pack');
  var ver = prop('iover') || '1';
  if (have && have === ver) return {same: true, ver: ver};
  return {ver: ver, text: f.getBlob().getDataAsString()};
}
function ioPut(name, text) {
  text = String(text || '');
  if (IO_KB[name.slice(2)] && /^kb/.test(name)) { // a category knowledge base (markdown), uploaded by the owner
    var d = IO_KB[name.slice(2)];
    if (text.length < 5000 || text.length > 1500000 || !d.head.test(text)) fail('invalid_request');
    var kf = ioFile(d.file); if (kf) kf.setContent(text); else folder().createFile(d.file, text, MimeType.PLAIN_TEXT);
    ioForgetIds([d.file]);
    return {ok: true, name: name, chars: text.length};
  }
  var m = /^(pack|lib([1-9]))$/.exec(name); if (!m) fail('invalid_request');
  if (text.length < 100 || text.length > 6000000) fail('invalid_request');
  var k; try { k = JSON.parse(text); } catch (e) { fail('invalid_request'); }
  if (m[1] === 'pack' ? (!k || k.app !== 'nnaio' || !k.guides) : (!k || k.app !== 'nnaio-lib' || !k.chunks || k.part !== +m[2])) fail('invalid_request');
  var file = m[1] === 'pack' ? 'nnaio_pack.json' : 'nnaio_lib_' + m[2] + '.json', f = ioFile(file);
  if (f) f.setContent(text); else folder().createFile(file, text, MimeType.PLAIN_TEXT);
  ioForgetIds([file, 'nnaio_lib_1.json', 'nnaio_lib_2.json', 'nnaio_lib_3.json', 'nnaio_lib_4.json', 'nnaio_lib_5.json', 'nnaio_lib_6.json', 'nnaio_lib_7.json', 'nnaio_lib_8.json', 'nnaio_lib_9.json']);
  if (m[1] === 'pack') setProp('iover', String(k.ver || Date.now()));
  else for (var n = k.of + 1; n <= 9; n++) { var old = ioFile('nnaio_lib_' + n + '.json'); if (old) old.setTrashed(true); } // drop parts from an older, longer upload
  return {ok: true, name: name, ver: k.ver};
}
function ioLibrary() {
  var all = [], first = null, names = [];
  for (var p = 1; p <= 9; p++) names.push('nnaio_lib_' + p + '.json');
  var texts = ioReadMany(names); // all parts at once
  for (var n = 1; n <= 9; n++) {
    if (!texts[n - 1]) break;
    var k = JSON.parse(texts[n - 1]);
    if (n === 1) first = k;
    all = all.concat(k.chunks);
  }
  if (!first) fail('no_pack');
  return {chunks: all, catalog: first.catalog || [], syn: first.syn || {}, uw: all.filter(function (c) { return /^Study Pack: Underwriting index/.test(c.s); }),
    prod: all.filter(function (c) { return /^Study Pack: Product index/.test(c.s); }),
    cs: all.filter(function (c) { return /^Study Pack: CS transaction index/.test(c.s) || /customer-service-manual|Customer Service Manual|Agent FAQ \(customer service\)/.test(c.h); }),
    nb: all.filter(function (c) { return /^Study Pack: Underwriting index/.test(c.s) || /limit table|Underwriting essentials|Medical & Financial|underwriting-process|new-business\/(?!form-library)|Agent FAQ \(before sales\)/i.test(c.h); }),
    pc: all.filter(function (c) { return /^Study Pack: Product index/.test(c.s) || /Agent FAQ \(product\)/.test(c.h); }),
    ep: all.filter(function (c) { return /^Study Pack \(|^ePartner page/.test(c.s) || /Agent FAQ \(personal\)/.test(c.h); })};
}
/* plain keyword search: question words (plus Chinese/Malay synonyms) weighted by how rare they are */
var IO_STOP = ' a an the to of in on for and or is are do does how what where when can i my me we you it this that with from be at by as please check find get need want ask nak saya macam mana boleh ';
function ioTerms(question, syn) {
  var q = String(question).toLowerCase(), extra = [];
  Object.keys(syn).forEach(function (k) { if (syn[k] && ioHas(q, k.toLowerCase())) extra.push(syn[k]); });
  var words = (q + ' ' + extra.join(' ')).replace(/[^a-z0-9&\-\/\s]/g, ' ').split(/\s+/), seen = {}, out = [];
  words.forEach(function (w) { w = w.replace(/^[-\/]+|[-\/]+$/g, ''); if (w.length < 2 || IO_STOP.indexOf(' ' + w + ' ') >= 0 || seen[w]) return; seen[w] = 1; out.push(w); });
  return out.slice(0, 14);
}
/* Chinese keys match anywhere; English/Malay keys only as whole words ("sig" must not match "signature") */
function ioHas(q, k) {
  if (/[^\x00-\x7f]/.test(k)) return q.indexOf(k) >= 0;
  return new RegExp('(^|[^a-z0-9])' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^a-z0-9])').test(q);
}
function ioCount(text, w) { var c = 0, i = text.indexOf(w); while (i >= 0 && c < 20) { c++; i = text.indexOf(w, i + w.length); } return c; }
var IO_SOURCES = 20, IO_PER_DOC = 3, IO_MAX_CHARS = 45000; // how much the AI reads for each question
function ioSearch(question, lib, max, main) {
  var terms = ioTerms(question, lib.syn), N = lib.chunks.length;
  if (!terms.length) return [];
  var mainTerms = main ? ioTerms(main, lib.syn) : terms;   // words of the newest question count double
  var low = lib.chunks.map(function (c) { return (c.h + ' \n' + c.x).toLowerCase(); });
  var idf = terms.map(function (w) { var df = 0; for (var i = 0; i < N; i++) if (low[i].indexOf(w) >= 0) df++; return df ? Math.log(N / df) * (mainTerms.indexOf(w) >= 0 ? 2 : 1) : 0; });
  var scored = [];
  for (var i = 0; i < N; i++) {
    var s = 0, hit = 0, head = lib.chunks[i].h.toLowerCase();
    for (var t = 0; t < terms.length; t++) {
      if (!idf[t]) continue;
      var c = ioCount(low[i], terms[t]); if (!c) continue;
      hit++; s += idf[t] * (1 + Math.log(c)) * (head.indexOf(terms[t]) >= 0 ? 1.6 : 1);
    }
    if (!s) continue;
    s *= (0.4 + hit / terms.length);                       // reward chunks matching more of the question
    if (/^Study Pack/.test(lib.chunks[i].s)) s *= 1.7;     // curated answers first
    scored.push([s, i]);
  }
  scored.sort(function (a, b) { return b[0] - a[0]; });
  // the best matches, at most IO_PER_DOC sections from any one document so more documents get a say
  var out = [], size = 0, perDoc = {};
  for (var j = 0; j < scored.length && out.length < (max || IO_SOURCES); j++) {
    var ch = lib.chunks[scored[j][1]], doc = ch.s + '|' + String(ch.h).replace(/\s*\(p[\d–-]+\)$/, '');
    if ((perDoc[doc] || 0) >= IO_PER_DOC || size + ch.x.length > IO_MAX_CHARS) continue;
    perDoc[doc] = (perDoc[doc] || 0) + 1;
    out.push(ch); size += ch.x.length;
  }
  return out;
}
/* chat history from the phone: [{q, a}] oldest first, last 4 turns, trimmed; never trusted as a source */
function ioHistory(h) {
  if (!Array.isArray(h)) return [];
  return h.slice(-4).map(function (t) {
    return {q: String((t && t.q) || '').slice(0, 600), a: String((t && t.a) || '').slice(0, 1500)};
  }).filter(function (t) { return t.q; });
}
/* photos / PDF pages (JPEG base64) and PDF text the agent attached; used for this one answer, never stored */
var IO_MAX_IMAGES = 8;
function ioAttachments(q) {
  var images = q.images == null ? [] : q.images;
  if (!Array.isArray(images) || images.length > IO_MAX_IMAGES) fail('invalid_request');
  images.forEach(function (b) { if (typeof b !== 'string' || b.length > 3000000 || !/^[A-Za-z0-9+\/]+=*$/.test(b.slice(0, 200))) fail('invalid_request'); });
  return {images: images, doc: String(q.doc || '').slice(0, 40000)};
}
function ioPrompt(question, found, catalog, history, att, uw, prod, stage, cat) {
  att = att || {images: [], doc: ''};
  var src = found.map(function (c, i) { return '[' + (i + 1) + '] ' + c.s + ' | ' + c.h + '\n' + c.x; }).join('\n\n---\n\n');
  var chat = (history || []).map(function (t) { return 'Agent: ' + t.q + '\nYou answered: ' + (t.a || '(a step-by-step guide)'); }).join('\n\n');
  return [
    'You are "No Need Ask IO", the helper that answers Great Eastern Life Malaysia agents\' questions about the ePartner agent portal, GE procedures, forms and products, for the REDEFINE agency.',
    'RULES:',
    '1. Use ONLY the SOURCES below. Never invent menu paths, form codes, phone numbers, product features, premiums, dates or rules. If the sources do not answer the question, set "kind" to "not_covered" and say so plainly.',
    '2. Teach the agent to find it themselves: give short numbered steps with the exact ePartner tap path (e.g. ["Applications","List of Applications","Income","Disbursement Amount"]).',
    '3. If one of the GUIDES matches, put its id in "guide" (the app then shows screenshots). Otherwise null.',
    '4. Reply in the same language as the question (English, Chinese or Malay; Malaysian mixed language is fine). Keep ePartner menu names in English exactly as written in the sources.',
    '5. For anything about a specific client (their premium, underwriting decision, claim outcome), explain where the agent checks it, never guess the result. Never repeat personal data.',
    '6. Product or rule details: quote the document name and date from the source, and remind them to confirm with the latest PDF on ePartner. Do not give personalised financial advice.',
    '7. If unsure or the sources conflict, say so, set confidence "low", and suggest ICM (Home → Quick Links → Mailbox) or Agent Careline 03-4259 8111.',
    uw ? '11. HEALTH AND INSURABILITY: the agent is asking whether a client with a health condition (or family history, weight/BMI, occupation, residency) can be insured. Answer from the "Underwriting index (Field Underwriting Guide, Oct 2026)" sources first: name the condition entry and page, what underwriting looks at, the reports or tests usually required (e.g. MAR, ME, GE14), and the guide\'s Best Case and Worst Case outcome (standard terms, loading, exclusion, postpone or decline) for each cover (Life, TPD, DD, H&S). Say clearly that this is only the guide\'s indication: the actual decision is made by GE underwriting after full and honest disclosure on the proposal form, and non-disclosure can make the policy void. Never promise acceptance or standard terms. If the condition is not in the guide, say so and suggest asking New Business underwriting through ICM before applying.' : '',
    prod ? '12. PRODUCT KNOWLEDGE: the agent is asking about a GE product or rider. Answer from its "Product index" entry and its Agency Manual / FAQ sources: give the plan or rider code, who can buy it (entry ages), terms, benefits and conditions exactly as written, each with the document name and date. Do not quote premiums, commission or illustration figures unless they are in the sources, and remind the agent to use the latest Agency Manual, brochure and sales illustration with clients. This is product education, not personal financial advice.' : '',
    stage === 'cs' ? '13. STAGE - POLICY ALREADY IN FORCE: this question is about a policy that is already in force (servicing / after-sales). Answer from the Customer Service Manual sources (the "CS transaction index" and the customer-service-manual guidelines and FAQs). Do not apply new-business or Field Underwriting Guide rules unless the CS source itself says underwriting is needed. Set "stage":"in_force".' :
    stage === 'nb' ? '13. STAGE - BEFORE THE POLICY IS IN FORCE: this question is about a client who has not bought yet, or a case still in new business (proposal, pending, underwriting). Answer from the Field Underwriting Guide sources (the "Underwriting index" and the underwriting essentials / medical & financial limit tables: limits, medical and financial requirements, BMI, occupation, residency, medical conditions) and new-business documents. Do not use Customer Service Manual (in-force servicing) rules. Set "stage":"before_in_force".' :
    stage === 'unclear' ? '13. STAGE: it is not clear whether this is about a policy already in force (Customer Service Manual) or a case before it is in force (Field Underwriting Guide). Answer for the more likely one, say in the first sentence which one you assumed, ask the agent to confirm, and set "stage":"unclear".' : '',
    cat === 'epartner' ? '15. CATEGORY - ePARTNER HOW-TO: the agent chose "What do you need in ePartner". Answer as short steps with the exact ePartner tap path, and put the matching GUIDE id in "guide" whenever one fits, so the app shows the screenshots.' :
    cat === 'product' ? '15. CATEGORY - PRODUCT DETAILS: the agent chose "Product details". Answer from the Product index and the Agency Manual / FAQ sources (rule 12 applies) even if the product is only described, not named. If it is unclear which product or rider they mean, ask (rule 14).' : '',
    '14. ASK FIRST IF UNSURE: if the question is too vague to answer accurately and the answer would really differ depending on a missing detail (e.g. traditional vs investment-linked policy, which product or rider, which claim type, the client\'s age, policy in force or not), do NOT guess: set "kind":"clarify", put ONE short question for the agent in "question" (in the agent\'s language), 2-4 short likely replies in "options", and leave "steps" empty. Ask at most once: if the CONVERSATION SO FAR shows you already asked, answer now and state the assumption you made. Do not ask when the sources already give one clear answer.',
    '10. ACCURACY: read ALL the sources before answering, not just the first. Next to every rule, number, limit, form code or document requirement, name the GE document it comes from and its date, e.g. "(Guide - Policy Loan, 3 Mar)". If sources disagree, say so and prefer the one with the newest date. Never state a figure that is not in the sources.',
    'Return ONLY a JSON object: {"kind":"steps"|"info"|"not_covered"|"clarify","question":"only for clarify: the one question to ask the agent","options":["only for clarify: 2-4 short likely replies"],"title":"short title","answer":"1-3 sentence direct answer","steps":[{"t":"step text","path":["Menu","Sub-menu"]}],"notes":["extra tip"],"guide":"guide id or null","sources":[source numbers used],"confidence":"high"|"medium"|"low","stage":"in_force"|"before_in_force"|"unclear"|"n/a"}',
    '', 'GUIDES (id: title):', catalog.map(function (g) { return g.id + ': ' + g.title; }).join('\n'),
    '8. This may be a follow-up in a chat. Use the CONVERSATION SO FAR only to understand what the agent means (e.g. "that form", "how about SRM", "那个呢"). Facts must still come from the SOURCES, never from earlier answers alone. If the follow-up changes topic, just answer the new question.',
    att.images.length || att.doc ? '9. ATTACHMENTS: the agent attached ' + (att.images.length ? att.images.length + ' image(s) (photos, screenshots or PDF pages, after this text)' : '') + (att.images.length && att.doc ? ' and ' : '') + (att.doc ? 'text from a PDF (below)' : '') + '. Read them for the details of this case (product, plan code, status, error message, dates, amounts, which form) and answer about THIS document. Rules and procedures must still come from the SOURCES. Never repeat names, IC, addresses, phone, policy or account numbers from the attachments: say "the policyholder" or "this policy". If an attachment is unreadable, say which one and ask for a clearer photo.' : '',
    '', 'SOURCES:', src || '(none found)',
    att.doc ? '\nATTACHED PDF TEXT (from the agent, not a GE source):\n' + att.doc : '',
    chat ? '\nCONVERSATION SO FAR (oldest first):\n' + chat : '',
    '', 'AGENT QUESTION: ' + question
  ].join('\n');
}
/* "can my client with X buy insurance?" - the Field Underwriting Guide entries are read first for these */
var IO_UW_ASK = /\b(can|could|boleh|layak|able)\b.{0,40}\b(buy|beli|ambil|apply|insur\w*|cover\w*|accept\w*|sign up|get)\b|\binsurable\b|\bunderwrit\w*|\bloading\b|\bexclusion\b|\bpostpone\w*|\bdeclin\w*|(可以|能|能不能|可不可以|会不会|能否).{0,15}(买|投保|受保|保|接受|批)|能买|可以买|买得到|保得到|拒保|加费|除外|核保/;
/* condition entries named in the question first; the client's own condition before family history unless a relative is mentioned */
function ioUwRank(question, found, syn) {
  var q = question.toLowerCase(), terms = ioTerms(question, syn).filter(function (w) { return w.length > 3 && !/^\d+$/.test(w) && !/^(underwriting|client|buy|can|could|insurance|insurans|still|apply|cover|get|policy|loading|exclusion|boleh|beli|ada|kalau)$/.test(w); });
  var relative = /(father|mother|parent|brother|sister|sibling|family|dad|mum|mom|bapa|ayah|ibu|emak|adik|abang|kakak|keluarga|父|母|爸|妈|兄|弟|姐|妹|家族|家人)/.test(q);
  var named = function (c) { return /^Underwriting: /.test(c.h) && terms.some(function (w) { return c.h.toLowerCase().indexOf(w) >= 0; }) ? 2 : 0; };
  var fam = function (c) { return /^Underwriting: Family history/.test(c.h) ? (relative ? 1 : -1) : 0; };
  return found.map(function (c, i) { return {c: c, k: named(c) + fam(c), i: i}; }).sort(function (a, b) { return b.k - a.k || a.i - b.i; }).map(function (o) { return o.c; });
}
/* Stage: is the question about a policy ALREADY IN FORCE (-> Customer Service Manual) or a case BEFORE it is in force
   (buying, proposal, pending, underwriting -> Field Underwriting Guide)? 'cs', 'nb', 'unclear' or '' (neither). */
var IO_CS_HINT = /\b(in ?force|inforced|existing polic\w*|current polic\w*|already (bought|have|has|issued|in ?force)|policy ?(holder|owner)|after (the )?policy|surrender\w*|policy loan|loan|lapse\w*|reinstat\w*|reviv\w*|nominee|trustee|assign\w*|ownership|change (of )?address|pay(ment)? method|payment frequency|frequency of payment|giro|easi ?pay|top.?up|switch\w* (of )?fund\w*|partial (withdraw\w*|surrender)|withdraw\w*|paid.?up|extended term|duplicate polic\w*|signature|free.?look|freelook|add (a )?rider|cancel\w* (the )?(rider|polic\w*)|policy servic\w*)\b|已生效|现有保单|已经买|已买了|退保|贷款|复效|断保|失效|受益人|更改|换基金|停缴|保单服务|polisi sedia ada|sudah beli|serah balik|pinjaman|luput|tukar penama|tukar pemilik/;
var IO_NB_HINT = /\b(before (buying|buy|purchas\w*|in ?force|issu\w*|submit\w*)|not (yet )?(in ?force|issued|approved)|pending|outstanding requirement\w*|proposal|new business|nb|underwrit\w*|medical (check\w*|exam\w*|requirement\w*|limit\w*)|non.?medical limit\w*|financial (limit\w*|requirement\w*|underwriting)|me|juvenile|bmi|prospect\w*|wants? to buy|plan(ning)? to buy|can (still )?buy|insurable|sum assured limit\w*|max(imum)? (sum assured|coverage)|coverage limit\w*|submit (a |the )?case)\b|投保|新单|核保|体检|还没生效|未生效|还没买|想买|准备买|cadangan|permohonan baru|nak beli|belum (berkuat ?kuasa|beli)/;
function ioStage(q, override, prevQ) {
  if (override === 'cs' || override === 'nb') return override;
  var cs = IO_CS_HINT.test(q), nb = IO_NB_HINT.test(q) || IO_UW_ASK.test(q);
  if (cs && nb) {
    if (/\b(before|pending|proposal|new business|not (yet )?(in ?force|issued))\b|未生效|还没|belum/.test(q)) return 'nb';
    if (/\b(in ?force|inforced|existing|already)\b|已生效|现有|已经买|sudah|sedia ada/.test(q)) return 'cs';
    return 'unclear';
  }
  if (cs) return 'cs'; if (nb) return 'nb';
  return prevQ ? ioStage(prevQ, '', '') : ''; // a short follow-up keeps the stage of the question before it
}
/* products / riders named in the question (by abbreviation, code or Chinese name in the entry's [tags]) */
function ioProdNamed(question, lib) {
  var q = ' ' + question.toLowerCase() + ' ' + ioTerms(question, lib.syn).join(' ') + ' ';
  return lib.prod.filter(function (c) {
    var m = /\[([^\]]*)\]/.exec(c.h); if (!m) return false;
    return m[1].split(',').some(function (t) { t = t.trim(); return t.length >= 3 && (/[\u3400-\u9fff]/.test(t) ? q.indexOf(t) >= 0 : ioHas(q, t)); });
  });
}
function ioAsk(q) {
  var question = String(q.question || '').trim();
  if (!question || question.length > 600) fail('invalid_request');
  var history = ioHistory(q.history), att = ioAttachments(q);
  // search with the new question first, then the earlier questions (and the start of an attached PDF), so short follow-ups still find the right documents
  var searchText = [question].concat(history.slice().reverse().map(function (t) { return t.q; })).concat(att.doc ? [att.doc.slice(0, 600)] : []).join(' ');
  var cat = /^(epartner|uw|cs|product)$/.test(String(q.cat || '')) ? String(q.cat) : ''; // the category the agent asked from
  var stage = ioStage(question.toLowerCase(), String(q.stage || (cat === 'cs' ? 'cs' : cat === 'uw' ? 'nb' : '')), history.length ? history[history.length - 1].q.toLowerCase() : '');
  if (stage === 'unclear') return {stage: 'unclear', sources: [], clarify: {question: 'Is this policy already in force?', why: 'The rules differ: a policy in force follows the Customer Service Manual, a case before in force follows the Field Underwriting Guide.',
    options: [{label: 'Already in force', stage: 'cs'}, {label: 'Not in force yet / client still buying', stage: 'nb'}]}}; // no AI call, no daily-limit use
  var kb = ioKbFor(cat, stage); if (kb) return ioAskKb(kb, question, history, att, stage, cat); // Underwriting / Customer service: Claude reads that whole knowledge base
  var lib = ioLibrary(); // only the library path needs it (about 13 MB)
  var found = ioSearch(searchText, lib, IO_SOURCES, question), uw = false;
  if (cat === 'epartner' && lib.ep && lib.ep.length) { // ePartner how-to: the step-by-step guides and ePartner pages first
    var epFound = ioSearch(searchText, {chunks: lib.ep, syn: lib.syn}, 5, question), eseen = {}, esize = 0;
    epFound.forEach(function (c) { eseen[c.h] = 1; });
    found = epFound.concat(found.filter(function (c) { return !eseen[c.h]; })).filter(function (c) { esize += c.x.length; return esize <= IO_MAX_CHARS; }).slice(0, IO_SOURCES);
  }
  if (stage === 'cs' && lib.cs && lib.cs.length) { // in force: Customer Service Manual entries first
    var csFound = ioSearch(searchText, {chunks: lib.cs, syn: lib.syn}, 5, question), cseen = {}, csize = 0;
    csFound.forEach(function (c) { cseen[c.h] = 1; });
    found = csFound.concat(found.filter(function (c) { return !cseen[c.h] && !/^Study Pack: Underwriting index/.test(c.s); })).filter(function (c) { csize += c.x.length; return csize <= IO_MAX_CHARS; }).slice(0, IO_SOURCES);
  }
  if (stage !== 'cs' && (stage === 'nb' || IO_UW_ASK.test(question.toLowerCase())) && lib.uw.length) { // before in force: underwriting entries first, then the rest
    var uwFound = ioUwRank(question, ioSearch(searchText, {chunks: stage === 'nb' && lib.nb ? lib.nb : lib.uw, syn: lib.syn}, 30, question), lib.syn).slice(0, 6), seen = {}, size = 0;
    uwFound.forEach(function (c) { seen[c.h] = 1; });
    found = uwFound.concat(found.filter(function (c) { return !seen[c.h]; })).filter(function (c) { size += c.x.length; return size <= IO_MAX_CHARS; }).slice(0, IO_SOURCES);
    uw = uwFound.length > 0 && (IO_UW_ASK.test(question.toLowerCase()) || /^Underwriting: /.test(uwFound[0].h)); // the health rule only for health questions
  }
  var prod = false, named = lib.prod && lib.prod.length ? ioProdNamed(searchText, lib) : [];
  if (cat === 'product' && !named.length && lib.pc && lib.pc.length) named = ioSearch(searchText, {chunks: lib.pc, syn: lib.syn}, 3, question); // Product details: the closest product entries
  if (named.length) { // a named product leads (its 2 best entries), then up to 4 underwriting entries
    var keep = uw ? found.filter(function (c) { return /^Study Pack: Underwriting index/.test(c.s); }) : [], pseen = {}, psize = 0;
    var front = named.slice(0, 2).concat(keep.slice(0, 4)); front.forEach(function (c) { pseen[c.h] = 1; });
    found = front.concat(found.filter(function (c) { return !pseen[c.h]; })).filter(function (c) { psize += c.x.length; return psize <= IO_MAX_CHARS; }).slice(0, IO_SOURCES);
    prod = true;
  }
  var r = askAI({prompt: ioPrompt(question, found, lib.catalog, history, att, uw, prod, stage, cat), images: att.images}, IO_MAX_IMAGES);
  return {text: r.text, truncated: r.truncated, stage: stage, cat: cat, sources: found.map(function (c) { return {s: c.s, h: c.h}; })};
}

/* ---------- No Need Ask IO: category knowledge bases answered by Claude ----------
   A question asked from the Underwriting category (stage before in force) or the Customer service category
   (stage in force) is answered by Claude with that category's whole knowledge base as the system prompt.
   The knowledge base block is prompt-cached (1 hour), so repeat questions read it at a fraction of the price.
   It is never sent for other categories. Answered by Claude when ANTHROPIC_API_KEY is set, otherwise by
   OpenAI (OPENAI_API_KEY, MODEL), which caches the repeated knowledge-base prefix automatically.
   Without the uploaded file the question goes to the normal library search instead. Questions are not stored. */
var IO_KB = {
  uw: {file: 'nnaio_kb_uw.md', stage: 'nb', title: 'Field Underwriting Guide V102026 (Oct 2026)', head: /^# No Need to Ask I\/O . Underwriting knowledge base/, cond: true},
  cs: {file: 'nnaio_kb_cs.md', stage: 'cs', title: 'Customer Service Manual (GE guides and FAQs)', head: /^# No Need to Ask I\/O . Customer service knowledge base/, pick: true}
};
/* Customer service is large (about 137k tokens), so it is not sent whole: Part 0 (rules, where to look, most-asked
   facts) always goes, plus only the topic sections ("## 2.4 ...") that a small first AI call picks from the topic list.
   If picking fails, keyword matching picks; if that finds nothing either, the whole knowledge base goes as before. */
var IO_KB_PICK_MAX = 4, IO_KB_PICK_CHARS = 90000;
function ioKbSplit(text) {
  var lines = text.split('\n'), head = [], secs = [], cur = null, part = null;
  lines.forEach(function (l) {
    var h1 = /^# (\d+)\. /.exec(l), h2 = /^## (\d+\.\d+) (.*)/.exec(l);
    if (h1) { part = {title: l, intro: []}; cur = null; return; }
    if (h2) { cur = {id: h2[1], h: h2[2], subs: [], lines: [l], part: part}; secs.push(cur); return; }
    if (cur) { cur.lines.push(l); var h3 = /^### (.*)/.exec(l); if (h3) cur.subs.push(h3[1].slice(0, 60)); }
    else if (part) part.intro.push(l);
    else head.push(l);
  });
  return {head: head.join('\n'), secs: secs};
}
function ioKbIndex(secs) {
  return secs.map(function (x) { return x.id + ' ' + x.h + (x.subs.length ? ' [' + x.subs.join('; ') + ']' : ''); }).join('\n');
}
function ioKbKeywordPick(secs, words) {
  var ws = (words.toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter(function (w) { return !/^(the|and|for|can|how|what|client|policy|want|wants|does|need|with|his|her|from|this|that|our|any|are|was|has|have|who|when|will|may)$/.test(w); });
  return secs.map(function (x) {
    var h = x.h.toLowerCase(), sub = x.subs.join(' ').toLowerCase(), sc = 0;
    ws.forEach(function (w) { if (h.indexOf(w) >= 0) sc += 5; if (sub.indexOf(w) >= 0) sc += 1; });
    return {id: x.id, sc: sc};
  }).filter(function (x) { return x.sc >= 5; }).sort(function (a, b) { return b.sc - a.sc; }).slice(0, 3).map(function (x) { return x.id; });
}
function ioKbPickAI(index, convo) {
  var key = prop('OPENAI_API_KEY'); if (!key) return null;
  var res = UrlFetchApp.fetch('https://api.openai.com/v1/responses', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: {Authorization: 'Bearer ' + key},
    payload: JSON.stringify({
      model: prop('MODEL') || 'gpt-6.1-terra', store: false, max_output_tokens: 2000, reasoning: {effort: 'low'},
      instructions: 'TOPIC LIST of a Great Eastern Life Malaysia customer service knowledge base (id, title, [sub-headings]):\n' + index +
        '\n\nPick the topics needed to answer the agent\'s latest question, using the earlier questions for context. The question may be in English, Chinese or Malay. Return up to ' + IO_KB_PICK_MAX + ' ids, most relevant first; include a related topic only if the answer likely needs it. Return an empty list if no topic fits.',
      text: {format: {type: 'json_schema', name: 'pick', strict: true, schema: {type: 'object', additionalProperties: false, required: ['ids'], properties: {ids: {type: 'array', items: {type: 'string'}}}}}},
      input: convo
    })
  });
  if (res.getResponseCode() !== 200) { console.error('kb pick status ' + res.getResponseCode()); return null; }
  var msg = JSON.parse(res.getContentText()), text = '';
  (msg.output || []).forEach(function (it) { if (it.type === 'message') (it.content || []).forEach(function (c) { if (c.type === 'output_text') text += c.text; }); });
  try { return JSON.parse(text).ids || []; } catch (e) { return null; }
}
/* Returns the text to send: Part 0 + the picked sections (each with its part heading), or the whole file. */
function ioKbSelect(kbText, question, history, att) {
  var sp = ioKbSplit(kbText); if (sp.secs.length < 5) return {text: kbText, picked: 'all'};
  var convo = history.map(function (t) { return 'Earlier question: ' + t.q; }).concat([(att.doc ? 'Attached PDF starts: ' + att.doc.slice(0, 1500) + '\n' : '') + 'Latest question: ' + question]).join('\n');
  var ids = null; try { ids = ioKbPickAI(ioKbIndex(sp.secs), convo); } catch (e) { console.error('kb pick ' + e); }
  var how = 'ai';
  if (!ids) { ids = ioKbKeywordPick(sp.secs, convo); how = 'keywords'; }
  var byId = {}; sp.secs.forEach(function (x) { byId[x.id] = x; });
  var chosen = [], size = 0, seen = {};
  ids.forEach(function (id) {
    var x = byId[String(id).trim()]; if (!x || seen[x.id] || chosen.length >= IO_KB_PICK_MAX) return;
    var t = x.lines.join('\n'); if (chosen.length && size + t.length > IO_KB_PICK_CHARS) return;
    seen[x.id] = 1; chosen.push(x); size += t.length;
  });
  if (!chosen.length) {
    if (how === 'ai' && !att.images.length) return {text: sp.head, picked: 'none (Part 0 only)'}; // nothing fits: Part 0 lists what is not covered
    return {text: kbText, picked: 'all'};
  }
  var parts = [], body = [];
  chosen.sort(function (a, b) { return sp.secs.indexOf(a) - sp.secs.indexOf(b); }).forEach(function (x) {
    if (x.part && parts.indexOf(x.part) < 0) { parts.push(x.part); body.push(x.part.title + '\n' + x.part.intro.join('\n')); }
    body.push(x.lines.join('\n'));
  });
  var note = '\n\n---\nONLY THESE TOPIC SECTIONS OF THE KNOWLEDGE BASE ARE INCLUDED BELOW (picked for this question: ' + chosen.map(function (x) { return x.id; }).join(', ') +
    '). Other topics exist (' + sp.secs.length + ' in all). If the question needs a topic that is not included, say which topic the agent should ask about instead of guessing.\n\n';
  return {text: sp.head + note + body.join('\n\n'), picked: how + ' ' + chosen.map(function (x) { return x.id; }).join(',')};
}
var IO_KB_SCHEMA = {type: 'object', additionalProperties: false,
  required: ['kind', 'question', 'options', 'title', 'answer', 'steps', 'notes', 'refs', 'confidence', 'condition'],
  properties: {
    kind: {type: 'string', enum: ['steps', 'info', 'not_covered', 'clarify']},
    question: {type: 'string'}, options: {type: 'array', items: {type: 'string'}},
    title: {type: 'string'}, answer: {type: 'string'},
    steps: {type: 'array', items: {type: 'object', additionalProperties: false, required: ['t', 'path'], properties: {t: {type: 'string'}, path: {type: 'array', items: {type: 'string'}}}}},
    notes: {type: 'array', items: {type: 'string'}},
    refs: {type: 'array', items: {type: 'string'}},
    confidence: {type: 'string', enum: ['high', 'medium', 'low']},
    condition: {type: 'object', additionalProperties: false, required: ['name', 'page', 'considerations', 'requirements', 'best', 'worst'],
      properties: {name: {type: 'string'}, page: {type: 'string'}, considerations: {type: 'array', items: {type: 'string'}},
        requirements: {type: 'array', items: {type: 'string'}}, best: {type: 'string'}, worst: {type: 'string'}}}
  }};
function ioKbFor(cat, stage) {
  var d = IO_KB[cat]; if (!d || stage !== d.stage || !(prop('ANTHROPIC_API_KEY') || prop('OPENAI_API_KEY'))) return null;
  var text = ioReadMany([d.file])[0]; if (!text) return null;
  return {def: d, text: text};
}
function ioKbRules(def) {
  return [
    'You are "No Need Ask IO", answering questions from Great Eastern Life Malaysia agents of the REDEFINE agency. The knowledge base above (' + def.title + ') is your ONLY source.',
    'Follow its "Part 0" rules exactly: answer from the knowledge base only, never from memory or general knowledge; quote the page number or document name and date for every rule, figure, form or requirement; and when the knowledge base does not cover something, say so plainly (kind "not_covered") and point to where Part 0 says the answer lives. Never guess figures, outcomes, loadings, premiums, fees or processing times.',
    'Ask first if unsure: if the answer depends on a missing fact (age, product family, policy type, which transaction), either give the general rule and ask for the fact in "notes", or, if no useful answer is possible, set kind "clarify" with ONE short question in "question" and 2-4 likely replies in "options" (then leave steps empty). If the conversation shows you already asked, answer now and state the assumption.',
    'Reply in the language the agent used (English, Chinese or Malay). Keep product names, form names and codes in English as written.',
    'Never repeat client personal data (names, IC, addresses, phone, policy or account numbers) from attachments or the question; say "the client" or "this policy". Read attached photos or PDF text only for the details of this case.',
    def.cond ? 'MEDICAL CONDITION QUESTIONS ("can a client with <illness or condition> buy insurance?", "what happens if he applies with ...?"): answer from that condition\'s table in Part 5 (Medical impairments) and fill "condition" from it: "name" = the condition as the guide names it (English and Chinese), "page" = e.g. "FUG p.56", "considerations" = the UNDERWRITING CONSIDERATIONS ("Underwriter looks at") items, "requirements" = the UNDERWRITING REQUIREMENTS items, "best" = the Best case and "worst" = the Worst case, each copied faithfully without changing the meaning (you may translate them into the agent\'s language, keeping codes like ME, MAR, GE6, Life/TPD/DD/H&S in English). Then "answer" = 1-2 sentences: whether the client can apply, the best case and the worst case; "steps" = [] (the requirements are already in "condition"); "notes" = the facts to collect from the client (TOADS: treatment, onset, age, diagnosis, severity, date of last episode, current status) and "final decision is by underwriting". If the condition is in the "postponed upfront" or "declined upfront" quick rules, say that in "answer". If the guide has no table for the condition, use kind "not_covered" and leave "condition" empty. For every other question leave "condition" empty: name "", page "", empty lists, best "", worst "".' : 'Always leave "condition" empty: name "", page "", empty lists, best "", worst "".',
    'Fill the JSON: "title" short title; "answer" the direct answer in 1-3 sentences; "steps" = what to prepare or do, one item each (each {"t": text, "path": ePartner menu path as a list if the knowledge base gives one, else []}); "notes" = watch-outs, conditions, the missing facts you need, and for any outcome question "final decision is by underwriting" or by Customer Service; "refs" = the page numbers or document names and dates you used, e.g. "FUG p.13" or "Guide: Policy Loan, 3 Mar"; "confidence" high only when the knowledge base states it directly. For "clarify" fill "question" and "options"; otherwise leave "question" empty and "options" [].'
  ].join('\n');
}
function ioAskKb(kb, question, history, att, stage, cat) {
  var messages = [];
  history.forEach(function (t) { messages.push({role: 'user', content: t.q}); messages.push({role: 'assistant', content: t.a || '(I showed a step-by-step guide.)'}); });
  var last = att.images.map(function (b64) { return {type: 'image', source: {type: 'base64', media_type: 'image/jpeg', data: b64}}; });
  last.push({type: 'text', text: (att.doc ? 'ATTACHED PDF TEXT (from the agent, not a GE source):\n' + att.doc + '\n\n' : '') + 'AGENT QUESTION: ' + question});
  messages.push({role: 'user', content: last});
  if (kb.def.pick) { var sel = ioKbSelect(kb.text, question, history, att); console.log('kb pick ' + sel.picked + ' chars ' + sel.text.length); kb = {def: kb.def, text: sel.text}; }
  var r = prop('ANTHROPIC_API_KEY') ? askClaude(kb.text, ioKbRules(kb.def), messages) : askOpenAIKb(kb.text, ioKbRules(kb.def), history, att, question), a;
  try { a = JSON.parse(r.text); } catch (e) { fail('empty_completion'); }
  var refs = (a.refs || []).map(function (x) { return String(x).slice(0, 160); }).slice(0, 12);
  if (!a.condition || !a.condition.name) delete a.condition;
  a.sources = refs.map(function (x, i) { return i + 1; }); a.guide = null; a.stage = stage === 'cs' ? 'in_force' : 'before_in_force'; delete a.refs;
  return {text: JSON.stringify(a), truncated: r.truncated, stage: stage, cat: cat, kb: true, sources: refs.map(function (x) { return {s: kb.def.title, h: x}; })};
}
/* OpenAI Responses API with the knowledge base first in the instructions, so the repeated prefix is cached by OpenAI. */
function askOpenAIKb(kbText, rules, history, att, question) {
  var key = prop('OPENAI_API_KEY'); if (!key) fail('no_api_key');
  underDailyLimit();
  var input = [];
  history.forEach(function (t) { input.push({role: 'user', content: t.q}); input.push({role: 'assistant', content: t.a || '(I showed a step-by-step guide.)'}); });
  var last = [{type: 'input_text', text: (att.doc ? 'ATTACHED PDF TEXT (from the agent, not a GE source):\n' + att.doc + '\n\n' : '') + 'AGENT QUESTION: ' + question}];
  att.images.forEach(function (b64) { last.push({type: 'input_image', image_url: 'data:image/jpeg;base64,' + b64, detail: 'high'}); });
  input.push({role: 'user', content: last});
  var res = UrlFetchApp.fetch('https://api.openai.com/v1/responses', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: {Authorization: 'Bearer ' + key},
    payload: JSON.stringify({
      model: prop('MODEL') || 'gpt-6.1-terra',
      store: false,
      max_output_tokens: 16000,
      reasoning: {effort: 'medium'},
      instructions: kbText + '\n\n---\n\n' + rules,
      text: {format: {type: 'json_schema', name: 'io_answer', schema: IO_KB_SCHEMA, strict: true}},
      input: input
    })
  });
  var status = res.getResponseCode(), body = res.getContentText();
  if (status === 401) fail('bad_api_key');
  if (status === 404 || status === 403) fail('bad_model');
  if (status === 429) fail(/insufficient_quota/.test(body) ? 'no_credit' : 'rate_limited');
  if (status === 413) fail('prompt_too_large');
  if (status !== 200) { console.error('openai kb status ' + status + ' ' + body.slice(0, 300)); fail('upstream_error'); }
  var msg = JSON.parse(body), text = '';
  (msg.output || []).forEach(function (item) {
    if (item.type !== 'message') return;
    (item.content || []).forEach(function (c) { if (c.type === 'refusal') fail('refused'); if (c.type === 'output_text') text += c.text; });
  });
  if (msg.incomplete_details && msg.incomplete_details.reason === 'content_filter') fail('refused');
  console.log('openai kb usage ' + JSON.stringify(msg.usage || {})); // input_tokens_details.cached_tokens > 0 = the knowledge base came from the cache
  if (!text) fail('empty_completion');
  return {text: text, truncated: msg.status === 'incomplete'};
}
/* Claude Messages API (raw HTTP: Apps Script has no SDK). The first system block (the knowledge base) is cached. */
function askClaude(kbText, rules, messages) {
  var key = prop('ANTHROPIC_API_KEY'); if (!key) fail('no_api_key');
  underDailyLimit();
  var res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: {'x-api-key': key, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'server-side-fallback-2026-07-01'},
    payload: JSON.stringify({
      model: prop('CLAUDE_MODEL') || 'claude-opus-5-5',
      max_tokens: 16000,
      thinking: {type: 'adaptive'},
      output_config: {effort: 'medium', format: {type: 'json_schema', schema: IO_KB_SCHEMA}},
      fallbacks: 'default', // if the model declines, the API retries on a fallback model
      system: [{type: 'text', text: kbText, cache_control: {type: 'ephemeral', ttl: '1h'}}, {type: 'text', text: rules}],
      messages: messages
    })
  });
  var status = res.getResponseCode(), body = res.getContentText();
  if (status === 401) fail('bad_api_key');
  if (status === 404 || status === 403) fail('bad_model');
  if (status === 429) fail('rate_limited');
  if (status === 413) fail('prompt_too_large');
  if (status === 400 && /credit balance/i.test(body)) fail('no_credit');
  if (status !== 200) { console.error('claude status ' + status + ' ' + body.slice(0, 300)); fail('upstream_error'); }
  var msg = JSON.parse(body), text = '';
  if (msg.stop_reason === 'refusal') fail('refused');
  (msg.content || []).forEach(function (c) { if (c.type === 'text') text += c.text; });
  console.log('claude usage ' + JSON.stringify(msg.usage || {})); // cache_read_input_tokens > 0 = the knowledge base came from the cache
  if (!text) fail('empty_completion');
  return {text: text, truncated: msg.stop_reason === 'max_tokens'};
}

/* Run once from the editor to approve Drive and external-request access. */
function setup() { folder(); UrlFetchApp.fetch('https://api.openai.com/v1/models', {muteHttpExceptions: true}); console.log('Ready'); }
