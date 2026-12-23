// tp-browser-001.1 / 002.1：syncStorage 的 origin 不得由頁面自報；只能寫入發送分頁實際所在的 origin。
// 只用假 CDP 與假資料，不連網路、HOME 指向暫存夾。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const home = mkdtempSync(join(tmpdir(), 'tp-sec-storage-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { BrowserHub } = await import('../daemon/page-ops.js');

after(() => rmSync(home, { recursive: true, force: true }));

async function setup(url) {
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
  await emit({ sessionId: null, method: 'Target.attachedToTarget', params: { sessionId: 'S1', targetInfo: { type: 'page', targetId: 'T1', url, title: 'x' } } });
  const worldName = calls.find((c) => c.method === 'Runtime.addBinding')?.params.executionContextName;
  emit({ sessionId: 'S1', method: 'Runtime.executionContextCreated', params: { context: { id: 1, name: '', auxData: { frameId: 'T1', isDefault: true } } } });
  if (worldName) emit({ sessionId: 'S1', method: 'Runtime.executionContextCreated', params: { context: { id: 2, name: worldName, auxData: { frameId: 'T1', isDefault: false } } } });
  const ctx = worldName ? 2 : 1; // 綁定實際所在的世界
  const sync = (origin, ls) => emit({ sessionId: 'S1', method: 'Runtime.bindingCalled', params: { name: '__tpCoRideAction', executionContextId: ctx, payload: JSON.stringify({ action: 'syncStorage', origin, ls, ss: [] }) } });
  return { hub, sync };
}

test('頁面自報其他網站的 origin 不得寫入 storage vault', async () => {
  const { hub, sync } = await setup('https://evil.example/page');
  sync('https://victim.example', [['token', 'FAKE_VALUE_FOR_TEST']]);
  const planted = Boolean(hub.storageVault['https://victim.example']);
  console.log(planted ? 'TP001_1_REPRODUCED cross-origin vault write accepted' : 'TP001_1_FIXED spoofed origin rejected');
  assert.equal(planted, false);
});

test('灌大量假 origin 不得擠掉使用者真正保存的 storage', async () => {
  const { hub, sync } = await setup('https://evil.example/page');
  hub.storageVault['https://real.example'] = { updatedAt: '2000-01-01T00:00:00.000Z', ls: [['k', 'FAKE_VALUE_FOR_TEST']], ss: [] };
  for (let i = 0; i < 70; i++) sync(`https://s${i}.flood.example`, [['i', String(i)]]);
  const kept = Boolean(hub.storageVault['https://real.example']);
  console.log(kept ? 'TP001_1_FIXED flood cannot evict' : 'TP001_1_REPRODUCED real origin evicted by flood');
  assert.ok(kept);
});

test('正常功能：同源的 syncStorage 照常寫入（含大小寫正規化）', async () => {
  const { hub, sync } = await setup('https://Mail.Example.test/inbox');
  sync('https://mail.example.test', [['lang', 'zh-TW']]);
  assert.deepEqual(hub.storageVault['https://mail.example.test']?.ls, [['lang', 'zh-TW']]);
});
