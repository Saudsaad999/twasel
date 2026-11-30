const {
    makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    downloadContentFromMessage
} = require('@whiskeysockets/baileys');
const { createClient } = require('@supabase/supabase-js');
const cloudinary = require('cloudinary').v2;
const QRCode = require('qrcode');
const express = require('express');
const cors = require('cors');

const app = express();
app.use(express.json());
app.use(cors());

const PORT = process.env.PORT || 3000;
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://veeydctazdsjbcbymrbb.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || 'sb_publishable_wEj9ef1Qkvfqx2OlVxikVA_m4p4Ubz3';
const dbClient = createClient(SUPABASE_URL, SUPABASE_KEY);

// إعداد Cloudinary (يقرأ CLOUDINARY_URL من متغيرات البيئة في Render)
cloudinary.config({ secure: true });

// تخزين جلسات جميع قنوات الجوال الديناميكية (p1, p2, p3, p4...)
const sessions = {};

function normalizePhone(val) {
    return String(val || '').replace(/\D/g, '');
}

function formatSaudiPhone(val) {
    let digits = normalizePhone(val);
    if (digits.startsWith('05') && digits.length === 10) {
        digits = '966' + digits.slice(1);
    }
    return digits;
}

async function uploadBufferToCloudinary(buffer, folder = 'tawasulna_wa', resourceType = 'auto') {
    return new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
            { folder, resource_type: resourceType },
            (err, result) => {
                if (err) return reject(err);
                resolve(result);
            }
        );
        stream.end(buffer);
    });
}

async function extractAndUploadWaMedia(msgContent) {
    if (!msgContent) return null;

    const mediaMap = [
        { key: 'imageMessage', type: 'image', cType: 'image', defaultExt: 'jpg', mimeFallback: 'image/jpeg' },
        { key: 'documentMessage', type: 'document', cType: 'raw', defaultExt: 'bin', mimeFallback: 'application/octet-stream' },
        { key: 'videoMessage', type: 'video', cType: 'video', defaultExt: 'mp4', mimeFallback: 'video/mp4' },
        { key: 'audioMessage', type: 'audio', cType: 'video', defaultExt: 'ogg', mimeFallback: 'audio/ogg' }
    ];

    for (const item of mediaMap) {
        const node = msgContent[item.key];
        if (!node) continue;

        const stream = await downloadContentFromMessage(node, item.type);
        const chunks = [];
        for await (const chunk of stream) {
            chunks.push(chunk);
        }
        const buffer = Buffer.concat(chunks);
        const uploaded = await uploadBufferToCloudinary(buffer, 'tawasulna_wa', item.cType);

        const fileName =
            node.fileName ||
            `${item.type}_${Date.now()}.${(node.mimetype && node.mimetype.split('/')[1]) || item.defaultExt}`;

        return {
            media_url: uploaded.secure_url,
            media_type: node.mimetype || item.mimeFallback,
            file_name: fileName,
            caption: node.caption || ''
        };
    }

    return null;
}

