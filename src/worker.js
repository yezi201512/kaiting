/* 你还是剁手吧 —— 服务器端（Cloudflare Worker + D1 数据库）
   做的事：把网页发给访客；保存案子、判决和追加的意见；谁能看到什么由这里决定，网页拿不到不该看的内容。

   HTML（src/index.html 的内容）和 SHARE_PNG（src/share.png 的 base64）两个常量不写在这里，
   由 scripts/build.mjs 在构建时加到文件最前面，生成可以直接粘贴进 Cloudflare 后台的 dist/worker.js。

   后台变量（都是可选的）：
     CONTACT_EMAIL、CONTACT_WECHAT  隐私政策页上的联系方式
     IP_SALT                        计算 IP 指纹用的密钥，填一串随机字符；不填也能用，但别人更容易从指纹反推出 IP */
/* global HTML, SHARE_PNG */

const L = { owner: 12, name: 12, item: 20, reason: 100, alt: 40, msg: 100, note: 100, notes: 5, votes: 500, rate: 15, newCases: 20 };   // 和网页里的 L 必须一致；newCases 是同一个 IP 每小时最多能开几个案子
const HOUR = 3600e3;
const CURS = ['EUR', 'CNY', 'USD', 'JPY', 'HKD'];
const ANON = '匿名陪审员';
const IMG_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const MAX_IMG_CHARS = 560000;      // 网页会把照片压到 300KB 以内，转成文字后约 40 万字符；这里留一点余量
const MAX_BODY = 600000;

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
const err = (code, status = 400) => json({ error: code }, status);
const makeId = (n, abc) => { const a = crypto.getRandomValues(new Uint32Array(n)); let s = ''; for (let i = 0; i < n; i++) s += abc[a[i] % abc.length]; return s; };
const LOW = 'abcdefghijklmnopqrstuvwxyz0123456789', KEYS = LOW + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/* 按字符（码点）截断，和网页的算法一样：去掉控制字符，掐头去尾，最多 n 个字 */
const clip = (v, n) => Array.from(String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim()).slice(0, n).join('').trim();
const esc = s => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const visitorOf = req => { const v = req.headers.get('x-visitor') || ''; return /^[a-z0-9]{16}$/.test(v) ? v : null; };
const ipOf = req => req.headers.get('cf-connecting-ip') || 'unknown';
/* 被告密钥的比较不提前返回，免得从耗时里猜出密钥 */
const sameKey = (a, b) => { if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const isOwner = (req, c) => !!c.owner_key && sameKey(req.headers.get('x-owner-key') || '', c.owner_key);
/* IP 只用来限制投票频率：存的是加了盐的指纹，不是 IP 本身，一小时后清掉 */
async function ipHash(ip, salt) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + '|' + ip));
  return Array.from(new Uint8Array(d).slice(0, 12), b => b.toString(16).padStart(2, '0')).join('');
}
/* 请求内容不是 JSON 对象（写错了、是 null 或数组）一律当成填错了，回 400，不算服务器出错 */
class BadBody extends Error {}
async function readBody(req) {
  const t = await req.text(); if (t.length > MAX_BODY) throw new Error('too large');
  let b; try { b = t ? JSON.parse(t) : {}; } catch (e) { throw new BadBody('bad json'); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new BadBody('not an object');
  return b;
}

/* 第一次有人访问时自动建表，不用手动执行 SQL */
let ready = null;
function init(env) {
  return ready || (ready = env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS cases (id TEXT PRIMARY KEY, owner TEXT NOT NULL, item TEXT NOT NULL, price REAL, price_text TEXT, cur TEXT NOT NULL, reason TEXT NOT NULL DEFAULT \'\', alt TEXT NOT NULL DEFAULT \'\', icon TEXT NOT NULL, has_img INTEGER NOT NULL DEFAULT 0, public INTEGER NOT NULL DEFAULT 1, closed INTEGER NOT NULL DEFAULT 0, owner_key TEXT NOT NULL, iph TEXT, created_at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS cases_iph ON cases (iph, created_at)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS case_imgs (case_id TEXT PRIMARY KEY, mime TEXT NOT NULL, data TEXT NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS votes (id TEXT PRIMARY KEY, case_id TEXT NOT NULL, visitor TEXT NOT NULL, verdict TEXT NOT NULL, name TEXT NOT NULL DEFAULT \'\', msg TEXT NOT NULL DEFAULT \'\', iph TEXT, created_at INTEGER NOT NULL, UNIQUE (case_id, visitor))'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS votes_case ON votes (case_id, created_at)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, case_id TEXT NOT NULL, vote_id TEXT NOT NULL, msg TEXT NOT NULL, created_at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS notes_case ON notes (case_id, created_at)')
  ]).then(() => env.DB.prepare('ALTER TABLE cases ADD COLUMN price_text TEXT').run().catch(() => {}))   // 后来加的一列：金额按填写的原样保存（12,13 或 12.13）；已经有这一列时会报错，忽略即可
    .catch(e => { ready = null; throw e; }));
}

