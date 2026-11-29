/**
 * NFC 工具清点 · Cloudflare Pages 版入口（_worker.js）
 * 同源提供网页 + /api 接口；D1 绑定变量名仍为 DB
 * ============================================================
 * 与 KV 版对外接口完全一致，两个网页（扫描端 / 钉钉查看端）无需任何改动。
 * 存储改用 D1（SQLite）：强一致、按行写入、并发安全、支持 7 天时间点恢复。
 *
 * 部署：Cloudflare → Workers 新建 → 粘贴本文件 → 部署
 *      创建 D1 数据库 → 在 D1 控制台执行 schema.sql → 绑定到本 Worker
 *      绑定变量名必须为：DB
 *
 * 环境变量 / Secrets：
 *   READ_KEY      读取口令（查看端与扫描端都填）
 *   WRITE_KEY     写入口令（扫描端 / 维护指定人 / 推送需要）
 *   ADMIN_KEY     管理员口令（免登不可用时的兜底校验）
 *   ALLOW_ORIGINS 逗号分隔的允许来源（填了你的网页地址后，网页无需口令即可读写，
 *                 员工零配置；陌生网站仍无法写入）。例：
 *                 https://你的用户名.github.io,https://你的域名.com
 *   ROBOT_WEBHOOK 钉钉群机器人 Webhook（群内 @ 需要）
 *   ROBOT_SECRET  机器人加签密钥（机器人用加签时填）
 *   DT_APP_KEY    钉钉应用 AppKey（免登 / 选人 / 工作通知需要）
 *   DT_APP_SECRET 钉钉应用 AppSecret
 *   DT_AGENT_ID   钉钉应用 AgentId（工作通知需要）
 *
 * 所有密钥只存在于服务端，不下发到浏览器。
 */

const VERSION = '2.0.0-d1';
const MAX_RECORDS = 400;
const MAX_PEOPLE = 3;

/* ---------------- 基础 ---------------- */
function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,X-Read-Key,X-Write-Key,X-Admin-Key',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}
function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json;charset=utf-8', 'Cache-Control': 'no-store' }, corsHeaders())
  });
}
function fail(msg, status) { return json({ ok: false, error: msg }, status || 400); }
async function readBody(req) { try { return await req.json(); } catch (e) { return {}; } }
function nowTs() { return Date.now(); }
function clampStr(v, max) { return String(v == null ? '' : v).slice(0, max || 200); }
function jparse(s, fallback) { try { const v = JSON.parse(s); return v == null ? fallback : v; } catch (e) { return fallback; } }

/* ---------------- D1 存储 ---------------- */
function rowToRecord(r) {
  return {
    id: r.id, name: r.name, status: r.status,
    createdAt: r.created_at, updatedAt: r.updated_at,
    totalCount: r.total_count, missCount: r.miss_count,
    rec: jparse(r.rec_json, []), chk: jparse(r.chk_json, []),
    matchIds: jparse(r.match_json, {}), source: r.source
  };
}
async function getRecords(env) {
  const res = await env.DB.prepare('SELECT * FROM records ORDER BY created_at DESC, id DESC LIMIT ?').bind(MAX_RECORDS).all();
  return (res.results || []).map(rowToRecord);
}
async function upsertRecord(env, rec) {
  await env.DB.prepare(
    'INSERT INTO records (id,name,status,created_at,updated_at,total_count,miss_count,rec_json,chk_json,match_json,source) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(id) DO UPDATE SET name=excluded.name, status=excluded.status, updated_at=excluded.updated_at, ' +
    'total_count=excluded.total_count, miss_count=excluded.miss_count, rec_json=excluded.rec_json, ' +
    'chk_json=excluded.chk_json, match_json=excluded.match_json, source=excluded.source'
  ).bind(rec.id, rec.name, rec.status, rec.createdAt, rec.updatedAt, rec.totalCount, rec.missCount,
    JSON.stringify(rec.rec), JSON.stringify(rec.chk), JSON.stringify(rec.matchIds), rec.source).run();
  // 保留最新 MAX_RECORDS 条
  await env.DB.prepare('DELETE FROM records WHERE id NOT IN (SELECT id FROM records ORDER BY created_at DESC, id DESC LIMIT ?)').bind(MAX_RECORDS).run();
}
async function deleteRecord(env, id) {
  if (id === '__all__') await env.DB.prepare('DELETE FROM records').run();
  else await env.DB.prepare('DELETE FROM records WHERE id=?').bind(id).run();
}
function defaultConfig() {
  return { notifyEnabled: false, channel: 'group', people: [], updatedAt: 0, updatedBy: '', enabledBy: '' };
}
async function getConfig(env) {
  let row = await env.DB.prepare('SELECT * FROM config WHERE id=1').first();
  if (!row) {
    await env.DB.prepare('INSERT OR IGNORE INTO config (id,notify_enabled,channel,people_json,updated_at,updated_by,enabled_by) VALUES (1,0,?,?,0,?,?)')
      .bind('group', '[]', '', '').run();
    row = await env.DB.prepare('SELECT * FROM config WHERE id=1').first();
  }
  const c = {
    notifyEnabled: !!row.notify_enabled,
    channel: row.channel === 'work' ? 'work' : 'group',
    people: jparse(row.people_json, []).slice(0, MAX_PEOPLE),
    updatedAt: row.updated_at, updatedBy: row.updated_by, enabledBy: row.enabled_by
  };
  return c;
}
async function putConfig(env, c) {
  c.updatedAt = nowTs();
  await env.DB.prepare('UPDATE config SET notify_enabled=?, channel=?, people_json=?, updated_at=?, updated_by=?, enabled_by=? WHERE id=1')
    .bind(c.notifyEnabled ? 1 : 0, c.channel, JSON.stringify(c.people.slice(0, MAX_PEOPLE)), c.updatedAt, c.updatedBy || '', c.enabledBy || '').run();
  return c;
}
async function cacheGet(env, k) {
  const row = await env.DB.prepare('SELECT v,exp FROM kv_cache WHERE k=?').bind(k).first();
  if (!row) return null;
  if (row.exp && row.exp < nowTs()) return null;
  return row.v;
}
async function cachePut(env, k, v, exp) {
  await env.DB.prepare('INSERT INTO kv_cache (k,v,exp) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, exp=excluded.exp')
    .bind(k, v, exp || 0).run();
}

