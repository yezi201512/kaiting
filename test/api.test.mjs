/* 接口测试：直接调用构建好的 dist/worker.js，数据库用内存里的 SQLite 模拟。
   运行：npm test（会先构建） */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createD1 } from './d1.mjs';

const WORKER = new URL('../dist/worker.js', import.meta.url);
let n = 0;

/* 每个测试一个全新的 Worker 和数据库（Worker 里缓存了建表状态，所以每次重新导入） */
async function setup(env = {}) {
  const mod = await import(WORKER.href + '?t=' + (++n));
  const DB = createD1();
  const fullEnv = { DB, ...env };
  const call = async (method, path, { body, visitor, key, ip = '203.0.113.1', raw } = {}) => {
    const headers = { 'cf-connecting-ip': ip };
    if (visitor) headers['x-visitor'] = visitor;
    if (key) headers['x-owner-key'] = key;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await mod.default.fetch(new Request('https://kaiting.test' + path, {
      method, headers, body: body === undefined ? undefined : (raw ? body : JSON.stringify(body)), redirect: 'manual'
    }), fullEnv);
    const type = res.headers.get('content-type') || '';
    return { status: res.status, res, data: type.includes('json') ? await res.json() : null };
  };
  return { call, DB };
}

const V = (i = 0) => ('visitor' + String(i).padStart(9, '0')).slice(-16).replace(/[^a-z0-9]/g, 'x');   // 16 位小写字母数字
const newCase = (call, extra = {}, opts = {}) => call('POST', '/api/cases', { body: { owner: '小明', item: '降噪耳机', ...extra }, ...opts });
const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/* ── 页面 ── */

test('首页带上接口地址和联系方式', async () => {
  const { call } = await setup({ CONTACT_EMAIL: 'hi@example.com' });
  const { status, res } = await call('GET', '/');
  assert.equal(status, 200);
  const html = await res.text();
  assert.match(html, /window\.JG_API="\/api"/);
  assert.match(html, /"email":"hi@example\.com"/);
  assert.match(html, /<title>你还是剁手吧<\/title>/);
  assert.doesNotMatch(html, /noindex/);
});

test('案件页的标题是「某某想买某某」，且不让搜索引擎收录', async () => {
  const { call } = await setup();
  const { data } = await newCase(call);
  const html = await (await call('GET', '/c/' + data.id)).res.text();
  assert.match(html, /<title>小明想买降噪耳机，请你来判<\/title>/);
  assert.match(html, /<meta name="robots" content="noindex">/);
});

test('案件页标题里的特殊字符会被转义', async () => {
  const { call } = await setup();
  const { data } = await newCase(call, { owner: '<b>"x"', item: '</title>' });
  const html = await (await call('GET', '/c/' + data.id)).res.text();
  assert.match(html, /<title>&lt;b&gt;&quot;x&quot;想买&lt;\/title&gt;，请你来判<\/title>/);
});

test('不认识的地址回首页；非 GET 被拒绝', async () => {
  const { call } = await setup();
  const r = await call('GET', '/nope');
  assert.equal(r.status, 302);
  assert.equal(r.res.headers.get('location'), 'https://kaiting.test/');
  assert.equal((await call('POST', '/')).status, 405);
});