const caseRow = (env, id) => env.DB.prepare('SELECT * FROM cases WHERE id = ?').bind(id).first();

async function createCase(req, env) {
  const b = await readBody(req);
  const owner = clip(b.owner, L.owner), item = clip(b.item, L.item);
  if (!owner || !item) return err('bad');
  const price = (typeof b.price === 'number' && isFinite(b.price) && b.price >= 0 && b.price < 1e10) ? Math.round(b.price * 100) / 100 : null;
  const cur = CURS.includes(b.cur) ? b.cur : 'EUR';
  /* 金额的原样文字：逗号或小数点都算小数点，填哪个就存哪个 */
  const priceText = typeof b.priceText === 'string' && /^\d{1,10}([.,]\d{1,2})?$/.test(b.priceText) ? b.priceText : null;
  if (b.priceText != null && !priceText) return err('bad');
  const priceNum = priceText ? Number(priceText.replace(',', '.')) : price;
  const icon = /^[a-z]{1,24}$/.test(String(b.icon || '')) ? b.icon : 'box';
  let img = null;
  if (b.img != null) {
    const m = typeof b.img === 'string' && b.img.length <= MAX_IMG_CHARS ? IMG_RE.exec(b.img) : null;
    if (!m) return err('bad');
    img = { mime: 'image/' + m[1], data: m[2] };
  }
  const now = Date.now(), iph = await ipHash(ipOf(req), String(env.IP_SALT || '') + 'new');
  const recent = (await env.DB.prepare('SELECT COUNT(*) AS n FROM cases WHERE iph = ? AND created_at > ?').bind(iph, now - HOUR).first()).n;
  if (recent >= L.newCases) return err('rate', 429);
  const id = makeId(6, LOW), key = makeId(24, KEYS);
  const stmts = [
    env.DB.prepare('INSERT INTO cases (id, owner, item, price, price_text, cur, reason, alt, icon, has_img, public, closed, owner_key, iph, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)')
      .bind(id, owner, item, priceNum, priceText, cur, clip(b.reason, L.reason), clip(b.alt, L.alt) || '无', icon, img ? 1 : 0, 1, key, iph, now),
    env.DB.prepare('UPDATE cases SET iph = NULL WHERE iph IS NOT NULL AND created_at <= ?').bind(now - HOUR)
  ];
  if (img) stmts.push(env.DB.prepare('INSERT INTO case_imgs (case_id, mime, data) VALUES (?, ?, ?)').bind(id, img.mime, img.data));
  await env.DB.batch(stmts);
  return json({ id, key });
}

/* 谁能看到什么：
   被告（带着密钥）什么时候都能看到全部；
   陪审员投过票以后，或者结案以后的任何人，能看到票数和所有意见。
   （最早有过「只有被告能看」的私密案子，后来去掉了；public 这一列留着不用，旧数据一律按公开处理。） */
async function getCase(req, env, id) {
  const c = await caseRow(env, id);
  if (!c) return err('missing', 404);
  const visitor = visitorOf(req), mine = isOwner(req, c);
  const [vr, nr] = await env.DB.batch([
    env.DB.prepare('SELECT id, visitor, verdict, name, msg, created_at FROM votes WHERE case_id = ? ORDER BY created_at, id').bind(id),
    env.DB.prepare('SELECT vote_id, msg, created_at FROM notes WHERE case_id = ? ORDER BY created_at, id').bind(id)
  ]);
  const notes = {};
  for (const n of nr.results) (notes[n.vote_id] = notes[n.vote_id] || []).push({ msg: n.msg, at: n.created_at });
  const pub = v => ({ id: v.id, verdict: v.verdict, name: v.name || '', msg: v.msg || '', notes: notes[v.id] || [], at: v.created_at, mine: !mine && !!visitor && v.visitor === visitor });
  const all = vr.results, own = !mine && visitor ? all.find(v => v.visitor === visitor) : null;
  const visible = mine || !!own || !!c.closed;
  return json({
    case: { id: c.id, owner: c.owner, item: c.item, price: c.price, priceText: c.price_text || null, cur: c.cur, reason: c.reason, alt: c.alt, icon: c.icon, img: c.has_img ? '/api/cases/' + c.id + '/img' : null, public: true, closed: !!c.closed, createdAt: c.created_at },
    mine, myVote: own ? pub(own) : null,
    tally: visible ? { yes: all.filter(v => v.verdict === 'yes').length, no: all.filter(v => v.verdict === 'no').length } : null,
    votes: visible ? all.map(pub) : null, visible
  });
}

