// Secrets cần thêm: OPENROUTER_KEY, FIREBASE_SA (toàn bộ file JSON service account)
const PROJECT = 'dinoielts';
const WEB_KEY = 'AIzaSyBn3wMjP75aeOVZe-RfGi7SRYGy1IJzKZM'; // key web Firebase, được phép công khai
// Gói Premium: giá (đồng), lượt/ngày, số ngày. Muốn đổi giá thì sửa ở đây và trong premium.html
const PLANS = {
  plus: { rank: 1, price: 49000, limit: 20, days: 30, title: 'DinoIELTS Plus 30 ngày' },
  pro: { rank: 2, price: 99000, limit: 50, days: 30, title: 'DinoIELTS Pro 30 ngày' },
  life: { rank: 3, price: 799000, limit: 100, days: 36500, title: 'DinoIELTS Lifetime' } // 100/ngày là trần chống lạm dụng
};
// Trần giá model (USD / 1 triệu token) để openrouter/auto không chọn model đắt
const MAX_PRICE = { prompt: 0.3, completion: 1.5 };
const AVENIR = 'projects/avenirtech148207/databases/(default)/documents';
const val = v => typeof v === 'number' ? { integerValue: String(v) }
  : Array.isArray(v) ? { arrayValue: { values: v.map(val) } }
  : v instanceof Date ? { timestampValue: v.toISOString() }
  : v && typeof v === 'object' ? { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, val(x)])) } }
  : { stringValue: String(v) };
