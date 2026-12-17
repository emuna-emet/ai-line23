import express from 'express';
import { YemotRouter, ExitError } from 'yemot-router2';
import { GoogleGenAI } from '@google/genai';
import { sanitize, normPhone, phoneList, parseJson } from './lib.js';

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

const env = name => (process.env[name] || '').trim();
const apiKeys = env('GEMINI_API_KEYS').split(',').map(x => x.trim()).filter(Boolean);
const models = (env('GEMINI_MODELS') || 'gemini-3-flash-preview,gemini-3.8-flash,gemini-3.6-flash,gemini-3.5-flash,gemini-3.5-flash-lite').split(',').map(x => x.trim()).filter(Boolean);
const perModelTimeout = Number(env('PER_MODEL_TIMEOUT_MS') || 20000);
const requestTimeout = Number(env('REQUEST_TIMEOUT_MS') || 55000);
const cooldownMs = Number(env('MODEL_COOLDOWN_MS') || 3600000);
const dashboardPassword = env('DASHBOARD_PASSWORD') || '1234';

// מאגר הספרים (File Search). ריק = כבוי, והקו עונה בלי מאגר.
const fileSearchStore = env('FILE_SEARCH_STORE');
// נושאים חסומים, מופרדים בפסיק. ריק = כבוי.
const blockedTopics = env('BLOCKED_TOPICS');
const BLOCKED_REPLY = env('BLOCKED_REPLY') || 'על זה איני עונה בקו זה';
// מספרי טלפון מורשים. ריק = כל מתקשר מתקבל.
const allowedPhones = phoneList(process.env.ALLOWED_PHONES);
const NOT_ALLOWED_REPLY = env('NOT_ALLOWED_REPLY') || 'קו זה פתוח למשתמשים רשומים בלבד';

const clients = apiKeys.map(k => new GoogleGenAI({ apiKey: k }));
const cooldowns = new Map(), conversations = [], activeCalls = new Map();

// כלל הסינון. אפשר להחליף אותו במשתנה FILTER_INSTRUCTION ב-Render.
const FILTER = env('FILTER_INSTRUCTION') || 'כלל סינון: אל תספק תוכן מיני או לא צנוע במפורש, אלימות גרפית, הדרכה לשימוש בסמים, הימורים או פגיעה עצמית. רק במקרה כזה החזר בדיוק: "' + BLOCKED_REPLY + '". שאלות בתורה, בהלכה ובמחשבה מותרות תמיד, בכל נושא, וכך גם שאלות כלליות רגילות. בכל ספק, ענה על השאלה.';
// תשובת סירוב לא נשמרת בהיסטוריה, כדי שסירוב אחד לא ישפיע על השאלות הבאות.
const isRefusal = reply => reply.includes(sanitize(BLOCKED_REPLY)) || reply.includes('הקו מסונן');
const INSTRUCTION = [FILTER, env('AI_SYSTEM_INSTRUCTION')].filter(Boolean).join('\n\n');
// תמלול בשלב נפרד, במודלים החזקים בלבד (בלי lite). TRANSCRIBE_SEPARATELY=off מחזיר לקריאה אחת.
const separateTranscribe = env('TRANSCRIBE_SEPARATELY').toLowerCase() !== 'off';
const transcribeModels = models.filter(m => !/lite/i.test(m)).length ? models.filter(m => !/lite/i.test(m)) : models;
const TRANSCRIBE_PROMPT = 'זוהי הקלטת שמע של שאלה בשיחת טלפון. תמלל אותה במדויק, מילה במילה, בשפה שבה המתקשר דיבר. אל תענה על השאלה ואל תוסיף דבר. החזר את התמלול בלבד.';
// רישום כל שאלה ותשובה ביומן של Render. LOG_CALLS=off מכבה.
const logCalls = env('LOG_CALLS').toLowerCase() !== 'off';
const SPOKEN = 'התשובה מיועדת להקראה קולית: טבעית, ברורה וללא Markdown.';

function timeout(p, ms, label) {
  let id;
  const t = new Promise((_, rej) => id = setTimeout(() => rej(Object.assign(new Error('Timeout: ' + label), { status: 408 })), ms));
  return Promise.race([p, t]).finally(() => clearTimeout(id));
}

// שולח בקשה ל-Gemini, ועובר בין המודלים והמפתחות כשמכסה נגמרת.
async function generate(contents, { library = false, useModels = models, info = {} } = {}) {
  if (!clients.length) throw Object.assign(new Error('Gemini is not configured'), { status: 400 });
  const config = library && fileSearchStore ? { tools: [{ fileSearch: { fileSearchStoreNames: [fileSearchStore] } }] } : {};
  let last;
  for (const model of useModels) for (let ki = 0; ki < clients.length; ki++) {
    const key = model + ':' + ki, until = cooldowns.get(key) || 0;
    if (until > Date.now()) continue;
    try {
      const r = await timeout(clients[ki].models.generateContent({ model, contents, config }), perModelTimeout, key);
      cooldowns.delete(key);
      info.model = model;
      return (r.text || '').trim();
    } catch (e) {
      last = e;
      if (String(e.status || e.message).includes('429') || String(e.message).toLowerCase().includes('quota')) cooldowns.set(key, Date.now() + cooldownMs);
    }
  }
  throw last || new Error('No Gemini model available');
}