/* ---------------- 鉴权 ---------------- */
/** 来源白名单：Origin/Referer 命中即视为可信网页，无需读写口令 */
function allowedOrigin(req, env) {
  const raw = env.ALLOW_ORIGINS || '';
  if (!raw.trim()) return false;
  const list = raw.split(',').map(x => String(x).trim().replace(/\/+$/, '')).filter(Boolean);
  if (!list.length) return false;
  let o = req.headers.get('Origin') || '';
  if (!o) {
    const ref = req.headers.get('Referer') || '';
    try { o = ref ? new URL(ref).origin : ''; } catch (e) { o = ''; }
  }
  if (!o) return false;
  const origin = o.replace(/\/+$/, '');
  return list.some(x => origin === x || origin.startsWith(x + '/'));
}
function checkRead(req, env, url) {
  if (allowedOrigin(req, env)) return true;
  const k = req.headers.get('X-Read-Key') || url.searchParams.get('key') || '';
  if (!env.READ_KEY) return true;
  return k === env.READ_KEY;
}
function checkWrite(req, env) {
  if (allowedOrigin(req, env)) return true;
  const k = req.headers.get('X-Write-Key') || '';
  if (!env.WRITE_KEY) return false;
  return k === env.WRITE_KEY;
}
function checkAdminKey(req, env, body) {
  const k = req.headers.get('X-Admin-Key') || (body && body.adminKey) || '';
  return !!env.ADMIN_KEY && k === env.ADMIN_KEY;
}