async function getImg(env, id) {
  const r = await env.DB.prepare('SELECT mime, data FROM case_imgs WHERE case_id = ?').bind(id).first();
  if (!r) return new Response('Not found', { status: 404 });
  const bin = atob(r.data), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, { headers: { 'content-type': r.mime, 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' } });   // 照片发起后不会变，可以一直缓存
}

async function vote(req, env, id) {
  const visitor = visitorOf(req); if (!visitor) return err('bad');
  const b = await readBody(req);
  if (b.verdict !== 'yes' && b.verdict !== 'no') return err('bad');
  const c = await caseRow(env, id);
  if (!c) return err('missing', 404);
  if (c.closed) return err('closed', 409);
  const now = Date.now(), iph = await ipHash(ipOf(req), c.owner_key);
  const [mineR, totalR, rateR] = await env.DB.batch([
    env.DB.prepare('SELECT COUNT(*) AS n FROM votes WHERE case_id = ? AND visitor = ?').bind(id, visitor),
    env.DB.prepare('SELECT COUNT(*) AS n FROM votes WHERE case_id = ?').bind(id),
    env.DB.prepare('SELECT COUNT(*) AS n FROM votes WHERE case_id = ? AND iph = ? AND created_at > ?').bind(id, iph, now - HOUR)
  ]);
  if (mineR.results[0].n > 0) return err('voted', 409);
  if (totalR.results[0].n >= L.votes) return err('full', 409);
  if (rateR.results[0].n >= L.rate) return err('rate', 429);
  let name = clip(b.name, L.name); if (name === ANON) name = '';     // 匿名就是不记名字
  /* 两个上限也写进插入语句里一起判断：很多票同时到，也不会超过上限 */
  let res;
  try {
    res = await env.DB.batch([
      env.DB.prepare('INSERT INTO votes (id, case_id, visitor, verdict, name, msg, iph, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM votes WHERE case_id = ?) < ? AND (SELECT COUNT(*) FROM votes WHERE case_id = ? AND iph = ? AND created_at > ?) < ?')
        .bind(makeId(10, LOW), id, visitor, b.verdict, name, clip(b.msg, L.msg), iph, now, id, L.votes, id, iph, now - HOUR, L.rate),
      env.DB.prepare('UPDATE votes SET iph = NULL WHERE case_id = ? AND iph IS NOT NULL AND created_at <= ?').bind(id, now - HOUR)
    ]);
  } catch (e) {
    if (String(e && e.message).includes('UNIQUE')) return err('voted', 409);    // 同一个人同时点了两次：只有一次算数
    throw e;
  }
  if (res[0].meta.changes !== 1) {      // 检查之后、写入之前被别人抢先了：看看是哪个上限满了
    const total = (await env.DB.prepare('SELECT COUNT(*) AS n FROM votes WHERE case_id = ?').bind(id).first()).n;
    return total >= L.votes ? err('full', 409) : err('rate', 429);
  }
  return json({ ok: true });
}

async function addNote(req, env, id) {
  const visitor = visitorOf(req); if (!visitor) return err('bad');
  const b = await readBody(req), msg = clip(b.msg, L.note);
  const c = await caseRow(env, id);
  if (!c) return err('missing', 404);
  if (c.closed) return err('closed', 409);
  const v = await env.DB.prepare('SELECT id FROM votes WHERE case_id = ? AND visitor = ?').bind(id, visitor).first();
  if (!v) return err('novote', 409);
  if (!msg) return err('empty');
  /* 条数上限写在插入语句里一起判断：同时发来两条，也不会超过上限 */
  const r = await env.DB.prepare('INSERT INTO notes (id, case_id, vote_id, msg, created_at) SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM notes WHERE vote_id = ?) < ?')
    .bind(makeId(10, LOW), id, v.id, msg, Date.now(), v.id, L.notes).run();
  if (r.meta.changes !== 1) return err('limit', 409);
  return json({ ok: true });
}

/* 被告删除整个案子：追加的意见、判决、照片、案子本身，一起删掉 */
async function deleteCase(req, env, id) {
  const c = await caseRow(env, id);
  if (!c) return err('missing', 404);
  if (!isOwner(req, c)) return err('forbidden', 403);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM notes WHERE case_id = ?').bind(id),
    env.DB.prepare('DELETE FROM votes WHERE case_id = ?').bind(id),
    env.DB.prepare('DELETE FROM case_imgs WHERE case_id = ?').bind(id),
    env.DB.prepare('DELETE FROM cases WHERE id = ?').bind(id)
  ]);
  return json({ ok: true });
}

async function ownerAction(req, env, id, sql) {
  const c = await caseRow(env, id);
  if (!c) return err('missing', 404);
  if (!isOwner(req, c)) return err('forbidden', 403);
  await env.DB.prepare(sql).bind(id).run();
  return json({ ok: true });
}

