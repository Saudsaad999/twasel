import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  initAuthCreds,
  BufferJSON,
  downloadMediaMessage
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';

const app = express();
app.use(cors());
app.use(express.json({ limit: '25mb' }));

const PORT = process.env.PORT || 3000;
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://veeydctazdsjbcbymrbb.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'sb_publishable_wEj9ef1Qkvfqx2OlVxikVA_m4p4Ubz3';
const STORAGE_BUCKET = process.env.STORAGE_BUCKET || 'chat-attachments';

// ===== إعدادات الحماية (كلها اختيارية: إذا ما انضبطت يبقى السيرفر شغال مثل قبل) =====
// PANEL_PASSWORD: كلمة مرور لصفحة /qr ولروابط إعادة الربط والمزامنة
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || '';
// ENFORCE_AGENT_AUTH=1: يرفض أي إرسال ما معه رقم موظف ورمزه الصحيح من جدول agents
const ENFORCE_AGENT_AUTH = process.env.ENFORCE_AGENT_AUTH === '1';

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

// ==========================================
// أدوات الحماية
// ==========================================
function requirePanelPassword(req, res, next) {
  if (!PANEL_PASSWORD) return next();
  const header = req.headers.authorization || '';
  const [scheme, encoded] = header.split(' ');
  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const password = decoded.slice(decoded.indexOf(':') + 1);
    if (password === PANEL_PASSWORD) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Tawasulna", charset="UTF-8"');
  return res.status(401).send('مطلوب كلمة مرور لوحة الربط');
}

const agentAuthCache = new Map(); // agentId -> { pin, expires }
async function requireAgent(req, res, next) {
  const agentId = String(req.headers['x-agent-id'] || '');
  const agentPin = String(req.headers['x-agent-pin'] || '');

  if (!agentId || !agentPin) {
    if (!ENFORCE_AGENT_AUTH) return next();
    return res.status(401).json({ success: false, error: 'سجّل دخولك من جديد' });
  }

  const cached = agentAuthCache.get(agentId);
  if (cached && cached.expires > Date.now()) {
    if (cached.pin === agentPin) return next();
    return res.status(401).json({ success: false, error: 'بيانات الموظف غير صحيحة' });
  }

  try {
    const { data } = await supabase.from('agents').select('id, pin_code').eq('id', agentId).maybeSingle();
    if (data && String(data.pin_code) === agentPin) {
      agentAuthCache.set(agentId, { pin: agentPin, expires: Date.now() + 5 * 60 * 1000 });
      return next();
    }
  } catch (_) {}

  if (!ENFORCE_AGENT_AUTH) return next();
  return res.status(401).json({ success: false, error: 'بيانات الموظف غير صحيحة' });
}

// channelId -> { sock, status, qr, qrImage, phone, name, hasSavedSession, channelData, isStarting }
const sessionsMap = new Map();

function normalizePhone(val) {
  return String(val || '').replace(/\D/g, '');
}

function jidToPhone(jid = '') {
  return normalizePhone(String(jid).split('@')[0].split(':')[0]);
}

function phoneToJid(phone) {
  let clean = normalizePhone(phone);
  if (clean.startsWith('05') && clean.length === 10) {
    clean = '966' + clean.slice(1);
  } else if (clean.startsWith('5') && clean.length === 9) {
    clean = '966' + clean;
  }
  return `${clean}@s.whatsapp.net`;
}

// واتساب صار يرسل بعض الرسائل بمعرّف @lid بدل رقم الجوال.
// نحاول نطلع رقم الجوال الحقيقي، وإذا ما قدرنا نرجع المعرّف كما هو.
async function resolveSenderPhone(sock, msg) {
  const remoteJid = msg.key?.remoteJid || '';
  if (!remoteJid.endsWith('@lid')) return jidToPhone(remoteJid);

  const alt = msg.key?.remoteJidAlt || msg.key?.senderPn || '';
  if (alt && alt.endsWith('@s.whatsapp.net')) return jidToPhone(alt);

  try {
    const pn = await sock.signalRepository?.lidMapping?.getPNForLID(remoteJid);
    if (pn) return jidToPhone(pn);
  } catch (_) {}

  return jidToPhone(remoteJid);
}

