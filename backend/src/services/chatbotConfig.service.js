import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

export const DEFAULT_SETTINGS = {
  id: 'default',
  botTitle: '*Bot Peminjaman Smart TV*',
  welcomeText:
    'Sistem ini memudahkan Anda mengecek ketersediaan Smart TV dan melakukan peminjaman langsung dari WhatsApp.',
  footerText: '_Ketik perintah di atas untuk memulai._',
  unknownCommandText:
    'Perintah tidak dikenal.\n\nKetik *menu* untuk melihat daftar perintah yang tersedia.',
  requireLogin: true,
  sessionTimeoutMinutes: 60,
  purposes: [
    'Rapat Internal',
    'Presentasi Client',
    'Training & Workshop',
    'Event Perusahaan',
  ],
  durationOptions: [
    { hours: 1, label: '1 Jam' },
    { hours: 2, label: '2 Jam' },
    { hours: 4, label: '4 Jam (Setengah Hari)' },
    { hours: 8, label: '8 Jam (Seharian Kerja)' },
  ],
  timeSlots: ['08:00', '09:00', '10:00', '13:00', '14:00', '15:00'],
  dateOptions: [
    { offsetDays: 0, label: 'Hari Ini' },
    { offsetDays: 1, label: 'Besok' },
    { offsetDays: 2, label: 'Lusa (2 Hari Lagi)' },
  ],
};

export const DEFAULT_MENU_ITEMS = [
  {
    keyword: 'login',
    aliases: '/login, masuk',
    label: 'Login ke akun Anda untuk memulai sesi',
    emoji: '',
    actionType: 'BUILTIN_LOGIN',
    responseText: null,
    isActive: true,
    requiresAuth: false,
    sortOrder: 1,
  },
  {
    keyword: 'daftar',
    aliases: 'register, /daftar, /register',
    label: 'Pendaftaran akun peminjam baru',
    emoji: '',
    actionType: 'BUILTIN_DAFTAR',
    responseText: null,
    isActive: true,
    requiresAuth: false,
    sortOrder: 2,
  },
  {
    keyword: 'tv',
    aliases: '/tv, list tv, daftar tv',
    label: 'Cek daftar Smart TV & jadwal pemakaian',
    emoji: '',
    actionType: 'BUILTIN_TV',
    responseText: null,
    isActive: true,
    requiresAuth: true,
    sortOrder: 3,
  },
  {
    keyword: 'pinjam',
    aliases: '/pinjam, booking, /booking',
    label: 'Ajukan peminjaman Smart TV',
    emoji: '',
    actionType: 'BUILTIN_PINJAM',
    responseText: null,
    isActive: true,
    requiresAuth: true,
    sortOrder: 4,
  },
  {
    keyword: 'status',
    aliases: '/status, cek status, cek',
    label: 'Cek status peminjaman aktif Anda',
    emoji: '',
    actionType: 'BUILTIN_STATUS',
    responseText: null,
    isActive: true,
    requiresAuth: true,
    sortOrder: 5,
  },
  {
    keyword: 'batal',
    aliases: '/batal, cancel, /cancel',
    label: 'Batalkan proses peminjaman',
    emoji: '',
    actionType: 'BUILTIN_BATAL',
    responseText: null,
    isActive: true,
    requiresAuth: false,
    sortOrder: 6,
  },
  {
    keyword: 'logout',
    aliases: '/logout, keluar',
    label: 'Keluar dan akhiri sesi login',
    emoji: '',
    actionType: 'BUILTIN_LOGOUT',
    responseText: null,
    isActive: true,
    requiresAuth: true,
    sortOrder: 7,
  },
];

export async function ensureDefaultChatbotConfig() {
  let settings = await prisma.chatbotSetting.findUnique({
    where: { id: 'default' },
  });

  if (!settings) {
    settings = await prisma.chatbotSetting.create({
      data: DEFAULT_SETTINGS,
    });
  }

  const menuCount = await prisma.chatbotMenuItem.count();
  if (menuCount === 0) {
    for (const item of DEFAULT_MENU_ITEMS) {
      await prisma.chatbotMenuItem.create({ data: item });
    }
  }

  return settings;
}

export async function getChatbotConfig() {
  const settings = await ensureDefaultChatbotConfig();
  const menus = await prisma.chatbotMenuItem.findMany({
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
  });
  return { settings, menus };
}

