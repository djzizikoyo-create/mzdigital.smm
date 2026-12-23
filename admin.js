import { initializeApp, getApps, getApp } from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js';
import {
  getFirestore,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  limit,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js';

const ADMIN_EMAIL = 'djzizikoyo@gmail.com';
const PIN_SALT = 'mzdigital-admin-v1:';
const DEFAULT_PIN_HASH = 'a09339025ee9d019b1463257a2c2a954a5941adc9188bbb1d48a7e823ef4b37f';

const OperationType = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write'
};

let app = null;
let auth = null;
let db = null;
let googleProvider = null;

let currentUser = null;
let authReady = false;
let pinVerified = false;
let storedPinHash = DEFAULT_PIN_HASH;

let siteConfig = structuredClone(window.__MZ_DEFAULT_CONFIG__ || {});
let siteConfigExists = false;
let invoices = [];
let editingInvoiceId = null;
let pendingDeleteId = null;
let activePrintInvoice = null;

// ---------------- Security & Formatting Helpers ----------------
function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[ch]);
}

function safeUrl(url, fallback = 'https://mzdigital.my.id/') {
  const s = String(url || '').trim();
  return /^https?:\/\//i.test(s) ? s : fallback;
}

function formatRupiah(num) {
  const n = Math.max(0, Math.round(Number(num) || 0));
  return 'Rp ' + n.toLocaleString('id-ID');
}

function todayIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function currentMonthKey() {
  return todayIso().slice(0, 7);
}

function normalizePhone(raw) {
  let digits = String(raw || '').replace(/[^0-9]/g, '');
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  return digits.slice(0, 16);
}