// تحديد عنوان الإرسال: إذا الرقم المخزن هو معرّف lid قديم، نرسل له على @lid
async function resolveSendJid(sock, phone) {
  const clean = normalizePhone(phone);
  try {
    const pn = await sock.signalRepository?.lidMapping?.getPNForLID(`${clean}@lid`);
    if (pn) return `${jidToPhone(pn)}@s.whatsapp.net`;
  } catch (_) {}
  return phoneToJid(clean);
}

function makeTicket() {
  return '#T-' + Date.now().toString(36).toUpperCase().slice(-6);
}

// ==========================================
// 1. حفظ واستعادة الجلسة من Supabase
// ==========================================
async function loadAuthStateFromSupabase(channelId) {
  try {
    const { data, error } = await supabase
      .from('whatsapp_sessions')
      .select('session_data')
      .eq('channel_id', channelId)
      .maybeSingle();

    if (!error && data?.session_data) {
      const parsed = JSON.parse(JSON.stringify(data.session_data), BufferJSON.reviver);
      if (parsed?.creds) {
        return {
          hasSaved: true,
          creds: parsed.creds,
          keysStore: parsed.keys || {}
        };
      }
    }
  } catch (err) {
    console.error(`[${channelId}] خطأ قراءة الجلسة من Supabase:`, err.message);
  }

  return {
    hasSaved: false,
    creds: initAuthCreds(),
    keysStore: {}
  };
}

async function saveAuthStateToSupabase(channelId, creds, keysStore) {
  try {
    const serialized = JSON.parse(
      JSON.stringify({ creds, keys: keysStore }, BufferJSON.replacer)
    );

    const { error } = await supabase
      .from('whatsapp_sessions')
      .upsert(
        {
          channel_id: channelId,
          session_data: serialized,
          updated_at: new Date().toISOString()
        },
        { onConflict: 'channel_id' }
      );

    if (error) {
      console.error(`[${channelId}] فشل حفظ الجلسة في Supabase:`, error.message);
    }
  } catch (err) {
    console.error(`[${channelId}] خطأ تسلسل الجلسة:`, err.message);
  }
}

async function clearSessionFromSupabase(channelId) {
  try {
    await supabase.from('whatsapp_sessions').delete().eq('channel_id', channelId);
  } catch (_) {}
}

// ==========================================
// 2. تسجيل الرسائل الواردة والمرفقات في Supabase
// ==========================================
async function logIncomingMessageToSupabase({
  channelId,
  senderPhone,
  senderName,
  text,
  mediaUrl = '',
  mediaType = '',
  fileName = '',
  waMsgId = ''
}) {
  try {
    const cleanPhone = normalizePhone(senderPhone);
    if (!cleanPhone) return;

    let { data: conv } = await supabase
      .from('conversations')
      .select('*')
      .eq('sender_contact', cleanPhone)
      .eq('channel_id', channelId)
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!conv) {
      const ticket = makeTicket();
      const { data: created, error: convErr } = await supabase
        .from('conversations')
        .insert([{
          ticket,
          sender_name: senderName || cleanPhone,
          sender_contact: cleanPhone,
          channel_id: channelId,
          unread: true,
          ai_summary: 'رسالة واردة عبر الواتساب'
        }])
        .select()
        .single();

      if (convErr || !created) return;
      conv = created;
    } else {
      await supabase
        .from('conversations')
        .update({
          unread: true,
          updated_at: new Date().toISOString()
        })
        .eq('id', conv.id);
    }

    const msgPayload = {
      conversation_id: conv.id,
      from_type: 'customer',
      user_id: null,
      text: text || fileName || 'مرفق',
      via_channel: channelId
    };

    if (mediaUrl) {
      msgPayload.media_url = mediaUrl;
      msgPayload.media_type = mediaType || 'application/octet-stream';
      msgPayload.file_name = fileName || 'attachment';
    }

    const { data: insertedMsg, error: msgErr } = await supabase
      .from('messages')
      .insert([msgPayload])
      .select()
      .single();

    if (!msgErr && insertedMsg) {
      const questionText = String(text || fileName || '').trim();
      if (questionText) {
        const messageIdKey = waMsgId ? `wa_${waMsgId}` : `msg_${insertedMsg.id}`;
        await supabase
          .from('incoming_questions')
          .upsert([{
            message_id: messageIdKey,
            conversation_id: conv.id,
            ticket: conv.ticket || '',
            sender_name: conv.sender_name || senderName || cleanPhone,
            sender_contact: cleanPhone,
            channel_id: channelId,
            question_text: questionText,
            created_at: new Date().toISOString()
          }], { onConflict: 'message_id', ignoreDuplicates: true });
      }
    }
  } catch (err) {
    console.error('خطأ تسجيل الرسالة الواردة:', err.message);
  }
}