/* ---------------- 钉钉服务端 ---------------- */
async function dtAccessToken(env) {
  if (!env.DT_APP_KEY || !env.DT_APP_SECRET) return null;
  const cached = await cacheGet(env, 'dt_token');
  if (cached) { try { const o = JSON.parse(cached); if (o && o.token && o.exp > nowTs() + 60000) return o.token; } catch (e) {} }
  const res = await fetch('https://api.dingtalk.com/v1.0/oauth2/accessToken', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appKey: env.DT_APP_KEY, appSecret: env.DT_APP_SECRET })
  });
  const data = await res.json().catch(() => ({}));
  if (!data || !data.accessToken) return null;
  const exp = nowTs() + (Number(data.expireIn || 7200) - 300) * 1000;
  await cachePut(env, 'dt_token', JSON.stringify({ token: data.accessToken, exp }), exp);
  return data.accessToken;
}
async function dtUserByCode(env, code) {
  const token = await dtAccessToken(env);
  if (!token) return { ok: false, error: '服务端未配置钉钉 AppKey/AppSecret' };
  const r1 = await fetch('https://oapi.dingtalk.com/topapi/v2/user/getuserinfo?access_token=' + token, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: String(code || '') })
  });
  const d1 = await r1.json().catch(() => ({}));
  if (!d1 || d1.errcode !== 0 || !d1.result || !d1.result.userid) return { ok: false, error: '免登换取用户失败：' + ((d1 && d1.errmsg) || '未知错误') };
  const userid = d1.result.userid;
  const r2 = await fetch('https://oapi.dingtalk.com/topapi/v2/user/get?access_token=' + token, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userid, language: 'zh_CN' })
  });
  const d2 = await r2.json().catch(() => ({}));
  const u = (d2 && d2.result) || {};
  const isAdmin = u.admin === true || u.isAdmin === true || d1.result.is_sys === true;
  return { ok: true, user: { userid, name: u.name || d1.result.name || userid, mobile: u.mobile || '', isAdmin: !!isAdmin } };
}
async function dtSearchUser(env, query) {
  const token = await dtAccessToken(env);
  if (!token) return { ok: false, error: '服务端未配置钉钉应用凭证，请用手动填写' };
  const r = await fetch('https://api.dingtalk.com/v1.0/contact/users/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-acs-dingtalk-access-token': token },
    body: JSON.stringify({ queryWord: String(query || ''), offset: 0, size: 20 })
  });
  const d = await r.json().catch(() => ({}));
  return { ok: true, users: ((d && d.list) || []).map(x => ({ userid: x.userid || x, name: x.name || '' })) };
}
async function dtWorkNotify(env, userids, markdown) {
  if (!env.DT_AGENT_ID) return { ok: false, error: '服务端未配置 DT_AGENT_ID，无法发送工作通知' };
  const token = await dtAccessToken(env);
  if (!token) return { ok: false, error: '服务端未配置钉钉应用凭证' };
  const r = await fetch('https://oapi.dingtalk.com/topapi/message/corpconversation/asyncsend_v2?access_token=' + token, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent_id: env.DT_AGENT_ID, userid_list: userids.join(','), msg: { msgtype: 'markdown', markdown: { title: markdown.title, text: markdown.text } } })
  });
  const d = await r.json().catch(() => ({}));
  if (d && d.errcode === 0) return { ok: true, taskId: d.task_id };
  return { ok: false, error: (d && d.errmsg) || '工作通知发送失败' };
}

/* ---------------- 群机器人 ---------------- */
function b64(buf) { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); }
async function hmacSign(secret, ts) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(ts + '\n' + secret));
  return b64(sig);
}
async function robotSend(env, payload) {
  const hook = env.ROBOT_WEBHOOK;
  if (!hook) return { ok: false, error: '服务端未配置 ROBOT_WEBHOOK' };
  let url = hook;
  if (env.ROBOT_SECRET) {
    const ts = nowTs(); const sign = await hmacSign(env.ROBOT_SECRET, ts);
    url += (url.indexOf('?') >= 0 ? '&' : '?') + 'timestamp=' + ts + '&sign=' + encodeURIComponent(sign);
  }
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json;charset=utf-8' }, body: JSON.stringify(payload) });
  const d = await r.json().catch(() => ({}));
  if (d && d.errcode === 0) return { ok: true };
  return { ok: false, error: (d && d.errmsg) || ('HTTP ' + r.status) };
}

/* ---------------- 消息 ---------------- */
function statusText(s) { return s === 'ok' ? '清点无遗漏' : (s === 'error' ? '清点状态异常' : '已记录待清点'); }
function missNames(rec) { const mid = rec.matchIds || {}; const out = []; (rec.rec || []).forEach(t => { if (!mid[t.id]) out.push(t.name); }); return out; }
function buildMarkdown(rec, cfg) {
  const miss = missNames(rec); const L = [];
  L.push('#### 🔧 工具清点 · ' + rec.name);
  L.push('- 状态：**' + statusText(rec.status) + '**');
  L.push('- 记录总数：' + (rec.totalCount || (rec.rec || []).length) + ' 件');
  if (rec.status !== 'pending') {
    L.push('- 已清点：' + ((rec.chk || []).length) + ' 件');
    L.push('- 遗漏：**' + (rec.missCount || miss.length) + ' 件**');
    if (miss.length) L.push('- 遗漏工具：' + miss.slice(0, 25).join('、') + (miss.length > 25 ? ' 等共 ' + miss.length + ' 件' : ''));
  } else L.push('- 清点进度：待清点');
  if (cfg.people.length) L.push('- 责任人：' + cfg.people.map(p => p.name).join('、'));
  L.push(''); L.push('> 来自 NFC 工具清点 · 云端同步(D1)');
  let text = L.join('\n\n');
  if (text.length > 3600) text = text.slice(0, 3600) + '\n\n（内容过长已截断）';
  return { title: '工具清点 ' + rec.name, text };
}
async function dispatchNotify(env, cfg, rec) {
  const md = buildMarkdown(rec, cfg);
  if (cfg.channel === 'work') {
    const ids = cfg.people.map(p => p.userid).filter(Boolean);
    if (!ids.length) return { ok: false, error: '指定人缺少 userid，无法发送工作通知（请改用群内@）' };
    const r = await dtWorkNotify(env, ids, md);
    return Object.assign({ channel: 'work', to: cfg.people.map(p => p.name) }, r);
  }
  const mobiles = cfg.people.map(p => p.mobile).filter(Boolean);
  const uids = cfg.people.map(p => p.userid).filter(Boolean);
  let text = md.text;
  if (mobiles.length) text += '\n\n' + mobiles.map(m => '@' + m).join(' ');
  const r = await robotSend(env, { msgtype: 'markdown', markdown: { title: md.title, text }, at: { atMobiles: mobiles, atUserIds: uids, isAtAll: false } });
  return Object.assign({ channel: 'group', to: cfg.people.map(p => p.name) }, r);
}

