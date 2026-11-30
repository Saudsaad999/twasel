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
// 3. تهيئة وتشغيل جلسة واتساب لكل قناة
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
    }

    if (connection === 'open') {
      stateEntry.status = 'connected';
      stateEntry.qr = null;
      const connectedPhone = jidToPhone(sock.user?.id || '');
      if (connectedPhone) stateEntry.phone = connectedPhone;
      await persistNow();
      console.log(`[${channelId} - ${stateEntry.name}] متصل بنجاح (${stateEntry.phone})`);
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
    .eq('type', 'phone')
    .order('id', { ascending: true });

  if (error || !Array.isArray(chList)) return;

  for (const ch of chList) {
    if (!sessionsMap.has(String(ch.id))) {
      await startChannelSession(ch, false);
      await new Promise((r) => setTimeout(r, 800));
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
    status: s.status,
    hasQr: Boolean(s.qr),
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

app.get('/qr', async (req, res) => {
  const requestedId = req.query.channelId ? String(req.query.channelId) : '';

  if (requestedId && !sessionsMap.has(requestedId)) {
    const { data: ch } = await supabase
      .from('channels')
      .select('*')
      .eq('id', requestedId)
      .maybeSingle();
    if (ch) {
      await startChannelSession(ch, false);
    }
  }

  const allSessions = Array.from(sessionsMap.entries()).map(([id, s]) => ({
    id,
    name: s.name,
    phone: s.phone,
    status: s.status,
    qr: s.qr
  }));

  let target = requestedId
    ? allSessions.find(s => s.id === requestedId)
    : allSessions.find(s => s.status === 'qr') || allSessions.find(s => s.status !== 'connected') || allSessions[0];

  const buttonsHtml = allSessions.map(s => {
    const isSelected = target && target.id === s.id;
    const badgeColor = s.status === 'connected' ? '#16a34a' : (s.status === 'qr' ? '#d97706' : '#64748b');
    const badgeText = s.status === 'connected' ? 'متصل' : (s.status === 'qr' ? 'جاهز QR' : s.status);
    return `
      <a href="/qr?channelId=${encodeURIComponent(s.id)}"
         style="display:inline-flex;align-items:center;gap:8px;padding:8px 14px;margin:4px;border-radius:10px;text-decoration:none;font-weight:bold;border:2px solid ${isSelected ? '#0f172a' : '#e2e8f0'};background:${isSelected ? '#f1f5f9' : '#fff'};color:#0f172a;">
        <span>${s.id} - ${s.name}</span>
        <span style="background:${badgeColor};color:#fff;padding:2px 8px;border-radius:999px;font-size:12px;">${badgeText}</span>
      </a>
    `;
  }).join('');

  const qrBlock = !target
    ? `<p>لا توجد قنوات هاتف مسجلة حالياً.</p>`
    : target.status === 'connected'
      ? `<div style="padding:20px;background:#f0fdf4;border:1px solid #86efac;border-radius:12px;display:inline-block;">
           <h3 style="color:#15803d;margin:0 0 6px;">القناة (${target.id} - ${target.name}) متصلة بنجاح</h3>
           <p style="margin:0;color:#166534;">الرقم: ${target.phone || 'غير محدد'}</p>
         </div>`
      : target.qr
        ? `<div>
             <h3>امسح الرمز لقناة: ${target.id} — ${target.name} (${target.phone})</h3>
             <img src="https://api.qrserver.com/v1/create-qr-code/?size=280x280&data=${encodeURIComponent(target.qr)}" alt="WhatsApp QR" />
           </div>`
        : `<p>جاري تجهيز رمز QR لقناة <b>${target.id} — ${target.name}</b>... انتظر ثوانٍ وسيتم التحديث تلقائياً.</p>`;

  res.send(`
    <html dir="rtl" lang="ar">
      <head>
        <meta charset="utf-8" />
        <meta http-equiv="refresh" content="7" />
        <title>ربط قنوات الواتساب - تواصلنا</title>
      </head>
      <body style="font-family:sans-serif;text-align:center;padding:30px;background:#f8fafc;">
        <h2 style="margin-bottom:10px;">إدارة وربط قنوات الواتساب</h2>
        <div style="max-width:900px;margin:0 auto 24px;">${buttonsHtml}</div>
        <div style="background:#fff;max-width:520px;margin:0 auto;padding:24px;border-radius:16px;box-shadow:0 4px 16px rgba(0,0,0,.06);">
          ${qrBlock}
        </div>
        <p style="color:#64748b;font-size:13px;margin-top:16px;">يتم تحديث الصفحة تلقائياً كل 7 ثوانٍ • <a href="/status">عرض JSON الحالة</a></p>
      </body>
    </html>
  `);
});

app.post('/sync-channels', async (req, res) => {
  await syncAllPhoneChannels();
  res.json({ success: true });
});

app.post('/restart-channel', async (req, res) => {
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