// ==========================================
// 3. تهيئة وتشغيل جلسة واتساب لقناة محددة
// ==========================================
const startingLocks = new Set();

async function startChannelSession(channel, forceFresh = false, preloaded = null) {
  const channelId = String(channel.id);

  let stateEntry = sessionsMap.get(channelId);
  if (startingLocks.has(channelId)) return stateEntry;
  startingLocks.add(channelId);

  try {
    return await startChannelSessionInner(channel, channelId, stateEntry, forceFresh, preloaded);
  } finally {
    startingLocks.delete(channelId);
  }
}

async function startChannelSessionInner(channel, channelId, stateEntry, forceFresh, preloaded) {
  // إيقاف الجلسة القديمة لنفس القناة (مع حفظ آخر مفاتيحها) قبل فتح جلسة جديدة
  if (stateEntry) {
    try {
      if (forceFresh) stateEntry.dispose?.();
      else await stateEntry.flushAndDispose?.();
    } catch (_) {}
  }

  if (stateEntry?.sock) {
    try {
      stateEntry.sock.ev.removeAllListeners();
      stateEntry.sock.end(undefined);
    } catch (_) {}
  }

  if (forceFresh) {
    await clearSessionFromSupabase(channelId);
  }

  const loaded = forceFresh
    ? { hasSaved: false, creds: initAuthCreds(), keysStore: {} }
    : (preloaded || await loadAuthStateFromSupabase(channelId));

  stateEntry = {
    sock: null,
    status: loaded.hasSaved ? 'restoring' : 'unlinked',
    qr: null,
    qrImage: null,
    phone: normalizePhone(channel.value),
    name: channel.name || channelId,
    hasSavedSession: loaded.hasSaved,
    channelData: channel,
    isStarting: true
  };
  sessionsMap.set(channelId, stateEntry);

  try {
    const { version } = await fetchLatestBaileysVersion();
    const { creds, keysStore } = loaded;

    // الحفظ يتأخر ثانيتين ويتجمّع، بدل ما نكتب الجلسة كاملة مع كل تحديث مفاتيح
    let persistTimer = null;
    let disposed = false;
    const persistNow = async () => {
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
      if (disposed) return;
      await saveAuthStateToSupabase(channelId, creds, keysStore);
    };
    const schedulePersist = () => {
      if (disposed || persistTimer) return;
      persistTimer = setTimeout(() => { persistTimer = null; persistNow(); }, 2000);
    };
    const dispose = () => {
      disposed = true;
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    };
    stateEntry.dispose = dispose;
    stateEntry.flushAndDispose = async () => { await persistNow(); dispose(); };

    const sock = makeWASocket({
      version,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['Tawasulna Cloud', 'Chrome', '1.0.0'],
      auth: {
        creds,
        keys: {
          get: async (type, ids) => {
            const bucket = keysStore[type] || {};
            const result = {};
            for (const id of ids) {
              if (bucket[id]) {
                result[id] = bucket[id];
              }
            }
            return result;
          },
          set: async (data) => {
            for (const category of Object.keys(data)) {
              keysStore[category] = keysStore[category] || {};
              for (const id of Object.keys(data[category])) {
                const value = data[category][id];
                if (value) {
                  keysStore[category][id] = value;
                } else {
                  delete keysStore[category][id];
                }
              }
            }
            schedulePersist();
          }
        }
      }
    });

    stateEntry.sock = sock;
    stateEntry.isStarting = false;

    sock.ev.on('creds.update', () => {
      schedulePersist();
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        stateEntry.qr = qr;
        stateEntry.status = 'qr';
        try {
          stateEntry.qrImage = await QRCode.toDataURL(qr, { width: 260, margin: 2 });
        } catch (_) {
          stateEntry.qrImage = null;
        }
      }

      if (connection === 'open') {
        stateEntry.status = 'connected';
        stateEntry.qr = null;
        stateEntry.qrImage = null;
        stateEntry.hasSavedSession = true;
        stateEntry.retryCount = 0;
        const connectedPhone = jidToPhone(sock.user?.id || '');
        if (connectedPhone) stateEntry.phone = connectedPhone;
        await persistNow();
        console.log(`[${channelId} - ${stateEntry.name}] متصل (${stateEntry.phone})`);
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        const restartRequired = statusCode === DisconnectReason.restartRequired;

        stateEntry.qr = null;
        stateEntry.qrImage = null;

        // إذا هذي الجلسة استُبدلت بجلسة أحدث لنفس القناة، لا نسوي شيء
        if (sessionsMap.get(channelId) !== stateEntry) {
          dispose();
          return;
        }

        if (loggedOut) {
          dispose();
          stateEntry.status = 'unlinked';
          stateEntry.hasSavedSession = false;
          await clearSessionFromSupabase(channelId);
          console.warn(`[${channelId}] تم تسجيل الخروج من الجوال، الحالة أصبحت غير مرتبط`);
          return;
        }

        // بعد مسح QR مباشرة واتساب يقطع بالرمز 515 ويطلب إعادة اتصال لإكمال الربط
        if (restartRequired) {
          await persistNow();
          dispose();
          stateEntry.status = 'restoring';
          console.log(`[${channelId}] اكتمل المسح، جاري إكمال الربط...`);
          // نمرر المفاتيح من الذاكرة مباشرة حتى لو تأخر حفظها في Supabase
          startChannelSession(channel, false, { hasSaved: true, creds, keysStore });
          return;
        }

        dispose();
        stateEntry.status = 'unlinked';

        // القنوات المربوطة مسبقاً نعيد محاولة ربطها بمهلة متزايدة (5ث، 10ث، ... حتى 5 دقائق)
        if (stateEntry.hasSavedSession) {
          const attempt = (stateEntry.retryCount || 0) + 1;
          const delay = Math.min(5000 * attempt, 5 * 60 * 1000);
          console.warn(`[${channelId}] انقطع الاتصال (${statusCode}). إعادة المحاولة بعد ${delay / 1000} ثانية`);
          setTimeout(async () => {
            if (sessionsMap.get(channelId) !== stateEntry) return;
            const next = await startChannelSession(channel, false);
            if (next) next.retryCount = attempt;
          }, delay);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' || !Array.isArray(messages)) return;

      for (const msg of messages) {
        if (!msg.message || msg.key?.fromMe) continue;
        const remoteJid = msg.key?.remoteJid || '';
        if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') continue;

        const senderPhone = await resolveSenderPhone(sock, msg);
        const senderName = msg.pushName || senderPhone;

        const text =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          msg.message.imageMessage?.caption ||
          msg.message.documentMessage?.caption ||
          '';

        let mediaUrl = '';
        let mediaType = '';
        let fileName = '';

        const imageMsg = msg.message.imageMessage;
        const docMsg = msg.message.documentMessage;

        if (imageMsg || docMsg) {
          try {
            const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
              logger: pino({ level: 'silent' }),
              reuploadRequest: sock.updateMediaMessage
            });

            mediaType = imageMsg ? (imageMsg.mimetype || 'image/jpeg') : (docMsg.mimetype || 'application/octet-stream');
            const rawFileName = docMsg?.fileName || (imageMsg ? `image_${Date.now()}.jpg` : `file_${Date.now()}`);
            fileName = rawFileName;

            const ext = (rawFileName.split('.').pop() || 'bin').replace(/[^a-z0-9]/gi, '').toLowerCase();
            const storagePath = `incoming/${channelId}/${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${ext}`;

            const { error: upErr } = await supabase.storage
              .from(STORAGE_BUCKET)
              .upload(storagePath, buffer, { contentType: mediaType, upsert: false });

            if (!upErr) {
              const { data: pub } = supabase.storage.from(STORAGE_BUCKET).getPublicUrl(storagePath);
              mediaUrl = pub?.publicUrl || '';
            }
          } catch (err) {
            console.error(`[${channelId}] خطأ تحميل مرفق وارد:`, err.message);
          }
        }

        await logIncomingMessageToSupabase({
          channelId,
          senderPhone,
          senderName,
          text,
          mediaUrl,
          mediaType,
          fileName,
          waMsgId: msg.key?.id || ''
        });
      }
    });
  } catch (err) {
    stateEntry.isStarting = false;
    stateEntry.status = 'unlinked';
    console.error(`[${channelId}] خطأ تشغيل الجلسة:`, err.message);
  }

  return stateEntry;
}

