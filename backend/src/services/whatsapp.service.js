import { makeWASocket, useMultiFileAuthState, DisconnectReason, delay, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import fs from 'fs';
import path from 'path';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import config from '../config/index.js';
import {
  getChatbotConfig,
  getActiveSession,
  createOrRefreshSession,
  touchSession,
  deleteSession,
  getLiveDashboardFacts,
  renderChatbotVariables,
} from './chatbotConfig.service.js';

const prisma = new PrismaClient();

// In-memory conversation state for interactive WA borrowing wizard
const waUserStates = new Map();

// Track pending loan notifications for admin approve/reject in WA Group
const pendingAdminNotifs = new Map();

// Global socket reference
let sock = null;

// Latest QR code storage for web viewing
let currentQR = null;
let currentQRDataUrl = null;

export function getLatestQR() {
  return { qr: currentQR, dataUrl: currentQRDataUrl };
}

const PURPOSES = [
  'Rapat Internal',
  'Presentasi Client',
  'Training & Workshop',
  'Event Perusahaan',
];

const logger = pino({ level: 'silent' });

// ============================================================
// Connection & Socket Management
// ============================================================

/**
 * Start WhatsApp Bot using Baileys
 */
export async function startWhatsAppBot() {
  if (!config.whatsappEnabled) {
    console.log('[WhatsApp] Bot disabled. Set WHATSAPP_ENABLED=true to enable.');
    return;
  }

  try {
    const { state, saveCreds } = await useMultiFileAuthState('./wa-auth-state');
    let waVersion;
    try {
      const { version } = await fetchLatestBaileysVersion();
      waVersion = version;
    } catch (e) {
      console.warn('[WhatsApp] Could not fetch latest Baileys version, using default:', e.message);
    }

    sock = makeWASocket({
      ...(waVersion ? { version: waVersion } : {}),
      auth: state,
      logger,
      printQRInTerminal: true,
      browser: ['SmartTV Lending Bot', 'Chrome', '22.0'],
    });

    // Save credentials on update
    sock.ev.on('creds.update', saveCreds);

    // Handle connection updates
    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        currentQR = qr;
        QRCode.toString(qr, { type: 'terminal', small: true }, (err, str) => {
          if (!err) {
            console.log('\n=================== WHATSAPP QR CODE ===================');
            console.log(str);
            console.log('========================================================');
            console.log('[WhatsApp] 📱 Scan QR Code di atas dengan WhatsApp di HP nomor bot!');
            console.log('[WhatsApp] 🌐 Atau buka di browser: http://localhost:5000/api/whatsapp/qr\n');
          }
        });

        QRCode.toDataURL(qr, (err, url) => {
          if (!err) currentQRDataUrl = url;
        });
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        console.log(
          '[WhatsApp] Connection closed.',
          statusCode ? `(status: ${statusCode})` : '',
          shouldReconnect ? 'Reconnecting...' : 'Logged out. Delete wa-auth-state/ and restart.'
        );

        if (shouldReconnect) {
          setTimeout(() => startWhatsAppBot(), 5000);
        }
      } else if (connection === 'open') {
        currentQR = null;
        currentQRDataUrl = null;
        console.log('[WhatsApp] ✅ Bot connected successfully!');

        const adminGroupId = getAdminGroupId();
        if (adminGroupId) {
          console.log(`[WhatsApp] 📢 Admin Group: ${adminGroupId}`);
          setTimeout(async () => {
            await resendPendingNotifications();
          }, 3000);
        } else {
          console.log('[WhatsApp] ⚠️  WHATSAPP_ADMIN_GROUP_ID not set. Use /groupinfo command in a group to get the ID.');
        }
      }
    });

    // Handle incoming messages
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        try {
          // Skip own messages and status updates
          if (msg.key.fromMe) continue;
          if (msg.key.remoteJid === 'status@broadcast') continue;

          await handleIncomingMessage(msg);
        } catch (err) {
          console.error('[WhatsApp] Error handling message:', err.message);
        }
      }
    });
  } catch (error) {
    console.error('[WhatsApp] Failed to start bot:', error.message);
    setTimeout(() => startWhatsAppBot(), 10000);
  }
}

// ============================================================
// Message Sending Utilities
// ============================================================

/**
 * Send a text message to a specific JID
 */
async function sendMessageToJid(jid, text) {
  if (!sock) {
    console.log('[WhatsApp] Socket not connected. Skipping message.');
    return null;
  }

  try {
    const result = await sock.sendMessage(jid, { text });
    return result;
  } catch (error) {
    console.error('[WhatsApp] Error sending message:', error.message);
    return null;
  }
}

let runtimeAdminGroupId = null;

/**
 * Dynamically get Admin Group ID from memory, .env file, or config
 */
export function getAdminGroupId() {
  if (runtimeAdminGroupId) return runtimeAdminGroupId;

  // Try reading from .env file directly so no server restart is needed!
  try {
    const envPath = path.resolve('.env');
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, 'utf8');
      const match = content.match(/WHATSAPP_ADMIN_GROUP_ID\s*=\s*["']?([^\s"'\r\n]+)["']?/);
      if (match && match[1]) {
        return match[1].trim();
      }
    }
  } catch (err) {
    // fallback
  }

  return process.env.WHATSAPP_ADMIN_GROUP_ID || config.whatsappAdminGroupId || '';
}

/**
 * Send a message to Admin Group
 */
async function sendMessageToAdmin(text) {
  const adminGroupId = getAdminGroupId();
  if (!adminGroupId) {
    console.log('[WhatsApp] Admin group ID not configured. Skipping admin message.');
    return null;
  }
  return sendMessageToJid(adminGroupId, text);
}

/**
 * Resend notifications for any pending loans that need admin approval
 */
export async function resendPendingNotifications() {
  try {
    const adminGroupId = getAdminGroupId();
    if (!adminGroupId) return;

    const pendingLoans = await prisma.loan.findMany({
      where: { status: 'PENDING' },
      include: { asset: true, user: true },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });

    for (const loan of pendingLoans) {
      const isAlreadyTracked = Array.from(pendingAdminNotifs.values()).some((p) => p.loanId === loan.id);
      if (!isAlreadyTracked) {
        console.log(`[WhatsApp] 📢 Sending notification for pending loan ${loan.id} to admin group`);
        await sendLoanNotificationWA(
          loan,
          loan.user.nama,
          loan.asset.namaTv,
          loan.keperluan,
          loan.departemen,
          loan.tglPinjam,
          loan.tglKembaliRencana,
          loan.user.noHp
        );
      }
    }
  } catch (err) {
    console.error('[WhatsApp] Error resending pending notifications:', err.message);
  }
}

/**
 * Send loan notification to WhatsApp Admin Group
 */
export async function sendLoanNotificationWA(loan, userName, assetName, keperluan, departemen, tglPinjam, tglKembali, userPhone) {
  let phone = userPhone || loan.user?.noHp;
  if (!phone && loan.userId) {
    try {
      const u = await prisma.user.findUnique({
        where: { id: loan.userId },
        select: { noHp: true, whatsappJid: true },
      });
      if (u) {
        phone = u.noHp || (u.whatsappJid ? resolvePhoneNumber(u.whatsappJid) : null);
      }
    } catch (e) {
      // ignore
    }
  }

  const phoneDisplay = phone || '-';

  const message =
    `📺 *PENGAJUAN PEMINJAMAN SMART TV BARU*\n\n` +
    `👤 *Peminjam:* ${userName}\n` +
    `📱 *No. HP:* ${phoneDisplay}\n` +
    `🏢 *Departemen:* ${departemen}\n` +
    `📺 *Unit TV:* ${assetName}\n` +
    `📋 *Keperluan:* ${keperluan}\n` +
    `📅 *Mulai:* ${new Date(tglPinjam).toLocaleString('id-ID')}\n` +
    `📅 *Kembali:* ${new Date(tglKembali).toLocaleString('id-ID')}\n\n` +
    `🔔 _Balas pesan ini dengan:_\n` +
    `✅ *1* = Approve\n` +
    `❌ *2* = Reject`;

  const result = await sendMessageToAdmin(message);

  if (result && result.key) {
    pendingAdminNotifs.set(result.key.id, {
      loanId: loan.id,
      type: 'loan',
    });
  }

  return result;
}

/**
 * Send extension notification to WhatsApp Admin Group
 */
