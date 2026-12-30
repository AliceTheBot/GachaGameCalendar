// 每天构建：活动数据来自 SRA 公共 API → 生成 index.html
// 用法：node build.mjs [--no-discover] [--with-local]
//   默认「仅 API 模式」：活动只读 SRA API，没封面的活动不展示
//   --with-local：恢复旧流程（curated + B 站动态 + 人工兜底，SRA 仅补漏校正）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(ROOT, 'data');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const ASSETS = path.join(ROOT, 'assets');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const TZ = 8 * 3600e3;
const NOW = Date.now();
// 今天开始的活动提前展示
const DAY0 = new Date(); DAY0.setHours(0, 0, 0, 0);
const T0 = +DAY0, T1 = T0 + 24 * 3600 * 1000;
const todayStart = ev => { const t = +new Date(ev.s); return t >= T0 && t < T1 ? 0 : 1; };
const evSort = (a, b) => (b.pv ? 1 : 0) - (a.pv ? 1 : 0) || todayStart(a) - todayStart(b) || +new Date(b.s) - +new Date(a.s);
// 主列表顺序：前瞻 → 已开始（今天开的在前、新的在前）→ 即将开始（近的在前）
const mainSort = (a, b) => {
  const live = e => +new Date(e.s) <= NOW;
  return (b.pv ? 1 : 0) - (a.pv ? 1 : 0)
    || (live(b) ? 1 : 0) - (live(a) ? 1 : 0)
    || (live(a) ? todayStart(a) - todayStart(b) || +new Date(b.s) - +new Date(a.s) : +new Date(a.s) - +new Date(b.s));
};
const DISCOVER = !process.argv.includes('--no-discover');
const AUTO_ONLY = process.argv.includes('--auto-only');
const API_ONLY = !process.argv.includes('--with-local');
const OUT_ARG = process.argv.indexOf('--out');
const OUT_NAME = OUT_ARG > -1 ? process.argv[OUT_ARG + 1] : null;

fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(ASSETS, { recursive: true });

const games = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'games.json'), 'utf8')).filter(g => g.off !== true);
const curatedRaw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'curated.json'), 'utf8'));
const bannersRaw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'banners.json'), 'utf8'));
const curated = (AUTO_ONLY || API_ONLY) ? { events: [], notes: [] } : curatedRaw;
const banners = AUTO_ONLY ? [] : bannersRaw;
const previewsPath = path.join(DATA_DIR, 'previews.json');
const previews = (!AUTO_ONLY && fs.existsSync(previewsPath)) ? JSON.parse(fs.readFileSync(previewsPath, 'utf8')) : [];

// ---------- 抓取 ----------
async function fetchPage(mid, offset) {
  const url = `https://api.bilibili.com/x/polymer/web-dynamic/v1/opus/feed/space?host_mid=${mid}&offset=${encodeURIComponent(offset)}&timezone_offset=-480`;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: `https://space.bilibili.com/${mid}/dynamic` },
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (j.code !== 0) throw new Error('code ' + j.code);
      return j.data || {};
    } catch (e) {
      if (i === 2) throw e;
      await new Promise(r => setTimeout(r, 1500 * (i + 1)));
    }
  }
}

async function loadPosts(game) {
  const cacheFile = path.join(CACHE_DIR, game.id + '.json');
  const items = [];
  try {
    let offset = '';
    for (let p = 0; p < 3; p++) {
      const d = await fetchPage(game.mid, offset);
      (d.items || []).forEach(it => items.push({
        opus: String(it.opus_id || ''),
        text: (it.content || '').replace(/\u00a0/g, ' ').trim(),
        cover: it.cover?.url || '',
      }));
      if (!d.has_more || !d.offset) break;
      offset = d.offset;
      await new Promise(r => setTimeout(r, 600));
    }
    if (!items.length) throw new Error('empty feed');
    fs.writeFileSync(cacheFile, JSON.stringify({ at: new Date().toISOString(), items }, null, 1));
    console.log(`  ${game.name}: ${items.length} 条动态`);
    return items;
  } catch (e) {
    console.warn(`  ${game.name}: 抓取失败（${e.message}），用上次缓存`);
    if (fs.existsSync(cacheFile)) return JSON.parse(fs.readFileSync(cacheFile, 'utf8')).items;
    return [];
  }
}