async function startSessionForChannel(channel) {
    const channelId = String(channel.id).trim();
    if (!sessions[channelId]) {
        sessions[channelId] = {
            id: channelId,
            name: channel.name || channelId,
            expectedPhone: formatSaudiPhone(channel.value),
            sock: null,
            isConnected: false,
            connectedPhone: '',
            latestQr: ''
        };
    }

    const session = sessions[channelId];
    const { state, saveCreds } = await useMultiFileAuthState(`auth_info_baileys/${channelId}`);

    const sock = makeWASocket({
        auth: state,
        browser: [`Tawasulna-${channelId}`, 'Chrome', '1.0.0']
    });

    session.sock = sock;
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            session.latestQr = qr;
            console.log(`📌 باركود جاهز للقناة [${session.name} - ${channelId}] على /qr/${channelId}`);
        }

        if (connection === 'close') {
            session.isConnected = false;
            session.connectedPhone = '';
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log(`⚠️ انقطع الاتصال للقناة [${channelId}]، رمز الحالة:`, statusCode);
            if (shouldReconnect) {
                startSessionForChannel(channel);
            } else {
                session.latestQr = '';
                console.log(`🔒 تم تسجيل الخروج نهائياً للقناة [${channelId}]`);
            }
        } else if (connection === 'open') {
            session.isConnected = true;
            session.latestQr = '';
            session.connectedPhone = normalizePhone(sock.user?.id?.split(':')[0] || '');
            console.log(`✅ القناة [${session.name} - ${channelId}] متصلة بالرقم: ${session.connectedPhone}`);
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const msg of messages) {
            try {
                if (!msg.message || msg.key.fromMe) continue;

                const remoteJid = msg.key.remoteJid || '';
                if (
                    remoteJid.endsWith('@g.us') ||
                    remoteJid.endsWith('@newsletter') ||
                    remoteJid === 'status@broadcast'
                ) {
                    continue;
                }

                const candidateJid =
                    (msg.key.remoteJidAlt && msg.key.remoteJidAlt.includes('@s.whatsapp.net') && msg.key.remoteJidAlt) ||
                    (msg.key.participant && msg.key.participant.includes('@s.whatsapp.net') && msg.key.participant) ||
                    (msg.key.senderPn && String(msg.key.senderPn).includes('@s.whatsapp.net') && msg.key.senderPn) ||
                    remoteJid;

                const isLidOnly = candidateJid.endsWith('@lid') && !remoteJid.includes('@s.whatsapp.net');
                const rawContact = candidateJid.replace('@s.whatsapp.net', '').replace('@lid', '');
                const senderPhone = formatSaudiPhone(rawContact) || rawContact;

                const content = msg.message.ephemeralMessage?.message || msg.message;

                let mediaData = null;
                try {
                    mediaData = await extractAndUploadWaMedia(content);
                } catch (mediaErr) {
                    console.error(`⚠️ تعذر رفع مرفق الواتساب إلى Cloudinary [${channelId}]:`, mediaErr.message);
                }

                const plainText =
                    content.conversation ||
                    content.extendedTextMessage?.text ||
                    mediaData?.caption ||
                    content.imageMessage?.caption ||
                    content.videoMessage?.caption ||
                    '';

                const messageText = plainText || (mediaData ? mediaData.media_url : 'رسالة مرفقة أو وسائط');
                const pushName = msg.pushName || `عميل واتساب (${senderPhone})`;

                let { data: convs, error: convErr } = await dbClient
                    .from('conversations')
                    .select('*')
                    .eq('sender_contact', senderPhone)
                    .eq('channel_id', channelId);

                if (convErr) {
                    console.error(`❌ خطأ في البحث عن المحادثة [${channelId}]:`, convErr.message);
                    continue;
                }

                let convId;
                if (convs && convs.length > 0) {
                    convId = convs[0].id;
                    await dbClient
                        .from('conversations')
                        .update({
                            unread: true,
                            updated_at: new Date().toISOString()
                        })
                        .eq('id', convId);
                } else {
                    const summaryNote = isLidOnly
                        ? `رسالة واردة عبر معرّف (LID: ${senderPhone}) على قناة ${session.name} (${session.connectedPhone || 'غير محدد'}).`
                        : `رسالة واردة عبر الواتساب على قناة ${session.name} (${session.connectedPhone || 'غير محدد'}).`;

                    const { data: newConv, error: insertErr } = await dbClient
                        .from('conversations')
                        .insert([{
                            ticket: '#T-' + Math.floor(1000 + Math.random() * 9000),
                            sender_name: pushName,
                            sender_contact: senderPhone,
                            channel_id: channelId,
                            unread: true,
                            ai_summary: summaryNote
                        }])
                        .select();

                    if (insertErr || !newConv || !newConv[0]) {
                        console.error(`❌ خطأ في إنشاء المحادثة [${channelId}]:`, insertErr?.message);
                        continue;
                    }
                    convId = newConv[0].id;
                }

                const msgPayload = {
                    conversation_id: convId,
                    from_type: 'customer',
                    text: messageText,
                    via_channel: channelId
                };

                if (mediaData) {
                    msgPayload.media_url = mediaData.media_url;
                    msgPayload.media_type = mediaData.media_type;
                    msgPayload.file_name = mediaData.file_name;
                }

                const { error: msgErr } = await dbClient
                    .from('messages')
                    .insert([msgPayload]);

                if (msgErr) {
                    await dbClient
                        .from('messages')
                        .insert([{
                            conversation_id: convId,
                            from_type: 'customer',
                            text: mediaData ? `${plainText ? plainText + '\n' : ''}${mediaData.media_url}` : messageText,
                            via_channel: channelId
                        }]);
                }

                console.log(`📩 تم حفظ رسالة واردة من ${senderPhone} على القناة ${channelId}`);
            } catch (err) {
                console.error(`❌ خطأ أثناء معالجة رسالة في قناة ${channelId}:`, err.message);
            }
        }
    });
}