/* ---------------- 记录规范化 ---------------- */
function normalizeRecord(input) {
  if (!input || typeof input !== 'object') return null;
  const id = clampStr(input.id, 80); if (!id) return null;
  const mapT = t => ({ id: clampStr(t && t.id, 120), name: clampStr(t && t.name, 120) });
  const recArr = Array.isArray(input.rec) ? input.rec.slice(0, 500).map(mapT).filter(t => t.id || t.name) : [];
  const chkArr = Array.isArray(input.chk) ? input.chk.slice(0, 500).map(mapT).filter(t => t.id || t.name) : [];
  const mid = {};
  if (input.matchIds && typeof input.matchIds === 'object') for (const k in input.matchIds) if (input.matchIds[k]) mid[clampStr(k, 120)] = true;
  const status = ['pending', 'ok', 'error'].indexOf(input.status) >= 0 ? input.status : 'pending';
  return {
    id, name: clampStr(input.name, 80) || '未命名记录', status,
    createdAt: Number(input.createdAt) || nowTs(), updatedAt: nowTs(),
    totalCount: Number(input.totalCount) || recArr.length, missCount: Number(input.missCount) || 0,
    rec: recArr, chk: chkArr, matchIds: mid, source: clampStr(input.source, 40) || 'web'
  };
}

