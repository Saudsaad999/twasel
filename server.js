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

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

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
// 3. تهيئة وتشغيل جلسة واتساب لقناة محددة
// ==========================================
async function startChannelSession(channel, forceFresh = false) {
  const channelId = String(channel.id);

  let stateEntry = sessionsMap.get(channelId);
  if (stateEntry?.isStarting) return stateEntry;

  if (forceFresh) {
    await clearSessionFromSupabase(channelId);
  }

  if (stateEntry?.sock) {
    try {
      stateEntry.sock.ev.removeAllListeners();
      stateEntry.sock.end(undefined);
    } catch (_) {}
  }

  const loaded = forceFresh
    ? { hasSaved: false, creds: initAuthCreds(), keysStore: {} }
    : await loadAuthStateFromSupabase(channelId);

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
    stateEntry.isStarting = false;

    sock.ev.on('creds.update', async () => {
      await persistNow();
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
        const connectedPhone = jidToPhone(sock.user?.id || '');
        if (connectedPhone) stateEntry.phone = connectedPhone;
        await persistNow();
        console.log(`[${channelId} - ${stateEntry.name}] متصل (${stateEntry.phone})`);
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        if (loggedOut) {
          stateEntry.status = 'unlinked';
          stateEntry.qr = null;
          stateEntry.qrImage = null;
          stateEntry.hasSavedSession = false;
          await clearSessionFromSupabase(channelId);
          console.warn(`[${channelId}] تم تسجيل الخروج من الجوال، الحالة أصبحت غير مرتبط`);
          return;
        }

        // إذا كانت القناة محفوظة مسبقاً نحاول إعادتها مرة واحدة فقط دون حلقة تذبذب مزعجة
        if (stateEntry.hasSavedSession) {
          stateEntry.status = 'unlinked';
          stateEntry.qr = null;
          stateEntry.qrImage = null;
          setTimeout(() => {
            if (sessionsMap.get(channelId)?.status !== 'connected') {
              startChannelSession(channel, false);
            }
          }, 5000);
        } else {
          stateEntry.status = 'unlinked';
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

app.get('/qr', async (req, res) => {
  const requestedId = req.query.channelId ? String(req.query.channelId) : '';
  const wantFresh = req.query.fresh === '1';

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
        <td style="padding:12px 14px;font-weight:bold;color:#0f172a;">${s.id}</td>
        <td style="padding:12px 14px;color:#0f172a;">${s.name}</td>
        <td style="padding:12px 14px;direction:ltr;text-align:right;color:#334155;">${s.phone || '-'}</td>
        <td style="padding:12px 14px;">
          <span style="display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:bold;background:${badgeBg};color:${badgeColor};">
            ${statusText}
          </span>
        </td>
        <td style="padding:12px 14px;">
          <a href="/qr?channelId=${encodeURIComponent(s.id)}&fresh=1"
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
           <div style="font-weight:bold;color:#15803d;margin-bottom:4px;">القناة (${target.id} - ${target.name}) متصلة</div>
           <div style="color:#166534;font-size:14px;">الرقم: ${target.phone || '-'}</div>
         </div>`
      : target.qrImage
        ? `<div>
             <div style="font-weight:bold;margin-bottom:10px;color:#0f172a;">امسح الرمز لقناة: ${target.id} — ${target.name} (${target.phone || '-'})</div>
             <img src="${target.qrImage}" alt="WhatsApp QR" style="border:1px solid #e2e8f0;border-radius:10px;padding:8px;background:#fff;" />
             <div style="margin-top:10px;">
               <a href="/qr?channelId=${encodeURIComponent(target.id)}&fresh=1" style="font-size:13px;color:#0f172a;">تحديث رمز QR</a>
             </div>
           </div>`
        : `<div>
             <p style="margin:0 0 10px;color:#475569;">لم يظهر رمز QR لقناة <b>${target.id} — ${target.name}</b> بعد.</p>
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

app.post('/sync-channels', async (req, res) => {
  await initChannelsAndSavedSessions();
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
  await initChannelsAndSavedSessions();
});