export async function sendExtensionNotificationWA(extension, userName, assetName, tglKembaliLama, tglKembaliBaru, userPhone) {
  let phone = userPhone || extension.user?.noHp;
  if (!phone && extension.userId) {
    try {
      const u = await prisma.user.findUnique({
        where: { id: extension.userId },
        select: { noHp: true, whatsappJid: true },
      });
      if (u) {
        phone = u.noHp || (u.whatsappJid ? resolvePhoneNumber(u.whatsappJid) : null);
      }
    } catch (e) {
      // ignore
    }
  }

  const phoneDisplay = phone || '-';

  const message =
    `🔄 *PENGAJUAN PERPANJANGAN PEMINJAMAN*\n\n` +
    `👤 *Peminjam:* ${userName}\n` +
    `📱 *No. HP:* ${phoneDisplay}\n` +
    `📺 *Unit TV:* ${assetName}\n` +
    `📅 *Kembali Lama:* ${new Date(tglKembaliLama).toLocaleString('id-ID')}\n` +
    `📅 *Kembali Baru:* ${new Date(tglKembaliBaru).toLocaleString('id-ID')}\n\n` +
    `🔔 _Balas pesan ini dengan:_\n` +
    `✅ *1* = Approve\n` +
    `❌ *2* = Reject`;

  const result = await sendMessageToAdmin(message);

  if (result && result.key) {
    pendingAdminNotifs.set(result.key.id, {
      loanId: extension.id,
      type: 'extension',
    });
  }

  return result;
}

/**
 * Send loan approval/rejection status update to WhatsApp Admin Group (e.g. from Web Dashboard)
 */
