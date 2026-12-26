// 端對端測試：三個無頭瀏覽器（創造者、朋友、輸錯密碼的人）同時連同一個房間
// 跑在 Firestore 模擬器上，不碰正式資料；OP.GG 走本機啟動的 Worker（會真的連 OP.GG）
// 用法：npm run test:e2e
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import worker from '../worker/src/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_PORT = 8080, WORKER_PORT = 8787, EMU_PORT = 8085;
mkdirSync(path.join(ROOT, 'test-results'), { recursive: true });

// ---- 本機網頁伺服器 ----
const web = http.createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  const file = path.join(ROOT, p === '/' ? 'index.html' : p);
  if (!file.startsWith(ROOT) || !existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' });
  res.end(await readFile(file));
}).listen(WEB_PORT);

// ---- 本機 Worker（把 Node 的請求轉給 worker.fetch）----
let workerHits = 0;
const workerServer = http.createServer(async (req, res) => {
  workerHits++;
  const r = await worker.fetch(new Request(`http://localhost:${WORKER_PORT}${req.url}`, { method: req.method, headers: req.headers }), {}, null);
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
}).listen(WORKER_PORT);

const exe = [
  `${process.env.LOCALAPPDATA}/ms-playwright/chromium-1217/chrome-win64/chrome.exe`,
  `${process.env.LOCALAPPDATA}/ms-playwright/chromium-1208/chrome-win64/chrome.exe`,
].find(existsSync);
const browser = await chromium.launch({ executablePath: exe, headless: true });

const URL_BASE = `http://localhost:${WEB_PORT}/?emu=${EMU_PORT}&opgg=http://localhost:${WORKER_PORT}`;
const ROOM = `e2e-${Date.now()}`;

const errors = [];
async function openPage(label, viewport = { width: 1500, height: 1000 }, initScript) {
  const ctx = await browser.newContext({ viewport });
  if (initScript) await ctx.addInitScript(initScript);
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(`[${label}] ${e.message}`));
  page.on('console', m => {
    if (m.type() !== 'error') return;
    const t = m.text();
    if (/cdn\.tailwindcss|Failed to load resource/.test(t)) return; // 載入失敗改由 response 事件記錄（含網址）
    errors.push(`[${label}] ${t}`);
  });
  page.opggRequests = 0;
  page.on('request', r => { if (new URL(r.url()).port === String(WORKER_PORT)) page.opggRequests++; });
  page.on('response', r => {
    if (r.status() >= 400 && !r.url().endsWith('/favicon.ico')) errors.push(`[${label}] HTTP ${r.status()} ${r.url()}`);
  });
  await page.goto(URL_BASE);
  await page.waitForFunction(() => document.querySelectorAll('#championGrid > div').length > 150, null, { timeout: 30000 });
  return page;
}

const toast = (page) => page.locator('#toastMsg').innerText();
async function join(page, roomId, password) {
  await page.click('#btnRoomModal');
  await page.fill('#modalRoomIdInput', roomId);
  await page.fill('#modalRoomPasswordInput', password);
  await page.click('#btnJoinRoom');
}
const card = (page, id) => page.locator(`#championGrid > div[onclick="clickChampion('${id}')"]`);
const isCardDisabled = async (page, id) => (await card(page, id).getAttribute('class')).includes('disabled-champ');
async function pick(page, side, type, index, champId) {
  await page.click(`#${side}${type === 'pick' ? 'Pick' : 'Ban'}Slots > div:nth-child(${index + 1})`);
  await card(page, champId).click();
}
// 創造者按抽選會先出三組預覽，要按「確定送出」才會寫進房間
async function drawConfirm(page) {
  await page.click('#btnDrawCands');
  await page.waitForSelector('#drawPreviewModal:not(.hidden) #btnDrawConfirm', { timeout: 10000 });
  await page.click('#btnDrawConfirm');
}
const waitText = (page, sel, text, timeout = 10000) =>
  page.waitForFunction(([s, t]) => (document.querySelector(s)?.innerText || '').includes(t), [sel, text], { timeout });

let passed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e}`); process.exitCode = 1; }
};

const A = await openPage('創造者');
const B = await openPage('朋友');
const C = await openPage('輸錯密碼');

await test('房間視窗沒有創造者模式提示、密碼欄沒有 ** 字樣', async () => {
  await A.click('#btnRoomModal');
  const modalText = await A.locator('#roomModal').innerText();
  assert.ok(!modalText.includes('創造者模式提示'), modalText);
  assert.ok(!modalText.includes('**'));
  assert.ok(!(await A.getAttribute('#modalRoomPasswordInput', 'placeholder')).includes('**'));
  await A.click('#roomModal button[onclick="closeRoomModal()"]');
});

await test('房號不能有 /', async () => {
  await join(A, 'a/b', 'x');
  await waitText(A, '#toastMsg', '不能有');
  await A.click('#roomModal button[onclick="closeRoomModal()"]');
});

await test('創造者（**abc）建房、朋友（abc）加入同一房', async () => {
  await join(A, ROOM, '**abc');
  await waitText(A, '#roomStatusText', `房號: ${ROOM}`);
  await join(B, ROOM, 'abc');
  await waitText(B, '#roomStatusText', `房號: ${ROOM}`);
  assert.ok(await A.locator('#creatorBanner').isVisible(), '創造者應該看到 OP.GG 橫幅');
  assert.ok(!(await B.locator('#creatorBanner').isVisible()), '朋友不該看到 OP.GG 橫幅');
  assert.ok(!(await B.locator('#creatorBadge').isVisible()));
});

await test('創造者模式連上 OP.GG，卡片顯示真的勝率', async () => {
  await waitText(A, '#opggStatusText', '已連線', 60000);
  const badge = await card(A, 'Ahri').innerText();
  assert.match(badge, /\d+\.\d%\s*OP\.GG/, badge);
  const title = await card(A, 'Ahri').locator('div[title]').getAttribute('title');
  assert.match(title, /勝率 \d+\.\d%｜登場 \d+\.\d%｜禁用 \d+\.\d%/, title);
});

await test('朋友那邊完全沒有 OP.GG（沒顯示、也沒發出請求）', async () => {
  assert.equal(await B.locator('#championGrid').getByText('OP.GG').count(), 0);
  assert.equal(B.opggRequests, 0);
});

await test('創造者選的角，朋友畫面即時出現', async () => {
  await pick(A, 'blue', 'pick', 0, 'Ahri');
  await waitText(B, '#bluePickSlots', '阿璃');
});

await test('朋友選紅方後，創造者橫幅顯示 OP.GG 對位（阿璃 vs 星朵拉）', async () => {
  await pick(B, 'red', 'pick', 0, 'Syndra');
  await waitText(A, '#creatorMatchupSummary', '對決', 10000);
  await A.waitForFunction(() => /對位勝率: [\d.]+%|場數還不夠/.test(document.querySelector('#creatorMatchupSummary').innerText), null, { timeout: 60000 });
  const summary = await A.locator('#creatorMatchupSummary').innerText();
  const link = await A.locator('#creatorMatchupSummary a').getAttribute('href');
  assert.equal(link, 'https://op.gg/zh-tw/lol/champions/ahri/counters/mid?target_champion=syndra');
  console.log(`       橫幅：${summary.replace(/\s+/g, ' ')}`);
  const pickBadge = A.locator('#bluePickSlots a[href*="op.gg"]').first();
  assert.equal(await pickBadge.getAttribute('href'), 'https://op.gg/zh-tw/lol/champions/ahri/build/mid');
});

await test('兩個人同時點不同格，兩邊的選擇都保留', async () => {
  await A.click('#bluePickSlots > div:nth-child(2)');
  await B.click('#redPickSlots > div:nth-child(2)');
  await Promise.all([card(A, 'LeeSin').click(), card(B, 'Garen').click()]);
  for (const page of [A, B]) {
    await waitText(page, '#bluePickSlots', '李星');
    await waitText(page, '#redPickSlots', '蓋倫');
  }
});

await test('跳著點 Ban 位（先 B2）也能同步', async () => {
  await pick(A, 'blue', 'ban', 1, 'Zed');
  await B.waitForFunction(() => !!document.querySelector('#blueBanSlots > div:nth-child(2) img[src*="Zed"]'), null, { timeout: 10000 });
});

await test('輸錯密碼：擋下，而且之後亂點也蓋不掉房間', async () => {
  await join(C, ROOM, 'wrong');
  await waitText(C, '#toastMsg', '房間密碼錯誤');
  assert.ok(!(await C.locator('#roomStatusText').innerText()).includes('房號'));
  await C.click('#roomModal button[onclick="closeRoomModal()"]');
  await pick(C, 'blue', 'pick', 0, 'Jinx');
  await B.waitForTimeout(1500);
  assert.ok((await B.locator('#bluePickSlots').innerText()).includes('阿璃'));
  assert.ok(!(await B.locator('#bluePickSlots').innerText()).includes('吉茵珂絲'));
});

await test('一鍵全禁（上單分頁）：只禁上單；切 Game 2、朋友那邊都維持', async () => {
  await A.click('#roleFilters button:has-text("上單 TOP")');
  await A.click('#btnBanAll');
  await waitText(A, '#toastMsg', '上單');
  const topCards = await A.locator('#championGrid > div').count();
  const disabledTop = await A.locator('#championGrid > div.disabled-champ').count();
  assert.equal(disabledTop, topCards, `上單分頁 ${topCards} 隻應全部禁用，實際 ${disabledTop}`);
  await A.click('#roleFilters button:has-text("全部")');
  assert.ok(!(await isCardDisabled(A, 'Jinx')), '下路的吉茵珂絲不該被禁');
  assert.ok(await isCardDisabled(A, 'Darius'), '上單的達瑞斯要被禁');
  await B.waitForFunction(() => document.querySelector(`#championGrid > div[onclick="clickChampion('Darius')"]`)?.innerText.includes('已禁用'), null, { timeout: 10000 });
  assert.ok(!(await isCardDisabled(B, 'Jinx')));
  await A.click('#gameTabs button:has-text("Game 2")');
  await waitText(B, '#displayBanCount', '雙方各 2 隻');
  assert.ok(await isCardDisabled(A, 'Darius'));
  assert.ok(await isCardDisabled(B, 'Darius'));
  assert.ok(!(await isCardDisabled(B, 'Jinx')));
});

await test('原本的硬全局規則還在：Game 1 選過的阿璃在 Game 2 顯示全局BAN', async () => {
  assert.ok((await card(B, 'Ahri').innerText()).includes('全局BAN'));
  await pick(B, 'blue', 'pick', 0, 'Ahri');
  await waitText(B, '#toastMsg', '全局禁用');
});

await test('Game 1 Ban 掉的劫，在 Game 2 也顯示全局BAN、不能再 Ban 或選', async () => {
  for (const page of [A, B]) assert.ok((await card(page, 'Zed').innerText()).includes('全局BAN'));
  await pick(B, 'red', 'ban', 0, 'Zed');
  await waitText(B, '#toastMsg', '全局禁用');
  assert.ok(!(await B.locator('#redBanSlots img[src*="Zed"]').count()));
});

await test('一鍵全開（上單分頁）：上單恢復，其他手動禁用不受影響', async () => {
  await A.click('#roleFilters button:has-text("下路 ADC")');
  await A.click('#btnBanAll'); // 先多禁下路
  await A.click('#roleFilters button:has-text("上單 TOP")');
  await A.click('#btnUnbanAll');
  await waitText(A, '#toastMsg', '已解除');
  await A.click('#roleFilters button:has-text("全部")');
  // 純上單（不走下路）的應該恢復；下路的吉茵珂絲維持禁用
  await B.waitForFunction(() => !document.querySelector(`#championGrid > div[onclick="clickChampion('Darius')"]`).className.includes('disabled-champ'), null, { timeout: 10000 });
  assert.ok(await isCardDisabled(B, 'Jinx'));
});