const ok = data => new Response(JSON.stringify(data), { headers: { ...CORS, 'Content-Type': 'application/json' } });
const DB = `projects/${PROJECT}/databases/(default)/documents`;
const API = 'https://firestore.googleapis.com/v1/';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};
const fail = (status, message) => new Response(
  JSON.stringify({ error: { message, fromWorker: true } }),
  { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const b64 = d => btoa(typeof d === 'string' ? d : String.fromCharCode(...new Uint8Array(d)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function adminToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const data = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----|\s/g, '')), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(data));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: data + '.' + b64(sig) })
  });
  return (await r.json()).access_token;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.method !== 'POST') return fail(405, 'Không hỗ trợ.');

    // 1. Kiểm tra đăng nhập
    const idToken = (request.headers.get('Authorization') || '').replace('Bearer ', '');
    const who = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + WEB_KEY, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken })
    }).then(r => r.json());
    const uid = who.users?.[0]?.localId;
    if (!uid) return fail(401, 'Phiên đăng nhập không hợp lệ.');

    const body = await request.json().catch(() => null);
    if (!body?.messages && !['buy', 'check'].includes(body?.action)) return fail(400, 'Yêu cầu không hợp lệ.');

    // 2. Đọc hồ sơ và trừ lượt
    const auth = { Authorization: 'Bearer ' + await adminToken(JSON.parse(env.FIREBASE_SA)), 'Content-Type': 'application/json' };
    const name = `${DB}/users/${uid}`;
    const res = await fetch(API + name, { headers: auth });
    if (!res.ok) return fail(403, 'Chưa đọc được hồ sơ. Hãy đăng nhập lại.');
    const doc = await res.json();
    const num = f => Number(doc.fields?.[f]?.integerValue || 0);

    const commit = write => fetch(API + DB + ':commit', { method: 'POST', headers: auth, body: JSON.stringify({ writes: [write] }) });
    const save = fields => commit({
      update: { name, fields },
      updateMask: { fieldPaths: Object.keys(fields) },
      currentDocument: { updateTime: doc.updateTime } // chặn bấm song song
    });
    const str = f => doc.fields?.[f]?.stringValue || '';
    const today = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10); // giờ Việt Nam
    const active = num('planUntil') > Date.now() ? PLANS[str('plan')] : null;
    const planUsed = str('planDay') === today ? num('planCount') : 0;

    if (body.action) {
      const avAuth = { Authorization: 'Bearer ' + await adminToken(JSON.parse(env.AVENIR_SA)), 'Content-Type': 'application/json' };
      const pending = JSON.parse(str('pending') || '[]');
      const info = (plan, until) => ok({ plan, until, credits: num('credits'), used: planUsed, limit: PLANS[plan]?.limit || 0 });

      if (body.action === 'buy') {
        const p = PLANS[body.plan];
        if (!p) return fail(400, 'Gói không hợp lệ.');
        if (active && (active.rank > p.rank || active === PLANS.life)) return fail(400, 'Bạn đang có gói bằng hoặc cao hơn.');
        const code = 'AVN' + (100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000);
        const email = who.users[0].email || '';
        const order = {
          userId: 'dino_' + uid, userEmail: email, customerName: who.users[0].displayName || email,
          customerPhone: '', customerAddress: email, note: 'DinoIELTS Premium',
          items: [{ id: 'dino-' + body.plan, title: p.title, price: p.price, qty: 1 }],
          subtotal: p.price, discount: 0, total: p.price, paymentMethod: 'vietqr',
          paymentCode: code, orderType: 'product', status: 'pending', createdAt: new Date()
        };
        const made = await fetch(API + AVENIR + '/orders', { method: 'POST', headers: avAuth, body: JSON.stringify({ fields: val(order).mapValue.fields }) });
        if (!made.ok) return fail(502, 'Không tạo được hóa đơn. Kiểm tra secret AVENIR_SA.');
        const id = (await made.json()).name.split('/').pop();
        const saved = await save({ pending: val(JSON.stringify([...pending, { id, plan: body.plan }].slice(-5))) });
        if (!saved.ok) return fail(409, 'Hãy thử lại.');
        return ok({ code, amount: p.price });
      }

      // check: đơn nào đã được hook duyệt thì kích hoạt gói
      for (const o of pending) {
        const r = await fetch(API + AVENIR + '/orders/' + o.id, { headers: avAuth });
        if (!r.ok) continue;
        const f = (await r.json()).fields || {};
        const p = PLANS[o.plan];
        if (!['completed', 'paid'].includes(f.status?.stringValue)) continue;
        if (Number(f.total?.integerValue ?? f.total?.doubleValue) !== p.price || f.userId?.stringValue !== 'dino_' + uid) continue;
        const rest = pending.filter(x => x.id !== o.id);
        const keep = active && active.rank > p.rank;
        const plan = keep ? str('plan') : o.plan;
        const start = active === p ? num('planUntil') : Date.now();
        const until = keep ? num('planUntil') : start + p.days * 864e5;
        const saved = await save({ plan: val(plan), planUntil: val(until), pending: val(JSON.stringify(rest)) });
        if (!saved.ok) return fail(409, 'Hãy thử lại.');
        return info(plan, until);
      }
      return info(active ? str('plan') : '', active ? num('planUntil') : 0);
    }

    let fields, source = '';
    if (body.charge) {
      if (active && planUsed < active.limit) {
        source = 'planCount';
        fields = { planDay: val(today), planCount: val(planUsed + 1) };
      } else if (num('credits') > 0) {
        source = 'credits';
        fields = { credits: val(num('credits') - 1) };
      } else return fail(403, active ? 'Bạn đã dùng hết lượt hôm nay.' : 'Bạn đã hết lượt. Xem gói Premium để dùng tiếp.');
    } else {
      const used = str('freeDay') === today ? num('freeCount') : 0;
      if (used >= (active ? 30 : 10)) return fail(429, 'Bạn đã dùng hết lượt chấm/tra từ hôm nay.');
      fields = { freeDay: val(today), freeCount: val(used + 1) };
    }
    if (!(await save(fields)).ok) return fail(409, 'Đang có yêu cầu khác, hãy thử lại.');

    // 3. Gọi OpenRouter
    const ai = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.OPENROUTER_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: env.MODEL || 'openrouter/free',
        messages: body.messages,
        temperature: body.temperature,
        max_tokens: Math.min(Number(body.max_tokens) || 7000, 7500),
        provider: { max_price: MAX_PRICE }
      })
    });
    const text = await ai.text();

    // 4. Lỗi thì hoàn lượt
    let good = ai.ok;
    try { good = good && !JSON.parse(text).error; } catch { good = false; }
    if (!good && source) {
      const back = source === 'credits' ? 1 : -1;
      await commit({ transform: { document: name, fieldTransforms: [{ fieldPath: source, increment: { integerValue: String(back) } }] } });
    }
    return new Response(text, { status: ai.status, headers: { ...CORS, 'Content-Type': 'application/json' } });
  }
};