export async function updateChatbotSettings(data) {
  await ensureDefaultChatbotConfig();
  const updateData = {};

  if (data.botTitle !== undefined) updateData.botTitle = String(data.botTitle).trim();
  if (data.welcomeText !== undefined) updateData.welcomeText = String(data.welcomeText).trim();
  if (data.footerText !== undefined) updateData.footerText = String(data.footerText).trim();
  if (data.unknownCommandText !== undefined) updateData.unknownCommandText = String(data.unknownCommandText).trim();
  if (data.requireLogin !== undefined) updateData.requireLogin = Boolean(data.requireLogin);
  if (data.sessionTimeoutMinutes !== undefined) {
    const mins = parseInt(data.sessionTimeoutMinutes, 10);
    if (!Number.isNaN(mins) && mins >= 1) {
      updateData.sessionTimeoutMinutes = mins;
    }
  }
  if (Array.isArray(data.purposes)) {
    updateData.purposes = data.purposes.map((p) => String(p).trim()).filter(Boolean);
  }
  if (Array.isArray(data.durationOptions)) {
    const cleaned = data.durationOptions
      .map((d) => ({
        hours: Math.max(1, parseInt(d?.hours, 10) || 1),
        label: String(d?.label || `${d?.hours || 1} Jam`).trim(),
      }))
      .filter((d) => d.label);
    if (cleaned.length > 0) updateData.durationOptions = cleaned;
  }
  if (Array.isArray(data.timeSlots)) {
    const cleaned = data.timeSlots
      .map((t) => String(t).trim())
      .filter((t) => /^\d{1,2}:\d{2}$/.test(t));
    if (cleaned.length > 0) updateData.timeSlots = cleaned;
  }
  if (Array.isArray(data.dateOptions)) {
    const cleaned = data.dateOptions
      .map((d) => ({
        offsetDays: Math.max(0, parseInt(d?.offsetDays, 10) || 0),
        label: String(d?.label || '').trim(),
      }))
      .filter((d) => d.label);
    if (cleaned.length > 0) updateData.dateOptions = cleaned;
  }

  return prisma.chatbotSetting.update({
    where: { id: 'default' },
    data: updateData,
  });
}

export async function createMenuItem(data) {
  const maxOrder = await prisma.chatbotMenuItem.aggregate({
    _max: { sortOrder: true },
  });
  const nextOrder = (maxOrder._max.sortOrder ?? 0) + 1;

  return prisma.chatbotMenuItem.create({
    data: {
      keyword: String(data.keyword).toLowerCase().trim(),
      aliases: String(data.aliases || '').trim(),
      label: String(data.label).trim(),
      emoji: String(data.emoji || '').trim(),
      actionType: data.actionType || 'CUSTOM_TEXT',
      responseText: data.responseText ? String(data.responseText) : null,
      isActive: data.isActive !== undefined ? Boolean(data.isActive) : true,
      requiresAuth: data.requiresAuth !== undefined ? Boolean(data.requiresAuth) : true,
      sortOrder: data.sortOrder !== undefined ? Number(data.sortOrder) : nextOrder,
    },
  });
}

export async function updateMenuItem(id, data) {
  const updateData = {};
  if (data.keyword !== undefined) updateData.keyword = String(data.keyword).toLowerCase().trim();
  if (data.aliases !== undefined) updateData.aliases = String(data.aliases).trim();
  if (data.label !== undefined) updateData.label = String(data.label).trim();
  if (data.emoji !== undefined) updateData.emoji = String(data.emoji).trim();
  if (data.responseText !== undefined) updateData.responseText = data.responseText;
  if (data.isActive !== undefined) updateData.isActive = Boolean(data.isActive);
  if (data.requiresAuth !== undefined) updateData.requiresAuth = Boolean(data.requiresAuth);
  if (data.sortOrder !== undefined) updateData.sortOrder = Number(data.sortOrder);

  return prisma.chatbotMenuItem.update({
    where: { id },
    data: updateData,
  });
}

export async function deleteMenuItem(id) {
  return prisma.chatbotMenuItem.delete({
    where: { id },
  });
}

export async function resetChatbotConfig() {
  await prisma.chatbotSetting.upsert({
    where: { id: 'default' },
    update: DEFAULT_SETTINGS,
    create: DEFAULT_SETTINGS,
  });

  await prisma.chatbotMenuItem.deleteMany();
  for (const item of DEFAULT_MENU_ITEMS) {
    await prisma.chatbotMenuItem.create({ data: item });
  }

  return getChatbotConfig();
}

// ============================================================
// Chatbot Session Management
// ============================================================

export async function getActiveSession(jid) {
  if (!jid) return null;
  const session = await prisma.chatbotSession.findUnique({
    where: { jid },
    include: { user: true },
  });

  if (!session) return null;

  if (new Date(session.expiresAt) < new Date()) {
    await prisma.chatbotSession.delete({ where: { id: session.id } }).catch(() => {});
    return null;
  }

  if (session.user?.isBlacklisted) {
    await prisma.chatbotSession.delete({ where: { id: session.id } }).catch(() => {});
    return null;
  }

  return session;
}