async function downloadRecording(path) {
  const token = env('YEMOT_API_KEY');
  if (!token) throw new Error('YEMOT_API_KEY missing');
  const clean = String(path).startsWith('ivr2:') ? path : 'ivr2:' + path;
  const url = 'https://www.call2all.co.il/ym/api/DownloadFile?token=' + encodeURIComponent(token) + '&path=' + encodeURIComponent(clean);
  const r = await timeout(fetch(url), requestTimeout, 'Yemot download');
  if (!r.ok) throw new Error('DownloadFile HTTP ' + r.status);
  return Buffer.from(await r.arrayBuffer());
}

async function processAudio(buf, history) {
  const hist = history.length ? '\nהיסטוריית השיחה:\n' + history.map((x, i) => 'סבב ' + (i + 1) + ': מתקשר: ' + x.user + ' | תשובה: ' + x.reply).join('\n') : '';
  const audio = { inlineData: { mimeType: env('YEMOT_AUDIO_MIME_TYPE') || 'audio/wav', data: buf.toString('base64') } };
  const tInfo = {}, aInfo = {};

  // ברירת מחדל: שלב 1 תמלול בלבד, שלב 2 תשובה על התמלול.
  if (separateTranscribe) {
    const transcript = sanitize(await generate([audio, { text: TRANSCRIBE_PROMPT }], { useModels: transcribeModels, info: tInfo }));
    if (!transcript) return { transcript: 'הקלטת קול', reply: 'לא הבנתי את השאלה אפשר לנסות שוב', models: tInfo };
    if (blockedTopics) {
      const check = parseJson(await generate([{ text: 'שאלה: ' + transcript + '\nהאם השאלה עוסקת באחד מהנושאים האלה: ' + blockedTopics + '? החזר JSON בלבד: {"blocked":true או false}' }]));
      if (check?.blocked === true) return { transcript, reply: BLOCKED_REPLY, models: { transcribe: tInfo.model } };
    }
    const reply = await generate([{ text: INSTRUCTION + hist + '\nשאלת המתקשר (תמלול של הקלטה טלפונית): ' + transcript + '\nענה על השאלה. ' + SPOKEN + ' החזר את התשובה בלבד.' }], { library: true, info: aInfo });
    return { transcript, reply, models: { transcribe: tInfo.model, answer: aInfo.model } };
  }

  // בלי סינון נושאים: קריאה אחת, מהקלטה לתשובה.
  if (!blockedTopics) {
    const prompt = INSTRUCTION + hist + '\nזוהי הקלטת שמע של שאלה בטלפון. הבן את השמע ואת ההקשר, וענה בשפה שבה המתקשר דיבר. ' + SPOKEN + ' החזר JSON בלבד: {"transcript":"תמלול קצר","reply":"תשובה להקראה"}';
    const raw = await generate([audio, { text: prompt }], { library: true, info: aInfo });
    const x = parseJson(raw);
    return x ? { transcript: sanitize(x.transcript || 'הקלטה עובדה'), reply: x.reply || '', models: { answer: aInfo.model } } : { transcript: 'הקלטת קול', reply: raw, models: { answer: aInfo.model } };
  }

  // עם סינון: קודם תמלול ובדיקת הנושא, ורק שאלה מותרת נשלחת לתשובה.
  const check = parseJson(await generate([audio, { text: 'זוהי הקלטת שמע של שאלה בטלפון. תמלל אותה במדויק, ובדוק אם היא עוסקת באחד מהנושאים האלה: ' + blockedTopics + '. החזר JSON בלבד: {"transcript":"התמלול","blocked":true או false}' }], { info: tInfo }));
  const transcript = sanitize(check?.transcript || '');
  if (!check || !transcript) return { transcript: 'הקלטת קול', reply: 'לא הבנתי את השאלה אפשר לנסות שוב' };
  if (check.blocked === true) return { transcript, reply: BLOCKED_REPLY };
  const reply = await generate([{ text: INSTRUCTION + hist + '\nשאלת המתקשר: ' + transcript + '\nענה על השאלה. ' + SPOKEN + ' החזר את התשובה בלבד.' }], { library: true, info: aInfo });
  return { transcript, reply, models: { transcribe: tInfo.model, answer: aInfo.model } };
}