export async function sendLoanStatusUpdateToAdminGroup(loan, status, adminName) {
  const isApproved = status === 'APPROVED' || status === 'ONGOING';
  const icon = isApproved ? '✅' : '❌';
  const statusLabel = isApproved ? 'DISETUJUI' : 'DITOLAK';

  let phone = loan.user?.noHp;
  if (!phone && loan.userId) {
    try {
      const u = await prisma.user.findUnique({
        where: { id: loan.userId },
        select: { noHp: true, whatsappJid: true },
      });
      if (u) {
        phone = u.noHp || (u.whatsappJid ? resolvePhoneNumber(u.whatsappJid) : null);
      }
    } catch (e) {
      // ignore
    }
  }

  const phoneDisplay = phone || '-';

  const message =
    `${icon} *PEMINJAMAN ${statusLabel}*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `📺 *Unit TV:* ${loan.asset?.namaTv || '-'}\n` +
    `👤 *Peminjam:* ${loan.user?.nama || '-'}\n` +
    `📱 *No. HP:* ${phoneDisplay}\n` +
    `🏢 *Departemen:* ${loan.user?.departemen || loan.departemen || '-'}\n` +
    `👮 *Diproses oleh:* ${adminName || 'Admin'}\n` +
    (loan.catatanAdmin ? `📝 *Catatan:* ${loan.catatanAdmin}\n` : '') +
    `\n_Status telah diperbarui di sistem._`;

  return sendMessageToAdmin(message);
}

/**
 * Send notification to borrower via WhatsApp (if whatsappJid is linked)
 */
export async function notifyBorrowerWA(userId, text) {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (user && user.whatsappJid) {
      return sendMessageToJid(user.whatsappJid, text);
    }
  } catch (err) {
    console.error('[WhatsApp] Error notifying borrower:', err.message);
  }
  return null;
}

// ============================================================
// Incoming Message Handler (Router)
// ============================================================

/**
 * Get text content from a message
 */
function getMessageText(msg) {
  return (
    msg.message?.conversation ||
    msg.message?.extendedTextMessage?.text ||
    ''
  ).trim();
}

/**
 * Check if message is from a group
 */
function isGroupMessage(msg) {
  return msg.key.remoteJid?.endsWith('@g.us');
}

/**
 * Get quoted message ID (when someone replies to a message)
 */
function getQuotedMessageId(msg) {
  return msg.message?.extendedTextMessage?.contextInfo?.stanzaId || null;
}

/**
 * Handle all incoming messages
 */
async function handleIncomingMessage(msg) {
  const jid = msg.key.remoteJid;
  const text = getMessageText(msg);
  const isContact = Boolean(msg.message?.contactMessage || msg.message?.contactsArrayMessage);

  if (!text && !isContact) return;

  // Handle group messages (admin approve/reject)
  if (isGroupMessage(msg)) {
    if (text) await handleGroupMessage(msg, jid, text);
    return;
  }

  // Handle private messages (user commands, contact card, wizard)
  const pushName = msg.pushName || '';

  if (isContact) {
    await handleContactCardMessage(msg, jid, pushName);
    return;
  }

  await handlePrivateMessage(msg, jid, text, pushName);
}

// ============================================================
// Group Message Handler (Admin Approve/Reject)
// ============================================================

async function handleGroupMessage(msg, groupJid, text) {
  const lowerText = text.toLowerCase().trim();

  // Command: groupinfo — set & show group JID for configuration
  if (lowerText === 'groupinfo' || lowerText === '/groupinfo' || lowerText === 'setadmin') {
    runtimeAdminGroupId = groupJid;
    try {
      const envPath = path.resolve('.env');
      if (fs.existsSync(envPath)) {
        let content = fs.readFileSync(envPath, 'utf8');
        if (content.includes('WHATSAPP_ADMIN_GROUP_ID=')) {
          content = content.replace(/WHATSAPP_ADMIN_GROUP_ID=.*/g, `WHATSAPP_ADMIN_GROUP_ID=${groupJid}`);
        } else {
          content += `\nWHATSAPP_ADMIN_GROUP_ID=${groupJid}\n`;
        }
        fs.writeFileSync(envPath, content, 'utf8');
      }
    } catch (e) {
      console.error('Failed to write .env:', e.message);
    }

    await sendMessageToJid(groupJid,
      `✅ *Grup Admin WhatsApp Berhasil Diaktifkan!* 📢\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `*Group JID:* \`${groupJid}\`\n\n` +
      `Grup ini telah terdaftar sebagai *Admin Group* untuk notifikasi peminjaman Smart TV.\n` +
      `Setiap pengajuan peminjaman akan otomatis masuk ke grup ini dan Admin cukup membalas pesan notifikasi dengan:\n` +
      `✅ *1* = ACC / Approve\n` +
      `❌ *2* = Tolak / Reject`
    );

    setTimeout(async () => {
      await resendPendingNotifications();
    }, 1500);

    return;
  }

  // Only process 1 or 2 commands
  const choice = text.trim();
  if (choice !== '1' && choice !== '2') return;

  const action = choice === '1' ? 'approve' : 'reject';

  // Strategy 1: Admin replied a specific notification message
  const quotedId = getQuotedMessageId(msg);
  if (quotedId) {
    const pending = pendingAdminNotifs.get(quotedId);
    if (pending) {
      console.log(`[WhatsApp] Admin ${action} via REPLY - loanId: ${pending.loanId}`);
      await processLoanAction(pending.loanId, action, groupJid, quotedId);
      return;
    }
  }

  // Strategy 2: Admin typed directly — find PENDING loan from DB
  console.log(`[WhatsApp] Admin typed "${choice}" directly — searching PENDING loans...`);
  try {
    const pendingLoans = await prisma.loan.findMany({
      where: { status: 'PENDING' },
      include: {
        asset: { select: { namaTv: true } },
        user: { select: { nama: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    if (pendingLoans.length === 0) {
      await sendMessageToJid(groupJid, `Tidak ada pengajuan peminjaman yang menunggu persetujuan.`);
      return;
    }

    if (pendingLoans.length === 1) {
      const loan = pendingLoans[0];
      console.log(`[WhatsApp] Auto-selected loan ${loan.id} for ${action}`);
      await processLoanAction(loan.id, action, groupJid, null);
      return;
    }

    // Multiple pending — ask admin to reply specific notification
    const listText = pendingLoans
      .slice(0, 5)
      .map((l, i) => `${i + 1}. *${l.user.nama}* - ${l.asset.namaTv}`)
      .join('\n');

    await sendMessageToJid(groupJid,
      `Ada *${pendingLoans.length} pengajuan* yang menunggu:\n\n${listText}\n\n` +
      `Silakan BALAS (reply) pesan notifikasi spesifik dengan *${choice}* untuk memilih salah satu.`
    );
  } catch (err) {
    console.error('[WhatsApp] Error finding pending loans:', err);
    await sendMessageToJid(groupJid, `Terjadi error saat mencari data. Silakan coba lagi.`);
  }
}


/**
 * Process approve or reject action for a specific loan
 */
async function processLoanAction(loanId, action, groupJid, quotedId) {
  try {
    const loan = await prisma.loan.findUnique({
      where: { id: loanId },
      include: {
        asset: { select: { namaTv: true, id: true } },
        user: { select: { id: true, nama: true, departemen: true, whatsappJid: true, noHp: true } },
        parentLoan: true,
      },
    });

    if (!loan) {
      await sendMessageToJid(groupJid, `Peminjaman tidak ditemukan.`);
      if (quotedId) pendingAdminNotifs.delete(quotedId);
      return;
    }

    if (loan.status !== 'PENDING') {
      await sendMessageToJid(groupJid, `Peminjaman sudah diproses sebelumnya (${loan.status}).`);
      if (quotedId) pendingAdminNotifs.delete(quotedId);
      return;
    }

    const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } });

    if (action === 'approve') {
      // Re-check conflict
      const conflict = await prisma.loan.findFirst({
        where: {
          assetId: loan.assetId,
          id: { notIn: [loanId, loan.parentLoanId].filter(Boolean) },
          status: { in: ['APPROVED', 'ONGOING'] },
          OR: [{ tglPinjam: { lte: loan.tglKembaliRencana }, tglKembaliRencana: { gte: loan.tglPinjam } }],
        },
      });

      if (conflict) {
        await sendMessageToJid(groupJid, `Tidak bisa approve - jadwal *${loan.asset.namaTv}* bentrok dengan peminjaman lain.`);
        return;
      }

      const now = new Date();
      const startsNow = new Date(loan.tglPinjam).getTime() <= now.getTime() + 15 * 60 * 1000;
      const newLoanStatus = startsNow ? 'ONGOING' : 'APPROVED';

      await prisma.loan.update({
        where: { id: loanId },
        data: { status: newLoanStatus, approvedBy: adminUser?.id || null, catatanAdmin: 'Disetujui via WhatsApp' },
      });

      if (startsNow) {
        await prisma.asset.update({
          where: { id: loan.assetId },
          data: { status: 'DIPINJAM' },
        });

        await prisma.handoverLog.create({
          data: { loanId, tipe: 'PENGAMBILAN', kondisi: 'Baik', catatan: 'Disetujui otomatis via WhatsApp' },
        });
      }

      await prisma.notification.create({
        data: {
          userId: loan.user.id,
          title: loan.isExtension ? 'Perpanjangan Disetujui' : startsNow ? 'Peminjaman Disetujui & Aktif' : 'Peminjaman Disetujui (Terjadwal)',
          message: `Peminjaman ${loan.asset.namaTv} Anda telah disetujui untuk ${new Date(loan.tglPinjam).toLocaleString('id-ID')}.`,
          type: 'approval',
          refId: loan.id,
        },
      });

      if (loan.user.whatsappJid) {
        console.log(`[WhatsApp] Sending approval to borrower: ${loan.user.whatsappJid}`);
        const statusInfo = startsNow
          ? `Unit *${loan.asset.namaTv}* siap digunakan sekarang.`
          : `Jadwal peminjaman *${loan.asset.namaTv}* telah disetujui (terjadwal).\nMulai: ${new Date(loan.tglPinjam).toLocaleString('id-ID')}`;
        await sendMessageToJid(
          loan.user.whatsappJid,
          `*Peminjaman Smart TV Disetujui!*\n\n${statusInfo}\nSampai: ${new Date(loan.tglKembaliRencana).toLocaleString('id-ID')}`
        );
      } else {
        console.log(`[WhatsApp] Borrower ${loan.user.nama} has no whatsappJid`);
      }

      await sendMessageToJid(groupJid,
        `✅ *PEMINJAMAN DISETUJUI (${startsNow ? 'AKTIF' : 'TERJADWAL'})*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
        `📺 *Unit TV:* ${loan.asset.namaTv}\n` +
        `👤 *Peminjam:* ${loan.user.nama}\n` +
        `📱 *No. HP:* ${loan.user.noHp || '-'}\n` +
        `🏢 *Departemen:* ${loan.user.departemen || '-'}\n` +
        `📅 *Mulai:* ${new Date(loan.tglPinjam).toLocaleString('id-ID')}\n` +
        `📅 *Sampai:* ${new Date(loan.tglKembaliRencana).toLocaleString('id-ID')}\n\n` +
        (startsNow
          ? `_Status peminjaman aktif & notifikasi telah dikirim ke peminjam._`
          : `_Jadwal disetujui. Unit tetap tersedia untuk hari/jam lain sampai jadwal mulai._`)
      );
    } else {
      await prisma.loan.update({
        where: { id: loanId },
        data: { status: 'REJECTED', approvedBy: adminUser?.id || null, catatanAdmin: 'Ditolak via WhatsApp' },
      });

      await prisma.notification.create({
        data: {
          userId: loan.user.id,
          title: 'Peminjaman Ditolak',
          message: `Peminjaman ${loan.asset.namaTv} Anda ditolak. Silakan hubungi admin.`,
          type: 'approval',
          refId: loan.id,
        },
      });

      if (loan.user.whatsappJid) {
        console.log(`[WhatsApp] Sending rejection to borrower: ${loan.user.whatsappJid}`);
        await sendMessageToJid(
          loan.user.whatsappJid,
          `*Peminjaman Ditolak*\n\nPengajuan peminjaman unit *${loan.asset.namaTv}* Anda ditolak oleh Admin.`
        );
      } else {
        console.log(`[WhatsApp] Borrower ${loan.user.nama} has no whatsappJid`);
      }

      await sendMessageToJid(groupJid,
        `❌ *PEMINJAMAN DITOLAK*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
        `📺 *Unit TV:* ${loan.asset.namaTv}\n` +
        `👤 *Peminjam:* ${loan.user.nama}\n` +
        `📱 *No. HP:* ${loan.user.noHp || '-'}\n` +
        `🏢 *Departemen:* ${loan.user.departemen || '-'}\n\n` +
        `_Notifikasi penolakan telah dikirim ke peminjam._`
      );
    }

    if (quotedId) pendingAdminNotifs.delete(quotedId);
  } catch (error) {
    console.error('[WhatsApp] processLoanAction error:', error);
    await sendMessageToJid(groupJid, `Terjadi error saat memproses. Silakan coba lagi.`);
  }
}


/**
 * Resolve actual phone number from WhatsApp JID or LID mapping
 */
function resolvePhoneNumber(jid) {
  if (!jid) return null;

  // Case 1: Standard WhatsApp JID: 628xxx@s.whatsapp.net
  if (jid.endsWith('@s.whatsapp.net')) {
    const raw = jid.replace('@s.whatsapp.net', '');
    return raw.replace(/[^0-9]/g, '');
  }

  // Case 2: Privacy LID: 183747810951250@lid
  if (jid.endsWith('@lid')) {
    const lid = jid.replace('@lid', '');
    const mappingFile = path.join('./wa-auth-state', `lid-mapping-${lid}_reverse.json`);
    try {
      if (fs.existsSync(mappingFile)) {
        const raw = JSON.parse(fs.readFileSync(mappingFile, 'utf8'));
        if (raw) return String(raw).replace(/[^0-9]/g, '');
      }
    } catch (e) {
      console.error('[WhatsApp] Error reading lid mapping:', e.message);
    }
  }

  return null;
}

/**
 * Extract phone number from vcard contact message
 */
function extractPhoneFromContactMessage(msg) {
  const contactMsg = msg.message?.contactMessage;
  if (contactMsg?.vcard) {
    const waidMatch = contactMsg.vcard.match(/waid=(\d+)/i);
    if (waidMatch && waidMatch[1]) return waidMatch[1];

    const telMatch = contactMsg.vcard.match(/TEL[^:]*:([+\d\s-]+)/i);
    if (telMatch && telMatch[1]) {
      return telMatch[1].replace(/[^0-9]/g, '');
    }
  }

  const arrayMsg = msg.message?.contactsArrayMessage?.contacts;
  if (arrayMsg && arrayMsg.length > 0 && arrayMsg[0].vcard) {
    const waidMatch = arrayMsg[0].vcard.match(/waid=(\d+)/i);
    if (waidMatch && waidMatch[1]) return waidMatch[1];
    const telMatch = arrayMsg[0].vcard.match(/TEL[^:]*:([+\d\s-]+)/i);
    if (telMatch && telMatch[1]) {
      return telMatch[1].replace(/[^0-9]/g, '');
    }
  }

  return null;
}

/**
 * Verify and automatically link user based on detected phone number
 */
async function verifyAndLinkUser(jid, phone, pushName) {
  if (!phone) return false;

  let phoneVariants = [phone];
  if (phone.startsWith('62')) {
    phoneVariants.push('0' + phone.slice(2));
  } else if (phone.startsWith('0')) {
    phoneVariants.push('62' + phone.slice(1));
  }

  let matchedUser = await prisma.user.findFirst({
    where: {
      OR: [
        { whatsappJid: jid },
        ...phoneVariants.map((p) => ({ noHp: { contains: p } })),
      ],
    },
  });

  if (matchedUser) {
    matchedUser = await prisma.user.update({
      where: { id: matchedUser.id },
      data: {
        whatsappJid: jid,
        noHp: matchedUser.noHp || `+${phone}`,
      },
    });

    await sendMessageToJid(jid,
      `🎉 *Pendaftaran Berhasil!*\n\n` +
      `Akun peminjam telah terdaftar:\n` +
      `👤 *Nama:* ${matchedUser.nama}\n` +
      `📱 *No HP:* ${matchedUser.noHp}\n\n` +
      `Sekarang Anda bisa langsung ketik *pinjam* untuk mengajukan peminjaman Smart TV! 📺`
    );
    return true;
  } else {
    const dummyPassword = await bcrypt.hash('whatsapp123', 10);
    const newUser = await prisma.user.create({
      data: {
        nama: pushName || 'Karyawan',
        departemen: 'Umum',
        noHp: `+${phone}`,
        email: `wa_${phone}@whatsapp.app`,
        passwordHash: dummyPassword,
        whatsappJid: jid,
        role: 'KARYAWAN',
      },
    });

    await sendMessageToJid(jid,
      `🎉 *Pendaftaran Berhasil!*\n\n` +
      `Akun peminjam telah terdaftar:\n` +
      `👤 *Nama:* ${newUser.nama}\n` +
      `📱 *No HP:* ${newUser.noHp}\n\n` +
      `Sekarang Anda bisa langsung ketik *pinjam* untuk mengajukan peminjaman Smart TV! 📺`
    );
    return true;
  }
}

/**
 * Handle incoming Contact Card (Bagikan Kontak via WhatsApp)
 */
async function handleContactCardMessage(msg, jid, pushName) {
  const phone = extractPhoneFromContactMessage(msg);
  if (!phone) {
    return sendMessageToJid(jid,
      `Nomor HP tidak terbaca dari kontak yang dikirim. Pastikan Anda mengirim kontak yang berisi nomor telepon.`
    );
  }

  return verifyAndLinkUser(jid, phone, pushName);
}

// Helper to extract clean phone number from JID
function getCleanPhone(jid) {
  return resolvePhoneNumber(jid) || '';
}

// ============================================================
// Private Message Handler (User Commands & Wizard)
// ============================================================

function findMatchingMenuItem(menus, lowerText) {
  const activeMenus = (menus || []).filter((m) => m.isActive);

  // Support replying with menu number (1, 2, 3...)
  if (/^\d+$/.test(lowerText)) {
    const idx = parseInt(lowerText, 10) - 1;
    if (idx >= 0 && idx < activeMenus.length) {
      return activeMenus[idx];
    }
  }

  for (const item of activeMenus) {
    const kw = item.keyword.toLowerCase().trim();
    const aliasList = (item.aliases || '')
      .split(',')
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean);
    const allTriggers = [kw, ...aliasList];

    if (allTriggers.includes(lowerText)) {
      return item;
    }

    if (['BUILTIN_LOGIN', 'BUILTIN_DAFTAR'].includes(item.actionType)) {
      if (allTriggers.some((t) => lowerText.startsWith(`${t} `))) {
        return item;
      }
    }
  }
  return null;
}

