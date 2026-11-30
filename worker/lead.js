// kana-dojo worker：lead 收集（Brevo）＋ 解鎖碼驗證（HMAC 簽名，無資料庫）
// 綁定：BREVO_KEY、OWNER_EMAIL、SENDER_EMAIL、SENDER_NAME、PDF_URL、SITE_URL、LIST_ID、LIC_SECRET、ADMIN_KEY

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, accept, x-admin',
  'Access-Control-Max-Age': '86400',
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });

const validEmail = (s) => typeof s === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s.trim()) && s.length <= 254;

async function sendBrevo(env, payload) {
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': env.BREVO_KEY,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`brevo ${res.status}: ${text.slice(0, 300)}`);
  return text;
}

/* ---------- 解鎖碼：HMAC 簽名，不需資料庫 ----------
   <payload 9 字>-<sig 5 字>；字母表去掉易混淆字（0/O/1/I/L）
   payload = plan(1) + expDays(4，相對 2026-01-01) + rnd(4)
   plan：p＝永久、t＝試用
--------------------------------------------------- */
const AB = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';            // 29 字元
const EPOCH = Date.UTC(2026, 0, 1) / 86400000;
const DAY = 86400000;

function b32enc(num, len) {
  let s = '';
  for (let i = 0; i < len; i++) { s = AB[num % 29] + s; num = Math.floor(num / 29); }
  return s;
}
function b32dec(s) {
  let n = 0;
  for (const c of s) { const i = AB.indexOf(c); if (i < 0) return -1; n = n * 29 + i; }
  return n;
}
async function sign(env, payload) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.LIC_SECRET || 'dev-secret'),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
  let n = 0;
  for (let i = 0; i < 4; i++) n = n * 256 + sig[i];
  return b32enc(n % 29 ** 5, 5);
}
async function makeCode(env, plan, days) {
  const exp = b32enc(Math.floor(Date.now() / DAY - EPOCH + days), 4);
  const rb = crypto.getRandomValues(new Uint8Array(4));
  let rnd = '';
  for (const b of rb) rnd += AB[b % 29];
  const payload = plan.toUpperCase() + exp + rnd;
  return payload + '-' + (await sign(env, payload));
}
async function checkCode(env, raw) {
  const code = String(raw || '').toUpperCase().replace(/[^A-Z0-9-]/g, '');
  const [payload, sig] = code.split('-');
  if (!payload || payload.length !== 9 || !sig || sig.length !== 5) return { ok: false, error: '解鎖碼格式不正確' };
  if ((await sign(env, payload)) !== sig) return { ok: false, error: '解鎖碼無效' };
  const plan = payload[0];
  if (plan !== 'P' && plan !== 'T') return { ok: false, error: '解鎖碼無效' };
  const expDays = b32dec(payload.slice(1, 5));
  const exp = new Date((expDays + EPOCH) * DAY).toISOString();
  if (Date.now() > (expDays + EPOCH) * DAY) return { ok: false, error: '解鎖碼已過期', exp };
  return { ok: true, plan: plan === 'P' ? 'paid' : 'trial', exp };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'POST') return json({ ok: false, error: 'POST only' }, 405);

    let body = {};
    try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }

    // 解鎖碼啟用（前端用）
    if (url.pathname === '/api/activate') {
      const r = await checkCode(env, body.code);
      return json(r, r.ok ? 200 : 400);
    }

    // 管理員批次產生解鎖碼
    if (url.pathname === '/api/issue') {
      if (!env.ADMIN_KEY || request.headers.get('x-admin') !== env.ADMIN_KEY) return json({ ok: false, error: 'forbidden' }, 403);
      const plan = body.plan === 'trial' ? 't' : 'p';
      const days = Number(body.days) > 0 ? Number(body.days) : (plan === 't' ? 14 : 3650);
      const n = Math.min(Math.max(Number(body.n) || 1, 1), 100);
      const codes = [];
      for (let i = 0; i < n; i++) codes.push(await makeCode(env, plan, days));
      return json({ ok: true, plan: plan === 't' ? 'trial' : 'paid', days, codes });
    }

    // ---- 以下為 lead 收集 ----
    if (body._honey) return json({ ok: true });               // 機械人：靜靜回 200
    const email = String(body.email || '').trim();
    if (!validEmail(email)) return json({ ok: false, error: 'invalid email' }, 400);

    const now = new Date().toISOString();

    // 1) 寄給訪客：字帖連結
    try {
      await sendBrevo(env, {
        sender: { name: env.SENDER_NAME, email: env.SENDER_EMAIL },
        to: [{ email }],
        replyTo: { email: env.OWNER_EMAIL, name: env.SENDER_NAME },
        subject: '你的五十音筆順字帖（17 頁 A4）',
        htmlContent: `
          <div style="font-family:-apple-system,'Segoe UI',sans-serif;font-size:16px;line-height:1.7;color:#2c2a26">
            <p>多謝索取五十音筆順字帖。</p>
            <p><a href="${env.PDF_URL}" style="display:inline-block;padding:12px 22px;background:#2c3e6b;color:#fff;border-radius:10px;text-decoration:none;font-weight:600">下載字帖 PDF</a></p>
            <p style="color:#6b6357;font-size:14px">17 頁 A4：平假名與片假名，方格、筆順數字、兩格虛線描紅，可直接列印。</p>
            <p style="color:#6b6357;font-size:14px">練習 app：<a href="${env.SITE_URL}">${env.SITE_URL}</a></p>
            <p style="color:#8c8477;font-size:13px">字帖字形來源：KanjiVG（CC BY-SA 4.0）。如不想再收到郵件，回覆本信寫「取消訂閱」即可。</p>
          </div>`,
        textContent: `多謝索取五十音筆順字帖。\n\n下載連結（17 頁 A4 PDF）：${env.PDF_URL}\n\n練習 app：${env.SITE_URL}\n\n如不想再收到郵件，回覆本信寫「取消訂閱」即可。`,
        tags: ['kana-dojo-lead'],
      });
    } catch (err) {
      return json({ ok: false, error: 'send failed', detail: String(err.message || err) }, 502);
    }

    // 2) 加入 Brevo 名單（失敗不影響訪客）
    if (env.LIST_ID) {
      try {
        await fetch('https://api.brevo.com/v3/contacts', {
          method: 'POST',
          headers: { 'api-key': env.BREVO_KEY, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            email,
            listIds: [Number(env.LIST_ID)],
            updateEnabled: true,
            attributes: { SOURCE: 'kana-dojo-worksheet' },
          }),
        });
      } catch (e) { /* 忽略 */ }
    }

    // 3) 通知自己（失敗不影響訪客體驗）
    try {
      await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': env.BREVO_KEY, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          sender: { name: 'kana-dojo', email: env.SENDER_EMAIL },
          to: [{ email: env.OWNER_EMAIL }],
          replyTo: { email },
          subject: `新名單：${email}`,
          textContent: `新提交\n\nemail: ${email}\n時間: ${now}\n來源: ${body.source || '-'}`,
          tags: ['kana-dojo-notify'],
        }),
      });
    } catch (e) { /* 忽略 */ }

    return json({ ok: true });
  },
};