await test('搜尋＋全部分頁：一鍵全禁只禁搜尋結果，再全開清乾淨', async () => {
  await A.click('#roleFilters button:has-text("全部")');
  await A.fill('#searchInput', '');
  await A.click('#btnUnbanAll'); // 全部清掉
  await A.fill('#searchInput', '阿璃');
  await A.click('#btnBanAll');
  await waitText(A, '#toastMsg', '搜尋「阿璃」');
  await A.fill('#searchInput', '');
  await A.dispatchEvent('#searchInput', 'input');
  const disabledAll = await A.locator('#championGrid > div.disabled-champ').count();
  // 只有阿璃被手動禁（加上 Game 1 硬全局的阿璃、李星、星朵拉、蓋倫、劫）
  assert.ok(disabledAll <= 5, `禁用數 ${disabledAll}`);
  await A.click('#btnBanAll');
  const total = await A.locator('#championGrid > div').count();
  assert.equal(await A.locator('#championGrid > div.disabled-champ').count(), total, '全部分頁全禁 → 全部禁用');
  await A.click('#btnUnbanAll');
  await B.waitForFunction(() => document.querySelectorAll('#championGrid > div.disabled-champ').length <= 5, null, { timeout: 10000 });
});

await test('Ban 位數可以設成 0', async () => {
  await A.click('button[onclick="openSettingsModal()"]');
  await A.fill('#g2BanCountInput', '0');
  await A.click('#settingsModal button[onclick="saveSettings()"]');
  await waitText(B, '#displayBanCount', '雙方各 0 隻');
});

await test('創造者重開房間視窗，密碼欄保留 **（重新加入不會掉創造者模式）', async () => {
  await A.click('#btnRoomModal');
  assert.equal(await A.inputValue('#modalRoomPasswordInput'), '**abc');
  await A.click('#roomModal button[onclick="closeRoomModal()"]');
});

await test('只顯示可用：藏起全局BAN／本局已用／手動禁用的英雄，只影響自己這台', async () => {
  // 現在在 Game 2（硬全局）：Game 1 的阿璃、李星、星朵拉、蓋倫、劫都是全局BAN
  await A.click('#btnAvailableOnly');
  assert.equal(await A.locator('#championGrid > div.disabled-champ').count(), 0, '開了之後不該有灰掉的卡片');
  assert.equal(await card(A, 'Ahri').count(), 0);
  assert.equal(await card(A, 'Zed').count(), 0);
  assert.equal(await card(A, 'Jinx').count(), 1);
  await waitText(A, '#champCountText', '藏起 5 隻');
  // 本局選走的也會藏起來
  await pick(A, 'blue', 'pick', 0, 'Jinx');
  await waitText(A, '#bluePickSlots', '吉茵珂絲');
  assert.equal(await card(A, 'Jinx').count(), 0);
  await waitText(A, '#champCountText', '藏起 6 隻');
  // 手動禁用的也藏起來；篩選結果全部不能選時顯示提示
  await A.fill('#searchInput', '達瑞斯');
  await A.click('#btnBanAll');
  await waitText(A, '#championGrid', '都不能選了');
  await A.click('#btnUnbanAll');
  await A.waitForFunction(() => !!document.querySelector(`#championGrid > div[onclick="clickChampion('Darius')"]`), null, { timeout: 5000 });
  await A.fill('#searchInput', '');
  // 朋友那邊照常顯示全部（灰掉）
  await waitText(B, '#bluePickSlots', '吉茵珂絲');
  assert.ok(await isCardDisabled(B, 'Ahri'));
  assert.ok(!(await B.locator('#champCountText').innerText()).includes('藏起'));
  // 關掉恢復原狀
  await A.click('#btnAvailableOnly');
  assert.ok(await isCardDisabled(A, 'Ahri'));
  assert.ok((await A.locator('#champCountText').innerText()).startsWith('顯示'));
});

const setMode = async (page, mode) => {
  await page.click('button[onclick="openSettingsModal()"]');
  await page.click(`#matchModeOptions label:has(input[value="${mode}"])`);
  await page.click('#settingsModal button[onclick="saveSettings()"]');
};
const slotCountIs = (page, n) => page.waitForFunction(
  (n) => document.querySelectorAll('#bluePickSlots > div').length === n && document.querySelectorAll('#redPickSlots > div').length === n,
  n, { timeout: 10000 });

await test('改成 3v3：雙方都變 3 個 Pick 位，前幾局已選的保留', async () => {
  await setMode(A, '3v3');
  await waitText(B, '#displayMatchMode', '3 vs 3');
  await slotCountIs(B, 3);
  await slotCountIs(A, 3);
  await A.click('#gameTabs button:has-text("Game 1")');
  for (const page of [A, B]) {
    await waitText(page, '#bluePickSlots', '李星');
    assert.ok((await page.locator('#bluePickSlots').innerText()).includes('阿璃'));
    assert.ok((await page.locator('#redPickSlots').innerText()).includes('蓋倫'));
  }
  // 重開設定視窗，3v3 是選取狀態
  await B.click('button[onclick="openSettingsModal()"]');
  assert.ok(await B.isChecked('#matchModeOptions input[value="3v3"]'));
  await B.screenshot({ path: path.join(ROOT, 'test-results', 'settings-3v3.png') });
  await B.click('#settingsModal button[onclick="closeSettingsModal()"]');
});

await test('朋友改成 2v2：多出來的 Pick 清掉並提示，我選到一半的格子自動取消', async () => {
  await pick(A, 'blue', 'pick', 2, 'Lux');
  await waitText(B, '#bluePickSlots', '拉克絲');
  await A.click('#redPickSlots > div:nth-child(3)');
  await waitText(A, '#displayActiveSlot', '紅方 Pick 3');
  await setMode(B, '2v2');
  await waitText(B, '#toastMsg', '清掉 1 個');
  await slotCountIs(A, 2);
  await waitText(A, '#displayActiveSlot', '自由選擇模式');
  assert.ok(!(await A.locator('#bluePickSlots').innerText()).includes('拉克絲'));
  assert.ok(!(await isCardDisabled(A, 'Lux')), '被清掉的拉克絲要能再選');
  await card(A, 'Lux').click();
  await waitText(A, '#toastMsg', '請先點選');
});

await test('4v4、再回 5v5：Pick 位跟著變，已選的都還在', async () => {
  await setMode(A, '4v4');
  await slotCountIs(B, 4);
  await waitText(B, '#displayMatchMode', '4 vs 4');
  await setMode(A, '5v5');
  await slotCountIs(B, 5);
  assert.ok((await B.locator('#bluePickSlots').innerText()).includes('阿璃'));
  assert.ok((await B.locator('#bluePickSlots').innerText()).includes('李星'));
});

await test('複製全部對戰：每一局都在、沒選任何英雄的局數略過；本局戰報照舊', async () => {
  await A.evaluate(() => {
    document.execCommand = () => { window.__copied = [...document.querySelectorAll('body > textarea')].pop()?.value; return true; };
  });
  await A.click('#btnCopyAll');
  await waitText(A, '#toastMsg', '已複製全部對戰（2 局）');
  const text = await A.evaluate(() => window.__copied);
  console.log(`       全部對戰：\n${text.split('\n').map(l => '         ' + l).join('\n')}`);
  assert.ok(text.includes('共 2 局'));
  assert.ok(text.includes('----- Game 1 -----') && text.includes('----- Game 2 -----'));
  assert.ok(!text.includes('Game 3'));
  assert.ok(text.includes(`對戰房：${ROOM}`));
  assert.ok(text.includes('5v5 團隊 (硬全局)'));
  assert.ok(text.indexOf('阿璃') < text.indexOf('----- Game 2 -----'), 'Game 1 的阿璃要在 Game 2 前面');
  assert.ok(text.indexOf('吉茵珂絲') > text.indexOf('----- Game 2 -----'));
  assert.ok(text.includes('禁用：無, 劫'));
  await A.click('button[onclick="copyDraftSummary()"]');
  await waitText(A, '#toastMsg', '已成功複製 BP 戰報');
  const single = await A.evaluate(() => window.__copied);
  assert.ok(single.startsWith('=== 英雄聯盟 BP戰報 (Game 1) ==='), single);
  assert.ok(!single.includes('吉茵珂絲'));
});

await test('下載全部 .txt：檔名有房號與日期、內容同複製全部', async () => {
  const [dl] = await Promise.all([A.waitForEvent('download'), A.click('#btnDownloadAll')]);
  assert.match(dl.suggestedFilename(), new RegExp(`^LoL-BP_${ROOM}_\\d{4}-\\d{2}-\\d{2}\\.txt$`));
  const content = await readFile(await dl.path(), 'utf8');
  assert.ok(content.startsWith('﻿'), '開頭要有 BOM');
  assert.ok(content.includes('\r\n'));
  assert.ok(content.includes('----- Game 2 -----') && content.includes('吉茵珂絲'));
  await waitText(A, '#toastMsg', '已下載全部對戰（2 局）');
});

const gameOf = (page, g) => page.evaluate((g) => JSON.parse(JSON.stringify(window.roomState.games[g])), g);
const champName = (page, id) => page.evaluate((id) => window.championsMap[id].name, id);
const setRole = (page, label) => page.click(`#roleFilters button:has-text("${label}")`);
// Game 1 已經被選走／禁掉的：阿璃、李星（藍 Pick）、星朵拉、蓋倫（紅 Pick）、劫（藍 Ban 2）
const G1_TAKEN = ['Ahri', 'LeeSin', 'Syndra', 'Garen', 'Zed'];

await test('隨機（單格）：沒選欄位會提示；照篩選抽、只剩一隻能抽就一定是它，抽完再按提示沒得抽', async () => {
  await A.click('#gameTabs button:has-text("Game 1")'); // 換局會取消選取
  await A.click('#btnRandomOne');
  await waitText(A, '#toastMsg', '請先點選');
  // 上單只留墨菲特能用（蓋倫本局已被選走）
  const only = await champName(A, 'Malphite');
  await setRole(A, '上單 TOP');
  await A.click('#btnBanAll');
  await A.fill('#searchInput', only);
  await A.click('#btnUnbanAll');
  await A.fill('#searchInput', '');
  await A.dispatchEvent('#searchInput', 'input');
  await A.click('#bluePickSlots > div:nth-child(3)');
  await A.click('#btnRandomOne');
  await waitText(A, '#toastMsg', `藍方 Pick 3 隨機抽到：${only}（從 1 隻可用的裡面抽）`);
  assert.equal((await gameOf(A, 1)).bluePicks[2], 'Malphite');
  await waitText(A, '#displayActiveSlot', '藍方 Pick 4');
  await waitText(B, '#bluePickSlots', only);
  await A.click('#btnRandomOne');
  await waitText(A, '#toastMsg', '目前篩選（上單）已經沒有能抽的英雄了');
  assert.equal((await gameOf(A, 1)).bluePicks[3], null, '沒得抽時不能亂填');
  await A.click('#btnUnbanAll');
  await setRole(A, '全部');
});

await test('隨機（單格）：從全部可用的抽、跳下一格、格子閃一下、朋友同步；重抽一定換一隻', async () => {
  await A.click('#bluePickSlots > div:nth-child(4)');
  await A.click('#btnRandomOne');
  await waitText(A, '#toastMsg', '藍方 Pick 4 隨機抽到');
  const first = (await gameOf(A, 1)).bluePicks[3];
  assert.ok(first && ![...G1_TAKEN, 'Malphite'].includes(first), `抽到不能用的 ${first}`);
  assert.ok((await A.locator('#bluePickSlots > div:nth-child(4)').getAttribute('class')).includes('random-flash'));
  await waitText(A, '#displayActiveSlot', '藍方 Pick 5');
  await waitText(B, '#bluePickSlots', await champName(A, first));
  // 點回同一格再抽：原本那隻算本局已用，一定換成別隻
  await A.click('#bluePickSlots > div:nth-child(4)');
  await A.click('#btnRandomOne');
  await A.waitForFunction((old) => window.roomState.games[1].bluePicks[3] !== old, first, { timeout: 5000 });
  const second = (await gameOf(A, 1)).bluePicks[3];
  assert.ok(second && ![...G1_TAKEN, 'Malphite', first].includes(second), `重抽抽到 ${second}`);
  await waitText(B, '#bluePickSlots', await champName(A, second));
});