// تحميل القنوات من جدول channels وعرض حالتها الحقيقية،
// وتشغيل جلسة واتساب فقط للقنوات التي تملك جلسة محفوظة في whatsapp_sessions
async function initChannelsAndSavedSessions() {
  const [{ data: chList }, { data: savedList }] = await Promise.all([
    supabase.from('channels').select('*').eq('type', 'phone').order('id', { ascending: true }),
    supabase.from('whatsapp_sessions').select('channel_id')
  ]);

  const savedSet = new Set((savedList || []).map(row => String(row.channel_id)));
  if (!Array.isArray(chList)) return;

  for (const ch of chList) {
    const channelId = String(ch.id);
    const hasSaved = savedSet.has(channelId);

    // قناة شغالة أو قيد التشغيل: نحدّث بياناتها فقط ولا نلمس الاتصال
    // (قبل كان الضغط على حفظ القناة يفتح جلسة ثانية لنفس الرقم ويقطع الأولى)
    const existing = sessionsMap.get(channelId);
    if (existing && (existing.sock || startingLocks.has(channelId))) {
      existing.name = ch.name || channelId;
      existing.channelData = ch;
      if (existing.status !== 'connected') existing.phone = normalizePhone(ch.value);
      continue;
    }

    sessionsMap.set(channelId, {
      sock: null,
      status: hasSaved ? 'restoring' : 'unlinked',
      qr: null,
      qrImage: null,
      phone: normalizePhone(ch.value),
      name: ch.name || channelId,
      hasSavedSession: hasSaved,
      channelData: ch,
      isStarting: false
    });

    if (hasSaved) {
      await startChannelSession(ch, false);
      await new Promise((r) => setTimeout(r, 700));
    }
  }
}