async function syncPhoneChannelsFromDb() {
    const { data: phoneChannels, error } = await dbClient
        .from('channels')
        .select('*')
        .eq('type', 'phone');

    if (error || !Array.isArray(phoneChannels)) {
        console.error('❌ تعذر جلب قنوات الجوال من Supabase:', error?.message);
        return [];
    }

    const activeIds = [];

    for (const ch of phoneChannels) {
        if (!ch || !ch.id) continue;
        const channelId = String(ch.id).trim();
        if (!channelId) continue;

        activeIds.push(channelId);
        const formattedExpected = formatSaudiPhone(ch.value);

        if (!sessions[channelId]) {
            await startSessionForChannel({
                id: channelId,
                name: ch.name || channelId,
                value: ch.value || ''
            });
        } else {
            sessions[channelId].name = ch.name || channelId;
            sessions[channelId].expectedPhone = formattedExpected;
        }
    }

    return activeIds;
}

// عرض قائمة جميع القنوات المفعّلة وروابط مسح الباركود لكل قناة
app.get('/qr', async (req, res) => {
    await syncPhoneChannelsFromDb();

    const rows = Object.values(sessions).map(s => `
        <tr>
            <td style="padding:10px;border:1px solid #cbd5e1;">${s.id}</td>
            <td style="padding:10px;border:1px solid #cbd5e1;">${s.name}</td>
            <td style="padding:10px;border:1px solid #cbd5e1;">${s.expectedPhone || '-'}</td>
            <td style="padding:10px;border:1px solid #cbd5e1;">${s.isConnected ? `✅ متصل (${s.connectedPhone})` : '⏳ غير متصل'}</td>
            <td style="padding:10px;border:1px solid #cbd5e1;"><a href="/qr/${s.id}">فتح QR</a></td>
        </tr>
    `).join('');

    res.send(`
        <!DOCTYPE html>
        <html lang="ar" dir="rtl">
        <head>
            <meta charset="UTF-8" />
            <meta http-equiv="refresh" content="10" />
            <title>ربط قنوات الواتساب</title>
        </head>
        <body style="font-family:Arial,sans-serif;padding:30px;background:#f8fafc;color:#0f172a;">
            <h2>ربط قنوات الواتساب المفعّلة</h2>
            <table style="border-collapse:collapse;width:100%;background:#fff;">
                <thead>
                    <tr style="background:#f1f5f9;">
                        <th style="padding:10px;border:1px solid #cbd5e1;">المعرف</th>
                        <th style="padding:10px;border:1px solid #cbd5e1;">اسم القناة</th>
                        <th style="padding:10px;border:1px solid #cbd5e1;">الرقم المسجل</th>
                        <th style="padding:10px;border:1px solid #cbd5e1;">الحالة</th>
                        <th style="padding:10px;border:1px solid #cbd5e1;">الباركود</th>
                    </tr>
                </thead>
                <tbody>${rows}</tbody>
            </table>
        </body>
        </html>
    `);
});