await test('隨機補滿本局：只補空的 Pick、Ban 不動、不重複，全局BAN／手動禁用的都不會出現，朋友同步', async () => {
  await A.click('#gameTabs button:has-text("Game 2")');
  await setRole(A, '下路 ADC');
  await A.click('#btnBanAll'); // 下路全部手動禁用（Game 2 已選的吉茵珂絲也是下路，要原地保留）
  await setRole(A, '全部');
  const g1 = await gameOf(A, 1);
  const manual = await A.evaluate(() => [...window.roomState.manualDisabledChamps]);
  const blocked = new Set([...manual, ...g1.bluePicks, ...g1.redPicks, ...g1.blueBans, ...g1.redBans].filter(Boolean));
  await A.click('#btnRandomFill');
  await waitText(A, '#toastMsg', '已隨機補滿 9 個 Pick 位（全部英雄）');
  const g2 = await gameOf(A, 2);
  assert.equal(g2.bluePicks[0], 'Jinx', '已經選好的不能動');
  const picks = [...g2.bluePicks, ...g2.redPicks];
  assert.equal(picks.filter(Boolean).length, 10);
  assert.equal(new Set(picks).size, 10, '同一局不能重複');
  picks.slice(1).forEach(id => assert.ok(!blocked.has(id), `抽到鎖住的 ${id}`));
  assert.ok(![...g2.blueBans, ...g2.redBans].some(Boolean), 'Ban 位不能動');
  assert.ok((await A.locator('#redPickSlots > div:nth-child(5)').getAttribute('class')).includes('random-flash'));
  await B.waitForFunction((want) => JSON.stringify([...window.roomState.games[2].bluePicks, ...window.roomState.games[2].redPicks]) === want,
    JSON.stringify(picks), { timeout: 10000 });
  await A.click('#btnRandomFill');
  await waitText(A, '#toastMsg', 'Game 2 雙方的 Pick 位都已經選好了');
  await setRole(A, '下路 ADC');
  await A.click('#btnUnbanAll');
  await setRole(A, '全部');
  await A.screenshot({ path: path.join(ROOT, 'test-results', 'random-fill.png') });
});

await test('剋星（創造者限定）：沒焦點的 Pick 格列 5 隻剋星小列、不能選的變灰只看不能點；下方分析只列「對面抽到的」勝率，跟 OP.GG 原始數據對得上', async () => {
  const E = await openPage('剋星');
  const urls = { counters: [], tiers: [] };
  E.on('request', r => { const m = /\/(counters|tiers)\?/.exec(r.url()); if (m) urls[m[1]].push(new URL(r.url()).search); });
  await join(E, `${ROOM}-c`, '**x');
  await waitText(E, '#opggStatusText', '已連線', 60000);

  const rowInfo = (side, i) => E.locator(`#${side}PickSlots > div:nth-child(${i + 1}) [data-counter]`)
    .evaluateAll(els => els.map(e => ({ id: e.dataset.counter, source: e.dataset.source, blocked: !!e.dataset.blocked, title: e.title })));
  const waitRow = (side, i) => E.waitForFunction(([s, i]) =>
    document.querySelectorAll(`#${s}PickSlots > div:nth-child(${i + 1}) [data-counter]`).length === 5, [side, i], { timeout: 60000 });
  const DARIUS_TABLE = ['Jax', 'Jayce', 'Kennen', 'MonkeyKing', 'Mordekaiser'];

  // 達瑞斯＋阿璃：焦點在最後選的阿璃（沒有小列），達瑞斯那格是小列，表上前 5 隻
  await pick(E, 'blue', 'pick', 0, 'Darius');
  await pick(E, 'blue', 'pick', 1, 'Ahri');
  await waitRow('blue', 0);
  let row = await rowInfo('blue', 0);
  assert.deepEqual(row.map(x => x.id).sort(), [...DARIUS_TABLE].sort());
  assert.ok(row.every(x => x.source === 'table' && !x.blocked), JSON.stringify(row));
  assert.equal(await E.locator('#bluePickSlots > div:nth-child(2) .counter-row').count(), 0, '焦點那格不放小列');

  // 漢默丁格：表上只有伊澤瑞爾 → 其他 4 隻用 OP.GG 補，不重複、不含自己
  await pick(E, 'red', 'pick', 0, 'Heimerdinger');
  await pick(E, 'red', 'pick', 1, 'Kennen');
  await waitRow('red', 0);
  const heimer = await rowInfo('red', 0);
  assert.deepEqual(heimer.filter(x => x.source === 'table').map(x => x.id), ['Ezreal']);
  assert.equal(heimer.filter(x => x.source === 'opgg').length, 4);
  assert.equal(new Set(heimer.map(x => x.id)).size, 5);
  assert.ok(!heimer.some(x => x.id === 'Heimerdinger'));

  // 本局 Ban 掉賈克斯、紅方選走凱能、手動禁用杰西 → 這三隻變灰
  await pick(E, 'blue', 'ban', 0, 'Jax');
  await E.fill('#searchInput', '杰西');
  await E.click('#btnBanAll');
  await E.fill('#searchInput', '');
  await E.dispatchEvent('#searchInput', 'input');
  await waitRow('blue', 0);
  row = await rowInfo('blue', 0);
  const blockedNow = new Set(['Kennen', 'Jax', 'Jayce']);
  row.forEach(x => assert.equal(x.blocked, blockedNow.has(x.id), x.id));
  assert.match(row.find(x => x.id === 'Jax').title, /不能選：本局已選或已 Ban/);
  assert.match(row.find(x => x.id === 'Jayce').title, /不能選：已手動禁用/);

  // 下方分析（沒有抽選候選）：看對面已經選的，勝率有數字
  await E.click('#bluePickSlots > div:nth-child(1)');
  await E.waitForFunction(() => { const p = document.querySelector('#blueCounterPanel .counter-panel'); return p && p.dataset.champ === 'Darius'; }, null, { timeout: 60000 });
  const fallbackIds = await E.locator('#blueCounterPanel li[data-vs]').evaluateAll(els => els.map(e => e.dataset.vs));
  assert.deepEqual(fallbackIds, ['Heimerdinger', 'Kennen']);
  assert.match(await E.locator('#blueCounterPanel').innerText(), /達瑞斯 對上對面已選/);

  // 下方分析（各自分配）：只列對面抽到的 3 隻，每隻的勝率＝OP.GG 原始對位；不再有前 5 大剋星／分段
  await E.evaluate(() => {
    const d = window.roomState.draft, g = window.roomState.currentGame;
    d.drawMode = 'split'; d.drawsBlue[g] = []; d.drawsRed[g] = ['Garen', 'Fiora', 'Teemo']; d.draws[g] = ['Garen', 'Fiora', 'Teemo'];
    syncAndRender();
  });
  await E.waitForFunction(() => {
    const p = document.querySelector('#blueCounterPanel .counter-panel');
    return p && p.dataset.champ === 'Darius' && p.querySelectorAll('li[data-vs]').length === 3 && !/讀取中/.test(p.innerText);
  }, null, { timeout: 60000 });
  const vs = await E.locator('#blueCounterPanel li[data-vs]').evaluateAll(els => els.map(e => ({ id: e.dataset.vs, wr: e.dataset.wr === '' ? null : Number(e.dataset.wr), play: Number(e.dataset.play), text: e.innerText })));
  const exp = await E.evaluate(() => {
    const a = window.championsMap.Darius;
    const list = window.opgg.counters[`${a.numId}:top`].data.counters;
    return ['Garen', 'Fiora', 'Teemo'].map(id => {
      const r = list.find(x => String(x.id) === String(window.championsMap[id].numId));
      return r && r.play > 0 ? { id, wr: r.win / r.play, play: r.play } : { id, wr: laneVsWr('Darius', id), play: 0 };
    });
  });
  assert.deepEqual(vs.map(x => x.id), ['Garen', 'Fiora', 'Teemo']);
  vs.forEach((x, i) => {
    assert.equal(x.play, exp[i].play, x.id);
    assert.ok((x.wr === null && exp[i].wr === null) || Math.abs(x.wr - exp[i].wr) < 1e-9, `${x.id} ${x.wr} vs ${exp[i].wr}`);
  });
  assert.ok(exp.some(x => x.play > 0), '至少一隻要是 OP.GG 真實對位數據');
  const panelText = await E.locator('#blueCounterPanel').innerText();
  assert.match(panelText, /達瑞斯 對上對面抽到的 3 隻/);
  assert.ok(!/前 5 大剋星|金牌|翡翠|鑽石/.test(panelText), panelText);
  assert.equal(await E.locator('#blueCounterPanel li[data-counter], #blueCounterPanel [data-tier]').count(), 0);
  console.log(`       達瑞斯對面：${vs.map(x => `${x.id} ${x.wr === null ? '—' : (x.wr * 100).toFixed(1) + '%'}`).join('、')}`);

  // 點分析列不會選角
  const before = await E.evaluate(() => JSON.stringify(window.roomState.games));
  await E.locator('#blueCounterPanel li[data-vs]').first().click();
  await E.locator('#bluePickSlots [data-counter]').first().click();
  await E.waitForTimeout(500);
  assert.equal(await E.evaluate(() => JSON.stringify(window.roomState.games)), before);

  // 清掉候選；Game 2（硬全局）：蓋倫的剋星凱能在 Game 1 用過、杰西手動禁用 → 灰掉
  await E.evaluate(() => { const d = window.roomState.draft, g = window.roomState.currentGame; d.drawsRed[g] = []; d.draws[g] = []; syncAndRender(); });
  await E.click('#gameTabs button:has-text("Game 2")');
  await pick(E, 'blue', 'pick', 0, 'Garen');
  await pick(E, 'blue', 'pick', 1, 'Lux');
  await waitRow('blue', 0);
  const garen = await rowInfo('blue', 0);
  assert.deepEqual(garen.map(x => x.id).sort(), ['Camille', 'Jayce', 'Kayle', 'Kennen', 'Mordekaiser']);
  garen.forEach(x => assert.equal(x.blocked, ['Kennen', 'Jayce'].includes(x.id), x.id));
  assert.match(garen.find(x => x.id === 'Kennen').title, /不能選：前幾局用過或 Ban 過/);

  // 同一隻英雄只跟 OP.GG 要一次；不再抓分段
  assert.equal(urls.tiers.length, 0, `不該再抓分段：${urls.tiers.join(' ')}`);
  assert.equal(new Set(urls.counters).size, urls.counters.length, `有重複請求：${urls.counters.join(' ')}`);

  await E.click('#btnUnbanAll'); // 清掉手動禁用（不影響別的房間，保險起見）
  await E.click('#gameTabs button:has-text("Game 1")');
  await E.click('#bluePickSlots > div:nth-child(1)');
  await E.setViewportSize({ width: 390, height: 844 });
  const overflow = await E.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 0, `手機寬度超出 ${overflow}px`);
  await E.locator('#blueCounterPanel').screenshot({ path: path.join(ROOT, 'test-results', 'counters-mobile.png') });
  await E.setViewportSize({ width: 1500, height: 1000 });
  await E.waitForTimeout(300);
  await E.screenshot({ path: path.join(ROOT, 'test-results', 'counters.png') });
  await E.context().close();
});

