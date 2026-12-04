import React, { useEffect, useState, useMemo } from 'react';
import client from '../../api/client';
import {
  Bot,
  Save,
  Plus,
  Trash2,
  Edit3,
  RotateCcw,
  ShieldCheck,
  Clock,
  MessageSquare,
  Users,
  PowerOff,
  CheckCircle2,
  AlertCircle,
  ArrowUp,
  ArrowDown,
  X,
  Lock,
  Unlock,
  Eye,
} from 'lucide-react';

const ACTION_TYPE_LABELS = {
  BUILTIN_LOGIN: 'Login Akun',
  BUILTIN_LOGOUT: 'Logout / Akhiri Sesi',
  BUILTIN_DAFTAR: 'Daftar Akun Baru',
  BUILTIN_TV: 'Lihat Daftar TV & Jadwal',
  BUILTIN_PINJAM: 'Wizard Peminjaman TV',
  BUILTIN_STATUS: 'Cek Status Peminjaman',
  BUILTIN_BATAL: 'Batalkan Proses',
  CUSTOM_TEXT: 'Balasan Teks Custom',
};

export default function ChatbotSettingsPage() {
  const [settings, setSettings] = useState(null);
  const [menus, setMenus] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [activeTab, setActiveTab] = useState('menus'); // 'menus' | 'general' | 'sessions'
  const [toast, setToast] = useState(null);
  const [newPurpose, setNewPurpose] = useState('');

  // Modal state for Add/Edit Menu Item
  const [modalOpen, setModalOpen] = useState(false);
  const [editingMenu, setEditingMenu] = useState(null);
  const [menuForm, setMenuForm] = useState({
    keyword: '',
    aliases: '',
    label: '',
    emoji: '▶️',
    actionType: 'CUSTOM_TEXT',
    responseText: '',
    isActive: true,
    requiresAuth: true,
  });

  const showToast = (type, message) => {
    setToast({ type, message });
    setTimeout(() => setToast(null), 3500);
  };

  const fetchAll = async () => {
    try {
      const [configRes, sessionsRes] = await Promise.all([
        client.get('/chatbot/config'),
        client.get('/chatbot/sessions'),
      ]);
      setSettings(configRes.data.settings);
      setMenus(configRes.data.menus || []);
      setSessions(sessionsRes.data.sessions || []);
    } catch (err) {
      showToast('error', err.response?.data?.error || 'Gagal memuat pengaturan chatbot');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchAll();
  }, []);

  const handleSaveSettings = async (e) => {
    e?.preventDefault();
    if (!settings) return;
    setSaving(true);
    try {
      const res = await client.put('/chatbot/settings', settings);
      setSettings(res.data.settings);
      showToast('success', 'Pengaturan umum & sesi chatbot berhasil disimpan');
    } catch (err) {
      showToast('error', err.response?.data?.error || 'Gagal menyimpan pengaturan');
    } finally {
      setSaving(false);
    }
  };

  const openAddModal = () => {
    setEditingMenu(null);
    setMenuForm({
      keyword: '',
      aliases: '',
      label: '',
      emoji: 'ℹ️',
      actionType: 'CUSTOM_TEXT',
      responseText: '',
      isActive: true,
      requiresAuth: true,
    });
    setModalOpen(true);
  };

  const openEditModal = (item) => {
    setEditingMenu(item);
    setMenuForm({
      keyword: item.keyword || '',
      aliases: item.aliases || '',
      label: item.label || '',
      emoji: item.emoji || '▶️',
      actionType: item.actionType || 'CUSTOM_TEXT',
      responseText: item.responseText || '',
      isActive: item.isActive,
      requiresAuth: item.requiresAuth,
    });
    setModalOpen(true);
  };

  const handleSaveMenuModal = async (e) => {
    e.preventDefault();
    if (!menuForm.keyword.trim() || !menuForm.label.trim()) {
      showToast('error', 'Keyword dan deskripsi menu wajib diisi');
      return;
    }

    setSaving(true);
    try {
      if (editingMenu) {
        const res = await client.put(`/chatbot/menus/${editingMenu.id}`, menuForm);
        setMenus((prev) => prev.map((m) => (m.id === editingMenu.id ? res.data.item : m)));
        showToast('success', 'Item menu berhasil diperbarui');
      } else {
        const res = await client.post('/chatbot/menus', menuForm);
        setMenus((prev) => [...prev, res.data.item]);
        showToast('success', 'Menu custom berhasil ditambahkan');
      }
      setModalOpen(false);
    } catch (err) {
      showToast('error', err.response?.data?.error || 'Gagal menyimpan item menu');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleMenuField = async (item, field) => {
    try {
      const updatedValue = !item[field];
      const res = await client.put(`/chatbot/menus/${item.id}`, { [field]: updatedValue });
      setMenus((prev) => prev.map((m) => (m.id === item.id ? res.data.item : m)));
    } catch (err) {
      showToast('error', 'Gagal mengubah status menu');
    }
  };

  const handleMoveMenu = async (index, direction) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= menus.length) return;

    const updated = [...menus];
    const currentItem = updated[index];
    const swapItem = updated[targetIndex];

    // Swap sortOrder values
    const currentOrder = currentItem.sortOrder;
    const swapOrder = swapItem.sortOrder === currentOrder ? currentOrder + direction : swapItem.sortOrder;

    updated[index] = { ...swapItem, sortOrder: currentOrder };
    updated[targetIndex] = { ...currentItem, sortOrder: swapOrder };
    setMenus(updated);

    try {
      await Promise.all([
        client.put(`/chatbot/menus/${currentItem.id}`, { sortOrder: swapOrder }),
        client.put(`/chatbot/menus/${swapItem.id}`, { sortOrder: currentOrder }),
      ]);
    } catch (err) {
      fetchAll();
      showToast('error', 'Gagal mengubah urutan menu');
    }
  };

  const handleDeleteMenu = async (item) => {
    if (!window.confirm(`Hapus menu "${item.keyword}"?`)) return;
    try {
      await client.delete(`/chatbot/menus/${item.id}`);
      setMenus((prev) => prev.filter((m) => m.id !== item.id));
      showToast('success', `Menu "${item.keyword}" berhasil dihapus`);
    } catch (err) {
      showToast('error', err.response?.data?.error || 'Gagal menghapus menu');
    }
  };

  const handleResetDefault = async () => {
    if (!window.confirm('Reset semua pengaturan & daftar menu chatbot ke bawaan awal?')) return;
    setSaving(true);
    try {
      const res = await client.post('/chatbot/reset');
      setSettings(res.data.settings);
      setMenus(res.data.menus || []);
      showToast('success', 'Pengaturan chatbot berhasil direset ke default');
    } catch (err) {
      showToast('error', 'Gagal mereset pengaturan chatbot');
    } finally {
      setSaving(false);
    }
  };

  const handleTerminateSession = async (sessionId) => {
    try {
      await client.delete(`/chatbot/sessions/${sessionId}`);
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
      showToast('success', 'Sesi pengguna berhasil diakhiri');
    } catch (err) {
      showToast('error', 'Gagal mengakhiri sesi');
    }
  };

  const addPurpose = () => {
    const trimmed = newPurpose.trim();
    if (!trimmed) return;
    const currentPurposes = Array.isArray(settings?.purposes) ? settings.purposes : [];
    if (currentPurposes.includes(trimmed)) return;
    setSettings((prev) => ({
      ...prev,
      purposes: [...currentPurposes, trimmed],
    }));
    setNewPurpose('');
  };

  const removePurpose = (idx) => {
    setSettings((prev) => ({
      ...prev,
      purposes: (prev.purposes || []).filter((_, i) => i !== idx),
    }));
  };

  const previewText = useMemo(() => {
    if (!settings) return '';
    const activeItems = menus.filter((m) => m.isActive);
    let text = `${settings.botTitle}\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;
    text += `👤 Login sebagai: *Budi Santoso*\n\n`;
    if (settings.welcomeText) text += `${settings.welcomeText}\n\n`;
    text += `📌 *Pilih Menu (balas angka atau kata kunci):*\n\n`;
    activeItems.forEach((item, idx) => {
      text += `*${idx + 1}.* ${item.emoji || '▶️'} *${item.keyword}* — ${item.label}\n`;
    });
    if (settings.footerText) text += `\n${settings.footerText}`;
    return text;
  }, [settings, menus]);

  if (loading) {
    return (
      <div className="py-20 flex flex-col items-center justify-center">
        <div className="w-8 h-8 border-2 border-slate-200 border-t-slate-800 rounded-full animate-spin" />
        <span className="mt-3 text-xs text-slate-500 font-medium">Memuat pengaturan chatbot...</span>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 flex items-center gap-2">
            <Bot className="w-5 h-5 text-slate-700" />
            Custom Menu & Sesi Chatbot WhatsApp
          </h1>
          <p className="text-xs text-slate-500 mt-1">
            Atur isi menu, balasan custom, dan wajib login sesi pengguna di WhatsApp Bot.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleResetDefault}
            disabled={saving}
            className="btn btn-secondary text-xs"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset Default
          </button>
          <button
            type="button"
            onClick={openAddModal}
            className="btn btn-primary text-xs"
          >
            <Plus className="w-3.5 h-3.5" />
            Tambah Menu Custom
          </button>
        </div>
      </div>

      {/* Toast Feedback */}
      {toast && (
        <div
          className={`p-3 rounded-lg border flex items-center gap-2.5 text-xs font-medium ${
            toast.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          {toast.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-rose-600 flex-shrink-0" />
          )}
          <span>{toast.message}</span>
        </div>
      )}

      {/* Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-slate-200 pb-3">
        <button
          onClick={() => setActiveTab('menus')}
          className={`px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 transition ${
            activeTab === 'menus'
              ? 'bg-slate-900 text-white'
              : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
          }`}
        >
          <MessageSquare className="w-3.5 h-3.5" />
          Daftar Menu & Preview ({menus.length})
        </button>
        <button
          onClick={() => setActiveTab('general')}
          className={`px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 transition ${
            activeTab === 'general'
              ? 'bg-slate-900 text-white'
              : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
          }`}
        >
          <ShieldCheck className="w-3.5 h-3.5" />
          Teks Menu & Pengaturan Sesi
        </button>
        <button
          onClick={() => {
            setActiveTab('sessions');
            fetchAll();
          }}
          className={`px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 transition ${
            activeTab === 'sessions'
              ? 'bg-slate-900 text-white'
              : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
          }`}
        >
          <Users className="w-3.5 h-3.5" />
          Sesi Login Aktif ({sessions.length})
        </button>
      </div>

      {/* TAB 1: Menu Items + Live Preview */}
      {activeTab === 'menus' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Menu Table */}
          <div className="lg:col-span-2 card p-4 sm:p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-bold text-slate-900">Item Menu Chatbot</h2>
                <p className="text-xs text-slate-500">
                  Aktifkan/nonaktifkan, ubah urutan, atau edit kata kunci perintah.
                </p>
              </div>
            </div>

            <div className="space-y-2.5">
              {menus.map((item, idx) => (
                <div
                  key={item.id}
                  className={`p-3.5 rounded-xl border transition flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                    item.isActive
                      ? 'bg-white border-slate-200'
                      : 'bg-slate-50 border-slate-200/70 opacity-65'
                  }`}
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <div className="flex flex-col gap-1 pt-0.5">
                      <button
                        type="button"
                        onClick={() => handleMoveMenu(idx, -1)}
                        disabled={idx === 0}
                        className="p-0.5 rounded text-slate-400 hover:text-slate-700 disabled:opacity-30"
                        title="Naikkan"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleMoveMenu(idx, 1)}
                        disabled={idx === menus.length - 1}
                        className="p-0.5 rounded text-slate-400 hover:text-slate-700 disabled:opacity-30"
                        title="Turunkan"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-base">{item.emoji || '▶️'}</span>
                        <span className="font-bold text-sm text-slate-900">*{item.keyword}*</span>
                        <span className="badge badge-gray text-[10px]">
                          {ACTION_TYPE_LABELS[item.actionType] || item.actionType}
                        </span>
                        {item.requiresAuth ? (
                          <span className="badge badge-amber text-[10px]">
                            <Lock className="w-2.5 h-2.5" /> Wajib Login
                          </span>
                        ) : (
                          <span className="badge badge-green text-[10px]">
                            <Unlock className="w-2.5 h-2.5" /> Publik
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-600 mt-1">{item.label}</p>
                      {item.aliases && (
                        <p className="text-[11px] text-slate-400 mt-0.5">
                          Alias: {item.aliases}
                        </p>
                      )}
                      {item.actionType === 'CUSTOM_TEXT' && item.responseText && (
                        <p className="text-[11px] text-slate-500 mt-1.5 bg-slate-50 p-2 rounded border border-slate-100 whitespace-pre-line line-clamp-2">
                          {item.responseText}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-shrink-0 self-end sm:self-center">
                    <button
                      type="button"
                      onClick={() => handleToggleMenuField(item, 'requiresAuth')}
                      className="btn btn-secondary px-2.5 py-1.5 text-[11px]"
                      title="Ubah status wajib login"
                    >
                      {item.requiresAuth ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleMenuField(item, 'isActive')}
                      className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border transition ${
                        item.isActive
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                          : 'bg-slate-100 text-slate-500 border-slate-200 hover:bg-slate-200'
                      }`}
                    >
                      {item.isActive ? 'Aktif' : 'Nonaktif'}
                    </button>
                    <button
                      type="button"
                      onClick={() => openEditModal(item)}
                      className="btn btn-secondary p-1.5"
                      title="Edit menu"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                    </button>
                    {item.actionType === 'CUSTOM_TEXT' && (
                      <button
                        type="button"
                        onClick={() => handleDeleteMenu(item)}
                        className="p-1.5 rounded-lg border border-rose-200 text-rose-600 hover:bg-rose-50"
                        title="Hapus menu custom"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Live WhatsApp Preview */}
          <div className="card p-4 sm:p-5 flex flex-col">
            <div className="flex items-center gap-2 mb-3">
              <Eye className="w-4 h-4 text-slate-600" />
              <h2 className="text-sm font-bold text-slate-900">Preview Pesan WhatsApp</h2>
            </div>
            <div className="bg-[#e5ddd5] rounded-xl p-4 flex-1 border border-slate-200">
              <div className="bg-white rounded-xl rounded-tl-none p-3.5 shadow-sm max-w-full text-xs text-slate-800 whitespace-pre-wrap leading-relaxed font-sans">
                {previewText}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: General & Session Settings */}
      {activeTab === 'general' && settings && (
        <form onSubmit={handleSaveSettings} className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Session Security Card */}
          <div className="card p-5 space-y-4">
            <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
              <ShieldCheck className="w-4 h-4 text-slate-700" />
              <h2 className="text-sm font-bold text-slate-900">Pengaturan Sesi & Login Chatbot</h2>
            </div>

            <div className="flex items-center justify-between p-3.5 rounded-xl bg-slate-50 border border-slate-200">
              <div>
                <p className="text-xs font-bold text-slate-900">Wajib Login Sebelum Akses Menu</p>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Jika aktif, pengguna WhatsApp harus mengetik *login* dan memasukkan email/HP serta password terlebih dahulu.
                </p>
              </div>
              <input
                type="checkbox"
                checked={settings.requireLogin}
                onChange={(e) => setSettings({ ...settings, requireLogin: e.target.checked })}
                className="w-4 h-4 accent-slate-900 cursor-pointer"
              />
            </div>

            <div>
              <label className="label flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-slate-500" />
                Durasi Sesi Login (Menit)
              </label>
              <input
                type="number"
                min="1"
                max="1440"
                value={settings.sessionTimeoutMinutes}
                onChange={(e) =>
                  setSettings({ ...settings, sessionTimeoutMinutes: parseInt(e.target.value, 10) || 60 })
                }
                className="field"
              />
              <p className="text-[11px] text-slate-400 mt-1">
                Sesi otomatis diperpanjang saat pengguna aktif, dan berakhir jika tidak ada aktivitas selama durasi ini.
              </p>
            </div>

            <div>
              <label className="label">Daftar Pilihan Keperluan Peminjaman</label>
              <div className="flex gap-2 mb-2">
                <input
                  type="text"
                  value={newPurpose}
                  onChange={(e) => setNewPurpose(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addPurpose();
                    }
                  }}
                  placeholder="Tambah keperluan baru..."
                  className="field"
                />
                <button type="button" onClick={addPurpose} className="btn btn-secondary text-xs flex-shrink-0">
                  <Plus className="w-3.5 h-3.5" /> Tambah
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {(settings.purposes || []).map((p, idx) => (
                  <span
                    key={idx}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 text-xs font-medium"
                  >
                    {p}
                    <button
                      type="button"
                      onClick={() => removePurpose(idx)}
                      className="text-slate-400 hover:text-rose-600"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          </div>

          {/* Menu Texts Card */}
          <div className="card p-5 space-y-4">
            <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
              <MessageSquare className="w-4 h-4 text-slate-700" />
              <h2 className="text-sm font-bold text-slate-900">Teks Tampilan Menu</h2>
            </div>

            <div>
              <label className="label">Judul Bot (Header Menu)</label>
              <input
                type="text"
                value={settings.botTitle}
                onChange={(e) => setSettings({ ...settings, botTitle: e.target.value })}
                className="field"
              />
            </div>

            <div>
              <label className="label">Teks Pembuka (Welcome Text)</label>
              <textarea
                rows={3}
                value={settings.welcomeText}
                onChange={(e) => setSettings({ ...settings, welcomeText: e.target.value })}
                className="field"
              />
            </div>

            <div>
              <label className="label">Teks Footer Menu</label>
              <input
                type="text"
                value={settings.footerText}
                onChange={(e) => setSettings({ ...settings, footerText: e.target.value })}
                className="field"
              />
            </div>

            <div>
              <label className="label">Balasan Perintah Tidak Dikenal</label>
              <textarea
                rows={3}
                value={settings.unknownCommandText}
                onChange={(e) => setSettings({ ...settings, unknownCommandText: e.target.value })}
                className="field"
              />
            </div>

            <div className="pt-2 flex justify-end">
              <button type="submit" disabled={saving} className="btn btn-primary text-xs">
                <Save className="w-3.5 h-3.5" />
                {saving ? 'Menyimpan...' : 'Simpan Pengaturan'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* TAB 3: Active WhatsApp Sessions */}
      {activeTab === 'sessions' && (
        <div className="card p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-bold text-slate-900">Sesi Login Chatbot Aktif</h2>
              <p className="text-xs text-slate-500">
                Pengguna yang sedang login di WhatsApp Bot dan memiliki sesi aktif.
              </p>
            </div>
            <button type="button" onClick={fetchAll} className="btn btn-secondary text-xs">
              Refresh
            </button>
          </div>

          {sessions.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400">
              Belum ada pengguna yang sedang login di chatbot WhatsApp.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-[11px] font-semibold text-slate-500 uppercase">
                    <th className="py-2.5 px-3">Pengguna</th>
                    <th className="py-2.5 px-3">Departemen</th>
                    <th className="py-2.5 px-3">WhatsApp JID</th>
                    <th className="py-2.5 px-3">Aktivitas Terakhir</th>
                    <th className="py-2.5 px-3">Berakhir Pada</th>
                    <th className="py-2.5 px-3 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {sessions.map((s) => (
                    <tr key={s.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-3">
                        <p className="font-semibold text-slate-900">{s.user?.nama || '-'}</p>
                        <p className="text-[11px] text-slate-400">{s.user?.email}</p>
                      </td>
                      <td className="py-3 px-3 text-slate-600">{s.user?.departemen || '-'}</td>
                      <td className="py-3 px-3 font-mono text-[11px] text-slate-500">{s.jid}</td>
                      <td className="py-3 px-3 text-slate-600">
                        {new Date(s.lastActivityAt).toLocaleString('id-ID')}
                      </td>
                      <td className="py-3 px-3 text-slate-600">
                        {new Date(s.expiresAt).toLocaleString('id-ID')}
                      </td>
                      <td className="py-3 px-3 text-right">
                        <button
                          type="button"
                          onClick={() => handleTerminateSession(s.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100 text-[11px] font-medium"
                        >
                          <PowerOff className="w-3 h-3" /> Akhiri Sesi
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Modal Add / Edit Menu Item */}
      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xl w-full max-w-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900">
                {editingMenu ? `Edit Menu: ${editingMenu.keyword}` : 'Tambah Menu Custom Baru'}
              </h3>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveMenuModal} className="p-5 space-y-4">
              <div className="grid grid-cols-4 gap-3">
                <div className="col-span-1">
                  <label className="label">Emoji</label>
                  <input
                    type="text"
                    value={menuForm.emoji}
                    onChange={(e) => setMenuForm({ ...menuForm, emoji: e.target.value })}
                    className="field text-center"
                    placeholder="▶️"
                  />
                </div>
                <div className="col-span-3">
                  <label className="label">Keyword Utama</label>
                  <input
                    type="text"
                    required
                    value={menuForm.keyword}
                    onChange={(e) => setMenuForm({ ...menuForm, keyword: e.target.value })}
                    className="field"
                    placeholder="misal: panduan"
                  />
                </div>
              </div>

              <div>
                <label className="label">Alias Keyword (pisahkan dengan koma)</label>
                <input
                  type="text"
                  value={menuForm.aliases}
                  onChange={(e) => setMenuForm({ ...menuForm, aliases: e.target.value })}
                  className="field"
                  placeholder="misal: /panduan, cara pinjam, info"
                />
              </div>

              <div>
                <label className="label">Deskripsi Singkat di Menu</label>
                <input
                  type="text"
                  required
                  value={menuForm.label}
                  onChange={(e) => setMenuForm({ ...menuForm, label: e.target.value })}
                  className="field"
                  placeholder="misal: Panduan cara peminjaman Smart TV"
                />
              </div>

              {menuForm.actionType === 'CUSTOM_TEXT' && (
                <div>
                  <label className="label">Isi Balasan Chatbot (Format WhatsApp didukung)</label>
                  <textarea
                    rows={5}
                    required
                    value={menuForm.responseText}
                    onChange={(e) => setMenuForm({ ...menuForm, responseText: e.target.value })}
                    className="field"
                    placeholder="Tulis balasan pesan WhatsApp saat pengguna mengetik keyword ini..."
                  />
                </div>
              )}

              <div className="flex items-center gap-6 pt-1">
                <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={menuForm.isActive}
                    onChange={(e) => setMenuForm({ ...menuForm, isActive: e.target.checked })}
                    className="w-4 h-4 accent-slate-900"
                  />
                  Menu Aktif
                </label>

                <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={menuForm.requiresAuth}
                    onChange={(e) => setMenuForm({ ...menuForm, requiresAuth: e.target.checked })}
                    className="w-4 h-4 accent-slate-900"
                  />
                  Wajib Login Dulu
                </label>
              </div>

              <div className="pt-3 border-t border-slate-100 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="btn btn-secondary text-xs"
                >
                  Batal
                </button>
                <button type="submit" disabled={saving} className="btn btn-primary text-xs">
                  <Save className="w-3.5 h-3.5" />
                  {saving ? 'Menyimpan...' : 'Simpan Menu'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