async function findUserByJidOrPhone(jid) {
  const phone = resolvePhoneNumber(jid);
  const phoneVariants = phone ? [phone] : [];
  if (phone && phone.startsWith('62')) phoneVariants.push('0' + phone.slice(2));
  else if (phone && phone.startsWith('0')) phoneVariants.push('62' + phone.slice(1));

  return prisma.user.findFirst({
    where: {
      OR: [
        { whatsappJid: jid },
        ...(phoneVariants.length > 0 ? phoneVariants.map((p) => ({ noHp: { contains: p } })) : []),
      ],
    },
  });
}

async function sendLoginRequiredPrompt(jid) {
  const existingUser = await findUserByJidOrPhone(jid);
  if (existingUser) {
    return sendMessageToJid(
      jid,
      `Halo *${existingUser.nama}*!\n`+
        `Untuk keamanan, silakan login terlebih dahulu.\n\n`+
        `*1.* *login* — Masuk ke akun Anda\n`+
        `*2.* *daftar* — Buat / perbarui akun\n\n`+
        `_Balas angka *1* atau ketik *login* untuk masuk._`
    );
  }

  return sendMessageToJid(
    jid,
    `*Selamat Datang di Bot Peminjaman Smart TV*\n`+
      `━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`+
      `Silakan login atau daftar dulu sebelum menggunakan menu:\n\n`+
      `*1.* *login* — Sudah punya akun\n`+
      `*2.* *daftar* — Buat akun baru (cukup Nama & Password)\n\n`+
      `_Balas dengan angka *1* atau *2*._`
  );
}

async function handlePrivateMessage(msg, jid, text, pushName = '') {
  const lowerText = text.toLowerCase().trim();
  const { settings, menus } = await getChatbotConfig();

  // Command: batal (always allowed)
  if (['batal', '/batal', 'cancel', '/cancel'].includes(lowerText)) {
    waUserStates.delete(jid);
    return sendMessageToJid(jid, `Tindakan telah dibatalkan. Ketik *menu* untuk melihat daftar perintah.`);
  }

  // Check wizard / auth input state first
  const state = waUserStates.get(jid);
  if (state) {
    if (state.step === 'LOGIN_IDENTIFIER' || state.step === 'LOGIN_PASSWORD') {
      return handleLoginInput(jid, text, state, settings, menus);
    }
    if (state.step === 'REGISTRATION_NAME' || state.step === 'REGISTRATION_PASSWORD') {
      return handleRegistrationInput(jid, text, state, settings, menus);
    }
    return handleWizardInput(jid, text, state, settings);
  }

  // Check active session
  const session = await getActiveSession(jid);
  if (session) {
    await touchSession(jid, settings.sessionTimeoutMinutes);
  }

  // Command: menu / help / halo / start
  if (['menu', 'help', 'halo', 'hai', 'hi', 'start', '/start', '/help', '/menu'].includes(lowerText)) {
    if (settings.requireLogin && !session) {
      return sendLoginRequiredPrompt(jid);
    }
    return handleMenuCommand(jid, settings, menus, session?.user);
  }

  // Quick shortcut when user is not logged in: 1 = login, 2 = daftar
  if (settings.requireLogin && !session) {
    if (lowerText === '1') {
      return handleLoginCommand(jid, 'login', settings, menus);
    }
    if (lowerText === '2') {
      return handleRegisterCommand(jid, 'daftar', pushName, settings, menus);
    }
  }

  // Match dynamic menu item
  const matchedMenu = findMatchingMenuItem(menus, lowerText);
  if (matchedMenu) {
    if (settings.requireLogin && matchedMenu.requiresAuth && !session) {
      return sendLoginRequiredPrompt(jid);
    }

    switch (matchedMenu.actionType) {
      case 'BUILTIN_LOGIN':
        return handleLoginCommand(jid, text, settings, menus);
      case 'BUILTIN_LOGOUT':
        return handleLogoutCommand(jid);
      case 'BUILTIN_DAFTAR':
        return handleRegisterCommand(jid, text, pushName, settings, menus);
      case 'BUILTIN_TV':
        return handleTvCommand(jid);
      case 'BUILTIN_PINJAM':
        return handlePinjamCommand(jid, session?.user);
      case 'BUILTIN_STATUS':
        return handleStatusCommand(jid, session?.user);
      case 'BUILTIN_BATAL':
        waUserStates.delete(jid);
        return sendMessageToJid(jid, `Tindakan telah dibatalkan. Ketik *menu* untuk melihat daftar perintah.`);
      case 'CUSTOM_TEXT':
      default: {
        const rendered = await renderChatbotVariables(
          matchedMenu.responseText || 'Menu belum memiliki isi balasan.'
        );
        return sendMessageToJid(jid, rendered);
      }
    }
  }

  // Fallback for login / daftar / logout even if disabled from menu list
  if (lowerText === 'login' || lowerText.startsWith('login ')) {
    return handleLoginCommand(jid, text, settings, menus);
  }
  if (['logout', '/logout', 'keluar'].includes(lowerText)) {
    return handleLogoutCommand(jid);
  }
  if (lowerText.startsWith('daftar') || lowerText.startsWith('register') || lowerText.startsWith('/daftar')) {
    return handleRegisterCommand(jid, text, pushName, settings, menus);
  }

  if (settings.requireLogin && !session) {
    return sendLoginRequiredPrompt(jid);
  }

  // Default response
  return sendMessageToJid(
    jid,
    settings.unknownCommandText ||
      `Perintah tidak dikenal.\n\nKetik *menu* untuk melihat daftar perintah yang tersedia.`
  );
}

