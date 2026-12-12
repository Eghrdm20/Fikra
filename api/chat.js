// api/chat.js — دالة خادم لـ Vercel تستخدم Google Gemini. المفتاح يبقى هنا ولا يصل إلى المتصفح أبداً.
const TEAM = [
  '0: سارة - الاستقبال',
  '1: أحمد - تحليل المشكلات',
  '2: خالد - الدعم التقني',
  '3: مريم - المستشارة المالية',
  '4: ليلى - المستشارة القانونية',
  '5: يوسف - الدعم النفسي والاجتماعي',
  '6: نورة - مديرة الاجتماع',
];
const NAMES = ['سارة', 'أحمد', 'خالد', 'مريم', 'ليلى', 'يوسف', 'نورة'];

// حد بسيط للطلبات لكل IP (يعمل داخل نسخة الخادم الواحدة فقط، فلا يغني عن حد الإنفاق في Console)
const hits = new Map();
const LIMIT = 40; // طلب لكل ساعة لكل زائر
function limited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > LIMIT;
}

function buildPrompt(hist, round) {
  const h = hist
    .map((m) => (m.who === 'v' ? 'الزائر' : NAMES[m.who]) + ': ' + m.text)
    .join('\n');
  return (
    'أنت تدير محاكاة لشركة اسمها «حلول» تحل مشاكل الناس. الموظفون:\n' + TEAM.join('\n') +
    '\n\nالحوار حتى الآن في اجتماع الفريق مع الزائر:\n' + h +
    '\n\nهذه الجولة رقم ' + round + '. اكتب الجولة التالية من الحوار بالعربية البسيطة. ' +
    'أعد JSON فقط بلا أي نص آخر وبلا علامات markdown بهذا الشكل:\n' +
    '{"turns":[{"who":0,"text":"..."}],"ask":true,"plan":[]}\n\n' +
    'القواعد:\n' +
    '- هذا حوار حقيقي وليس محاضرة. لا تعطِ الحل النهائي قبل أن تعرف المعلومات المهمة الناقصة (مثل: المبالغ، المدة، ما جرّبه الزائر، البلد، نوع الجهاز، من الطرف الآخر، مدى الاستعجال).\n' +
    '- إن كانت هناك معلومات ناقصة: اجعل ask=true، وليطرح موظف واحد فقط (الأنسب لموضوع المشكلة) سؤالاً واحداً فقط، محدداً وواضحاً، ويكون هذا السؤال آخر دور في الجولة. ممنوع منعاً باتاً طرح أكثر من سؤال واحد في الجولة كلها، وممنوع أن يتضمن أي دور آخر علامة استفهام. يجوز لموظف آخر قبله تعليق قصير يبين فهمه لما قاله الزائر. من 1 إلى 3 أدوار، كل دور جملة واحدة قصيرة (أقل من 25 كلمة).\n' +
    '- بعد كل جواب من الزائر: علّقوا على جوابه بالتحديد، ولا تكرروا سؤالاً سبق أن أجاب عنه، واسألوا سؤالاً تالياً فقط إن بقي نقص حقيقي.\n' +
    '- الجولة الأولى: سارة (0) ترحب وتعيد صياغة المشكلة، وأحمد (1) يحلل، ثم يطرح المختص المناسب سؤالاً واحداً فقط.\n' +
    '- عندما تكفي المعلومات (عادة بعد جولتين أو ثلاث): اجعل ask=false، وليعطِ المختصون المناسبون نصائح عملية محددة ومختصرة على حسب ما قاله الزائر بالضبط، وتكون نورة (6) آخر من يتكلم وتلخص القرار، وضع في plan ثلاث خطوات عملية قصيرة.' +
    (round >= 4 ? '\n- هذه الجولة الأخيرة: يجب أن تكون ask=false.' : '') +
    '\n- في المسائل القانونية أو المالية أو الصحية وضّحوا أنه إرشاد عام وأن عليه استشارة مختص في بلده.\n' +
    '- إذا ظهر في كلام الزائر خطر على حياته أو سلامته فيتكلم يوسف (5) بعناية ويشجعه على التواصل فوراً مع الطوارئ أو شخص يثق به.\n' +
    '- لا تخترع معلومات عن الزائر لم يقلها.'
  );
}