await test('剋星只有創造者看得到：朋友畫面沒有剋星列和分析區，整個過程也沒發過 OP.GG 請求', async () => {
  assert.ok(await A.locator('.counter-row').count() > 0, '創造者應該有剋星列');
  assert.ok(await A.locator('.counter-panel').count() > 0, '創造者應該有剋星分析');
  assert.equal(await B.locator('.counter-row').count(), 0);
  assert.equal(await B.locator('.counter-panel').count(), 0);
  assert.equal(await B.locator('[data-counter], [data-tier-counter]').count(), 0);
  assert.equal(B.opggRequests, 0);
});

const gridIds = (page) => page.$$eval('#championGrid > div[onclick]', els => els.map(e => e.getAttribute('onclick').match(/'(.+)'/)[1]));
const draftOf = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.roomState.draft)));

await test('英雄池抽選：兩邊代表不能同一人，名字顯示在隊伍標頭，只有創造者能改名', async () => {
  await A.click('#btnDraftPanel');
  await B.click('#btnDraftPanel');
  await A.click(`#draftPanel button[onclick="setRep('blue', 0)"]`);
  await waitText(B, '#blueRepTag', 'The shy');
  assert.ok(await B.locator(`#draftPanel button[onclick="setRep('red', 0)"]`).isDisabled(), '對面選了的人要變灰');
  await B.evaluate(() => setRep('red', 0)); // 硬點也不行
  await waitText(B, '#toastMsg', '兩邊不能同一個人');
  assert.equal((await draftOf(B)).redRep, -1);
  await B.click(`#draftPanel button[onclick="setRep('red', 1)"]`);
  await waitText(A, '#redRepTag', '老蔡');
  assert.equal(await B.locator('#draftPanel input[id^="repName"]').count(), 0, '朋友不該看到改名欄');
  await A.fill('#repName1', '阿蔡');
  await A.press('#repName1', 'Tab');
  await waitText(B, '#redRepTag', '阿蔡');
  assert.equal((await draftOf(B)).reps[1], '阿蔡');
});

await test('英雄池抽選：池大小可預設可手動輸入，雙方各自從英雄列表選池、同步、滿了擋下', async () => {
  await A.click('#gameTabs button:has-text("Game 3")');
  await A.fill('#blueSizeInput', '4');
  await A.press('#blueSizeInput', 'Tab');
  await B.fill('#redSizeInput', '3');
  await B.press('#redSizeInput', 'Tab');
  await A.waitForFunction(() => window.roomState.draft.blueSize === 4 && window.roomState.draft.redSize === 3, null, { timeout: 10000 });
  await A.click(`#draftPanel button[onclick="togglePoolEdit('blue')"]`);
  for (const id of ['Garen', 'Renekton', 'Teemo', 'Nasus']) await card(A, id).click();
  await card(A, 'Fiora').click();
  await waitText(A, '#toastMsg', '藍方池已滿 4 隻');
  await card(A, 'Nasus').click(); // 再點一次移出
  assert.deepEqual((await draftOf(A)).bluePool, ['Garen', 'Renekton', 'Teemo']);
  await card(A, 'Fiora').click();
  await B.waitForFunction(() => window.roomState.draft.bluePool.length === 4, null, { timeout: 10000 });
  await B.click(`#draftPanel button[onclick="togglePoolEdit('red')"]`);
  await card(B, 'Garen').click(); // 藍方池已有的，紅方不能再選
  await waitText(B, '#toastMsg', '兩邊的池不能重複');
  assert.ok(!(await draftOf(B)).redPool.includes('Garen'));
  assert.ok((await card(B, 'Garen').getAttribute('class')).includes('disabled-champ'), '對面池的英雄要變灰');
  await B.click(`#draftPanel button[onclick="togglePoolEdit('red')"]`);
  await B.click(`#draftPanel button[onclick="randomFillPool('red')"]`);
  await B.waitForFunction(() => window.roomState.draft.redPool.length === 3, null, { timeout: 10000 });
  await A.waitForFunction(() => window.roomState.draft.redPool.length === 3, null, { timeout: 10000 });
  assert.deepEqual((await draftOf(B)).bluePool, ['Garen', 'Renekton', 'Teemo', 'Fiora'], '兩邊各自選池不會互相蓋掉');
  const dd = await draftOf(B);
  assert.ok(!dd.redPool.some(id => dd.bluePool.includes(id)), '隨機補滿也不會抽到對面池的英雄');
});

await test('英雄池抽選：池沒選滿不能抽；抽完 Pick 只顯示候選、其他英雄不出現，朋友同步', async () => {
  await A.click(`#draftPanel button[onclick="setDraftFearless('standard')"]`); // 前面幾局是隨機補的，先用不強制讓抽出數量固定
  await A.fill('#blueSizeInput', '5');
  await A.press('#blueSizeInput', 'Tab');
  await A.click('#btnDrawCands');
  await waitText(A, '#toastMsg', '雙方都選滿才能抽選');
  await A.fill('#blueSizeInput', '4');
  await A.press('#blueSizeInput', 'Tab');
  await A.fill('#drawCountInput', '2');
  await A.press('#drawCountInput', 'Tab');
  await A.click(`#draftPanel button[onclick="togglePoolEdit('blue')"]`); // 結束選池
  await drawConfirm(A);
  await A.waitForFunction(() => (window.roomState.draft.draws[3] || []).length === 4, null, { timeout: 10000 });
  const d = await draftOf(A);
  const cands = d.draws[3];
  assert.ok(cands.every(id => d.bluePool.includes(id) || d.redPool.includes(id)), '候選要來自雙方的池');
  assert.deepEqual((await gridIds(A)).sort(), [...cands].sort(), '格子只剩候選');
  await B.waitForFunction((n) => document.querySelectorAll('#championGrid > div').length === n, 4, { timeout: 10000 });
  assert.deepEqual((await gridIds(B)).sort(), [...cands].sort());
  await waitText(A, '#champCountText', '抽選候選 4 隻');
  await waitText(A, '#draftCands', '不夠選');
});

await test('英雄池抽選：Pick 只能選候選（硬點非候選被擋）；Ban 位仍可選全部英雄；隨機也只抽候選', async () => {
  const cands = (await draftOf(A)).draws[3];
  await A.click('#bluePickSlots > div:nth-child(1)');
  await A.evaluate(() => clickChampion('Zed'));
  await waitText(A, '#toastMsg', 'Pick 只能從候選英雄裡選');
  assert.equal((await gameOf(A, 3)).bluePicks[0] || null, null);
  await card(A, cands[0]).click();
  assert.equal((await gameOf(A, 3)).bluePicks[0], cands[0]);
  await A.evaluate(() => { window.roomState.g2BanCount = 1; syncAndRender(); }); // 前面測試把 Ban 位數設成 0
  await A.click('#blueBanSlots > div:nth-child(1)');
  assert.ok((await gridIds(A)).length > 150, '選 Ban 位時要顯示全部英雄');
  await A.click('#bluePickSlots > div:nth-child(2)');
  assert.equal((await gridIds(A)).length, 4);
  await A.click('#btnRandomOne');
  const g3 = await gameOf(A, 3);
  assert.ok(cands.includes(g3.bluePicks[1]), `隨機抽到候選外的 ${g3.bluePicks[1]}`);
});

await test('英雄池抽選：硬全局排除前幾局用過的；改「不強制」就能抽到；解除限制恢復全部', async () => {
  const free = await A.evaluate(() => { // 前面幾局完全沒用過、也沒被禁的英雄，抽選結果才不會被隨機補滿影響
    const used = new Set(Object.values(window.roomState.games).flatMap(g => [...g.bluePicks, ...g.redPicks, ...g.blueBans, ...g.redBans]));
    const manual = new Set(window.roomState.manualDisabledChamps);
    return window.allChampions.map(c => c.id).filter(id => !used.has(id) && !manual.has(id) && !['Ahri', 'Syndra'].includes(id) && !EDGE_KEEP.has(id) && !EDGE_ONE.has(id)).slice(-2);
  });
  await A.evaluate(([f1, f2]) => {
    window.roomState.fearlessMode = 'hard';
    window.roomState.draft.bluePool = ['Ahri', f1]; window.roomState.draft.blueSize = 2;
    window.roomState.draft.redPool = ['Syndra', f2]; window.roomState.draft.redSize = 2;
    window.roomState.draft.drawCount = 2; window.roomState.draft.draws[4] = [];
    syncAndRender();
  }, free);
  await A.click('#gameTabs button:has-text("Game 4")');
  await drawConfirm(A);
  await waitText(A, '#toastMsg', '抽出 2 隻候選');
  assert.deepEqual((await draftOf(A)).draws[4].sort(), [...free].sort(), '硬全局：Game 1 用過的阿璃、星朵拉不能抽');
  await A.click(`#draftPanel button[onclick="setDraftFearless('standard')"]`);
  await B.waitForFunction(() => window.roomState.fearlessMode === 'standard', null, { timeout: 10000 });
  await drawConfirm(A);
  await A.waitForFunction(() => window.roomState.draft.draws[4].length === 4, null, { timeout: 10000 });
  assert.deepEqual((await draftOf(A)).draws[4].sort(), ['Ahri', 'Syndra', ...free].sort(), '不強制：全部都能抽');
  await A.click('#btnReleaseDraw');
  await A.waitForFunction(() => window.roomState.draft.draws[4].length === 0, null, { timeout: 10000 });
  await A.click('#bluePickSlots > div:nth-child(1)');
  assert.deepEqual((await gridIds(A)).sort(), ['Ahri', 'Syndra', ...free].sort(), '解除抽選後回到只顯示雙方英雄池');
  await A.click('#btnShowAll');
  assert.ok((await gridIds(A)).length > 150, '按「顯示全部英雄」要顯示全部');
  await A.click('#btnShowAll');
  // 各自分配：每方只能選自己那份
  await A.click(`#draftPanel button[onclick="setDrawMode('split')"]`);
  await drawConfirm(A);
  await A.waitForFunction(() => window.roomState.draft.drawsBlue[4].length === 2 && window.roomState.draft.drawsRed[4].length === 2, null, { timeout: 10000 });
  const sp = await draftOf(A);
  // 各自分配是從雙方合併的公用池抽，兩邊各 2 隻、不重複，合起來正好是池裡那 4 隻
  assert.equal(new Set([...sp.drawsBlue[4], ...sp.drawsRed[4]]).size, 4);
  assert.deepEqual([...sp.drawsBlue[4], ...sp.drawsRed[4]].sort(), ['Ahri', 'Syndra', ...free].sort());
  await B.waitForFunction(() => window.roomState.draft.drawsRed[4]?.length === 2, null, { timeout: 10000 });
  await A.click('#bluePickSlots > div:nth-child(1)');
  assert.deepEqual((await gridIds(A)).sort(), [...sp.drawsBlue[4]].sort(), '點藍方 Pick 位只顯示藍方那份');
  await A.evaluate((id) => clickChampion(id), sp.drawsRed[4][0]);
  await waitText(A, '#toastMsg', 'Pick 只能從候選英雄裡選');
  await B.click('#redPickSlots > div:nth-child(1)');
  assert.deepEqual((await gridIds(B)).sort(), [...sp.drawsRed[4]].sort(), '點紅方 Pick 位只顯示紅方那份');
  await A.click('#btnReleaseDraw');
  await A.waitForFunction(() => window.roomState.draft.drawsBlue[4].length === 0, null, { timeout: 10000 });
  await A.click(`#draftPanel button[onclick="setDrawMode('shared')"]`);
  // 換到沒抽選的下一局：中間只顯示雙方池裡的英雄
  await A.click('#gameTabs button:has-text("Game 5")');
  assert.deepEqual((await gridIds(A)).sort(), ['Ahri', 'Syndra', ...free].sort(), '沒抽選的局數只顯示池內英雄');
  await A.click(`#draftPanel button[onclick="setDraftFearless('hard')"]`);
  await A.screenshot({ path: path.join(ROOT, 'test-results', 'draft-panel.png') });
});