// ============================================================
// Command Handlers
// ============================================================

async function handleMenuCommand(jid, settings, menus, user = null) {
  const activeMenus = (menus || []).filter((m) => m.isActive);
  let menu = `${settings.botTitle}\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;

  if (user) {
    menu += `Login sebagai: *${user.nama}*\n\n`;
  }

  if (settings.welcomeText) {
    const renderedWelcome = await renderChatbotVariables(settings.welcomeText);
    menu += `${renderedWelcome}\n\n`;
  }

  menu += `*Pilih Menu (balas angka atau kata kunci):*\n\n`;
  activeMenus.forEach((item, idx) => {
    menu += `*${idx + 1}.* ${item.emoji || '▶'} *${item.keyword}* — ${item.label}\n`;
  });

  if (settings.footerText) {
    const renderedFooter = await renderChatbotVariables(settings.footerText);
    menu += `\n${renderedFooter}`;
  }

  return sendMessageToJid(jid, menu);
}

async function handleLoginCommand(jid, text, settings, menus) {
  const parts = text.trim().split(/\s+/);
  // Support one-liner: login email/noHp password
  if (parts.length >= 3) {
    const identifier = parts[1];
    const password = parts.slice(2).join(' ');
    const user = await findUserByIdentifier(identifier);
    if (!user) {
      return sendMessageToJid(
        jid,
        `Akun dengan Email/No. HP *${identifier}* tidak ditemukan.\nKetik *daftar* untuk membuat akun baru.`
      );
    }
    if (user.isBlacklisted) {
      return sendMessageToJid(jid, `Akun Anda sedang diblokir: ${user.blacklistReason || 'Hubungi Admin'}`);
    }
    const isValid = await bcrypt.compare(password, user.passwordHash);
    if (!isValid) {
      return sendMessageToJid(jid, `Password salah. Silakan coba lagi dengan mengetik *login*.`);
    }
    await prisma.user.update({
      where: { id: user.id },
      data: { whatsappJid: jid },
    });
    await createOrRefreshSession(jid, user.id, settings.sessionTimeoutMinutes);
    await sendMessageToJid(
      jid,
      `*Login Berhasil!*\nSelamat datang kembali, *${user.nama}*!\nSesi aktif selama *${settings.sessionTimeoutMinutes} menit*.`
    );
    return handleMenuCommand(jid, settings, menus, user);
  }

  // Auto-detect user by WhatsApp JID or phone number so they don't have to type email/HP
  const detectedUser = await findUserByJidOrPhone(jid);
  if (detectedUser && !detectedUser.isBlacklisted) {
    waUserStates.set(jid, {
      step: 'LOGIN_PASSWORD',
      userId: detectedUser.id,
      userName: detectedUser.nama,
    });
    return sendMessageToJid(
      jid,
      `*Login Akun Peminjam*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n`+
        `Akun terdeteksi: *${detectedUser.nama}*\n\n`+
        `Silakan masukkan *Password* Anda:\n\n`+
        `_(Ketik *ganti* jika ingin login dengan akun lain, atau *batal* untuk membatalkan)_`
    );
  }

  waUserStates.set(jid, { step: 'LOGIN_IDENTIFIER' });
  return sendMessageToJid(
    jid,
    `*Login Akun Peminjam*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n`+
      `Silakan masukkan *Email* atau *No. HP* Anda yang terdaftar:\n\n`+
      `_Ketik *batal* untuk membatalkan._`
  );
}

async function findUserByIdentifier(identifier) {
  const trimmed = identifier.trim();
  const digits = trimmed.replace(/\D/g, '');
  const phoneVariants = [];
  if (digits.length >= 8) {
    phoneVariants.push(digits);
    if (digits.startsWith('62')) phoneVariants.push('0' + digits.slice(2));
    else if (digits.startsWith('0')) phoneVariants.push('62' + digits.slice(1));
  }

  return prisma.user.findFirst({
    where: {
      OR: [
        { email: { equals: trimmed, mode: 'insensitive' } },
        ...phoneVariants.map((p) => ({ noHp: { contains: p } })),
      ],
    },
  });
}

async function handleLoginInput(jid, text, state, settings, menus) {
  const input = text.trim();

  if (state.step === 'LOGIN_IDENTIFIER') {
    const user = await findUserByIdentifier(input);
    if (!user) {
      return sendMessageToJid(
        jid,
        `Akun *${input}* tidak ditemukan.\n\nSilakan masukkan kembali *Email* atau *No. HP* yang benar, atau ketik *batal* lalu *daftar* untuk membuat akun baru.`
      );
    }
    if (user.isBlacklisted) {
      waUserStates.delete(jid);
      return sendMessageToJid(jid, `Akun Anda sedang diblokir: ${user.blacklistReason || 'Hubungi Admin'}`);
    }

    waUserStates.set(jid, {
      step: 'LOGIN_PASSWORD',
      userId: user.id,
      userName: user.nama,
    });
    return sendMessageToJid(
      jid,
      `Akun ditemukan: *${user.nama}*\n\nSilakan masukkan *Password* Anda:`
    );
  }

  if (state.step === 'LOGIN_PASSWORD') {
    if (input.toLowerCase() === 'ganti') {
      waUserStates.set(jid, { step: 'LOGIN_IDENTIFIER' });
      return sendMessageToJid(
        jid,
        `Silakan masukkan *Email* atau *No. HP* akun yang ingin digunakan:`
      );
    }

    const user = await prisma.user.findUnique({ where: { id: state.userId } });
    if (!user) {
      waUserStates.delete(jid);
      return sendMessageToJid(jid, `Terjadi kesalahan. Ketik *login* untuk mencoba lagi.`);
    }

    const isValid = await bcrypt.compare(input, user.passwordHash);
    if (!isValid) {
      return sendMessageToJid(
        jid,
        `Password salah. Silakan masukkan *Password* yang benar atau ketik *batal*.`
      );
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { whatsappJid: jid },
    });

    await createOrRefreshSession(jid, user.id, settings.sessionTimeoutMinutes);
    waUserStates.delete(jid);

    await sendMessageToJid(
      jid,
      `*Login Berhasil!*\nSelamat datang, *${user.nama}*!\nSesi aktif selama *${settings.sessionTimeoutMinutes} menit*.`
    );
    return handleMenuCommand(jid, settings, menus, user);
  }
}

async function handleLogoutCommand(jid) {
  waUserStates.delete(jid);
  await deleteSession(jid);
  return sendMessageToJid(
    jid,
    `*Logout Berhasil*\n\nSesi Anda telah diakhiri. Ketik *login* jika ingin masuk kembali.`
  );
}

async function handleRegisterCommand(jid, text, pushName, settings, menus) {
  const payload = text.replace(/^(daftar|register|\/daftar|\/register)/i, '').trim();
  if (payload) {
    waUserStates.set(jid, { step: 'REGISTRATION_PASSWORD', nama: payload, pushName });
    return sendMessageToJid(
      jid,
      `*Pendaftaran Peminjam Smart TV*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n`+
        `Nama: *${payload}*\n\n`+
        `Sekarang buat *Password* untuk login akun Anda (minimal 4 karakter):`
    );
  }

  waUserStates.set(jid, { step: 'REGISTRATION_NAME', pushName });

  return sendMessageToJid(
    jid,
    `*Pendaftaran Peminjam Smart TV*\n`+
      `━━━━━━━━━━━━━━━━━━━━━━━━━\n`+
      `Silakan balas pesan ini dengan *Nama Lengkap* Anda:\n\n`+
      `_Contoh:_ *Bayu Sukra*`
  );
}

async function handleRegistrationInput(jid, text, state, settings, menus) {
  const input = text.trim();

  if (state.step === 'REGISTRATION_NAME') {
    if (!input || input.length < 2) {
      return sendMessageToJid(jid, `Silakan ketik Nama Lengkap Anda (minimal 2 karakter).`);
    }
    waUserStates.set(jid, { step: 'REGISTRATION_PASSWORD', nama: input, pushName: state.pushName });
    return sendMessageToJid(
      jid,
      `Nama: *${input}*\n\nSilakan buat *Password* untuk akun Anda (minimal 4 karakter):`
    );
  }

  if (state.step === 'REGISTRATION_PASSWORD') {
    if (!input || input.length < 4) {
      return sendMessageToJid(jid, `Password minimal 4 karakter. Silakan ketik ulang password Anda:`);
    }

    const nama = state.nama;
    const passwordHash = await bcrypt.hash(input, 10);
    const phone = resolvePhoneNumber(jid);

    let phoneVariants = phone ? [phone] : [];
    if (phone && phone.startsWith('62')) {
      phoneVariants.push('0' + phone.slice(2));
    } else if (phone && phone.startsWith('0')) {
      phoneVariants.push('62' + phone.slice(1));
    }

    let user = await prisma.user.findFirst({
      where: {
        OR: [
          { whatsappJid: jid },
          ...(phoneVariants.length > 0 ? phoneVariants.map((p) => ({ noHp: { contains: p } })) : []),
        ],
      },
    });

    if (user) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          nama,
          passwordHash,
          whatsappJid: jid,
          noHp: user.noHp || (phone ? `+${phone}`: null),
        },
      });
    } else {
      const uniqueEmail = phone
        ? `wa_${phone}@whatsapp.app`
        : `wa_${Date.now()}@whatsapp.app`;

      user = await prisma.user.create({
        data: {
          nama,
          departemen: 'Umum',
          noHp: phone ? `+${phone}`: null,
          email: uniqueEmail,
          passwordHash,
          whatsappJid: jid,
          role: 'KARYAWAN',
        },
      });
    }

    waUserStates.delete(jid);
    await createOrRefreshSession(jid, user.id, settings.sessionTimeoutMinutes);

    await sendMessageToJid(
      jid,
      `*Pendaftaran Berhasil & Login Otomatis!*\n\n`+
        `Akun peminjam telah terdaftar:\n`+
        `*Nama:* ${user.nama}\n`+
        `*No HP:* ${user.noHp || '-'}\n\n`+
        `Sesi Anda aktif selama *${settings.sessionTimeoutMinutes} menit*.`
    );
    return handleMenuCommand(jid, settings, menus, user);
  }
}


async function handleTvCommand(jid) {
  const [assets, facts] = await Promise.all([
    prisma.asset.findMany({ orderBy: { namaTv: 'asc' } }),
    getLiveDashboardFacts(),
  ]);

  if (assets.length === 0) {
    return sendMessageToJid(jid, `*Daftar Smart TV*\n\nSaat ini belum ada unit Smart TV di sistem.`);
  }

  let tvMsg =
    `*Daftar Smart TV & Data Fakta Dashboard*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n`+
    `*Ringkasan Real-Time:*\n`+
    `• Total Unit: *${facts.totalTv}* |  Tersedia: *${facts.tvTersedia}* |  Dipinjam: *${facts.tvDipinjam}*\n`+
    `•  Maintenance/Rusak: *${facts.tvMaintenance}* | ⏳ Pending: *${facts.pendingCount}*\n\n`;

  for (let idx = 0; idx < assets.length; idx++) {
    const tv = assets[idx];
    const activeBorrower = facts.activeLoans.find((l) => l.assetId === tv.id && ['ONGOING', 'OVERDUE'].includes(l.status));
    const scheduleInfo = await getAssetScheduleText(tv.id);
    const statusIcon =
      tv.status === 'TERSEDIA' ? '' :
      tv.status === 'DIPINJAM' ? '' :
      tv.status === 'MAINTENANCE' ? '' : '';

    tvMsg +=
      `*${idx + 1}. ${tv.namaTv}* (${tv.ukuran}, ${tv.merk})\n`+
      `Lokasi: ${tv.lokasi} | Status: ${statusIcon} *${tv.status}*\n`;

    if (activeBorrower) {
      const sampai = new Date(activeBorrower.tglKembaliRencana).toLocaleString('id-ID', {
        day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
      });
      tvMsg += `Sedang dipinjam: *${activeBorrower.user.nama}* (${activeBorrower.user.departemen || '-'}) s/d ${sampai}\n`;
    }
    tvMsg += `${scheduleInfo}\n\n`;
  }

  tvMsg += `_Ketik *pinjam* untuk mengajukan peminjaman._`;

  return sendMessageToJid(jid, tvMsg);
}

async function handleStatusCommand(jid, sessionUser = null) {
  const user = sessionUser || (await prisma.user.findFirst({
    where: { whatsappJid: jid },
  }));

  if (!user) {
    return sendMessageToJid(jid,
      `Akun WhatsApp Anda belum login atau terdaftar.\nKetik *login* atau *daftar* terlebih dahulu.`
    );
  }

  const activeLoans = await prisma.loan.findMany({
    where: {
      userId: user.id,
      status: { in: ['PENDING', 'APPROVED', 'ONGOING'] },
    },
    include: { asset: true },
    orderBy: { createdAt: 'desc' },
  });

  if (activeLoans.length === 0) {
    return sendMessageToJid(jid,
      `*Status Peminjaman ${user.nama}*\n\nAnda tidak memiliki peminjaman aktif saat ini.`
    );
  }

  let statusMsg = `*Status Peminjaman ${user.nama}* (${activeLoans.length} Aktif):\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;
  activeLoans.forEach((loan, idx) => {
    const statusBadge =
      loan.status === 'ONGOING' ? ' AKTIF' :
      loan.status === 'APPROVED' ? ' DISETUJUI' : '⏳ PENDING';
    statusMsg +=
      `*${idx + 1}. ${loan.asset.namaTv}* [${statusBadge}]\n`+
      `Keperluan: ${loan.keperluan}\n`+
      `Mulai: ${new Date(loan.tglPinjam).toLocaleString('id-ID')}\n`+
      `Sampai: ${new Date(loan.tglKembaliRencana).toLocaleString('id-ID')}\n\n`;
  });

  return sendMessageToJid(jid, statusMsg);
}