test('share.png 是 400×400 的 PNG；robots.txt 挡住 /api/ 和 /c/', async () => {
  const { call } = await setup();
  const png = Buffer.from(await (await call('GET', '/share.png')).res.arrayBuffer());
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(png.readUInt32BE(16), 400);
  assert.equal(png.readUInt32BE(20), 400);
  const robots = await (await call('GET', '/robots.txt')).res.text();
  assert.match(robots, /Disallow: \/api\//);
  assert.match(robots, /Disallow: \/c\//);
});

test('没绑定数据库时给出明确提示', async () => {
  const mod = await import(WORKER.href + '?t=' + (++n));
  const res = await mod.default.fetch(new Request('https://kaiting.test/api/cases/abcdef'), {});
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'no-database');
});

/* ── 发起 ── */

test('发起案子：返回 6 位案号和 24 位密钥', async () => {
  const { call } = await setup();
  const { status, data } = await newCase(call);
  assert.equal(status, 200);
  assert.match(data.id, /^[a-z0-9]{6}$/);
  assert.match(data.key, /^[A-Za-z0-9]{24}$/);
});

test('发起案子：姓名和物品必填，按字符数截断', async () => {
  const { call } = await setup();
  assert.equal((await newCase(call, { owner: '  ' })).data.error, 'bad');
  assert.equal((await newCase(call, { item: '' })).data.error, 'bad');
  const { data } = await newCase(call, { owner: '😀'.repeat(20), item: '字'.repeat(30), reason: 'a'.repeat(200) });
  const g = (await call('GET', '/api/cases/' + data.id, { key: data.key })).data.case;
  assert.equal(Array.from(g.owner).length, 12);
  assert.equal(Array.from(g.item).length, 20);
  assert.equal(g.reason.length, 100);
  assert.equal(g.alt, '无');
  assert.equal(g.cur, 'EUR');
});

test('发起案子：不是 JSON 对象的请求一律 400', async () => {
  const { call } = await setup();
  for (const body of ['{', 'null', '[1]']) {
    const r = await call('POST', '/api/cases', { body, raw: true });
    assert.equal(r.status, 400);
    assert.equal(r.data.error, 'bad');
  }
});

test('涉案金额按填写的原样保存（逗号或小数点）', async () => {
  const { call } = await setup();
  const a = (await newCase(call, { price: 12.13, priceText: '12,13', cur: 'CNY' })).data;
  const ga = (await call('GET', '/api/cases/' + a.id, { key: a.key })).data.case;
  assert.equal(ga.priceText, '12,13');
  assert.equal(ga.price, 12.13);
  assert.equal(ga.cur, 'CNY');
  assert.equal((await newCase(call, { priceText: '1.234' })).data.error, 'bad');
  assert.equal((await newCase(call, { priceText: '12345678901' })).data.error, 'bad');
});

test('证物照片单独读取，并长期缓存', async () => {
  const { call } = await setup();
  const { data } = await newCase(call, { img: PNG_1PX });
  const g = (await call('GET', '/api/cases/' + data.id, { key: data.key })).data.case;
  assert.equal(g.img, '/api/cases/' + data.id + '/img');
  const r = await call('GET', g.img);
  assert.equal(r.res.headers.get('content-type'), 'image/png');
  assert.match(r.res.headers.get('cache-control'), /immutable/);
  assert.equal((await newCase(call, { img: 'data:image/svg+xml;base64,PHN2Zz4=' })).data.error, 'bad');
});

test('同一个 IP 每小时最多发起 20 个案子', async () => {
  const { call } = await setup();
  for (let i = 0; i < 20; i++) assert.equal((await newCase(call)).status, 200);
  const r = await newCase(call);
  assert.equal(r.status, 429);
  assert.equal(r.data.error, 'rate');
  assert.equal((await newCase(call, {}, { ip: '203.0.113.2' })).status, 200);
});

test('数据库里不存 IP 本身；设置 IP_SALT 后指纹随之改变', async () => {
  const a = await setup(), b = await setup({ IP_SALT: 'secret' });
  await newCase(a.call); await newCase(b.call);
  const ha = a.DB._db.prepare('SELECT iph FROM cases').get().iph, hb = b.DB._db.prepare('SELECT iph FROM cases').get().iph;
  assert.match(ha, /^[0-9a-f]{24}$/);
  assert.notEqual(ha, hb);
  assert.ok(!JSON.stringify(a.DB._db.prepare('SELECT * FROM cases').all()).includes('203.0.113.1'));
});

/* ── 可见性 ── */

test('没投票的人看不到票数；投过的人、被告、结案后的所有人能看到', async () => {
  const { call } = await setup();
  const { id, key } = (await newCase(call)).data;
  await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'yes', msg: '买吧' }, visitor: V(1) });

  const stranger = (await call('GET', '/api/cases/' + id, { visitor: V(2) })).data;
  assert.equal(stranger.visible, false);
  assert.equal(stranger.tally, null);
  assert.equal(stranger.votes, null);
  assert.equal(stranger.mine, false);

  const voter = (await call('GET', '/api/cases/' + id, { visitor: V(1) })).data;
  assert.deepEqual(voter.tally, { yes: 1, no: 0 });
  assert.equal(voter.myVote.verdict, 'yes');
  assert.equal(voter.votes[0].mine, true);

  const owner = (await call('GET', '/api/cases/' + id, { key })).data;
  assert.equal(owner.mine, true);
  assert.deepEqual(owner.tally, { yes: 1, no: 0 });

  const wrongKey = (await call('GET', '/api/cases/' + id, { key: key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A') })).data;
  assert.equal(wrongKey.mine, false);
  assert.equal(wrongKey.visible, false);

  await call('POST', `/api/cases/${id}/close`, { key });
  const after = (await call('GET', '/api/cases/' + id, { visitor: V(3) })).data;
  assert.equal(after.case.closed, true);
  assert.equal(after.visible, true);
  assert.equal(after.votes.length, 1);
});

test('返回给别人的数据里没有浏览器编号和被告密钥', async () => {
  const { call } = await setup();
  const { id, key } = (await newCase(call)).data;
  await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'no' }, visitor: V(1) });
  const text = JSON.stringify((await call('GET', '/api/cases/' + id, { key })).data);
  assert.ok(!text.includes(V(1)));
  assert.ok(!text.includes(key));
});

test('不存在的案子返回 missing', async () => {
  const { call } = await setup();
  const r = await call('GET', '/api/cases/zzzzzz');
  assert.equal(r.status, 404);
  assert.equal(r.data.error, 'missing');
});

/* ── 投票 ── */

test('一人一票，不能更改', async () => {
  const { call } = await setup();
  const { id } = (await newCase(call)).data;
  assert.equal((await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'yes' }, visitor: V(1) })).data.ok, true);
  const again = await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'no' }, visitor: V(1) });
  assert.equal(again.status, 409);
  assert.equal(again.data.error, 'voted');
});