await test('英雄池抽選：重置所有局數清掉候選但池與代表保留', async () => {
  await A.evaluate(() => resetEntireSeries());
  const d = await draftOf(A);
  assert.ok(Object.values(d.draws).every(l => l.length === 0));
  assert.equal(d.bluePool.length, 2);
  assert.equal(d.blueRep, 0);
  await A.click('#btnDraftPanel'); // 收起
});

await test('路線分配：常規固定上路；隨機模式照抽到的英雄常走路線加權；朋友同步看到；預覽每組附路線、第 4 組可指定', async () => {
  const r = await A.evaluate(() => {
    const saved = window.opgg.meta;
    window.opgg.meta = null; // 用內建快照
    const mids = ['Ahri', 'Syndra', 'Orianna', 'Viktor'];
    const w = laneWeights([...mids, 'Garen', 'Jinx'], 'all');
    const tally = { TOP: 0, MID: 0, ADC: 0 };
    for (let i = 0; i < 600; i++) tally[rollLane([...mids, 'Garen', 'Jinx'], 'all')]++;
    const out = { w, tally, two: Object.keys(laneWeights(mids, 'topmid')), one: rollLane(mids, 'top') };
    window.opgg.meta = saved;
    return out;
  });
  assert.equal(r.one, 'TOP');
  assert.deepEqual(r.two, ['TOP', 'MID']);
  assert.ok(r.w.MID > r.w.TOP * 2 && r.w.MID > r.w.ADC * 2, JSON.stringify(r.w));
  assert.ok(r.w.TOP > 1 && r.w.ADC > 1, `保底 1 份之外，蓋倫／吉茵珂絲也要加到：${JSON.stringify(r.w)}`);
  assert.ok(r.tally.MID > r.tally.TOP && r.tally.MID > r.tally.ADC && r.tally.TOP > 0 && r.tally.ADC > 0, JSON.stringify(r.tally));

  await A.click('#btnDraftPanel');
  await A.click('#draftPanel button[data-lane-mode="all"]');
  await B.waitForFunction(() => window.roomState.draft.laneMode === 'all', null, { timeout: 10000 });
  await A.click('#btnDrawCands');
  await A.waitForSelector('#drawPreviewModal:not(.hidden) [data-option-lane]', { timeout: 10000 });
  await A.click('[data-custom-lane="ADC"]');
  await A.click('[data-draw-option="0"]');
  const lane = await A.getAttribute('[data-draw-option="0"] [data-option-lane]', 'data-option-lane');
  await A.click('#btnDrawConfirm');
  const g = await A.evaluate(() => window.roomState.currentGame);
  await B.waitForFunction(([g, lane]) => window.roomState.draft.lanes[g] === lane, [g, lane], { timeout: 10000 });
  const label = { TOP: '上路', MID: '中路', ADC: '下路' }[lane];
  await waitText(B, '#laneTag', `${label}對打`); // 朋友面板關著也看得到
  await waitText(A, '#laneResult', `${label}對打`);
  await A.click('#btnReleaseDraw');
  await B.waitForSelector('#laneTag', { state: 'hidden', timeout: 10000 });
  await A.click('#draftPanel button[data-lane-mode="top"]');
  await A.click('#btnDraftPanel');
});

await test('抽選權重：代表是 The shy 的那一方抽到克制對面／對線強勢的英雄；換別人就是純隨機；名字大小寫空白不影響', async () => {
  // 紅方池只有蓋倫（一定抽到他），藍方池 4 隻：凱能是表上蓋倫的剋星（第一剋星凱能是專屬英雄，共用抽選誰都不給），其餘 3 隻都是表上的劣勢英雄
  // OP.GG 先換成空資料（只看對位表），結果才不會隨快照／即時勝率變動
  const run = (blueRep, blueName) => A.evaluate(([blueRep, blueName]) => {
    const got = [];
    const saved = window.opgg.meta;
    window.opgg.meta = {};
    for (let i = 0; i < 80; i++) {
      const g = window.roomState.currentGame;
      window.roomState.fearlessMode = 'standard';
      window.roomState.manualDisabledChamps = [];
      const d = window.roomState.draft;
      d.reps[0] = blueName; d.reps[1] = '阿蔡'; d.reps[2] = '小胖';
      d.blueRep = blueRep; d.redRep = 1;
      d.drawMode = 'shared'; d.drawCount = 1;
      d.blueSize = 4; d.bluePool = ['Kennen', 'Sion', 'Shen', 'Ornn'];
      d.redSize = 1; d.redPool = ['Garen'];
      d.draws[g] = []; d.drawsBlue[g] = []; d.drawsRed[g] = [];
      drawCandidates();
      got.push(window.roomState.draft.draws[g].filter(id => id !== 'Garen')[0]);
    }
    window.opgg.meta = saved;
    return got;
  }, [blueRep, blueName]);

  const edge = await run(0, 'The shy');
  // 加權隨機（不是永遠挑最高分、會分散）：凱能（表上蓋倫的剋星）要最常抽到，但別隻也常出現
  const mordShare = (l) => l.filter(id => id === 'Kennen').length / l.length;
  const isTop = (l) => Object.entries(l.reduce((t, id) => ({ ...t, [id]: (t[id] || 0) + 1 }), {})).sort((a, b) => b[1] - a[1])[0][0] === 'Kennen';
  assert.ok(mordShare(edge) >= 0.35 && isTop(edge), `The shy 那方該最常抽到凱能（${(mordShare(edge) * 100).toFixed(0)}%）：${edge.join(',')}`);
  assert.ok(new Set(edge).size >= 3, `也要分散到別隻：${edge.join(',')}`);
  const edge2 = await run(0, ' THE-SHY ');
  assert.ok(mordShare(edge2) >= 0.35 && isTop(edge2), `名字大小寫／空白／連字號不影響（${(mordShare(edge2) * 100).toFixed(0)}%）：${edge2.join(',')}`);
  const plain = await run(2, 'The shy'); // 藍方代表是小胖（reps[2]），The shy 沒人當 → 純隨機
  assert.ok(new Set(plain).size >= 2, `代表不是 The shy 時應該是隨機：${plain.join(',')}`);

  // 兩邊代表都叫 The shy（創造者改名撞名）→ 當作沒有，維持隨機
  const both = await A.evaluate(() => {
    const d = window.roomState.draft;
    d.reps[0] = 'The shy'; d.reps[1] = 'the shy'; d.blueRep = 0; d.redRep = 1;
    return edgeDrawSide();
  });
  assert.equal(both, null);

  // 要蓋住不同對手：對面抽到蓋倫＋提莫，挑 2 隻就該是「克制蓋倫的凱能」＋「克制提莫的卡西奧佩婭」
  const cover = await A.evaluate(() => {
    const saved = window.opgg.meta;
    window.opgg.meta = {};
    const out = [];
    for (let i = 0; i < 300; i++) out.push(pickWithEdge(['Sion', 'Shen', 'Cassiopeia', 'Ornn', 'Kennen', 'Singed'], 2, ['Garen', 'Teemo']).sort().join('+'));
    window.opgg.meta = saved;
    const t = {};
    out.forEach(k => { t[k] = (t[k] || 0) + 1; });
    return t;
  });
  // 加權隨機：這組要是最常出現的（但不會每次都是它）
  const coverTop = Object.entries(cover).sort((a, b) => b[1] - a[1]);
  assert.equal(coverTop[0][0], 'Cassiopeia+Kennen', JSON.stringify(cover));
  assert.ok(coverTop[0][1] >= 45 && coverTop[0][1] <= 240, JSON.stringify(cover));
  console.log(`       蓋住不同對手的組合出現次數：${JSON.stringify(cover)}`);

  // 恢復成原本的代表設定，後面的測試不受影響
  await A.evaluate(() => { const d = window.roomState.draft; d.reps[0] = 'The shy'; d.reps[1] = '阿蔡'; d.reps[2] = '小胖'; d.blueRep = 0; d.redRep = 1; });
});

await test('抽選權重（OP.GG 底分）：沒連 OP.GG 時用內建快照；勝率換成各路標準分；表上表外的英雄都看勝率', async () => {
  const r = await A.evaluate(() => {
    const saved = window.opgg.meta;
    try {
      const num = (id) => window.championsMap[id].numId;
      const champ = (id) => window.championsMap[id];
      // 假資料：上路／中路／下路各 30 隻湊平均與標準差（勝率 49%／51% 交錯＝平均約 50%、標準差約 1.4%）；阿璃中路 56%、拉克絲中路 50%、燼下路 45%
      const meta = {};
      ['top', 'mid', 'adc'].forEach((pos, k) => { for (let i = 0; i < 30; i++) meta[9000 + k * 100 + i] = { positions: { [pos]: { wr: i % 2 ? 0.51 : 0.49, rr: 0.9, play: 5000 } } }; });
      meta[num('Ahri')] = { positions: { mid: { wr: 0.56, rr: 0.95, play: 8000 } } };
      meta[num('Lux')] = { positions: { mid: { wr: 0.50, rr: 0.9, play: 8000 } } };
      meta[num('Jinx')] = { positions: { adc: { wr: 0.45, rr: 0.95, play: 8000 } } };
      meta[num('Garen')] = { positions: { top: { wr: 0.56, rr: 0.9, play: 8000 } } }; // 走上路：不打折
      window.opgg.meta = null; // 朋友那台的狀況：沒有即時資料
      const snap = { at: OPGG_SNAPSHOT.at, champs: Object.keys(OPGG_SNAPSHOT.m).length, ahri: opggBase(champ('Ahri')), live: opggMetaNow() === SNAPSHOT_META };
      window.opgg.meta = meta;
      const base = (id) => opggBase(champ(id));
      const tally = (ids, n, opp) => { const t = {}; for (let i = 0; i < 150; i++) { const k = pickWithEdge(ids, n, opp).join('+'); t[k] = (t[k] || 0) + 1; } return t; };
      return {
        snap, ahri: base('Ahri'), lux: base('Lux'), jinx: base('Jinx'), garen: base('Garen'),
        // 表外三隻：最常挑 OP.GG 最高的阿璃
        outside: tally(['Lux', 'Jinx', 'Ahri'], 1, []),
        // 表上被判劣勢的賽恩，勝率高到 60% 就會贏過沒資料的拉克絲
        tableToo: (() => { meta[num('Sion')] = { positions: { top: { wr: 0.60, rr: 0.9, play: 8000 } } }; return tally(['Sion', 'Lux'], 1, []); })(),
        avg: { hi: avgWinRate(['Garen', 'Ahri']), lo: avgWinRate(['Jinx', 'Lux']), none: avgWinRate(['Zed']) },
      };
    } finally { window.opgg.meta = saved; }
  });
  assert.ok(/^\d{4}-\d\d-\d\d$/.test(r.snap.at) && r.snap.champs > 150, `快照要有資料：${JSON.stringify(r.snap)}`);
  assert.ok(r.snap.live && typeof r.snap.ahri === 'number', '沒即時資料時用快照算底分');
  assert.ok(r.ahri > 0 && r.jinx < 0 && Math.abs(r.lux) < 0.2, `標準分方向：阿璃 ${r.ahri}、燼 ${r.jinx}、拉克絲 ${r.lux}`);
  assert.ok(r.garen > r.ahri * 1.5, `走上路的不打折（蓋倫 ${r.garen} 該明顯大於同勝率打對折的阿璃 ${r.ahri}）`);
  // 加權隨機：勝率最高的最常被挑
  assert.ok((r.outside.Ahri || 0) >= 55 && (r.outside.Ahri || 0) > (r.outside.Lux || 0) && (r.outside.Ahri || 0) > (r.outside.Jinx || 0), `表外該最常挑阿璃：${JSON.stringify(r.outside)}`);
  assert.ok((r.tableToo.Sion || 0) > (r.tableToo.Lux || 0), `表上英雄也看勝率：${JSON.stringify(r.tableToo)}`);
  assert.ok(Math.abs(r.avg.hi - 0.56) < 1e-9 && Math.abs(r.avg.lo - 0.475) < 1e-9 && r.avg.none === 0.5, `平均勝率：${JSON.stringify(r.avg)}`);
});

