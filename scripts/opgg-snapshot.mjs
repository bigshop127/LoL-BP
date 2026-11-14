// 把 OP.GG 數據存成離線快照，寫進 index.html 的 @snapshot-begin／@snapshot-end 之間
// 頁面沒連 OP.GG（非創造者模式）時用這份；OP.GG 改版本後重跑一次再 commit
// 用法：npm run snapshot
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.html');
const WORKER = (process.env.OPGG_WORKER || 'https://lol-bp-opgg.bigshop127.workers.dev').replace(/\/$/, '');
const ORIGIN = 'https://bigshop127.github.io'; // Worker 只接受這個來源

async function get(p) {
  const res = await fetch(WORKER + p, { headers: { Origin: ORIGIN } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${p}：${j.error || `HTTP ${res.status}`}`);
  return j;
}

const html = await readFile(FILE, 'utf8');
const begin = html.indexOf('// @snapshot-begin'), end = html.indexOf('// @snapshot-end');
if (begin < 0 || end < begin) throw new Error('index.html 找不到 @snapshot-begin／@snapshot-end');
// 要存上路對位的英雄：EDGE_KEEP＋EDGE_FAVOR
const setOf = (name) => {
  const m = html.match(new RegExp(`const ${name} = new Set\\((\\[[^\\]]*\\])\\)`));
  if (!m) throw new Error(`index.html 找不到 ${name}`);
  return JSON.parse(m[1].replace(/'/g, '"'));
};
const keep = [...new Set([...setOf('EDGE_KEEP'), ...setOf('EDGE_FAVOR')])];

const meta = await get('/meta');
const m = {};
for (const [id, e] of Object.entries(meta.champions || {})) {
  m[id] = Object.fromEntries(Object.entries(e.positions || {}).map(([pos, p]) => [pos, [p.wr, p.play, p.rr]]));
}
if (Object.keys(m).length < 150) throw new Error(`OP.GG 只回 ${Object.keys(m).length} 隻英雄，資料不完整，不寫入`);

const idOfKey = Object.fromEntries(Object.entries(meta.champions).map(([id, e]) => [e.key, id]));
const k = {};
for (const key of keep) {
  const id = idOfKey[key];
  if (!id) throw new Error(`OP.GG 找不到 ${key}`);
  const c = await get(`/counters?champ=${id}&pos=top`);
  k[id] = Object.fromEntries((c.counters || []).filter(r => r.play > 0).map(r => [r.id, [r.play, r.win]]));
  if (Object.keys(k[id]).length < 20) throw new Error(`${key} 上路對位只有 ${Object.keys(k[id]).length} 筆，資料不完整，不寫入`);
}

const snap = { at: String(meta.fetchedAt || new Date().toISOString()).slice(0, 10), m, k };
const lineStart = html.lastIndexOf('\n', begin) + 1;
const indent = html.slice(lineStart, begin);
const NL = html.includes('\r\n') ? '\r\n' : '\n'; // 跟原檔的換行一致
const block = `// @snapshot-begin${NL}${indent}const OPGG_SNAPSHOT = ${JSON.stringify(snap)};${NL}${indent}`;
const out = html.slice(0, begin) + block + html.slice(end);
await writeFile(FILE, out);
console.log(`快照已更新：${snap.at}，${Object.keys(m).length} 隻英雄的各路勝率＋${keep.length} 隻的上路對位（${Object.values(k).map(x => Object.keys(x).length).join('／')} 筆）`);
