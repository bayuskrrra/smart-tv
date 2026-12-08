import {
  getChatbotConfig,
  updateChatbotSettings,
  createMenuItem,
  updateMenuItem,
  deleteMenuItem,
  resetChatbotConfig,
  listActiveSessions,
  deleteSessionById,
  getLiveDashboardFacts,
} from '../services/chatbotConfig.service.js';

export async function getConfig(req, res) {
  try {
    const [config, liveFacts] = await Promise.all([
      getChatbotConfig(),
      getLiveDashboardFacts(),
    ]);
    res.json({ ...config, liveFacts });
  } catch (error) {
    console.error('Error getting chatbot config:', error);
    res.status(500).json({ error: 'Gagal memuat pengaturan chatbot' });
  }
}

export async function updateSettings(req, res) {
  try {
    const settings = await updateChatbotSettings(req.body);
    res.json({ message: 'Pengaturan chatbot berhasil disimpan', settings });
  } catch (error) {
    console.error('Error updating chatbot settings:', error);
    res.status(500).json({ error: 'Gagal menyimpan pengaturan chatbot' });
  }
}

export async function addMenu(req, res) {
  try {
    const { keyword, label } = req.body;
    if (!keyword || !label) {
      return res.status(400).json({ error: 'Keyword dan label wajib diisi' });
    }
    const item = await createMenuItem(req.body);
    res.status(201).json({ message: 'Menu berhasil ditambahkan', item });
  } catch (error) {
    if (error.code === 'P2002') {
      return res.status(400).json({ error: 'Keyword menu sudah digunakan' });
    }
    console.error('Error creating chatbot menu:', error);
    res.status(500).json({ error: 'Gagal menambahkan menu chatbot' });
  }
}

export async function editMenu(req, res) {
  try {
    const { id } = req.params;
    const item = await updateMenuItem(id, req.body);
    res.json({ message: 'Menu berhasil diperbarui', item });
  } catch (error) {
    if (error.code === 'P2002') {
      return res.status(400).json({ error: 'Keyword menu sudah digunakan' });
    }
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'Menu tidak ditemukan' });
    }
    console.error('Error updating chatbot menu:', error);
    res.status(500).json({ error: 'Gagal memperbarui menu chatbot' });
  }
}

export async function removeMenu(req, res) {
  try {
    const { id } = req.params;
    await deleteMenuItem(id);
    res.json({ message: 'Menu berhasil dihapus' });
  } catch (error) {
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'Menu tidak ditemukan' });
    }
    console.error('Error deleting chatbot menu:', error);
    res.status(500).json({ error: 'Gagal menghapus menu chatbot' });
  }
}

export async function resetConfig(req, res) {
  try {
    const config = await resetChatbotConfig();
    res.json({ message: 'Pengaturan chatbot berhasil direset ke default', ...config });
  } catch (error) {
    console.error('Error resetting chatbot config:', error);
    res.status(500).json({ error: 'Gagal mereset pengaturan chatbot' });
  }
}

export async function getSessions(req, res) {
  try {
    const sessions = await listActiveSessions();
    res.json({ sessions });
  } catch (error) {
    console.error('Error listing chatbot sessions:', error);
    res.status(500).json({ error: 'Gagal memuat daftar sesi chatbot' });
  }
}

export async function terminateSession(req, res) {
  try {
    const { id } = req.params;
    await deleteSessionById(id);
    res.json({ message: 'Sesi chatbot berhasil diakhiri' });
  } catch (error) {
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'Sesi tidak ditemukan' });
    }
    console.error('Error terminating chatbot session:', error);
    res.status(500).json({ error: 'Gagal mengakhiri sesi chatbot' });
  }
}