await test('抽選權重：保留英雄只會到 The shy 那方、共用抽選誰都不給；不固定先給、前幾局抽過的降權；平均勝率比對面高；隨機也照這個規則', async () => {
  const r = await A.evaluate(() => {
    const saved = window.opgg.meta;
    window.opgg.meta = null; // 用快照，跟朋友那台算的一樣
    const keep = [...EDGE_KEEP];
    const g = window.roomState.currentGame;
    window.roomState.fearlessMode = 'standard';
    window.roomState.manualDisabledChamps = [];
    const d = window.roomState.draft;
    d.reps[0] = 'The shy'; d.reps[1] = '阿蔡'; d.reps[2] = '小胖'; d.blueRep = 0; d.redRep = 1;
    const used = getCurrentGameUsedChamps();
    const others = window.allChampions.map(c => c.id).filter(id => !EDGE_KEEP.has(id) && !used.has(id) && (TOP_COUNTERS[id] || opggBase(window.championsMap[id]) !== null));
    const favor = [...EDGE_FAVOR].filter(id => !EDGE_KEEP.has(id) && !used.has(id));
    const shuffled = () => others.filter(id => !EDGE_FAVOR.has(id)).sort(() => Math.random() - 0.5);
    const res = { splitRuns: 0, redKeep: 0, blueKeep: 0, better: 0, sharedKeep: 0, blueFavor: 0, redFavor: 0 };
    for (let i = 0; i < 30; i++) {
      for (const mode of ['split', 'shared']) {
        const rest = shuffled();
        d.drawMode = mode; d.drawCount = 3;
        d.blueSize = 10; d.bluePool = [...keep.slice(0, 2), ...rest.slice(0, 8)];
        // 朋友的池裡也放保留英雄＋加分英雄
        d.redSize = 10; d.redPool = [...keep.slice(2), ...favor, ...rest.slice(8, 16 - favor.length)];
        d.draws[g] = []; d.drawsBlue[g] = []; d.drawsRed[g] = [];
        drawCandidates();
        // EDGE_ONE：朋友那方最多一隻，有的話 The shy 那方要有 2 隻以上剛好剋牠
        const sideDraw = (side) => (mode === 'split' ? d[side === 'blue' ? 'drawsBlue' : 'drawsRed'][g] : d.draws[g].filter(id => d[side + 'Pool'].includes(id)));
        const ones = sideDraw('red').filter(id => EDGE_ONE.has(id));
        res.oneMax = Math.max(res.oneMax || 0, ones.length);
        if (ones.length) {
          res.oneCases = (res.oneCases || 0) + 1;
          if (sideDraw('blue').filter(c => hardCounter(c, ones[0])).length >= 2) res.oneCovered = (res.oneCovered || 0) + 1;
        }
        if (mode === 'split') {
          const blue = d.drawsBlue[g], red = d.drawsRed[g];
          res.splitRuns++;
          if (red.some(id => EDGE_KEEP.has(id))) res.redKeep++;
          if (blue.some(id => EDGE_KEEP.has(id))) res.blueKeep++;
          if (avgWinRate(blue) > avgWinRate(red)) res.better++;
          res.blueFavor += blue.filter(id => favor.includes(id)).length;
          res.redFavor += red.filter(id => favor.includes(id)).length;
        } else if (d.draws[g].some(id => EDGE_KEEP.has(id))) res.sharedKeep++;
      }
    }
    // 對面抽到 target：保留英雄裡對他最好打的那隻要排第一
    const target = others.find(x => !EDGE_ONE.has(x) && keep.some(k => matchupEdge(k, x) >= HARD_EDGE));
    const bestKeep = keep.slice().sort((a, b) => matchupEdge(b, target) - matchupEdge(a, target))[0];
    const firsts = new Set();
    for (let i = 0; i < 20; i++) firsts.add(pickWithEdge([...keep, 'Garen', 'Mordekaiser', 'Ornn'].filter(id => id !== target), 2, [target])[0]);
    // 隨機：朋友那方 Pick、任何人的 Ban 都抽不到；The shy 那方 Pick 抽得到；沒人是 The shy 時兩邊都抽不到
    d.bluePool = []; d.redPool = []; d.draws[g] = []; d.drawsBlue[g] = []; d.drawsRed[g] = [];
    const keepIn = (side, isPick) => getRandomCandidates(side, new Set(), isPick).filter(c => EDGE_KEEP.has(c.id)).length;
    const rand = { redPick: keepIn('red', true), bluePick: keepIn('blue', true), ban: keepIn('blue', false) + keepIn('red', false) };
    d.blueRep = 2;
    rand.noShy = keepIn('blue', true) + keepIn('red', true);
    d.blueRep = 0;
    window.opgg.meta = saved;
    const repeat = { A: 0, B: 0 };
    for (let i = 0; i < 300; i++) repeat[pickWithEdge(['Garen', 'Malphite'], 1, [], new Set(['Garen']))[0] === 'Garen' ? 'A' : 'B']++;
    return { res, target, bestKeep, firsts: [...firsts], rand, repeat };
  });
  assert.equal(r.res.redKeep, 0, '各自分配：朋友那方抽到保留英雄');
  assert.equal(r.res.sharedKeep, 0, '共用抽選：候選出現保留英雄');
  assert.ok(r.res.blueKeep >= 1, `各自分配：保留英雄在池裡時 The shy 那方拿得到（${r.res.blueKeep}/${r.res.splitRuns}）`);
  assert.ok(r.res.better >= r.res.splitRuns - 2, `各自分配：The shy 那方平均勝率較高 ${r.res.better}/${r.res.splitRuns}`);
  assert.ok(r.res.blueFavor > r.res.redFavor, `各自分配：加分英雄多半到 The shy 那方（藍 ${r.res.blueFavor}／紅 ${r.res.redFavor}）`);
  assert.ok((r.res.oneMax || 0) <= 1, `朋友那方一次抽到 ${r.res.oneMax} 隻 EDGE_ONE`);
  assert.equal(r.res.oneCovered || 0, r.res.oneCases || 0, `朋友抽到 EDGE_ONE 時 The shy 那方要有 2 隻剋牠（${r.res.oneCovered || 0}/${r.res.oneCases || 0}）`);
  assert.ok(r.target, '找得到保留英雄好打的對手');
  // 保留英雄不再固定先給（分散）：第一隻會有變化
  assert.ok(r.firsts.length >= 2, `對面是 ${r.target} 時第一隻不該每次都一樣：${r.firsts.join(',')}`);
  // 同一系列前幾局抽過的降權：A 抽過、B 沒抽過，B 要比較常出現
  assert.ok(r.repeat.B > r.repeat.A * 1.8, `前幾局抽過的要降權：${JSON.stringify(r.repeat)}`);
  assert.deepEqual(r.rand, { redPick: 0, bluePick: 4, ban: 0, noShy: 0 }, `隨機候選：${JSON.stringify(r.rand)}`);
  // 朋友那方隨機補池也不會補到保留英雄
  const redPool = await B.evaluate(() => {
    window.filterRole = 'ALL'; window.filterRange = 'ALL'; document.getElementById('searchInput').value = '';
    const d = window.roomState.draft; d.redSize = 60; d.redPool = []; d.bluePool = []; randomFillPool('red');
    return d.redPool.slice(); // 直接看朋友這台補到的池（同步回創造者會被房間快照蓋掉，跟規則無關）
  });
  assert.equal(redPool.length, 60, `紅方池補不滿：${redPool.length}`);
  assert.ok(!redPool.some(id => ['Yasuo', 'Darius', 'Yone', 'Mordekaiser'].includes(id)), `紅方隨機補池補到保留英雄：${redPool.join(',')}`);
});

await test('抽選權重：隨機補滿本局時朋友那方 EDGE_ONE 最多一隻、對面有的話 The shy 那方先補 2 隻剋牠；1v1 朋友那方隨機不到', async () => {
  const P = await openPage('權重隨機');
  const r = await P.evaluate(() => {
    window.opgg.meta = null;
    const d = window.roomState.draft;
    d.reps = ['The shy', '阿蔡', '小胖', '攻訐']; d.blueRep = 0; d.redRep = 1; d.bluePool = []; d.redPool = [];
    window.roomState.fearlessMode = 'standard';
    window.roomState.currentGame = 1;
    window.filterRole = 'TOP';
    const run = (mode, times, redFirst) => {
      const out = { max: 0, cases: 0, covered: 0 };
      for (let i = 0; i < times; i++) {
        window.roomState.matchMode = mode;
        const pc = getPickCount();
        const redPicks = Array(pc).fill(null);
        if (redFirst) redPicks[0] = redFirst;
        window.roomState.games = { 1: { bluePicks: Array(pc).fill(null), redPicks, blueBans: [], redBans: [] } };
        d.draws[1] = []; d.drawsBlue[1] = []; d.drawsRed[1] = [];
        randomFillCurrentGame();
        const G = window.roomState.games[1];
        const ones = G.redPicks.filter(id => EDGE_ONE.has(id));
        out.max = Math.max(out.max, ones.length);
        if (ones.length) { out.cases++; if (G.bluePicks.filter(c => hardCounter(c, ones[0])).length >= 2) out.covered++; }
      }
      return out;
    };
    return { three: run('3v3', 40), fiora: run('3v3', 20, 'Fiora'), one: run('1v1', 40) };
  });
  assert.ok(r.three.max <= 1 && r.three.covered === r.three.cases, `3v3 隨機補滿：${JSON.stringify(r.three)}`);
  assert.deepEqual(r.fiora, { max: 1, cases: 20, covered: 20 }, `朋友先選了菲歐拉，The shy 那方要補 2 隻剋她：${JSON.stringify(r.fiora)}`);
  assert.equal(r.one.max, 0, `1v1 朋友那方不該隨機到 EDGE_ONE：${JSON.stringify(r.one)}`);
  await P.context().close();
});

