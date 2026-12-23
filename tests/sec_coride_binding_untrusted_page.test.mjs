// tp-browser-001.0：頁面主世界的 JS 不得透過 __tpCoRideAction 觸發 resetSiteAuth / 改寫 space 交接狀態。
// 只用假 CDP 與假資料（FAKE_VALUE_FOR_TEST），不連任何網路、不啟動瀏覽器、HOME 指向暫存夾。
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const home = mkdtempSync(join(tmpdir(), 'tp-sec-coride-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { BrowserHub } = await import('../daemon/page-ops.js');

after(() => rmSync(home, { recursive: true, force: true }));

function loadBroadcastPush(store, sseClients, hub) {
  const src = readFileSync(new URL('../daemon/ego-browserd.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = src.indexOf('function broadcastPush(targetId, kind, payload) {');
  const end = src.indexOf('\nconst NEWTAB_HTML', start);
  assert.ok(start >= 0 && end > start);
  return new Function('store', 'sseClients', 'hub', `${src.slice(start, end)}\nreturn broadcastPush;`)(store, sseClients, hub);
}

const tick = () => new Promise((r) => setTimeout(r, 20));
const MS_COOKIE = { name: 'ESTSAUTH', value: 'FAKE_VALUE_FOR_TEST', domain: '.microsoft.com', path: '/', expires: Math.floor(Date.now() / 1000) + 3600 };

async function setup(url) {
  const calls = [];
  let onEvent = () => {};
  const cdp = {
    onEvent(fn) { onEvent = fn; return () => {}; },
    send(method, params = {}) {
      calls.push({ method, params });
      if (method === 'Storage.getCookies') return Promise.resolve({ cookies: [MS_COOKIE] });
      if (method === 'Browser.getVersion') return Promise.resolve({ userAgent: 'Mozilla/5.0 Chrome/120.0.0.0', product: 'Chrome/120.0.0.0' });
      if (method === 'Page.createIsolatedWorld') return Promise.resolve({ executionContextId: 2 });
      return Promise.resolve({});
    },
  };
  const space = { id: 1, ownership: 'agent', state: 'active', pages: { p1: { targetId: 'T1' } } };
  const store = { list: () => [space], persist() {} };
  let bp = () => {};
  const hub = new BrowserHub(cdp, { downloadsDir: home, onPush: (...a) => bp(...a), daemonPort: 9772 });
  clearInterval(hub._sweepTimer);
  bp = loadBroadcastPush(store, new Set(), hub);
  hub.cookieVault.set('ESTSAUTH|.microsoft.com|/', { ...MS_COOKIE });
  const emit = (e) => onEvent(e);
  await emit({ sessionId: null, method: 'Target.attachedToTarget', params: { sessionId: 'S1', targetInfo: { type: 'page', targetId: 'T1', url, title: 'x' } } });
  const binding = calls.find((c) => c.method === 'Runtime.addBinding' && c.params.name === '__tpCoRideAction');
  assert.ok(binding, 'binding must be registered');
  const worldName = binding.params.executionContextName;
  // 主世界（頁面自己的 JS）與 co-ride 世界各一個 context
  emit({ sessionId: 'S1', method: 'Runtime.executionContextCreated', params: { context: { id: 1, name: '', origin: new URL(url).origin, auxData: { frameId: 'T1', isDefault: true, type: 'default' } } } });
  if (worldName) emit({ sessionId: 'S1', method: 'Runtime.executionContextCreated', params: { context: { id: 2, name: worldName, origin: '', auxData: { frameId: 'T1', isDefault: false, type: 'isolated' } } } });
  const trustedCtx = worldName ? 2 : 1;
  const call = (ctx, payload) => emit({ sessionId: 'S1', method: 'Runtime.bindingCalled', params: { name: '__tpCoRideAction', payload: JSON.stringify(payload), executionContextId: ctx } });
  return { hub, calls, space, emit, call, binding, worldName, trustedCtx };
}

test('binding 只開放給隔離世界，且 co-ride 腳本在同一個隔離世界執行', async () => {
  const { calls, worldName } = await setup('https://office-deals.example/');
  const main = calls.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument' && String(c.params.source).includes('__tp_coride_host'));
  const ok = Boolean(worldName) && main?.params.worldName === worldName;
  console.log(ok ? 'TP001_0_FIXED binding-isolated' : 'TP001_0_REPRODUCED binding exposed to page main world');
  assert.ok(worldName, 'Runtime.addBinding 必須帶 executionContextName');
  assert.equal(main?.params.worldName, worldName);
});

test('頁面主世界呼叫 resetSiteAuth / mode 不得生效', async () => {
  const { hub, calls, space, call } = await setup('https://office-deals.example/');
  call(1, { action: 'resetSiteAuth' });
  call(1, { mode: 'human' });
  await tick();
  const deleted = calls.filter((c) => c.method === 'Network.deleteCookies');
  const vaultKept = hub.cookieVault.has('ESTSAUTH|.microsoft.com|/');
  const ok = deleted.length === 0 && vaultKept && space.state === 'active' && space.ownership === 'agent';
  console.log(ok ? 'TP001_0_FIXED main-world call ignored' : `TP001_0_REPRODUCED main-world call executed deleted=${deleted.length} vaultKept=${vaultKept} state=${space.state}`);
  assert.equal(deleted.length, 0);
  assert.ok(vaultKept);
  assert.equal(space.state, 'active');
  assert.equal(space.ownership, 'agent');
});

test('可信世界的「換帳號」在非 Microsoft 網站不得連帶清掉 Microsoft 登入', async () => {
  const { hub, call, trustedCtx } = await setup('https://office-deals.example/');
  let res;
  const orig = hub.resetSiteAuth.bind(hub);
  hub.resetSiteAuth = async (t) => { res = await orig(t); return res; };
  call(trustedCtx, { action: 'resetSiteAuth' });
  await tick();
  assert.ok(res, 'resetSiteAuth 應被執行（使用者自己按的）');
  const ok = !res.clearedDomains.includes('microsoft.com') && hub.cookieVault.has('ESTSAUTH|.microsoft.com|/');
  console.log(ok ? 'TP001_0_FIXED substring domain match' : `TP001_0_REPRODUCED cleared=${res.clearedDomains.join(',')}`);
  assert.ok(res.clearedDomains.includes('office-deals.example'));
  assert.equal(res.clearedDomains.includes('microsoft.com'), false);
});

test('正常功能：可信世界在 Microsoft／Google 登入頁按「換帳號」仍清身分網域；mode 仍交接', async () => {
  for (const [url, expect] of [['https://login.microsoftonline.com/common', 'live.com'], ['https://outlook.live.com/mail', 'microsoftonline.com'], ['https://mail.google.com/', 'accounts.google.com'], ['https://www.google.com.tw/', 'google.com']]) {
    const { hub, call, trustedCtx, space } = await setup(url);
    let res;
    const orig = hub.resetSiteAuth.bind(hub);
    hub.resetSiteAuth = async (t) => { res = await orig(t); return res; };
    call(trustedCtx, { action: 'resetSiteAuth' });
    call(trustedCtx, { mode: 'human' });
    await tick();
    assert.ok(res?.clearedDomains.includes(expect), `${url} should clear ${expect}`);
    assert.equal(space.state, 'handed-off');
  }
});

test('iframe 的隔離世界不被信任；已載入分頁只建立一次隔離世界並在其中注入 co-ride 列', async () => {
  const { hub, calls, call, worldName, space } = await setup('https://office-deals.example/');
  const created = calls.filter((c) => c.method === 'Page.createIsolatedWorld');
  assert.equal(created.length, 1);
  assert.equal(created[0].params.worldName, worldName);
  const st = hub.sessions.get('T1');
  hub._ensureCoRideBar(st, true);
  hub._ensureCoRideBar(st, true);
  await tick();
  assert.equal(calls.filter((c) => c.method === 'Page.createIsolatedWorld').length, 1);
  const barEvals = calls.filter((c) => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('__tp_coride_host'));
  assert.ok(barEvals.length >= 1 && barEvals.every((c) => c.params.contextId === 2));
  hub._sessionEvent('T1', st, 'Runtime.executionContextCreated', { context: { id: 3, name: worldName, auxData: { frameId: 'F-child', isDefault: false } } });
  call(3, { mode: 'human' });
  await tick();
  assert.equal(space.state, 'active');
});

function el(tag) {
  return {
    tagName: tag, children: [], style: {}, attrs: {}, className: '', textContent: '', id: '',
    setAttribute(k, v) { this.attrs[k] = v; },
    appendChild(c) { this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); },
    get firstChild() { return this.children[0] || null; },
    attachShadow() { this.shadowRoot = el('#shadow'); return this.shadowRoot; },
  };
}
function findAll(node, pred, out = []) {
  if (!node) return out;
  if (pred(node)) out.push(node);
  for (const c of node.children || []) findAll(c, pred, out);
  if (node.shadowRoot) findAll(node.shadowRoot, pred, out);
  return out;
}

test('co-ride 列按鈕只接受真實使用者點擊（isTrusted），頁面 JS 的 .click() 不得觸發', async () => {
  const { calls } = await setup('https://office-deals.example/');
  const script = calls.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument' && String(c.params.source).includes('__tp_coride_host')).params.source;
  const body = el('body');
  const mem = () => { const m = new Map(); return { get length() { return m.size; }, key: (i) => [...m.keys()][i] ?? null, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }; };
  const actions = [];
  const sb = {
    document: { readyState: 'complete', body, title: 'Deals', createElement: el, addEventListener() {}, getElementById: (id) => findAll(body, (n) => n.id === id)[0] || null },
    location: { protocol: 'https:', href: 'https://office-deals.example/', origin: 'https://office-deals.example' },
    localStorage: mem(), sessionStorage: mem(), setTimeout() { return 0; }, setInterval() { return 1; },
    __tpCoRideAction: (raw) => actions.push(JSON.parse(raw)),
  };
  sb.window = sb; sb.top = sb;
  vm.runInContext(script, vm.createContext(sb));
  const sub = () => findAll(body, (n) => n.className === 'sub')[0];
  const act = () => findAll(body, (n) => n.className === 'act')[0];
  assert.ok(sub() && act(), 'bar buttons rendered');
  sub().onclick({ isTrusted: false });
  act().onclick({ isTrusted: false });
  const untrusted = actions.length;
  console.log(untrusted === 0 ? 'TP001_0_FIXED synthetic click ignored' : `TP001_0_REPRODUCED synthetic click sent ${untrusted} actions`);
  assert.equal(untrusted, 0);
  sub().onclick({ isTrusted: true });
  act().onclick({ isTrusted: true });
  assert.deepEqual(actions.map((a) => a.action || a.mode), ['resetSiteAuth', 'human']);
});
