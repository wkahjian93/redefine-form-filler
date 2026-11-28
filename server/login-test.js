// Tests the REDEFINE Login part of the team server: runs the REAL server/Code.gs in memory with Google's
// services faked. Run: node server/login-test.js   (nothing leaves this PC)
const fs = require('fs'), path = require('path'), vm = require('vm'), crypto = require('crypto'), assert = require('assert/strict');

const props = {TEAM_CODE: 'test-team-code', OWNER_CODE: 'test-owner-code', LOGIN_API: 'https://login.test', LOGIN_KEY: 'k'.repeat(64)};
let cache = {}, listMode = 'ok', listCalls = 0;
const agents = {L1: {id: 'L1', name: 'NUR AINA BINTI ALI', phone: '60161112222', email: 'aina@x.com', status: 'active'}, L2: {id: 'L2', name: 'Already Typed Name', phone: '60162223333', email: 'typed@x.com', status: 'active'},
  L9: {id: 'L9', name: 'WONG KAH JIAN', phone: '60194783328', email: 'Boss@X.com', status: 'active'}};
const tokens = {'tok-1': 'L1', 'tok-2': 'L2', 'tok-boss': 'L9'};
const resp = (code, obj) => ({getResponseCode: () => code, getContentText: () => JSON.stringify(obj)});
const ctx = {
  PropertiesService: {getScriptProperties: () => ({getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = String(v); }, deleteProperty: k => { delete props[k]; }})},
  CacheService: {getScriptCache: () => ({get: k => (k in cache ? cache[k] : null), put: (k, v) => { cache[k] = String(v); }})},
  LockService: {getScriptLock: () => ({waitLock: () => {}, releaseLock: () => {}})},
  Utilities: {sleep: () => {}, formatDate: d => d.toISOString().slice(0, 10), getUuid: () => crypto.randomUUID(),
    DigestAlgorithm: {SHA_256: 'sha256'}, Charset: {UTF_8: 'utf8'},
    computeDigest: (alg, t) => [...crypto.createHash('sha256').update(t, 'utf8').digest()].map(b => (b > 127 ? b - 256 : b))},
  ContentService: {MimeType: {JSON: 'json'}, createTextOutput: t => ({setMimeType: () => ({text: t})})},
  UrlFetchApp: {fetch: (url, o) => {
    if (url === 'https://login.test/api/check') { const id = tokens[JSON.parse(o.payload).token]; const a = agents[id]; return a && a.status === 'active' ? resp(200, {ok: true, agent: {id: a.id, name: a.name, phone: a.phone, email: a.email}}) : resp(401, {ok: false, error: 'signed_out'}); }
    if (url === 'https://login.test/svc/agents') {
      listCalls++;
      if (o.headers['x-service-key'] !== props.LOGIN_KEY) return resp(403, {ok: false});
      if (listMode === 'down') throw new Error('unreachable');
      if (listMode === '500') return resp(500, {ok: false});
      return resp(200, {ok: true, agents: Object.values(agents).map(a => ({id: a.id, name: a.name, phone: a.phone, status: a.status}))});
    }
    throw new Error('unexpected fetch ' + url);
  }},
  console: {log() {}, warn() {}, error() {}}
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'Code.gs'), 'utf8'), ctx);
const call = q => JSON.parse(ctx.doPost({postData: {contents: JSON.stringify(q)}}).text);
const fails = () => +(cache.fails || 0);
let n = 0; const ok = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };

ok('old team code and owner code still work (phones signed in the old way stay signed in)', () => {
  assert.equal(call({op: 'login', code: 'test-team-code', name: 'X'}).owner, false);
  assert.equal(call({op: 'login', code: 'test-owner-code', name: 'X'}).owner, true);
});
let s1;
ok('REDEFINE Login sign-in gives a team-server session with the login name (ALL CAPS tidied)', () => {
  assert.equal(call({op: 'rlsignin', rltoken: 'nope'}).error, 'login_failed');
  s1 = call({op: 'rlsignin', rltoken: 'tok-1'});
  assert.match(s1.code, /^rs1\.[A-Za-z0-9]{40}$/); assert.equal(s1.name, 'Nur Aina Binti Ali'); assert.equal(s1.owner, false);
  assert.equal(call({op: 'rlsignin', rltoken: 'tok-2'}).name, 'Already Typed Name');
});
ok('only a hash of the session is kept on the server, with name + login id only', () => {
  const keys = Object.keys(props).filter(k => k.startsWith('rs_'));
  assert.equal(keys.length, 2);
  assert.ok(!JSON.stringify(props).includes(s1.code), 'the session itself is never stored');
  assert.deepEqual(Object.keys(JSON.parse(props[keys[0]])).sort(), ['a', 'e', 'n', 't']);
});
ok('the session works and the name cannot be faked by the phone', () => {
  const r = call({op: 'login', code: s1.code, name: 'Somebody Else'});
  assert.equal(r.owner, false); assert.equal(r.name, 'Nur Aina Binti Ali');
});
ok('the agent list is read once and cached (10 minutes)', () => {
  const before = listCalls; call({op: 'login', code: s1.code}); call({op: 'login', code: s1.code});
  assert.equal(listCalls, before);
});
ok('terminated at REDEFINE Login: refused (after the cache refreshes), and it does not count as a wrong try', () => {
  agents.L1.status = 'archived'; cache = {};
  for (let i = 0; i < 25; i++) assert.equal(call({op: 'ver', code: s1.code}).error, 'unauthorized');
  assert.equal(fails(), 0, 'no team lock-out from a terminated phone retrying');
  assert.equal(call({op: 'login', code: 'test-team-code'}).owner, false, 'everyone else still works');
});
ok('restored at REDEFINE Login: the same session works again', () => {
  agents.L1.status = 'active'; cache = {};
  assert.equal(call({op: 'login', code: s1.code}).name, 'Nur Aina Binti Ali');
});
ok('deleted at REDEFINE Login (missing from the list): refused', () => {
  const keep = agents.L1; delete agents.L1; cache = {};
  assert.equal(call({op: 'login', code: s1.code}).error, 'unauthorized');
  agents.L1 = keep; cache = {};
});
ok('login service unreachable or erroring: nobody is refused', () => {
  listMode = 'down'; cache = {}; assert.equal(call({op: 'login', code: s1.code}).owner, false);
  listMode = '500'; cache = {}; assert.equal(call({op: 'login', code: s1.code}).owner, false);
  listMode = 'ok'; cache = {};
});
ok('made-up or malformed sessions are refused without counting as wrong tries', () => {
  assert.equal(call({op: 'login', code: 'rs1.' + 'a'.repeat(40)}).error, 'unauthorized');
  assert.equal(call({op: 'login', code: 'rs1.short'}).error, 'unauthorized');
  assert.equal(fails(), 0);
});
ok('sign out removes the session on the server', () => {
  assert.equal(call({op: 'signout', code: s1.code}).ok, true);
  assert.equal(call({op: 'login', code: s1.code}).error, 'unauthorized');
});
ok('wrong team codes still count and lock after 20 (old protection unchanged)', () => {
  cache = {};
  for (let i = 0; i < 20; i++) call({op: 'login', code: 'guess' + i});
  assert.equal(call({op: 'login', code: 'test-team-code'}).error, 'locked');
  cache = {};
});
ok('a session cannot do owner-only things', () => {
  const s2 = call({op: 'rlsignin', rltoken: 'tok-2'});
  assert.equal(call({op: 'tallyget', code: s2.code}).error, 'not_allowed');
  assert.equal(call({op: 'kbput', code: s2.code, text: 'x'}).error, 'not_allowed');
});
ok('the owner signs in with REDEFINE Login and gets owner powers (OWNER_EMAIL), no owner code needed', () => {
  cache = {};
  const before = call({op: 'rlsignin', rltoken: 'tok-boss'});
  assert.equal(before.owner, false, 'without OWNER_EMAIL the owner is a normal agent');
  props.OWNER_EMAIL = 'boss@x.com';
  const b = call({op: 'rlsignin', rltoken: 'tok-boss'});
  assert.equal(b.owner, true);
  assert.equal(call({op: 'login', code: b.code}).owner, true);
  assert.equal(call({op: 'login', code: before.code}).owner, true, 'an earlier session of the owner also counts once OWNER_EMAIL is set');
  assert.notEqual(call({op: 'tallyget', code: b.code}).error, 'not_allowed', 'owner-only actions allowed');
  const s2 = call({op: 'rlsignin', rltoken: 'tok-2'});
  assert.equal(s2.owner, false);
  assert.equal(call({op: 'tallyget', code: s2.code}).error, 'not_allowed', 'everyone else stays a normal agent');
  delete props.OWNER_EMAIL;
});
console.log('\n' + n + ' team-server login checks passed');