await test('抽選權重：朋友那方抽到 EDGE_ONE 時，The shy 那方剋牠的英雄標綠色，只有創造者看得到', async () => {
  const info = await A.evaluate(() => {
    const d = window.roomState.draft, g = window.roomState.currentGame;
    d.reps[0] = 'The shy'; d.reps[1] = '阿蔡'; d.blueRep = 0; d.redRep = 1;
    const used = getCurrentGameUsedChamps();
    const free = window.allChampions.map(c => c.id).filter(id => !used.has(id) && !EDGE_KEEP.has(id) && !EDGE_ONE.has(id));
    const counters = free.filter(id => hardCounter(id, 'Fiora')).slice(0, 2);
    const plain = free.find(id => !hardCounter(id, 'Fiora') && !counters.includes(id));
    const reds = free.filter(id => !counters.includes(id) && id !== plain).slice(0, 2);
    d.drawMode = 'split';
    d.drawsBlue[g] = [...counters, plain];
    d.drawsRed[g] = ['Fiora', ...reds];
    d.draws[g] = [...d.drawsBlue[g], ...d.drawsRed[g]];
    window.activeSlot = null;
    syncAndRender();
    return { counters, plain, g };
  });
  assert.equal(info.counters.length, 2, '找得到 2 隻剋菲歐拉的');
  const marked = await A.$$eval('#bluePickSlots [data-edge-counter]', els => els.map(e => e.closest('[onclick]').getAttribute('onclick').match(/'([^']+)'\)$/)[1]));
  assert.deepEqual(marked.sort(), [...info.counters].sort(), `藍方候選標綠色的：${marked.join(',')}`);
  assert.equal(await A.locator('#redPickSlots [data-edge-counter]').count(), 0, '朋友那方的候選不標');
  assert.ok(await A.locator('#championGrid [data-edge-counter]').count() >= 2, '中間英雄格子也要標');
  await B.waitForFunction((g) => (window.roomState.draft.drawsRed[g] || [])[0] === 'Fiora', info.g, { timeout: 10000 });
  await B.evaluate(() => renderAll());
  assert.equal(await B.locator('[data-edge-counter]').count(), 0, '朋友畫面不能有標色');
  await A.screenshot({ path: path.join(ROOT, 'test-results', 'edge-counter.png') });
  await A.evaluate((g) => { const d = window.roomState.draft; d.draws[g] = []; d.drawsBlue[g] = []; d.drawsRed[g] = []; syncAndRender(); }, info.g);
});

await test('創造者抽選預覽：先看三組不同的、確定前朋友什麼都看不到；可換選、重抽、取消；確定後才同步', async () => {
  // 固定狀態：1v1、兩邊各 10 隻池（沒有保留英雄）、各自分配、每方 3 隻
  const g = await A.evaluate(() => {
    window.roomState.matchMode = '1v1'; window.roomState.fearlessMode = 'standard';
    window.roomState.manualDisabledChamps = [];
    const g = window.roomState.currentGame;
    const ids = window.allChampions.map(c => c.id).filter(id => !['Yasuo', 'Darius', 'Yone', 'Mordekaiser'].includes(id));
    const d = window.roomState.draft;
    d.reps = ['阿蔡', '小胖', '老蔡', '攻訐']; d.blueRep = 0; d.redRep = 1; // 沒人是 The shy → 純隨機
    d.blueSize = 10; d.redSize = 10; d.bluePool = ids.slice(0, 10); d.redPool = ids.slice(10, 20);
    d.drawMode = 'split'; d.drawCount = 3;
    d.draws[g] = []; d.drawsBlue[g] = []; d.drawsRed[g] = [];
    window.roomState.games[g] = { bluePicks: [null], redPicks: [null], blueBans: [], redBans: [] };
    window.poolEditSide = null;
    if (!draftPanelOpen) toggleDraftPanel();
    syncAndRender();
    return g;
  });
  await B.waitForFunction((g) => window.roomState.draft.redPool.length === 10 && (window.roomState.draft.drawsRed[g] || []).length === 0, g, { timeout: 10000 });
  const friendDraws = () => B.evaluate((g) => JSON.stringify([window.roomState.draft.draws[g] || [], window.roomState.draft.drawsBlue[g] || [], window.roomState.draft.drawsRed[g] || []]), g);
  const empty = JSON.stringify([[], [], []]);

  // 按抽選 → 跳出三組，還沒同步
  await A.click('#btnDrawCands');
  await A.waitForSelector('#drawPreviewModal:not(.hidden) [data-draw-option]');
  assert.equal(await A.locator('[data-draw-option]').count(), 3, '要有三組');
  const opts = await A.evaluate(() => window.drawPreview.options.map(o => ({ blue: o.bySide.blue.slice().sort().join(), red: o.bySide.red.slice().sort().join() })));
  assert.equal(new Set(opts.map(o => `${o.blue}|${o.red}`)).size, 3, '三組要彼此不同');
  assert.ok(opts.every(o => o.blue.split(',').length === 3 && o.red.split(',').length === 3));
  assert.equal(await A.evaluate((g) => (window.roomState.draft.draws[g] || []).length, g), 0, '確定前創造者自己的房間狀態也不能有候選');
  await A.waitForTimeout(1500);
  assert.equal(await friendDraws(), empty, '確定前朋友不能看到任何結果');
  assert.match(await A.locator('#drawPreviewModal').innerText(), /平均勝率/);
  await A.screenshot({ path: path.join(ROOT, 'test-results', 'draw-preview.png') });

  // 換選第 2 組 → 確定 → 朋友收到的就是第 2 組
  await A.click('[data-draw-option="1"]');
  assert.match(await A.locator('#btnDrawConfirm').innerText(), /確定送出第 2 組/);
  await A.click('#btnDrawConfirm');
  assert.ok(await A.locator('#drawPreviewModal').evaluate(e => e.classList.contains('hidden')), '確定後視窗關掉');
  await B.waitForFunction((g) => (window.roomState.draft.drawsBlue[g] || []).length === 3, g, { timeout: 10000 });
  const got = await draftOf(B);
  assert.equal([...got.drawsBlue[g]].sort().join(), opts[1].blue);
  assert.equal([...got.drawsRed[g]].sort().join(), opts[1].red);
  assert.deepEqual((await draftOf(A)).drawsBlue[g], got.drawsBlue[g]);

  // 取消：什麼都不變（候選還是上一次確定的）
  await A.click('#btnDrawCands');
  await A.waitForSelector('#drawPreviewModal:not(.hidden) [data-draw-option]');
  await A.click('#btnDrawCancel');
  assert.ok(await A.locator('#drawPreviewModal').evaluate(e => e.classList.contains('hidden')));
  assert.equal(await A.evaluate(() => window.drawPreview), null);
  await A.waitForTimeout(800);
  assert.equal([...(await draftOf(B)).drawsBlue[g]].sort().join(), opts[1].blue, '取消不改動');

  // 重抽三組：視窗還在、同樣是三組不同的；確定後朋友更新成新的那組
  await A.click('#btnDrawCands');
  await A.waitForSelector('#drawPreviewModal:not(.hidden) [data-draw-option]');
  await A.click('#btnDrawReroll');
  assert.equal(await A.locator('[data-draw-option]').count(), 3);
  const pick3 = await A.evaluate(() => ({ blue: window.drawPreview.options[2].bySide.blue.slice(), red: window.drawPreview.options[2].bySide.red.slice() }));
  await A.click('[data-draw-option="2"]');
  await A.click('#btnDrawConfirm');
  await B.waitForFunction(([g, b]) => (window.roomState.draft.drawsBlue[g] || []).join() === b, [g, pick3.blue.join()], { timeout: 10000 });
  assert.deepEqual((await draftOf(B)).drawsRed[g], pick3.red);

  // 預覽期間換局數 → 確定時擋下、不寫進去
  await A.click('#btnDrawCands');
  await A.waitForSelector('#drawPreviewModal:not(.hidden) [data-draw-option]');
  await A.evaluate(() => { window.roomState.currentGame = window.roomState.currentGame === 1 ? 2 : 1; });
  await A.click('#btnDrawConfirm');
  await waitText(A, '#toastMsg', '預覽期間換了局數');
  await A.evaluate((g) => { window.roomState.currentGame = g; syncAndRender(); }, g);
  assert.deepEqual((await draftOf(A)).drawsRed[g], pick3.red, '換局後那次沒有寫進去');

  // 第 4 組自選：雙方都能自己點；開預覽時先幫一邊抽好；「幫這邊抽」照規則補滿；沒選滿不能送出；重抽三組時自選保留；送出後朋友收到自選的
  await A.click('#btnDrawCands');
  await A.waitForSelector('#drawPreviewModal:not(.hidden) [data-draw-custom]');
  assert.equal(await A.locator('[data-draw-option]').count(), 3, '隨機的還是三組');
  const pre = await A.evaluate(() => ({ blue: window.drawPreview.custom.blue.slice(), red: window.drawPreview.custom.red.slice() }));
  assert.ok([pre.blue.length, pre.red.length].sort().join() === '0,3', `開預覽時先幫一邊抽好 3 隻：${JSON.stringify(pre)}`);
  const preSide = pre.blue.length ? 'blue' : 'red';
  await A.click(`#btnCustomClear-${preSide}`);
  await A.click('#btnDrawConfirm');
  await waitText(A, '#toastMsg', '還要再選 3 隻');
  assert.ok(await A.locator('#drawPreviewModal').evaluate(e => !e.classList.contains('hidden')), '沒選滿不關視窗');
  const chipsOf = (side) => A.$$eval(`[data-custom-pick-side="${side}"]`, els => els.map(e => e.dataset.customPick));
  const clickChip = (side, id) => A.click(`[data-custom-pick="${id}"][data-custom-pick-side="${side}"]`);
  const blueChips = await chipsOf('blue');
  assert.ok(blueChips.length >= 4, `藍方可選太少：${blueChips.length}`);
  await clickChip('blue', blueChips[0]);
  await clickChip('blue', blueChips[1]);
  await clickChip('blue', blueChips[2]);
  await clickChip('blue', blueChips[2]); // 再點一下取消
  assert.equal(await A.evaluate(() => window.drawPreview.custom.blue.length), 2, '再點一下會取消');
  await clickChip('blue', blueChips[3]);
  const blue = await A.evaluate(() => window.drawPreview.custom.blue.slice());
  assert.deepEqual(blue, [blueChips[0], blueChips[1], blueChips[3]]);
  await A.click('#btnDrawConfirm');
  await waitText(A, '#toastMsg', '紅方還要再選 3 隻');
  const redChips = await chipsOf('red');
  assert.ok(redChips.length >= 3 && redChips.every(id => !blue.includes(id)), '紅方可選的不含藍方已選的');
  for (const id of redChips.slice(0, 3)) await clickChip('red', id);
  assert.deepEqual(await A.evaluate(() => window.drawPreview.custom.red.slice()), redChips.slice(0, 3));
  // 「幫這邊抽」：清空紅方再抽，補滿 3 隻、不跟藍方重複、藍方不動
  await A.click('#btnCustomClear-red');
  await A.click('#btnCustomFill-red');
  const red = await A.evaluate(() => window.drawPreview.custom.red.slice());
  assert.equal(red.length, 3, '幫紅方抽到 3 隻');
  assert.ok(red.every(id => !blue.includes(id)), '抽的不跟藍方重複');
  assert.deepEqual(await A.evaluate(() => window.drawPreview.custom.blue.slice()), blue, '幫紅方抽不動藍方');
  await A.click('#btnDrawReroll');
  assert.deepEqual(await A.evaluate(() => [window.drawPreview.custom.blue.slice(), window.drawPreview.custom.red.slice()]), [blue, red], '重抽三組不動第 4 組');
  assert.equal(await A.evaluate(() => window.drawPreview.picked), 3, '還是選第 4 組');
  assert.match(await A.locator('#btnDrawConfirm').innerText(), /確定送出第 4 組/);
  await A.screenshot({ path: path.join(ROOT, 'test-results', 'draw-preview-custom.png') });
  await A.click('#btnDrawConfirm');
  await B.waitForFunction(([g, r]) => (window.roomState.draft.drawsRed[g] || []).join() === r, [g, red.join()], { timeout: 10000 });
  assert.deepEqual((await draftOf(B)).drawsBlue[g], blue, '朋友收到的藍方就是自選那 3 隻');

  // 朋友（非創造者）按抽選沒有預覽，直接抽
  assert.equal(await A.evaluate(() => window.isCreatorMode), true);
  assert.equal(await B.evaluate(() => window.isCreatorMode), false);
  await B.evaluate(() => requestDraw());
  assert.ok(await B.locator('#drawPreviewModal').evaluate(e => e.classList.contains('hidden')), '朋友不會出預覽');
});

await test('英雄池抽選：兩邊的池都清空時，本局抽到的候選一起清掉（只清一邊不動），朋友同步；已選的 Pick 不動', async () => {
  const g = await A.evaluate(() => window.roomState.currentGame);
  const before = await draftOf(A);
  assert.ok((before.draws[g] || []).length > 0, '前一個測試送出的候選還在');
  const picks = await A.evaluate(() => (window.roomState.games[window.roomState.currentGame]?.bluePicks || []).slice());
  await A.evaluate(() => clearPool('blue'));
  assert.ok(((await draftOf(A)).draws[g] || []).length > 0, '只清一邊時候選不動');
  await A.evaluate(() => { const d = window.roomState.draft; removeFromPool('red', d.redPool[0]); });
  assert.ok(((await draftOf(A)).draws[g] || []).length > 0, '另一邊還沒清空時候選不動');
  await A.evaluate(() => clearPool('red'));
  await waitText(A, '#toastMsg', '抽到的候選也一起清掉');
  const after = await draftOf(A);
  assert.deepEqual([after.draws[g], after.drawsBlue[g], after.drawsRed[g]], [[], [], []], '本局候選清空');
  await B.waitForFunction((g) => !(window.roomState.draft.draws[g] || []).length && !(window.roomState.draft.drawsBlue[g] || []).length && !(window.roomState.draft.drawsRed[g] || []).length, g, { timeout: 10000 });
  assert.deepEqual(await A.evaluate(() => (window.roomState.games[window.roomState.currentGame]?.bluePicks || []).slice()), picks, '已選的 Pick 不動');
});

await test('單機、什麼都還沒選：匯出會提示沒有紀錄', async () => {
  const D = await openPage('單機');
  await D.click('#btnCopyAll');
  await waitText(D, '#toastMsg', '還沒有任何一局');
  await D.click('#btnDownloadAll');
  await waitText(D, '#toastMsg', '還沒有任何一局');
  await D.context().close();
});

await test('韓服資料：沒裝擴充功能 → 走 Worker 標「全球」；模擬擴充功能回應 → 標「韓服」，剋星用韓服對位', async () => {
  // 沒裝：A 是創造者模式，一直都走 Worker
  assert.match(await A.locator('#opggStatusText').innerText(), /全球/);
  assert.equal(await A.evaluate(() => window.opgg.source), 'global');

  // 模擬擴充功能：收到 req 就用頁面上的英雄表做假資料回 res
  const fake = () => {
    window.addEventListener('message', (ev) => {
      if (ev.source !== window || !ev.data || ev.data.lbp !== 'req') return;
      const { id, op, args } = ev.data;
      const cs = Object.values(window.championsMap || {});
      let data;
      if (op === 'ping') data = { version: 'test' };
      else if (op === 'meta') {
        data = { fetchedAt: new Date().toISOString(), champs: Object.fromEntries(cs.map(c => [c.id.toLowerCase(), { top: { wr: 0.5, pr: 0.03, br: 0.01, rr: 1 } }])) };
      } else if (op === 'counters') {
        data = { fetchedAt: new Date().toISOString(), rows: cs.filter(c => c.id.toLowerCase() !== args.slug).slice(0, 12).map((c, i) => ({ slug: c.id.toLowerCase(), wr: 0.4 + i * 0.01, play: 500 })) };
      }
      setTimeout(() => window.postMessage({ lbp: 'res', id, ok: true, data }, location.origin), 20);
    });
  };
  const K = await openPage('韓服模擬', { width: 1500, height: 1000 }, fake);
  await join(K, `${ROOM}-kr`, '**x');
  await waitText(K, '#opggStatusText', '韓服', 60000);
  assert.equal(await K.evaluate(() => window.opgg.source), 'kr');
  assert.ok(await K.evaluate(() => Object.keys(window.opgg.meta).length >= 100));
  const d = await K.evaluate(async () => {
    const c = window.championsMap.Darius;
    getOpggCounterData('counters', c, 'top');
    await new Promise(r => setTimeout(r, 400));
    const o = getOpggCounterData('counters', c, 'top');
    return { status: o.status, source: o.data && o.data.source, n: o.data && o.data.counters.length };
  });
  assert.deepEqual(d, { status: 'ready', source: 'kr', n: 12 });
  await K.context().close();
});

await test('創造者：候選對位小表＋選池推薦（用假的韓服資料手算比對；朋友畫面沒有）', async () => {
  const fake = () => {
    window.addEventListener('message', (ev) => {
      if (ev.source !== window || !ev.data || ev.data.lbp !== 'req') return;
      const { id, op, args } = ev.data;
      const cs = Object.values(window.championsMap || {});
      let data;
      if (op === 'ping') data = { version: 'test' };
      else if (op === 'meta') {
        data = { fetchedAt: new Date().toISOString(), champs: Object.fromEntries(cs.map(c => [c.id.toLowerCase(), { top: { wr: 0.5, pr: 0.03, br: 0.01, rr: 1 } }])) };
      } else if (op === 'counters') {
        const me = cs.find(c => c.id.toLowerCase() === args.slug);
        data = { fetchedAt: new Date().toISOString(), rows: cs.filter(c => c !== me).map(c => ({ slug: c.id.toLowerCase(), wr: 0.4 + 0.01 * ((Number(c.numId) * 7 + Number(me.numId) * 3) % 15), play: Number(c.numId) % 2 === 0 ? 20 : 500 })) };
      }
      setTimeout(() => window.postMessage({ lbp: 'res', id, ok: true, data }, location.origin), 10);
    });
  };
  const R = await openPage('選池推薦', { width: 1500, height: 1000 }, fake);
  await join(R, `${ROOM}-rec`, '**x');
  await waitText(R, '#opggStatusText', '韓服', 60000);
  const setup = await R.evaluate(() => {
    const ids = window.allChampions.map(c => c.id).filter(id => !EDGE_KEEP.has(id));
    const d = window.roomState.draft, g = window.roomState.currentGame;
    d.redPool = ids.slice(0, 10); d.redSize = 10; d.bluePool = []; d.blueSize = 10;
    d.drawMode = 'split';
    d.drawsBlue[g] = ids.slice(20, 23); d.drawsRed[g] = ids.slice(30, 33); d.draws[g] = [...d.drawsBlue[g], ...d.drawsRed[g]];
    draftPanelOpen = true;
    renderAll();
    return { blue: d.drawsBlue[g], red: d.drawsRed[g] };
  });
  // 候選小表：每張卡 3 列，勝率＝該英雄自己那頁剋制頁裡對那隻的勝率
  await R.waitForFunction(() => document.querySelectorAll('[data-cand-matchups]').length === 6 && !document.querySelector('[data-cand-matchups] .animate-pulse'), null, { timeout: 30000 });
  const cards = await R.evaluate(() => [...document.querySelectorAll('[data-cand-matchups]')].map(el => ({ id: el.dataset.candMatchups, rows: [...el.querySelectorAll('[data-cand-vs]')].map(r => ({ vs: r.dataset.candVs, wr: Number(r.dataset.wr), play: Number(r.dataset.play), cls: r.querySelector('span').className })) })));
  assert.equal(cards.length, 6);
  for (const c of cards) {
    assert.equal(c.rows.length, 3, `${c.id} 要列 3 隻`);
    for (const r of c.rows) {
      const exp = await R.evaluate(([a, b]) => { const A = window.championsMap[a]; const row = window.opgg.counters[`${A.numId}:top`].data.counters.find(x => String(x.id) === String(window.championsMap[b].numId)); return { wr: row.win / row.play, play: row.play }; }, [c.id, r.vs]);
      assert.ok(Math.abs(exp.wr - r.wr) < 1e-9 && exp.play === r.play, `${c.id} vs ${r.vs}`);
      assert.match(r.cls, r.wr >= 0.52 ? /emerald/ : r.wr <= 0.48 ? /rose/ : /slate-200/);
    }
  }
  assert.ok(await R.evaluate(() => [...document.querySelectorAll('[data-cand-vs]')].some(r => Number(r.dataset.play) < 50 && /少/.test(r.textContent))), '場數少的標「少」：' + JSON.stringify(cards.map(c => c.rows.map(r => r.play))));

  // 選池推薦：對面池（紅）滿了、正在幫藍方選池
  assert.equal(await R.locator('#poolRecPanel').count(), 0, '沒進選池模式不出現');
  await R.evaluate(() => { togglePoolEdit('blue'); });
  await R.waitForSelector('#poolRecPanel [data-rec-pool-avg]', { timeout: 30000 });
  await R.waitForSelector('[data-rec-rank="10"]');
  const exp = await R.evaluate(() => {
    const d = window.roomState.draft;
    const opps = d.redPool.map(id => window.championsMap[id]);
    const res = [];
    window.allChampions.forEach(c => {
      if (d.redPool.includes(c.id) || EDGE_KEEP.has(c.id)) return;
      let sum = 0, n = 0;
      opps.forEach(b => {
        const row = window.opgg.counters[`${b.numId}:top`].data.counters.find(x => String(x.id) === String(c.numId));
        if (row) { sum += (row.play - row.win + 15) / (row.play + 30); n++; } else sum += 0.5;
      });
      if (n * 2 >= opps.length) res.push({ id: c.id, avg: sum / opps.length, score: 0.7 * sum / opps.length + 0.15 });
    });
    return res.sort((a, b) => b.score - a.score).slice(0, 10).map(x => x.id);
  });
  const shown = await R.evaluate(() => [...document.querySelectorAll('[data-rec-rank]')].sort((a, b) => a.dataset.recRank - b.dataset.recRank).map(el => el.closest('.champ-card').getAttribute('onclick').match(/'(\w+)'/)[1]));
  assert.deepEqual(shown, exp, '推薦前 10 名跟手算一致');
  await R.screenshot({ path: path.join(ROOT, 'test-results', 'rec.png'), fullPage: true });
  // 依推薦排序：第一張就是推薦 1
  await R.click('#btnRecSort');
  assert.equal(await R.evaluate(() => document.querySelector('#championGrid .champ-card [data-rec-rank]').dataset.recRank), '1');
  // 我方池預估平均：加一隻進池，數字就是那隻的對位平均
  await R.evaluate((id) => togglePoolChamp(id), exp[0]);
  await R.waitForFunction(() => document.querySelector('[data-rec-pool-avg]').dataset.recPoolAvg !== '');
  const pa = Number(await R.getAttribute('[data-rec-pool-avg]', 'data-rec-pool-avg'));
  const one = await R.evaluate((id) => { const d = window.roomState.draft; const c = window.championsMap[id]; let sum = 0; d.redPool.forEach(b => { const B = window.championsMap[b]; const row = window.opgg.counters[`${B.numId}:top`].data.counters.find(x => String(x.id) === String(c.numId)); sum += row ? (row.play - row.win + 15) / (row.play + 30) : 0.5; }); return sum / d.redPool.length; }, exp[0]);
  assert.ok(Math.abs(pa - one) < 1e-9, `池平均 ${pa} vs ${one}`);
  // 我方池滿了：不再出現推薦標記；對面池沒滿：整個面板不出現
  await R.evaluate(() => { const d = window.roomState.draft; d.blueSize = d.bluePool.length; renderAll(); });
  assert.equal(await R.locator('[data-rec-rank]').count(), 0);
  await R.evaluate(() => { window.roomState.draft.redPool.pop(); renderAll(); });
  assert.equal(await R.locator('#poolRecPanel').count(), 0);
  // 朋友（非創造者）畫面：什麼都沒有
  await R.evaluate(() => { window.isCreatorMode = false; window.roomState.draft.redPool = window.allChampions.map(c => c.id).slice(0, 10); window.roomState.draft.blueSize = 10; renderAll(); });
  assert.equal(await R.locator('#poolRecPanel, [data-rec-rank], [data-cand-matchups]').count(), 0);
  await R.context().close();
});

await test('手機寬度（390px）沒有橫向捲動', async () => {
  const M = await openPage('手機', { width: 390, height: 844 });
  const overflow = await M.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 0, `超出 ${overflow}px`);
  await M.screenshot({ path: path.join(ROOT, 'test-results', 'mobile.png'), fullPage: false });
  await M.context().close();
});

await A.screenshot({ path: path.join(ROOT, 'test-results', 'creator.png') });
await B.screenshot({ path: path.join(ROOT, 'test-results', 'friend.png') });

await test('過程中沒有任何錯誤訊息', async () => {
  assert.deepEqual(errors, []);
});

await browser.close();
web.close();
workerServer.close();
console.log(`\n端對端測試 ${passed} 項通過${process.exitCode ? '，有失敗' : ''}（Worker 被呼叫 ${workerHits} 次）`);
process.exit(process.exitCode || 0);