export async function createOrRefreshSession(jid, userId, timeoutMinutes = 60) {
  const expiresAt = new Date(Date.now() + timeoutMinutes * 60 * 1000);
  return prisma.chatbotSession.upsert({
    where: { jid },
    update: {
      userId,
      expiresAt,
      lastActivityAt: new Date(),
    },
    create: {
      jid,
      userId,
      expiresAt,
      lastActivityAt: new Date(),
    },
    include: { user: true },
  });
}

export async function touchSession(jid, timeoutMinutes = 60) {
  const expiresAt = new Date(Date.now() + timeoutMinutes * 60 * 1000);
  return prisma.chatbotSession.updateMany({
    where: { jid },
    data: {
      expiresAt,
      lastActivityAt: new Date(),
    },
  });
}

export async function deleteSession(jid) {
  return prisma.chatbotSession.deleteMany({
    where: { jid },
  });
}

export async function listActiveSessions() {
  // Clean up expired sessions first
  await prisma.chatbotSession.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });

  return prisma.chatbotSession.findMany({
    include: {
      user: {
        select: {
          id: true,
          nama: true,
          email: true,
          departemen: true,
          noHp: true,
          role: true,
        },
      },
    },
    orderBy: { lastActivityAt: 'desc' },
  });
}

export async function deleteSessionById(id) {
  return prisma.chatbotSession.delete({
    where: { id },
  });
}

// ============================================================
// Live Dashboard Facts & Template Variable Renderer
// ============================================================

export async function getLiveDashboardFacts() {
  const [assets, activeLoans, pendingCount, overdueCount] = await Promise.all([
    prisma.asset.findMany({ orderBy: { namaTv: 'asc' } }),
    prisma.loan.findMany({
      where: { status: { in: ['ONGOING', 'OVERDUE', 'APPROVED'] } },
      include: {
        asset: { select: { namaTv: true, lokasi: true } },
        user: { select: { nama: true, departemen: true } },
      },
      orderBy: { tglPinjam: 'asc' },
    }),
    prisma.loan.count({ where: { status: 'PENDING' } }),
    prisma.loan.count({ where: { status: 'OVERDUE' } }),
  ]);

  const availableAssets = assets.filter((a) => a.status === 'TERSEDIA');
  const borrowedAssets = assets.filter((a) => a.status === 'DIPINJAM');
  const bookableAssets = assets.filter((a) => a.status === 'TERSEDIA' || a.status === 'DIPINJAM');
  const maintenanceAssets = assets.filter((a) => a.status === 'MAINTENANCE' || a.status === 'RUSAK');

  return {
    totalTv: assets.length,
    tvTersedia: availableAssets.length,
    tvDipinjam: borrowedAssets.length,
    tvMaintenance: maintenanceAssets.length,
    pendingCount,
    overdueCount,
    availableAssets,
    bookableAssets,
    borrowedAssets,
    activeLoans,
  };
}

export async function renderChatbotVariables(templateText) {
  if (!templateText || !templateText.includes('{{')) return templateText;

  const facts = await getLiveDashboardFacts();

  const daftarDipinjam =
    facts.activeLoans.length === 0
      ? '_Tidak ada Smart TV yang sedang dipinjam saat ini._'
      : facts.activeLoans
          .map((l, i) => {
            const kembali = new Date(l.tglKembaliRencana).toLocaleString('id-ID', {
              day: 'numeric',
              month: 'short',
              hour: '2-digit',
              minute: '2-digit',
            });
            const badge = l.status === 'OVERDUE' ? '[Terlambat]' : l.status === 'ONGOING' ? '[Dipinjam]' : '[Disetujui]';
            return `${i + 1}. *${l.asset.namaTv}* ${badge}\n   Peminjam: ${l.user.nama} (${l.user.departemen || '-'})\n   Sampai: ${kembali}`;
          })
          .join('\n');

  const daftarTersedia =
    facts.availableAssets.length === 0
      ? '_Semua unit Smart TV sedang terpakai atau maintenance._'
      : facts.availableAssets
          .map((a, i) => `${i + 1}. *${a.namaTv}* (${a.ukuran}, ${a.merk}) - Lokasi: ${a.lokasi}`)
          .join('\n');

  return templateText
    .replace(/\{\{total_tv\}\}/g, String(facts.totalTv))
    .replace(/\{\{tv_tersedia\}\}/g, String(facts.tvTersedia))
    .replace(/\{\{tv_dipinjam\}\}/g, String(facts.tvDipinjam))
    .replace(/\{\{tv_maintenance\}\}/g, String(facts.tvMaintenance))
    .replace(/\{\{pending_count\}\}/g, String(facts.pendingCount))
    .replace(/\{\{overdue_count\}\}/g, String(facts.overdueCount))
    .replace(/\{\{daftar_dipinjam\}\}/g, daftarDipinjam)
    .replace(/\{\{daftar_tersedia\}\}/g, daftarTersedia);
}