// باركود مستقل لكل قناة (مثل /qr/p1 أو /qr/p2 أو /qr/p3 أو /qr/p4)
app.get('/qr/:channelId', async (req, res) => {
    const channelId = String(req.params.channelId || '').trim();
    if (!sessions[channelId]) {
        await syncPhoneChannelsFromDb();
    }

    const session = sessions[channelId];
    if (!session) {
        return res.status(404).send('القناة غير مفعّلة أو غير موجودة');
    }

    if (session.isConnected) {
        return res.send(`
            <!DOCTYPE html>
            <html lang="ar" dir="rtl">
            <head><meta charset="UTF-8" /><title>متصل</title></head>
            <body style="font-family:Arial,sans-serif;text-align:center;padding:50px;background:#f8fafc;">
                <div style="display:inline-block;background:#fff;padding:28px;border-radius:14px;box-shadow:0 4px 16px rgba(0,0,0,0.08);">
                    <p style="color:#15803d;font-size:19px;font-weight:bold;">✅ قناة (${session.name} - ${session.id}) متصلة بنجاح</p>
                    <p>الرقم المرتبط: ${session.connectedPhone || session.expectedPhone}</p>
                </div>
            </body>
            </html>
        `);
    }

    if (!session.latestQr) {
        return res.send(`
            <!DOCTYPE html>
            <html lang="ar" dir="rtl">
            <head><meta charset="UTF-8" /><title>انتظار QR</title></head>
            <body style="font-family:Arial,sans-serif;text-align:center;padding:50px;background:#f8fafc;">
                <div style="display:inline-block;background:#fff;padding:28px;border-radius:14px;box-shadow:0 4px 16px rgba(0,0,0,0.08);">
                    <h3>⏳ جاري تجهيز رمز QR لقناة (${session.name} - ${session.id})...</h3>
                    <p>سيتم تحديث الصفحة تلقائياً خلال 3 ثوانٍ.</p>
                </div>
                <script>setTimeout(() => location.reload(), 3000);</script>
            </body>
            </html>
        `);
    }

    const qrImageDataUrl = await QRCode.toDataURL(session.latestQr, { width: 320, margin: 2 });
    res.send(`
        <!DOCTYPE html>
        <html lang="ar" dir="rtl">
        <head>
            <meta charset="UTF-8" />
            <meta http-equiv="refresh" content="15" />
            <title>مسح باركود ${session.name}</title>
        </head>
        <body style="font-family:Arial,sans-serif;text-align:center;padding:40px;background:#f8fafc;color:#0f172a;">
            <div style="display:inline-block;background:#fff;padding:28px;border-radius:16px;box-shadow:0 6px 24px rgba(0,0,0,0.08);">
                <h2>امسح رمز QR لقناة: ${session.name} (${session.id})</h2>
                <p>الرقم المتوقع: ${session.expectedPhone || 'غير محدد'}</p>
                <img src="${qrImageDataUrl}" alt="WhatsApp QR Code" style="background:#fff;padding:12px;border-radius:12px;border:1px solid #e2e8f0;" />
                <p style="color:#475569;font-size:14px;">الأجهزة المرتبطة ← ربط جهاز. تتحدث الصفحة تلقائياً كل 15 ثانية.</p>
            </div>
        </body>
        </html>
    `);
});

// مزامنة القنوات الجديدة فوراً عند إضافتها من لوحة التحكم
app.post('/sync-channels', async (req, res) => {
    try {
        const activeIds = await syncPhoneChannelsFromDb();
        res.json({ success: true, activeChannels: activeIds });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// حالة جميع القنوات الفعّالة
app.get('/status', (req, res) => {
    const list = Object.values(sessions).map(s => ({
        channelId: s.id,
        name: s.name,
        connected: s.isConnected,
        phone: s.connectedPhone
    }));

    const channelsMap = {};
    for (const s of list) {
        channelsMap[s.channelId] = {
            connected: s.connected,
            phone: s.phone
        };
    }

    const firstConnected = list.find(x => x.connected);
    res.json({
        connected: Boolean(firstConnected),
        phone: (sessions['p1']?.connectedPhone) || (firstConnected?.phone) || '',
        channels: channelsMap,
        sessions: list
    });
});

// إرسال رسالة من القناة المحددة (channelId) أو من أول قناة متصلة
app.post('/send-whatsapp', async (req, res) => {
    const { phone, message, channelId } = req.body;
    const session = (channelId && sessions[channelId]) || Object.values(sessions).find(s => s.isConnected);

    if (!session || !session.isConnected || !session.sock) {
        return res.status(400).json({
            success: false,
            error: 'القناة المطلوبة غير متصلة بالواتساب حالياً'
        });
    }

    const cleanPhone = formatSaudiPhone(phone);
    if (!cleanPhone || !message || !String(message).trim()) {
        return res.status(400).json({
            success: false,
            error: 'رقم الجوال ونص الرسالة مطلوبان'
        });
    }

    try {
        let targetJid = `${cleanPhone}@s.whatsapp.net`;
        if (typeof session.sock.onWhatsApp === 'function') {
            const results = await session.sock.onWhatsApp(cleanPhone);
            if (Array.isArray(results) && results.length > 0 && results[0].exists && results[0].jid) {
                targetJid = results[0].jid;
            }
        }

        await session.sock.sendMessage(targetJid, { text: String(message).trim() });
        res.json({
            success: true,
            channelId: session.id,
            sentFrom: session.connectedPhone,
            to: cleanPhone,
            jid: targetJid
        });
    } catch (error) {
        console.error(`❌ فشل إرسال رسالة الواتساب عبر قناة ${session.id}:`, error.message);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

app.listen(PORT, () => {
    console.log(`🚀 خادم تواصلنا شغال على البورت ${PORT}`);
    syncPhoneChannelsFromDb();
});