/* ---------------- 路由 ---------------- */
async function apiFetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });
    if (!env.DB) return fail('服务端未绑定 D1 数据库（变量名需为 DB）', 500);
    try {
      if (path === '/api/health') {
        let tables = 0;
        try { const t = await env.DB.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name IN ('records','config')").first(); tables = t ? t.c : 0; } catch (e) {}
        return json({ ok: true, version: VERSION, storage: 'D1', schemaReady: tables >= 2, serverTime: nowTs(),
          hasRobot: !!env.ROBOT_WEBHOOK, hasDingTalk: !!(env.DT_APP_KEY && env.DT_APP_SECRET), hasWorkNotify: !!env.DT_AGENT_ID, readProtected: !!env.READ_KEY,
          originAllowed: !!(env.ALLOW_ORIGINS && String(env.ALLOW_ORIGINS).trim()) });
      }
      if (path === '/api/bootstrap' && req.method === 'GET') {
        if (!checkRead(req, env, url)) return fail('读取口令不正确', 401);
        const [cfg, records] = await Promise.all([getConfig(env), getRecords(env)]);
        return json({ ok: true, config: cfg, records, serverTime: nowTs(), version: VERSION });
      }
      if (path === '/api/records' && req.method === 'POST') {
        if (!checkWrite(req, env)) return fail('写入口令不正确或未配置', 401);
        const body = await readBody(req);
        const rec = normalizeRecord(body.record);
        if (!rec) return fail('记录数据无效');
        const existing = await env.DB.prepare('SELECT created_at FROM records WHERE id=?').bind(rec.id).first();
        if (existing) rec.createdAt = existing.created_at;
        await upsertRecord(env, rec);
        let notified = null;
        const cfg = await getConfig(env);
        if (rec.status === 'error' && cfg.notifyEnabled && cfg.people.length) notified = await dispatchNotify(env, cfg, rec);
        return json({ ok: true, record: rec, notified });
      }
      if (path === '/api/records/delete' && req.method === 'POST') {
        const body = await readBody(req);
        if (!checkWrite(req, env)) return fail('写入口令不正确', 401);
        if (!checkAdminKey(req, env, body) && !(body.actor && body.actor.isAdmin)) return fail('需要管理员权限', 403);
        await deleteRecord(env, clampStr(body.id, 80));
        const n = await env.DB.prepare('SELECT count(*) AS c FROM records').first();
        return json({ ok: true, count: n ? n.c : 0 });
      }
      if (path === '/api/config' && req.method === 'GET') {
        if (!checkRead(req, env, url)) return fail('读取口令不正确', 401);
        return json({ ok: true, config: await getConfig(env) });
      }
      if (path === '/api/config' && req.method === 'POST') {
        if (!checkWrite(req, env)) return fail('写入口令不正确', 401);
        const body = await readBody(req);
        const cfg = await getConfig(env);
        const isAdmin = checkAdminKey(req, env, body) || !!(body.actor && body.actor.isAdmin);
        if (body.notifyEnabled !== undefined) {
          if (!isAdmin) return fail('总开关仅子管理员及以上可操作', 403);
          cfg.notifyEnabled = !!body.notifyEnabled;
          cfg.enabledBy = clampStr((body.actor && body.actor.name) || '管理员', 40);
        }
        if (body.channel !== undefined) {
          if (!isAdmin) return fail('通知方式仅管理员可改', 403);
          cfg.channel = body.channel === 'work' ? 'work' : 'group';
        }
        if (body.people !== undefined) {
          if (!cfg.notifyEnabled && !isAdmin) return fail('功能未开启，无法设置指定人', 403);
          if (!Array.isArray(body.people)) return fail('指定人数据无效');
          const seen = {}; const people = [];
          for (const p of body.people.slice(0, MAX_PEOPLE)) {
            const key = clampStr(p && (p.userid || p.mobile || p.name), 80);
            if (!key || seen[key]) continue; seen[key] = true;
            people.push({ userid: clampStr(p.userid, 80), name: clampStr(p.name, 40) || '未命名', mobile: clampStr(p.mobile, 20) });
          }
          cfg.people = people;
          cfg.updatedBy = clampStr((body.actor && body.actor.name) || '成员', 40);
        }
        await putConfig(env, cfg);
        return json({ ok: true, config: cfg });
      }
      if (path === '/api/notify' && req.method === 'POST') {
        if (!checkWrite(req, env)) return fail('写入口令不正确', 401);
        const body = await readBody(req);
        const cfg = await getConfig(env);
        if (!cfg.people.length) return fail('尚未设置指定人');
        let rec;
        if (body.recordId) {
          const row = await env.DB.prepare('SELECT * FROM records WHERE id=?').bind(body.recordId).first();
          if (!row) return fail('记录不存在', 404);
          rec = rowToRecord(row);
        } else {
          rec = { id: 'test', name: '连通性测试', status: 'error', createdAt: nowTs(), totalCount: 3, missCount: 1,
            rec: [{ id: 'a', name: '示例扳手' }, { id: 'b', name: '示例电钻' }, { id: 'c', name: '示例万用表' }],
            chk: [{ id: 'a', name: '示例扳手' }, { id: 'b', name: '示例电钻' }], matchIds: { a: true, b: true } };
        }
        const result = await dispatchNotify(env, cfg, rec);
        return json(result.ok ? { ok: true, result } : { ok: false, error: result.error, result }, result.ok ? 200 : 502);
      }
      if (path === '/api/auth' && req.method === 'POST') {
        const body = await readBody(req);
        if (body.adminKey) {
          if (checkAdminKey(req, env, body)) return json({ ok: true, user: { userid: 'local-admin', name: '本机管理员', isAdmin: true, via: 'passcode' } });
          return fail('管理员口令不正确', 403);
        }
        const r = await dtUserByCode(env, body.authCode);
        return json(r, r.ok ? 200 : 502);
      }
      if (path === '/api/users/search' && req.method === 'POST') {
        if (!checkRead(req, env, url)) return fail('读取口令不正确', 401);
        const body = await readBody(req);
        const r = await dtSearchUser(env, body.query);
        return json(r, r.ok ? 200 : 502);
      }
      return fail('接口不存在：' + path, 404);
    } catch (e) {
      return fail('服务端异常：' + (e && e.message ? e.message : String(e)), 500);
    }
  }

/* ============================================================
   Cloudflare Pages 高级入口
   /api/*  → 交给上面的接口逻辑
   其他    → 交给 Pages 静态资源（index.html / dingtalk.html 等）
   ============================================================ */
export default {
  async fetch(request, env, ctx) {
    const u = new URL(request.url);
    if (u.pathname === '/api' || u.pathname.startsWith('/api/')) {
      return apiFetch(request, env);
    }
    if (env.ASSETS && env.ASSETS.fetch) return env.ASSETS.fetch(request);
    return new Response('Not Found', { status: 404 });
  }
};