// ==========================================
// 4. نقاط الاتصال (Endpoints)
// ==========================================
app.get('/status', (req, res) => {
  const sessions = Array.from(sessionsMap.entries()).map(([channelId, s]) => ({
    channelId,
    name: s.name,
    phone: s.phone,
    status: s.status === 'connected' ? 'connected' : (s.status === 'qr' ? 'qr' : 'unlinked'),
    hasQr: Boolean(s.qrImage),
    connected: s.status === 'connected'
  }));

  const connectedSession = sessions.find(s => s.connected);
  res.json({
    ok: true,
    connected: Boolean(connectedSession),
    phone: connectedSession?.phone || '',
    sessions
  });
});

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// صفحة صحة بسيطة، تنفع لخدمات الإبقاء على السيرفر صاحي (مثل UptimeRobot)
app.get('/health', (req, res) => res.json({ ok: true }));

app.get('/qr', requirePanelPassword, async (req, res) => {
  const requestedId = req.query.channelId ? String(req.query.channelId) : '';
  // قناة متصلة ما نفصلها إلا بتأكيد صريح (confirm=1)، عشان زيارة رابط بالغلط ما تفصل الرقم
  const currentEntry = requestedId ? sessionsMap.get(requestedId) : null;
  const wantFresh = req.query.fresh === '1' &&
    (currentEntry?.status !== 'connected' || req.query.confirm === '1');

  if (requestedId) {
    let entry = sessionsMap.get(requestedId);
    if (!entry) {
      const { data: ch } = await supabase
        .from('channels')
        .select('*')
        .eq('id', requestedId)
        .maybeSingle();
      if (ch) {
        entry = await startChannelSession(ch, wantFresh);
      }
    } else if (wantFresh || (entry.status !== 'connected' && !entry.qrImage && !entry.isStarting)) {
      await startChannelSession(entry.channelData, wantFresh);
      // ننتظر حتى 4 ثوانٍ لتوليد أول QR إن أمكن
      for (let i = 0; i < 8; i++) {
        await new Promise(r => setTimeout(r, 500));
        const curr = sessionsMap.get(requestedId);
        if (curr?.qrImage || curr?.status === 'connected') break;
      }
    }
  }

  const allSessions = Array.from(sessionsMap.entries()).map(([id, s]) => ({
    id,
    name: s.name,
    phone: s.phone,
    status: s.status,
    qrImage: s.qrImage
  }));

  const target = requestedId
    ? allSessions.find(s => s.id === requestedId)
    : allSessions.find(s => s.qrImage) || null;

  const rowsHtml = allSessions.map(s => {
    const isSelected = target && target.id === s.id;
    const isConnected = s.status === 'connected';
    const hasQr = Boolean(s.qrImage);

    const statusText = isConnected
      ? 'متصل'
      : hasQr
        ? 'جاهز للمسح'
        : 'غير مرتبط';

    const badgeBg = isConnected ? '#dcfce7' : (hasQr ? '#fef3c7' : '#f1f5f9');
    const badgeColor = isConnected ? '#166534' : (hasQr ? '#92400e' : '#475569');

    return `
      <tr style="background:${isSelected ? '#eff6ff' : '#ffffff'};border-bottom:1px solid #e2e8f0;">
        <td style="padding:12px 14px;font-weight:bold;color:#0f172a;">${esc(s.id)}</td>
        <td style="padding:12px 14px;color:#0f172a;">${esc(s.name)}</td>
        <td style="padding:12px 14px;direction:ltr;text-align:right;color:#334155;">${esc(s.phone || '-')}</td>
        <td style="padding:12px 14px;">
          <span style="display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:bold;background:${badgeBg};color:${badgeColor};">
            ${statusText}
          </span>
        </td>
        <td style="padding:12px 14px;">
          <a href="/qr?channelId=${encodeURIComponent(s.id)}&fresh=1${isConnected ? '&confirm=1' : ''}"
             ${isConnected ? `onclick="return confirm('سيتم فصل الرقم الحالي وطلب ربط جديد. متأكد؟')"` : ''}
             style="display:inline-block;padding:6px 12px;border-radius:8px;text-decoration:none;font-size:13px;font-weight:bold;background:#0f172a;color:#ffffff;">
            ${isConnected ? 'إعادة ربط' : 'ربط / QR'}
          </a>
        </td>
      </tr>
    `;
  }).join('');

  const qrPanelHtml = !target
    ? `<p style="margin:0;color:#475569;">اختر قناة من الجدول واضغط <b>ربط / QR</b> لإظهار رمز الربط الخاص بها.</p>`
    : target.status === 'connected'
      ? `<div style="padding:16px;background:#f0fdf4;border:1px solid #86efac;border-radius:10px;">
           <div style="font-weight:bold;color:#15803d;margin-bottom:4px;">القناة (${esc(target.id)} - ${esc(target.name)}) متصلة</div>
           <div style="color:#166534;font-size:14px;">الرقم: ${esc(target.phone || '-')}</div>
         </div>`
      : target.qrImage
        ? `<div>
             <div style="font-weight:bold;margin-bottom:10px;color:#0f172a;">امسح الرمز لقناة: ${esc(target.id)} — ${esc(target.name)} (${esc(target.phone || '-')})</div>
             <img src="${target.qrImage}" alt="WhatsApp QR" style="border:1px solid #e2e8f0;border-radius:10px;padding:8px;background:#fff;" />
             <div style="margin-top:10px;">
               <a href="/qr?channelId=${encodeURIComponent(target.id)}&fresh=1" style="font-size:13px;color:#0f172a;">تحديث رمز QR</a>
             </div>
           </div>`
        : `<div>
             <p style="margin:0 0 10px;color:#475569;">لم يظهر رمز QR لقناة <b>${esc(target.id)} — ${esc(target.name)}</b> بعد.</p>
             <a href="/qr?channelId=${encodeURIComponent(target.id)}&fresh=1"
                style="display:inline-block;padding:8px 14px;border-radius:8px;background:#0f172a;color:#fff;text-decoration:none;font-size:13px;">
               توليد رمز QR الآن
             </a>
           </div>`;

  res.send(`
    <html dir="rtl" lang="ar">
      <head>
        <meta charset="utf-8" />
        <title>إدارة وربط قنوات الواتساب</title>
      </head>
      <body style="font-family:Tahoma,Arial,sans-serif;background:#f8fafc;margin:0;padding:24px;color:#0f172a;">
        <div style="max-width:980px;margin:0 auto;">
          <h2 style="margin:0 0 16px;text-align:center;">إدارة وربط قنوات الواتساب</h2>

          <div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;margin-bottom:20px;box-shadow:0 2px 8px rgba(0,0,0,.04);">
            <table style="width:100%;border-collapse:collapse;text-align:right;">
              <thead>
                <tr style="background:#f1f5f9;border-bottom:2px solid #cbd5e1;color:#1e293b;font-size:14px;">
                  <th style="padding:12px 14px;">المعرف</th>
                  <th style="padding:12px 14px;">اسم القناة</th>
                  <th style="padding:12px 14px;">الرقم</th>
                  <th style="padding:12px 14px;">الحالة</th>
                  <th style="padding:12px 14px;">الإجراء</th>
                </tr>
              </thead>
              <tbody>
                ${rowsHtml || `<tr><td colspan="5" style="padding:16px;text-align:center;color:#64748b;">لا توجد قنوات</td></tr>`}
              </tbody>
            </table>
          </div>

          <div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:20px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.04);">
            ${qrPanelHtml}
          </div>

          <p style="text-align:center;color:#64748b;font-size:13px;margin-top:14px;">
            <a href="/qr">تحديث الجدول</a> • <a href="/status">عرض JSON الحالة</a>
          </p>
        </div>
      </body>
    </html>
  `);
});