// ---------- 解析 ----------
const DATE = /(\d{4})\s*[年\/.]\s*(\d{1,2})\s*[月\/.]\s*(\d{1,2})\s*日?[^0-9]{0,12}(\d{1,2})\s*[:：]\s*(\d{2})/g;
const NOYEAR = /(\d{1,2})\s*月\s*(\d{1,2})\s*日?[^0-9]{0,12}(\d{1,2})\s*[:：]\s*(\d{2})/g;

function datesIn(text) {
  const out = [];
  for (const m of text.matchAll(DATE)) {
    out.push({ i: m.index, iso: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 8, +m[5]) });
  }
  if (!out.length) {
    for (const m of text.matchAll(NOYEAR)) {
      out.push({ i: m.index, iso: Date.UTC(2026, +m[1] - 1, +m[2], +m[3] - 8, +m[4]) });
    }
  }
  return out;
}

const RANGE = /[~～\-–—至到]/;
function parseWindow(text) {
  const ds = datesIn(text);
  for (let k = 0; k + 1 < ds.length; k++) {
    const a = ds[k], b = ds[k + 1];
    const gap = text.slice(a.i, b.i);
    if (b.i - a.i > 90 || !RANGE.test(gap)) continue;
    let s = a.iso, e = b.iso;
    if (e < s && e + 330 * 864e5 > s) e += 365 * 864e5; // 跨年
    if (e <= s || e - s > 60 * 864e5) continue;
    return { s, e };
  }
  return null;
}

const BAD = /(卡池|唤取|跃迁|寻访|礼包|商城|创作者|激励计划|直播|前瞻|音乐会|周边|兑换码|抽奖|壁纸|表情包|漫画|原声|OST|上架|预约|下载|云游戏|版本更新|更新说明|内容说明|版本说明|维护|预下载|时装|皮肤|通行证|战令|概率提升|赛季)/;
const OKCTX = /(活动时间|活动期间)/;