async function handlePinjamCommand(jid, sessionUser = null) {
  const user = sessionUser || (await prisma.user.findFirst({
    where: { whatsappJid: jid },
  }));

  if (!user) {
    return sendMessageToJid(jid,
      `*Akun Belum Login / Terdaftar*\n\nKetik *login* atau *daftar* terlebih dahulu.`
    );
  }

  const facts = await getLiveDashboardFacts();
  const bookableAssets = facts.bookableAssets || facts.availableAssets;

  if (bookableAssets.length === 0) {
    return sendMessageToJid(
      jid,
      `Maaf, saat ini seluruh unit Smart TV (${facts.totalTv} unit) sedang dalam maintenance atau rusak.`
    );
  }

  let tvList = `*Form Peminjaman Smart TV (Step 1/5)*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n`;
  tvList += `Unit dapat dipinjam selama jadwal hari/jam yang dipilih tidak bentrok.\n\nPilih unit Smart TV:\n\n`;
  bookableAssets.forEach((tv, idx) => {
    const statusLabel = tv.status === 'DIPINJAM' ? 'Sedang dipakai hari ini (bisa booking hari/jam lain)' : 'Tersedia';
    tvList += `*${idx + 1}.* ${tv.namaTv} (${tv.lokasi}) — _${statusLabel}_\n`;
  });
  tvList += `\n_Balas dengan *angka* untuk memilih:_`;

  waUserStates.set(jid, {
    step: 'SELECT_TV',
    userId: user.id,
    assets: bookableAssets.map((a) => ({ id: a.id, name: a.namaTv, lokasi: a.lokasi })),
  });

  return sendMessageToJid(jid, tvList);
}

// ============================================================
// Wizard State Machine
// ============================================================

async function handleWizardInput(jid, text, state, settings) {
  const input = text.trim();

  switch (state.step) {
    case 'SELECT_TV':
      return handleSelectTv(jid, input, state, settings);
    case 'SELECT_DATE':
      return handleSelectDate(jid, input, state, settings);
    case 'SELECT_TIME':
      return handleSelectTime(jid, input, state, settings);
    case 'SELECT_DURATION':
      return handleSelectDuration(jid, input, state, settings);
    case 'SELECT_PURPOSE':
      return handleSelectPurpose(jid, input, state, settings);
    default:
      waUserStates.delete(jid);
      return sendMessageToJid(jid, `Session tidak valid. Ketik *pinjam* untuk mulai ulang.`);
  }
}

