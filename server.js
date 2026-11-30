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

const app = express();
app.use(cors());
app.use(express.json({ limit: '25mb' }));

const PORT = process.env.PORT || 3000;
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://veeydctazdsjbcbymrbb.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'sb_publishable_wEj9ef1Qkvfqx2OlVxikVA_m4p4Ubz3';
const STORAGE_BUCKET = process.env.STORAGE_BUCKET || 'chat-attachments';

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const sessionsMap = new Map(); // channelId -> { sock, status, qr, phone, name, channelData }
let latestQrGlobal = null;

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
  }
  return `${clean}@s.whatsapp.net`;
}

// ==========================================
// 1. حفظ واستعادة الجلسة من Supabase (بدون قرص محلي)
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
          creds: parsed.creds,
          keysStore: parsed.keys || {}
        };
      }
    }
  } catch (err) {
    console.error(`[${channelId}] خطأ قراءة الجلسة من Supabase:`, err.message);
  }

  return {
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
// 2. تسجيل الرسائل الواردة في Supabase
// ==========================================
async function logIncomingMessageToSupabase({ channelId, senderPhone, senderName, text, mediaUrl = '', mediaType = '', fileName = '', waMsgId = '' }) {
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
      const ticket = '#T-' + Math.floor(1000 + Math.random() * 9000);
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
// 3. تهيئة وتشغيل جلسة واتساب لقناة
// ==========================================
async function startChannelSession(channel, forceFresh = false) {
  const channelId = String(channel.id);

  if (forceFresh) {
    await clearSessionFromSupabase(channelId);
  }

  const existing = sessionsMap.get(channelId);
  if (existing?.sock) {
    try { existing.sock.end(undefined); } catch (_) {}
  }

  const stateEntry = {
    sock: null,
    status: 'connecting',
    qr: null,
    phone: normalizePhone(channel.value),
    name: channel.name || channelId,
    channelData: channel
  };
  sessionsMap.set(channelId, stateEntry);

  const { version } = await fetchLatestBaileysVersion();
  const { creds, keysStore } = forceFresh
    ? { creds: initAuthCreds(), keysStore: {} }
    : await loadAuthStateFromSupabase(channelId);

  const persistNow = () => saveAuthStateToSupabase(channelId, creds, keysStore);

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
          await persistNow();
        }
      }
    }
  });

  stateEntry.sock = sock;

  sock.ev.on('creds.update', async () => {
    await persistNow();
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      stateEntry.qr = qr;
      stateEntry.status = 'qr';
      latestQrGlobal = qr;
    }

    if (connection === 'open') {
      stateEntry.status = 'connected';
      stateEntry.qr = null;
      latestQrGlobal = null;
      const connectedPhone = jidToPhone(sock.user?.id || '');
      if (connectedPhone) stateEntry.phone = connectedPhone;
      await persistNow();
      console.log(`[${channelId}] متصل بنجاح (${stateEntry.phone})`);
    }

    if (connection === 'close') {
      stateEntry.status = 'disconnected';
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;

      if (loggedOut) {
        console.warn(`[${channelId}] تم تسجيل الخروج من الجهاز، مسح الجلسة وإعادة تهيئة QR`);
        await clearSessionFromSupabase(channelId);
        setTimeout(() => startChannelSession(channel, true), 2500);
      } else {
        console.log(`[${channelId}] انقطع الاتصال مؤقتاً (كود: ${statusCode})، جاري إعادة الاتصال...`);
        setTimeout(() => startChannelSession(channel, false), 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return;

    for (const msg of messages) {
      if (!msg.message || msg.key?.fromMe) continue;
      const remoteJid = msg.key?.remoteJid || '';
      if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') continue;

      const senderPhone = jidToPhone(remoteJid);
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
}

async function syncAllPhoneChannels() {
  const { data: chList, error } = await supabase
    .from('channels')
    .select('*')
    .eq('type', 'phone');

  if (error || !Array.isArray(chList)) return;

  for (const ch of chList) {
    if (!sessionsMap.has(String(ch.id))) {
      await startChannelSession(ch, false);
    }
  }
}

// ==========================================
// 4. نقاط الاتصال (Endpoints) للواجهة
// ==========================================
app.get('/status', (req, res) => {
  const sessions = Array.from(sessionsMap.entries()).map(([channelId, s]) => ({
    channelId,
    name: s.name,
    phone: s.phone,
    status: s.status,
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

app.get('/qr', (req, res) => {
  const channelId = req.query.channelId;
  let qrText = latestQrGlobal;

  if (channelId && sessionsMap.has(String(channelId))) {
    qrText = sessionsMap.get(String(channelId)).qr || qrText;
  }

  if (!qrText) {
    return res.send(`
      <html dir="rtl" lang="ar">
        <body style="font-family:sans-serif;text-align:center;padding:40px">
          <h2>لا يوجد رمز QR مطلوب حالياً</h2>
          <p>الجلسات متصلة أو جاري تجهيزها تلقائياً من قاعدة البيانات.</p>
          <a href="/status">عرض حالة الجلسات</a>
        </body>
      </html>
    `);
  }

  const qrImageUrl = `https://api.qrserver.com/v1/create-qr-code/?size=280x280&data=${encodeURIComponent(qrText)}`;
  res.send(`
    <html dir="rtl" lang="ar">
      <head><meta http-equiv="refresh" content="8" /></head>
      <body style="font-family:sans-serif;text-align:center;padding:40px">
        <h2>امسح رمز QR لربط الواتساب</h2>
        <img src="${qrImageUrl}" alt="WhatsApp QR" />
        <p>يتم تحديث الصفحة تلقائياً كل 8 ثوانٍ</p>
      </body>
    </html>
  `);
});

app.post('/sync-channels', async (req, res) => {
  await syncAllPhoneChannels();
  res.json({ success: true });
});

function resolveTargetSession(channelId) {
  if (channelId && sessionsMap.has(String(channelId))) {
    return sessionsMap.get(String(channelId));
  }
  for (const s of sessionsMap.values()) {
    if (s.status === 'connected') return s;
  }
  return null;
}

app.post('/send-whatsapp', async (req, res) => {
  try {
    const { phone, message, channelId } = req.body || {};
    if (!phone || !message) {
      return res.status(400).json({ success: false, error: 'رقم الجوال ونص الرسالة مطلوبان' });
    }

    const target = resolveTargetSession(channelId);
    if (!target || target.status !== 'connected' || !target.sock) {
      return res.status(503).json({ success: false, error: 'جلسة الواتساب غير متصلة حالياً' });
    }

    await target.sock.sendMessage(phoneToJid(phone), { text: String(message) });
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/send-whatsapp-media', async (req, res) => {
  try {
    const { phone, message, channelId, mediaUrl, base64, fileName, mimeType } = req.body || {};
    if (!phone) {
      return res.status(400).json({ success: false, error: 'رقم الجوال مطلوب' });
    }

    const target = resolveTargetSession(channelId);
    if (!target || target.status !== 'connected' || !target.sock) {
      return res.status(503).json({ success: false, error: 'جلسة الواتساب غير متصلة حالياً' });
    }

    let buffer = null;
    if (base64) {
      buffer = Buffer.from(base64, 'base64');
    } else if (mediaUrl) {
      const response = await fetch(mediaUrl);
      const arrBuf = await response.arrayBuffer();
      buffer = Buffer.from(arrBuf);
    }

    if (!buffer) {
      return res.status(400).json({ success: false, error: 'لا يوجد ملف مرفق لإرساله' });
    }

    const safeFileName = fileName || 'attachment';
    const safeMime = mimeType || 'application/octet-stream';
    const jid = phoneToJid(phone);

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
  await syncAllPhoneChannels();
});