function pickTitle(text) {
  let m = text.match(/「([^」]{2,26})」/);
  if (m) return m[1].trim();
  m = text.match(/【([^】]{2,26})】/);
  if (m) return m[1].trim();
  const line = text.split(/[\n。！!]/)[0].replace(/^#\S+#\s*/, '').trim();
  return line.slice(0, 26);
}

const norm = s => s.replace(/[\s「」【】·・、，,。!！?？:：'"“”‘’\-–—()（）]/g, '').toLowerCase();

function discover(items, game, existing) {
  const added = [];
  // 同一句话在多条动态里反复出现 → 版本口号/栏目名，不是活动标题
  const textAll = items.map(it => it.text || '');
  for (const it of items) {
    if (!it.cover) continue;
    const text = it.text.replace(/\n/g, ' ');
    if (!OKCTX.test(text)) continue;
    if (text.length > 1500) continue;
    if (/(跃迁|唤取|寻访|概率提升|版本说明|内容说明|更新说明)/.test(text.slice(0, 150))) continue;
    const w = parseWindow(text);
    if (!w) continue;
    const dur = w.e - w.s;
    if (dur < 3600e3 || dur > 21 * 864e5) continue;
    if (w.e < NOW - 3 * 864e5 || w.s > NOW + 21 * 864e5) continue;
    const title = pickTitle(text);
    if (!title || title.length < 3 || BAD.test(title) || BAD.test(text.slice(0, 60))) continue;
    // 标题必须出现在活动时间之前（活动正文的写法），否则多半是从正文里捞到的任务名/口号
    const titleAt = text.indexOf(title);
    if (titleAt < 0 || titleAt > (text.search(OKCTX))) continue;
    if (titleAt > 0 && /任务|章节|幕|委托/.test(text.slice(Math.max(0, titleAt - 18), titleAt))) continue;
    // 跨动态频次：出现在 3 条以上 = 模板口号
    const freq = textAll.filter(t => t.includes(title)).length;
    if (freq >= 3) continue;
    const n = norm(title);
    if (existing.some(e => norm(e.title) === n || norm(e.title).includes(n) || n.includes(norm(e.title)))) continue;
    if (added.some(e => norm(e.title) === n)) continue;
    added.push({ game: game.id, title, s: new Date(w.s).toISOString(), e: new Date(w.e).toISOString(), desc: '由官方动态自动收录，可补充说明。', cover: it.cover, opus: it.opus, auto: true });
  }
  return added;
}

// 前瞻特别节目：正文同时出现“前瞻/特别节目”和“播出/开播”，且带未来时间
const PV_TEXT = /前瞻|特别节目|直播首秀|版本直播/;
const PV_WHEN = /播出|开播|直播|举行/;
function findPreview(it, game) {
  const text = (it.text || '').replace(/\n/g, ' ');
  if (!PV_TEXT.test(text) || !PV_WHEN.test(text)) return null;
  if (/回顾|现已结束|已结束|情报汇总/.test(text)) return null;
  const ts = datesIn(text).map(d => d.iso).filter(t => t > NOW - 3600e3).sort((a, b) => a - b)[0];
  if (!ts || ts > NOW + 45 * 864e5) return null;
  const ver = text.match(/(\d+\.\d+)\s*版本/);
  const title = `${game.name} ${ver ? ver[1] + ' 版本' : ''}前瞻`;
  return { game: game.id, title, iso: new Date(ts).toISOString(), desc: '官方前瞻特别节目，直播结束后整理情报。', cover: it.cover, opus: it.opus };
}

async function saveWide(ev) {
  const hash = crypto.createHash('sha1').update('pv' + ev.opus + ev.title).digest('hex').slice(0, 8);
  const file = `pv-${ev.game}-${hash}.webp`;
  const dest = path.join(ASSETS, file);
  if (fs.existsSync(dest)) return 'assets/' + file;
  try {
    const r = await fetch(ev.cover, { headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    const out = await sharp(buf).resize(1200, 675, { fit: 'cover', position: 'attention' }).webp({ quality: 86 }).toBuffer();
    fs.writeFileSync(dest, out);
    return 'assets/' + file;
  } catch (e) {
    console.warn('  前瞻封面下载失败', ev.title, e.message);
    return '';
  }
}

async function saveCover(ev) {  const hash = crypto.createHash('sha1').update(ev.opus + ev.title).digest('hex').slice(0, 8);
  const file = `auto-${ev.game}-${hash}.webp`;
  const dest = path.join(ASSETS, file);
  if (fs.existsSync(dest)) return 'assets/' + file;
  try {
    const r = await fetch(ev.cover, { headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    const out = await sharp(buf).resize({ width: 900, withoutEnlargement: true }).webp({ quality: 78 }).toBuffer();
    fs.writeFileSync(dest, out);
    return 'assets/' + file;
  } catch (e) {
    console.warn('  封面下载失败', ev.title, e.message);
    return '';
  }
}

// ---------- SRA 公共 API ----------
// https://starrailassistant.top/api/v1/activity/{game}.json —— 第三方维护的活动时间表，
// 覆盖原神/星铁/绝区零/鸣潮/终末地，含开始结束时间、简介和封面，免费无 key。
// 作用：补 B 站正文里没有的日期（原神尤其明显）、校正与官方不一致的时间；卡池不在其中。
const SRA_GAME = { genshin: 'ys', starrail: 'sr', zzz: 'zzz', wuwa: 'ww', endfield: 'end' };
// 常驻轮换玩法不是限时活动，不往页面里塞
const SRA_SKIP = /(混沌回忆|虚构叙事|末日幻影|位面分裂|历战余响|差分宇宙|模拟宇宙|仲裁|跃迁|唤取|卡池|寻访|充值|礼包)/;

const sraTime = s => new Date(/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s) ? s : s + '+08:00');

async function loadSRA(g) {
  const id = SRA_GAME[g.id];
  if (!id) return null;
  const cacheFile = path.join(CACHE_DIR, `sra-${g.id}.json`);
  if (DISCOVER) {
    try {
      const r = await fetch(`https://starrailassistant.top/api/v1/activity/${id}.json`, {
        headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (!Array.isArray(j.activities)) throw new Error('bad payload');
      fs.writeFileSync(cacheFile, JSON.stringify({ at: new Date().toISOString(), ...j }, null, 1));
      return j;
    } catch (e) {
      console.warn(`  ${g.name}: SRA 接口失败（${e.message}），用上次缓存`);
    }
  }
  if (fs.existsSync(cacheFile)) return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  return null;
}

const cleanDesc = s => String(s || '')
  .replace(/参与条件[:：][^。]*。?/g, '')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 80);

// 把 SRA 条目并进 allEvents：时间相近的同名活动只校正时间，其余按新活动追加
function mergeSRA(j, g, allEvents) {
  const added = [], fixed = [];
  for (const a of j.activities || []) {
    const title = String(a.name || '').trim();
    if (!title || title.length < 2 || SRA_SKIP.test(title) || SRA_SKIP.test(String(a.kind || ''))) continue;
    const s = +sraTime(a.startTime), e = +sraTime(a.endTime);
    if (!s || !e || Number.isNaN(s) || Number.isNaN(e) || e <= s || e - s > 60 * 864e5) continue;
    if (e < NOW - 3 * 864e5 || s > NOW + 35 * 864e5) continue;
    const n = norm(title);
    // 来源之间常有一个字的差异（未/为），视为同一活动并把标题改成 SRA 的官方写法
    const near = (x, y) => x.length === y.length && x.length > 3 && [...x].filter((c, i) => c !== y[i]).length === 1;
    const hit = allEvents.find(x => x.game === g.id
      && Math.abs(+new Date(x.s) - s) < 12 * 864e5
      && (norm(x.title) === n || (n.length >= 3 && (norm(x.title).includes(n) || n.includes(norm(x.title)))) || near(norm(x.title), n)));
    if (hit) {
      if (hit.title !== title && near(norm(hit.title), n)) {
        console.log(`  ~ 更正标题 ${g.name}：${hit.title} → ${title}`);
        hit.title = title;
      }
      if (Math.abs(+new Date(hit.s) - s) > 3600e3 || Math.abs(+new Date(hit.e) - e) > 3600e3) {
        fixed.push({ title, from: [hit.s, hit.e], to: [iso(s), iso(e)] });
        hit.s = iso(s); hit.e = iso(e);
      }
      continue;
    }
    added.push({
      game: g.id, title, s: iso(s), e: iso(e), desc: cleanDesc(a.description) || '由 SRA 活动时间表补充。',
      cover: a.cover || '', fallback: j.cover || '', sra: true, auto: true,
    });
  }
  return { added, fixed };
}

// 仅 API 模式：API 里的每条活动都直接用（不套常驻轮换/时长过滤），按页面窗口过滤
function sraActivities(j, g) {
  const out = [];
  for (const a of j.activities || []) {
    const title = String(a.name || '').trim();
    if (!title || title.length < 2) continue;
    const s = +sraTime(a.startTime), e = +sraTime(a.endTime);
    if (!s || !e || Number.isNaN(s) || Number.isNaN(e) || e <= s) continue;
    if (e < NOW - 21 * 864e5 || s > NOW + 35 * 864e5) continue;
    if (e - s > 180 * 864e5) continue; // 超过半年的多半是常驻/新手长期项，不算限时活动
    out.push({
      game: g.id, title, s: iso(s), e: iso(e), desc: cleanDesc(a.description) || '',
      cover: a.cover || '', sra: true, auto: true,
    });
  }
  return out;
}

// 版本号以 API 为准；写回 games.json 在构建末尾统一做
let gamesDirty = false;
function syncVersion(g, j) {
  if (!j || !j.version) return;
  const ver = j.versionName ? `${j.version}「${j.versionName}」` : String(j.version);
  if (g.version === ver) return;
  console.log(`  ~ 版本 ${g.name}：${g.version} → ${ver}`);
  g.version = ver;
  gamesDirty = true;
}

// 没有封面或下载/转换失败一律返回空，活动直接隐藏（不生成占位图）
async function saveSRACover(ev) {
  const src = ev.cover;
  if (!src) return '';
  const hash = crypto.createHash('sha1').update(src).digest('hex').slice(0, 10);
  const file = `sra-${ev.game}-${hash}.webp`;
  const dest = path.join(ASSETS, file);
  if (fs.existsSync(dest)) return 'assets/' + file;
  if (!DISCOVER) return '';
  try {
    const ref = /hdslb|bilibili/.test(src) ? 'https://www.bilibili.com/'
      : /kurobbs|kuro/.test(src) ? 'https://www.kurobbs.com/'
      : /mihoyo|hoyoverse/.test(src) ? 'https://www.mihoyo.com/'
      : 'https://starrailassistant.top/';
    // 有的 CDN 带 Referer 反而 403：先按来源带 Referer，失败再不带 Referer 重试
    let r = null, lastErr = null;
    for (const h of [{ 'User-Agent': UA, Referer: ref }, { 'User-Agent': UA }]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          r = await fetch(src, { headers: h, signal: AbortSignal.timeout(25000) });
          if (r.ok) break;
          lastErr = new Error('HTTP ' + r.status);
          r = null;
        } catch (e) { lastErr = e; r = null; }
      }
      if (r) break;
    }
    if (!r) throw lastErr || new Error('fetch failed');
    const buf = Buffer.from(await r.arrayBuffer());
    const meta = await sharp(buf).metadata();
    let out;
    if (meta.width / meta.height >= 1.2) {
      out = await sharp(buf).resize(1200, 675, { fit: 'cover', position: 'attention' }).webp({ quality: 80 }).toBuffer();
    } else {
      // 竖图/长图：模糊底 + 完整居中原图，避免裁掉标题
      const bg = await sharp(buf).resize(1200, 675, { fit: 'cover' }).blur(28).modulate({ brightness: 0.5, saturation: 0.85 }).toBuffer();
      const fg = await sharp(buf).resize({ height: 675, withoutEnlargement: true }).toBuffer();
      const fm = await sharp(fg).metadata();
      out = await sharp(bg).composite([{ input: fg, left: Math.round((1200 - fm.width) / 2), top: 0 }]).webp({ quality: 80 }).toBuffer();
    }
    fs.writeFileSync(dest, out);
    return 'assets/' + file;
  } catch (e) {
    console.warn('  SRA 封面下载失败', ev.title, e.message);
    return '';
  }
}

// ---------- 归类 ----------
const LONG_MS = 21 * 864e5;
function fmt(ms) {
  const d = new Date(ms + TZ);
  return `${d.getUTCMonth() + 1}/${String(d.getUTCDate()).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}
const iso = ms => new Date(ms).toISOString();

function buildGame(g, allEvents) {
  const mine = allEvents.filter(e => e.game === g.id);
  const short = [];
  const folded = [];
  const ended = [];
  for (const e of mine) {
    const s = +new Date(e.s), en = +new Date(e.e);
    const dur = en - s;
    // main:true 的活动即使跨月也留在主列表（如 3.4 茶话会）
    if (!e.main && (dur > LONG_MS || e.st)) {
      if (en > NOW) folded.push(e);
      else if (en > NOW - 21 * 864e5) ended.push(e);
    } else if (en < NOW) {
      if (en > NOW - 21 * 864e5) ended.push(e);
    } else {
      short.push(e);
    }
  }
  // 前瞻直播：进主列表，直播次日 12:00 后掉进“已结束”
  for (const pv of previews.filter(p => p.game === g.id)) {
    const t = +new Date(pv.iso);
    if (Number.isNaN(t)) continue;
    const s0 = t - 3 * 864e5;
    const e0 = (() => { const off = 8 * 3600e3; const d = Math.floor((t + off) / 864e5); return (d + 1) * 864e5 + 4 * 3600e3 - off; })();
    const ev = { title: pv.title, s: iso(s0), e: iso(e0), desc: pv.desc || '', img: pv.img || '', pv: iso(t) };
    if (NOW < e0) short.push(ev);
    else if (e0 > NOW - 21 * 864e5) ended.push(ev);
  }
  short.sort(mainSort);
  folded.sort((a, b) => +new Date(a.e) - +new Date(b.e));
  ended.sort((a, b) => +new Date(b.e) - +new Date(a.e));
  const toCard = e => ({ t: e.title, img: e.img || '', s: e.s, e: e.e, d: e.desc || '', fit: e.fit, pos: e.pos, st: e.st, pv: e.pv });
  // “其他即将开始”只保留还没进主列表的条目；24 小时内开始且有 iso 的，直接提进主列表
  const norm = s => String(s).replace(/[\s·「」《》!！:：,，\-—~～]/g, '').toLowerCase();
  const taken = [...short, ...folded, ...ended].map(e => norm(e.title));
  const rawNotes = curated.notes.filter(n => n.game === g.id);
  const notes = [];
  for (const n of rawNotes) {
    if (taken.some(t => t.includes(norm(n.t)) || norm(n.t).includes(t))) continue;
    const start = n.iso ? +new Date(n.iso) : NaN;
    if (!Number.isNaN(start) && start - NOW < 24 * 3600e3 && start > NOW - 864e5) {
      short.push({ title: n.t, s: n.iso, e: iso(start + 14 * 864e5), desc: n.s || n.d, img: n.img || '' });
      continue;
    }
    notes.push({ t: n.t, d: n.d, s: n.s });
  }
  short.sort(mainSort);
  const myPools = banners.filter(b => b.game === g.id && +new Date(b.e) > NOW);
  const livePools = myPools.filter(b => +new Date(b.s) <= NOW);
  const soonPools = myPools.filter(b => +new Date(b.s) > NOW).sort((a, b) => +new Date(a.s) - +new Date(b.s));
  return {
    id: g.id, name: g.name, version: g.version, accent: g.accent, mid: g.mid,
    logo: `assets/logo-${g.id}.webp`,
    events: short.map(toCard),
    pools: myPools
      .sort((a, b) => +new Date(b.s) - +new Date(a.s))
      .map(b => ({ chars: b.chars, imgs: b.imgs || [], pool: b.pool, s: b.s, e: b.e, pools: b.pools || null })),
    soon: notes,
    folded: folded.map(e => ({ t: e.title, s: e.s, e: e.e, time: `${fmt(+new Date(e.s))} – ${fmt(+new Date(e.e))}`, why: e.why || '持续整版本', img: e.img || '' })),
    ended: ended.map(e => ({ n: e.title, time: `${fmt(+new Date(e.s))} – ${fmt(+new Date(e.e))}`, img: e.img || '' })),
  };
}

// ---------- 主流程 ----------
const allEvents = curated.events.slice();
const autoPreviews = [];
if (API_ONLY) {
  console.log('仅从 SRA 公共 API 读取活动…');
  for (const g of games) {
    const j = await loadSRA(g);
    if (!j) { console.warn(`  ${g.name}: 无 API 数据，跳过`); continue; }
    syncVersion(g, j);
    const list = sraActivities(j, g);
    let shown = 0;
    for (const ev of list) {
      if (!ev.cover) continue; // 没图的活动不展示
      ev.img = await saveSRACover(ev);
      if (!ev.img) { console.warn(`  ${g.name}: 跳过无图条目 ${ev.title}`); continue; }
      allEvents.push(ev);
      shown++;
      console.log(`  + ${g.name}：${ev.title}（${fmt(+new Date(ev.s))} – ${fmt(+new Date(ev.e))}）`);
    }
    console.log(`  ${g.name}: API 窗口内 ${list.length} 条，有图展示 ${shown} 条`);
  }
} else {
  console.log('抓取官方动态…');
  if (DISCOVER) {
    for (const g of games) {
      const items = await loadPosts(g);
      const extra = discover(items, g, allEvents);
      for (const ev of extra) {
        ev.img = await saveCover(ev);
        if (!ev.img) continue;
        ev.s = iso(+new Date(ev.s));
        ev.e = iso(+new Date(ev.e));
        allEvents.push(ev);
        console.log(`  + 新活动 ${g.name}：${ev.title}（${fmt(+new Date(ev.s))} – ${fmt(+new Date(ev.e))}）`);
      }
      for (const it of items) {
        const pv = findPreview(it, g);
        if (pv) autoPreviews.push(pv);
      }
    }
  }

  // SRA 时间表：补漏 + 校正
  console.log('拉取 SRA 活动时间表…');
  for (const g of games) {
    const j = await loadSRA(g);
    if (!j) continue;
    syncVersion(g, j);
    const { added, fixed } = mergeSRA(j, g, allEvents);
    for (const f of fixed) {
      console.log(`  ~ 校正 ${g.name}：${f.title} ${fmt(+new Date(f.from[0]))}–${fmt(+new Date(f.from[1]))} → ${fmt(+new Date(f.to[0]))}–${fmt(+new Date(f.to[1]))}`);
    }
    for (const ev of added) {
      ev.img = await saveSRACover(ev);
      if (!ev.img) { console.warn(`  ${g.name}: 跳过无图条目 ${ev.title}`); continue; }
      allEvents.push(ev);
      console.log(`  + SRA 新活动 ${g.name}：${ev.title}（${fmt(+new Date(ev.s))} – ${fmt(+new Date(ev.e))}）`);
    }
  }
}

// 前瞻：自动识别 + 手动补录（同一天同游戏只保留一条，手动优先）
const seenPv = new Set(previews.map(p => p.game + String(p.iso).slice(0, 10)));
for (const p of autoPreviews) {
  const k = p.game + p.iso.slice(0, 10);
  if (seenPv.has(k)) continue;
  seenPv.add(k);
  p.img = await saveWide(p);
  previews.push(p);
  console.log(`  + 前瞻 ${p.title}（${fmt(+new Date(p.iso))}）`);
}

// 版本号写回 data/games.json（--auto-only 预览模式不写）
if (gamesDirty && !AUTO_ONLY) {
  const gFile = path.join(DATA_DIR, 'games.json');
  const raw = JSON.parse(fs.readFileSync(gFile, 'utf8'));
  for (const r of raw) { const g = games.find(x => x.id === r.id); if (g) r.version = g.version; }
  fs.writeFileSync(gFile, JSON.stringify(raw, null, 2) + '\n');
}

const data = games.map(g => buildGame(g, allEvents));
const dateStr = (() => {
  const d = new Date(NOW + TZ);
  return `${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${String(d.getUTCDate()).padStart(2, '0')}`;
})();

const tpl = fs.readFileSync(path.join(ROOT, 'template.html'), 'utf8');
const html = tpl
  .replaceAll('__DATE__', dateStr)
  .replace('__DATA__', JSON.stringify(data));

const HTML_OUT = OUT_NAME ? path.join(ROOT, OUT_NAME, 'index.html') : path.join(ROOT, 'index.html');
fs.mkdirSync(path.dirname(HTML_OUT), { recursive: true });
fs.writeFileSync(HTML_OUT, html);

// Cloudflare / 静态托管的发布目录：只含页面和它用到的图
const PUB = OUT_NAME ? path.join(ROOT, OUT_NAME) : path.join(ROOT, 'public');
fs.rmSync(PUB, { recursive: true, force: true });
fs.mkdirSync(path.join(PUB, 'assets'), { recursive: true });
fs.writeFileSync(path.join(PUB, 'index.html'), html);
const used = new Set([...html.matchAll(/assets\/[\w.-]+\.(?:webp|png)/g)].map(m => m[0]));
used.add('assets/favicon.png');
for (const g of data) used.add(`assets/logo-${g.id}.webp`);
for (const rel of used) {
  const src = path.join(ROOT, rel);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(PUB, rel));
}
console.log(`发布目录：${OUT_NAME ? OUT_NAME + "/" : "public/"}（${used.size} 张图）`);

// 单文件版：图片内嵌 base64，方便直接发给别人/本地打开
const cache = new Map();
const toDataURI = rel => {
  if (cache.has(rel)) return cache.get(rel);
  const p = path.join(ROOT, rel);
  let out = rel;
  if (fs.existsSync(p)) {
    const ext = path.extname(p).slice(1).replace('jpg', 'jpeg');
    out = `data:image/${ext};base64,${fs.readFileSync(p).toString('base64')}`;
  }
  cache.set(rel, out);
  return out;
};
const standalone = html.replace(/assets\/[\w.-]+\.(?:webp|png)/g, toDataURI);
fs.writeFileSync(path.join(ROOT, 'standalone.html'), standalone);

fs.writeFileSync(path.join(DATA_DIR, 'last-build.json'), JSON.stringify({ at: new Date().toISOString(), data }, null, 1));
console.log(`完成：${dateStr}，${data.reduce((a, g) => a + g.events.length, 0)} 个进行中/即将开始，${data.reduce((a, g) => a + g.folded.length, 0)} 个整版本，${data.reduce((a, g) => a + g.ended.length, 0)} 个已结束`);