const DEFAULT_DATE_OPTIONS = [
  { offsetDays: 0, label: 'Hari Ini' },
  { offsetDays: 1, label: 'Besok' },
  { offsetDays: 2, label: 'Lusa (2 Hari Lagi)' },
];
const DEFAULT_TIME_SLOTS = ['08:00', '09:00', '10:00', '13:00', '14:00', '15:00'];
const DEFAULT_DURATION_OPTIONS = [
  { hours: 1, label: '1 Jam' },
  { hours: 2, label: '2 Jam' },
  { hours: 4, label: '4 Jam (Setengah Hari)' },
  { hours: 8, label: '8 Jam (Seharian Kerja)' },
];

async function handleSelectTv(jid, input, state, settings) {
  const idx = parseInt(input, 10) - 1;
  if (isNaN(idx) || idx < 0 || idx >= state.assets.length) {
    return sendMessageToJid(jid,
      `Pilihan tidak valid. Balas dengan angka *1* sampai *${state.assets.length}*`
    );
  }

  const selected = state.assets[idx];
  const scheduleInfo = await getAssetScheduleText(selected.id);
  const dateOptions =
    Array.isArray(settings?.dateOptions) && settings.dateOptions.length > 0
      ? settings.dateOptions
      : DEFAULT_DATE_OPTIONS;

  waUserStates.set(jid, {
    ...state,
    step: 'SELECT_DATE',
    assetId: selected.id,
    assetName: selected.name,
  });

  let msg =
    `Unit: *${selected.name}* (${selected.lokasi})\n${scheduleInfo}\n\n`+
    `*Form Peminjaman Smart TV (Step 2/5)*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\nPilih tanggal mulai:\n\n`;

  dateOptions.forEach((d, i) => {
    msg += `*${i + 1}.* ${d.label}\n`;
  });
  msg += `\n_Balas angka atau ketik tanggal bebas (misal: 14 November atau 14/11/2026):_`;

  return sendMessageToJid(jid, msg);
}

const MONTH_MAP = {
  januari: 0, jan: 0,
  februari: 1, feb: 1, pebruari: 1,
  maret: 2, mar: 2,
  april: 3, apr: 3,
  mei: 4, may: 4,
  juni: 5, jun: 5,
  juli: 6, jul: 6,
  agustus: 7, agu: 7, ags: 7, aug: 7,
  september: 8, sep: 8, sept: 8,
  oktober: 9, okt: 9, oct: 9,
  november: 10, nov: 10, nopember: 10,
  desember: 11, des: 11, dec: 11,
};

function parseCustomDateInput(input) {
  const clean = input.trim().toLowerCase();
  const now = new Date();
  let day, month, year = now.getFullYear();

  // Format: YYYY-MM-DD
  let m = clean.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) {
    year = parseInt(m[1], 10);
    month = parseInt(m[2], 10) - 1;
    day = parseInt(m[3], 10);
  } else {
    // Format: DD/MM or DD-MM or DD/MM/YYYY or DD-MM-YYYY
    m = clean.match(/^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?$/);
    if (m) {
      day = parseInt(m[1], 10);
      month = parseInt(m[2], 10) - 1;
      if (m[3]) {
        year = parseInt(m[3], 10);
        if (year < 100) year += 2000;
      }
    } else {
      // Format: "14 november" or "14 november 2026" or "tgl 14 november"
      const stripped = clean.replace(/^(tanggal|tgl)\s+/, '');
      m = stripped.match(/^(\d{1,2})\s+([a-z]+)(?:\s+(\d{2,4}))?$/);
      if (m && MONTH_MAP[m[2]] !== undefined) {
        day = parseInt(m[1], 10);
        month = MONTH_MAP[m[2]];
        if (m[3]) {
          year = parseInt(m[3], 10);
          if (year < 100) year += 2000;
        }
      }
    }
  }

  if (day === undefined || month === undefined || month < 0 || month > 11 || day < 1 || day > 31) {
    return null;
  }

  const parsed = new Date(year, month, day, 0, 0, 0, 0);
  if (parsed.getFullYear() !== year || parsed.getMonth() !== month || parsed.getDate() !== day) {
    return null;
  }

  const label = parsed.toLocaleDateString('id-ID', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  return { date: parsed, label };
}

function parseCustomDurationInput(input, durationOptions) {
  const clean = input.trim().toLowerCase().replace(',', '.');

  if (/^\d+$/.test(clean)) {
    const num = parseInt(clean, 10);
    if (num >= 1 && num <= durationOptions.length) {
      const opt = durationOptions[num - 1];
      return { hours: Number(opt.hours) || 1, label: opt.label };
    }
    if (num > durationOptions.length && num <= 720) {
      return { hours: num, label: `${num} Jam` };
    }
    return null;
  }

  let m = clean.match(/^(\d+(?:\.\d+)?)\s*(jam|j)$/);
  if (m) {
    const hours = parseFloat(m[1]);
    if (hours > 0 && hours <= 720) {
      return { hours, label: `${hours} Jam` };
    }
  }

  m = clean.match(/^(\d+(?:\.\d+)?)\s*(hari|hr|h)$/);
  if (m) {
    const days = parseFloat(m[1]);
    if (days > 0 && days <= 30) {
      return { hours: days * 24, label: `${days} Hari (${days * 24} Jam)` };
    }
  }

  m = clean.match(/^(\d+)\s*(menit|mnt|m)$/);
  if (m) {
    const mins = parseInt(m[1], 10);
    if (mins >= 15 && mins <= 1440) {
      return { hours: mins / 60, label: `${mins} Menit` };
    }
  }

  return null;
}

async function handleSelectDate(jid, input, state, settings) {
  const dateOptions =
    Array.isArray(settings?.dateOptions) && settings.dateOptions.length > 0
      ? settings.dateOptions
      : DEFAULT_DATE_OPTIONS;

  let offsetDays = 0;
  let customDateISO = null;
  let dateLabel = '';

  if (/^\d+$/.test(input)) {
    const idx = parseInt(input, 10) - 1;
    if (idx < 0 || idx >= dateOptions.length) {
      return sendMessageToJid(
        jid,
        `Pilihan tidak valid. Balas angka *1-${dateOptions.length}* atau ketik tanggal (misal: *14 November* atau *14/11/2026*).`
      );
    }
    const chosenDate = dateOptions[idx];
    offsetDays = Number(chosenDate.offsetDays) || 0;
    dateLabel = chosenDate.label;
  } else {
    const parsedCustom = parseCustomDateInput(input);
    if (!parsedCustom) {
      return sendMessageToJid(
        jid,
        `Format tanggal tidak valid. Balas angka *1-${dateOptions.length}* atau ketik tanggal (misal: *14 November* atau *14/11/2026*).`
      );
    }
    customDateISO = parsedCustom.date.toISOString();
    dateLabel = parsedCustom.label;
  }

  const timeSlots =
    Array.isArray(settings?.timeSlots) && settings.timeSlots.length > 0
      ? settings.timeSlots
      : DEFAULT_TIME_SLOTS;

  waUserStates.set(jid, {
    ...state,
    step: 'SELECT_TIME',
    offsetDays,
    customDateISO,
    dateLabel,
  });

  let msg =
    `*Form Peminjaman Smart TV (Step 3/5)*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`+
    `Unit: *${state.assetName}*\nTanggal: *${dateLabel}*\n\n`+
    `Pilih Jam Mulai:\n\n`;

  timeSlots.forEach((slot, i) => {
    msg += `*${i + 1}.* ${slot}\n`;
  });
  msg += `\n_Atau ketik jam bebas (misal: 14:30 atau 14.30):_`;

  return sendMessageToJid(jid, msg);
}