function csvSafeCell(val) {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

async function sha256Hex(input) {
  const buf = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function handleFirestoreError(error, operationType, path) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid || null,
      email: auth?.currentUser?.email || null,
      emailVerified: auth?.currentUser?.emailVerified ?? null,
      isAnonymous: auth?.currentUser?.isAnonymous ?? null,
      tenantId: auth?.currentUser?.tenantId || null,
      providerInfo: (auth?.currentUser?.providerData || []).map(p => ({
        providerId: p.providerId,
        email: p.email
      }))
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

function isAdminUser(user) {
  return Boolean(user && user.emailVerified && user.email === ADMIN_EMAIL);
}

function showToast(msg, isError = false) {
  const el = document.getElementById('admToast');
  if (!el) return;
  el.textContent = msg;
  el.className = isError ? 'adm-toast show err' : 'adm-toast show';
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => { el.className = 'adm-toast'; }, 3200);
}

function generateInvoiceNumber(issueDate) {
  const ym = (issueDate || todayIso()).slice(0, 7).replace('-', '');
  const prefix = `INV-${ym}-`;
  let maxSeq = 0;
  for (const inv of invoices) {
    if (String(inv.invoiceNumber || '').startsWith(prefix)) {
      const seq = parseInt(String(inv.invoiceNumber).slice(prefix.length), 10);
      if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
    }
  }
  return `${prefix}${String(maxSeq + 1).padStart(3, '0')}`;
}

function statusLabel(status) {
  const map = { lunas: 'Lunas', dp: 'DP', pending: 'Pending', batal: 'Batal' };
  return map[status] || status;
}

function monthLabelId(monthKey) {
  if (!monthKey || monthKey === 'all') return 'Semua Bulan';
  const [y, m] = monthKey.split('-');
  const names = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const idx = parseInt(m, 10) - 1;
  return `${names[idx] || m} ${y}`;
}

// ---------------- UI Injection ----------------
function injectAdminDOM() {
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <!-- Admin Login Modal -->
    <div class="adm-backdrop" id="admAuthBackdrop">
      <div class="adm-auth-card">
        <button class="adm-auth-close" type="button" id="admAuthClose">✕</button>
        <div class="adm-logo-mark">MZ</div>
        <h3 style="margin:0 0 6px;font-size:19px;">Panel Kontrol Admin</h3>
        <p id="admAuthSub" style="margin:0;color:#64748b;font-size:13px;">Masukkan 6 digit kode akses untuk membuka panel.</p>

        <div id="admStepPin">
          <input class="adm-pin-input" id="admPinInput" type="password" inputmode="numeric" maxlength="6" placeholder="••••••" autocomplete="off">
          <div class="adm-msg" id="admPinMsg"></div>
          <button class="adm-btn" style="width:100%" type="button" id="admPinSubmit">Buka Panel</button>
        </div>

        <div id="admStepGoogle" style="display:none;margin-top:14px;">
          <p style="font-size:13px;color:#475569;margin:0 0 12px;">Kode akses diterima. Lanjutkan masuk dengan akun Google Admin agar data tersimpan aman di server.</p>
          <div class="adm-msg" id="admGoogleMsg"></div>
          <button class="adm-btn" style="width:100%;margin-bottom:8px;" type="button" id="admGoogleBtn">🔐 Masuk dengan Google Admin</button>
          <button class="adm-btn adm-btn-light" style="width:100%;display:none;" type="button" id="admSwitchAcctBtn">Ganti Akun Google</button>
        </div>
      </div>
    </div>

    <!-- Full Admin Control Panel -->
    <div class="adm-overlay" id="admOverlay">
      <div class="adm-topbar">
        <div class="adm-brand">
          <span class="adm-brand-badge">MZ</span>
          <span>Admin Control Panel</span>
        </div>
        <div class="adm-topbar-actions">
          <span class="adm-user-email" id="admUserEmail"></span>
          <button class="adm-btn adm-btn-light adm-btn-sm" type="button" id="admClosePanelBtn">← Lihat Website</button>
          <button class="adm-btn adm-btn-red adm-btn-sm" type="button" id="admLogoutBtn">Keluar</button>
        </div>
      </div>

      <div class="adm-tabs">
        <button class="adm-tab active" type="button" data-tab="recap">📊 Rekapan Bulan</button>
        <button class="adm-tab" type="button" data-tab="invoice">🧾 Invoice</button>
        <button class="adm-tab" type="button" data-tab="page">📝 Edit Halaman</button>
        <button class="adm-tab" type="button" data-tab="contact">📞 Kontak &amp; Akses</button>
      </div>

      <div class="adm-content">
        <div class="adm-container">

          <!-- TAB 1: REKAPAN BULAN -->
          <div class="adm-pane active" id="pane-recap">
            <div class="adm-card">
              <h3>
                <span id="recapHeading">Rekapan Bulanan</span>
                <div class="adm-actions-row">
                  <input type="month" id="recapMonthPicker" style="padding:7px 10px;border:1.5px solid #d7e0f2;border-radius:9px;font-size:13px;">
                  <button class="adm-btn adm-btn-light adm-btn-sm" type="button" id="recapAllBtn">Semua Bulan</button>
                  <button class="adm-btn adm-btn-dark adm-btn-sm" type="button" id="recapExportCsvBtn">📥 Export CSV</button>
                  <button class="adm-btn adm-btn-sm" type="button" id="recapNewInvBtn">+ Buat Invoice</button>
                </div>
              </h3>
              <div class="adm-kpi-grid" id="recapKpis"></div>
            </div>

            <div class="adm-card">
              <h3>Breakdown Pemasukan per Layanan</h3>
              <div id="recapBars"></div>
            </div>

            <div class="adm-card">
              <h3>Daftar Transaksi Periode Ini</h3>
              <div class="adm-table-wrap">
                <table class="adm-table">
                  <thead>
                    <tr>
                      <th>No. Invoice</th>
                      <th>Tanggal</th>
                      <th>Klien</th>
                      <th>Layanan</th>
                      <th>Total</th>
                      <th>Status</th>
                      <th>Aksi</th>
                    </tr>
                  </thead>
                  <tbody id="recapTableBody"></tbody>
                </table>
              </div>
            </div>
          </div>

          <!-- TAB 2: INVOICE -->
          <div class="adm-pane" id="pane-invoice">
            <div class="adm-card">
              <h3>
                <span id="invFormTitle">Buat Invoice Baru</span>
                <button class="adm-btn adm-btn-light adm-btn-sm" type="button" id="invResetBtn">Reset Form</button>
              </h3>
              <form id="invForm">
                <div class="adm-grid">
                  <div class="adm-field">
                    <label>No. Invoice</label>
                    <input type="text" id="invNumber" maxlength="40" required>
                  </div>
                  <div class="adm-field">
                    <label>Tanggal Terbit</label>
                    <input type="date" id="invIssueDate" required>
                  </div>
                  <div class="adm-field">
                    <label>Jatuh Tempo (Opsional)</label>
                    <input type="date" id="invDueDate">
                  </div>
                  <div class="adm-field">
                    <label>Status Pembayaran</label>
                    <select id="invStatus">
                      <option value="pending">Pending (Belum Lunas)</option>
                      <option value="dp">DP (Uang Muka)</option>
                      <option value="lunas">Lunas</option>
                      <option value="batal">Batal</option>
                    </select>
                  </div>
                </div>

                <div class="adm-grid">
                  <div class="adm-field">
                    <label>Nama Klien *</label>
                    <input type="text" id="invClientName" maxlength="120" placeholder="Misal: Budi Santoso" required>
                  </div>
                  <div class="adm-field">
                    <label>Nama Brand / Usaha</label>
                    <input type="text" id="invClientBusiness" maxlength="120" placeholder="Misal: Kopi Nusantara">
                  </div>
                  <div class="adm-field">
                    <label>No. WhatsApp Klien</label>
                    <input type="tel" id="invClientPhone" maxlength="30" placeholder="0812xxxxxxxx / 62812...">
                  </div>
                  <div class="adm-field">
                    <label>Pilih Cepat Paket</label>
                    <select id="invPkgPreset">
                      <option value="">-- Pilih Paket / Custom --</option>
                    </select>
                  </div>
                </div>

                <div class="adm-grid">
                  <div class="adm-field">
                    <label>Nama Layanan / Paket *</label>
                    <input type="text" id="invPackageName" maxlength="120" placeholder="Misal: Kelola Sosmed" required>
                  </div>
                  <div class="adm-field">
                    <label>Metode Pembayaran</label>
                    <input type="text" id="invPaymentMethod" maxlength="80" placeholder="QRIS / Transfer Bank" value="QRIS / Transfer Bank">
                  </div>
                </div>

                <div class="adm-field">
                  <label>Rincian / Deskripsi Item</label>
                  <textarea id="invDescription" maxlength="500" placeholder="Misal: 12x posting feed/story + caption + laporan bulanan periode Desember 2026"></textarea>
                </div>

                <div class="adm-grid">
                  <div class="adm-field">
                    <label>Qty / Jumlah</label>
                    <input type="number" id="invQty" min="1" max="999" value="1" required>
                  </div>
                  <div class="adm-field">
                    <label>Harga Satuan (Rp)</label>
                    <input type="number" id="invUnitPrice" min="0" max="1000000000" value="0" required>
                  </div>
                  <div class="adm-field">
                    <label>Diskon (Rp)</label>
                    <input type="number" id="invDiscount" min="0" max="1000000000" value="0">
                  </div>
                </div>

                <div class="adm-total-preview">
                  <span>TOTAL TAGIHAN</span>
                  <span id="invLiveTotal">Rp 0</span>
                </div>

                <div class="adm-field">
                  <label>Catatan Tambahan</label>
                  <textarea id="invNotes" maxlength="600" placeholder="Misal: Terima kasih telah mempercayakan layanan digital kepada MZ DIGITAL."></textarea>
                </div>

                <div class="adm-actions-row">
                  <button class="adm-btn" type="submit" id="invSaveBtn">💾 Simpan Invoice</button>
                  <button class="adm-btn adm-btn-light" type="button" id="invSaveAndPrintBtn">💾 Simpan &amp; Lihat Pratinjau Cetak</button>
                </div>
              </form>
            </div>

            <div class="adm-card">
              <h3>
                <span>Riwayat Invoice</span>
                <div class="adm-actions-row">
                  <input type="text" id="invSearch" placeholder="Cari klien / no. invoice..." style="padding:7px 10px;border:1.5px solid #d7e0f2;border-radius:9px;font-size:13px;">
                  <select id="invFilterStatus" style="padding:7px 10px;border:1.5px solid #d7e0f2;border-radius:9px;font-size:13px;">
                    <option value="">Semua Status</option>
                    <option value="lunas">Lunas</option>
                    <option value="dp">DP</option>
                    <option value="pending">Pending</option>
                    <option value="batal">Batal</option>
                  </select>
                </div>
              </h3>
              <div class="adm-table-wrap">
                <table class="adm-table">
                  <thead>
                    <tr>
                      <th>No. Invoice</th>
                      <th>Tanggal</th>
                      <th>Klien</th>
                      <th>Layanan</th>
                      <th>Total</th>
                      <th>Status</th>
                      <th>Aksi</th>
                    </tr>
                  </thead>
                  <tbody id="invTableBody"></tbody>
                </table>
              </div>
            </div>
          </div>

          <!-- TAB 3: EDIT HALAMAN -->
          <div class="adm-pane" id="pane-page">
            <form id="pageConfigForm">
              <div class="adm-card">
                <h3>Bagian Hero &amp; Portofolio</h3>
                <div class="adm-grid">
                  <div class="adm-field">
                    <label>Nama Brand</label>
                    <input type="text" id="cfgBrandName" maxlength="80" required>
                  </div>
                  <div class="adm-field">
                    <label>Badge Atas Hero</label>
                    <input type="text" id="cfgHeroBadge" maxlength="60">
                  </div>
                </div>
                <div class="adm-grid">
                  <div class="adm-field">
                    <label>Judul Hero (Awal)</label>
                    <input type="text" id="cfgHeroLead" maxlength="120">
                  </div>
                  <div class="adm-field">
                    <label>Judul Hero (Highlight Biru)</label>
                    <input type="text" id="cfgHeroHighlight" maxlength="80">
                  </div>
                  <div class="adm-field">
                    <label>Judul Hero (Baris Bawah)</label>
                    <input type="text" id="cfgHeroEnd" maxlength="120">
                  </div>
                </div>
                <div class="adm-field">
                  <label>Deskripsi Hero</label>
                  <textarea id="cfgHeroSubtitle" maxlength="320"></textarea>
                </div>
                <div class="adm-grid">
                  <div class="adm-field">
                    <label>Judul Bagian Portofolio</label>
                    <input type="text" id="cfgPortfolioTitle" maxlength="120">
                  </div>
                  <div class="adm-field">
                    <label>Deskripsi Bagian Portofolio</label>
                    <input type="text" id="cfgPortfolioDesc" maxlength="320">
                  </div>
                </div>
              </div>

              <div class="adm-card">
                <h3>Edit 4 Kartu Paket Layanan</h3>
                <div class="adm-grid-2" id="cfgPackagesWrap"></div>
              </div>

              <div class="adm-card">
                <h3>Cara Order &amp; Ketentuan Layanan</h3>
                <div class="adm-field">
                  <label>Langkah Cara Order (1 baris per langkah)</label>
                  <textarea id="cfgOrderSteps" maxlength="600"></textarea>
                </div>
                <div class="adm-field">
                  <label>Ketentuan Website</label>
                  <textarea id="cfgWebsiteTerms" maxlength="500"></textarea>
                </div>
                <div class="adm-field">
                  <label>Peringatan Garansi &amp; Refill (1 baris per poin)</label>
                  <textarea id="cfgRefillAlert" maxlength="900" style="min-height:110px;"></textarea>
                </div>
                <button class="adm-btn" type="submit" id="savePageBtn">💾 Simpan &amp; Terapkan Perubahan Halaman</button>
              </div>
            </form>
          </div>

          <!-- TAB 4: KONTAK & AKSES -->
          <div class="adm-pane" id="pane-contact">
            <form id="contactForm">
              <div class="adm-card">
                <h3>Kontak Bisnis &amp; Info Pembayaran</h3>
                <div class="adm-grid">
                  <div class="adm-field">
                    <label>Nomor WhatsApp CS (Awali 62, contoh: 6288742748277)</label>
                    <input type="text" id="cfgWaNumber" maxlength="16" required>
                  </div>
                  <div class="adm-field">
                    <label>Email Bisnis (Opsional)</label>
                    <input type="email" id="cfgContactEmail" maxlength="120" placeholder="halo@mzdigital.my.id">
                  </div>
                  <div class="adm-field">
                    <label>Instagram (tanpa @, opsional)</label>
                    <input type="text" id="cfgInstagram" maxlength="80" placeholder="mzdigital.id">
                  </div>
                  <div class="adm-field">
                    <label>Kota / Alamat Singkat (Opsional)</label>
                    <input type="text" id="cfgAddress" maxlength="200" placeholder="Indonesia">
                  </div>
                </div>
                <div class="adm-field">
                  <label>Link Portofolio (wajib https://...)</label>
                  <input type="url" id="cfgPortfolioUrl" maxlength="300" required>
                </div>
                <div class="adm-field">
                  <label>Info Rekening / QRIS (Tampil di Invoice &amp; Info Pembayaran)</label>
                  <textarea id="cfgPaymentInfo" maxlength="600" placeholder="BCA 1234567890 a/n MZ DIGITAL&#10;DANA / GoPay / QRIS tersedia — kirim bukti transfer ke WA CS"></textarea>
                </div>
                <button class="adm-btn" type="submit" id="saveContactBtn">💾 Simpan Kontak &amp; Info Pembayaran</button>
              </div>
            </form>

            <div class="adm-card">
              <h3>Ganti Kode Akses Panel (6 Digit)</h3>
              <form id="changePinForm">
                <div class="adm-grid">
                  <div class="adm-field">
                    <label>Kode Akses Baru (6 Digit Angka)</label>
                    <input type="password" id="newPinInput" inputmode="numeric" maxlength="6" placeholder="••••••" required>
                  </div>
                  <div class="adm-field">
                    <label>Ulangi Kode Akses Baru</label>
                    <input type="password" id="confirmPinInput" inputmode="numeric" maxlength="6" placeholder="••••••" required>
                  </div>
                </div>
                <button class="adm-btn adm-btn-dark" type="submit" id="savePinBtn">🔐 Perbarui Kode Akses</button>
              </form>
            </div>
          </div>

        </div>
      </div>
    </div>

    <!-- Printable Invoice Preview -->
    <div class="inv-print-backdrop" id="invPrintBackdrop">
      <div class="inv-sheet-wrap">
        <div class="inv-sheet-toolbar">
          <button class="adm-btn adm-btn-green adm-btn-sm" type="button" id="invPrintWaBtn">📲 Kirim ke WA Klien</button>
          <button class="adm-btn adm-btn-sm" type="button" id="invPrintNowBtn">🖨️ Cetak / Simpan PDF</button>
          <button class="adm-btn adm-btn-light adm-btn-sm" type="button" id="invPrintCloseBtn">✕ Tutup</button>
        </div>
        <div class="inv-sheet" id="invPrintSheet"></div>
      </div>
    </div>

    <div class="adm-toast" id="admToast"></div>
  `;
  document.body.appendChild(wrap);
  renderPackageEditorSkeleton();
  bindUIEvents();
}

function renderPackageEditorSkeleton() {
  const host = document.getElementById('cfgPackagesWrap');
  if (!host) return;
  const defs = [
    { key: 'pkgDesain', label: 'Paket 1 — Desain Konten' },
    { key: 'pkgSosmed', label: 'Paket 2 — Kelola Sosmed' },
    { key: 'pkgIklan', label: 'Paket 3 — Setup Iklan' },
    { key: 'pkgWebsite', label: 'Paket 4 — Website Profesional' }
  ];
  host.innerHTML = defs.map(d => `
    <div class="adm-pkg-box">
      <h4>${esc(d.label)}</h4>
      <div class="adm-grid">
        <div class="adm-field">
          <label>Nama Paket</label>
          <input type="text" id="${d.key}_name" maxlength="80" required>
        </div>
        <div class="adm-field">
          <label>Badge (opsional)</label>
          <input type="text" id="${d.key}_badge" maxlength="40" placeholder="⭐ PALING LARIS">
        </div>
        <div class="adm-field">
          <label>Teks Harga</label>
          <input type="text" id="${d.key}_priceLabel" maxlength="40" placeholder="Rp 150.000" required>
        </div>
        <div class="adm-field">
          <label>Harga Angka (untuk Invoice)</label>
          <input type="number" id="${d.key}_priceNumber" min="0" max="1000000000" required>
        </div>
      </div>
      <div class="adm-grid">
        <div class="adm-field">
          <label>Sub-keterangan Harga</label>
          <input type="text" id="${d.key}_unit" maxlength="80" placeholder="/ Bulan">
        </div>
        <div class="adm-field">
          <label>Teks Tombol</label>
          <input type="text" id="${d.key}_buttonLabel" maxlength="60" required>
        </div>
      </div>
      <div class="adm-field">
        <label>Daftar Fitur (1 baris per poin)</label>
        <textarea id="${d.key}_features" style="min-height:84px;" required></textarea>
      </div>
      <div class="adm-field">
        <label>Cocok Untuk (dipakai MinZ AI)</label>
        <input type="text" id="${d.key}_suitableFor" maxlength="260">
      </div>
    </div>
  `).join('');
}

// ---------------- Data Loading & Sync ----------------
function mergeConfig(base, remote) {
  const out = structuredClone(base);
  if (!remote || typeof remote !== 'object') return out;
  const strKeys = [
    'brandName', 'heroBadge', 'heroTitleLead', 'heroTitleHighlight', 'heroTitleEnd',
    'heroSubtitle', 'whatsappNumber', 'contactEmail', 'instagramHandle', 'businessAddress',
    'portfolioUrl', 'portfolioTitle', 'portfolioDesc', 'paymentInfo', 'orderSteps',
    'websiteTerms', 'refillAlert'
  ];
  for (const k of strKeys) {
    if (typeof remote[k] === 'string') out[k] = remote[k];
  }
  for (const pk of ['pkgDesain', 'pkgSosmed', 'pkgIklan', 'pkgWebsite']) {
    if (remote[pk] && typeof remote[pk] === 'object') {
      out[pk] = {
        ...out[pk],
        ...remote[pk],
        features: Array.isArray(remote[pk].features) ? remote[pk].features.map(String).slice(0, 12) : out[pk].features
      };
    }
  }
  return out;
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

async function loadPublicSiteConfig() {
  try {
    const snap = await getDoc(doc(db, 'site_config', 'main'));
    if (snap.exists()) {
      siteConfigExists = true;
      siteConfig = mergeConfig(window.__MZ_DEFAULT_CONFIG__, snap.data());
      window.__MZ_APPLY_CONFIG__(siteConfig);
    }
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.GET, 'site_config/main');
    } catch {
      // Keep default HTML content visible if offline or rules not yet seeded
    }
  }
}

async function loadAdminPinHash() {
  if (!isAdminUser(currentUser)) return;
  try {
    const snap = await getDoc(doc(db, 'admin_settings', 'security'));
    if (snap.exists() && typeof snap.data()?.pinHash === 'string') {
      storedPinHash = snap.data().pinHash;
    }
  } catch (error) {
    try { handleFirestoreError(error, OperationType.GET, 'admin_settings/security'); } catch { /* fallback default */ }
  }
}

async function loadInvoices() {
  if (!isAdminUser(currentUser)) return;
  const uid = currentUser.uid;
  try {
    const q = query(
      collection(db, 'invoices'),
      where('ownerId', '==', uid),
      limit(200)
    );
    const snap = await getDocs(q);
    invoices = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => String(b.issueDate || '').localeCompare(String(a.issueDate || '')) || String(b.invoiceNumber || '').localeCompare(String(a.invoiceNumber || '')));
    renderRecap();
    renderInvoiceTable();
  } catch (error) {
    showToast('Gagal memuat daftar invoice.', true);
    handleFirestoreError(error, OperationType.LIST, 'invoices');
  }
}

// ---------------- Auth Flow ----------------
function openAuthModal() {
  const bd = document.getElementById('admAuthBackdrop');
  if (!bd) return;
  if (pinVerified && isAdminUser(currentUser)) {
    openAdminPanel();
    return;
  }
  bd.classList.add('open');
  document.getElementById('admPinMsg').textContent = '';
  document.getElementById('admGoogleMsg').textContent = '';
  if (pinVerified) {
    showGoogleStep();
  } else {
    document.getElementById('admStepPin').style.display = 'block';
    document.getElementById('admStepGoogle').style.display = 'none';
    document.getElementById('admAuthSub').textContent = 'Masukkan 6 digit kode akses untuk membuka panel.';
    const inp = document.getElementById('admPinInput');
    inp.value = '';
    setTimeout(() => inp.focus(), 50);
  }
}

function showGoogleStep() {
  document.getElementById('admStepPin').style.display = 'none';
  document.getElementById('admStepGoogle').style.display = 'block';
  document.getElementById('admAuthSub').textContent = 'Verifikasi akun Google Admin';
  const msg = document.getElementById('admGoogleMsg');
  const switchBtn = document.getElementById('admSwitchAcctBtn');
  if (currentUser && !isAdminUser(currentUser)) {
    msg.textContent = `Akun ${currentUser.email} bukan akun admin.`;
    switchBtn.style.display = 'block';
  } else {
    msg.textContent = '';
    switchBtn.style.display = 'none';
  }
}

async function handlePinSubmit() {
  const inp = document.getElementById('admPinInput');
  const msg = document.getElementById('admPinMsg');
  const val = String(inp.value || '').trim();
  if (!/^[0-9]{6}$/.test(val)) {
    msg.textContent = 'Kode akses harus 6 digit angka.';
    inp.classList.remove('shake'); void inp.offsetWidth; inp.classList.add('shake');
    return;
  }
  const hashed = await sha256Hex(PIN_SALT + val);
  if (hashed !== storedPinHash) {
    msg.textContent = 'Kode akses salah. Silakan coba lagi.';
    inp.value = '';
    inp.classList.remove('shake'); void inp.offsetWidth; inp.classList.add('shake');
    return;
  }
  pinVerified = true;
  if (isAdminUser(currentUser)) {
    document.getElementById('admAuthBackdrop').classList.remove('open');
    await openAdminPanel();
  } else {
    showGoogleStep();
  }
}

async function handleGoogleLogin() {
  const msg = document.getElementById('admGoogleMsg');
  msg.className = 'adm-msg';
  msg.textContent = '';
  try {
    const res = await signInWithPopup(auth, googleProvider);
    currentUser = res.user;
    if (!isAdminUser(currentUser)) {
      msg.textContent = `Akses ditolak untuk ${currentUser.email}. Gunakan akun admin.`;
      document.getElementById('admSwitchAcctBtn').style.display = 'block';
      return;
    }
    await loadAdminPinHash();
    document.getElementById('admAuthBackdrop').classList.remove('open');
    await openAdminPanel();
  } catch (err) {
    if (err?.code === 'auth/popup-closed-by-user') {
      msg.textContent = 'Login dibatalkan.';
    } else {
      msg.textContent = 'Gagal masuk Google: ' + (err?.message || 'coba lagi.');
    }
  }
}

async function openAdminPanel() {
  document.getElementById('admOverlay').classList.add('open');
  document.getElementById('admUserEmail').textContent = currentUser?.email || '';
  document.getElementById('recapMonthPicker').value = currentMonthKey();
  fillPageAndContactForms();
  populatePackagePreset();
  resetInvoiceForm();
  await loadAdminPinHash();
  await loadInvoices();
}

function switchTab(tabName) {
  document.querySelectorAll('.adm-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.adm-pane').forEach(p => p.classList.toggle('active', p.id === `pane-${tabName}`));
}

// ---------------- Forms: Page & Contacts ----------------
function fillPageAndContactForms() {
  const c = siteConfig;
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
  setVal('cfgBrandName', c.brandName);
  setVal('cfgHeroBadge', c.heroBadge);
  setVal('cfgHeroLead', c.heroTitleLead);
  setVal('cfgHeroHighlight', c.heroTitleHighlight);
  setVal('cfgHeroEnd', c.heroTitleEnd);
  setVal('cfgHeroSubtitle', c.heroSubtitle);
  setVal('cfgPortfolioTitle', c.portfolioTitle);
  setVal('cfgPortfolioDesc', c.portfolioDesc);
  setVal('cfgOrderSteps', c.orderSteps);
  setVal('cfgWebsiteTerms', c.websiteTerms);
  setVal('cfgRefillAlert', c.refillAlert);

  setVal('cfgWaNumber', c.whatsappNumber);
  setVal('cfgContactEmail', c.contactEmail);
  setVal('cfgInstagram', c.instagramHandle);
  setVal('cfgAddress', c.businessAddress);
  setVal('cfgPortfolioUrl', c.portfolioUrl);
  setVal('cfgPaymentInfo', c.paymentInfo);

  for (const pk of ['pkgDesain', 'pkgSosmed', 'pkgIklan', 'pkgWebsite']) {
    const p = c[pk] || {};
    setVal(`${pk}_name`, p.name);
    setVal(`${pk}_badge`, p.badge);
    setVal(`${pk}_priceLabel`, p.priceLabel);
    setVal(`${pk}_priceNumber`, p.priceNumber);
    setVal(`${pk}_unit`, p.unit);
    setVal(`${pk}_buttonLabel`, p.buttonLabel);
    setVal(`${pk}_features`, Array.isArray(p.features) ? p.features.join('\n') : '');
    setVal(`${pk}_suitableFor`, p.suitableFor);
  }
}

function readPackageFromForm(pk) {
  const g = id => String(document.getElementById(id)?.value || '').trim();
  const feats = g(`${pk}_features`).split('\n').map(s => s.trim()).filter(Boolean).slice(0, 12);
  return {
    name: g(`${pk}_name`).slice(0, 80) || 'Paket Layanan',
    badge: g(`${pk}_badge`).slice(0, 40),
    priceLabel: g(`${pk}_priceLabel`).slice(0, 40) || 'Rp 0',
    priceNumber: Math.max(0, Math.min(1000000000, Number(document.getElementById(`${pk}_priceNumber`)?.value) || 0)),
    unit: g(`${pk}_unit`).slice(0, 80),
    buttonLabel: g(`${pk}_buttonLabel`).slice(0, 60) || 'Pilih Paket',
    features: feats.length ? feats : ['Detail layanan'],
    suitableFor: g(`${pk}_suitableFor`).slice(0, 260)
  };
}

async function persistSiteConfig(nextCfg, buttonEl) {
  if (!isAdminUser(currentUser)) return showToast('Silakan login sebagai admin.', true);
  if (buttonEl) buttonEl.disabled = true;
  const payload = {
    brandName: String(nextCfg.brandName || 'MZ DIGITAL').trim().slice(0, 80),
    heroBadge: String(nextCfg.heroBadge || '').trim().slice(0, 60),
    heroTitleLead: String(nextCfg.heroTitleLead || '').trim().slice(0, 120),
    heroTitleHighlight: String(nextCfg.heroTitleHighlight || '').trim().slice(0, 80),
    heroTitleEnd: String(nextCfg.heroTitleEnd || '').trim().slice(0, 120),
    heroSubtitle: String(nextCfg.heroSubtitle || '').trim().slice(0, 320),
    whatsappNumber: normalizePhone(nextCfg.whatsappNumber || '6288742748277'),
    contactEmail: String(nextCfg.contactEmail || '').trim().slice(0, 120),
    instagramHandle: String(nextCfg.instagramHandle || '').trim().replace(/^@/, '').slice(0, 80),
    businessAddress: String(nextCfg.businessAddress || '').trim().slice(0, 200),
    portfolioUrl: safeUrl(nextCfg.portfolioUrl, 'https://mzdigital.my.id/').slice(0, 300),
    portfolioTitle: String(nextCfg.portfolioTitle || '').trim().slice(0, 120),
    portfolioDesc: String(nextCfg.portfolioDesc || '').trim().slice(0, 320),
    paymentInfo: String(nextCfg.paymentInfo || '').trim().slice(0, 600),
    orderSteps: String(nextCfg.orderSteps || '').trim().slice(0, 600),
    websiteTerms: String(nextCfg.websiteTerms || '').trim().slice(0, 500),
    refillAlert: String(nextCfg.refillAlert || '').trim().slice(0, 900),
    pkgDesain: nextCfg.pkgDesain,
    pkgSosmed: nextCfg.pkgSosmed,
    pkgIklan: nextCfg.pkgIklan,
    pkgWebsite: nextCfg.pkgWebsite
  };
  if (!/^[0-9]{8,16}$/.test(payload.whatsappNumber)) {
    if (buttonEl) buttonEl.disabled = false;
    return showToast('Nomor WhatsApp harus 8–16 digit angka (awali 62).', true);
  }
  const ref = doc(db, 'site_config', 'main');
  try {
    if (siteConfigExists) {
      await updateDoc(ref, { ...payload, updatedAt: serverTimestamp() });
    } else {
      await setDoc(ref, {
        ...payload,
        ownerId: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      siteConfigExists = true;
    }
    siteConfig = mergeConfig(siteConfig, payload);
    window.__MZ_APPLY_CONFIG__(siteConfig);
    populatePackagePreset();
    showToast('✅ Perubahan berhasil disimpan & diterapkan!');
  } catch (error) {
    showToast('Gagal menyimpan perubahan.', true);
    handleFirestoreError(error, siteConfigExists ? OperationType.UPDATE : OperationType.CREATE, 'site_config/main');
  } finally {
    if (buttonEl) buttonEl.disabled = false;
  }
}

async function handleSavePage(e) {
  e.preventDefault();
  const g = id => String(document.getElementById(id)?.value || '');
  const nextCfg = {
    ...siteConfig,
    brandName: g('cfgBrandName'),
    heroBadge: g('cfgHeroBadge'),
    heroTitleLead: g('cfgHeroLead'),
    heroTitleHighlight: g('cfgHeroHighlight'),
    heroTitleEnd: g('cfgHeroEnd'),
    heroSubtitle: g('cfgHeroSubtitle'),
    portfolioTitle: g('cfgPortfolioTitle'),
    portfolioDesc: g('cfgPortfolioDesc'),
    orderSteps: g('cfgOrderSteps'),
    websiteTerms: g('cfgWebsiteTerms'),
    refillAlert: g('cfgRefillAlert'),
    pkgDesain: readPackageFromForm('pkgDesain'),
    pkgSosmed: readPackageFromForm('pkgSosmed'),
    pkgIklan: readPackageFromForm('pkgIklan'),
    pkgWebsite: readPackageFromForm('pkgWebsite')
  };
  await persistSiteConfig(nextCfg, document.getElementById('savePageBtn'));
}

async function handleSaveContact(e) {
  e.preventDefault();
  const g = id => String(document.getElementById(id)?.value || '');
  const nextCfg = {
    ...siteConfig,
    whatsappNumber: g('cfgWaNumber'),
    contactEmail: g('cfgContactEmail'),
    instagramHandle: g('cfgInstagram'),
    businessAddress: g('cfgAddress'),
    portfolioUrl: g('cfgPortfolioUrl'),
    paymentInfo: g('cfgPaymentInfo')
  };
  await persistSiteConfig(nextCfg, document.getElementById('saveContactBtn'));
}

async function handleChangePin(e) {
  e.preventDefault();
  const p1 = String(document.getElementById('newPinInput').value || '').trim();
  const p2 = String(document.getElementById('confirmPinInput').value || '').trim();
  if (!/^[0-9]{6}$/.test(p1)) return showToast('Kode akses harus 6 digit angka.', true);
  if (p1 !== p2) return showToast('Konfirmasi kode akses tidak cocok.', true);
  const btn = document.getElementById('savePinBtn');
  btn.disabled = true;
  try {
    const newHash = await sha256Hex(PIN_SALT + p1);
    const ref = doc(db, 'admin_settings', 'security');
    const existingSnap = await getDoc(ref);
    if (existingSnap.exists()) {
      await updateDoc(ref, { pinHash: newHash, updatedAt: serverTimestamp() });
    } else {
      await setDoc(ref, {
        pinHash: newHash,
        ownerId: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    }
    storedPinHash = newHash;
    document.getElementById('newPinInput').value = '';
    document.getElementById('confirmPinInput').value = '';
    showToast('✅ Kode akses panel berhasil diperbarui!');
  } catch (error) {
    showToast('Gagal memperbarui kode akses.', true);
    handleFirestoreError(error, OperationType.WRITE, 'admin_settings/security');
  } finally {
    btn.disabled = false;
  }
}

// ---------------- Invoices CRUD, Print & WhatsApp ----------------
function populatePackagePreset() {
  const sel = document.getElementById('invPkgPreset');
  if (!sel) return;
  const keys = ['pkgDesain', 'pkgSosmed', 'pkgIklan', 'pkgWebsite'];
  sel.innerHTML = '<option value="">-- Pilih Paket / Custom --</option>';
  keys.forEach(k => {
    const p = siteConfig[k];
    if (!p) return;
    const opt = document.createElement('option');
    opt.value = k;
    opt.textContent = `${p.name} — ${formatRupiah(p.priceNumber)}`;
    sel.appendChild(opt);
  });
}

function updateLiveTotal() {
  const qty = Math.max(1, Math.min(999, Number(document.getElementById('invQty').value) || 1));
  const unit = Math.max(0, Number(document.getElementById('invUnitPrice').value) || 0);
  const disc = Math.max(0, Number(document.getElementById('invDiscount').value) || 0);
  const total = Math.max(0, qty * unit - disc);
  document.getElementById('invLiveTotal').textContent = formatRupiah(total);
  return total;
}

function resetInvoiceForm() {
  editingInvoiceId = null;
  document.getElementById('invFormTitle').textContent = 'Buat Invoice Baru';
  const issue = todayIso();
  document.getElementById('invNumber').value = generateInvoiceNumber(issue);
  document.getElementById('invIssueDate').value = issue;
  document.getElementById('invDueDate').value = '';
  document.getElementById('invStatus').value = 'pending';
  document.getElementById('invClientName').value = '';
  document.getElementById('invClientBusiness').value = '';
  document.getElementById('invClientPhone').value = '';
  document.getElementById('invPkgPreset').value = '';
  document.getElementById('invPackageName').value = '';
  document.getElementById('invPaymentMethod').value = 'QRIS / Transfer Bank';
  document.getElementById('invDescription').value = '';
  document.getElementById('invQty').value = '1';
  document.getElementById('invUnitPrice').value = '0';
  document.getElementById('invDiscount').value = '0';
  document.getElementById('invNotes').value = '';
  updateLiveTotal();
}

function loadInvoiceToForm(inv) {
  editingInvoiceId = inv.id;
  document.getElementById('invFormTitle').textContent = `Edit Invoice ${inv.invoiceNumber}`;
  document.getElementById('invNumber').value = inv.invoiceNumber || '';
  document.getElementById('invIssueDate').value = inv.issueDate || todayIso();
  document.getElementById('invDueDate').value = inv.dueDate || '';
  document.getElementById('invStatus').value = inv.status || 'pending';
  document.getElementById('invClientName').value = inv.clientName || '';
  document.getElementById('invClientBusiness').value = inv.clientBusiness || '';
  document.getElementById('invClientPhone').value = inv.clientPhone || '';
  document.getElementById('invPkgPreset').value = '';
  document.getElementById('invPackageName').value = inv.packageName || '';
  document.getElementById('invPaymentMethod').value = inv.paymentMethod || '';
  document.getElementById('invDescription').value = inv.itemDescription || '';
  document.getElementById('invQty').value = String(inv.quantity || 1);
  document.getElementById('invUnitPrice').value = String(inv.unitPrice || 0);
  document.getElementById('invDiscount').value = String(inv.discount || 0);
  document.getElementById('invNotes').value = inv.notes || '';
  updateLiveTotal();
  switchTab('invoice');
  document.getElementById('invForm')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function saveInvoice(openPrintAfter = false) {
  if (!isAdminUser(currentUser)) return showToast('Silakan login sebagai admin.', true);
  const g = id => String(document.getElementById(id)?.value || '').trim();
  const invNum = g('invNumber').replace(/[^A-Za-z0-9-]/g, '').slice(0, 40);
  const issueDate = g('invIssueDate');
  const dueDate = g('invDueDate');
  const clientName = g('invClientName').slice(0, 120);
  const packageName = g('invPackageName').slice(0, 120);
  if (!invNum || invNum.length < 4) return showToast('Nomor invoice minimal 4 karakter.', true);
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(issueDate)) return showToast('Tanggal terbit tidak valid.', true);
  if (dueDate && !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(dueDate)) return showToast('Jatuh tempo tidak valid.', true);
  if (!clientName) return showToast('Nama klien wajib diisi.', true);
  if (!packageName) return showToast('Nama layanan/paket wajib diisi.', true);

  const qty = Math.max(1, Math.min(999, Math.round(Number(document.getElementById('invQty').value) || 1)));
  const unitPrice = Math.max(0, Math.min(1000000000, Math.round(Number(document.getElementById('invUnitPrice').value) || 0)));
  const discount = Math.max(0, Math.min(1000000000, Math.round(Number(document.getElementById('invDiscount').value) || 0)));
  const total = Math.max(0, qty * unitPrice - discount);

  const payload = {
    invoiceNumber: invNum,
    clientName,
    clientPhone: g('invClientPhone').slice(0, 30),
    clientBusiness: g('invClientBusiness').slice(0, 120),
    packageName,
    itemDescription: g('invDescription').slice(0, 500),
    monthKey: issueDate.slice(0, 7),
    issueDate,
    dueDate,
    quantity: qty,
    unitPrice,
    discount,
    total,
    status: ['lunas', 'dp', 'pending', 'batal'].includes(g('invStatus')) ? g('invStatus') : 'pending',
    paymentMethod: g('invPaymentMethod').slice(0, 80),
    notes: g('invNotes').slice(0, 600)
  };

  const btn = document.getElementById('invSaveBtn');
  btn.disabled = true;
  try {
    let savedId = editingInvoiceId;
    if (editingInvoiceId) {
      await updateDoc(doc(db, 'invoices', editingInvoiceId), {
        ...payload,
        updatedAt: serverTimestamp()
      });
      showToast(`✅ Invoice ${invNum} diperbarui.`);
    } else {
      savedId = `inv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      await setDoc(doc(db, 'invoices', savedId), {
        ...payload,
        ownerId: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      showToast(`✅ Invoice ${invNum} berhasil dibuat!`);
    }
    await loadInvoices();
    resetInvoiceForm();
    if (openPrintAfter) {
      const target = invoices.find(x => x.id === savedId);
      if (target) openPrintPreview(target);
    }
  } catch (error) {
    showToast('Gagal menyimpan invoice.', true);
    handleFirestoreError(error, editingInvoiceId ? OperationType.UPDATE : OperationType.CREATE, 'invoices');
  } finally {
    btn.disabled = false;
  }
}

async function quickUpdateStatus(invId, nextStatus) {
  if (!isAdminUser(currentUser)) return;
  try {
    await updateDoc(doc(db, 'invoices', invId), {
      status: nextStatus,
      updatedAt: serverTimestamp()
    });
    const found = invoices.find(x => x.id === invId);
    if (found) found.status = nextStatus;
    renderRecap();
    renderInvoiceTable();
    showToast(`Status diperbarui ke ${statusLabel(nextStatus)}.`);
  } catch (error) {
    showToast('Gagal mengubah status.', true);
    handleFirestoreError(error, OperationType.UPDATE, `invoices/${invId}`);
  }
}

async function deleteInvoice(invId) {
  if (!isAdminUser(currentUser)) return;
  try {
    await deleteDoc(doc(db, 'invoices', invId));
    invoices = invoices.filter(x => x.id !== invId);
    pendingDeleteId = null;
    renderRecap();
    renderInvoiceTable();
    showToast('Invoice berhasil dihapus.');
  } catch (error) {
    showToast('Gagal menghapus invoice.', true);
    handleFirestoreError(error, OperationType.DELETE, `invoices/${invId}`);
  }
}

function buildWaInvoiceLink(inv) {
  const targetPhone = normalizePhone(inv.clientPhone || '') || normalizePhone(siteConfig.whatsappNumber || '6288742748277');
  const lines = [
    `*INVOICE ${siteConfig.brandName || 'MZ DIGITAL'}*`,
    `No: ${inv.invoiceNumber}`,
    `Tanggal: ${inv.issueDate}${inv.dueDate ? ` (Jatuh Tempo: ${inv.dueDate})` : ''}`,
    `Status: *${statusLabel(inv.status).toUpperCase()}*`,
    '',
    `Kepada: ${inv.clientName}${inv.clientBusiness ? ` (${inv.clientBusiness})` : ''}`,
    `Layanan: ${inv.packageName}`,
    inv.itemDescription ? `Detail: ${inv.itemDescription}` : '',
    `Qty: ${inv.quantity} x ${formatRupiah(inv.unitPrice)}`,
    inv.discount > 0 ? `Diskon: -${formatRupiah(inv.discount)}` : '',
    `*TOTAL: ${formatRupiah(inv.total)}*`,
    '',
    inv.paymentMethod ? `Pembayaran: ${inv.paymentMethod}` : '',
    siteConfig.paymentInfo ? siteConfig.paymentInfo : '',
    inv.notes ? `\nCatatan: ${inv.notes}` : '',
    '\nTerima kasih telah mempercayakan kebutuhan digital Anda kepada kami 🙏'
  ].filter(Boolean);
  return `https://wa.me/${targetPhone}?text=${encodeURIComponent(lines.join('\n'))}`;
}

function openPrintPreview(inv) {
  activePrintInvoice = inv;
  const subtotal = (Number(inv.quantity) || 1) * (Number(inv.unitPrice) || 0);
  const disc = Number(inv.discount) || 0;
  const sheet = document.getElementById('invPrintSheet');
  sheet.innerHTML = `
    <div class="inv-head">
      <div class="inv-brand-row">
        <div class="inv-brand-logo">MZ</div>
        <div>
          <div style="font-size:20px;font-weight:800;">${esc(siteConfig.brandName || 'MZ DIGITAL')}</div>
          <div style="font-size:12.5px;color:#555;">mzdigital.my.id • WA: +${esc(siteConfig.whatsappNumber || '6288742748277')}</div>
          ${siteConfig.contactEmail ? `<div style="font-size:12px;color:#555;">${esc(siteConfig.contactEmail)}</div>` : ''}
        </div>
      </div>
      <div style="text-align:right;">
        <div style="font-size:22px;font-weight:800;color:#0057FF;">INVOICE</div>
        <div style="font-size:13px;font-weight:700;">${esc(inv.invoiceNumber)}</div>
        <div style="font-size:12px;color:#555;">Tanggal: ${esc(inv.issueDate)}</div>
        ${inv.dueDate ? `<div style="font-size:12px;color:#555;">Jatuh Tempo: ${esc(inv.dueDate)}</div>` : ''}
        <div style="margin-top:6px;"><span class="adm-status ${esc(inv.status)}">${esc(statusLabel(inv.status))}</span></div>
      </div>
    </div>

    <div style="display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;font-size:13.5px;margin-bottom:10px;">
      <div>
        <div style="font-size:11.5px;color:#64748b;font-weight:700;text-transform:uppercase;">Tagihan Kepada</div>
        <div style="font-weight:800;font-size:15px;margin-top:2px;">${esc(inv.clientName)}</div>
        ${inv.clientBusiness ? `<div>${esc(inv.clientBusiness)}</div>` : ''}
        ${inv.clientPhone ? `<div style="color:#555;">WA: ${esc(inv.clientPhone)}</div>` : ''}
      </div>
      <div style="text-align:right;">
        <div style="font-size:11.5px;color:#64748b;font-weight:700;text-transform:uppercase;">Metode Pembayaran</div>
        <div style="font-weight:700;margin-top:2px;">${esc(inv.paymentMethod || 'QRIS / Transfer Bank')}</div>
      </div>
    </div>

    <table class="inv-table">
      <thead>
        <tr>
          <th>Layanan / Deskripsi</th>
          <th style="width:70px;text-align:center;">Qty</th>
          <th style="width:130px;text-align:right;">Harga</th>
          <th style="width:130px;text-align:right;">Subtotal</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>
            <div style="font-weight:700;">${esc(inv.packageName)}</div>
            ${inv.itemDescription ? `<div style="font-size:12.5px;color:#555;margin-top:4px;white-space:pre-line;">${esc(inv.itemDescription)}</div>` : ''}
          </td>
          <td style="text-align:center;">${esc(inv.quantity)}</td>
          <td style="text-align:right;">${esc(formatRupiah(inv.unitPrice))}</td>
          <td style="text-align:right;font-weight:700;">${esc(formatRupiah(subtotal))}</td>
        </tr>
      </tbody>
    </table>

    <div class="inv-totals">
      <div class="inv-totals-row"><span>Subtotal</span><span>${esc(formatRupiah(subtotal))}</span></div>
      ${disc > 0 ? `<div class="inv-totals-row"><span>Diskon</span><span>-${esc(formatRupiah(disc))}</span></div>` : ''}
      <div class="inv-totals-row grand"><span>TOTAL</span><span>${esc(formatRupiah(inv.total))}</span></div>
    </div>

    <div class="inv-paybox"><strong>Info Pembayaran:</strong>\n${esc(siteConfig.paymentInfo || 'QRIS / Transfer Bank — konfirmasi ke WA CS')}</div>
    ${inv.notes ? `<div style="margin-top:12px;font-size:12.5px;color:#444;white-space:pre-line;"><strong>Catatan:</strong> ${esc(inv.notes)}</div>` : ''}
    <div style="margin-top:24px;text-align:center;font-size:11.5px;color:#64748b;">Terima kasih atas kepercayaannya — ${esc(siteConfig.brandName || 'MZ DIGITAL')}</div>
  `;
  document.getElementById('invPrintBackdrop').classList.add('open');
}

// ---------------- Rendering Tables & Monthly Recap ----------------
function renderActionButtons(inv) {
  const isConfirming = pendingDeleteId === inv.id;
  return `
    <div class="adm-actions-row">
      <button class="adm-btn adm-btn-light adm-btn-sm" type="button" data-action="print" data-id="${esc(inv.id)}" title="Cetak / PDF">🖨️</button>
      <button class="adm-btn adm-btn-light adm-btn-sm" type="button" data-action="edit" data-id="${esc(inv.id)}" title="Edit">✏️</button>
      <a class="adm-btn adm-btn-green adm-btn-sm" style="text-decoration:none;" href="${esc(buildWaInvoiceLink(inv))}" target="_blank" rel="noopener noreferrer" title="Kirim WA">📲</a>
      ${isConfirming
        ? `<button class="adm-btn adm-btn-red adm-btn-sm" type="button" data-action="confirm-delete" data-id="${esc(inv.id)}">Hapus?</button>
           <button class="adm-btn adm-btn-light adm-btn-sm" type="button" data-action="cancel-delete" data-id="${esc(inv.id)}">Batal</button>`
        : `<button class="adm-btn adm-btn-red adm-btn-sm" type="button" data-action="ask-delete" data-id="${esc(inv.id)}" title="Hapus">🗑️</button>`
      }
    </div>
  `;
}

function getSelectedRecapList() {
  const m = document.getElementById('recapMonthPicker')?.value || '';
  if (!m) return [...invoices];
  return invoices.filter(inv => inv.monthKey === m);
}

function renderRecap() {
  const monthVal = document.getElementById('recapMonthPicker')?.value || '';
  const list = getSelectedRecapList();
  document.getElementById('recapHeading').textContent = `Rekapan — ${monthLabelId(monthVal || 'all')}`;

  let omzetLunas = 0;
  let totalDp = 0;
  let totalPending = 0;
  let countLunas = 0;
  let countPending = 0;
  let countBatal = 0;
  const byPkg = {};

  for (const inv of list) {
    const t = Number(inv.total) || 0;
    if (inv.status === 'lunas') {
      omzetLunas += t;
      countLunas++;
      const k = inv.packageName || 'Lainnya';
      byPkg[k] = (byPkg[k] || 0) + t;
    } else if (inv.status === 'dp') {
      totalDp += t;
      countPending++;
      const k = inv.packageName || 'Lainnya';
      byPkg[k] = (byPkg[k] || 0) + t;
    } else if (inv.status === 'pending') {
      totalPending += t;
      countPending++;
    } else if (inv.status === 'batal') {
      countBatal++;
    }
  }

  document.getElementById('recapKpis').innerHTML = `
    <div class="adm-kpi primary">
      <div class="adm-kpi-label">Omzet Lunas</div>
      <div class="adm-kpi-value">${esc(formatRupiah(omzetLunas))}</div>
      <div class="adm-kpi-sub">${countLunas} invoice lunas</div>
    </div>
    <div class="adm-kpi">
      <div class="adm-kpi-label">Order DP</div>
      <div class="adm-kpi-value">${esc(formatRupiah(totalDp))}</div>
      <div class="adm-kpi-sub">Total nilai invoice berstatus DP</div>
    </div>
    <div class="adm-kpi">
      <div class="adm-kpi-label">Belum Dibayar (Pending)</div>
      <div class="adm-kpi-value">${esc(formatRupiah(totalPending))}</div>
      <div class="adm-kpi-sub">${countPending} transaksi aktif/pending</div>
    </div>
    <div class="adm-kpi">
      <div class="adm-kpi-label">Total Invoice</div>
      <div class="adm-kpi-value">${list.length}</div>
      <div class="adm-kpi-sub">${countBatal} dibatalkan</div>
    </div>
  `;

  const barsEl = document.getElementById('recapBars');
  const entries = Object.entries(byPkg).sort((a, b) => b[1] - a[1]);
  if (!entries.length) {
    barsEl.innerHTML = '<p style="margin:0;color:#64748b;font-size:13px;">Belum ada omzet lunas atau DP di periode ini.</p>';
  } else {
    const maxVal = entries[0][1] || 1;
    barsEl.innerHTML = entries.map(([name, amt]) => `
      <div class="adm-bar-row">
        <div class="adm-bar-meta">
          <span>${esc(name)}</span>
          <span>${esc(formatRupiah(amt))}</span>
        </div>
        <div class="adm-bar-track">
          <div class="adm-bar-fill" style="width:${Math.max(4, Math.round((amt / maxVal) * 100))}%"></div>
        </div>
      </div>
    `).join('');
  }

  const tbody = document.getElementById('recapTableBody');
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#64748b;padding:22px;">Belum ada invoice di periode ini.</td></tr>';
  } else {
    tbody.innerHTML = list.map(inv => `
      <tr>
        <td><b>${esc(inv.invoiceNumber)}</b></td>
        <td>${esc(inv.issueDate)}</td>
        <td>${esc(inv.clientName)}${inv.clientBusiness ? `<br><small style="color:#64748b">${esc(inv.clientBusiness)}</small>` : ''}</td>
        <td>${esc(inv.packageName)}</td>
        <td><b>${esc(formatRupiah(inv.total))}</b></td>
        <td>
          <select data-action="status" data-id="${esc(inv.id)}" class="adm-status ${esc(inv.status)}" style="border:0;cursor:pointer;">
            ${['lunas', 'dp', 'pending', 'batal'].map(s => `<option value="${s}" ${inv.status === s ? 'selected' : ''}>${statusLabel(s)}</option>`).join('')}
          </select>
        </td>
        <td>${renderActionButtons(inv)}</td>
      </tr>
    `).join('');
  }
}

function renderInvoiceTable() {
  const q = String(document.getElementById('invSearch')?.value || '').toLowerCase().trim();
  const st = String(document.getElementById('invFilterStatus')?.value || '');
  const list = invoices.filter(inv => {
    if (st && inv.status !== st) return false;
    if (q) {
      const hay = `${inv.invoiceNumber} ${inv.clientName} ${inv.clientBusiness} ${inv.packageName}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const tbody = document.getElementById('invTableBody');
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#64748b;padding:22px;">Tidak ada invoice ditemukan.</td></tr>';
    return;
  }
  tbody.innerHTML = list.map(inv => `
    <tr>
      <td><b>${esc(inv.invoiceNumber)}</b></td>
      <td>${esc(inv.issueDate)}</td>
      <td>${esc(inv.clientName)}${inv.clientBusiness ? `<br><small style="color:#64748b">${esc(inv.clientBusiness)}</small>` : ''}</td>
      <td>${esc(inv.packageName)}</td>
      <td><b>${esc(formatRupiah(inv.total))}</b></td>
      <td>
        <select data-action="status" data-id="${esc(inv.id)}" class="adm-status ${esc(inv.status)}" style="border:0;cursor:pointer;">
          ${['lunas', 'dp', 'pending', 'batal'].map(s => `<option value="${s}" ${inv.status === s ? 'selected' : ''}>${statusLabel(s)}</option>`).join('')}
        </select>
      </td>
      <td>${renderActionButtons(inv)}</td>
    </tr>
  `).join('');
}

function exportRecapCsv() {
  const list = getSelectedRecapList();
  if (!list.length) return showToast('Tidak ada data invoice untuk diexport.', true);
  const monthVal = document.getElementById('recapMonthPicker')?.value || 'semua-bulan';
  const headers = ['No Invoice', 'Tanggal', 'Jatuh Tempo', 'Klien', 'Brand', 'WA Klien', 'Layanan', 'Qty', 'Harga Satuan', 'Diskon', 'Total', 'Status', 'Metode Bayar', 'Catatan'];
  const rows = list.map(inv => [
    inv.invoiceNumber, inv.issueDate, inv.dueDate, inv.clientName, inv.clientBusiness,
    inv.clientPhone, inv.packageName, inv.quantity, inv.unitPrice, inv.discount,
    inv.total, statusLabel(inv.status), inv.paymentMethod, inv.notes
  ].map(csvSafeCell).join(','));
  const csv = '\uFEFF' + [headers.map(csvSafeCell).join(','), ...rows].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `rekapan-mzdigital-${monthVal}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast('✅ File CSV rekapan berhasil diunduh.');
}

// ---------------- Event Bindings ----------------
function bindUIEvents() {
  document.getElementById('openAdminBtn')?.addEventListener('click', openAuthModal);
  document.getElementById('admAuthClose')?.addEventListener('click', () => {
    document.getElementById('admAuthBackdrop').classList.remove('open');
  });
  document.getElementById('admPinSubmit')?.addEventListener('click', handlePinSubmit);
  document.getElementById('admPinInput')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') handlePinSubmit();
  });
  document.getElementById('admGoogleBtn')?.addEventListener('click', handleGoogleLogin);
  document.getElementById('admSwitchAcctBtn')?.addEventListener('click', async () => {
    await signOut(auth);
    await handleGoogleLogin();
  });

  document.getElementById('admClosePanelBtn')?.addEventListener('click', () => {
    document.getElementById('admOverlay').classList.remove('open');
  });
  document.getElementById('admLogoutBtn')?.addEventListener('click', async () => {
    pinVerified = false;
    await signOut(auth);
    document.getElementById('admOverlay').classList.remove('open');
    showToast('Anda telah keluar dari panel admin.');
  });

  document.querySelectorAll('.adm-tab').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('recapMonthPicker')?.addEventListener('change', renderRecap);
  document.getElementById('recapAllBtn')?.addEventListener('click', () => {
    document.getElementById('recapMonthPicker').value = '';
    renderRecap();
  });
  document.getElementById('recapExportCsvBtn')?.addEventListener('click', exportRecapCsv);
  document.getElementById('recapNewInvBtn')?.addEventListener('click', () => {
    resetInvoiceForm();
    switchTab('invoice');
  });

  document.getElementById('invPkgPreset')?.addEventListener('change', e => {
    const k = e.target.value;
    if (!k || !siteConfig[k]) return;
    const p = siteConfig[k];
    document.getElementById('invPackageName').value = p.name || '';
    document.getElementById('invUnitPrice').value = String(p.priceNumber || 0);
    document.getElementById('invDescription').value = Array.isArray(p.features) ? p.features.join(', ') : '';
    updateLiveTotal();
  });

  ['invQty', 'invUnitPrice', 'invDiscount'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', updateLiveTotal);
  });
  document.getElementById('invIssueDate')?.addEventListener('change', e => {
    if (!editingInvoiceId) {
      document.getElementById('invNumber').value = generateInvoiceNumber(e.target.value);
    }
  });
  document.getElementById('invResetBtn')?.addEventListener('click', resetInvoiceForm);
  document.getElementById('invForm')?.addEventListener('submit', e => {
    e.preventDefault();
    saveInvoice(false);
  });
  document.getElementById('invSaveAndPrintBtn')?.addEventListener('click', () => saveInvoice(true));

  document.getElementById('invSearch')?.addEventListener('input', renderInvoiceTable);
  document.getElementById('invFilterStatus')?.addEventListener('change', renderInvoiceTable);

  document.getElementById('pageConfigForm')?.addEventListener('submit', handleSavePage);
  document.getElementById('contactForm')?.addEventListener('submit', handleSaveContact);
  document.getElementById('changePinForm')?.addEventListener('submit', handleChangePin);

  // Delegated actions for both Recap and Invoice tables
  ['recapTableBody', 'invTableBody'].forEach(tbodyId => {
    const tbody = document.getElementById(tbodyId);
    tbody?.addEventListener('click', e => {
      const btn = e.target.closest('[data-action]');
      if (!btn || btn.tagName === 'SELECT') return;
      const action = btn.dataset.action;
      const id = btn.dataset.id;
      const inv = invoices.find(x => x.id === id);
      if (action === 'print' && inv) openPrintPreview(inv);
      if (action === 'edit' && inv) loadInvoiceToForm(inv);
      if (action === 'ask-delete') { pendingDeleteId = id; renderRecap(); renderInvoiceTable(); }
      if (action === 'cancel-delete') { pendingDeleteId = null; renderRecap(); renderInvoiceTable(); }
      if (action === 'confirm-delete') deleteInvoice(id);
    });
    tbody?.addEventListener('change', e => {
      const sel = e.target.closest('select[data-action="status"]');
      if (!sel) return;
      quickUpdateStatus(sel.dataset.id, sel.value);
    });
  });

  // Printable preview toolbar
  document.getElementById('invPrintCloseBtn')?.addEventListener('click', () => {
    document.getElementById('invPrintBackdrop').classList.remove('open');
  });
  document.getElementById('invPrintNowBtn')?.addEventListener('click', () => window.print());
  document.getElementById('invPrintWaBtn')?.addEventListener('click', () => {
    if (!activePrintInvoice) return;
    const url = buildWaInvoiceLink(activePrintInvoice);
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  });
}

// ---------------- Bootstrap ----------------
async function bootstrap() {
  injectAdminDOM();
  try {
    const cfg = await fetch('/firebase-applet-config.json', { cache: 'no-store' }).then(r => r.json());
    app = getApps().length ? getApp() : initializeApp(cfg);
    auth = getAuth(app);
    db = getFirestore(app, cfg.firestoreDatabaseId);
    googleProvider = new GoogleAuthProvider();
    googleProvider.setCustomParameters({ prompt: 'select_account' });

    testConnection();
    await loadPublicSiteConfig();

    onAuthStateChanged(auth, async user => {
      currentUser = user;
      authReady = true;
      if (isAdminUser(user)) {
        await loadAdminPinHash();
      }
    });
  } catch (error) {
    console.error('Firebase init error:', error);
  }
}

bootstrap();