test('投票必须带浏览器编号和有效的判决', async () => {
  const { call } = await setup();
  const { id } = (await newCase(call)).data;
  assert.equal((await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'yes' } })).data.error, 'bad');
  assert.equal((await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'maybe' }, visitor: V(1) })).data.error, 'bad');
  assert.equal((await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'yes' }, visitor: 'SHORT' })).data.error, 'bad');
});

test('填「匿名陪审员」等于不填名字', async () => {
  const { call } = await setup();
  const { id, key } = (await newCase(call)).data;
  await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'yes', name: '匿名陪审员' }, visitor: V(1) });
  await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'no', name: '小红' }, visitor: V(2) });
  const names = (await call('GET', '/api/cases/' + id, { key })).data.votes.map(v => v.name);
  assert.deepEqual(names, ['', '小红']);
});

test('同一个 IP 对同一个案子每小时最多 15 票', async () => {
  const { call } = await setup();
  const { id } = (await newCase(call)).data;
  for (let i = 0; i < 15; i++) assert.equal((await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'yes' }, visitor: V(i) })).status, 200);
  const r = await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'yes' }, visitor: V(99) });
  assert.equal(r.status, 429);
  assert.equal(r.data.error, 'rate');
  assert.equal((await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'yes' }, visitor: V(99), ip: '198.51.100.7' })).status, 200);
});

test('每个案子最多 500 票', async () => {
  const { call } = await setup();
  const { id } = (await newCase(call)).data;
  for (let i = 0; i < 500; i++) {
    const r = await call('POST', `/api/cases/${id}/votes`, { body: { verdict: i % 2 ? 'yes' : 'no' }, visitor: V(i), ip: '10.0.' + (i >> 4) + '.' + (i & 15) });
    assert.equal(r.status, 200);
  }
  const r = await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'yes' }, visitor: V(1000), ip: '10.9.9.9' });
  assert.equal(r.data.error, 'full');
});

test('结案后不能投票', async () => {
  const { call } = await setup();
  const { id, key } = (await newCase(call)).data;
  await call('POST', `/api/cases/${id}/close`, { key });
  assert.equal((await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'yes' }, visitor: V(1) })).data.error, 'closed');
});

/* ── 追加意见 ── */

test('追加意见：要先投票、不能为空、每人最多 5 条', async () => {
  const { call } = await setup();
  const { id, key } = (await newCase(call)).data;
  const note = (msg, v = V(1)) => call('POST', `/api/cases/${id}/notes`, { body: { msg }, visitor: v });
  assert.equal((await note('先说一句')).data.error, 'novote');
  await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'no' }, visitor: V(1) });
  assert.equal((await note('   ')).data.error, 'empty');
  for (let i = 0; i < 5; i++) assert.equal((await note('第' + i + '条')).data.ok, true);
  assert.equal((await note('第六条')).data.error, 'limit');
  const v = (await call('GET', '/api/cases/' + id, { key })).data.votes[0];
  assert.equal(v.notes.length, 5);
  await call('POST', `/api/cases/${id}/close`, { key });
  assert.equal((await note('结案后', V(1))).data.error, 'closed');
});

/* ── 被告的操作 ── */

test('只有带对密钥的被告能结案和删除', async () => {
  const { call } = await setup();
  const { id, key } = (await newCase(call)).data;
  assert.equal((await call('POST', `/api/cases/${id}/close`)).status, 403);
  assert.equal((await call('POST', `/api/cases/${id}/delete`, { key: 'x'.repeat(24) })).data.error, 'forbidden');
  assert.equal((await call('POST', `/api/cases/${id}/close`, { key })).data.ok, true);
});

test('删除案子会连同照片、判决和意见一起删掉', async () => {
  const { call, DB } = await setup();
  const { id, key } = (await newCase(call, { img: PNG_1PX })).data;
  await call('POST', `/api/cases/${id}/votes`, { body: { verdict: 'yes' }, visitor: V(1) });
  await call('POST', `/api/cases/${id}/notes`, { body: { msg: '补充' }, visitor: V(1) });
  assert.equal((await call('POST', `/api/cases/${id}/delete`, { key })).data.ok, true);
  for (const t of ['cases', 'case_imgs', 'votes', 'notes']) assert.equal(DB._db.prepare('SELECT COUNT(*) AS n FROM ' + t).get().n, 0, t);
  assert.equal((await call('GET', '/api/cases/' + id)).data.error, 'missing');
  assert.equal((await call('GET', `/api/cases/${id}/img`)).status, 404);
});

/* ── 网页和服务器的约定 ── */

test('网页和服务器的字数、票数上限一致', () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
  const parse = (src, re) => Object.fromEntries([...re.exec(src)[1].matchAll(/(\w+)\s*:\s*(\d+)/g)].map(m => [m[1], +m[2]]));
  const page = parse(html, /const L = \{([^}]*)\}/), srv = parse(server, /const L = \{([^}]*)\}/);
  for (const k of Object.keys(page)) assert.equal(page[k], srv[k], k);
});