app.post('/sync-channels', requireAgent, async (req, res) => {
  await initChannelsAndSavedSessions();
  res.json({ success: true });
});

app.post('/restart-channel', requirePanelPassword, async (req, res) => {
  const { channelId, fresh } = req.body || {};
  if (!channelId) {
    return res.status(400).json({ success: false, error: 'channelId مطلوب' });
  }
  const { data: ch } = await supabase
    .from('channels')
    .select('*')
    .eq('id', String(channelId))
    .maybeSingle();

  if (!ch) {
    return res.status(404).json({ success: false, error: 'القناة غير موجودة في جدول channels' });
  }

  await startChannelSession(ch, Boolean(fresh));
  res.json({ success: true, channelId: ch.id });
});

function resolveTargetSession(channelId) {
  // إذا الواجهة حددت القناة نرسل منها فقط، وما نرسل من رقم ثاني بدون علم الموظف
  if (channelId) {
    return sessionsMap.get(String(channelId)) || null;
  }
  for (const s of sessionsMap.values()) {
    if (s.status === 'connected') return s;
  }
  return null;
}

app.post('/send-whatsapp', requireAgent, async (req, res) => {
  try {
    const { phone, message, channelId } = req.body || {};
    if (!phone || !message) {
      return res.status(400).json({ success: false, error: 'رقم الجوال ونص الرسالة مطلوبان' });
    }

    const target = resolveTargetSession(channelId);
    if (!target || target.status !== 'connected' || !target.sock) {
      return res.status(503).json({ success: false, error: 'رقم الواتساب لهذه القناة غير متصل حالياً، اربطه من صفحة /qr' });
    }

    await target.sock.sendMessage(await resolveSendJid(target.sock, phone), { text: String(message) });
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/send-whatsapp-media', requireAgent, async (req, res) => {
  try {
    const { phone, message, channelId, mediaUrl, base64, fileName, mimeType } = req.body || {};
    if (!phone) {
      return res.status(400).json({ success: false, error: 'رقم الجوال مطلوب' });
    }

    const target = resolveTargetSession(channelId);
    if (!target || target.status !== 'connected' || !target.sock) {
      return res.status(503).json({ success: false, error: 'رقم الواتساب لهذه القناة غير متصل حالياً، اربطه من صفحة /qr' });
    }

    let buffer = null;
    if (base64) {
      buffer = Buffer.from(base64, 'base64');
    } else if (mediaUrl) {
      if (!/^https:\/\//i.test(String(mediaUrl))) {
        return res.status(400).json({ success: false, error: 'رابط المرفق غير صالح' });
      }
      const response = await fetch(mediaUrl);
      if (!response.ok) {
        return res.status(400).json({ success: false, error: 'تعذر تحميل المرفق من الرابط' });
      }
      const arrBuf = await response.arrayBuffer();
      buffer = Buffer.from(arrBuf);
    }

    if (!buffer) {
      return res.status(400).json({ success: false, error: 'لا يوجد ملف مرفق لإرساله' });
    }

    const safeFileName = fileName || 'attachment';
    const safeMime = mimeType || 'application/octet-stream';
    const jid = await resolveSendJid(target.sock, phone);

    if (safeMime.startsWith('image/')) {
      await target.sock.sendMessage(jid, {
        image: buffer,
        caption: message || undefined
      });
    } else {
      await target.sock.sendMessage(jid, {
        document: buffer,
        fileName: safeFileName,
        mimetype: safeMime,
        caption: message || undefined
      });
    }

    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.listen(PORT, async () => {
  console.log(`Tawasulna WhatsApp Server running on port ${PORT}`);
  if (!PANEL_PASSWORD) console.warn('⚠️ PANEL_PASSWORD غير مضبوط: صفحة /qr مفتوحة لأي أحد');
  if (!ENFORCE_AGENT_AUTH) console.warn('⚠️ ENFORCE_AGENT_AUTH غير مفعّل: الإرسال متاح بدون تحقق من الموظف');
  try {
    await initChannelsAndSavedSessions();
  } catch (err) {
    console.error('تعذر تحميل القنوات عند التشغيل:', err.message);
  }
});

// لا نخلي خطأ غير متوقع يطيّح السيرفر كامل
process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err?.message || err));
process.on('uncaughtException', (err) => console.error('uncaughtException:', err?.message || err));