async function handleSelectTime(jid, input, state, settings) {
  const timeSlots =
    Array.isArray(settings?.timeSlots) && settings.timeSlots.length > 0
      ? settings.timeSlots
      : DEFAULT_TIME_SLOTS;
  let startHour, startMin = 0;

  const idx = parseInt(input, 10);
  if (/^\d+$/.test(input) && idx >= 1 && idx <= timeSlots.length) {
    const [h, m] = timeSlots[idx - 1].split(':');
    startHour = parseInt(h, 10);
    startMin = parseInt(m, 10) || 0;
  } else if (/^\d{1,2}[:.]\d{2}$/.test(input.trim())) {
    const parts = input.trim().split(/[:.]/);
    startHour = parseInt(parts[0], 10);
    startMin = parseInt(parts[1], 10) || 0;
    if (isNaN(startHour) || startHour < 0 || startHour > 23 || startMin < 0 || startMin > 59) {
      return sendMessageToJid(jid, `Format jam tidak valid. Gunakan format HH:MM (misal: 14:30)`);
    }
  } else {
    return sendMessageToJid(jid, `Pilihan tidak valid. Balas angka *1-${timeSlots.length}* atau ketik jam bebas (misal: 14:30)`);
  }

  const timeFormatted = `${String(startHour).padStart(2, '0')}:${String(startMin).padStart(2, '0')}`;
  const dateLabel = state.dateLabel || 'Hari Ini';
  const durationOptions =
    Array.isArray(settings?.durationOptions) && settings.durationOptions.length > 0
      ? settings.durationOptions
      : DEFAULT_DURATION_OPTIONS;

  waUserStates.set(jid, {
    ...state,
    step: 'SELECT_DURATION',
    startHour,
    startMin,
  });

  let msg =
    `*Form Peminjaman Smart TV (Step 4/5)*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`+
    `Unit: *${state.assetName}*\nMulai: *${dateLabel} jam ${timeFormatted}*\n\n`+
    `Pilih durasi peminjaman:\n\n`;

  durationOptions.forEach((d, i) => {
    msg += `*${i + 1}.* ${d.label}\n`;
  });
  msg += `\n_Balas angka atau ketik durasi bebas (misal: 3 jam atau 2 hari):_`;

  return sendMessageToJid(jid, msg);
}

async function handleSelectDuration(jid, input, state, settings) {
  const durationOptions =
    Array.isArray(settings?.durationOptions) && settings.durationOptions.length > 0
      ? settings.durationOptions
      : DEFAULT_DURATION_OPTIONS;

  const chosenDuration = parseCustomDurationInput(input, durationOptions);
  if (!chosenDuration) {
    return sendMessageToJid(
      jid,
      `Pilihan tidak valid. Balas angka *1-${durationOptions.length}* atau ketik durasi (misal: *3 jam* atau *2 hari*).`
    );
  }

  const durationHours = chosenDuration.hours;
  const timeFormatted = `${String(state.startHour).padStart(2, '0')}:${String(state.startMin).padStart(2, '0')}`;
  const dateLabel = state.dateLabel || 'Hari Ini';
  const purposesList = Array.isArray(settings?.purposes) && settings.purposes.length > 0 ? settings.purposes : PURPOSES;

  waUserStates.set(jid, {
    ...state,
    step: 'SELECT_PURPOSE',
    durationHours,
    durationLabel: chosenDuration.label,
  });

  let purposeMsg =
    `*Form Peminjaman Smart TV (Step 5/5)*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`+
    `Unit: *${state.assetName}*\nMulai: *${dateLabel} jam ${timeFormatted}*\nDurasi: *${chosenDuration.label}*\n\n`+
    `Pilih keperluan:\n\n`;

  purposesList.forEach((p, i) => {
    purposeMsg += `*${i + 1}.* ${p}\n`;
  });

  purposeMsg += `\n_Atau ketik keperluan khusus:_`;

  return sendMessageToJid(jid, purposeMsg);
}

async function handleSelectPurpose(jid, input, state, settings) {
  const purposesList = Array.isArray(settings?.purposes) && settings.purposes.length > 0 ? settings.purposes : PURPOSES;
  let keperluan;
  const idx = parseInt(input, 10) - 1;
  if (!isNaN(idx) && idx >= 0 && idx < purposesList.length) {
    keperluan = purposesList[idx];
  } else {
    keperluan = input; // Custom purpose
  }

  // Find user
  const user = state.userId
    ? await prisma.user.findUnique({ where: { id: state.userId } })
    : await prisma.user.findFirst({ where: { whatsappJid: jid } });

  if (!user) {
    waUserStates.delete(jid);
    return sendMessageToJid(jid, `Akun tidak ditemukan. Ketik *login* atau *daftar* untuk masuk.`);
  }

  // Calculate dates
  let tglPinjam = state.customDateISO ? new Date(state.customDateISO) : new Date();
  if (!state.customDateISO) {
    const offsetDays = state.offsetDays !== undefined
      ? Number(state.offsetDays) || 0
      : state.dateType === 'tomorrow' ? 1 : state.dateType === 'aftertomorrow' ? 2 : 0;
    if (offsetDays > 0) {
      tglPinjam.setDate(tglPinjam.getDate() + offsetDays);
    }
  }
  tglPinjam.setHours(state.startHour || 9, state.startMin || 0, 0, 0);

  const tglKembaliRencana = new Date(tglPinjam.getTime() + (state.durationHours || 2) * 3600000);

  waUserStates.delete(jid);

  return processWALoanCreation(jid, user, state.assetId, state.durationHours || 2, keperluan, tglPinjam, tglKembaliRencana);
}

// ============================================================
// Loan Creation from WhatsApp
// ============================================================

async function processWALoanCreation(jid, user, assetId, durationHours, keperluan, tglPinjam, tglKembaliRencana) {
  try {
    const asset = await prisma.asset.findUnique({ where: { id: assetId } });
    if (!asset) {
      return sendMessageToJid(jid, `Unit TV tidak ditemukan.`);
    }

    // Conflict check
    const conflict = await prisma.loan.findFirst({
      where: {
        assetId,
        status: { in: ['APPROVED', 'ONGOING'] },
        OR: [
          {
            tglPinjam: { lte: tglKembaliRencana },
            tglKembaliRencana: { gte: tglPinjam },
          },
        ],
      },
    });

    if (conflict) {
      const scheduleInfo = await getAssetScheduleText(assetId);
      return sendMessageToJid(jid,
        `*Jadwal Bentrok!*\n\nMaaf, unit *${asset.namaTv}* sudah dipinjam pada rentang waktu tersebut.\n\n${scheduleInfo}\n\nSilakan coba jam/hari lain via *pinjam*.`
      );
    }

    // Create loan
    const loan = await prisma.loan.create({
      data: {
        assetId,
        userId: user.id,
        tglPinjam,
        tglKembaliRencana,
        status: 'PENDING',
        keperluan,
        departemen: user.departemen || 'Umum',
        source: 'WHATSAPP',
      },
    });

    // Confirm to borrower
    await sendMessageToJid(jid,
      `*Pengajuan Peminjaman Berhasil Dikirim!*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`+
      `*Peminjam:* ${user.nama} (${user.departemen})\n`+
      `*Unit TV:* ${asset.namaTv} (${asset.lokasi})\n`+
      `*Mulai:* ${tglPinjam.toLocaleString('id-ID')}\n`+
      `*Selesai:* ${tglKembaliRencana.toLocaleString('id-ID')}\n`+
      `⏱ *Durasi:* ${durationHours} Jam\n`+
      `*Keperluan:* ${keperluan}\n\n`+
      `⏳ Status: *PENDING (Diteruskan ke Admin)*\n\n`+
      `_Notifikasi persetujuan akan dikirim ke sini setelah Admin approve._`
    );

    // Send to admin group via WA
    await sendLoanNotificationWA(
      loan,
      user.nama,
      asset.namaTv,
      keperluan,
      user.departemen,
      tglPinjam,
      tglKembaliRencana,
      user.noHp
    );

  } catch (error) {
    console.error('[WhatsApp Loan Error]:', error);
    sendMessageToJid(jid, `Terjadi kesalahan saat memproses pengajuan. Silakan coba lagi.`);
  }
}

// ============================================================
// Helpers
// ============================================================

/**
 * Format upcoming schedule for an asset
 */
async function getAssetScheduleText(assetId) {
  const upcomingLoans = await prisma.loan.findMany({
    where: {
      assetId,
      status: { in: ['APPROVED', 'ONGOING', 'PENDING'] },
      tglKembaliRencana: { gte: new Date() },
    },
    include: { user: { select: { nama: true, departemen: true } } },
    orderBy: { tglPinjam: 'asc' },
    take: 5,
  });

  if (upcomingLoans.length === 0) {
    return `_Belum ada jadwal terisi (Bebas dipinjam kapan saja)_`;
  }

  let text = `*Jadwal Peminjaman Terisi:*\n`;
  upcomingLoans.forEach((loan) => {
    const startStr = new Date(loan.tglPinjam).toLocaleString('id-ID', {
      day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
    });
    const endStr = new Date(loan.tglKembaliRencana).toLocaleString('id-ID', {
      hour: '2-digit', minute: '2-digit'
    });
    const statusIcon = loan.status === 'ONGOING' ? ' Dipinjam' : loan.status === 'APPROVED' ? ' Disetujui' : '⏳ Pending';
    text += `• ${startStr} s/d ${endStr} — ${loan.user.nama} (${statusIcon})\n`;
  });
  return text;
}