/* 把网页发出去：告诉它接口在哪，并给聊天软件的链接预览准备标题 */
async function page(env, url) {
  let title = '你还是剁手吧', desc = '想买又下不了手？开个庭，让朋友来判：准了，还是驳回。';
  const pp = url.pathname.replace(/\/$/, '');
  if (pp === '/about') { title = '玩法说明 · 你还是剁手吧'; desc = '你还是剁手吧怎么玩：开庭、发链接、朋友投「准了」或「驳回」。'; }
  if (pp === '/privacy') { title = '隐私政策 · 你还是剁手吧'; desc = '你还是剁手吧保存哪些内容、谁能看到，以及如何删除你的内容。'; }
  const m = /^\/c\/([a-z0-9]{6})\/?$/.exec(url.pathname);
  if (m && env.DB) { try { await init(env); const c = await env.DB.prepare('SELECT owner, item FROM cases WHERE id = ?').bind(m[1]).first(); if (c) title = c.owner + '想买' + c.item + '，请你来判'; } catch (e) {} }
  /* 联系方式从后台设置的变量里读（CONTACT_EMAIL、CONTACT_WECHAT），不写在代码里；没设置时隐私政策页显示占位 */
  const contact = JSON.stringify({ email: String(env.CONTACT_EMAIL || '').slice(0, 254), wechat: String(env.CONTACT_WECHAT || '').slice(0, 40) }).replace(/</g, '\\u003c');
  const head = '<script>window.JG_API="/api";window.JG_CONTACT=' + contact + ';</script><meta property="og:title" content="' + esc(title) + '"><meta property="og:description" content="' + esc(desc) + '"><meta property="og:type" content="website"><meta property="og:site_name" content="你还是剁手吧"><meta property="og:url" content="' + esc(url.origin + url.pathname) + '">'
    + '<meta property="og:image" content="' + esc(url.origin) + '/share.png"><meta property="og:image:width" content="400"><meta property="og:image:height" content="400"><link rel="icon" type="image/png" href="/share.png"><link rel="apple-touch-icon" href="/share.png">'
    + '<meta name="twitter:card" content="summary"><meta name="description" content="' + esc(desc) + '">' + (m ? '<meta name="robots" content="noindex">' : '');
  const html = HTML.replace('<meta charset="utf-8">', () => '<meta charset="utf-8">' + head).replace(/<title>[^<]*<\/title>/, () => '<title>' + esc(title) + '</title>')
    /* 微信转发、分享到朋友圈时，卡片上的小图取页面里第一张够大的图：放一张不占地方的正方形图在最前面 */
    .replace('<body>', () => '<body><div aria-hidden="true" style="position:absolute;width:0;height:0;overflow:hidden"><img src="/share.png" width="400" height="400" alt=""></div>');
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin' } });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname, method = req.method;
    if (!p.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
      if (p === '/favicon.ico') return new Response(null, { status: 204 });
      if (p === '/share.png') { const bin = atob(SHARE_PNG), buf = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
        return new Response(buf, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' } }); }
      if (p === '/robots.txt') return new Response('User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /c/\n', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      if (!/^\/(new|about|privacy|c\/[a-z0-9]{6})?\/?$/.test(p)) return Response.redirect(url.origin + '/', 302);     // 不认识的地址回首页
      return page(env, url);
    }
    if (!env.DB) return json({ error: 'no-database', hint: 'Bind a D1 database to this Worker with the variable name DB.' }, 500);
    try {
      await init(env);
      let m;
      if (p === '/api/cases' && method === 'POST') return await createCase(req, env);
      if ((m = /^\/api\/cases\/([a-z0-9]{6})$/.exec(p)) && method === 'GET') return await getCase(req, env, m[1]);
      if ((m = /^\/api\/cases\/([a-z0-9]{6})\/img$/.exec(p)) && method === 'GET') return await getImg(env, m[1]);
      if ((m = /^\/api\/cases\/([a-z0-9]{6})\/votes$/.exec(p)) && method === 'POST') return await vote(req, env, m[1]);
      if ((m = /^\/api\/cases\/([a-z0-9]{6})\/notes$/.exec(p)) && method === 'POST') return await addNote(req, env, m[1]);
      if ((m = /^\/api\/cases\/([a-z0-9]{6})\/delete$/.exec(p)) && method === 'POST') return await deleteCase(req, env, m[1]);
      if ((m = /^\/api\/cases\/([a-z0-9]{6})\/close$/.exec(p)) && method === 'POST') return await ownerAction(req, env, m[1], 'UPDATE cases SET closed = 1 WHERE id = ?');
      return err('not-found', 404);
    } catch (e) {
      if (e instanceof BadBody) return err('bad');
      return json({ error: e && e.message === 'too large' ? 'bad' : 'server' }, e && e.message === 'too large' ? 413 : 500);
    }
  }
};
