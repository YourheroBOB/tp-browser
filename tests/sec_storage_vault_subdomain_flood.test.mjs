// tp-browser-001.1 / 002.1 第二輪：惡意網站用萬用子網域讓分頁真的導航超過 64 個 https origin，
// 每個 origin 都合法 syncStorage 一次，不得因此淘汰其他網站（real-bank）的 storage。
// 只用假 CDP 與假資料，不連網路、HOME 指向暫存夾。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const home = mkdtempSync(join(tmpdir(), 'tp-sec-flood-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { BrowserHub } = await import('../daemon/page-ops.js');

after(() => rmSync(home, { recursive: true, force: true }));

async function setup() {
  const calls = [];
  let onEvent = () => {};
  const cdp = {
    onEvent(fn) { onEvent = fn; return () => {}; },
    send(method, params = {}) {
      calls.push({ method, params });
      if (method === 'Storage.getCookies') return Promise.resolve({ cookies: [] });
      if (method === 'Browser.getVersion') return Promise.resolve({ userAgent: 'Mozilla/5.0 Chrome/120.0.0.0', product: 'Chrome/120.0.0.0' });
      if (method === 'Page.createIsolatedWorld') return Promise.resolve({ executionContextId: 2 });
      return Promise.resolve({});
    },
  };
  const hub = new BrowserHub(cdp, { downloadsDir: home, onPush() {}, daemonPort: 9772 });
  clearInterval(hub._sweepTimer);
  hub.storageVault = {};
  const emit = (e) => onEvent(e);
  await emit({ sessionId: null, method: 'Target.attachedToTarget', params: { sessionId: 'S1', targetInfo: { type: 'page', targetId: 'T1', url: 'about:blank', title: 'x' } } });
  const worldName = calls.find((c) => c.method === 'Runtime.addBinding')?.params.executionContextName;
  let nextCtx = 10;
  // 走真實導航路徑：主框架 frameNavigated 更新 st.url，新文件建立新的隔離世界 context，再由該 context 回報 storage。
  const visit = (url, ls) => {
    emit({ sessionId: 'S1', method: 'Runtime.executionContextsCleared', params: {} });
    emit({ sessionId: 'S1', method: 'Page.frameNavigated', params: { frame: { id: 'T1', url } } });
    const ctx = nextCtx++;
    emit({ sessionId: 'S1', method: 'Runtime.executionContextCreated', params: { context: { id: ctx, name: worldName, auxData: { frameId: 'T1', isDefault: false } } } });
    emit({ sessionId: 'S1', method: 'Runtime.bindingCalled', params: { name: '__tpCoRideAction', executionContextId: ctx, payload: JSON.stringify({ action: 'syncStorage', origin: new URL(url).origin, ls, ss: [] }) } });
  };
  return { hub, visit };
}

const OLD = '2000-01-01T00:00:00.000Z';
const seed = (hub, origin) => { hub.storageVault[origin] = { updatedAt: OLD, ls: [['k', 'FAKE_VALUE_FOR_TEST']], ss: [] }; };

test('70 個子網域實際導航灌滿後，real-bank 的 storage 仍在', async () => {
  const { hub, visit } = await setup();
  seed(hub, 'https://real-bank.example');
  for (let i = 0; i < 70; i++) visit(`https://s${i}.flood.test/p`, [['i', String(i)]]);
  const kept = Boolean(hub.storageVault['https://real-bank.example']);
  const floodCount = Object.keys(hub.storageVault).filter((o) => o.endsWith('.flood.test')).length;
  console.log(kept ? `TP001_1_R2_FIXED real-bank kept, flood entries=${floodCount}` : `TP001_1_R2_REPRODUCED real-bank evicted, flood entries=${floodCount}`);
  assert.ok(kept);
  assert.ok(floodCount < 64, `單一網站不得佔滿 vault（目前 ${floodCount}）`);
});

test('多層公共後綴（com.tw）底下灌子網域，不得擠掉同後綴的其他網站', async () => {
  const { hub, visit } = await setup();
  seed(hub, 'https://www.realbank.com.tw');
  for (let i = 0; i < 70; i++) visit(`https://s${i}.flood.com.tw/p`, [['i', String(i)]]);
  assert.ok(hub.storageVault['https://www.realbank.com.tw']);
});

test('同站灌爆時淘汰的是該站自己最舊的子網域，最新造訪的保留', async () => {
  const { hub, visit } = await setup();
  for (let i = 0; i < 70; i++) visit(`https://s${i}.flood.test/p`, [['i', String(i)]]);
  assert.ok(hub.storageVault['https://s69.flood.test']);
  assert.equal(hub.storageVault['https://s0.flood.test'], undefined);
});

test('正常功能：同一網站的少量子網域都會保存', async () => {
  const { hub, visit } = await setup();
  for (const sub of ['mail', 'drive', 'docs', 'calendar']) visit(`https://${sub}.example.test/`, [['lang', 'zh-TW']]);
  for (const sub of ['mail', 'drive', 'docs', 'calendar']) assert.deepEqual(hub.storageVault[`https://${sub}.example.test`]?.ls, [['lang', 'zh-TW']]);
});

test('正常功能：真的造訪超過 64 個不同網站時，總量上限仍有效（淘汰最舊的）', async () => {
  const { hub, visit } = await setup();
  seed(hub, 'https://oldest.example');
  for (let i = 0; i < 70; i++) visit(`https://site${i}.example${i}.test/`, [['i', String(i)]]);
  assert.ok(Object.keys(hub.storageVault).length <= 64);
  assert.equal(hub.storageVault['https://oldest.example'], undefined);
  assert.ok(hub.storageVault['https://site69.example69.test']);
});

for (const [name, url] of [['IPv4', (i) => `https://203.0.113.${i + 1}/p`], ['IPv6', (i) => `https://[2001:db8::${(i + 1).toString(16)}]/p`]]) {
  test(`70 個公網 ${name} 位址灌滿後，real-bank 與內網服務的 storage 仍在`, async () => {
    const { hub, visit } = await setup();
    seed(hub, 'https://real-bank.example');
    seed(hub, 'https://192.168.1.10');
    for (let i = 0; i < 70; i++) visit(url(i), [['i', String(i)]]);
    assert.ok(hub.storageVault['https://real-bank.example']);
    assert.ok(hub.storageVault['https://192.168.1.10']);
  });
}