async function callHandler(call) {
  const id = String(call?.callId || call?.values?.ApiCallId || Date.now());
  const phone = String(call?.values?.ApiPhone || call?.req?.query?.ApiPhone || 'לא מזוהה');
  if (allowedPhones.size && !allowedPhones.has(normPhone(phone))) {
    await call.id_list_message([{ type: 'text', data: sanitize(NOT_ALLOWED_REPLY) }], { prependToNextAction: true });
    return call.hangup();
  }
  activeCalls.set(id, { id, phone, status: 'פעילה', startedAt: new Date().toISOString() });
  const history = [];
  try {
    let first = true;
    while (true) {
      const prompt = first ? 'שלום וברוכים הבאים לקו הטלפון האישי עם בינה מלאכותית. אנא אמור את שאלתך אחרי הצפצוף ולסיום ההקלטה הקש סולמית' : 'אמור שאלה נוספת ולסיום הקש סולמית או כוכבית ליציאה';
      first = false;
      const record = await call.read([{ type: 'text', data: sanitize(prompt) }], 'record', { min_length: 1, no_confirm_menu: true });
      if (!record || record === 'None') return call.id_list_message([{ type: 'text', data: 'תודה רבה ולהתראות' }]);
      let buf;
      try { buf = await downloadRecording(record); }
      catch (e) { await call.id_list_message([{ type: 'text', data: 'תקלה בהורדת ההקלטה נסה שוב' }], { prependToNextAction: true }); continue; }
      if (!buf || buf.length < 500) { await call.id_list_message([{ type: 'text', data: 'לא שמעתי שאלה אנא נסה שוב' }], { prependToNextAction: true }); continue; }
      let reply = '', transcript = '', used = {};
      const t0 = Date.now();
      try { const x = await processAudio(buf, history); reply = x.reply; transcript = x.transcript; used = x.models || {}; }
      catch (e) { console.error(e); reply = e.status === 408 ? 'מצטערים לקח יותר מדי זמן לענות נסה שוב' : e.status === 429 ? 'מצטערים אני עמוס כרגע נסה שוב עוד מעט' : 'מצטער הייתה תקלה בעיבוד השאלה אפשר לנסות שוב'; }
      reply = sanitize(reply) || 'מצטער לא הצלחתי לנסח תשובה נסה שוב';
      if (logCalls) console.log('[שאלה] ' + JSON.stringify({ call: id.slice(0, 6), phone, sec: ((Date.now() - t0) / 1000).toFixed(1), transcribeModel: used.transcribe || '-', answerModel: used.answer || '-', transcript, reply }));
      if (!isRefusal(reply)) history.push({ user: transcript, reply });
      conversations.push({ time: new Date().toISOString(), phone, callId: id, user: transcript, gemini: reply });
      if (conversations.length > 1000) conversations.shift();
      // התשובה מושמעת, ואחריה אפשר להקיש 4 כדי לשמוע אותה שוב מילה במילה.
      await call.id_list_message([{ type: 'text', data: reply }], { prependToNextAction: true });
      while (true) {
        const key = await call.read([{ type: 'text', data: 'לחזרה על התשובה הקש ארבע' }], 'tap', { max_digits: 1, min_digits: 1, sec_wait: 2, allow_empty: true, empty_val: 'None', digits_allowed: ['4'] });
        if (String(key) !== '4') break;
        await call.id_list_message([{ type: 'text', data: reply }], { prependToNextAction: true });
      }
    }
  } finally { activeCalls.delete(id); }
}

const router = YemotRouter({ printLog: true, defaults: { removeInvalidChars: true, id_list_message: { removeInvalidChars: true } }, uncaughtErrorHandler: e => console.error(e) });
router.all('/yemot', callHandler);
app.use('/', router);

app.get('/health', (req, res) => res.json({ ok: true, status: 'online', extension: 2, models }));
app.post('/api/verify-auth', (req, res) => req.body?.password === dashboardPassword ? res.json({ ok: true }) : res.status(401).json({ ok: false }));
app.get('/api/conversations', (req, res) => {
  if ((req.headers['x-dashboard-key'] || req.query.key) !== dashboardPassword) return res.status(401).json({ error: 'unauthorized' });
  res.json({ conversations, activeCalls: Array.from(activeCalls.values()), totalMessages: conversations.length, totalCallers: new Set(conversations.map(x => x.phone)).size, models });
});
app.post('/api/test-ai', async (req, res) => {
  if ((req.headers['x-dashboard-key'] || req.query.key) !== dashboardPassword) return res.status(401).json({ ok: false });
  try { res.json({ ok: true, response: await generate([{ text: req.body?.prompt || 'שלום, בדוק תקינות' }], { library: true }) }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.get('/', (req, res) => res.type('html').send('<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><title>קו AI</title><style>body{font-family:system-ui;max-width:900px;margin:40px auto;padding:20px}input,button{padding:10px;margin:4px}</style><h1>קו טלפון אישי עם בינה מלאכותית</h1><p>המערכת מחוברת לשלוחה 2.</p><p><a href="/health">בדיקת Health</a></p><input id="p" type="password" placeholder="סיסמה"><button onclick="login()">כניסה</button><pre id="out"></pre><script>let k="";async function login(){let p=document.getElementById("p").value,r=await fetch("/api/verify-auth",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:p})});if(r.ok){k=p;let x=await fetch("/api/conversations",{headers:{"x-dashboard-key":k}});document.getElementById("out").textContent=JSON.stringify(await x.json(),null,2)}else alert("סיסמה שגויה")}</script></html>'));

process.on('unhandledRejection', e => { if (!(e instanceof ExitError)) console.error(e); });
app.listen(process.env.PORT || 3000, () => console.log('AI phone line server listening; extension 2'));