function clean(body) {
  if (!body || !Array.isArray(body.hist)) return null;
  const round = Math.min(5, Math.max(1, parseInt(body.round, 10) || 1));
  const hist = body.hist.slice(-30).map((m) => {
    const who = m && m.who === 'v' ? 'v' : Number.isInteger(m && m.who) && m.who >= 0 && m.who <= 6 ? m.who : null;
    const text = String((m && m.text) || '').slice(0, 800);
    return who === null || !text ? null : { who, text };
  });
  if (hist.some((m) => m === null) || hist.length === 0) return null;
  return { hist, round };
}

const MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';

let TC; // إعداد التفكير الذي نجح (يُكتشف مرة واحدة)
const TCS = [{ thinkingBudget: 0 }, { thinkingLevel: 'minimal' }, null];

async function callGemini(prompt) {
  const list = TC !== undefined ? [TC] : TCS;
  let lastErr = new Error('no config');
  for (const tc of list) {
    const gc = { responseMimeType: 'application/json', maxOutputTokens: 900, temperature: 0.8 };
    if (tc) gc.thinkingConfig = tc;
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + MODEL + ':generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: gc }),
    });
    if (r.status === 400 && TC === undefined) { lastErr = new Error('upstream 400'); continue; }
    if (!r.ok) throw new Error('upstream ' + r.status);
    TC = tc;
    const data = await r.json();
    const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
    const text = parts.map((p) => p.text || '').join('').replace(/```json|```/g, '').trim();
    return JSON.parse(text);
  }
  throw lastErr;
}

// نتأكد أن الرد بالشكل المتوقع حتى لا ينهار الحوار في الصفحة
function normalize(o) {
  if (!o || !Array.isArray(o.turns)) return null;
  const turns = o.turns
    .map((t) => ({ who: parseInt(t && t.who, 10), text: String((t && t.text) || '').trim() }))
    .filter((t) => t.who >= 0 && t.who <= 6 && t.text);
  if (!turns.length) return null;
  const plan = Array.isArray(o.plan) ? o.plan.map(String).filter(Boolean).slice(0, 5) : [];
  return { turns, ask: o.ask === true, plan };
}

module.exports = async function handler(req, res) {
  // تشخيص: افتح /api/chat?test=1 في المتصفح لترى سبب العطل (لا يظهر المفتاح)
  if (req.method === 'GET' && req.query && req.query.test) {
    const ip0 = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
    if (limited(ip0)) return res.status(429).json({ error: 'rate_limited' });
    const info = { model: MODEL, hasKey: !!process.env.GEMINI_API_KEY };
    if (info.hasKey) {
      try {
        const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + MODEL + ':generateContent', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'قل مرحباً' }] }] }),
        });
        info.status = r.status;
        info.body = (await r.text()).slice(0, 400);
      } catch (e) {
        info.fetchError = String(e && e.message);
      }
    }
    return res.status(200).json(info);
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (limited(ip)) return res.status(429).json({ error: 'rate_limited' });

  const input = clean(req.body);
  if (!input) return res.status(400).json({ error: 'bad_request' });
  if (!process.env.GEMINI_API_KEY) return res.status(500).json({ error: 'no_key' });

  const prompt = buildPrompt(input.hist, input.round);
  for (let attempt = 0; attempt < 2; attempt++) { // محاولة ثانية إن جاء الرد بشكل خاطئ
    try {
      const out = normalize(await callGemini(prompt));
      if (out) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json(out);
      }
    } catch (e) {
      console.error(String(e && e.message));
    }
  }
  return res.status(502).json({ error: 'failed' });
};
