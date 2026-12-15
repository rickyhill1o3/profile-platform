
function parseMultiSkuValue(rawValue) {
    if (!rawValue) return [];
    return String(rawValue)
        .split(/[\n,]+/)
        .map((value) => value.trim())
        .filter(Boolean);
}

function getProductSkuUnitCount(product) {
    if (!product || !product.sku) return 1;
    return Math.max(1, parseMultiSkuValue(product.sku).length);
}

function countSelectedStoreSkuUnits(site) {
    const selected = storeSelectedProductIds[site] || new Set();
    const products = storeProductCache[site] || [];
    return products.reduce((total, product) => {
        return selected.has(String(product.id)) ? total + getProductSkuUnitCount(product) : total;
    }, 0);
}


function migrateLegacyMultiSkuSelections(site, products) {
    if (!Array.isArray(products)) return products;

    const selectedSingles = new Set(
        products
            .filter((p) => p.selected)
            .map((p) => String(p.sku || '').trim())
    );

    products.forEach((product) => {
        const parts = parseMultiSkuValue(product.sku);

        if (parts.length > 1) {
            const matched = parts.some((sku) => selectedSingles.has(String(sku).trim()));

            if (matched) {
                product.selected = true;

                products.forEach((single) => {
                    if (single.id === product.id) return;

                    const singleSku = String(single.sku || '').trim();

                    if (parts.includes(singleSku)) {
                        single.selected = false;
                    }
                });
            }
        }
    });

    return products;
}

function dedupeMultiSkuProducts(products) {
    if (!Array.isArray(products)) return [];
    const groupedSkus = new Set();
    products.forEach((product) => {
        const parts = parseMultiSkuValue(product.sku);
        if (parts.length > 1) parts.forEach((sku) => groupedSkus.add(sku));
    });
    return products.filter((product) => {
        const parts = parseMultiSkuValue(product.sku);
        if (parts.length > 1) return true;
        return !groupedSkus.has(String(product.sku || '').trim());
    });
}


function parseMultiSkuValue(rawValue) {
    if (!rawValue) return [];

    return rawValue
        .split(/[\n,]+/)
        .map(v => v.trim())
        .filter(Boolean);
}

function countEffectiveSkus(product) {
    if (!product) return 0;

    if (Array.isArray(product.multiSkus) && product.multiSkus.length) {
        return product.multiSkus.length;
    }

    if (typeof product.sku === 'string') {
        return parseMultiSkuValue(product.sku).length || 1;
    }

    return 1;
}

const API =
    window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1"
        ? "http://localhost:3000"
        : "https://profile-platform.onrender.com";

const PASSWORD_RESET_SESSION_KEY = 'shore_shack_password_reset_token';

function isResetPasswordPath(pathname = window.location.pathname || '') {
    return /(?:^|\/)reset-password(?:\.html)?\/?$/i.test(String(pathname || ''));
}

function jwtPurpose(value = '') {
    try {
        const payload = String(value || '').split('.')[1] || '';
        if (!payload) return '';
        const normalized = payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '=');
        return String(JSON.parse(atob(normalized))?.purpose || '');
    } catch (_) {
        return '';
    }
}

function capturePasswordResetToken() {
    if (!isResetPasswordPath()) return '';
    const searchParams = new URLSearchParams(window.location.search || '');
    const rawHash = String(window.location.hash || '').replace(/^#/, '');
    const hashParams = new URLSearchParams(rawHash.includes('?') ? rawHash.slice(rawHash.indexOf('?') + 1) : rawHash);
    const misplacedLoginToken = String(localStorage.getItem('token') || '');
    let resetToken = searchParams.get('reset_token') || searchParams.get('token') || hashParams.get('reset_token') || hashParams.get('token') || '';

    // Older versions consumed the reset JWT as if it were a login token and moved it to localStorage.
    // Recover only a JWT explicitly signed for password_reset; never treat a real login token as a reset token.
    if (!resetToken && jwtPurpose(misplacedLoginToken) === 'password_reset') resetToken = misplacedLoginToken;
    if (!resetToken) resetToken = String(sessionStorage.getItem(PASSWORD_RESET_SESSION_KEY) || '');

    if (resetToken) {
        sessionStorage.setItem(PASSWORD_RESET_SESSION_KEY, resetToken);
        if (misplacedLoginToken === resetToken || jwtPurpose(misplacedLoginToken) === 'password_reset') {
            localStorage.removeItem('token');
        }
        if (window.location.search || window.location.hash) {
            window.history.replaceState({}, document.title, window.location.pathname || 'reset-password.html');
        }
    }
    return resetToken;
}

const pagePasswordResetToken = capturePasswordResetToken();

function consumeOAuthRedirectParams() {
    const params = new URLSearchParams(window.location.search || '');
    const tokenValue = params.get('token');
    const errorValue = params.get('error');
    if (tokenValue && !isResetPasswordPath()) {
        localStorage.token = tokenValue;
        const cleanUrl = window.location.pathname || 'dashboard.html';
        window.history.replaceState({}, document.title, cleanUrl);
    }
    if (errorValue) {
        const msg = document.getElementById('error') || document.getElementById('userSettingsMessage');
        if (msg) msg.textContent = errorValue;
    }
}

function startDiscordOAuth(mode = 'login') {
    const params = new URLSearchParams({ mode });
    if (mode === 'signup') {
        const inviteInput = document.getElementById('invite');
        const inviteCode = String(inviteInput?.value || '').trim();
        if (!inviteCode) {
            const msg = document.getElementById('error');
            if (msg) msg.textContent = 'Enter your invite code before signing up with Discord.';
            return;
        }
        params.set('invite_code', inviteCode);
    }
    if (mode === 'connect') {
        const saved = token();
        if (!saved) {
            window.location.href = 'login.html';
            return;
        }
        params.set('token', saved);
    }
    window.location.href = `${API}/auth/discord/start?${params.toString()}`;
}

function userDisplayName(user = {}) {
    const discord = String(user.discord_display_name || user.discord_username || user.discord_name || '').trim();
    const email = String(user.email || user.user_email || '').trim();
    if (discord && email) return `${discord} (${email})`;
    return email || discord || user.id || user.user_id || '-';
}

function userExportDisplayName(user = {}) {
    const discord = String(user.discord_display_name || user.discord_username || '').trim();
    const email = String(user.user_email || user.email || '').trim();
    if (discord && email) return `${discord} (${email})`;
    return email || discord || user.user_id || '-';
}

let invitePage = 1;
let usersPage = 1;
const PAGE_SIZE = 10;


let profileImportBound = false;
let raffleBuilderBound = false;
let allDashboardProfiles = [];
let profileGroupFilters = { all: '', general: '', walmart: '', target: '', samsclub: '', costco: '', amazon: '', bandai: '', crunchyroll: '', pokemoncenter: '', raffle: '' };
let targetProfileHealthFilter = 'all';
let targetPhysicalAddressFilter = '';
let targetProfileHealthCache = { data: null, loadedAt: 0 };
let pokemonCenterProfileHealthFilter = 'all';
let pokemonCenterPhysicalAddressFilter = '';
let pokemonCenterProfileHealthCache = { data: null, loadedAt: 0 };
let selectedProfileIds = new Set();
let visibleDashboardProfileIdsByGroup = new Map();

consumeOAuthRedirectParams();

const PUBLIC_PATHS = new Set(["/", "/index.html", "/guide", "/guide.html", "/login", "/login.html", "/signup", "/signup.html", "/forgot-password", "/forgot-password.html", "/reset-password", "/reset-password.html"]);

function currentPathname() {
    return window.location.pathname || "/";
}

function requireAuthForPrivatePages() {
    const path = currentPathname();
    const isPublic = PUBLIC_PATHS.has(path) || path.includes("guide") || path.endsWith("index.html") || path === "/";
    if (!isPublic && !token()) {
        window.location.replace("login.html");
        return false;
    }
    return true;
}

function escapeHTML(value) {
    return String(value || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function formatMoney(value) {
    const n = Number(value);
    return Number.isFinite(n) ? "$" + n.toFixed(2) : "—";
}

function formatCredits(value) {
    const n = Number(value);
    return Number.isFinite(n) ? `${Math.round(n)} credits` : "0 credits";
}

function parseCountdownProductCredits(textValue) {
    return String(textValue || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
        const [product_id, credit_cost] = line.split('|').map((part) => String(part || '').trim());
        return { product_id, credit_cost: Number(credit_cost || 0) };
    }).filter((row) => row.product_id);
}

function formatCountdownProductCredits(rows) {
    return (Array.isArray(rows) ? rows : []).map((row) => {
        const product = row.catalog_products || {};
        const label = product.product_name || product.sku || row.product_id;
        return `${row.product_id}|${Number(row.credit_cost || 0)}${label ? `  # ${label}` : ''}`;
    }).join("\n");
}

function formatDateTime(value) {
    if (!value) return '—';
    try {
        return new Date(value).toLocaleString();
    } catch {
        return String(value);
    }
}


function token() {
    return localStorage.getItem("token");
}

let dashboardPaymentAlertTimer = null;
function dashboardPaymentAlertRetailer(alert) {
    return String(alert?.store || '').toLowerCase() === 'target' ? 'Target' : 'Pokémon Center';
}
function dashboardPaymentAlertHelp(alert) {
    if (dashboardPaymentAlertRetailer(alert) === 'Target') {
        return `Order payment must be updated before Target auto-cancels it${alert.deadline_text ? ` on ${escapeHTML(alert.deadline_text)}` : ''}.`;
    }
    return `<b>No order number was included.</b> Check every matching preorder in ${escapeHTML(alert.mailbox_email || 'this mailbox')}.`;
}
function showDashboardPaymentAlertFailure(message) {
    const center = document.getElementById('dashboardPaymentAlertCenter');
    const list = document.getElementById('dashboardPaymentAlertList');
    const count = document.getElementById('dashboardPaymentAlertCount');
    const heading = document.getElementById('dashboardPaymentAlertHeading');
    if (!center || !list || !count) return;
    center.hidden = false;
    count.textContent = '!';
    if (heading) heading.textContent = 'Payment alerts need attention';
    list.innerHTML = `<article class="account-payment-alert-item"><h3>The payment-warning feed could not load</h3><p>${escapeHTML(message || 'Refresh the page or contact the website administrator.')}</p></article>`;
}
async function loadDashboardRetailerPaymentAlerts() {
    const center = document.getElementById('dashboardPaymentAlertCenter');
    const list = document.getElementById('dashboardPaymentAlertList');
    const count = document.getElementById('dashboardPaymentAlertCount');
    if (!center || !list || !count || !token()) return;
    const response = await fetch(API + '/orders/account-alerts', { headers:{ Authorization:'Bearer ' + token() } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        const message = data.error || 'Payment alerts could not be loaded.';
        showDashboardPaymentAlertFailure(message);
        throw new Error(message);
    }
    if (data.migration_required) {
        showDashboardPaymentAlertFailure('The retailer payment-alert database migration must be installed before warnings can be displayed.');
        return;
    }
    const alerts = Array.isArray(data.alerts) ? data.alerts : [];
    const wasHidden = center.hidden;
    center.hidden = alerts.length === 0;
    count.textContent = String(alerts.length);
    const heading = document.getElementById('dashboardPaymentAlertHeading');
    if (heading) heading.textContent = 'Payment information needs attention';
    document.title = alerts.length ? `(${alerts.length}) Payment action required · User Dashboard` : 'User Dashboard';
    list.innerHTML = alerts.map(alert => `<article class="account-payment-alert-item"><p class="eyebrow">${escapeHTML(dashboardPaymentAlertRetailer(alert))}</p><h3>${escapeHTML(alert.product_hint || 'Order payment needs attention')}</h3><div class="account-payment-alert-meta"><div><small>Received by mailbox</small><b>${escapeHTML(alert.mailbox_email || 'Unknown mailbox')}</b></div><div><small>Update payment by</small><b>${escapeHTML(alert.deadline_text || 'Open the email for the deadline')}</b></div><div><small>Warning received</small><b>${alert.received_at ? formatDateTime(alert.received_at) : '—'}</b>${Number(alert.reminder_count || 1) > 1 ? `<br><small>${Number(alert.reminder_count)} reminders received</small>` : ''}</div></div><p>${dashboardPaymentAlertHelp(alert)}</p><div class="account-payment-alert-actions">${alert.action_url ? `<a class="btn account-payment-alert-action" href="${escapeHTML(alert.action_url)}" target="_blank" rel="noopener noreferrer">Update payment on ${escapeHTML(dashboardPaymentAlertRetailer(alert))}</a>` : ''}<button class="btn" type="button" onclick="openDashboardPaymentAlertEmail('${escapeHTML(alert.id)}')">View payment email</button><button class="btn" type="button" onclick="resolveDashboardPaymentAlert('${escapeHTML(alert.id)}')">Mark fixed — payment updated</button></div></article>`).join('');
    if (wasHidden && alerts.length) requestAnimationFrame(() => center.focus({ preventScroll:false }));

    let seen = [];
    try { seen = JSON.parse(sessionStorage.getItem('retailerPaymentAlertIds') || '[]'); } catch (_) { }
    const known = new Set(Array.isArray(seen) ? seen : []);
    const fresh = alerts.filter(alert => alert?.id && !known.has(String(alert.id)));
    if (fresh.length && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const first = fresh[0];
        new Notification(`${dashboardPaymentAlertRetailer(first)} payment action required`, { body:`${first.mailbox_email || 'Mailbox'} · ${first.product_hint || 'Order payment needs attention'}` });
    }
    try { sessionStorage.setItem('retailerPaymentAlertIds', JSON.stringify(alerts.map(alert => String(alert.id)).filter(Boolean))); } catch (_) { }
}

window.openDashboardPaymentAlertEmail = async function (id) {
    const response = await fetch(API + `/orders/account-alerts/${encodeURIComponent(id)}/email`, { headers:{ Authorization:'Bearer ' + token() } });
    const html = await response.text();
    if (!response.ok) return alert(html || 'The payment email could not be opened.');
    const popup = window.open('', '_blank');
    popup.document.open(); popup.document.write(html); popup.document.close();
};

window.resolveDashboardPaymentAlert = async function (id) {
    if (!confirm('Only dismiss this warning after the payment information has been updated or the retailer order has been canceled. Continue?')) return;
    const response = await fetch(API + `/orders/account-alerts/${encodeURIComponent(id)}/resolve`, {
        method:'POST', headers:{ 'Content-Type':'application/json', Authorization:'Bearer ' + token() }, body:'{}'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return alert(data.error || 'The payment warning could not be resolved.');
    await loadDashboardRetailerPaymentAlerts();
};

function currentUser() {
    try {
        return JSON.parse(localStorage.getItem("user") || "null");
    } catch {
        return null;
    }
}

async function refreshCurrentUserFromServer() {
    const savedToken = token();
    if (!savedToken) return null;

    try {
        const res = await fetch(API + "/auth/me", {
            headers: {
                Authorization: "Bearer " + savedToken
            }
        });

        const data = await res.json();

        if (data.error || !data.user) {
            return null;
        }

        localStorage.user = JSON.stringify(data.user);
        return data.user;
    } catch {
        return null;
    }
}

function isAdminRole(role) {
    return role === "admin" || role === "super_admin";
}

function isSuperAdmin() {
    return currentUser()?.role === "super_admin";
}

function canManageCatalog() {
    return isSuperAdmin();
}

function syncSuperAdminStorefrontLink() {
    const link = document.getElementById("storefrontAdminLink");
    if (link) link.style.display = isSuperAdmin() ? "inline-flex" : "none";
}

function logout() {
    localStorage.clear();
    location = "login.html";
}

function openAdminPanel() {
    location = "admin.html";
}

function openStoreAdmin() {
    location = "admin-store.html";
}

function openUserDashboard() {
    location = "dashboard.html";
}

function goToChangePassword() {
    location = "change-password.html";
}

function togglePasswordVisibility(inputId, buttonEl) {
    const input = document.getElementById(inputId);
    if (!input) return;

    const isPassword = input.type === "password";
    input.type = isPassword ? "text" : "password";

    if (buttonEl) {
        buttonEl.textContent = isPassword ? "Hide" : "Show";
    }
}

function scrollToSection(id) {
    const el = document.getElementById(id);
    if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
}

function maskCard(cardNumber, fallbackLast4 = "") {
    const digits = (cardNumber || "").replace(/\D/g, "");
    const last4 = digits.slice(-4) || fallbackLast4 || "----";
    return "**** **** **** " + last4;
}


function selectedAccountType() {
    const assignments = selectedStoreAssignments();
    if (assignments.length) return assignments[0];
    const el = document.getElementById("account_type");
    return el ? el.value : "general";
}

function selectedStoreAssignments() {
    return Array.from(document.querySelectorAll('input[name="assigned_stores"]:checked'))
        .map((input) => String(input.value || '').trim().toLowerCase())
        .filter(Boolean);
}

function updateStoreProfileGuidance() {
    const selected = new Set(selectedStoreAssignments());
    document.querySelectorAll('[data-store-guidance]').forEach((notice) => {
        const store = String(notice.dataset.storeGuidance || '').toLowerCase();
        notice.style.display = selected.has(store) ? 'block' : 'none';
    });
}

function setStoreAssignments(stores = []) {
    const clean = Array.isArray(stores) ? stores.map((store) => String(store || '').toLowerCase()) : [];
    document.querySelectorAll('input[name="assigned_stores"]').forEach((input) => {
        input.checked = clean.includes(String(input.value || '').toLowerCase());
    });
    const accountType = document.getElementById("account_type");
    if (accountType) {
        accountType.value = clean[0] || "general";
    }
    updateStoreProfileGuidance();
}

function profileAssignedStores(profile = {}) {
    if (Array.isArray(profile.store_assignments) && profile.store_assignments.length) {
        return profile.store_assignments.map((store) => String(store || '').toLowerCase());
    }
    if (Array.isArray(profile.profile_store_assignments) && profile.profile_store_assignments.length) {
        return profile.profile_store_assignments.map((row) => String(row.store || '').toLowerCase());
    }
    return [String(profile.account_type || 'general').toLowerCase()];
}

function profileInGroup(profile, group) {
    const cleanGroup = String(group || '').toLowerCase();
    if (cleanGroup === 'all' || cleanGroup === 'profiles') return true;
    return profileAssignedStores(profile).includes(cleanGroup);
}

const STORE_CREDENTIAL_CONFIG = {
    target: { label: 'Target', method: 'imap', help: 'Target uses email, account password, and Gmail app password / IMAP.' },
    walmart: { label: 'Walmart', method: 'imap', help: 'Walmart uses email, account password, and Gmail app password / IMAP.' },
    samsclub: { label: "Sam's Club", method: 'imap', help: "Sam's Club uses email, account password, and Gmail app password / IMAP." },
    costco: { label: 'Costco', method: 'imap', help: 'Costco uses login email, account password, and email app password / IMAP for order emails.', imapLabel: 'Costco Email App Password / IMAP' },
    amazon: { label: 'Amazon', method: 'amazon2fa_imap', help: 'Amazon uses email, password, authenticator / 2FA secret, and IMAP or AYCD for email-confirmed checkout billing.' },
    bandai: { label: 'Premium Bandai', method: 'imap', help: 'Premium Bandai uses login email, account password, and Gmail app password / IMAP.' },
    crunchyroll: { label: 'Crunchyroll', method: 'password', help: 'Crunchyroll uses email and password only.' },
    pokemoncenter: { label: 'Pokémon Center', method: 'guest_imap', help: 'Pokémon Center uses guest checkout. Save the checkout email and its email app password / IMAP; no Pokémon Center account password is needed.', imapLabel: 'Pokémon Center Email App Password / IMAP' }
};

function profileStoreCredentials(profile = {}, store = '') {
    const key = String(store || '').toLowerCase();
    const fromMap = profile.store_credentials && profile.store_credentials[key];
    if (fromMap) return fromMap;
    const accounts = Array.isArray(profile.accounts) ? profile.accounts : [];
    const matchingAccount = accounts.find((acct) => String(acct.provider || '').toLowerCase() === key);
    if (matchingAccount) return matchingAccount;
    if (key === 'pokemoncenter') {
        return { store: key, login_email: profile.addresses?.[0]?.email || '' };
    }
    return accounts[0] || {};
}

function firstSavedImapAppPassword(profile = {}, existingValues = {}) {
    const imapStores = Object.entries(STORE_CREDENTIAL_CONFIG)
        .filter(([, cfg]) => ['imap', 'guest_imap', 'amazon2fa_imap'].includes(cfg.method))
        .map(([store]) => store);

    for (const store of imapStores) {
        const current = existingValues[store] || {};
        const value = String(current.gmail_app_password || '').trim();
        if (value) return value;
    }

    for (const store of imapStores) {
        const saved = profileStoreCredentials(profile || {}, store) || {};
        const value = String(saved.gmail_app_password || '').trim();
        if (value) return value;
    }

    const account = Array.isArray(profile?.accounts) ? profile.accounts.find((acct) => String(acct.gmail_app_password || '').trim()) : null;
    return String(account?.gmail_app_password || profile?.gmail_app_password || '').trim();
}

function storeCredentialBlock(store, values = {}) {
    const cfg = STORE_CREDENTIAL_CONFIG[store];
    if (!cfg) return '';
    const prefix = `store_${store}`;
    const loginEmail = escapeHTML(values.login_email || '');
    const loginPassword = escapeHTML(values.login_password || '');
    const gmailAppPassword = escapeHTML(values.gmail_app_password || '');
    const useAycdInbox = !!values.use_aycd_inbox;
    const amazonSecret = escapeHTML(values.amazon_2fa_secret || values.two_fa_secret || '');
    const sharedEmail = escapeHTML(document.getElementById('email')?.value || '');

    let extra = '';
    if (['imap', 'guest_imap', 'amazon2fa_imap'].includes(cfg.method)) {
        const imapHelpId = `${prefix}_gmail_app_password_help`;
        const imapLabel = escapeHTML(cfg.imapLabel || `${cfg.label} Gmail App Password / IMAP`);
        extra = `
            <div class="field field--full">
                <label for="${prefix}_gmail_app_password">
                    ${imapLabel}
                    <button class="help-link-button" type="button" data-toggle-help="${imapHelpId}">What is this?</button>
                </label>
                <input class="input" id="${prefix}_gmail_app_password" type="password" value="${gmailAppPassword}" placeholder="Email app password / IMAP password" autocomplete="new-password" />
                <div class="setup-step-actions" style="margin-top:8px;align-items:center;">
                    <button class="btn" type="button" data-test-imap="${store}">Test IMAP Connection</button>
                    <span id="${prefix}_imap_test_status" class="form-help" aria-live="polite"></span>
                </div>
                <div class="inline-help-card" id="${imapHelpId}" hidden>
                    Use the app password or IMAP password required by this email provider. For Gmail, turn on 2-Step Verification, create an <strong>App password</strong>, and paste the 16-character code here. Outlook/Hotmail may use its own app-password or IMAP authorization flow.
                </div>
            </div>`;
    }
    if (cfg.method === 'amazon2fa_imap') {
        extra += `
            <div class="field field--full">
                <label for="${prefix}_amazon_2fa_secret">Amazon Authenticator / 2FA Secret</label>
                <input class="input" id="${prefix}_amazon_2fa_secret" value="${amazonSecret}" placeholder="Amazon Authenticator Secret" />
            </div>`;
    }

    if (['imap', 'guest_imap', 'amazon2fa_imap'].includes(cfg.method)) {
        extra += `
            <div class="field field--full aycd-profile-option">
                <label class="checkbox-row" for="${prefix}_use_aycd_inbox">
                    <input id="${prefix}_use_aycd_inbox" type="checkbox" ${useAycdInbox ? 'checked' : ''} />
                    <span>
                        <strong>Use AYCD Unified Inbox for order emails</strong>
                        <small>Choose this when this login email is already inside the super-admin AYCD Inbox. A separate Gmail app password is not required for order tracking.</small>
                    </span>
                </label>
            </div>`;
    }

    const passwordFields = cfg.method === 'guest_imap' ? '' : `
                <div class="field">
                    <label for="${prefix}_login_password">${cfg.label} Password</label>
                    <input class="input" id="${prefix}_login_password" type="password" value="${loginPassword}" placeholder="Account Password" />
                </div>
                <div class="field field-actions">
                    <label>&nbsp;</label>
                    <button class="btn" type="button" onclick="togglePasswordVisibility('${prefix}_login_password', this)">Show</button>
                </div>`;

    return `
        <section class="credential-store-card" data-store-credential-card="${store}">
            <div class="panel-header">
                <div>
                    <h4>${cfg.method === 'guest_imap' ? `${cfg.label} Guest Checkout Email` : `${cfg.label} Login`}</h4>
                    <p class="form-help">${cfg.help}</p>
                </div>
            </div>
            <div class="form-grid">
                <div class="field field--full">
                    <label for="${prefix}_login_email">${cfg.method === 'guest_imap' ? `${cfg.label} Checkout Email` : `${cfg.label} Login Email`}</label>
                    <input class="input" id="${prefix}_login_email" value="${loginEmail || sharedEmail}" placeholder="${cfg.method === 'guest_imap' ? 'Guest checkout email' : 'Login Email'}" />
                </div>
                ${passwordFields}
                ${extra}
            </div>
        </section>`;
}

function toggleAccountCredentialFields(profile = null) {
    const section = document.getElementById("accountCredentialsSection");
    const container = document.getElementById("storeCredentialFields");
    if (!section || !container) return;

    const existingValues = collectStoreCredentials(Object.keys(STORE_CREDENTIAL_CONFIG));
    const type = selectedAccountType();
    const assignments = selectedStoreAssignments();
    const activeStores = assignments.length ? assignments : [type];
    const storesNeedingCredentials = activeStores.filter((store) => STORE_CREDENTIAL_CONFIG[store]);

    section.style.display = storesNeedingCredentials.length ? "block" : "none";
    const sharedGmailAppPassword = firstSavedImapAppPassword(profile || {}, existingValues);
    container.innerHTML = storesNeedingCredentials.map((store) => {
        const saved = profileStoreCredentials(profile || {}, store);
        const current = existingValues[store] || {};
        const values = Object.assign({}, saved, Object.fromEntries(Object.entries(current).filter(([, value]) => value)));
        if (['imap', 'guest_imap', 'amazon2fa_imap'].includes(STORE_CREDENTIAL_CONFIG[store]?.method) && !String(values.gmail_app_password || '').trim() && sharedGmailAppPassword) {
            values.gmail_app_password = sharedGmailAppPassword;
        }
        return storeCredentialBlock(store, values);
    }).join('');
}

function collectStoreCredentials(assignedStores = []) {
    const out = {};
    assignedStores.forEach((store) => {
        store = String(store || '').toLowerCase();
        if (!STORE_CREDENTIAL_CONFIG[store]) return;
        const prefix = `store_${store}`;
        out[store] = {
            store,
            login_email: document.getElementById(`${prefix}_login_email`)?.value.trim() || '',
            login_password: document.getElementById(`${prefix}_login_password`)?.value.trim() || '',
            gmail_app_password: (document.getElementById(`${prefix}_gmail_app_password`)?.value || '').replace(/\s+/g, ''),
            amazon_2fa_secret: document.getElementById(`${prefix}_amazon_2fa_secret`)?.value.trim() || '',
            use_aycd_inbox: !!document.getElementById(`${prefix}_use_aycd_inbox`)?.checked
        };
    });
    return out;
}

function credentialStatusForStore(profile = {}, store = '') {
    const cfg = STORE_CREDENTIAL_CONFIG[store];
    if (!cfg) return 'No login needed';
    const creds = profileStoreCredentials(profile, store);
    const hasEmail = !!String(creds.login_email || '').trim();
    const hasPassword = !!String(creds.login_password || '').trim();
    const hasImap = !!String(creds.gmail_app_password || '').trim();
    const usesAycd = !!creds.use_aycd_inbox;
    const has2fa = !!String(creds.amazon_2fa_secret || creds.two_fa_secret || '').trim();
    if (cfg.method === 'imap') return hasEmail && hasPassword && (hasImap || usesAycd) ? 'Login complete' : 'Missing login info';
    if (cfg.method === 'guest_imap') return hasEmail && (hasImap || usesAycd) ? 'Login complete' : 'Missing login info';
    if (cfg.method === 'amazon2fa_imap') return hasEmail && hasPassword && has2fa && (hasImap || usesAycd) ? 'Login complete' : 'Missing login info';
    return hasEmail && hasPassword ? 'Login complete' : 'Missing login info';
}


/* ================= LOGIN ================= */

const loginForm = document.getElementById("loginForm");
if (loginForm) {
    loginForm.onsubmit = async (e) => {
        e.preventDefault();

        try {
            const res = await fetch(API + "/auth/login", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    email: email.value,
                    password: password.value
                })
            });

            const data = await res.json();

            if (data.error) {
                error.innerText = data.error;
                return;
            }

            localStorage.token = data.token;
            localStorage.user = JSON.stringify(data.user);

            // Everyone lands on the user dashboard.
            // Admins and super admins will still see the Admin Panel button there.
            location = "dashboard.html";


        } catch {
            error.innerText = "Could not connect to the server.";
        }
    };
}

/* ================= SIGNUP ================= */

const signupForm = document.getElementById("signupForm");
if (signupForm) {
    signupForm.onsubmit = async (e) => {
        e.preventDefault();

        try {
            const res = await fetch(API + "/auth/signup", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    email: email.value,
                    password: password.value,
                    invite_code: invite.value
                })
            });

            const data = await res.json();

            if (data.error) {
                error.innerText = data.error;
                return;
            }

            alert("Account created");
            location = "login.html";
        } catch {
            error.innerText = "Could not connect to the server.";
        }
    };
}

/* ================= DASHBOARD ================= */

async function loadProfiles() {
    const profilePanels = {
        all: document.getElementById("allProfilesPanel"),
        general: document.getElementById("generalProfilesPanel"),
        walmart: document.getElementById("walmartProfilesPanel"),
        target: document.getElementById("targetProfilesPanel"),
        samsclub: document.getElementById("samsclubProfilesPanel"),
        costco: document.getElementById("costcoProfilesPanel"),
        amazon: document.getElementById("amazonProfilesPanel"),
        bandai: document.getElementById("bandaiProfilesPanel"),
        crunchyroll: document.getElementById("crunchyrollProfilesPanel"),
        pokemoncenter: document.getElementById("pokemoncenterProfilesPanel"),
        raffle: document.getElementById("raffleProfilesPanel")
    };

    if (!Object.values(profilePanels).some(Boolean)) return;

    let user = currentUser();
    const adminButton = document.getElementById("adminPanelButton");
    const storeAdminButton = document.getElementById("storeAdminButton");

    try {
        const refreshedUser = await refreshCurrentUserFromServer();
        user = refreshedUser || user;
    } catch (_) { }

    if (adminButton) {
        adminButton.style.display = isAdminRole(user?.role) ? "inline-flex" : "none";
    }
    if (storeAdminButton) {
        storeAdminButton.style.display = user?.role === 'super_admin' ? 'inline-flex' : 'none';
    }

    const isSuperAdminDashboard = String(user?.role || '').toLowerCase() === 'super_admin';
    document.querySelectorAll('[data-super-admin-dashboard-store="walmart"]').forEach((el) => {
        el.style.display = isSuperAdminDashboard ? '' : 'none';
    });

    try {
        const res = await fetch(API + "/profiles", {
            headers: { Authorization: "Bearer " + token() }
        });

        const profiles = await res.json();

        if (!Array.isArray(profiles)) {
            const msg = `${profiles.error || "Could not load profiles."}`;
            Object.values(profilePanels).forEach((panel) => {
                if (panel) panel.innerHTML = `<div class="empty-card"><p>${escapeHTML(msg)}</p></div>`;
            });
            return;
        }

        allDashboardProfiles = profiles;
        visibleDashboardProfileIdsByGroup = new Map();
        const groups = { all: [], general: [], walmart: [], target: [], samsclub: [], costco: [], amazon: [], bandai: [], crunchyroll: [], pokemoncenter: [], raffle: [] };
        profiles.forEach((p) => {
            groups.all.push(p);
            const assignedStores = profileAssignedStores(p);
            if (String(p.account_type || '').toLowerCase() === 'raffle') {
                groups.raffle.push(p);
                return;
            }
            assignedStores.forEach((key) => {
                if (groups[key] && !groups[key].some((existing) => String(existing.id) === String(p.id))) {
                    groups[key].push(p);
                }
            });
        });

        let targetProfileHealth = targetProfileHealthCache.data || { profiles: [], totals: {}, days: 30 };
        if (!targetProfileHealthCache.data || (Date.now() - Number(targetProfileHealthCache.loadedAt || 0)) > 60000) {
            try {
                const healthResponse = await fetch(API + "/target-profile-health?days=30", {
                    headers: { Authorization: "Bearer " + token() }
                });
                const healthData = await healthResponse.json();
                if (healthResponse.ok && healthData && Array.isArray(healthData.profiles)) {
                    targetProfileHealth = healthData;
                    targetProfileHealthCache = { data: healthData, loadedAt: Date.now() };
                }
            } catch (err) {
                console.warn("Target profile health load failed:", err);
            }
        }
        const targetHealthByProfile = new Map((targetProfileHealth.profiles || []).map((item) => [String(item.profile_id), item]));
        let pokemonCenterProfileHealth = pokemonCenterProfileHealthCache.data || { profiles: [], totals: {}, days: 30 };
        if (!pokemonCenterProfileHealthCache.data || (Date.now() - Number(pokemonCenterProfileHealthCache.loadedAt || 0)) > 60000) {
            try {
                const healthResponse = await fetch(API + "/pokemon-center-profile-health?days=30", {
                    headers: { Authorization: "Bearer " + token() }
                });
                const healthData = await healthResponse.json();
                if (healthResponse.ok && healthData && Array.isArray(healthData.profiles)) {
                    pokemonCenterProfileHealth = healthData;
                    pokemonCenterProfileHealthCache = { data: healthData, loadedAt: Date.now() };
                }
            } catch (err) {
                console.warn("Pokémon Center profile health load failed:", err);
            }
        }
        const pokemonCenterHealthByProfile = new Map((pokemonCenterProfileHealth.profiles || []).map((item) => [String(item.profile_id), item]));
        const targetAddressGroups = Array.isArray(targetProfileHealth.address_distribution) ? targetProfileHealth.address_distribution : [];
        let activeTargetAddressGroup = targetAddressGroups.find((row) => String(row.group_key || '') === targetPhysicalAddressFilter) || null;
        if (targetPhysicalAddressFilter && !activeTargetAddressGroup) {
            targetPhysicalAddressFilter = '';
            activeTargetAddressGroup = null;
        }
        const activeTargetAddressProfileIds = new Set((activeTargetAddressGroup?.profile_ids || []).map(String));
        const pokemonCenterAddressGroups = Array.isArray(pokemonCenterProfileHealth.address_distribution) ? pokemonCenterProfileHealth.address_distribution : [];
        let activePokemonCenterAddressGroup = pokemonCenterAddressGroups.find((row) => String(row.group_key || '') === pokemonCenterPhysicalAddressFilter) || null;
        if (pokemonCenterPhysicalAddressFilter && !activePokemonCenterAddressGroup) {
            pokemonCenterPhysicalAddressFilter = '';
            activePokemonCenterAddressGroup = null;
        }
        const activePokemonCenterAddressProfileIds = new Set((activePokemonCenterAddressGroup?.profile_ids || []).map(String));

        const setStat = (id, value) => {
            const el = document.getElementById(id);
            if (el) el.textContent = value;
        };

        setStat("profileCountStat", profiles.length);
        setStat("amazonProfileCountStat", groups.amazon.length);
        setStat("bandaiProfileCountStat", groups.bandai.length);
        setStat("retailProfileCountStat", groups.target.length + groups.walmart.length);
        setStat("samsclubProfileCountStat", groups.samsclub.length);
        setStat("costcoProfileCountStat", groups.costco.length);
        setStat("raffleProfileCountStat", groups.raffle.length);
        setStat("generalProfileCountStat", groups.general.length);

        const labels = {
            general: "General Profiles",
            walmart: "Walmart Profiles",
            target: "Target Profiles",
            samsclub: "Sam's Club Profiles",
            costco: "Costco Profiles",
            amazon: "Amazon Profiles",
            bandai: "Premium Bandai Profiles",
            crunchyroll: "Crunchyroll Profiles",
            all: "All Profiles",
            pokemoncenter: "Pokémon Center Profiles",
            raffle: "Raffle Profiles"
        };

        const descriptions = {
            general: "Flexible profiles for general checkouts.",
            walmart: "Profiles configured for Walmart accounts.",
            target: "Profiles configured for Target accounts.",
            samsclub: "Profiles configured for Sam's Club accounts.",
            costco: "Profiles configured for Costco accounts and order-email tracking.",
            amazon: "Profiles configured for Amazon accounts.",
            bandai: "Profiles configured for Premium Bandai accounts and order-email tracking.",
            pokemoncenter: "Guest-checkout profiles with Pokémon Center order-email tracking.",
            raffle: "Bulk-built raffle entries. Payment fields use invalid placeholder card-style numbers unless edited manually."
        };

        const renderGroup = (groupKey) => {
            const rawItems = (groups[groupKey] || []).slice();
            if (groupKey === 'target') {
                const priority = { reseller: 0, standby: 1, order_id: 2, other: 3, success: 4, no_activity: 5 };
                rawItems.sort((a, b) => {
                    const aStatus = targetHealthByProfile.get(String(a.id))?.current_status || 'no_activity';
                    const bStatus = targetHealthByProfile.get(String(b.id))?.current_status || 'no_activity';
                    const rankDiff = (priority[aStatus] ?? 9) - (priority[bStatus] ?? 9);
                    if (rankDiff) return rankDiff;
                    const aTime = new Date(targetHealthByProfile.get(String(a.id))?.latest_event?.created_at || 0).getTime();
                    const bTime = new Date(targetHealthByProfile.get(String(b.id))?.latest_event?.created_at || 0).getTime();
                    return bTime - aTime;
                });
            }
            if (groupKey === 'pokemoncenter') {
                const priority = { payment_decline: 0, standby: 1, other: 2, success: 3, no_activity: 4 };
                rawItems.sort((a, b) => {
                    const aHealth = pokemonCenterHealthByProfile.get(String(a.id)) || {};
                    const bHealth = pokemonCenterHealthByProfile.get(String(b.id)) || {};
                    const rankDiff = (priority[aHealth.current_status || 'no_activity'] ?? 9) - (priority[bHealth.current_status || 'no_activity'] ?? 9);
                    if (rankDiff) return rankDiff;
                    const aTime = new Date(aHealth.latest_event?.event_at || aHealth.latest_event?.created_at || 0).getTime();
                    const bTime = new Date(bHealth.latest_event?.event_at || bHealth.latest_event?.created_at || 0).getTime();
                    return bTime - aTime;
                });
            }
            const filterValue = String(profileGroupFilters[groupKey] || '').trim().toLowerCase();
            let items = filterValue
                ? rawItems.filter((p) => {
                    const address = p.addresses?.[0] || {};
                    const payment = p.payments?.[0] || {};
                    const haystack = [p.profile_name, address.email, address.phone, address.city, address.state, payment.card_last4].join(' ').toLowerCase();
                    return haystack.includes(filterValue);
                })
                : rawItems;
            if (groupKey === 'target' && activeTargetAddressGroup) {
                items = items.filter((p) => activeTargetAddressProfileIds.has(String(p.id)));
            }
            if (groupKey === 'pokemoncenter' && activePokemonCenterAddressGroup) {
                items = items.filter((p) => activePokemonCenterAddressProfileIds.has(String(p.id)));
            }
            if (groupKey === 'target' && targetProfileHealthFilter !== 'all') {
                items = items.filter((p) => (targetHealthByProfile.get(String(p.id))?.current_status || 'no_activity') === targetProfileHealthFilter);
            }
            if (groupKey === 'pokemoncenter' && pokemonCenterProfileHealthFilter !== 'all') {
                items = items.filter((p) => (pokemonCenterHealthByProfile.get(String(p.id))?.current_status || 'no_activity') === pokemonCenterProfileHealthFilter);
            }
            visibleDashboardProfileIdsByGroup.set(groupKey, items.map((p) => String(p.id)));
            const selectedCount = items.filter((p) => selectedProfileIds.has(String(p.id))).length;

            let html = `
                <section class="profile-group-section">
                    <div class="profile-group-header">
                        <div>
                            <h3 class="profile-group-title">${labels[groupKey]}</h3>
                            <div class="profile-group-subtitle">${descriptions[groupKey]}</div>
                        </div>
                        <span class="badge">${rawItems.length} saved</span>
                    </div>
                    ${groupKey === "target" ? (() => {
                        const totals = targetProfileHealth.totals || {};
                        return `
                        <div class="target-health-overview">
                            <div class="target-health-overview__intro">
                                <strong>Target Account Health</strong>
                                <span>Last ${escapeHTML(String(targetProfileHealth.days || 30))} days of Target checkout webhooks. Saving a changed profile moves it to standby until its next attempt, no matter what its previous checkout result was.</span>
                            </div>
                            <div class="target-health-summary-grid">
                                <div class="target-health-summary target-health-summary--success"><span>Successful now</span><strong>${Number(totals.success || 0)}</strong></div>
                                <div class="target-health-summary target-health-summary--reseller"><span>Reseller attention</span><strong>${Number(totals.reseller || 0)}</strong></div>
                                <div class="target-health-summary target-health-summary--standby"><span>Standby after change</span><strong>${Number(totals.standby || 0)}</strong></div>
                                <div class="target-health-summary target-health-summary--order"><span>Order ID</span><strong>${Number(totals.order_id || 0)}</strong></div>
                                <div class="target-health-summary target-health-summary--other"><span>Other errors</span><strong>${Number(totals.other || 0)}</strong></div>
                                <div class="target-health-summary"><span>No recent activity</span><strong>${Number(totals.no_activity || 0)}</strong></div>
                            </div>
                            <div class="subtle-text">After you change a profile from Successful, Reseller, Order ID, or Other, it stays in standby—so you know the new details are waiting to be tested—until a newer checkout replaces standby with its result.</div>
                            ${(() => {
                                const groups = targetAddressGroups;
                                if (!groups.length) return '';
                                const next = targetProfileHealth.next_underfilled_address || null;
                                return `<div class="target-address-distribution">
                                    <div class="target-address-patterns__title"><strong>Physical address distribution</strong><span>Each five-digit ZIP is balanced separately. Unit/floor/apt and trailing house-letter variations are grouped under the same physical street address; base house numbers stay separate.</span><button class="btn btn-small" type="button" data-target-address-pool-add>Add physical address</button><button class="btn btn-small btn-primary" type="button" data-target-address-balance-open>Balance one ZIP</button></div>
                                    ${next ? `<div class="target-address-balance-next"><b>Most underfilled:</b> ${escapeHTML(next.label || '')} — ${Number(next.actual_count || 0)} profiles, target ${Number(next.ideal_count || 0)}</div>` : `<div class="target-address-balance-next is-balanced">Address distribution is currently balanced.</div>`}
                                    <div class="target-address-patterns__table-wrap"><table class="target-address-patterns__table target-address-distribution__table"><thead><tr><th>Physical address</th><th>Profiles</th><th>Even target</th><th>Balance</th><th>Address variants currently used</th></tr></thead><tbody>
                                    ${groups.map((row) => {
                                        const delta = Number(row.delta || 0);
                                        const balance = delta === 0 ? 'Balanced' : delta > 0 ? `${delta} over` : `${Math.abs(delta)} under`;
                                        const variants = Array.isArray(row.variants) ? row.variants : [];
                                        const isActive = String(row.group_key || '') === targetPhysicalAddressFilter;
                                        return `<tr class="${isActive ? 'is-filtered' : ''}"><td><button class="target-address-filter-button ${isActive ? 'is-active' : ''}" type="button" data-target-address-filter="${escapeHTML(row.group_key || '')}" aria-pressed="${isActive ? 'true' : 'false'}"><strong>${escapeHTML(row.label || 'Unknown')}</strong><span>View ${Number(row.actual_count || 0)} profile${Number(row.actual_count || 0) === 1 ? '' : 's'}</span></button>${row.is_saved_pool && row.pool_id ? `<button class="btn btn-small target-address-pool-remove" type="button" data-target-address-pool-remove="${escapeHTML(row.pool_id)}">Remove</button>` : ''}</td><td>${Number(row.actual_count || 0)}</td><td>${Number(row.ideal_count || 0)}</td><td><span class="target-address-balance ${delta === 0 ? 'is-even' : delta > 0 ? 'is-over' : 'is-under'}">${escapeHTML(balance)}</span>${delta > 0 ? `<button class="btn btn-small target-balance-select" type="button" data-target-balance-select="${escapeHTML(row.group_key || '')}" data-target-balance-excess="${delta}">Select ${delta} excess</button>` : ''}</td><td>${variants.length ? variants.slice(0,4).map(v => `${escapeHTML(v.address || '')} <b>×${Number(v.count || 0)}</b>`).join('<br>') : '<span class="subtle-text">No profiles assigned yet</span>'}${variants.length > 4 ? `<br><span class="subtle-text">+${variants.length - 4} more variants</span>` : ''}</td></tr>`;
                                    }).join('')}
                                    </tbody></table></div>
                                    <div class="subtle-text">The even target recalculates independently inside each five-digit ZIP. Profiles in 27916 are never mixed with profiles in 27965 or any other ZIP.</div>
                                </div>`;
                            })()}
                            ${targetProfileHealth.address_history_available === false ? `<div class="target-address-history-warning">Address history database is not enabled yet. Run backend/sql/TARGET_ADDRESS_HISTORY_AND_OUTCOMES.sql in Supabase.</div>` : (() => {
                                const patterns = Array.isArray(targetProfileHealth.global_address_patterns) ? targetProfileHealth.global_address_patterns.slice(0, 8) : [];
                                if (!patterns.length) return `<div class="subtle-text target-address-pattern-empty">Address-format outcome history will populate as new Target checkout webhooks arrive.</div>`;
                                return `<div class="target-address-patterns">
                                    <div class="target-address-patterns__title"><strong>Observed address-format outcomes — all users</strong><span>Aggregate statistics only; other users' exact addresses are never shown.</span></div>
                                    <div class="target-address-patterns__table-wrap"><table class="target-address-patterns__table"><thead><tr><th>Format</th><th>Attempts</th><th>Success</th><th>Reseller</th><th>Order ID</th><th>Other</th><th>Cancel rate</th></tr></thead><tbody>
                                    ${patterns.map((row) => `<tr><td>${escapeHTML(row.pattern_label || row.pattern_key || "Unknown")}</td><td>${Number(row.attempts || 0)}</td><td>${Number(row.success || 0)} (${Number(row.success_rate || 0)}%)</td><td>${Number(row.reseller || 0)}</td><td>${Number(row.order_id || 0)}</td><td>${Number(row.other || 0)}</td><td>${Number(row.cancellation_rate || 0)}%</td></tr>`).join("")}
                                    </tbody></table></div>
                                    <div class="subtle-text">Formats are ordered by sample size so the table reports observed history without treating a small sample as a recommendation.</div>
                                </div>`;
                            })()}
                        </div>`;
                    })() : ""}
                    ${groupKey === "pokemoncenter" ? (() => {
                        const totals = pokemonCenterProfileHealth.totals || {};
                        return `
                        <div class="target-health-overview pokemon-center-health-overview">
                            <div class="target-health-overview__intro">
                                <strong>Pokémon Center Profile Health</strong>
                                <span>Last ${escapeHTML(String(pokemonCenterProfileHealth.days || 30))} days of Stellar checkout results. Each profile is graded by its most recent activity day, and one success keeps that day successful even if later same-day attempts decline.</span>
                            </div>
                            <div class="target-health-summary-grid">
                                <div class="target-health-summary target-health-summary--success"><span>Successful now</span><strong>${Number(totals.success || 0)}</strong></div>
                                <div class="target-health-summary target-health-summary--payment-decline"><span>Payment declines</span><strong>${Number(totals.payment_decline || 0)}</strong></div>
                                <div class="target-health-summary target-health-summary--standby"><span>Standby after change</span><strong>${Number(totals.standby || 0)}</strong></div>
                                <div class="target-health-summary target-health-summary--other"><span>Other errors</span><strong>${Number(totals.other || 0)}</strong></div>
                                <div class="target-health-summary"><span>No recent activity</span><strong>${Number(totals.no_activity || 0)}</strong></div>
                            </div>
                            <div class="subtle-text">Green means the profile had at least one success on its most recent activity day. Red means that day had payment declines and no success. After you edit a profile, it turns blue and stays in standby until a newer checkout tests the changed details.</div>
                            ${(() => {
                                const addressGroups = pokemonCenterAddressGroups;
                                if (!addressGroups.length) return '';
                                const next = pokemonCenterProfileHealth.next_underfilled_address || null;
                                return `<div class="target-address-distribution">
                                    <div class="target-address-patterns__title"><strong>Physical address distribution</strong><span>Pokémon Center profiles are balanced separately inside each five-digit ZIP. Unit/floor/apt and trailing house-letter variations stay grouped under the same physical street address.</span><button class="btn btn-small" type="button" data-profile-address-pool-add="pokemoncenter">Add physical address</button><button class="btn btn-small btn-primary" type="button" data-profile-address-balance-open="pokemoncenter">Balance one ZIP</button></div>
                                    ${next ? `<div class="target-address-balance-next"><b>Most underfilled:</b> ${escapeHTML(next.label || '')} — ${Number(next.actual_count || 0)} profiles, target ${Number(next.ideal_count || 0)}</div>` : `<div class="target-address-balance-next is-balanced">Pokémon Center address distribution is currently balanced.</div>`}
                                    <div class="target-address-patterns__table-wrap"><table class="target-address-patterns__table target-address-distribution__table"><thead><tr><th>Physical address</th><th>Profiles</th><th>Even target</th><th>Balance</th><th>Address variants currently used</th></tr></thead><tbody>
                                    ${addressGroups.map((row) => {
                                        const delta = Number(row.delta || 0);
                                        const balance = delta === 0 ? 'Balanced' : delta > 0 ? `${delta} over` : `${Math.abs(delta)} under`;
                                        const variants = Array.isArray(row.variants) ? row.variants : [];
                                        const isActive = String(row.group_key || '') === pokemonCenterPhysicalAddressFilter;
                                        return `<tr class="${isActive ? 'is-filtered' : ''}"><td><button class="target-address-filter-button ${isActive ? 'is-active' : ''}" type="button" data-profile-address-filter="${escapeHTML(row.group_key || '')}" data-profile-address-store="pokemoncenter" aria-pressed="${isActive ? 'true' : 'false'}"><strong>${escapeHTML(row.label || 'Unknown')}</strong><span>View ${Number(row.actual_count || 0)} profile${Number(row.actual_count || 0) === 1 ? '' : 's'}</span></button>${row.is_saved_pool && row.pool_id ? `<button class="btn btn-small target-address-pool-remove" type="button" data-profile-address-pool-remove="${escapeHTML(row.pool_id)}" data-profile-address-store="pokemoncenter">Remove</button>` : ''}</td><td>${Number(row.actual_count || 0)}</td><td>${Number(row.ideal_count || 0)}</td><td><span class="target-address-balance ${delta === 0 ? 'is-even' : delta > 0 ? 'is-over' : 'is-under'}">${escapeHTML(balance)}</span>${delta > 0 ? `<button class="btn btn-small target-balance-select" type="button" data-profile-balance-select="${escapeHTML(row.group_key || '')}" data-profile-balance-store="pokemoncenter" data-profile-balance-excess="${delta}">Select ${delta} excess</button>` : ''}</td><td>${variants.length ? variants.slice(0,4).map(v => `${escapeHTML(v.address || '')} <b>×${Number(v.count || 0)}</b>`).join('<br>') : '<span class="subtle-text">No profiles assigned yet</span>'}${variants.length > 4 ? `<br><span class="subtle-text">+${variants.length - 4} more variants</span>` : ''}</td></tr>`;
                                    }).join('')}
                                    </tbody></table></div>
                                    <div class="subtle-text">Pokémon Center profiles in one ZIP are never mixed with another ZIP. If the same saved profile is also assigned to another store, its shared shipping address will update there too.</div>
                                </div>`;
                            })()}
                            ${pokemonCenterProfileHealth.health_storage_available === false ? `<div class="target-address-history-warning">Run backend/sql/POKEMON_CENTER_PROFILE_HEALTH.sql in Supabase to save new checkout results and blue profile-change markers. Existing webhook history can still display.</div>` : ''}
                        </div>`;
                    })() : ""}
                    <div data-profile-list-anchor="${groupKey}"></div>
                    ${groupKey === 'target' && activeTargetAddressGroup ? `<div class="target-address-filter-active" role="status">
                        <div><span>Showing physical address</span><strong>${escapeHTML(activeTargetAddressGroup.label || 'Selected address')}</strong><small>${Number(activeTargetAddressGroup.actual_count || 0)} profile${Number(activeTargetAddressGroup.actual_count || 0) === 1 ? '' : 's'}, including its address-line variants</small></div>
                        <button class="btn" type="button" data-target-address-filter-clear>Show all addresses</button>
                    </div>` : ''}
                    ${groupKey === 'pokemoncenter' && activePokemonCenterAddressGroup ? `<div class="target-address-filter-active" role="status">
                        <div><span>Showing Pokémon Center physical address</span><strong>${escapeHTML(activePokemonCenterAddressGroup.label || 'Selected address')}</strong><small>${Number(activePokemonCenterAddressGroup.actual_count || 0)} profile${Number(activePokemonCenterAddressGroup.actual_count || 0) === 1 ? '' : 's'}, including its address-line variants</small></div>
                        <button class="btn" type="button" data-profile-address-filter-clear="pokemoncenter">Show all addresses</button>
                    </div>` : ''}
                    <div class="toolbar-row profile-group-toolbar">
                        <input class="input" type="search" placeholder="Search ${labels[groupKey].toLowerCase()}" value="${escapeHTML(profileGroupFilters[groupKey] || '')}" data-profile-search="${groupKey}" />
                        ${groupKey === 'target' ? `<select class="input" data-target-health-filter aria-label="Filter Target account health">
                            <option value="all" ${targetProfileHealthFilter === 'all' ? 'selected' : ''}>All health statuses</option>
                            <option value="reseller" ${targetProfileHealthFilter === 'reseller' ? 'selected' : ''}>Reseller attention</option>
                            <option value="standby" ${targetProfileHealthFilter === 'standby' ? 'selected' : ''}>Standby — profile changed</option>
                            <option value="order_id" ${targetProfileHealthFilter === 'order_id' ? 'selected' : ''}>Order ID</option>
                            <option value="other" ${targetProfileHealthFilter === 'other' ? 'selected' : ''}>Other errors</option>
                            <option value="success" ${targetProfileHealthFilter === 'success' ? 'selected' : ''}>Successful</option>
                            <option value="no_activity" ${targetProfileHealthFilter === 'no_activity' ? 'selected' : ''}>No recent activity</option>
                        </select>` : ''}
                        ${groupKey === 'pokemoncenter' ? `<select class="input" data-pokemon-center-health-filter aria-label="Filter Pokémon Center profile health">
                            <option value="all" ${pokemonCenterProfileHealthFilter === 'all' ? 'selected' : ''}>All health statuses</option>
                            <option value="payment_decline" ${pokemonCenterProfileHealthFilter === 'payment_decline' ? 'selected' : ''}>Payment declines</option>
                            <option value="standby" ${pokemonCenterProfileHealthFilter === 'standby' ? 'selected' : ''}>Standby — profile changed</option>
                            <option value="other" ${pokemonCenterProfileHealthFilter === 'other' ? 'selected' : ''}>Other errors</option>
                            <option value="success" ${pokemonCenterProfileHealthFilter === 'success' ? 'selected' : ''}>Successful</option>
                            <option value="no_activity" ${pokemonCenterProfileHealthFilter === 'no_activity' ? 'selected' : ''}>No recent activity</option>
                        </select>` : ''}
                        <button class="btn" type="button" data-profile-select-visible="${groupKey}">Select Visible</button>
                        ${groupKey === 'pokemoncenter' ? `<button class="btn btn-warning" type="button" data-profile-select-declined>Select Declined Profiles (${Number(pokemonCenterProfileHealth.totals?.payment_decline || 0)})</button>` : ''}
                        <button class="btn" type="button" data-profile-edit-group="${groupKey}" ${selectedCount ? '' : 'disabled'}>Edit Selected (${selectedCount})</button>
                        ${groupKey === 'target' && isSuperAdminDashboard ? `<button class="btn btn-primary" type="button" data-target-personal-status="on" ${selectedCount ? '' : 'disabled'}>Turn On Accounts (${selectedCount})</button>
                        <button class="btn btn-warning" type="button" data-target-personal-status="pause" ${selectedCount ? '' : 'disabled'}>Pause Accounts (${selectedCount})</button>` : ''}
                        <button class="btn btn-danger" type="button" data-profile-delete-group="${groupKey}" ${selectedCount ? '' : 'disabled'}>Delete Selected (${selectedCount})</button>
                    </div>
            `;

            if (!items.length) {
                html += `
                    <div class="empty-card">
                        <h4>${rawItems.length ? 'No matching profiles' : 'No profiles yet'}</h4>
                        <p>${rawItems.length ? 'Try a different search.' : 'Create your first ' + groupKey + ' profile.'}</p>
                        <div class="panel-actions">
                            <button class="btn btn-primary" onclick="createProfile()">Create Profile</button>
                        </div>
                    </div>
                `;
            } else {
                html += `<div class="profile-card-scroll"><div class="profile-card-grid profile-card-grid--compact">`;
                items.forEach((p) => {
                    const address = p.addresses?.[0] || {};
                    const payment = p.payments?.[0] || {};
                    const state = address.state || "";
                    const city = address.city || "";
                    const maskedCard = maskCard(payment.card_number, payment.card_last4);
                    const checked = selectedProfileIds.has(String(p.id)) ? 'checked' : '';
                    html += `
                        <article class="profile-card-modern">
                            <div class="profile-card-top">
                                <label class="checkbox-inline"><input type="checkbox" data-profile-select="${p.id}" ${checked} /><span>Select</span></label>
                                <div class="profile-card-status-badges"><span class="badge">${escapeHTML(profileAssignedStores(p).join(", ") || groupKey)}</span>${groupKey === 'target' && isSuperAdminDashboard ? (p.target_personal_account_enabled === false ? '<span class="badge badge-paused">Paused · shared pool</span>' : '<span class="badge badge-active">On · personal export</span>') : ''}</div>
                            </div>
                            <div class="profile-card-top">
                                <div>
                                    <h4>${escapeHTML(p.profile_name || "Unnamed Profile")}</h4>
                                    <div class="subtle-text">${escapeHTML(city)}${city && state ? ", " : ""}${escapeHTML(state || "No location set")}</div>
                                </div>
                            </div>
                            ${groupKey === "target" ? (() => {
                                const health = targetHealthByProfile.get(String(p.id));
                                const current = String(health?.current_status || "no_activity");
                                const labels = { success: "Successful", reseller: "Reseller", standby: "Standby — profile changed", order_id: "Order ID", other: "Other error", no_activity: "No recent activity" };
                                const latest = health?.latest_event || null;
                                const counts = health?.counts || {};
                                const standbySince = health?.standby_since || null;
                                const when = current === 'standby' && standbySince
                                    ? `Profile changed ${new Date(standbySince).toLocaleString()} · waiting for the next checkout attempt`
                                    : (latest?.created_at ? new Date(latest.created_at).toLocaleString() : "No checkout webhook in the last 30 days");
                                const latestReason = current !== 'standby' && latest?.reason ? ` · ${escapeHTML(latest.reason)}` : "";
                                const orderRef = current !== 'standby' && latest?.order_id ? ` · Order ${escapeHTML(latest.order_id)}` : "";
                                const addressHistory = Array.isArray(health?.address_history) ? health.address_history : [];
                                const recentEvents = Array.isArray(health?.recent_events) ? health.recent_events : [];
                                const lastReseller = health?.last_reseller_event || null;
                                const resellerNotice = current === 'reseller' && lastReseller ? `<div class="target-reseller-review"><b>Reseller review needed</b><span>${escapeHTML(new Date(lastReseller.created_at).toLocaleString())}${lastReseller.order_id ? ` · Order ${escapeHTML(lastReseller.order_id)}` : ''}</span></div>` : '';
                                const standbyNotice = current === 'standby' ? `<div class="target-standby-review"><b>Profile change recorded — waiting for a checkout</b><span>This profile will leave standby automatically after its next checkout attempt.${lastReseller?.created_at ? ` Previous reseller cancellation: ${escapeHTML(new Date(lastReseller.created_at).toLocaleString())}${lastReseller.order_id ? ` · Order ${escapeHTML(lastReseller.order_id)}` : ''}.` : ''}</span></div>` : '';
                                const eventHistoryHtml = recentEvents.length ? `<details class="target-checkout-history"><summary>Recent checkout results (${recentEvents.length})</summary><div class="target-checkout-history__list">${recentEvents.map(event => `<div class="target-checkout-history__item target-checkout-history__item--${escapeHTML(event.category || 'other')}"><b>${escapeHTML(labels[event.category] || event.category || 'Event')}</b><span>${escapeHTML(new Date(event.created_at).toLocaleString())}</span>${event.order_id ? `<span>Order ${escapeHTML(event.order_id)}</span>` : ''}${event.reason ? `<span>${escapeHTML(event.reason)}</span>` : ''}</div>`).join('')}</div></details>` : '';
                                const historyHtml = addressHistory.length ? `<details class="target-address-history"><summary>Profile/address history (${addressHistory.length})</summary><div class="target-address-history__list">${addressHistory.map((version, index) => {
                                    const vc = version.counts || {};
                                    const currentSince = version.change_detected_at || version.valid_from;
                                    const range = version.is_current ? `Current since ${new Date(currentSince).toLocaleString()}` : `${new Date(version.valid_from).toLocaleString()} – ${new Date(version.valid_to).toLocaleString()}`;
                                    const line = [version.address1, version.address2, [version.city, version.state, version.zip].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
                                    return `<div class="target-address-history__item ${version.is_current ? 'is-current' : ''}"><div><strong>${version.is_current ? 'Current address' : `Address version ${addressHistory.length - index}`}</strong><span>${escapeHTML(range)}</span></div><div class="target-address-history__address">${escapeHTML(line || 'No address')}</div><div class="target-address-history__meta"><span>${escapeHTML(version.pattern_label || 'Unclassified')}</span><span>${Number(vc.success || 0)} success</span><span>${Number(vc.reseller || 0)} reseller</span><span>${Number(vc.order_id || 0)} order ID</span><span>${Number(vc.other || 0)} other</span></div></div>`;
                                }).join('')}</div></details>` : '';
                                return `
                                <div class="target-profile-health target-profile-health--${escapeHTML(current)}">
                                    <div class="target-profile-health__top">
                                        <span class="target-profile-health__badge">${escapeHTML(labels[current] || "No recent activity")}</span>
                                        <span class="subtle-text">${escapeHTML(when)}${latestReason}${orderRef}</span>
                                    </div>
                                    <div class="target-profile-health__counts">
                                        <span><b>${Number(counts.success || 0)}</b> success</span>
                                        <span class="is-reseller"><b>${Number(counts.reseller || 0)}</b> reseller</span>
                                        <span class="is-order"><b>${Number(counts.order_id || 0)}</b> order ID</span>
                                        <span><b>${Number(counts.other || 0)}</b> other</span>
                                    </div>
                                    ${resellerNotice}
                                    ${standbyNotice}
                                    ${eventHistoryHtml}
                                    ${historyHtml}
                                </div>`;
                            })() : ""}
                            ${groupKey === "pokemoncenter" ? (() => {
                                const health = pokemonCenterHealthByProfile.get(String(p.id));
                                const current = String(health?.current_status || "no_activity");
                                const labels = {
                                    success: "Successful",
                                    payment_decline: "Payment declined",
                                    standby: "Standby — profile changed",
                                    other: "Other error",
                                    no_activity: "No recent activity"
                                };
                                const latest = health?.latest_event || null;
                                const counts = health?.latest_day_counts || health?.counts || {};
                                const standbySince = health?.standby_since || null;
                                const latestAt = latest?.event_at || latest?.created_at || null;
                                const activityDay = health?.current_activity_day || '';
                                const activityDayLabel = activityDay
                                    ? new Date(`${activityDay}T12:00:00`).toLocaleDateString()
                                    : '';
                                const when = current === 'standby' && standbySince
                                    ? `Profile changed ${new Date(standbySince).toLocaleString()} · waiting for the next checkout attempt`
                                    : (latestAt ? `${activityDayLabel ? `Status for ${activityDayLabel} · ` : ''}${new Date(latestAt).toLocaleString()}` : "No Pokémon Center checkout webhook in the last 30 days");
                                const recentEvents = Array.isArray(health?.recent_events) ? health.recent_events : [];
                                const declineNotice = current === 'payment_decline'
                                    ? `<div class="pokemon-center-decline-review"><b>Payment update recommended</b><span>${escapeHTML(latest?.reason || 'The latest Pokémon Center attempt was declined. Review this profile’s card details before the next release.')}</span></div>`
                                    : '';
                                const standbyNotice = current === 'standby'
                                    ? `<div class="target-standby-review"><b>Profile change recorded — waiting for a checkout</b><span>The next Stellar Pokémon Center result will automatically replace this blue standby state.</span></div>`
                                    : '';
                                const eventHistoryHtml = recentEvents.length
                                    ? `<details class="target-checkout-history"><summary>Recent Pokémon Center results (${recentEvents.length})</summary><div class="target-checkout-history__list">${recentEvents.map((event) => {
                                        const eventAt = event.event_at || event.created_at;
                                        return `<div class="target-checkout-history__item target-checkout-history__item--${escapeHTML(event.category || 'other')}"><b>${escapeHTML(labels[event.category] || event.category || 'Event')}</b>${eventAt ? `<span>${escapeHTML(new Date(eventAt).toLocaleString())}</span>` : ''}${event.product ? `<span>${escapeHTML(event.product)}</span>` : ''}${event.order_id ? `<span>Order ${escapeHTML(event.order_id)}</span>` : ''}${event.reason ? `<span>${escapeHTML(event.reason)}</span>` : ''}</div>`;
                                    }).join('')}</div></details>`
                                    : '';
                                return `
                                <div class="target-profile-health target-profile-health--${escapeHTML(current)} pokemon-center-profile-health">
                                    <div class="target-profile-health__top">
                                        <span class="target-profile-health__badge">${escapeHTML(labels[current] || "No recent activity")}</span>
                                        <span class="subtle-text">${escapeHTML(when)}</span>
                                    </div>
                                    <div class="target-profile-health__counts">
                                        <span><b>${Number(counts.success || 0)}</b> success on latest day</span>
                                        <span class="is-payment-decline"><b>${Number(counts.payment_decline || 0)}</b> payment declines on latest day</span>
                                        <span><b>${Number(counts.other || 0)}</b> other on latest day</span>
                                    </div>
                                    ${declineNotice}
                                    ${standbyNotice}
                                    ${eventHistoryHtml}
                                </div>`;
                            })() : ""}
                            <div class="profile-detail-list">
                                <div><span>Email</span><strong>${escapeHTML(address.email || "-")}</strong></div>
                                <div><span>Phone</span><strong>${escapeHTML(address.phone || "-")}</strong></div>
                                <div><span>Card</span><strong>${escapeHTML(maskedCard)}</strong></div>
                                <div><span>Login</span><strong>${escapeHTML(groupKey === "all" ? profileAssignedStores(p).map((store) => `${store}: ${credentialStatusForStore(p, store)}`).join(" | ") : credentialStatusForStore(p, groupKey))}</strong></div>
                            </div>
                            <div class="panel-actions">
                                <button class="btn" onclick="edit('${p.id}')">Edit</button>
                                <button class="btn btn-danger" onclick="del('${p.id}')">Delete</button>
                            </div>
                        </article>
                    `;
                });
                html += `</div></div>`;
            }
            html += `</section>`;
            return html;
        };

        Object.entries(profilePanels).forEach(([groupKey, panel]) => {
            if (panel) panel.innerHTML = renderGroup(groupKey);
        });

        bindProfileDashboardControls();
        if (typeof bindRaffleBuilderControls === "function") {
            bindRaffleBuilderControls();
        }
        if (typeof bindProfileImportControls === "function") {
            bindProfileImportControls();
        }
    } catch (err) {
        console.error("Profile dashboard load failed:", err);
        const msg = escapeHTML(err?.message || "Could not connect to the server.");
        Object.values(profilePanels).forEach((panel) => {
            if (panel) panel.innerHTML = `<div class="empty-card"><p>${msg}</p></div>`;
        });
    }
}



const PROFILE_STATE_OPTIONS = [
    ['AL', 'Alabama'], ['AK', 'Alaska'], ['AZ', 'Arizona'], ['AR', 'Arkansas'], ['CA', 'California'],
    ['CO', 'Colorado'], ['CT', 'Connecticut'], ['DE', 'Delaware'], ['FL', 'Florida'], ['GA', 'Georgia'],
    ['HI', 'Hawaii'], ['ID', 'Idaho'], ['IL', 'Illinois'], ['IN', 'Indiana'], ['IA', 'Iowa'],
    ['KS', 'Kansas'], ['KY', 'Kentucky'], ['LA', 'Louisiana'], ['ME', 'Maine'], ['MD', 'Maryland'],
    ['MA', 'Massachusetts'], ['MI', 'Michigan'], ['MN', 'Minnesota'], ['MS', 'Mississippi'], ['MO', 'Missouri'],
    ['MT', 'Montana'], ['NE', 'Nebraska'], ['NV', 'Nevada'], ['NH', 'New Hampshire'], ['NJ', 'New Jersey'],
    ['NM', 'New Mexico'], ['NY', 'New York'], ['NC', 'North Carolina'], ['ND', 'North Dakota'], ['OH', 'Ohio'],
    ['OK', 'Oklahoma'], ['OR', 'Oregon'], ['PA', 'Pennsylvania'], ['RI', 'Rhode Island'], ['SC', 'South Carolina'],
    ['SD', 'South Dakota'], ['TN', 'Tennessee'], ['TX', 'Texas'], ['UT', 'Utah'], ['VT', 'Vermont'],
    ['VA', 'Virginia'], ['WA', 'Washington'], ['WV', 'West Virginia'], ['WI', 'Wisconsin'], ['WY', 'Wyoming'],
    ['DC', 'District of Columbia'], ['PR', 'Puerto Rico']
];

const TARGET_RANDOMIZER_LOCATION_FIELDS = new Set(['address1', 'address2', 'city', 'state', 'zip']);

function setTargetRandomizerLocationInputsDisabled(modal, disabled) {
    modal.querySelectorAll('[data-bulk-apply]').forEach((checkbox) => {
        if (!TARGET_RANDOMIZER_LOCATION_FIELDS.has(checkbox.dataset.bulkApply)) return;
        if (disabled) checkbox.checked = false;
        checkbox.disabled = disabled;
        const input = modal.querySelector(`[data-bulk-value="${checkbox.dataset.bulkApply}"]`);
        if (input) {
            if (disabled) input.value = '';
            input.disabled = true;
        }
    });
}

function clearTargetAddressRandomizerPreview(modal) {
    modal._targetAddressRandomization = null;
    setTargetRandomizerLocationInputsDisabled(modal, false);
    const preview = modal.querySelector('#bulkTargetAddressRandomizerPreview');
    if (preview) {
        preview.hidden = true;
        preview.innerHTML = '';
    }
    const clearButton = modal.querySelector('#bulkTargetAddressRandomizerClear');
    if (clearButton) clearButton.hidden = true;
}

function ensureBulkProfileEditModal() {
    let modal = document.getElementById('bulkProfileEditModal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'bulkProfileEditModal';
    modal.className = 'bulk-edit-modal';
    modal.innerHTML = `
        <div class="bulk-edit-backdrop" data-bulk-edit-close></div>
        <section class="bulk-edit-dialog" role="dialog" aria-modal="true" aria-labelledby="bulkProfileEditTitle">
            <div class="bulk-edit-header">
                <div>
                    <div class="eyebrow">BULK PROFILE EDIT</div>
                    <h3 id="bulkProfileEditTitle">Edit selected profiles</h3>
                    <p id="bulkProfileEditSummary" class="subtle-text"></p>
                </div>
                <button class="btn" type="button" data-bulk-edit-close>Close</button>
            </div>
            <div class="bulk-edit-body">
                <div class="bulk-edit-notice"><strong>Choose each field you want to change.</strong><span>Unchecked fields keep their current value. Check Address Line 2 and leave it blank when you need to clear it.</span></div>
                <section id="bulkTargetAddressRandomizer" class="target-usps-randomizer" hidden>
                    <div class="target-usps-randomizer__heading">
                        <div><strong>Randomize selected address with USPS designators</strong><span>Keep the selected profiles at their current physical address and give each one a different USPS Publication 28 secondary designator.</span></div>
                    </div>
                    <div class="target-usps-randomizer__actions">
                        <button class="btn btn-primary" type="button" id="bulkTargetAddressRandomizerBuild">Preview randomized versions of this address</button>
                        <button class="btn" type="button" id="bulkTargetAddressRandomizerClear" hidden>Clear preview</button>
                    </div>
                    <small>You may select profiles from one or several physical-address groups. Each profile stays with its own street number, street, city, state, and ZIP while every group is randomized independently.</small>
                    <small>APT, BLDG, DEPT, FL, HNGR, KEY, LOT, PIER, RM, SLIP, SPC, STOP, STE, TRLR, UNIT, and # receive a random four-digit number. BSMT, FRNT, LBBY, LOWR, OFC, PH, REAR, SIDE, and UPPR do not receive a number.</small>
                    <div id="bulkTargetAddressRandomizerPreview" class="target-usps-randomizer__preview" hidden></div>
                </section>
                <details class="bulk-edit-section" open>
                    <summary>Profile, shipping, and contact</summary>
                    <div class="bulk-edit-field-grid">
                        <label class="field field--full"><span><input type="checkbox" data-bulk-apply="profile_name" /> Profile name</span><input id="bulkProfileName" data-bulk-value="profile_name" class="input" type="text" autocomplete="off" disabled /><small>Matching profile names are allowed.</small></label>
                        <label class="field"><span><input type="checkbox" data-bulk-apply="first_name" /> Shipping first name</span><input id="bulkProfileFirstName" data-bulk-value="first_name" class="input" type="text" disabled /></label>
                        <label class="field"><span><input type="checkbox" data-bulk-apply="last_name" /> Shipping last name</span><input id="bulkProfileLastName" data-bulk-value="last_name" class="input" type="text" disabled /></label>
                        <label class="field"><span><input type="checkbox" data-bulk-apply="email" /> Shipping email</span><input id="bulkProfileEmail" data-bulk-value="email" class="input" type="email" disabled /></label>
                        <label class="field"><span><input type="checkbox" data-bulk-apply="phone" /> Shipping phone</span><input id="bulkProfilePhone" data-bulk-value="phone" class="input" type="text" maxlength="10" placeholder="xxxxxxxxxx" disabled /></label>
                        <label class="field field--full"><span><input type="checkbox" data-bulk-apply="address1" /> Shipping address line 1</span><input id="bulkProfileAddress1" data-bulk-value="address1" class="input" type="text" disabled /></label>
                        <label class="field field--full"><span><input type="checkbox" data-bulk-apply="address2" /> Shipping address line 2</span><input id="bulkProfileAddress2" data-bulk-value="address2" class="input" type="text" placeholder="Check and leave blank to clear" disabled /></label>
                        <label class="field"><span><input type="checkbox" data-bulk-apply="city" /> Shipping city</span><input id="bulkProfileCity" data-bulk-value="city" class="input" type="text" disabled /></label>
                        <label class="field"><span><input type="checkbox" data-bulk-apply="state" /> Shipping state</span><select id="bulkProfileState" data-bulk-value="state" class="input" disabled><option value="">Select state</option>${PROFILE_STATE_OPTIONS.map(([code, name]) => `<option value="${name}">${name} (${code})</option>`).join('')}</select></label>
                        <label class="field"><span><input type="checkbox" data-bulk-apply="zip" /> Shipping ZIP</span><input id="bulkProfileZip" data-bulk-value="zip" class="input" type="text" disabled /></label>
                    </div>
                </details>
                <details class="bulk-edit-section">
                    <summary>Payment</summary>
                    <div class="bulk-edit-field-grid">
                        <label class="field field--full"><span><input type="checkbox" data-bulk-apply="card" /> Card number</span><input id="bulkProfileCard" data-bulk-value="card" class="input" type="text" inputmode="numeric" autocomplete="off" disabled /><small>The same encrypted card will be saved on every selected profile.</small></label>
                        <label class="field"><span><input type="checkbox" data-bulk-apply="exp_month" /> Expiration month</span><input id="bulkProfileExpMonth" data-bulk-value="exp_month" class="input" type="text" placeholder="MM" disabled /></label>
                        <label class="field"><span><input type="checkbox" data-bulk-apply="exp_year" /> Expiration year</span><input id="bulkProfileExpYear" data-bulk-value="exp_year" class="input" type="text" placeholder="YYYY" disabled /></label>
                        <label class="field"><span><input type="checkbox" data-bulk-apply="cvv" /> CVV</span><input id="bulkProfileCvv" data-bulk-value="cvv" class="input" type="password" autocomplete="new-password" disabled /></label>
                    </div>
                </details>
                <details class="bulk-edit-section">
                    <summary>Retailer login and order-email connection</summary>
                    <div class="bulk-edit-field-grid">
                        <label class="field field--full"><span><input type="checkbox" data-bulk-apply="login_email" /> Account login email</span><input id="bulkProfileLoginEmail" data-bulk-value="login_email" class="input" type="email" disabled /></label>
                        <label class="field field--full" data-bulk-account-password><span><input type="checkbox" data-bulk-apply="login_password" /> Account password</span><input id="bulkProfileLoginPassword" data-bulk-value="login_password" class="input" type="password" autocomplete="new-password" disabled /></label>
                        <label class="field field--full"><span><input type="checkbox" data-bulk-apply="gmail_app_password" /> Gmail app password / direct IMAP</span><input id="bulkProfileGmailAppPassword" data-bulk-value="gmail_app_password" class="input" type="password" autocomplete="new-password" disabled /><small>Use one value only when every selected mailbox shares that direct IMAP password.</small></label>
                        <label class="field field--full"><span><input type="checkbox" data-bulk-apply="amazon_2fa_secret" /> Amazon authenticator / 2FA secret</span><input id="bulkProfileAmazon2fa" data-bulk-value="amazon_2fa_secret" class="input" type="text" autocomplete="off" disabled /></label>
                        <label class="field field--full"><span>Order-email source</span><select id="bulkProfileAycdAction" class="input"><option value="keep">No change</option><option value="enable">Use AYCD Unified Inbox</option><option value="disable">Use direct IMAP instead</option></select><small>AYCD profiles count as email-connected without an individual app password.</small></label>
                    </div>
                </details>
                <div id="bulkProfileEditMessage" class="form-help"></div>
            </div>
            <div class="bulk-edit-footer">
                <button class="btn" type="button" data-bulk-edit-close>Cancel</button>
                <button class="btn btn-primary" type="button" id="bulkProfileEditSave">Save selected profiles</button>
            </div>
        </section>`;
    document.body.appendChild(modal);
    modal.querySelectorAll('[data-bulk-edit-close]').forEach((el) => el.addEventListener('click', () => modal.classList.remove('is-open')));
    modal.querySelectorAll('[data-bulk-apply]').forEach((checkbox) => checkbox.addEventListener('change', () => {
        const input = modal.querySelector(`[data-bulk-value="${checkbox.dataset.bulkApply}"]`);
        if (input) input.disabled = !checkbox.checked;
        if (checkbox.checked) input?.focus();
    }));
    modal.querySelector('#bulkTargetAddressRandomizerClear')?.addEventListener('click', () => clearTargetAddressRandomizerPreview(modal));
    modal.querySelector('#bulkTargetAddressRandomizerBuild')?.addEventListener('click', async () => {
        const buildButton = modal.querySelector('#bulkTargetAddressRandomizerBuild');
        const preview = modal.querySelector('#bulkTargetAddressRandomizerPreview');
        const message = modal.querySelector('#bulkProfileEditMessage');
        const ids = JSON.parse(modal.dataset.ids || '[]');
        clearTargetAddressRandomizerPreview(modal);
        buildButton.disabled = true;
        buildButton.textContent = 'Building preview...';
        message.textContent = '';
        message.className = 'form-help';
        try {
            const response = await fetch(API + '/profiles/target-address-randomizer/preview', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
                body: JSON.stringify({ ids, store: modal.dataset.group || 'target' })
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || data.error) throw new Error(data.error || 'Could not preview randomized addresses.');
            const assignments = Array.isArray(data.assignments) ? data.assignments : [];
            if (assignments.length !== ids.length) throw new Error('The preview did not include every selected profile.');
            const addressGroups = Array.isArray(data.groups) && data.groups.length
                ? data.groups
                : [{ source: data.source || {}, assignments }];
            modal._targetAddressRandomization = { assignments };
            setTargetRandomizerLocationInputsDisabled(modal, true);
            preview.hidden = false;
            preview.innerHTML = `
                <div class="target-usps-randomizer__preview-heading"><strong>${assignments.length} addresses ready across ${addressGroups.length} physical group${addressGroups.length === 1 ? '' : 's'}</strong><span>Every profile remains at its own base physical address.</span></div>
                ${addressGroups.map((addressGroup, groupIndex) => `<div class="target-usps-randomizer__preview-group">
                    <div class="target-usps-randomizer__preview-heading"><strong>Group ${groupIndex + 1}: ${escapeHTML(addressGroup.source?.address1 || '')}</strong><span>${escapeHTML([addressGroup.source?.city, addressGroup.source?.state, addressGroup.source?.zip].filter(Boolean).join(', '))}</span></div>
                    <div class="target-usps-randomizer__preview-list">${(addressGroup.assignments || []).map((assignment, index) => `<div><span>${index + 1}</span><code>${escapeHTML(assignment.address1 || '')}</code></div>`).join('')}</div>
                </div>`).join('')}
                <small>This exact preview will be saved. Manual street, city, state, and ZIP fields are disabled while the preview is active.</small>`;
            modal.querySelector('#bulkTargetAddressRandomizerClear').hidden = false;
            message.textContent = 'Review the randomized addresses, then click Save selected profiles.';
            message.className = 'form-help success';
        } catch (error) {
            message.textContent = error.message || 'Could not preview randomized addresses.';
            message.className = 'form-help error';
        } finally {
            buildButton.disabled = false;
            buildButton.textContent = 'Preview randomized versions of this address';
        }
    });
    return modal;
}

function openBulkProfileEdit(group, ids) {
    const modal = ensureBulkProfileEditModal();
    modal.dataset.group = group;
    modal.dataset.ids = JSON.stringify(ids);
    modal.querySelector('#bulkProfileEditTitle').textContent = `Edit ${ids.length} selected ${group} profile${ids.length === 1 ? '' : 's'}`;
    modal.querySelector('#bulkProfileEditSummary').textContent = 'Edit any shared profile, shipping, payment, or retailer-login field for every selected profile.';
    const accountPasswordField = modal.querySelector('[data-bulk-account-password]');
    if (accountPasswordField) accountPasswordField.style.display = group === 'pokemoncenter' ? 'none' : '';
    const targetRandomizerPanel = modal.querySelector('#bulkTargetAddressRandomizer');
    if (targetRandomizerPanel) targetRandomizerPanel.hidden = !['target', 'pokemoncenter'].includes(group);
    clearTargetAddressRandomizerPreview(modal);
    modal.querySelectorAll('[data-bulk-apply]').forEach((checkbox) => { checkbox.checked = false; });
    modal.querySelectorAll('[data-bulk-value]').forEach((input) => { input.value = ''; input.disabled = true; });
    modal.querySelector('#bulkProfileAycdAction').value = 'keep';
    const message = modal.querySelector('#bulkProfileEditMessage');
    message.textContent = '';
    message.className = 'form-help';
    modal.classList.add('is-open');

    const saveButton = modal.querySelector('#bulkProfileEditSave');
    saveButton.onclick = async () => {
        const changes = {};
        modal.querySelectorAll('[data-bulk-apply]:checked').forEach((checkbox) => {
            const key = checkbox.dataset.bulkApply;
            const input = modal.querySelector(`[data-bulk-value="${key}"]`);
            if (input) changes[key] = key === 'gmail_app_password' ? input.value.replace(/\s+/g, '') : input.value.trim();
        });
        if (group === 'pokemoncenter') delete changes.login_password;
        if (Object.prototype.hasOwnProperty.call(changes, 'login_email') && ids.length > 1) {
            message.textContent = 'Select one profile at a time when changing the retailer login email.';
            return;
        }
        const profileName = Object.prototype.hasOwnProperty.call(changes, 'profile_name') ? changes.profile_name : '';
        const loginPassword = changes.login_password;
        const gmailAppPassword = changes.gmail_app_password;
        const aycdAction = modal.querySelector('#bulkProfileAycdAction').value;
        const state = changes.state;
        const targetAddressRandomization = ['target', 'pokemoncenter'].includes(group) ? modal._targetAddressRandomization : null;
        if (!Object.keys(changes).length && aycdAction === 'keep' && !targetAddressRandomization) {
            message.textContent = 'Choose at least one change.';
            return;
        }
        saveButton.disabled = true;
        saveButton.textContent = 'Saving...';
        try {
            const response = await fetch(API + '/profiles/bulk', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
                body: JSON.stringify({
                    ids,
                    store: group,
                    profile_name: profileName || undefined,
                    login_password: loginPassword || undefined,
                    gmail_app_password: gmailAppPassword || undefined,
                    use_aycd_inbox: aycdAction === 'keep' ? undefined : aycdAction === 'enable',
                    target_address_randomization: targetAddressRandomization || undefined,
                    ...changes,
                    state: state || undefined
                })
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || data.error) throw new Error(data.error || 'Could not update selected profiles.');
            const updatedCount = data.updated_count || ids.length;
            const changedCount = Number(data.changed_fields?.length || Object.keys(changes).length + (targetAddressRandomization ? 1 : 0) || (aycdAction === 'keep' ? 0 : 1));
            message.textContent = targetAddressRandomization
                ? `Randomized and updated ${updatedCount} ${group === 'pokemoncenter' ? 'Pokémon Center' : 'Target'} profile${updatedCount === 1 ? '' : 's'} using the selected USPS secondary-address plan.`
                : `Updated ${updatedCount} profile${updatedCount === 1 ? '' : 's'} across ${changedCount} selected field${changedCount === 1 ? '' : 's'}.`;
            message.className = 'form-help success';
            ids.forEach((id) => selectedProfileIds.delete(String(id)));
            if (Object.keys(changes).length || group === 'target') targetProfileHealthCache = { data: null, loadedAt: 0 };
            if (Object.keys(changes).length || group === 'pokemoncenter') pokemonCenterProfileHealthCache = { data: null, loadedAt: 0 };
            await loadProfiles();
            setTimeout(() => modal.classList.remove('is-open'), 500);
        } catch (error) {
            message.textContent = error.message || 'Could not update selected profiles.';
            message.className = 'form-help error';
        } finally {
            saveButton.disabled = false;
            saveButton.textContent = 'Save selected profiles';
        }
    };
}

function targetBalanceZipChoices(store = 'target') {
    const cache = store === 'pokemoncenter' ? pokemonCenterProfileHealthCache : targetProfileHealthCache;
    const rows = Array.isArray(cache.data?.address_distribution)
        ? cache.data.address_distribution
        : [];
    const byZip = new Map();
    rows.forEach((row) => {
        const zip = String(row.zip || row.sample_address?.zip || '').match(/\d{5}/)?.[0] || '';
        if (!zip) return;
        const current = byZip.get(zip) || { zip, profileCount: 0, sample: null, addresses: [], addressKeys: new Set() };
        current.profileCount = Math.max(current.profileCount, Number(row.zip_profile_count || 0));
        if (!current.sample && row.sample_address) current.sample = row.sample_address;
        const address = row.sample_address || {};
        const addressKey = String(row.group_key || [address.address1, address.address2, address.city, address.state, zip].join('|')).trim();
        if (address.address1 && addressKey && !current.addressKeys.has(addressKey)) {
            current.addressKeys.add(addressKey);
            current.addresses.push({
                address1: address.address1 || '',
                address2: address.address2 || '',
                city: address.city || '',
                state: address.state || '',
                profile_count: Number(row.actual_count || 0),
                group_key: String(row.group_key || '')
            });
        }
        byZip.set(zip, current);
    });
    return [...byZip.values()].map((choice) => ({
        ...choice,
        addresses: choice.addresses.sort((a, b) =>
            String(a.address1 || '').localeCompare(String(b.address1 || ''), undefined, { numeric: true })
        )
    })).sort((a, b) => a.zip.localeCompare(b.zip));
}

function ensureTargetZipBalanceModal() {
    let modal = document.getElementById('targetZipBalanceModal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'targetZipBalanceModal';
    modal.className = 'bulk-edit-modal';
    modal.innerHTML = `
        <div class="bulk-edit-backdrop" data-target-balance-close></div>
        <section class="bulk-edit-dialog target-zip-balance-dialog" role="dialog" aria-modal="true" aria-labelledby="targetZipBalanceTitle">
            <div class="bulk-edit-header">
                <div>
                    <div class="eyebrow">TARGET ADDRESS BALANCER</div>
                    <h3 id="targetZipBalanceTitle">Evenly distribute one ZIP</h3>
                    <p class="subtle-text">Only your Target profiles already using the selected ZIP are included. Other ZIPs and separate billing-address fields stay unchanged.</p>
                </div>
                <button class="btn" type="button" data-target-balance-close>Close</button>
            </div>
            <div class="bulk-edit-body">
                <label class="field">
                    <span>ZIP code to balance</span>
                    <select class="input" id="targetBalanceZip"></select>
                    <small id="targetBalanceZipHelp"></small>
                </label>
                <div class="target-balance-destinations-header">
                    <div><strong>Addresses to use</strong><span>All saved physical addresses for this ZIP are loaded below. Existing address variations stay exactly as written for profiles that remain in their current group. Only excess profiles move. Edit a row to replace that physical address, or remove it to redistribute its profiles.</span></div>
                    <button class="btn btn-small" type="button" id="targetBalanceAddAddress">Add address</button>
                </div>
                <div id="targetBalanceAddressRows" class="target-balance-address-rows"></div>
                <div id="targetBalanceMessage" class="form-help"></div>
                <div id="targetBalancePreview" class="target-balance-preview" hidden></div>
            </div>
            <div class="bulk-edit-footer target-balance-footer">
                <button class="btn" type="button" data-target-balance-close>Cancel</button>
                <button class="btn" type="button" id="targetBalancePreviewButton">Preview distribution</button>
                <button class="btn btn-primary" type="button" id="targetBalanceApplyButton" disabled>Apply balanced addresses</button>
            </div>
        </section>`;
    document.body.appendChild(modal);
    modal.querySelectorAll('[data-target-balance-close]').forEach((element) => element.addEventListener('click', () => modal.classList.remove('is-open')));
    return modal;
}

function renderTargetBalanceAddressRows(modal, addresses) {
    const container = modal.querySelector('#targetBalanceAddressRows');
    container.innerHTML = (addresses || []).length ? (addresses || []).map((address, index) => `
        <div class="target-balance-address-row" data-target-balance-address-row data-target-balance-current-count="${Number(address.profile_count || 0)}">
            <div class="target-balance-address-row__identity"><div class="target-balance-address-row__number">${index + 1}</div><small>${Number(address.profile_count || 0)} current</small></div>
            <label><span>Address Line 1</span><input class="input" data-target-balance-field="address1" value="${escapeHTML(address.address1 || '')}" placeholder="194 Tabernacle Lane" /></label>
            <label><span>Address Line 2</span><input class="input" data-target-balance-field="address2" value="${escapeHTML(address.address2 || '')}" placeholder="Optional" /></label>
            <label><span>City</span><input class="input" data-target-balance-field="city" value="${escapeHTML(address.city || '')}" /></label>
            <label><span>State</span><input class="input" data-target-balance-field="state" value="${escapeHTML(address.state || '')}" maxlength="30" /></label>
            <button class="btn btn-small btn-danger" type="button" data-target-balance-remove aria-label="Remove address ${index + 1}">Remove</button>
        </div>`).join('') : '<div class="target-balance-address-empty">No addresses remain. Add at least one address before previewing the distribution.</div>';

    const invalidatePreview = () => {
        modal.dataset.previewPayload = '';
        modal.querySelector('#targetBalanceApplyButton').disabled = true;
        modal.querySelector('#targetBalancePreview').hidden = true;
    };
    container.querySelectorAll('input').forEach((input) => input.addEventListener('input', invalidatePreview));
    container.querySelectorAll('[data-target-balance-remove]').forEach((button) => button.addEventListener('click', () => {
        const values = collectTargetBalanceAddresses(modal);
        const index = [...container.querySelectorAll('[data-target-balance-address-row]')].indexOf(button.closest('[data-target-balance-address-row]'));
        values.splice(index, 1);
        renderTargetBalanceAddressRows(modal, values);
        invalidatePreview();
    }));
}

function collectTargetBalanceAddresses(modal) {
    return [...modal.querySelectorAll('[data-target-balance-address-row]')].map((row) => {
        const value = (name) => row.querySelector(`[data-target-balance-field="${name}"]`)?.value.trim() || '';
        return {
            address1: value('address1'), address2: value('address2'), city: value('city'), state: value('state'),
            profile_count: Number(row.dataset.targetBalanceCurrentCount || 0)
        };
    }).filter((address) => address.address1 || address.address2 || address.city || address.state);
}

function renderTargetBalancePreview(modal, data) {
    const preview = modal.querySelector('#targetBalancePreview');
    preview.hidden = false;
    preview.innerHTML = `
        <div class="target-balance-preview__summary"><strong>${Number(data.eligible_count || 0)} profiles in ZIP ${escapeHTML(data.zip || '')}</strong><span>${Number(data.changed_count || 0)} excess profiles will move · ${Number(data.unchanged_count || 0)} existing address variations will stay unchanged</span></div>
        <div class="target-balance-preview__grid">${(data.distribution || []).map((row) => {
            const address = row.address || {};
            const label = [address.address1, address.address2, [address.city, address.state, address.zip].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
            return `<div><strong>${Number(row.profile_count || 0)} profiles</strong><span>${escapeHTML(label)}</span><small>${Number(row.changed_count || 0)} will move here</small></div>`;
        }).join('')}</div>`;
}

function openTargetZipBalance(store = 'target') {
    const normalizedStore = store === 'pokemoncenter' ? 'pokemoncenter' : 'target';
    const storeLabel = normalizedStore === 'pokemoncenter' ? 'Pokémon Center' : 'Target';
    const storeCache = normalizedStore === 'pokemoncenter' ? pokemonCenterProfileHealthCache : targetProfileHealthCache;
    const modal = ensureTargetZipBalanceModal();
    const choices = targetBalanceZipChoices(normalizedStore);
    modal.dataset.store = normalizedStore;
    modal.querySelector('.eyebrow').textContent = `${storeLabel.toUpperCase()} ADDRESS BALANCER`;
    modal.querySelector('#targetZipBalanceTitle').textContent = `Evenly distribute one ${storeLabel} ZIP`;
    modal.querySelector('.bulk-edit-header .subtle-text').textContent = `Only your ${storeLabel} profiles already using the selected ZIP are included. Other ZIPs, stores, and separate billing-address fields stay unchanged.`;
    const zipSelect = modal.querySelector('#targetBalanceZip');
    const message = modal.querySelector('#targetBalanceMessage');
    const previewButton = modal.querySelector('#targetBalancePreviewButton');
    const applyButton = modal.querySelector('#targetBalanceApplyButton');
    const addButton = modal.querySelector('#targetBalanceAddAddress');
    const activeFilter = normalizedStore === 'pokemoncenter' ? pokemonCenterPhysicalAddressFilter : targetPhysicalAddressFilter;
    const activeZip = String(storeCache.data?.address_distribution?.find((row) => String(row.group_key || '') === activeFilter)?.zip || '');

    zipSelect.innerHTML = choices.map((choice) => `<option value="${escapeHTML(choice.zip)}" ${choice.zip === activeZip ? 'selected' : ''}>${escapeHTML(choice.zip)} — ${Number(choice.profileCount || 0)} ${escapeHTML(storeLabel)} profiles</option>`).join('');
    modal.dataset.previewPayload = '';
    message.textContent = '';
    message.className = 'form-help';
    modal.querySelector('#targetBalancePreview').hidden = true;
    applyButton.disabled = true;

    const resetRowsForZip = () => {
        const choice = choices.find((item) => item.zip === zipSelect.value) || choices[0] || {};
        const loadedCount = Array.isArray(choice.addresses) ? choice.addresses.length : 0;
        modal.querySelector('#targetBalanceZipHelp').textContent = `${Number(choice.profileCount || 0)} profiles currently use this ZIP. ${loadedCount} physical address${loadedCount === 1 ? '' : 'es'} loaded. Only these profiles can be changed.`;
        const sample = choice.sample || {};
        const existingAddresses = Array.isArray(choice.addresses) ? choice.addresses.map((address) => ({ ...address })) : [];
        renderTargetBalanceAddressRows(modal, existingAddresses.length ? existingAddresses : [{ city: sample.city || '', state: sample.state || '' }]);
        modal.dataset.previewPayload = '';
        modal.querySelector('#targetBalancePreview').hidden = true;
        applyButton.disabled = true;
    };
    resetRowsForZip();
    zipSelect.onchange = resetRowsForZip;
    addButton.onclick = () => {
        const values = collectTargetBalanceAddresses(modal);
        const choice = choices.find((item) => item.zip === zipSelect.value) || {};
        const sample = choice.sample || {};
        values.push({ city: sample.city || '', state: sample.state || '', profile_count: 0 });
        renderTargetBalanceAddressRows(modal, values);
        modal.dataset.previewPayload = '';
        applyButton.disabled = true;
    };

    previewButton.onclick = async () => {
        const payload = { store: normalizedStore, zip: zipSelect.value, addresses: collectTargetBalanceAddresses(modal), preview: true };
        previewButton.disabled = true;
        previewButton.textContent = 'Building preview...';
        message.textContent = '';
        try {
            const response = await fetch(API + '/target-address-balance', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
                body: JSON.stringify(payload)
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || data.error) throw new Error(data.error || 'Could not preview the address balance.');
            modal.dataset.previewPayload = JSON.stringify(payload);
            renderTargetBalancePreview(modal, data);
            applyButton.disabled = false;
            message.textContent = 'Preview ready. Review each address count before applying.';
            message.className = 'form-help success';
        } catch (error) {
            modal.dataset.previewPayload = '';
            applyButton.disabled = true;
            message.textContent = error.message || 'Could not preview the address balance.';
            message.className = 'form-help error';
        } finally {
            previewButton.disabled = false;
            previewButton.textContent = 'Preview distribution';
        }
    };

    applyButton.onclick = async () => {
        const previewPayload = JSON.parse(modal.dataset.previewPayload || 'null');
        if (!previewPayload) return;
        const previewText = modal.querySelector('.target-balance-preview__summary')?.textContent || '';
        if (!confirm(`Apply this balance to ${previewPayload.zip}?\n\n${previewText}\n\nProfiles in every other ZIP will remain unchanged.`)) return;
        applyButton.disabled = true;
        applyButton.textContent = 'Applying...';
        try {
            const response = await fetch(API + '/target-address-balance', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
                body: JSON.stringify({ ...previewPayload, preview: false, confirm_zip: previewPayload.zip })
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || data.error) throw new Error(data.error || 'Could not apply the address balance.');
            renderTargetBalancePreview(modal, data);
            message.textContent = `Balanced ${Number(data.eligible_count || 0)} ${storeLabel} profiles in ZIP ${data.zip}. ${Number(data.updated_count || 0)} shipping addresses were changed.`;
            message.className = 'form-help success';
            modal.dataset.previewPayload = '';
            if (normalizedStore === 'pokemoncenter') {
                pokemonCenterPhysicalAddressFilter = '';
                pokemonCenterProfileHealthCache = { data: null, loadedAt: 0 };
            } else {
                targetPhysicalAddressFilter = '';
                targetProfileHealthCache = { data: null, loadedAt: 0 };
            }
            await loadProfiles();
        } catch (error) {
            message.textContent = error.message || 'Could not apply the address balance.';
            message.className = 'form-help error';
            applyButton.disabled = false;
        } finally {
            applyButton.textContent = 'Apply balanced addresses';
        }
    };
    modal.classList.add('is-open');
}

async function updateSelectedPersonalTargetAccounts(isEnabled) {
    const visibleIds = new Set(visibleDashboardProfileIdsByGroup.get('target') || []);
    const ids = allDashboardProfiles
        .filter((profile) => profileInGroup(profile, 'target') && visibleIds.has(String(profile.id)) && selectedProfileIds.has(String(profile.id)))
        .map((profile) => String(profile.id));
    if (!ids.length) return;
    const action = isEnabled ? 'turn on' : 'pause';
    const warning = isEnabled
        ? `Turn on ${ids.length} selected personal Target account(s)? They will be removed from shared use immediately and restored to your personal exports.`
        : `Pause ${ids.length} selected personal Target account(s)? Their Target logins will be placed in the extra-account pool for the next assignment round. Your shipping and payment details are never shared.`;
    if (!confirm(warning)) return;
    try {
        const response = await fetch(API + '/target-personal-accounts/status', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
            body: JSON.stringify({ ids, is_enabled: isEnabled })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.error) throw new Error(data.error || `Could not ${action} the selected Target accounts.`);
        ids.forEach((id) => selectedProfileIds.delete(String(id)));
        targetProfileHealthCache = { data: null, loadedAt: 0 };
        await loadProfiles();
        alert(isEnabled
            ? `${data.updated_count || ids.length} account(s) are on and back in your personal Target exports.`
            : `${data.updated_count || ids.length} account(s) are paused and available for the next extra-account assignment round.`);
    } catch (error) {
        alert(error.message || `Could not ${action} the selected Target accounts.`);
    }
}

function bindProfileDashboardControls() {
    document.querySelectorAll('[data-profile-search]').forEach((input) => {
        input.addEventListener('input', () => {
            profileGroupFilters[input.dataset.profileSearch] = input.value || '';
            loadProfiles();
        });
    });
    document.querySelectorAll('[data-target-health-filter]').forEach((select) => {
        select.addEventListener('change', () => {
            targetProfileHealthFilter = select.value || 'all';
            loadProfiles();
        });
    });
    document.querySelectorAll('[data-pokemon-center-health-filter]').forEach((select) => {
        select.addEventListener('change', () => {
            pokemonCenterProfileHealthFilter = select.value || 'all';
            loadProfiles();
        });
    });
    document.querySelectorAll('[data-target-address-filter]').forEach((button) => {
        button.addEventListener('click', async () => {
            const key = String(button.dataset.targetAddressFilter || '');
            targetPhysicalAddressFilter = targetPhysicalAddressFilter === key ? '' : key;
            await loadProfiles();
            document.querySelector('[data-profile-list-anchor="target"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
    });
    document.querySelectorAll('[data-target-address-filter-clear]').forEach((button) => {
        button.addEventListener('click', async () => {
            targetPhysicalAddressFilter = '';
            await loadProfiles();
            document.querySelector('[data-profile-list-anchor="target"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
    });
    document.querySelectorAll('[data-profile-address-filter]').forEach((button) => {
        button.addEventListener('click', async () => {
            const store = String(button.dataset.profileAddressStore || 'target');
            const key = String(button.dataset.profileAddressFilter || '');
            if (store === 'pokemoncenter') {
                pokemonCenterPhysicalAddressFilter = pokemonCenterPhysicalAddressFilter === key ? '' : key;
            } else {
                targetPhysicalAddressFilter = targetPhysicalAddressFilter === key ? '' : key;
            }
            await loadProfiles();
            document.querySelector(`[data-profile-list-anchor="${store}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
    });
    document.querySelectorAll('[data-profile-address-filter-clear]').forEach((button) => {
        button.addEventListener('click', async () => {
            const store = String(button.dataset.profileAddressFilterClear || 'target');
            if (store === 'pokemoncenter') pokemonCenterPhysicalAddressFilter = '';
            else targetPhysicalAddressFilter = '';
            await loadProfiles();
            document.querySelector(`[data-profile-list-anchor="${store}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
    });
    document.querySelectorAll('[data-target-address-pool-add]').forEach((button) => {
        button.addEventListener('click', async () => {
            const address1 = prompt('Physical address line 1 (example: 194 Tabernacle Lane):');
            if (!address1) return;
            const city = prompt('City:') || '';
            const state = prompt('State:') || '';
            const zip = prompt('ZIP code:') || '';
            const label = prompt('Optional label for this address (example: Address 1):') || '';
            try {
                const response = await fetch(API + '/target-address-pool', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
                    body: JSON.stringify({ address1, city, state, zip, label })
                });
                const data = await response.json().catch(() => ({}));
                if (!response.ok || data.error) throw new Error(data.error || 'Could not add address.');
                targetProfileHealthCache = { data: null, loadedAt: 0 };
                await loadProfiles();
            } catch (error) { alert(error.message || 'Could not add address.'); }
        });
    });
    document.querySelectorAll('[data-target-address-balance-open]').forEach((button) => {
        button.addEventListener('click', () => openTargetZipBalance('target'));
    });
    document.querySelectorAll('[data-profile-address-pool-add]').forEach((button) => {
        button.addEventListener('click', async () => {
            const store = String(button.dataset.profileAddressPoolAdd || 'target');
            const storeLabel = store === 'pokemoncenter' ? 'Pokémon Center' : 'Target';
            const address1 = prompt(`Physical address line 1 for ${storeLabel} (example: 194 Tabernacle Lane):`);
            if (!address1) return;
            const city = prompt('City:') || '';
            const state = prompt('State:') || '';
            const zip = prompt('ZIP code:') || '';
            const label = prompt('Optional label for this address (example: Address 1):') || '';
            try {
                const response = await fetch(API + '/target-address-pool', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
                    body: JSON.stringify({ store, address1, city, state, zip, label })
                });
                const data = await response.json().catch(() => ({}));
                if (!response.ok || data.error) throw new Error(data.error || 'Could not add address.');
                if (store === 'pokemoncenter') pokemonCenterProfileHealthCache = { data: null, loadedAt: 0 };
                else targetProfileHealthCache = { data: null, loadedAt: 0 };
                await loadProfiles();
            } catch (error) { alert(error.message || 'Could not add address.'); }
        });
    });
    document.querySelectorAll('[data-profile-address-balance-open]').forEach((button) => {
        button.addEventListener('click', () => openTargetZipBalance(String(button.dataset.profileAddressBalanceOpen || 'target')));
    });
    document.querySelectorAll('[data-target-address-pool-remove]').forEach((button) => {
        button.addEventListener('click', async () => {
            const id = String(button.dataset.targetAddressPoolRemove || '');
            if (!id || !confirm('Remove this physical address from the balancing pool? Profiles will not be changed.')) return;
            try {
                const response = await fetch(API + '/target-address-pool/' + encodeURIComponent(id), {
                    method: 'DELETE', headers: { Authorization: 'Bearer ' + token() }
                });
                const data = await response.json().catch(() => ({}));
                if (!response.ok || data.error) throw new Error(data.error || 'Could not remove address.');
                targetProfileHealthCache = { data: null, loadedAt: 0 };
                await loadProfiles();
            } catch (error) { alert(error.message || 'Could not remove address.'); }
        });
    });
    document.querySelectorAll('[data-target-balance-select]').forEach((button) => {
        button.addEventListener('click', () => {
            const key = String(button.dataset.targetBalanceSelect || '');
            const excess = Math.max(0, Number(button.dataset.targetBalanceExcess || 0));
            const group = (targetProfileHealthCache.data?.address_distribution || []).find((row) => String(row.group_key || '') === key);
            if (!group || !excess) return;
            const ids = (group.profile_ids || []).slice(-excess).map(String);
            ids.forEach((id) => selectedProfileIds.add(id));
            loadProfiles();
        });
    });
    document.querySelectorAll('[data-profile-address-pool-remove]').forEach((button) => {
        button.addEventListener('click', async () => {
            const id = String(button.dataset.profileAddressPoolRemove || '');
            const store = String(button.dataset.profileAddressStore || 'target');
            if (!id || !confirm('Remove this physical address from the balancing pool? Profiles will not be changed.')) return;
            try {
                const response = await fetch(API + '/target-address-pool/' + encodeURIComponent(id) + '?store=' + encodeURIComponent(store), {
                    method: 'DELETE', headers: { Authorization: 'Bearer ' + token() }
                });
                const data = await response.json().catch(() => ({}));
                if (!response.ok || data.error) throw new Error(data.error || 'Could not remove address.');
                if (store === 'pokemoncenter') pokemonCenterProfileHealthCache = { data: null, loadedAt: 0 };
                else targetProfileHealthCache = { data: null, loadedAt: 0 };
                await loadProfiles();
            } catch (error) { alert(error.message || 'Could not remove address.'); }
        });
    });
    document.querySelectorAll('[data-profile-balance-select]').forEach((button) => {
        button.addEventListener('click', () => {
            const store = String(button.dataset.profileBalanceStore || 'target');
            const key = String(button.dataset.profileBalanceSelect || '');
            const excess = Math.max(0, Number(button.dataset.profileBalanceExcess || 0));
            const cache = store === 'pokemoncenter' ? pokemonCenterProfileHealthCache : targetProfileHealthCache;
            const group = (cache.data?.address_distribution || []).find((row) => String(row.group_key || '') === key);
            if (!group || !excess) return;
            (group.profile_ids || []).slice(-excess).map(String).forEach((id) => selectedProfileIds.add(id));
            loadProfiles();
        });
    });
    document.querySelectorAll('[data-profile-select]').forEach((checkbox) => {
        checkbox.addEventListener('change', () => {
            const id = String(checkbox.dataset.profileSelect || '');
            if (checkbox.checked) selectedProfileIds.add(id); else selectedProfileIds.delete(id);
            loadProfiles();
        });
    });
    document.querySelectorAll('[data-profile-select-visible]').forEach((button) => {
        button.addEventListener('click', () => {
            const group = button.dataset.profileSelectVisible;
            const visibleIds = visibleDashboardProfileIdsByGroup.get(group) || [];
            visibleIds.forEach((id) => selectedProfileIds.add(String(id)));
            loadProfiles();
        });
    });
    document.querySelectorAll('[data-profile-select-declined]').forEach((button) => {
        button.addEventListener('click', () => {
            const pokemonCenterIds = allDashboardProfiles
                .filter((profile) => profileInGroup(profile, 'pokemoncenter'))
                .map((profile) => String(profile.id));
            pokemonCenterIds.forEach((id) => selectedProfileIds.delete(id));
            const declinedIds = (pokemonCenterProfileHealthCache.data?.profiles || [])
                .filter((profile) => profile?.current_status === 'payment_decline')
                .map((profile) => String(profile.profile_id));
            declinedIds.forEach((id) => selectedProfileIds.add(id));
            profileGroupFilters.pokemoncenter = '';
            pokemonCenterProfileHealthFilter = 'payment_decline';
            loadProfiles();
        });
    });
    document.querySelectorAll('[data-profile-edit-group]').forEach((button) => {
        button.addEventListener('click', () => {
            const group = button.dataset.profileEditGroup;
            const visibleIds = new Set(visibleDashboardProfileIdsByGroup.get(group) || []);
            const ids = allDashboardProfiles.filter((p) => profileInGroup(p, group) && visibleIds.has(String(p.id)) && selectedProfileIds.has(String(p.id))).map((p) => String(p.id));
            if (!ids.length) return;
            openBulkProfileEdit(group, ids);
        });
    });
    document.querySelectorAll('[data-target-personal-status]').forEach((button) => {
        button.addEventListener('click', () => updateSelectedPersonalTargetAccounts(button.dataset.targetPersonalStatus === 'on'));
    });
    document.querySelectorAll('[data-profile-delete-group]').forEach((button) => {
        button.addEventListener('click', async () => {
            const group = button.dataset.profileDeleteGroup;
            const visibleIds = new Set(visibleDashboardProfileIdsByGroup.get(group) || []);
            const ids = allDashboardProfiles.filter((p) => profileInGroup(p, group) && visibleIds.has(String(p.id)) && selectedProfileIds.has(String(p.id))).map((p) => String(p.id));
            if (!ids.length) return;
            if (!confirm(`Delete ${ids.length} selected ${group} profile(s)?`)) return;
            const res = await fetch(API + '/profiles/bulk', {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
                body: JSON.stringify({ ids })
            });
            const data = await res.json();
            if (data.error) {
                alert(data.error);
                return;
            }
            ids.forEach((id) => selectedProfileIds.delete(String(id)));
            if (group === 'target') targetProfileHealthCache = { data: null, loadedAt: 0 };
            if (group === 'pokemoncenter') pokemonCenterProfileHealthCache = { data: null, loadedAt: 0 };
            await loadProfiles();
        });
    });
}


function bindRaffleBuilderControls() {
    if (raffleBuilderBound) return;

    const button = document.getElementById("raffleBuilderButton");
    const emailsInput = document.getElementById("raffleBuilderEmails");
    const zipInput = document.getElementById("raffleBuilderZip");
    const message = document.getElementById("raffleBuilderMessage");

    if (!button || !emailsInput || !zipInput || !message) return;

    raffleBuilderBound = true;

    button.addEventListener("click", async () => {
        message.textContent = "";
        message.className = "form-help";

        const emails = emailsInput.value.trim();
        const zip = zipInput.value.trim();

        if (!emails) {
            message.textContent = "Add at least one email.";
            return;
        }

        if (!/^\d{5}(-\d{4})?$/.test(zip)) {
            message.textContent = "Enter a valid 5-digit ZIP code.";
            return;
        }

        button.disabled = true;
        const originalText = button.textContent;
        button.textContent = "Building...";

        try {
            const res = await fetch(API + "/profiles/raffle-builder", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: "Bearer " + token()
                },
                body: JSON.stringify({ emails, zip })
            });

            let data = {};
            try {
                data = await res.json();
            } catch (_) {
                data = {};
            }

            if (!res.ok || data.error) {
                throw new Error(data.error || "Could not build raffle profiles.");
            }

            const created = Number(data.created_count || data.created?.length || 0);
            const skipped = Number(data.skipped_count || data.skipped?.length || 0);
            const errors = Number(data.error_count || data.errors?.length || 0);

            const firstSkipped = Array.isArray(data.skipped) && data.skipped.length ? ` First skipped: ${data.skipped[0].email || "email"} - ${data.skipped[0].reason || "duplicate"}.` : "";
            const firstError = Array.isArray(data.errors) && data.errors.length ? ` First error: ${data.errors[0].email || "email"} - ${data.errors[0].reason || "error"}.` : "";
            message.textContent = `Built ${created} raffle profile${created === 1 ? "" : "s"}. Skipped ${skipped}. Errors ${errors}.${firstSkipped}${firstError}`;
            emailsInput.value = "";

            raffleBuilderBound = false;
            await loadProfiles();
        } catch (err) {
            message.textContent = err.message || "Could not build raffle profiles.";
        } finally {
            button.disabled = false;
            button.textContent = originalText || "Build Raffle Profiles";
        }
    });
}


function bindProfileImportControls() {
    if (profileImportBound) return;
    const showButton = document.getElementById('showProfileImportButton');
    const panel = document.getElementById('profileImportPanel');
    const importButton = document.getElementById('profileImportButton');
    const fileInput = document.getElementById('profileImportFile');
    const typeSelect = document.getElementById('profileImportType');
    const message = document.getElementById('profileImportMessage');
    const downloadPokemonButton = document.getElementById('downloadMyStellarPokemonCenterButton');
    let reportBox = document.getElementById('profileImportReport');
    if (!reportBox && message?.parentElement) {
        reportBox = document.createElement('textarea');
        reportBox.id = 'profileImportReport';
        reportBox.className = 'input';
        reportBox.readOnly = true;
        reportBox.style.display = 'none';
        reportBox.style.marginTop = '8px';
        reportBox.style.minHeight = '160px';
        reportBox.style.whiteSpace = 'pre';
        reportBox.placeholder = 'Skipped/error profile details will appear here.';
        message.parentElement.appendChild(reportBox);
    }

    const clearImportReport = () => {
        if (!reportBox) return;
        reportBox.value = '';
        reportBox.style.display = 'none';
    };

    const profileLabelForImportIssue = (item = {}) => {
        return item.profile_name || item.name || item.email || item.id || 'Unknown profile';
    };

    const renderImportReport = (data = {}) => {
        if (!reportBox) return;
        const lines = [];
        const skipped = Array.isArray(data.skipped) ? data.skipped : [];
        const errors = Array.isArray(data.errors) ? data.errors : [];
        if (skipped.length) {
            lines.push(`Skipped profiles (${skipped.length})`);
            skipped.forEach((item, index) => {
                lines.push(`${index + 1}. ${profileLabelForImportIssue(item)} - ${item.reason || 'Skipped'}`);
            });
        }
        if (errors.length) {
            if (lines.length) lines.push('');
            lines.push(`Error profiles (${errors.length})`);
            errors.forEach((item, index) => {
                lines.push(`${index + 1}. ${profileLabelForImportIssue(item)} - ${item.reason || item.error || 'Error'}`);
            });
        }
        reportBox.value = lines.join('\n');
        reportBox.style.display = lines.length ? 'block' : 'none';
    };

    if (!fileInput || !typeSelect || !message || !importButton) return;
    profileImportBound = true;

    if (showButton && panel) {
        showButton.addEventListener('click', () => {
            const hidden = panel.style.display === 'none' || !panel.style.display;
            panel.style.display = hidden ? 'block' : 'none';
        });
    }

    const parseCsvProfiles = (raw) => {
        const rows = [];
        let row = [], field = '', quoted = false;
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (quoted) {
                if (ch === '"' && raw[i + 1] === '"') { field += '"'; i++; }
                else if (ch === '"') quoted = false;
                else field += ch;
            } else if (ch === '"') quoted = true;
            else if (ch === ',') { row.push(field); field = ''; }
            else if (ch === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
            else field += ch;
        }
        if (field.length || row.length) { row.push(field.replace(/\r$/, '')); rows.push(row); }
        const nonEmpty = rows.filter((r) => r.some((v) => String(v || '').trim()));
        if (nonEmpty.length < 2) throw new Error('No profiles were found in that CSV file.');
        const headers = nonEmpty[0].map((h) => String(h || '').trim());
        if (!headers.includes('profile_name') || !headers.includes('email')) {
            throw new Error('That CSV is not a recognized Shikari profile export (profile_name/email columns are missing).');
        }
        return nonEmpty.slice(1).map((values) => {
            const item = {};
            headers.forEach((header, index) => { if (header) item[header] = values[index] ?? ''; });
            item.import_source = 'shikari_csv';
            return item;
        });
    };

    const normalizeImportText = (rawText, fileName = '') => {
        const raw = String(rawText || '').replace(/^\uFEFF/, '').trim();
        if (!raw) throw new Error('That import file is empty.');
        if (/^<!doctype\s+html/i.test(raw) || /^<html[\s>]/i.test(raw)) {
            throw new Error('That file is an HTML page, not a profile export. Re-export the profiles and choose the profile export file directly.');
        }
        const csvByName = /\.csv$/i.test(String(fileName || ''));
        const csvByHeader = /^profile_name\s*,/i.test(raw);
        if (csvByName || csvByHeader) return parseCsvProfiles(raw);
        try {
            return JSON.parse(raw);
        } catch (firstError) {
            const firstArray = raw.indexOf('[');
            const firstObject = raw.indexOf('{');
            const starts = [firstArray, firstObject].filter((idx) => idx >= 0);
            const start = starts.length ? Math.min(...starts) : -1;
            const endArray = raw.lastIndexOf(']');
            const endObject = raw.lastIndexOf('}');
            const end = Math.max(endArray, endObject);
            if (start >= 0 && end > start) {
                const sliced = raw.slice(start, end + 1);
                try { return JSON.parse(sliced); } catch {}
            }
            throw new Error('That file could not be read as a profile export. Upload a supported JSON export or Shikari CSV.');
        }
    };

    const detectImportFormat = (parsed) => {
        const text = JSON.stringify(parsed || {}).slice(0, 50000).toLowerCase();
        if (text.includes('prism') || text.includes('refract')) return 'refract';
        if (text.includes('stellar')) return 'stellar';
        return 'auto';
    };

    const extractProfilesFromImport = (parsed) => {
        let profiles = [];
        if (Array.isArray(parsed)) profiles = parsed;
        else if (Array.isArray(parsed?.profiles)) profiles = parsed.profiles;
        else if (Array.isArray(parsed?.data?.profiles)) profiles = parsed.data.profiles;
        else if (Array.isArray(parsed?.profileList)) profiles = parsed.profileList;
        else if (Array.isArray(parsed?.Profiles)) profiles = parsed.Profiles;

        if (!profiles.length) throw new Error('No profiles were found in that file.');
        const detected = detectImportFormat(parsed);
        return profiles.map((profile) => ({ ...profile, import_source: profile.import_source || detected }));
    };

    const downloadPokemonCenterStellarProfiles = async (convertedRows = null) => {
        const date = new Date().toISOString().slice(0, 10);
        const filename = `stellar-pokemon-center-profiles-${date}`;
        if (Array.isArray(convertedRows)) {
            if (!convertedRows.length) throw new Error('No valid Shikari profiles were available for the Stellar file.');
            const blob = new Blob([JSON.stringify(convertedRows, null, 2)], { type: 'application/json' });
            const downloadUrl = window.URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = downloadUrl;
            anchor.download = filename + '.json';
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            window.URL.revokeObjectURL(downloadUrl);
            return;
        }
        const params = new URLSearchParams({ filename });
        await downloadExportFile(
            API + '/profiles/export/stellar-pokemon-center?' + params.toString(),
            filename + '.json'
        );
    };

    if (downloadPokemonButton) {
        downloadPokemonButton.addEventListener('click', async () => {
            const originalText = downloadPokemonButton.textContent;
            downloadPokemonButton.disabled = true;
            downloadPokemonButton.textContent = 'Building Stellar file...';
            message.textContent = '';
            try {
                await downloadPokemonCenterStellarProfiles();
                message.textContent = 'Your current Pokémon Center profiles were downloaded in Stellar JSON format.';
            } catch (error) {
                message.textContent = error.message || 'Could not build the Stellar Pokémon Center file.';
            } finally {
                downloadPokemonButton.disabled = false;
                downloadPokemonButton.textContent = originalText || 'Download My Current Stellar PKC File';
            }
        });
    }

    const runProfileImport = async () => {
        message.textContent = '';
        clearImportReport();
        const file = fileInput.files?.[0];
        if (!file) {
            message.textContent = 'Choose a profile export file first.';
            return;
        }
        importButton.disabled = true;
        if (downloadPokemonButton) downloadPokemonButton.disabled = true;
        const originalText = importButton.textContent;
        importButton.textContent = 'Importing...';
        try {
            const text = await file.text();
            const parsed = normalizeImportText(text, file.name);
            const profiles = extractProfilesFromImport(parsed);
            const importSource = profiles[0]?.import_source || 'auto';
            const destinationStore = typeSelect.value;
            const destinationLabel = typeSelect.options[typeSelect.selectedIndex]?.textContent?.trim() || destinationStore;
            const isShikariPokemonCenterConversion = destinationStore === 'pokemoncenter' && importSource === 'shikari_csv';
            const effectiveImportSource = isShikariPokemonCenterConversion ? 'shikari_target_csv' : importSource;
            const res = await fetch(API + '/profiles/import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
                body: JSON.stringify({
                    account_type: destinationStore,
                    assigned_stores: [destinationStore],
                    import_source: effectiveImportSource,
                    profiles
                })
            });
            const responseText = await res.text();
            let data = {};
            try {
                data = responseText ? JSON.parse(responseText) : {};
            } catch {
                if (responseText.trim().startsWith('<')) {
                    throw new Error('The server rejected the import before it reached the profile importer. This is usually a request-size limit.');
                }
                throw new Error(responseText || 'Could not import profiles.');
            }
            if (!res.ok || data.error) throw new Error(data.error || 'Could not import profiles.');
            const skippedCount = Number(data.skipped_count || 0);
            const errorCount = Number(data.error_count || 0);
            const detailText = skippedCount || errorCount ? ' Review the skipped/error details below.' : '';
            renderImportReport(data);
            fileInput.value = '';
            await loadProfiles();

            let stellarText = '';
            if (isShikariPokemonCenterConversion) {
                importButton.textContent = 'Downloading Stellar file...';
                try {
                    await downloadPokemonCenterStellarProfiles(data.stellar_profiles);
                    stellarText = ' The Stellar Pokémon Center JSON file was also downloaded.';
                } catch (downloadError) {
                    stellarText = ` The profiles were imported, but the Stellar download failed: ${downloadError.message || 'try the current PKC download button again'}.`;
                }
            }
            message.textContent = `Import complete for ${destinationLabel}. Imported ${data.imported_count || 0}, skipped ${skippedCount}, errors ${errorCount}.${stellarText}${detailText}`;
        } catch (error) {
            message.textContent = error.message || 'Could not import profiles.';
        } finally {
            importButton.disabled = false;
            if (downloadPokemonButton) downloadPokemonButton.disabled = false;
            importButton.textContent = originalText || 'Import Profiles';
        }
    };

    importButton.addEventListener('click', runProfileImport);
}

function createProfile() {
    localStorage.removeItem("edit");
    location = "profile.html";
}

function edit(id) {
    localStorage.edit = id;
    location = "profile.html";
}

async function del(id) {
    await fetch(API + "/profiles/" + id, {
        method: "DELETE",
        headers: { Authorization: "Bearer " + token() }
    });

    location.reload();
}

/* ================= PROFILE FORM ================= */

async function loadProfileEditor() {
    const form = document.getElementById("profileForm");
    if (!form) return;

    const refreshedUser = await refreshCurrentUserFromServer();
    const user = refreshedUser || currentUser();

    const adminButton = document.getElementById("adminPanelButtonProfile");
    if (isAdminRole(user?.role) && adminButton) {
        adminButton.style.display = "inline-block";
    }

    const isSuperAdmin = String(user?.role || '').toLowerCase() === 'super_admin';
    document.querySelectorAll('[data-super-admin-store="walmart"]').forEach((el) => {
        el.style.display = isSuperAdmin ? '' : 'none';
        const input = el.querySelector('input[name="assigned_stores"][value="walmart"]');
        if (input && !isSuperAdmin) input.checked = false;
    });

    const accountTypeSelect = document.getElementById("account_type");
    document.querySelectorAll('input[name="assigned_stores"]').forEach((input) => {
        input.addEventListener('change', () => {
            toggleAccountCredentialFields();
            updateStoreProfileGuidance();
        });
    });

    const editId = localStorage.getItem("edit");
    if (!editId) {
        if (!selectedStoreAssignments().length) {
            setStoreAssignments(['general']);
        }
        toggleAccountCredentialFields();
        return;
    }

    const res = await fetch(API + "/profiles", {
        headers: { Authorization: "Bearer " + token() }
    });
    const profiles = await res.json();

    if (!Array.isArray(profiles)) return;

    const profile = profiles.find((p) => p.id === editId);
    if (!profile) {
        toggleAccountCredentialFields();
        return;
    }

    const addr = profile.addresses?.[0] || {};
    const pay = profile.payments?.[0] || {};
    const account = profile.accounts?.[0] || {};

    profile_name.value = profile.profile_name || "";
    account_type.value = profile.account_type || "general";
    setStoreAssignments(profileAssignedStores(profile).filter((store) => store !== 'walmart' || String(user?.role || '').toLowerCase() === 'super_admin'));
    first_name.value = addr.first_name || "";
    last_name.value = addr.last_name || "";
    email.value = addr.email || "";
    phone.value = addr.phone || "";
    address1.value = addr.address1 || "";
    const address2Input = document.getElementById("address2");
    if (address2Input) address2Input.value = addr.address2 || "";
    city.value = addr.city || "";
    state.value = addr.state || "";
    zip.value = addr.zip || "";
    card.value = pay.card_number || "";
    exp_month.value = pay.exp_month || "";
    exp_year.value = pay.exp_year || "";
    cvv.value = pay.cvv || "";

    toggleAccountCredentialFields(profile);
}

const profileForm = document.getElementById("profileForm");
if (profileForm) {
    profileForm.onsubmit = async (e) => {
        e.preventDefault();

        const message = document.getElementById("profileMessage");
        const editId = localStorage.getItem("edit");
        let assignedStores = selectedStoreAssignments().length ? selectedStoreAssignments() : ['general'];
        const editorUser = currentUser();
        if (String(editorUser?.role || '').toLowerCase() !== 'super_admin') assignedStores = assignedStores.filter((store) => store !== 'walmart');
        if (!assignedStores.length) assignedStores = ['general'];
        if (account_type) account_type.value = assignedStores[0] || 'general';

        const storeCredentials = collectStoreCredentials(assignedStores);
        const firstCredential = Object.values(storeCredentials)[0] || {};

        const payload = {
            profile_name: profile_name.value.trim(),
            account_type: assignedStores[0] || 'general',
            assigned_stores: assignedStores,
            first_name: first_name.value.trim(),
            last_name: last_name.value.trim(),
            email: email.value.trim(),
            phone: phone.value.trim(),
            address1: address1.value.trim(),
            address2: document.getElementById("address2")?.value.trim() || "",
            city: city.value.trim(),
            state: state.value,
            zip: zip.value.trim(),
            card: card.value.trim(),
            exp_month: exp_month.value.trim(),
            exp_year: exp_year.value.trim(),
            cvv: cvv.value.trim(),
            store_credentials: storeCredentials,
            account_login_email: firstCredential.login_email || "",
            account_login_password: firstCredential.login_password || "",
            gmail_app_password: firstCredential.gmail_app_password || "",
            amazon_2fa_secret: firstCredential.amazon_2fa_secret || ""
        };

        const url = editId ? API + "/profiles/" + editId : API + "/profiles";
        const method = editId ? "PUT" : "POST";

        const res = await fetch(url, {
            method,
            headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer " + token()
            },
            body: JSON.stringify(payload)
        });

        const data = await res.json();

        if (data.error) {
            if (message) {
                message.textContent = data.error;
                message.style.color = "#b91c1c";
            }
            return;
        }

        localStorage.removeItem("edit");
        location = "dashboard.html";
    };
}

/* ================= ADMIN INVITES ================= */

function inviteStatusBadge(invite) {
    if (invite.canceled) return "Canceled";
    if (invite.used) return "Used";
    return "Active";
}

function userStatusBadge(user) {
    if (user.revoked) return "Revoked";
    return "Active";
}

function handleInviteRoleChange() {
    const roleSelect = document.getElementById("inviteRoleSelect");
    const quantitySelect = document.getElementById("inviteQuantitySelect");
    const ownerField = document.getElementById("inviteOwnerField");
    const ownerSelect = document.getElementById("inviteOwnerAdminSelect");

    if (!roleSelect || !quantitySelect) return;

    const selectedRole = roleSelect.value;
    const superAdmin = isSuperAdmin();

    if (!superAdmin && selectedRole === "admin") {
        roleSelect.value = "user";
        quantitySelect.disabled = false;
        if (ownerField) ownerField.style.display = "none";
        return;
    }

    if (selectedRole === "admin") {
        quantitySelect.value = "1";
        quantitySelect.disabled = true;
        if (ownerField) ownerField.style.display = "none";
        if (ownerSelect) ownerSelect.value = "";
    } else {
        quantitySelect.disabled = false;
        if (ownerField) ownerField.style.display = superAdmin ? "block" : "none";
    }
}

async function loadInviteOwnerAdmins() {
    const ownerSelect = document.getElementById("inviteOwnerAdminSelect");
    const ownerField = document.getElementById("inviteOwnerField");

    if (!ownerSelect || !ownerField) return;

    if (!isSuperAdmin()) {
        ownerField.style.display = "none";
        return;
    }

    try {
        const res = await fetch(API + "/admin/users?all=1&role=admin", {
            headers: { Authorization: "Bearer " + token() }
        });
        const payload = await res.json();
        const admins = Array.isArray(payload) ? payload : (payload.items || []);

        ownerSelect.innerHTML = `<option value="">My users / Super admin group</option>`;
        admins
            .filter((adminUser) => adminUser && adminUser.id && !adminUser.revoked)
            .forEach((adminUser) => {
                const option = document.createElement("option");
                option.value = adminUser.id;
                option.textContent = userDisplayName(adminUser);
                ownerSelect.appendChild(option);
            });
    } catch (err) {
        console.error("Could not load invite owner admins", err);
        ownerSelect.innerHTML = `<option value="">My users / Super admin group</option>`;
    }
}

function setupInviteControls() {
    const roleSelect = document.getElementById("inviteRoleSelect");
    const quantitySelect = document.getElementById("inviteQuantitySelect");

    if (!roleSelect || !quantitySelect) return;

    if (!isSuperAdmin()) {
        roleSelect.innerHTML = `<option value="user">User Invite</option>`;
    } else {
        loadInviteOwnerAdmins();
    }

    handleInviteRoleChange();
}

async function createInvite(inviteRole = "user", quantity = 1, ownerAdminId = "") {
    const resultBox = document.getElementById("inviteResult");
    if (!resultBox) return;

    const body = {
        invite_role: inviteRole,
        quantity
    };

    if (inviteRole === "user" && ownerAdminId) {
        body.owner_admin_id = ownerAdminId;
    }

    const res = await fetch(API + "/admin/create-invite", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + token()
        },
        body: JSON.stringify(body)
    });

    const data = await res.json();

    if (data.error) {
        resultBox.innerText = data.error;
        resultBox.classList.add("error");
        return;
    }

    resultBox.classList.remove("error");

    const codes = Array.isArray(data.codes) ? data.codes : [];
    const ownerLabel = data.owner_admin_email ? ` for ${data.owner_admin_email}` : "";

    if (codes.length === 1) {
        resultBox.innerText = `${inviteRole === "admin" ? "Admin" : "User"} invite${ownerLabel} created: ${codes[0]}`;
    } else {
        resultBox.innerText = `${inviteRole === "admin" ? "Admin" : "User"} invites${ownerLabel} created: ${codes.join(", ")}`;
    }

    invitePage = 1;
    loadInvites(1);
}

async function submitInviteCreation() {
    const roleSelect = document.getElementById("inviteRoleSelect");
    const quantitySelect = document.getElementById("inviteQuantitySelect");
    const ownerSelect = document.getElementById("inviteOwnerAdminSelect");

    const inviteRole = roleSelect ? roleSelect.value : "user";
    const quantity = quantitySelect ? Number(quantitySelect.value || 1) : 1;
    const ownerAdminId = ownerSelect && inviteRole === "user" ? ownerSelect.value : "";

    return createInvite(inviteRole, quantity, ownerAdminId);
}

async function loadInvites(page = invitePage) {
    const tableBody = document.getElementById("inviteTableBody");
    const pager = document.getElementById("invitePagination");
    if (!tableBody) return;

    invitePage = 1;

    const res = await fetch(API + `/admin/invites?all=1`, {
        headers: { Authorization: "Bearer " + token() }
    });
    const payload = await res.json();

    const invites = Array.isArray(payload) ? payload : (payload.items || []);

    if (!Array.isArray(invites)) {
        tableBody.innerHTML = `Could not load invite codes.`;
        if (pager) pager.innerHTML = "";
        return;
    }

    const activeCount = invites.filter((i) => !i.used && !i.canceled).length;
    const usedCount = invites.filter((i) => i.used).length;
    const canceledCount = invites.filter((i) => i.canceled).length;

    const activeCounter = document.getElementById("activeInviteCount");
    const usedCounter = document.getElementById("usedInviteCount");
    const canceledCounter = document.getElementById("canceledInviteCount");

    if (activeCounter) activeCounter.textContent = activeCount;
    if (usedCounter) usedCounter.textContent = usedCount;
    if (canceledCounter) canceledCounter.textContent = canceledCount;

    if (invites.length === 0) {
        tableBody.innerHTML = `<tr><td colspan="7">No invite codes yet.</td></tr>`;
    } else {
        let html = "";
        invites.forEach((invite) => {
            const usedBy = invite.used_by_email || "-";
            const createdBy = invite.created_by_admin_email || "-";
            const role = invite.invite_role || "user";
            const createdAt = invite.created_at ? new Date(invite.created_at).toLocaleString() : "-";

            let actionHtml = "";
            if (!invite.used && !invite.canceled) {
                actionHtml = `
                    <button onclick="cancelInvite('${invite.id}')">Cancel</button>
                    <button onclick="deleteInvite('${invite.id}')">Delete</button>
                `;
            } else {
                actionHtml = `<button onclick="deleteInvite('${invite.id}')">Delete</button>`;
            }

            html += `
                <tr>
                    <td>${invite.code}</td>
                    <td>${role}</td>
                    <td>${createdBy}</td>
                    <td>${inviteStatusBadge(invite)}</td>
                    <td>${createdAt}</td>
                    <td>${usedBy}</td>
                    <td>${actionHtml}</td>
                </tr>
            `;
        });
        tableBody.innerHTML = html;
    }

    if (pager) {
        pager.innerHTML = "";
        pager.style.display = "none";
    }
}

async function cancelInvite(id) {
    const res = await fetch(API + "/admin/invites/" + id + "/cancel", {
        method: "PATCH",
        headers: { Authorization: "Bearer " + token() }
    });
    const data = await res.json();

    if (data.error) {
        alert(data.error);
        return;
    }

    loadInvites(invitePage);
}

async function deleteInvite(id) {
    const res = await fetch(API + "/admin/invites/" + id, {
        method: "DELETE",
        headers: { Authorization: "Bearer " + token() }
    });
    const data = await res.json();

    if (data.error) {
        alert(data.error);
        return;
    }

    loadInvites(invitePage);
}

/* ================= ADMIN FILTERS ================= */

async function loadOwnerAdminFilter() {
    const ownerFilter = document.getElementById("usersOwnerFilter");
    if (!ownerFilter) return;

    const res = await fetch(API + "/admin/admin-owners", {
        headers: { Authorization: "Bearer " + token() }
    });
    const admins = await res.json();

    if (!Array.isArray(admins)) return;

    let options = `<option value="">All Admin Owners</option>`;
    admins.forEach((a) => {
        options += `<option value="${a.id}">${a.email}</option>`;
    });

    ownerFilter.innerHTML = options;
}

function applyUserFilters() {
    usersPage = 1;
    loadUsers(1);
}

/* ================= ADMIN USERS ================= */

async function loadUsers(page = usersPage) {
    const tableBody = document.getElementById("usersTableBody");
    const pager = document.getElementById("usersPagination");
    if (!tableBody) return;

    usersPage = 1;

    const refreshedUser = await refreshCurrentUserFromServer();
    const activeUser = refreshedUser || currentUser();

    const ownerFilter = document.getElementById("usersOwnerFilter")?.value || "";
    const roleFilter = document.getElementById("usersRoleFilter")?.value || "";
    const createdAfter = document.getElementById("usersCreatedAfter")?.value || "";
    const createdBefore = document.getElementById("usersCreatedBefore")?.value || "";

    const params = new URLSearchParams();
    params.append("all", "1");

    if (ownerFilter) params.append("owner_admin_id", ownerFilter);
    if (roleFilter) params.append("role", roleFilter);
    if (createdAfter) params.append("created_after", createdAfter);
    if (createdBefore) params.append("created_before", createdBefore);

    const res = await fetch(API + "/admin/users?" + params.toString(), {
        headers: { Authorization: "Bearer " + token() }
    });
    const payload = await res.json();

    const usersData = Array.isArray(payload) ? payload : (payload.items || []);
    const totalCount = Array.isArray(payload) ? usersData.length : (payload.total || usersData.length);

    if (!Array.isArray(usersData)) {
        tableBody.innerHTML = `Could not load users.`;
        if (pager) pager.innerHTML = "";
        return;
    }

    const userCounter = document.getElementById("userCount");
    if (userCounter) {
        userCounter.textContent = totalCount;
    }

    if (usersData.length === 0) {
        tableBody.innerHTML = `<tr><td colspan="7">No users found.</td></tr>`;
    } else {
        let html = "";
        usersData.forEach((u) => {
            let actionHtml = `No action`;

            if (u.role === "admin") {
                if (activeUser?.role === "super_admin") {
                    actionHtml = `
                        <button onclick="demoteAdmin('${u.id}', '${u.email}')">Demote</button>
                        ${u.revoked
                            ? `<button onclick="restoreUser('${u.id}')">Restore</button>`
                            : `<button onclick="revokeUser('${u.id}')">Revoke</button>`}
                        <button onclick="deleteUser('${u.id}', '${u.email}')">Delete</button>
                    `;
                }
            } else if (u.role === "user") {
                if (activeUser?.role === "super_admin") {
                    actionHtml = `
                        <button onclick="promoteUserToAdmin('${u.id}', '${u.email}')">Promote</button>
                        ${u.revoked
                            ? `<button onclick="restoreUser('${u.id}')">Restore</button>`
                            : `<button onclick="revokeUser('${u.id}')">Revoke</button>`}
                        <button onclick="deleteUser('${u.id}', '${u.email}')">Delete</button>
                    `;
                } else {
                    actionHtml = u.revoked
                        ? `<button onclick="restoreUser('${u.id}')">Restore</button> <button onclick="deleteUser('${u.id}', '${u.email}')">Delete</button>`
                        : `<button onclick="revokeUser('${u.id}')">Revoke</button> <button onclick="deleteUser('${u.id}', '${u.email}')">Delete</button>`;
                }
            }

            html += `
                <tr>
                    <td>${escapeHTML(userDisplayName(u))}</td>
                    <td>${u.role}</td>
                    <td>${escapeHTML(u.owner_admin_display || u.owner_admin_email || (u.owner_admin_id ? u.owner_admin_id : "-"))}</td>
                    <td>${u.profile_count || 0}</td>
                    <td>${userStatusBadge(u)}</td>
                    <td>${u.created_at ? new Date(u.created_at).toLocaleString() : "-"}</td>
                    <td>${actionHtml}</td>
                </tr>
            `;
        });
        tableBody.innerHTML = html;
    }

    if (pager) {
        pager.innerHTML = "";
        pager.style.display = "none";
    }
}

async function revokeUser(id) {
    const res = await fetch(API + "/admin/users/" + id + "/revoke", {
        method: "PATCH",
        headers: { Authorization: "Bearer " + token() }
    });
    const data = await res.json();

    if (data.error) {
        alert(data.error);
        return;
    }

    loadUsers(usersPage);
}

async function restoreUser(id) {
    const res = await fetch(API + "/admin/users/" + id + "/restore", {
        method: "PATCH",
        headers: { Authorization: "Bearer " + token() }
    });
    const data = await res.json();

    if (data.error) {
        alert(data.error);
        return;
    }

    loadUsers(usersPage);
}

async function promoteUserToAdmin(id, email) {
    const confirmed = confirm(`Promote user ${email} to admin?`);
    if (!confirmed) return;

    const res = await fetch(API + "/admin/users/" + id + "/promote", {
        method: "PATCH",
        headers: { Authorization: "Bearer " + token() }
    });
    const data = await res.json();

    if (data.error) {
        alert(data.error);
        return;
    }

    loadUsers(usersPage);
    loadOwnerAdminFilter();
    loadExportAccounts();
}

async function demoteAdmin(id, email) {
    const confirmed = confirm(
        `Demote admin ${email} to user? All users under this admin will be moved to the super admin account.`
    );
    if (!confirmed) return;

    const res = await fetch(API + "/admin/users/" + id + "/demote", {
        method: "PATCH",
        headers: { Authorization: "Bearer " + token() }
    });

    const data = await res.json();

    if (data.error) {
        alert(data.error);
        return;
    }

    loadUsers(usersPage);
    loadOwnerAdminFilter();
    loadExportAccounts();
}

async function deleteUser(id, email) {
    const confirmed = confirm(`Delete account ${email}? This will also delete all profiles created by this account.`);
    if (!confirmed) return;

    const res = await fetch(API + "/admin/users/" + id, {
        method: "DELETE",
        headers: { Authorization: "Bearer " + token() }
    });
    const data = await res.json();

    if (data.error) {
        alert(data.error);
        return;
    }

    loadUsers(usersPage);
    loadOwnerAdminFilter();
    loadExportAccounts();
    updateExportCount();
}

/* ================= EXPORT ================= */

async function loadExportAccounts() {
    const exportUserFilter = document.getElementById("exportUserFilter");
    if (!exportUserFilter) return;

    const current = currentUser();

    try {
        const res = await fetch(API + "/admin/export/accounts", {
            headers: { Authorization: "Bearer " + token() }
        });

        const accounts = await res.json();

        if (Array.isArray(accounts)) {
            let normalized = [...accounts];

            const hasCurrentSuperAdmin =
                current &&
                current.role === "super_admin" &&
                normalized.some((u) => u.id === current.id);

            if (current && current.role === "super_admin" && !hasCurrentSuperAdmin) {
                normalized.unshift({
                    id: current.id,
                    email: current.email,
                    role: current.role
                });
            }

            const deduped = [];
            const seen = new Set();

            normalized.forEach((u) => {
                if (!u || !u.id || seen.has(u.id)) return;
                seen.add(u.id);
                deduped.push(u);
            });

            let options = `<option value="">All Accounts</option>`;
            deduped.forEach((u) => {
                options += `<option value="${u.id}">${u.email} (${u.role})</option>`;
            });
            exportUserFilter.innerHTML = options;
            updateExportCount();
            return;
        }
    } catch { }

    try {
        const res = await fetch(API + "/admin/users?page=1&limit=100", {
            headers: { Authorization: "Bearer " + token() }
        });
        const payload = await res.json();
        const users = Array.isArray(payload) ? payload : (payload.items || []);

        let normalized = users
            .filter((u) => u.role === "user" || u.role === "admin" || u.role === "super_admin");

        const hasCurrentSuperAdmin =
            current &&
            current.role === "super_admin" &&
            normalized.some((u) => u.id === current.id);

        if (current && current.role === "super_admin" && !hasCurrentSuperAdmin) {
            normalized.unshift({
                id: current.id,
                email: current.email,
                role: current.role
            });
        }

        const deduped = [];
        const seen = new Set();

        normalized.forEach((u) => {
            if (!u || !u.id || seen.has(u.id)) return;
            seen.add(u.id);
            deduped.push(u);
        });

        let options = `<option value="">All Accounts</option>`;
        deduped.forEach((u) => {
            options += `<option value="${u.id}">${u.email} (${u.role})</option>`;
        });

        exportUserFilter.innerHTML = options;
        updateExportCount();
    } catch { }
}

async function updateExportCount() {
    const banner = document.getElementById("exportCountBanner");
    const userFilter = document.getElementById("exportUserFilter");
    const groupFilter = document.getElementById("exportGroupFilter");
    if (!banner) return;

    const params = new URLSearchParams();
    const selectedUserId = userFilter?.value || "";
    const selectedGroup = groupFilter?.value || "";

    if (selectedUserId) {
        params.append("user_id", selectedUserId);
    }
    if (selectedGroup) {
        params.append("group", selectedGroup);
    }

    const url = API + "/admin/export/count" + (params.toString() ? "?" + params.toString() : "");
    const res = await fetch(url, {
        headers: { Authorization: "Bearer " + token() }
    });
    const data = await res.json();

    if (data.error) {
        banner.textContent = data.error;
        return;
    }

    const count = data.count || 0;
    const selectedUserText =
        userFilter && userFilter.selectedIndex > 0
            ? userFilter.options[userFilter.selectedIndex].text
            : "all accounts";
    const exportGroupLabels = {
        general: "General",
        walmart: "Walmart",
        target: "Target",
        samsclub: "Sam's Club",
        costco: "Costco",
        crunchyroll: "Crunchyroll",
        pokemoncenter: "Pokémon Center",
        amazon: "Amazon",
        bandai: "Premium Bandai",
        raffle: "Raffle"
    };
    const selectedGroupText = selectedGroup ? (exportGroupLabels[selectedGroup] || selectedGroup) : "all groups";

    if (count === 1) {
        banner.textContent = `1 profile will be exported for ${selectedUserText} in ${selectedGroupText}.`;
    } else {
        banner.textContent = `${count} profiles will be exported for ${selectedUserText} in ${selectedGroupText}.`;
    }
}

function clearExportFilters() {
    const userFilter = document.getElementById("exportUserFilter");
    const groupFilter = document.getElementById("exportGroupFilter");
    if (userFilter) userFilter.value = "";
    if (groupFilter) groupFilter.value = "";
    updateExportCount();
}

async function getExportCountAndParams() {
    const userFilter = document.getElementById("exportUserFilter");
    const groupFilter = document.getElementById("exportGroupFilter");
    const banner = document.getElementById("exportCountBanner");

    const params = new URLSearchParams();
    if (userFilter && userFilter.value) {
        params.append("user_id", userFilter.value);
    }
    if (groupFilter && groupFilter.value) {
        params.append("group", groupFilter.value);
    }

    const countUrl = API + "/admin/export/count" + (params.toString() ? "?" + params.toString() : "");
    const countRes = await fetch(countUrl, {
        headers: { Authorization: "Bearer " + token() }
    });
    const countData = await countRes.json();

    if (countData.error) {
        if (banner) banner.textContent = countData.error;
        throw new Error(countData.error);
    }

    if (!countData.count) {
        if (banner) banner.textContent = "0 profiles will be exported.";
        throw new Error("No profiles match the selected filters.");
    }

    return { params, count: countData.count };
}

function promptForExportFilename(defaultName) {
    const value = prompt("Enter export file name:", defaultName);
    if (value === null) return null;
    const cleaned = value.trim().replace(/[^a-zA-Z0-9-_]/g, "");
    return cleaned || defaultName;
}

async function downloadExportFile(url, fallbackName) {
    const res = await fetch(url, {
        headers: { Authorization: "Bearer " + token() }
    });

    if (!res.ok) {
        let message = "Export failed.";
        try {
            const data = await res.json();
            if (data.error) message = data.error;
        } catch { }
        throw new Error(message);
    }

    const blob = await res.blob();
    const downloadUrl = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = downloadUrl;
    a.download = fallbackName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(downloadUrl);
}

async function exportProfilesJson() {
    try {
        const { params } = await getExportCountAndParams();
        const filename = promptForExportFilename("profiles");
        if (!filename) return;

        params.append("filename", filename);

        const url = API + "/admin/export/profiles-json" + (params.toString() ? "?" + params.toString() : "");
        await downloadExportFile(url, filename + ".json");
    } catch (err) {
        if (err.message) alert(err.message);
    }
}

async function exportProfilesStellarJson() {
    try {
        const { params } = await getExportCountAndParams();
        const filename = promptForExportFilename("stellar-profiles");
        if (!filename) return;

        params.append("filename", filename);

        const url = API + "/admin/export/profiles-stellar-json" + (params.toString() ? "?" + params.toString() : "");
        await downloadExportFile(url, filename + ".json");
    } catch (err) {
        if (err.message) alert(err.message);
    }
}


async function exportProfilesShikariCsv() {
    try {
        const { params } = await getExportCountAndParams();
        const filename = promptForExportFilename("shikari-profiles");
        if (!filename) return;

        params.append("filename", filename);

        const url = API + "/admin/export/profiles-shikari-csv" + (params.toString() ? "?" + params.toString() : "");
        await downloadExportFile(url, filename + ".csv");
    } catch (err) {
        if (err.message) alert(err.message);
    }
}

async function exportProfilesPolarJson() {
    try {
        const { params } = await getExportCountAndParams();
        const filename = promptForExportFilename("polar-profiles");
        if (!filename) return;

        params.append("filename", filename);

        const url = API + "/admin/export/profiles-polar-json" + (params.toString() ? "?" + params.toString() : "");
        await downloadExportFile(url, filename + ".json");
    } catch (err) {
        if (err.message) alert(err.message);
    }
}

async function exportAccountsTxt() {
    try {
        const { params } = await getExportCountAndParams();
        const filename = promptForExportFilename("shikari-accounts");
        if (!filename) return;

        params.append("filename", filename);

        const url = API + "/admin/export/accounts-txt" + (params.toString() ? "?" + params.toString() : "");
        await downloadExportFile(url, filename + ".csv");
    } catch (err) {
        if (err.message) alert(err.message);
    }
}

/* ================= CHANGE PASSWORD ================= */

const passwordForm = document.getElementById("changePasswordForm");
if (passwordForm) {
    passwordForm.onsubmit = async (e) => {
        e.preventDefault();

        const res = await fetch(API + "/change-password", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer " + token()
            },
            body: JSON.stringify({
                oldPassword: oldPassword.value,
                newPassword: newPassword.value
            })
        });

        const data = await res.json();
        const msg = document.getElementById("error");
        msg.innerText = data.error || "Password updated";
        msg.className = data.error ? "error-text" : "success-text";
    };
}



/* ================= PUBLIC COUNTDOWNS ================= */

let countdownTimerHandle = null;
window.__countdownItems = [];
window.__selectedCountdownIds = new Set();

function formatEasternTime(value) {
    try {
        return new Intl.DateTimeFormat("en-US", {
            timeZone: "America/New_York",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "numeric",
            minute: "2-digit",
            hour12: true
        }).format(new Date(value));
    } catch (_) {
        return String(value || "");
    }
}

function toEasternInputValue(value) {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/New_York',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        }).formatToParts(new Date(value));
        const get = (type) => parts.find((p) => p.type === type)?.value || '';
        return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
    } catch (_) {
        return '';
    }
}

function fromEasternInputValue(value) {
    if (!value) return value;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return value;
    return parsed.toISOString();
}

function countdownSiteLabel(site) {
    const value = String(site || "general").toLowerCase();
    if (value === "supreme") return "Supreme";
    if (value === "general") return "General";
    return value.charAt(0).toUpperCase() + value.slice(1);
}

function countdownDiffParts(target) {
    const ms = new Date(target).getTime() - Date.now();
    if (!Number.isFinite(ms)) return { done: false, text: "TBD" };
    if (ms <= 0) return { done: true, text: "Live now" };
    const totalSeconds = Math.floor(ms / 1000);
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (days > 0) return { done: false, text: `${days}d ${hours}h ${minutes}m` };
    return { done: false, text: `${hours}h ${minutes}m ${seconds}s` };
}

function renderCountdownFeed(items) {
    document.querySelectorAll('[data-countdown-feed]').forEach((wrap) => {
        const source = Array.isArray(items) ? items : [];
        if (!source.length) {
            wrap.innerHTML = `<div class="empty-state-soft">${escapeHTML(wrap.dataset.emptyText || 'No countdowns posted yet.')}</div>`;
            return;
        }
        wrap.innerHTML = source.map((item) => {
            const diff = countdownDiffParts(item.scheduled_for);
            const selected = window.__selectedCountdownIds.has(item.id);
            const action = token() ? `<button class="btn ${selected ? '' : 'btn-primary'} countdown-select-button" type="button" data-select-countdown="${escapeHTML(item.id)}">${selected ? 'Chosen for Release' : 'Choose This Release'}</button>` : '';
            return `
                <article class="countdown-card ${selected ? 'countdown-card--selected' : ''}" data-countdown-id="${escapeHTML(item.id)}" data-countdown-at="${escapeHTML(item.scheduled_for)}">
                    <span class="countdown-site">${escapeHTML(countdownSiteLabel(item.site))}</span>
                    <h3>${escapeHTML(item.label || countdownSiteLabel(item.site))}</h3>
                    <div class="countdown-time">${escapeHTML(diff.text)}</div>
                    <div class="countdown-sub">${escapeHTML(formatEasternTime(item.scheduled_for))} ET</div>
                    ${action ? `<div class="countdown-card-actions">${action}</div>` : ''}
                </article>`;
        }).join('');
    });
    attachCountdownSelectionEvents();
}

function tickCountdownCards() {
    document.querySelectorAll('[data-countdown-at]').forEach((card) => {
        const target = card.getAttribute('data-countdown-at');
        const slot = card.querySelector('.countdown-time');
        if (!slot) return;
        slot.textContent = countdownDiffParts(target).text;
    });
}

async function exportGmailImapTxt() {
    try {
        const { params } = await getExportCountAndParams();
        const filename = promptForExportFilename("shikari-imap");
        if (!filename) return;

        params.append("filename", filename);

        const url = API + "/admin/export/gmail-imap-txt" + (params.toString() ? "?" + params.toString() : "");
        await downloadExportFile(url, filename + ".csv");
    } catch (err) {
        if (err.message) alert(err.message);
    }
}

async function loadPublicCountdowns() {
    const feeds = document.querySelectorAll('[data-countdown-feed]');
    if (!feeds.length) return;
    try {
        await loadCountdownSelections();
        const res = await fetch(API + '/public/countdowns');
        const data = await res.json();
        window.__countdownItems = Array.isArray(data.items) ? data.items : [];
        renderCountdownFeed(window.__countdownItems);
        clearInterval(countdownTimerHandle);
        countdownTimerHandle = setInterval(tickCountdownCards, 1000);
    } catch (err) {
        renderCountdownFeed([]);
    }
}

function attachCountdownSelectionEvents() {
    document.querySelectorAll('[data-select-countdown]').forEach((button) => {
        button.addEventListener('click', async () => {
            try {
                const data = await authJSON(API + '/countdowns/' + button.dataset.selectCountdown + '/select', { method: 'POST' });
                if (data.selected) window.__selectedCountdownIds.add(button.dataset.selectCountdown);
                else window.__selectedCountdownIds.delete(button.dataset.selectCountdown);
                renderCountdownFeed(window.__countdownItems);
            } catch (err) {
                alert(err.message);
            }
        });
    });
}

async function loadCountdownSelections() {
    if (!token()) {
        window.__selectedCountdownIds = new Set();
        return;
    }
    try {
        const data = await authJSON(API + '/countdown-selections');
        window.__selectedCountdownIds = new Set(Array.isArray(data.items) ? data.items : []);
    } catch (_) {
        window.__selectedCountdownIds = new Set();
    }
}

/* ================= SKU REQUESTS / COUNTDOWN ADMIN ================= */

async function authJSON(url, options = {}) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {}, token() ? { Authorization: 'Bearer ' + token() } : {});
    const res = await fetch(url, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || 'Request failed');
    return data;
}

async function initSkuRequestForm() {
    const form = document.getElementById('skuRequestForm');
    if (!form) return;
    const siteSelect = document.getElementById('skuRequestSite');
    const skuInput = document.getElementById('skuRequestValue');
    const message = document.getElementById('skuRequestMessage');
    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        message.textContent = 'Submitting request...';
        try {
            const data = await authJSON(API + '/product-requests', {
                method: 'POST',
                body: JSON.stringify({ site: siteSelect.value, sku: skuInput.value,
                multiSkus: parseMultiSkuValue(skuInput.value) })
            });
            message.textContent = data.message || 'Request submitted for admin review.';
            skuInput.value = '';
            if (window.location.pathname.endsWith('dashboard.html') && typeof loadProducts === 'function') {
                try { await loadProducts(); } catch (_) { }
            }
        } catch (err) {
            message.textContent = err.message;
        }
    });
}

async function loadCountdownAdminList() {
    const wrap = document.getElementById('countdownAdminList');
    if (!wrap) return;
    try {
        const data = await authJSON(API + '/admin/countdowns');
        const items = Array.isArray(data.items) ? data.items : [];
        if (!items.length) {
            wrap.innerHTML = '<div class="empty-state-soft">No countdowns yet.</div>';
            return;
        }
        wrap.innerHTML = items.map((item) => `
            <div class="stack-item">
              <div class="stack-item-meta">
                <strong>${escapeHTML(item.label || countdownSiteLabel(item.site))}</strong>
                <span class="subtle-text">${escapeHTML(countdownSiteLabel(item.site))} • ${escapeHTML(formatEasternTime(item.scheduled_for))} ET • ${escapeHTML(formatCredits(item.base_credit_cost || 0))}</span>
              </div>
              <div class="countdown-admin-actions">
                <button class="btn" type="button" data-edit-countdown="${escapeHTML(item.id)}">Edit</button>
                <button class="btn btn-danger" type="button" data-delete-countdown="${escapeHTML(item.id)}">Delete</button>
              </div>
            </div>`).join('');
        wrap.querySelectorAll('[data-edit-countdown]').forEach((button) => {
            button.addEventListener('click', () => {
                const item = items.find((entry) => entry.id === button.dataset.editCountdown);
                if (!item) return;
                document.getElementById('countdownForm').dataset.editingId = item.id;
                document.getElementById('countdownSite').value = item.site;
                document.getElementById('countdownLabel').value = item.label || '';
                document.getElementById('countdownWhen').value = toEasternInputValue(item.scheduled_for);
                document.getElementById('countdownOrder').value = item.sort_order || 0;
                document.getElementById('countdownBaseCreditCost').value = Number(item.base_credit_cost || 0);
                document.getElementById('countdownProductCredits').value = formatCountdownProductCredits(item.countdown_products || []);
                document.getElementById('countdownActive').checked = !!item.is_active;
                document.getElementById('countdownManagerMessage').textContent = 'Editing countdown.';
            });
        });
        wrap.querySelectorAll('[data-delete-countdown]').forEach((button) => {
            button.addEventListener('click', async () => {
                if (!confirm('Delete this countdown?')) return;
                try {
                    await authJSON(API + '/admin/countdowns/' + button.dataset.deleteCountdown, { method: 'DELETE' });
                    document.getElementById('countdownManagerMessage').textContent = 'Countdown deleted.';
                    await loadCountdownAdminList();
                    await loadPublicCountdowns();
                } catch (err) {
                    document.getElementById('countdownManagerMessage').textContent = err.message;
                }
            });
        });
    } catch (err) {
        wrap.innerHTML = `<div class="empty-state-soft">${escapeHTML(err.message)}</div>`;
    }
}

async function initCountdownManager() {
    const form = document.getElementById('countdownForm');
    if (!form) return;
    const message = document.getElementById('countdownManagerMessage');
    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const payload = {
            site: document.getElementById('countdownSite').value,
            label: document.getElementById('countdownLabel').value,
            scheduled_for: fromEasternInputValue(document.getElementById('countdownWhen').value),
            sort_order: Number(document.getElementById('countdownOrder').value || 0),
            base_credit_cost: Number(document.getElementById('countdownBaseCreditCost').value || 0),
            countdown_products: parseCountdownProductCredits(document.getElementById('countdownProductCredits').value),
            is_active: document.getElementById('countdownActive').checked
        };
        const editingId = form.dataset.editingId;
        try {
            if (editingId) {
                await authJSON(API + '/admin/countdowns/' + editingId, { method: 'PUT', body: JSON.stringify(payload) });
                message.textContent = 'Countdown updated.';
            } else {
                await authJSON(API + '/admin/countdowns', { method: 'POST', body: JSON.stringify(payload) });
                message.textContent = 'Countdown created.';
            }
            form.reset();
            form.dataset.editingId = '';
            document.getElementById('countdownActive').checked = true;
            document.getElementById('countdownBaseCreditCost').value = 0;
            document.getElementById('countdownProductCredits').value = '';
            await loadCountdownAdminList();
            await loadPublicCountdowns();
        } catch (err) {
            message.textContent = err.message;
        }
    });
    await loadCountdownAdminList();
}

async function loadProductRequests() {
    const body = document.getElementById('productRequestsBody');
    if (!body) return;
    const superAdmin = canManageCatalog();
    try {
        const data = await authJSON(API + '/admin/product-requests');
        const items = Array.isArray(data.items) ? data.items : [];
        if (!items.length) {
            body.innerHTML = '<tr><td colspan="7">No requests yet.</td></tr>';
            return;
        }
        body.innerHTML = items.map((item) => {
            const actions = superAdmin
                ? `<button class="btn btn-primary" type="button" data-approve-request="${escapeHTML(item.id)}">Approve</button>
                   <button class="btn" type="button" data-reject-request="${escapeHTML(item.id)}">Reject</button>
                   <button class="btn btn-danger" type="button" data-delete-request="${escapeHTML(item.id)}">Delete</button>`
                : '<span class="subtle-text">Super admin approval only</span>';
            return `
            <tr>
              <td>${escapeHTML(item.user_email || '-')}</td>
              <td>${escapeHTML(item.site)}</td>
              <td>${escapeHTML(item.sku)}</td>
              <td>${escapeHTML(item.status || '-')}</td>
              <td>${escapeHTML(item.product_name || '-')} ${item.default_max_price !== null && item.default_max_price !== undefined ? `(${escapeHTML(formatMoney(item.default_max_price))})` : ''}</td>
              <td>${escapeHTML(formatEasternTime(item.updated_at || item.created_at))} ET</td>
              <td class="table-actions">${actions}</td>
            </tr>`;
        }).join('');
        if (!superAdmin) return;
        body.querySelectorAll('[data-approve-request]').forEach((button) => {
            button.addEventListener('click', async () => {
                try {
                    const data = await authJSON(API + '/admin/product-requests/' + button.dataset.approveRequest + '/approve', { method: 'POST' });
                    const msg = document.getElementById('adminSkuMessage');
                    if (msg) msg.textContent = data.message || 'Request approved.';
                    await loadProductRequests();
                    await loadCatalogProducts();
                } catch (err) {
                    const msg = document.getElementById('adminSkuMessage');
                    if (msg) msg.textContent = err.message;
                }
            });
        });
        body.querySelectorAll('[data-reject-request]').forEach((button) => {
            button.addEventListener('click', async () => {
                try {
                    const data = await authJSON(API + '/admin/product-requests/' + button.dataset.rejectRequest + '/reject', { method: 'POST' });
                    const msg = document.getElementById('adminSkuMessage');
                    if (msg) msg.textContent = data.message || 'Request rejected.';
                    await loadProductRequests();
                } catch (err) {
                    const msg = document.getElementById('adminSkuMessage');
                    if (msg) msg.textContent = err.message;
                }
            });
        });
        body.querySelectorAll('[data-delete-request]').forEach((button) => {
            button.addEventListener('click', async () => {
                if (!confirm('Delete this request?')) return;
                try {
                    const data = await authJSON(API + '/admin/product-requests/' + button.dataset.deleteRequest, { method: 'DELETE' });
                    const msg = document.getElementById('adminSkuMessage');
                    if (msg) msg.textContent = data.message || 'Request deleted.';
                    await loadProductRequests();
                } catch (err) {
                    const msg = document.getElementById('adminSkuMessage');
                    if (msg) msg.textContent = err.message;
                }
            });
        });
    } catch (err) {
        body.innerHTML = `<tr><td colspan="7">${escapeHTML(err.message)}</td></tr>`;
    }
}

async function loadCatalogProducts() {
    const body = document.getElementById('catalogProductsBody');
    if (!body) return;
    const site = document.getElementById('catalogFilterSite')?.value || '';
    const search = document.getElementById('catalogFilterSearch')?.value || '';
    const superAdmin = canManageCatalog();
    try {
        const qs = new URLSearchParams();
        if (site) qs.set('site', site);
        if (search) qs.set('search', search);
        const data = await authJSON(API + '/admin/catalog-products?' + qs.toString());
        const items = Array.isArray(data.items) ? data.items : [];
        if (!items.length) {
            body.innerHTML = '<tr><td colspan="6">No catalog products found.</td></tr>';
            return;
        }
        body.innerHTML = items.map((item) => `
            <tr>
              <td>${escapeHTML(item.site)}</td>
              <td>${escapeHTML(item.sku || '-')}</td>
              <td>${escapeHTML(item.product_name || '-')}</td>
              <td>${escapeHTML(formatMoney(item.default_max_price))} / ${escapeHTML(formatCredits(item.credit_cost || 0))}</td>
              <td>${item.metadata && item.metadata.virtual ? 'Virtual' : 'Live'}</td>
              <td>${superAdmin ? `<div class="table-actions"><button class="btn" type="button" data-edit-catalog-product="${escapeHTML(item.id)}" data-edit-catalog-name="${escapeHTML(item.product_name || '')}" data-edit-catalog-price="${item.default_max_price ?? ''}" data-edit-catalog-credits="${item.credit_cost ?? 0}">Edit</button><button class="btn btn-danger" type="button" data-delete-catalog-product="${escapeHTML(item.id)}">Delete</button></div>` : '<span class="subtle-text">Super admin only</span>'}</td>
            </tr>`).join('');
        if (!superAdmin) return;
        body.querySelectorAll('[data-edit-catalog-product]').forEach((button) => {
            button.addEventListener('click', async () => {
                const currentCredits = button.dataset.editCatalogCredits ?? '0';
                const currentPrice = button.dataset.editCatalogPrice ?? '';
                const nextCredits = window.prompt('Set product credit cost', currentCredits);
                if (nextCredits === null) return;
                const nextPrice = window.prompt('Set max price (leave blank for no max price)', currentPrice);
                if (nextPrice === null) return;
                const nextName = window.prompt('Edit product name', button.dataset.editCatalogName || '');
                if (nextName === null) return;
                try {
                    const data = await authJSON(API + '/admin/catalog-products/' + button.dataset.editCatalogProduct, {
                        method: 'PATCH',
                        body: JSON.stringify({
                            credit_cost: nextCredits,
                            default_max_price: nextPrice,
                            product_name: nextName
                        })
                    });
                    const msg = document.getElementById('adminSkuMessage');
                    if (msg) msg.textContent = data.message || 'Product updated.';
                    await loadCatalogProducts();
                } catch (err) {
                    const msg = document.getElementById('adminSkuMessage');
                    if (msg) msg.textContent = err.message;
                }
            });
        });
        body.querySelectorAll('[data-delete-catalog-product]').forEach((button) => {
            button.addEventListener('click', async () => {
                if (!confirm('Delete this product?')) return;
                try {
                    const data = await authJSON(API + '/admin/catalog-products/' + button.dataset.deleteCatalogProduct, { method: 'DELETE' });
                    const msg = document.getElementById('adminSkuMessage');
                    if (msg) msg.textContent = data.message || 'Product deleted.';
                    await loadCatalogProducts();
                } catch (err) {
                    const msg = document.getElementById('adminSkuMessage');
                    if (msg) msg.textContent = err.message;
                }
            });
        });
    } catch (err) {
        body.innerHTML = `<tr><td colspan="6">${escapeHTML(err.message)}</td></tr>`;
    }
}

function initTargetImageMatches() {
    const preview = document.getElementById('previewTargetImageMatchesButton');
    const apply = document.getElementById('applyTargetImageMatchesButton');
    const list = document.getElementById('targetImageMatchesList');
    const status = document.getElementById('targetImageMatchesStatus');
    const unmatched = document.getElementById('targetImageMatchesUnmatched');
    const unmatchedList = document.getElementById('targetImageMatchesUnmatchedList');
    if (!preview || !apply || !list || !status || !unmatched || !unmatchedList) return;

    const methodLabel = { upc: 'Matching product code', title: 'Matching title', similar_title: 'Similar title — check the version' };
    const picked = () => [...list.querySelectorAll('input[type="checkbox"]:checked')];
    const refreshButton = () => {
        const count = picked().length;
        apply.disabled = preview.disabled || !count;
        apply.textContent = count ? `Copy Selected Images (${count})` : 'Copy Selected Images';
    };
    list.addEventListener('change', refreshButton);

    preview.addEventListener('click', async () => {
        preview.disabled = true;
        list.hidden = true;
        list.replaceChildren();
        unmatched.hidden = true;
        unmatchedList.replaceChildren();
        refreshButton();
        status.textContent = 'Comparing saved catalog products…';
        try {
            const data = await authJSON(API + '/admin/catalog-products/amazon-target-image-matches', { cache: 'no-store' });
            const matches = Array.isArray(data.matches) ? data.matches : [];
            const noMatch = Array.isArray(data.unmatched) ? data.unmatched : [];
            list.innerHTML = matches.map(({ amazon, target, method, match_token: token }) => `
                <label class="target-image-match">
                    <input type="checkbox" data-amazon-id="${escapeHTML(amazon.id)}" value="${escapeHTML(token)}"
                        aria-label="Copy Target photo to ${escapeHTML(amazon.name || amazon.asin)}">
                    <span class="target-image-match__product"><span>
                        <small>Amazon · ${escapeHTML(amazon.asin)}</small><br><strong>${escapeHTML(amazon.name || amazon.asin)}</strong>
                    </span></span>
                    <span class="target-image-match__product target-image-match__product--target">
                        <img src="${escapeHTML(target.image_url)}" alt="Target product photo" loading="lazy" referrerpolicy="no-referrer">
                        <span><small>Target · ${escapeHTML(target.sku)}</small><br><strong>${escapeHTML(target.name || target.sku)}</strong>
                        <br><small>${escapeHTML(methodLabel[method] || 'Review match')}</small></span>
                    </span>
                </label>`).join('');
            list.hidden = matches.length === 0;
            unmatchedList.innerHTML = noMatch.map((item) => `<li>${escapeHTML(item.asin)} · ${escapeHTML(item.name)} — ${item.reason === 'multiple_matches' ? 'Multiple possible matches' : 'No clear match'}</li>`).join('');
            unmatched.hidden = noMatch.length === 0;
            status.textContent = matches.length
                ? `${matches.length} suggested matches. Review and check the images to copy. ${noMatch.length} without a clear match.`
                : noMatch.length ? `No clear Target matches for ${noMatch.length} Amazon products. No images changed.`
                    : 'No active Amazon products with missing images were found.';
        } catch (err) {
            status.textContent = err.message;
        } finally {
            preview.disabled = false;
            refreshButton();
        }
    });

    apply.addEventListener('click', async () => {
        const selected = picked();
        if (!selected.length || preview.disabled) return;
        preview.disabled = true;
        const inputs = [...list.querySelectorAll('input[type="checkbox"]')];
        for (const input of inputs) input.disabled = true;
        refreshButton();
        let updated = 0;
        let skipped = 0;
        let failed = 0;
        const byId = new Map(selected.map((input) => [input.dataset.amazonId, input]));
        try {
            for (let i = 0; i < selected.length; i += 50) {
                status.textContent = `Copying selected images… ${updated} saved so far.`;
                const batch = selected.slice(i, i + 50).map((input) => ({ amazon_id: input.dataset.amazonId, match_token: input.value }));
                const data = await authJSON(API + '/admin/catalog-products/apply-amazon-target-images', {
                    method: 'POST', body: JSON.stringify({ matches: batch })
                });
                updated += data.updated.length;
                skipped += data.skipped.length;
                failed += data.failed.length;
                for (const id of [...data.updated, ...data.skipped]) byId.get(id)?.closest('.target-image-match')?.remove();
            }
            status.textContent = `${updated} images copied. ${skipped ? `${skipped} skipped because an image or match changed. Preview again to review. ` : ''}${failed ? `${failed} could not be saved. Try again. ` : ''}Prices and selections were not changed.`;
        } catch (err) {
            status.textContent = `${updated} images copied before the request stopped: ${err.message} Preview again to check what remains.`;
        } finally {
            for (const input of inputs) input.disabled = false;
            list.hidden = !list.querySelector('input[type="checkbox"]');
            preview.disabled = false;
            refreshButton();
        }
    });
}

async function initCatalogTools() {
    const form = document.getElementById('adminSkuUpsertForm');
    const manualForm = document.getElementById('adminManualProductForm');
    const message = document.getElementById('adminSkuMessage');
    const syncButton = document.getElementById('syncTargetPricingButton');
    const filterSite = document.getElementById('catalogFilterSite');
    const filterSearch = document.getElementById('catalogFilterSearch');
    const filterButton = document.getElementById('catalogFilterButton');
    const controls = document.getElementById('superAdminCatalogControls');
    const notice = document.getElementById('superAdminCatalogNotice');
    const bulkImportForm = document.getElementById('catalogBulkImportForm');
    const targetBulkSkuLookupForm = document.getElementById('targetBulkSkuLookupForm');
    const targetBulkSkuLookupProgress = document.getElementById('targetBulkSkuLookupProgress');
    const targetCatalogRescanAllButton = document.getElementById('targetCatalogRescanAllButton');
    const targetCatalogRescanAllProgress = document.getElementById('targetCatalogRescanAllProgress');
    const amazonCatalogReplaceForm = document.getElementById('amazonCatalogReplaceForm');
    const amazonCatalogReplaceInput = document.getElementById('amazonCatalogReplaceInput');
    const amazonCatalogPreviewButton = document.getElementById('amazonCatalogPreviewButton');
    const amazonCatalogReplaceButton = document.getElementById('amazonCatalogReplaceButton');
    const amazonCatalogReplaceStatus = document.getElementById('amazonCatalogReplaceStatus');
    const amazonCatalogReplacePreview = document.getElementById('amazonCatalogReplacePreview');
    const fillAmazonCatalogImagesButton = document.getElementById('fillAmazonCatalogImagesButton');
    const amazonCatalogImageStatus = document.getElementById('amazonCatalogImageStatus');
    const amazonCatalogImageFailures = document.getElementById('amazonCatalogImageFailures');
    const amazonCatalogImageFailureList = document.getElementById('amazonCatalogImageFailureList');
    const amazonCatalogSavedImagesOnly = document.getElementById('amazonCatalogSavedImagesOnly');
    const amazonCatalogManualImageForm = document.getElementById('amazonCatalogManualImageForm');
    const amazonCatalogImageAsin = document.getElementById('amazonCatalogImageAsin');
    const amazonCatalogImageUrl = document.getElementById('amazonCatalogImageUrl');
    const saveAmazonCatalogImageButton = document.getElementById('saveAmazonCatalogImageButton');
    const saveAmazonCatalogImageStatus = document.getElementById('saveAmazonCatalogImageStatus');
    const exportForm = document.getElementById('catalogExportForm');
    const exportResults = document.getElementById('catalogExportResults');
    const superAdmin = canManageCatalog();
    let amazonCatalogPreviewToken = '';
    let amazonCatalogPreviewCount = 0;
    if (controls) controls.style.display = superAdmin ? 'block' : 'none';
    if (notice) notice.style.display = superAdmin ? 'none' : 'block';
    if (superAdmin) initTargetImageMatches();
    if (form && superAdmin) {
        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            message.textContent = 'Adding product...';
            try {
                const data = await authJSON(API + '/admin/catalog-products/upsert-by-sku', {
                    method: 'POST',
                    body: JSON.stringify({
                        site: document.getElementById('adminSkuSite').value,
                        sku: document.getElementById('adminSkuValue').value
                    })
                });
                message.textContent = data.message || 'Product added.';
                document.getElementById('adminSkuValue').value = '';
                await loadCatalogProducts();
                await loadProductRequests();
            } catch (err) {
                message.textContent = err.message;
            }
        });
    }
    if (manualForm && superAdmin) {
        manualForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            message.textContent = 'Saving manual product...';
            try {
                const data = await authJSON(API + '/admin/catalog-products/manual', {
                    method: 'POST',
                    body: JSON.stringify({
                        site: document.getElementById('manualProductSite').value,
                        sku: document.getElementById('manualProductSku').value,
                        product_name: document.getElementById('manualProductName').value,
                        default_max_price: document.getElementById('manualProductPrice').value,
                        credit_cost: document.getElementById('manualProductCreditCost').value,
                        brand: document.getElementById('manualProductBrand').value,
                        image_url: document.getElementById('manualProductImage').value,
                        product_url: document.getElementById('manualProductUrl').value,
                        is_placeholder: document.getElementById('manualProductPlaceholder').checked
                    })
                });
                message.textContent = data.message || 'Manual product saved.';
                manualForm.reset();
                await loadCatalogProducts();
            } catch (err) {
                message.textContent = err.message;
            }
        });
    }


    if (targetBulkSkuLookupForm && superAdmin) {
        targetBulkSkuLookupForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            const input = document.getElementById('targetBulkSkuLookupInput');
            const button = document.getElementById('targetBulkSkuLookupButton');
            const skus = [...new Set(String(input?.value || '')
                .split(/[\s,;]+/)
                .map((value) => value.trim())
                .filter(Boolean))];
            if (!skus.length) {
                if (targetBulkSkuLookupProgress) targetBulkSkuLookupProgress.textContent = 'Paste at least one Target SKU.';
                return;
            }
            const chunkSize = 6;
            let added = 0;
            let updated = 0;
            let unchanged = 0;
            const failures = [];
            if (button) button.disabled = true;
            try {
                for (let offset = 0; offset < skus.length; offset += chunkSize) {
                    const chunk = skus.slice(offset, offset + chunkSize);
                    if (targetBulkSkuLookupProgress) {
                        targetBulkSkuLookupProgress.textContent = `Checking ${Math.min(offset + chunk.length, skus.length)} of ${skus.length} Target SKUs... Added ${added}; updated ${updated}; unchanged ${unchanged}.`;
                    }
                    const data = await authJSON(API + '/admin/catalog-products/bulk-lookup-missing', {
                        method: 'POST',
                        body: JSON.stringify({ site: 'target', skus: chunk })
                    });
                    added += Number(data.added || 0);
                    updated += Number(data.updated || 0);
                    unchanged += Number(data.unchanged || 0);
                    if (Array.isArray(data.failed)) failures.push(...data.failed);
                }
                const suffix = failures.length
                    ? ` ${failures.length} SKU${failures.length === 1 ? '' : 's'} could not be fully looked up and may need manual review: ${failures.slice(0, 8).map((row) => row.sku).join(', ')}${failures.length > 8 ? '…' : ''}`
                    : '';
                if (targetBulkSkuLookupProgress) targetBulkSkuLookupProgress.textContent = `Finished. Added ${added}, updated ${updated}, and left ${unchanged} unchanged.${suffix}`;
                message.textContent = `Target lookup finished: ${added} added, ${updated} updated, ${unchanged} unchanged, ${failures.length} need review.`;
                await loadCatalogProducts();
            } catch (err) {
                if (targetBulkSkuLookupProgress) targetBulkSkuLookupProgress.textContent = `Stopped: ${err.message}`;
                message.textContent = err.message;
            } finally {
                if (button) button.disabled = false;
            }
        });
    }

    if (targetCatalogRescanAllButton && superAdmin) {
        targetCatalogRescanAllButton.addEventListener('click', async () => {
            const checkpointKey = 'targetCatalogRescanOffset';
            let offset = Math.max(0, Number(localStorage.getItem(checkpointKey) || 0));
            const resuming = offset > 0;
            if (!resuming && !window.confirm('Rescan every Target SKU in the catalog? This can take several minutes. Credit costs and fields Target cannot verify will stay unchanged.')) return;

            let added = 0;
            let updated = 0;
            let unchanged = 0;
            let skippedGrouped = 0;
            let pricesFound = 0;
            let pricesUpdated = 0;
            const failures = [];
            targetCatalogRescanAllButton.disabled = true;
            targetCatalogRescanAllButton.textContent = resuming ? 'Resuming Target rescan...' : 'Rescanning Target catalog...';
            try {
                let done = false;
                while (!done) {
                    if (targetCatalogRescanAllProgress) {
                        targetCatalogRescanAllProgress.textContent = `${resuming ? 'Resuming' : 'Scanning'} at product ${offset + 1}... Updated ${updated}; unchanged ${unchanged}; failed ${failures.length}.`;
                    }
                    let data;
                    try {
                        data = await authJSON(API + '/admin/catalog-products/rescan-target-batch', {
                            method: 'POST',
                            body: JSON.stringify({ offset, limit: 6 })
                        });
                    } catch (batchError) {
                        if (/email scan|retry automatically|target requested priority/i.test(String(batchError?.message || ''))) {
                            if (targetCatalogRescanAllProgress) {
                                targetCatalogRescanAllProgress.textContent = `Target catalog is waiting for the current email scan to finish safely. Product ${offset + 1} will retry automatically…`;
                            }
                            await new Promise(resolve => setTimeout(resolve, 5000));
                            continue;
                        }
                        throw batchError;
                    }
                    added += Number(data.added || 0);
                    updated += Number(data.updated || 0);
                    unchanged += Number(data.unchanged || 0);
                    skippedGrouped += Number(data.skipped_grouped || 0);
                    pricesFound += Number(data.prices_found || 0);
                    pricesUpdated += Number(data.prices_updated || 0);
                    if (Array.isArray(data.failed)) failures.push(...data.failed);
                    offset = Number(data.next_offset || offset);
                    done = !!data.done || Number(data.processed || 0) === 0;
                    if (!done) localStorage.setItem(checkpointKey, String(offset));
                    if (targetCatalogRescanAllProgress) {
                        targetCatalogRescanAllProgress.textContent = `Checked ${Math.min(offset, Number(data.total || offset))} of ${Number(data.total || offset)} Target catalog products... Updated ${updated}; unchanged ${unchanged}; failed ${failures.length}.`;
                    }
                }
                localStorage.removeItem(checkpointKey);
                const failureSuffix = failures.length
                    ? ` ${failures.length} need manual review: ${failures.slice(0, 8).map((row) => row.sku).join(', ')}${failures.length > 8 ? '…' : ''}.`
                    : '';
                if (targetCatalogRescanAllProgress) {
                    targetCatalogRescanAllProgress.textContent = `Target catalog rescan finished: ${added} added, ${updated} updated, ${unchanged} already current, ${skippedGrouped} grouped SKU rows skipped. Target retail prices found for ${pricesFound} scanned products; ${pricesUpdated} saved prices changed.${failureSuffix}`;
                }
                message.textContent = `Target catalog rescan complete. ${updated} products updated and ${unchanged} left unchanged.`;
                await loadCatalogProducts();
            } catch (err) {
                localStorage.setItem(checkpointKey, String(offset));
                if (targetCatalogRescanAllProgress) targetCatalogRescanAllProgress.textContent = `Stopped after ${offset} products: ${err.message} Click Rescan all again to resume here.`;
                message.textContent = err.message;
            } finally {
                targetCatalogRescanAllButton.disabled = false;
                targetCatalogRescanAllButton.textContent = 'Rescan all Target catalog products';
            }
        });
    }

    if (fillAmazonCatalogImagesButton && superAdmin) {
        fillAmazonCatalogImagesButton.addEventListener('click', async () => {
            let afterId = '';
            let savedOnly = !!amazonCatalogSavedImagesOnly.checked;
            let pausedMessage = '';
            let checked = 0;
            let updated = 0;
            let skipped = 0;
            const failures = [];
            fillAmazonCatalogImagesButton.disabled = true;
            amazonCatalogImageFailures.hidden = true;
            amazonCatalogImageFailureList.replaceChildren();
            amazonCatalogImageStatus.textContent = 'Looking up missing images. Keep this tab open until it finishes.';
            const summary = () => `${updated} images added. ${checked} products checked.${skipped ? ` ${skipped} skipped.` : ''}${failures.length ? ` ${failures.length} could not be filled.` : ''}`;
            try {
                while (true) {
                    const batch = await authJSON(API + '/admin/catalog-products/fill-amazon-images', {
                        method: 'POST',
                        body: JSON.stringify({ after_id: afterId, saved_only: savedOnly })
                    });
                    checked += Number(batch.checked || 0);
                    updated += Number(batch.updated || 0);
                    skipped += Number(batch.skipped || 0);
                    if (Array.isArray(batch.failed)) failures.push(...batch.failed);
                    if (batch.paused) {
                        pausedMessage = batch.paused;
                        savedOnly = true;
                    }
                    if (batch.done) {
                        amazonCatalogImageStatus.textContent = checked
                            ? `Finished. ${summary()}${pausedMessage ? ` ${pausedMessage} The rest of the scan used saved images only.` : ''}`
                            : 'No missing images found on active Amazon products.';
                        break;
                    }
                    if (!batch.next_after_id || batch.next_after_id === afterId) {
                        throw new Error('The scan could not advance to the next product.');
                    }
                    afterId = batch.next_after_id;
                    amazonCatalogImageStatus.textContent = `${pausedMessage ? `${pausedMessage} Checking saved images…` : 'Checking Amazon images…'} ${summary()}`;
                }
            } catch (err) {
                amazonCatalogImageStatus.textContent = `Scan stopped: ${err.message} ${summary()} Click again to check the remaining products.`;
            } finally {
                for (const { asin, reason } of failures) {
                    const item = document.createElement('li');
                    item.dataset.asin = asin;
                    item.textContent = `${asin}: ${reason}`;
                    amazonCatalogImageFailureList.appendChild(item);
                }
                amazonCatalogImageFailures.hidden = failures.length === 0;
                fillAmazonCatalogImagesButton.disabled = false;
            }
        });
    }

    if (amazonCatalogManualImageForm && superAdmin) {
        amazonCatalogManualImageForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            saveAmazonCatalogImageButton.disabled = true;
            saveAmazonCatalogImageStatus.textContent = 'Saving image…';
            try {
                const data = await authJSON(API + '/admin/catalog-products/save-amazon-image', {
                    method: 'POST',
                    body: JSON.stringify({ asin: amazonCatalogImageAsin.value, image_url: amazonCatalogImageUrl.value })
                });
                saveAmazonCatalogImageStatus.textContent = data.message;
                amazonCatalogImageUrl.value = '';
                for (const item of [...amazonCatalogImageFailureList.children]) {
                    if (item.dataset.asin === data.asin) item.remove();
                }
                amazonCatalogImageFailures.hidden = !amazonCatalogImageFailureList.children.length;
            } catch (err) {
                saveAmazonCatalogImageStatus.textContent = err.message;
            } finally {
                saveAmazonCatalogImageButton.disabled = false;
            }
        });
    }

    if (bulkImportForm && superAdmin) {
        bulkImportForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            message.textContent = 'Importing product list...';
            try {
                const file = document.getElementById('catalogBulkImportFile').files[0];
                if (!file) throw new Error('Choose a JSON file to import.');
                const text = await file.text();
                const parsed = JSON.parse(text);
                const products = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.products) ? parsed.products : []);
                if (!products.length) throw new Error('No products were found in the imported file.');
                const data = await authJSON(API + '/admin/catalog-products/import-list', {
                    method: 'POST',
                    body: JSON.stringify({
                        site: document.getElementById('catalogBulkImportSite').value,
                        products
                    })
                });
                message.textContent = data.message || `Imported ${data.imported || 0} products.`;
                bulkImportForm.reset();
                await loadCatalogProducts();
            } catch (err) {
                message.textContent = err.message;
            }
        });
    }

    if (amazonCatalogReplaceForm && superAdmin) {
        amazonCatalogReplaceForm.addEventListener('submit', (event) => event.preventDefault());

        const invalidateAmazonPreview = () => {
            amazonCatalogPreviewToken = '';
            amazonCatalogPreviewCount = 0;
            if (amazonCatalogReplaceButton) amazonCatalogReplaceButton.disabled = true;
            if (amazonCatalogReplacePreview) {
                amazonCatalogReplacePreview.hidden = true;
                amazonCatalogReplacePreview.innerHTML = '';
            }
        };

        amazonCatalogReplaceInput?.addEventListener('input', () => {
            invalidateAmazonPreview();
            if (amazonCatalogReplaceStatus) amazonCatalogReplaceStatus.textContent = 'List changed. Preview it again before replacing the Amazon catalog.';
        });

        amazonCatalogPreviewButton?.addEventListener('click', async () => {
            const text = String(amazonCatalogReplaceInput?.value || '').trim();
            invalidateAmazonPreview();
            if (!text) {
                if (amazonCatalogReplaceStatus) amazonCatalogReplaceStatus.textContent = 'Paste the complete Amazon catalog list first.';
                return;
            }
            amazonCatalogPreviewButton.disabled = true;
            if (amazonCatalogReplaceStatus) amazonCatalogReplaceStatus.textContent = 'Checking product names, ASINs, prices, duplicates, and category counts...';
            try {
                const data = await authJSON(API + '/admin/catalog-products/preview-amazon-replacement', {
                    method: 'POST',
                    body: JSON.stringify({ text })
                });
                amazonCatalogPreviewToken = String(data.preview_token || '');
                amazonCatalogPreviewCount = Number(data.total || 0);
                const categories = Array.isArray(data.categories) ? data.categories : [];
                const products = Array.isArray(data.products) ? data.products : [];
                if (amazonCatalogReplacePreview) {
                    amazonCatalogReplacePreview.innerHTML = `
                      <div class="amazon-catalog-replace-summary">
                        <div><strong>${amazonCatalogPreviewCount} Amazon products ready</strong><span>${categories.length} categor${categories.length === 1 ? 'y' : 'ies'} detected</span></div>
                        <div class="amazon-catalog-category-list">${categories.map((category) => `<span>${escapeHTML(category.name)} <strong>${Number(category.count || 0)}</strong></span>`).join('')}</div>
                      </div>
                      <div class="amazon-catalog-product-preview">${products.map((product, index) => `<div><span>${index + 1}</span><code>${escapeHTML(product.sku)}</code><strong>${escapeHTML(product.product_name)}</strong><em>${escapeHTML(formatMoney(product.default_max_price))}</em></div>`).join('')}</div>`;
                    amazonCatalogReplacePreview.hidden = false;
                }
                if (amazonCatalogReplaceStatus) amazonCatalogReplaceStatus.textContent = `${amazonCatalogPreviewCount} products parsed successfully. Review the preview, then sync the Amazon catalog.`;
                if (amazonCatalogReplaceButton) amazonCatalogReplaceButton.disabled = !amazonCatalogPreviewToken || amazonCatalogPreviewCount < 1;
            } catch (err) {
                if (amazonCatalogReplaceStatus) amazonCatalogReplaceStatus.textContent = `Preview stopped: ${err.message}`;
            } finally {
                amazonCatalogPreviewButton.disabled = false;
            }
        });

        amazonCatalogReplaceButton?.addEventListener('click', async () => {
            const text = String(amazonCatalogReplaceInput?.value || '').trim();
            if (!amazonCatalogPreviewToken || !amazonCatalogPreviewCount) {
                if (amazonCatalogReplaceStatus) amazonCatalogReplaceStatus.textContent = 'Preview the pasted list before syncing the catalog.';
                return;
            }
            const approved = confirm(`Sync the Amazon catalog to these ${amazonCatalogPreviewCount} products?\n\nExisting products with the same ASIN and all user selections for them will be kept. New products will be added unselected. Only products missing from this list, and selections for those removed products, will be deleted.`);
            if (!approved) return;

            amazonCatalogReplaceButton.disabled = true;
            if (amazonCatalogPreviewButton) amazonCatalogPreviewButton.disabled = true;
            if (amazonCatalogReplaceStatus) amazonCatalogReplaceStatus.textContent = `Syncing the Amazon catalog to ${amazonCatalogPreviewCount} products... Do not close this page.`;
            try {
                const data = await authJSON(API + '/admin/catalog-products/replace-amazon', {
                    method: 'POST',
                    body: JSON.stringify({
                        text,
                        preview_token: amazonCatalogPreviewToken,
                        confirmation: 'REPLACE AMAZON CATALOG'
                    })
                });
                amazonCatalogPreviewToken = '';
                if (amazonCatalogReplaceStatus) amazonCatalogReplaceStatus.textContent = data.message || `Amazon catalog synced to ${data.imported || 0} products.`;
                if (filterSite) filterSite.value = 'amazon';
                if (filterSearch) filterSearch.value = '';
                await loadCatalogProducts();
            } catch (err) {
                if (amazonCatalogReplaceStatus) amazonCatalogReplaceStatus.textContent = `Catalog sync stopped: ${err.message}`;
                if (amazonCatalogReplaceButton) amazonCatalogReplaceButton.disabled = false;
            } finally {
                if (amazonCatalogPreviewButton) amazonCatalogPreviewButton.disabled = false;
            }
        });
    }

    if (exportForm) {
        exportForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            const format = event.submitter?.dataset?.catalogExportFormat || 'stellar';
            if (exportResults) exportResults.innerHTML = '<div class="subtle-text">Building export batches...</div>';
            try {
                const site = document.getElementById('catalogExportSite').value;
                const batchSize = document.getElementById('catalogExportBatchSize').value || '29';
                const qs = new URLSearchParams({ site, batchSize });
                const data = await authJSON(API + '/admin/catalog-products/export-lines?' + qs.toString());
                let batches = Array.isArray(data.batches) ? data.batches : [];
                if (format === 'shikari') {
                    batches = batches.map((batch) => {
                        const skus = String(batch.text || '')
                            .split(/\n+/)
                            .map((line) => line.split(';')[0].trim())
                            .filter(Boolean);
                        return { ...batch, text: skus.join(', '), count: skus.length };
                    });
                }
                if (!batches.length) {
                    if (exportResults) exportResults.innerHTML = '<div class="subtle-text">No products found to export.</div>';
                    return;
                }
                if (exportResults) {
                    exportResults.innerHTML = batches.map((batch, idx) => {
                        const title = format === 'shikari' ? `${site.toUpperCase()} Shikari Batch ${batch.index}` : `${site.toUpperCase()} Stellar Batch ${batch.index}`;
                        return `
                        <section class="panel panel--inner">
                          <div class="panel-header"><div><h3>${escapeHTML(title)}</h3><p class="subtle-text">${batch.count} SKU${batch.count === 1 ? '' : 's'}</p></div><div class="panel-actions"><button class="btn" type="button" data-copy-catalog-export="${idx}">Copy Batch</button></div></div>
                          <textarea class="input" rows="${format === 'shikari' ? 4 : Math.min(14, Math.max(6, batch.count + 1))}" readonly>${escapeHTML(batch.text)}</textarea>
                        </section>`;
                    }).join('');
                    exportResults.querySelectorAll('[data-copy-catalog-export]').forEach((button) => {
                        button.addEventListener('click', async () => {
                            const batch = batches[Number(button.dataset.copyCatalogExport)];
                            await copyTextToClipboard(batch?.text || '');
                            button.textContent = 'Copied';
                            setTimeout(() => { button.textContent = 'Copy Batch'; }, 1200);
                        });
                    });
                }
            } catch (err) {
                if (exportResults) exportResults.innerHTML = `<div class="subtle-text">${escapeHTML(err.message)}</div>`;
            }
        });
    }

    if (syncButton && superAdmin) {
        syncButton.addEventListener('click', async () => {
            message.textContent = 'Syncing target pricing...';
            try {
                const data = await authJSON(API + '/admin/catalog-products/sync-target-pricing', { method: 'POST' });
                message.textContent = data.message || `Updated ${data.updated || 0} target prices.`;
                await loadCatalogProducts();
            } catch (err) {
                message.textContent = err.message;
            }
        });
    }
    if (filterButton) filterButton.addEventListener('click', loadCatalogProducts);
    if (filterSite) filterSite.addEventListener('change', loadCatalogProducts);
    if (filterSearch) filterSearch.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); loadCatalogProducts(); } });
    await loadProductRequests();
    await loadCatalogProducts();
}


function initAstralProductGroups() {
    const nav = document.getElementById('astralGroupsNav');
    const form = document.getElementById('astralGroupsForm');
    if (!nav || !form || currentUser()?.role !== 'super_admin') return;
    nav.hidden = false;
    nav.style.display = '';
    const rows = document.getElementById('astralGroupRows');
    const status = document.getElementById('astralGroupsStatus');
    const sender = document.getElementById('astralSenderId');
    const submit = form.querySelector('[type="submit"]');
    const add = document.getElementById('addAstralGroup');
    let users = [];
    let loaded = false;
    let loading = false;

    const append = ({ group = '', user_id = '' } = {}) => {
        const row = document.createElement('div');
        row.className = 'form-grid';
        row.dataset.astralMapping = 'true';
        row.innerHTML = `<label class="field">Product group<input class="input" data-astral-group maxlength="100" required placeholder="Ricky" value="${escapeHTML(group)}"></label>
            <label class="field">Website user<select class="input" data-astral-user required><option value="">Choose an Amazon user</option></select></label>
            <div class="panel-actions"><button class="btn btn-danger" type="button">Remove mapping</button></div>`;
        const select = row.querySelector('select');
        for (const user of users) select.add(new Option(user.email + (user.role === 'super_admin' ? ' (super admin)' : ''), user.id));
        if (user_id && !users.some(user => user.id === user_id)) select.add(new Option('Previously mapped user (Amazon inactive)', user_id));
        select.value = user_id;
        row.querySelector('button').onclick = () => row.remove();
        rows.append(row);
    };
    const setBusy = busy => { submit.disabled = busy; add.disabled = busy; };
    setBusy(true);
    nav.addEventListener('click', async () => {
        if (loaded || loading) return;
        loading = true;
        status.textContent = 'Loading product groups…';
        try {
            const data = await authJSON(API + '/admin/astral-product-groups');
            users = Array.isArray(data.users) ? data.users : [];
            sender.value = data.sender_id || '';
            rows.replaceChildren();
            for (const row of data.groups || []) append(row);
            if (!rows.children.length) append();
            status.textContent = '';
            loaded = true;
            setBusy(false);
        } catch (error) { status.textContent = error.message || 'Could not load product groups.'; }
        finally { loading = false; }
    });
    add.onclick = () => append();
    form.onsubmit = async event => {
        event.preventDefault();
        if (!loaded) return;
        setBusy(true);
        try {
            const groups = [...rows.children].map(row => ({
                group:row.querySelector('[data-astral-group]').value.trim(),
                user_id:row.querySelector('[data-astral-user]').value
            }));
            await authJSON(API + '/admin/astral-product-groups', {
                method:'POST', body:JSON.stringify({ groups, sender_id:sender.value.trim() })
            });
            status.textContent = 'Saved. New recoveries use these mappings. Existing orders keep their assigned owner.';
        } catch (error) { status.textContent = error.message || 'Could not save product groups.'; }
        finally { setBusy(false); }
    };
}

function initAdminSidebar() {
    const buttons = document.querySelectorAll('[data-admin-nav]');
    const panes = document.querySelectorAll('[data-admin-pane]');
    if (!buttons.length || !panes.length) return;

    function activate(name) {
        buttons.forEach((button) => button.classList.toggle('is-active', button.dataset.adminNav === name));
        panes.forEach((pane) => pane.classList.toggle('is-active', pane.dataset.adminPane === name));
    }

    buttons.forEach((button) => {
        button.addEventListener('click', () => activate(button.dataset.adminNav));
    });

    const active = document.querySelector('[data-admin-nav].is-active')?.dataset.adminNav || buttons[0].dataset.adminNav;
    activate(active);
}

let releaseRecapPreviewData = null;
let latestReleaseRecapData = null;

function releaseRecapLocalInputValue(date) {
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function setReleaseRecapLast18Hours(force = true) {
    const fromInput = document.getElementById('releaseRecapFrom');
    const toInput = document.getElementById('releaseRecapTo');
    if (!fromInput || !toInput) return;
    if (!force && fromInput.value && toInput.value) return;
    const to = new Date();
    const from = new Date(to.getTime() - 18 * 60 * 60 * 1000);
    fromInput.value = releaseRecapLocalInputValue(from);
    toInput.value = releaseRecapLocalInputValue(to);
    releaseRecapPreviewData = null;
    const sendButton = document.getElementById('sendReleaseRecapButton');
    if (sendButton) sendButton.disabled = true;
    setReleaseRecapActionVisibility({ canCopy: false, canDownload: false });
}

function releaseRecapRangePayload() {
    const fromValue = document.getElementById('releaseRecapFrom')?.value || '';
    const toValue = document.getElementById('releaseRecapTo')?.value || '';
    const from = new Date(fromValue);
    const to = new Date(toValue);
    if (!fromValue || !toValue || !Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime())) throw new Error('Choose a valid release start and end time.');
    if (from >= to) throw new Error('The release end time must be after the start time.');
    return { from: from.toISOString(), to: to.toISOString() };
}

function releaseRecapMoney(value) {
    return Number(value || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

function renderReleaseRecapSummary(summary = {}, { sent = false, targetCount = null } = {}) {
    const wrap = document.getElementById('releaseRecapPreview');
    if (!wrap) return;
    const products = Array.isArray(summary.products) ? summary.products : [];
    const warning = Number(summary.unresolved_checkout_count || 0) > 0 || Number(summary.catalog_estimated_checkout_count || 0) > 0;
    wrap.className = `release-recap-preview ${warning ? 'is-warning' : 'is-ready'}`;
    if (!Number(summary.checkout_count || 0)) {
        wrap.innerHTML = '<strong>No successful checkouts found.</strong><div>Adjust the release window and preview again.</div>';
        return;
    }
    const productCards = products.slice(0, 10).map(product => {
        const image = String(product.image || '').trim();
        return `<div class="release-recap-product">${image ? `<img src="${escapeHTML(image)}" alt="" onerror="this.style.display='none'" />` : ''}<div><strong>${escapeHTML(product.product || product.sku || 'Checkout product')}</strong><span>${Number(product.item_count || 0)} item${Number(product.item_count || 0) === 1 ? '' : 's'} • ${Number(product.checkout_count || 0)} checkout${Number(product.checkout_count || 0) === 1 ? '' : 's'}</span></div></div>`;
    }).join('');
    const pricingNote = warning
        ? `<div class="banner banner-soft"><strong>Pricing check:</strong> ${Number(summary.retailer_confirmed_checkout_count || 0)} checkout total${Number(summary.retailer_confirmed_checkout_count || 0) === 1 ? '' : 's'} came from IMAP-confirmed orders. ${Number(summary.catalog_estimated_checkout_count || 0)} used saved catalog pricing, and ${Number(summary.unresolved_checkout_count || 0)} still could not be fully priced.</div>`
        : `<div class="banner banner--success"><strong>All spend is retailer-confirmed.</strong> These totals came from the order tracker, including tax and shipping when saved on the order.</div>`;
    wrap.innerHTML = `
        <div class="release-recap-stats">
          <div class="release-recap-stat"><span>Total spend</span><strong>${escapeHTML(releaseRecapMoney(summary.total_spend))}</strong></div>
          <div class="release-recap-stat"><span>IMAP confirmed</span><strong>${escapeHTML(releaseRecapMoney(summary.retailer_confirmed_spend))}</strong></div>
          <div class="release-recap-stat"><span>Catalog estimate</span><strong>${escapeHTML(releaseRecapMoney(summary.catalog_estimated_spend))}</strong></div>
          <div class="release-recap-stat"><span>Checkouts / items</span><strong>${Number(summary.checkout_count || 0)} / ${Number(summary.item_count || 0)}</strong></div>
        </div>
        <strong>${sent ? 'Latest sent recap' : 'Preview'} • ${escapeHTML(summary.range_label || 'Selected release window')}</strong>
        ${targetCount === null ? '' : `<div class="subtle-text">${Number(targetCount || 0)} announcement channel${Number(targetCount || 0) === 1 ? '' : 's'} will receive this recap.</div>`}
        ${pricingNote}
        ${Number(summary.bot_reported_checkout_count || 0) ? `<div class="subtle-text">Includes ${Number(summary.bot_reported_checkout_count)} Astral-reported checkout(s) in the counts, not in spend.</div>` : ''}
        <div class="release-recap-products">${productCards}</div>
        ${products.length > 10 ? `<div class="subtle-text" style="margin-top:8px">The animation also includes ${products.length - 10} more product${products.length - 10 === 1 ? '' : 's'}.</div>` : ''}`;
}

function setReleaseRecapActionVisibility({ canCopy = false, canDownload = false } = {}) {
    const actions = document.getElementById('releaseRecapCopyActions');
    const copyPostButton = document.getElementById('copyReleaseRecapPostButton');
    const copyLinkButton = document.getElementById('copyReleaseRecapAnimationLinkButton');
    const downloadButton = document.getElementById('downloadReleaseRecapAnimationButton');
    if (copyPostButton) copyPostButton.style.display = canCopy ? '' : 'none';
    if (copyLinkButton) copyLinkButton.style.display = canCopy ? '' : 'none';
    if (downloadButton) downloadButton.style.display = canDownload ? '' : 'none';
    if (actions) actions.style.display = canCopy || canDownload ? '' : 'none';
}

function showReleaseRecapCopyActions(recap) {
    latestReleaseRecapData = recap || null;
    setReleaseRecapActionVisibility({
        canCopy: Boolean(recap?.animation_url),
        canDownload: Boolean(recap?.animation_url)
    });
}

async function loadLatestReleaseRecap() {
    const wrap = document.getElementById('releaseRecapPreview');
    if (!wrap) return;
    const data = await authJSON(API + '/admin/announcements/release-recap/latest');
    if (!data.recap) return;
    showReleaseRecapCopyActions(data.recap);
    if (!releaseRecapPreviewData && data.recap.summary) renderReleaseRecapSummary(data.recap.summary, { sent: true, targetCount: data.recap.target_count });
}

async function previewReleaseRecap() {
    const msg = document.getElementById('releaseRecapMessage');
    const sendButton = document.getElementById('sendReleaseRecapButton');
    try {
        const range = releaseRecapRangePayload();
        if (msg) msg.textContent = 'Checking successful webhooks and IMAP-confirmed order totals...';
        if (sendButton) sendButton.disabled = true;
        const data = await authJSON(API + '/admin/announcements/release-recap/preview', {
            method: 'POST',
            body: JSON.stringify(range)
        });
        releaseRecapPreviewData = { ...data, range };
        renderReleaseRecapSummary(data.summary || {}, { targetCount: data.announcement_target_count });
        const hasCheckouts = Number(data.summary?.checkout_count || 0) > 0;
        const currentLinkMatchesPreview = Boolean(
            hasCheckouts
            && latestReleaseRecapData?.animation_url
            && latestReleaseRecapData?.range_fingerprint === data.range_fingerprint
        );
        setReleaseRecapActionVisibility({ canCopy: currentLinkMatchesPreview, canDownload: hasCheckouts });
        if (sendButton) sendButton.disabled = !hasCheckouts;
        if (msg) msg.textContent = hasCheckouts
            ? (currentLinkMatchesPreview
                ? 'Preview ready. The copy link and Download GIF buttons match this preview.'
                : 'Preview ready. Download GIF will build these exact results. Send the recap to create a new share link.')
            : 'No successful checkouts were found in this window.';
    } catch (err) {
        releaseRecapPreviewData = null;
        if (sendButton) sendButton.disabled = true;
        setReleaseRecapActionVisibility({ canCopy: false, canDownload: false });
        if (msg) msg.textContent = err.message || 'Failed to preview the release recap.';
    }
}

async function sendReleaseRecap() {
    const msg = document.getElementById('releaseRecapMessage');
    const sendButton = document.getElementById('sendReleaseRecapButton');
    try {
        const range = releaseRecapRangePayload();
        if (!releaseRecapPreviewData || releaseRecapPreviewData.range?.from !== range.from || releaseRecapPreviewData.range?.to !== range.to) {
            if (msg) msg.textContent = 'The release window changed. Preview it again before sending.';
            if (sendButton) sendButton.disabled = true;
            return;
        }
        const channelCount = Number(releaseRecapPreviewData.announcement_target_count || 0);
        if (!window.confirm(`Send this animated recap to ${channelCount} announcement channel${channelCount === 1 ? '' : 's'}?`)) return;
        if (sendButton) sendButton.disabled = true;
        if (msg) msg.textContent = 'Building the animation and sending the recap...';
        const data = await authJSON(API + '/admin/announcements/release-recap/send', {
            method: 'POST',
            body: JSON.stringify(range)
        });
        const recap = data.recap || null;
        showReleaseRecapCopyActions(recap);
        if (recap?.summary) renderReleaseRecapSummary(recap.summary, { sent: true, targetCount: recap.target_count });
        if (msg) msg.textContent = data.already_sent
            ? 'This exact recap was already sent. Its copy links are ready below.'
            : `Recap sent to ${Number(recap?.sent || 0)} channel(s). ${Number(recap?.failed || 0)} failed.`;
    } catch (err) {
        if (sendButton) sendButton.disabled = false;
        if (msg) msg.textContent = err.message || 'Failed to send the release recap.';
    }
}

async function copyReleaseRecapPost() {
    const msg = document.getElementById('releaseRecapMessage');
    if (!latestReleaseRecapData?.share_text) return;
    await copyTextToClipboard(latestReleaseRecapData.share_text);
    if (msg) msg.textContent = 'Recap post copied. Paste it into another Discord to share the animated post.';
}

async function copyReleaseRecapAnimationLink() {
    const msg = document.getElementById('releaseRecapMessage');
    if (!latestReleaseRecapData?.animation_url) return;
    await copyTextToClipboard(latestReleaseRecapData.animation_url);
    if (msg) msg.textContent = 'Animation link copied.';
}

async function downloadReleaseRecapAnimation() {
    const msg = document.getElementById('releaseRecapMessage');
    const button = document.getElementById('downloadReleaseRecapAnimationButton');
    let originalText = button?.textContent || 'Download GIF';
    try {
        const range = releaseRecapRangePayload();
        const previewMatchesRange = releaseRecapPreviewData
            && releaseRecapPreviewData.range?.from === range.from
            && releaseRecapPreviewData.range?.to === range.to
            && Number(releaseRecapPreviewData.summary?.checkout_count || 0) > 0;
        if (!previewMatchesRange) throw new Error('Preview this release window before downloading its GIF.');

        if (button) {
            button.disabled = true;
            button.textContent = 'Building GIF...';
        }
        if (msg) msg.textContent = 'Building a GIF from the exact checkout results shown in this preview...';

        const response = await fetch(API + '/admin/announcements/release-recap/download', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer ' + token()
            },
            body: JSON.stringify(range)
        });
        if (!response.ok) {
            let message = 'Could not build the recap GIF.';
            try {
                const data = await response.json();
                if (data.error) message = data.error;
            } catch (_) { }
            throw new Error(message);
        }

        const blob = await response.blob();
        const downloadUrl = window.URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        const datePart = String(range.from || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
        anchor.href = downloadUrl;
        anchor.download = `shore-shack-release-recap-${datePart}.gif`;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.URL.revokeObjectURL(downloadUrl);
        if (msg) msg.textContent = 'GIF downloaded. Upload the file directly in Discord to show the animation.';
    } catch (err) {
        if (msg) msg.textContent = err.message || 'Could not download the recap GIF.';
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = originalText;
        }
    }
}


async function loadAnnouncementSettings() {
    const input = document.getElementById('announcementWebhookUrl');
    const pingMode = document.getElementById('announcementPingMode');
    const roleMention = document.getElementById('announcementRoleMention');
    if (!input || !token()) return;
    const msg = document.getElementById('announcementSettingsMessage');
    try {
        const data = await authJSON(API + '/admin/announcements/settings');
        input.value = data.announcement_webhook_url || '';
        if (pingMode) pingMode.value = data.announcement_ping_mode || 'none';
        if (roleMention) roleMention.value = data.announcement_role_mention || '';
        const panel = document.getElementById('superAdminAnnouncementPanel');
        if (panel) panel.style.display = data.is_super_admin ? '' : 'none';
        if (data.is_super_admin) {
            setReleaseRecapLast18Hours(false);
            try { await loadLatestReleaseRecap(); } catch (_) { }
        }
        if (msg) msg.textContent = data.announcement_webhook_url ? 'Announcement webhook loaded.' : 'No announcement webhook saved yet.';
    } catch (err) {
        if (msg) msg.textContent = err.message || 'Failed to load announcement settings.';
    }
}

async function saveAnnouncementWebhookSettings() {
    const input = document.getElementById('announcementWebhookUrl');
    const pingMode = document.getElementById('announcementPingMode');
    const roleMention = document.getElementById('announcementRoleMention');
    const msg = document.getElementById('announcementSettingsMessage');
    if (!input) return;
    try {
        if (msg) msg.textContent = 'Saving announcement webhook...';
        await authJSON(API + '/admin/announcements/settings', {
            method: 'POST',
            body: JSON.stringify({
                announcement_webhook_url: input.value || '',
                announcement_ping_mode: pingMode ? pingMode.value : 'none',
                announcement_role_mention: roleMention ? roleMention.value : ''
            })
        });
        if (msg) msg.textContent = 'Announcement webhook saved.';
    } catch (err) {
        if (msg) msg.textContent = err.message || 'Failed to save announcement webhook.';
    }
}

async function sendAnnouncementMessage() {
    const input = document.getElementById('announcementMessageText');
    const msg = document.getElementById('announcementSendMessage');
    const message = String(input?.value || '').trim();
    if (!message) {
        if (msg) msg.textContent = 'Type an announcement message first.';
        return;
    }
    try {
        if (msg) msg.textContent = 'Sending announcement...';
        const data = await authJSON(API + '/admin/announcements/send', {
            method: 'POST',
            body: JSON.stringify({ message })
        });
        if (msg) msg.textContent = `Announcement sent to ${data.sent || 0} webhook(s). ${data.failed || 0} failed.`;
        if (input) input.value = '';
    } catch (err) {
        if (msg) msg.textContent = err.message || 'Failed to send announcement.';
    }
}

async function sendAnnouncementCatalogUpdate() {
    const msg = document.getElementById('announcementSendMessage');
    try {
        if (msg) msg.textContent = 'Sending catalog update...';
        const data = await authJSON(API + '/admin/announcements/catalog-update/send', { method: 'POST' });
        if (msg) msg.textContent = `Catalog update sent to ${data.sent || 0} webhook(s). ${data.product_count || 0} new product(s). ${data.failed || 0} failed.`;
    } catch (err) {
        if (msg) msg.textContent = err.message || 'Failed to send catalog update.';
    }
}

/* ================= PAGE LOAD ================= */


async function loadCreditsBalance() {
    const stat = document.getElementById('creditsBalanceStat');
    if (!stat || !token()) return;
    try {
        const data = await authJSON(API + '/credits/me');
        const balance = Number(data.balance || 0);
        stat.textContent = balance;
        const help = document.getElementById('creditsBalanceHelp');
        if (help) {
            help.textContent = data.credit_limit_exempt
                ? 'Super admin account — never auto-paused for credits'
                : data.stores_auto_paused
                ? `Stores paused — buy ${Number(data.credits_needed_for_reactivation || 0)} credits to reach 0; credit-paused stores restore automatically`
                : balance < 0
                    ? 'Negative balance allowed through -15 credits'
                    : 'Available to spend';
        }
        const current = currentUser() || {};
        current.credits_balance = balance;
        localStorage.user = JSON.stringify(current);
    } catch (err) {
        const msg = document.getElementById('creditsPurchaseMessage');
        if (msg) msg.textContent = err.message;
    }
}

async function promptBuyCredits() {
    const amountText = window.prompt('How many credits would you like to buy? $1 = 1 credit', '25');
    if (amountText === null) return;
    const credits = Math.round(Number(amountText || 0));
    const msg = document.getElementById('creditsPurchaseMessage');
    if (!Number.isFinite(credits) || credits <= 0) {
        if (msg) msg.textContent = 'Enter a valid credit amount.';
        return;
    }
    try {
        if (msg) msg.textContent = 'Opening Stripe checkout...';
        const data = await authJSON(API + '/billing/create-checkout-session', { method: 'POST', body: JSON.stringify({ credits }) });
        if (data.url) {
            window.location.href = data.url;
            return;
        }
        if (msg) msg.textContent = 'Stripe checkout URL was not returned.';
    } catch (err) {
        if (msg) msg.textContent = err.message;
        else alert(err.message);
    }
}


async function startCreditPurchase(credits) {
    const msg = document.getElementById('creditsPurchaseMessage');
    if (!Number.isFinite(Number(credits)) || Number(credits) <= 0) {
        if (msg) msg.textContent = 'Enter a valid credit amount.';
        return;
    }
    try {
        if (msg) msg.textContent = 'Opening Stripe checkout...';
        const data = await authJSON(API + '/billing/create-checkout-session', { method: 'POST', body: JSON.stringify({ credits: Math.round(Number(credits)) }) });
        if (data.url) {
            window.location.href = data.url;
            return;
        }
        if (msg) msg.textContent = 'Stripe checkout URL was not returned.';
    } catch (err) {
        if (msg) msg.textContent = err.message;
        else alert(err.message);
    }
}

function purchasePresetCredits(credits) {
    startCreditPurchase(credits);
}

function purchaseCustomCredits() {
    const input = document.getElementById('customCreditsAmount');
    startCreditPurchase(input ? input.value : 0);
}


function escapeHtml(value = '') {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function parseWebhookUtcTimestamp(value) {
    const raw = String(value || '').trim();
    if (!raw) return null;
    // Supabase timestamps are UTC. Older webhook rows were saved without a trailing Z, which makes
    // browsers interpret 18:36 as 6:36 PM local instead of converting it to 1:36 PM Eastern.
    const normalized = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw;
    const date = new Date(normalized);
    return Number.isNaN(date.getTime()) ? null : date;
}

function formatWebhookEasternTime(value) {
    const date = parseWebhookUtcTimestamp(value);
    if (!date) return String(value || '-');
    return new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
        timeZoneName: 'short'
    }).format(date);
}

async function recheckAmazonWebhookImap(orderId, button) {
    if (!orderId) return;
    const originalText = button ? button.textContent : 'Check Amazon IMAP';
    try {
        if (button) {
            button.disabled = true;
            button.textContent = 'Starting IMAP check...';
        }
        const started = await authJSON(API + '/orders/amazon-pending-recheck/start', {
            method: 'POST',
            body: JSON.stringify({ order_id: orderId })
        });
        const jobId = started?.job?.id;
        if (!jobId) throw new Error('The server did not return an Amazon IMAP recheck job.');
        const waitStarted = Date.now();
        let job = started.job;
        while (job?.status === 'running') {
            if (button) {
                const percent = Math.max(0, Math.min(99, Number(job.percent || 0)));
                const labels = {
                    waiting_for_amazon_recheck: 'Waiting for prior recheck...',
                    waiting_for_email_worker: 'Waiting for email worker...',
                    mapping_mailboxes: `${percent}% · Finding mailbox...`,
                    scanning: `${percent}% · Checking IMAP...`
                };
                button.textContent = labels[job.stage] || `${percent}% · Preparing...`;
                button.title = String(job.message || '');
            }
            await new Promise(resolve => setTimeout(resolve, 1800));
            const response = await authJSON(API + `/orders/amazon-pending-recheck/status?job_id=${encodeURIComponent(jobId)}`);
            job = response?.job || {};
            if (Date.now() - waitStarted > 25 * 60 * 1000) throw new Error('The IMAP check is still waiting on the mailbox. Refresh this page to check its updated status.');
        }
        if (job?.status === 'error') throw new Error(job.error || 'The Amazon IMAP check failed.');
        const result = job?.result || {};
        alert(
            `Amazon IMAP check complete.\n\n` +
            `Confirmed and published: ${Number(result.confirmed || 0)}\n` +
            `Still waiting for Amazon email: ${Number(result.still_pending || 0)}\n` +
            `Mailbox failures: ${Number(result.mailbox_failures || 0)}\n` +
            `Checkout mailbox not connected: ${Number(result.missing_mailbox || 0)}\n\n` +
            `A confirmed checkout is charged and posted only once.`
        );
        await loadWebhookLogs();
    } catch (err) {
        alert(err.message || 'Failed to recheck Amazon IMAP.');
    } finally {
        if (button && document.body.contains(button)) {
            button.disabled = false;
            button.textContent = originalText;
        }
    }
}

async function resendWebhookLog(id, button) {
    if (!id) return;
    const originalText = button ? button.textContent : '';
    try {
        if (button) {
            button.disabled = true;
            button.textContent = 'Sending...';
        }
        const data = await authJSON(API + `/admin/webhooks/logs/${encodeURIComponent(id)}/resend`, { method: 'POST' });
        alert('Webhook resent to Discord. Check the Discord target details/logs for delivery status.');
        await loadWebhookLogs();
        return data;
    } catch (err) {
        alert(err.message || 'Failed to resend webhook.');
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = originalText || 'Resend to Discord';
        }
    }
}

async function recheckWebhookAccountUser(id, button, recover = false) {
    if (!id) return;
    const originalText = button ? button.textContent : '';
    const confirmed = window.confirm(recover
        ? 'Recover this unmatched Pokémon Center checkout?\n\n' +
          'If the saved profile identifies one member, the checkout will be added to their Order Tracker and the usual checkout credits will be charged. An existing order will not be charged again.'
        :
        'Recheck this checkout account against the webhook Account email?\n\n' +
        'If it belongs to a different user, the system will refund the wrongly charged user, charge the correct user, move the tracked order, and send correction notices to Discord.'
    );
    if (!confirmed) return;
    try {
        if (button) {
            button.disabled = true;
            button.textContent = 'Rechecking user...';
        }
        const data = await authJSON(API + `/admin/webhooks/logs/${encodeURIComponent(id)}/recheck-account-user`, {
            method: 'POST', body: JSON.stringify({ recover_unmatched: recover })
        });
        if (recover) {
            alert(`${data.message}\n\nMember: ${data.correct_user_email || '—'}\nCredits charged: ${Number(data.charged_credits || 0)}`);
        } else if (data.changed) {
            alert(
                `Checkout reassigned successfully.\n\n` +
                `From: ${data.previous_user_email || data.previous_user_id || 'unknown'}\n` +
                `To: ${data.correct_user_email || data.correct_user_id || 'unknown'}\n` +
                `Credits refunded: ${Number(data.refunded_credits || 0)}\n` +
                `Credits charged: ${Number(data.charged_credits || 0)}\n` +
                `Order Tracker: ${data.tracked_order_action === 'created' ? 'Created under correct user' : data.tracked_order_action === 'moved' ? 'Moved to correct user' : data.tracked_order_action === 'merged' ? 'Merged into correct user order' : data.tracked_order_action === 'linked' ? 'Linked to correct user' : (data.tracked_order_moved ? 'Updated for correct user' : 'No tracker change')}`
            );
        } else {
            alert(`Account recheck complete. ${data.message || 'This checkout is already assigned to the correct user.'}`);
        }
        await loadWebhookLogs();
        return data;
    } catch (err) {
        alert(err.message || 'Failed to recheck checkout account user.');
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = originalText || 'Recheck account user';
        }
    }
}

async function recheckWebhookRaffleUser(id, button) {
    if (!id) return;
    const originalText = button ? button.textContent : '';
    const confirmed = window.confirm(
        'Reassign this saved Target checkout using its active Raffle Checkout Link?\n\n' +
        'The system will refund the currently charged user, charge the user selected in the raffle link, move the Order Tracker entry, and then clear the one-time link.'
    );
    if (!confirmed) return;
    try {
        if (button) {
            button.disabled = true;
            button.textContent = 'Rechecking raffle...';
        }
        const data = await authJSON(API + `/admin/webhooks/logs/${encodeURIComponent(id)}/recheck-account-user`, {
            method: 'POST',
            body: JSON.stringify({ use_raffle_link: true })
        });
        const trackerLabel = data.tracked_order_action === 'created'
            ? 'Created under selected user'
            : data.tracked_order_action === 'moved'
                ? 'Moved to selected user'
                : data.tracked_order_action === 'merged'
                    ? 'Merged into selected user order'
                    : data.tracked_order_action === 'linked'
                        ? 'Linked to selected user'
                        : (data.tracked_order_moved ? 'Updated for selected user' : 'No tracker change');
        if (data.changed) {
            alert(
                `Raffle checkout reassigned successfully.\n\n` +
                `From: ${data.previous_user_email || data.previous_user_id || 'unknown'}\n` +
                `To: ${data.correct_user_email || data.correct_user_id || 'unknown'}\n` +
                `Credits refunded: ${Number(data.refunded_credits || 0)}\n` +
                `Credits charged: ${Number(data.charged_credits || 0)}\n` +
                `Order Tracker: ${trackerLabel}\n` +
                `Raffle link cleared: ${data.raffle_link_consumed ? 'Yes' : 'No'}`
            );
        } else {
            alert(
                `Raffle account recheck complete. ${data.message || 'This checkout is already assigned to the selected user.'}\n\n` +
                `Order Tracker: ${trackerLabel}\n` +
                `Raffle link cleared: ${data.raffle_link_consumed ? 'Yes' : 'No'}`
            );
        }
        await loadWebhookLogs();
        return data;
    } catch (err) {
        alert(err.message || 'Failed to recheck the raffle checkout user.');
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = originalText || 'Recheck raffle user';
        }
    }
}

async function recheckWebhookCredits(id, button) {
    if (!id) return;
    const originalText = button ? button.textContent : '';
    try {
        if (button) {
            button.disabled = true;
            button.textContent = 'Checking...';
        }
        const data = await authJSON(API + `/admin/webhooks/logs/${encodeURIComponent(id)}/recheck-credits`, { method: 'POST' });
        const charged = Number(data.chargedNow || 0);
        alert(charged > 0
            ? `Credit recheck charged ${charged} missing credits. Correct total: ${data.expectedCredits}.`
            : `Credit recheck OK. Already charged ${data.existingCredits} credits.`);
        await loadWebhookLogs();
        return data;
    } catch (err) {
        alert(err.message || 'Failed to recheck credits.');
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = originalText || 'Recheck Credits';
        }
    }
}


async function recheckOrderCredits(id, button) {
    if (!id) return;
    const originalText = button ? button.textContent : '';
    try {
        if (button) {
            button.disabled = true;
            button.textContent = 'Checking...';
        }
        const data = await authJSON(API + `/admin/orders/${encodeURIComponent(id)}/recheck-credits`, { method: 'POST' });
        const charged = Number(data.chargedNow || 0);
        alert(charged > 0
            ? `Credit recheck charged ${charged} missing credits. Correct total: ${data.expectedCredits}.`
            : `Credit recheck OK. Already charged ${data.existingCredits} credits. No charge was made.`);
        await loadCreditsAdminPane();
        try { await loadWebhookLogs(); } catch (_) {}
        return data;
    } catch (err) {
        alert(err.message || 'Failed to recheck credits.');
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = originalText || 'Recheck Credits';
        }
    }
}

async function loadWebhookLogs() {
    loadHomepageHiddenCheckoutProducts().catch(() => {});
    const container = document.getElementById('webhookLogs');
    if (!container) return;
    try {
        container.textContent = 'Loading webhook logs...';
        const typeFilter = document.getElementById('webhookLogTypeFilter')?.value || '';
        const siteFilter = document.getElementById('webhookLogSiteFilter')?.value || '';
        const botFilter = document.getElementById('webhookLogBotFilter')?.value || '';
        const searchFilter = document.getElementById('webhookLogSearch')?.value || '';
        const fromFilter = document.getElementById('webhookLogDateFrom')?.value || '';
        const toFilter = document.getElementById('webhookLogDateTo')?.value || '';
        const params = new URLSearchParams();
        if (typeFilter) params.set('type', typeFilter);
        if (siteFilter) params.set('site', siteFilter);
        if (botFilter) params.set('bot', botFilter);
        if (searchFilter) params.set('q', searchFilter);
        if (fromFilter) params.set('from', fromFilter);
        if (toFilter) params.set('to', toFilter);
        // Load enough rows for date-range history instead of only the newest 100/1000.
        params.set('limit', '50000');
        const data = await authJSON(API + '/admin/webhooks/logs?' + params.toString());
        const items = Array.isArray(data.items) ? data.items : [];
        if (!items.length) {
            container.innerHTML = '<div class="subtle-text">No webhook events yet.</div>';
            return;
        }
        const rows = items.map((item) => {
            const parsed = Array.isArray(item.parsed_items) ? item.parsed_items : [];
            const targets = Array.isArray(item.discord_targets) ? item.discord_targets : [];
            const details = parsed.length
              ? `<details><summary>Parsed items (${parsed.length})</summary><pre style="white-space:pre-wrap;max-width:480px;">${escapeHtml(JSON.stringify(parsed, null, 2))}</pre></details>`
              : '';
            const targetDetails = targets.length
              ? `<details><summary>Discord targets (${targets.length})</summary><pre style="white-space:pre-wrap;max-width:420px;">${escapeHtml(JSON.stringify(targets, null, 2))}</pre></details>`
              : '';
            const payloadDetails = item.payload
              ? `<details><summary>Raw payload</summary><pre style="white-space:pre-wrap;max-width:520px;">${escapeHtml(JSON.stringify(item.payload, null, 2))}</pre></details>`
              : '';
            const userLabel = item.user_display || item.user_email || '-';
            const assignedTarget = targets.map((target) => String(target?.destination_name || target?.assigned_to || target?.brand_label || '').trim()).find(Boolean) || '-';
            const isRaffleEntry = item.type === 'raffle_entry';
            const creditsLabel = (item.type === 'checkout' || isRaffleEntry) ? String(item.credits_charged ?? 0) : '-';
            const recheckCredits = isRaffleEntry ? '' : `<button class="secondary" type="button" onclick="recheckWebhookCredits('${escapeHtml(item.id || '')}', this)">Recheck credits</button>`;
            const parsedProduct = parsed.map(x => x?.title || x?.product_name || x?.product).find(Boolean);
            const embedFields = Array.isArray(item.payload?.embeds?.[0]?.fields) ? item.payload.embeds[0].fields : [];
            const fieldProduct = embedFields.find(f => /^product(?:\s*\(\d+\))?$/i.test(String(f?.name || '').trim()))?.value;
            const productValue = String(item.product_name || item.product || parsedProduct || fieldProduct || '-').replace(/^\|\||\|\|$/g, '').trim();
            const isProductUrl = /^https?:\/\//i.test(productValue);
            const productCell = isProductUrl
              ? `<a class="webhook-log-link" href="${escapeHtml(productValue)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(productValue)}">Open checkout link</a>`
              : `<span class="webhook-log-truncate" title="${escapeHtml(productValue)}">${escapeHtml(productValue)}</span>`;
            const isPendingAmazonCheckout = String(item.type || '').toLowerCase() === 'checkout' &&
                String(item.site || '').toLowerCase() === 'amazon' &&
                !item.amazon_email_verified &&
                (String(item.order_status || item.status || '').toLowerCase() === 'pending_email_verification' || String(item.status || '').toLowerCase() === 'pending_email_verification');
            const amazonImapAction = isPendingAmazonCheckout && item.order_id
                ? `<button class="secondary" type="button" onclick="recheckAmazonWebhookImap('${escapeHtml(item.order_id)}', this)">Check Amazon IMAP</button>`
                : '';
            const raffleRecheckAction = String(item.type || '').toLowerCase() === 'checkout' && String(item.site || '').toLowerCase() === 'target'
                ? `<button class="secondary" type="button" onclick="recheckWebhookRaffleUser('${escapeHtml(item.id || '')}', this)">Recheck raffle user</button>`
                : '';
            return `
            <tr>
              <td class="webhook-log-time" title="Stored UTC: ${escapeHtml(item.created_at || '')}">${escapeHtml(formatWebhookEasternTime(item.created_at))}</td>
              <td>${escapeHtml(item.type || '-')}</td>
              <td><span class="webhook-log-status">${escapeHtml(item.status || '-')}</span></td>
              <td>${escapeHtml(item.site || '-')}</td>
              <td>${escapeHtml(item.bot || item.payload?.source || '-')}</td>
              <td class="webhook-log-user"><span class="webhook-log-truncate" title="${escapeHtml(userLabel)}">${escapeHtml(userLabel)}</span></td>
              <td class="webhook-log-assigned"><span class="webhook-log-truncate" title="${escapeHtml(assignedTarget)}">${escapeHtml(assignedTarget)}</span></td>
              <td>${escapeHtml(creditsLabel)}</td>
              <td>${escapeHtml(item.product_type || '-')}</td>
              <td class="webhook-log-product">${productCell}</td>
              <td class="webhook-log-sku"><span class="webhook-log-truncate" title="${escapeHtml(item.sku || '-')}">${escapeHtml(item.sku || '-')}</span></td>
              <td class="webhook-log-debug"><div class="webhook-log-error">${escapeHtml(item.error || '')}</div>${details}${targetDetails}${payloadDetails}</td>
              <td class="webhook-log-actions"><div class="webhook-log-action-buttons"><button class="secondary" type="button" onclick="resendWebhookLog('${escapeHtml(item.id || '')}', this)">Resend</button>${amazonImapAction}${recheckCredits}${String(item.type || '').toLowerCase()==='checkout' ? `<button class="secondary" type="button" onclick="recheckWebhookAccountUser('${escapeHtml(item.id || '')}', this, ${item.can_recover_pokemon_checkout === true})">${item.can_recover_pokemon_checkout === true ? 'Recover unmatched checkout' : 'Recheck account user'}</button>` : ''}${raffleRecheckAction}${String(item.type || '').toLowerCase()==='checkout' && productValue !== '-' && !isProductUrl ? `<button class="secondary" type="button" onclick='hideHomepageCheckoutProduct(${JSON.stringify(productValue)}, this)'>Hide from homepage</button>` : ''}</div></td>
            </tr>`;
        }).join('');
        container.innerHTML = `
            <div class="webhook-log-scroll">
              <table class="admin-table webhook-log-table">
                <thead><tr><th>Time (Eastern)</th><th>Type</th><th>Status</th><th>Site</th><th>Bot</th><th>User</th><th>Assigned To</th><th>Credits</th><th>Product Type</th><th>Product</th><th>SKU</th><th>Error / Debug</th><th>Actions</th></tr></thead>
                <tbody>${rows}</tbody>
              </table>
            </div>`;
    } catch (err) {
        container.textContent = err.message || 'Failed to load webhook logs.';
    }
}


async function loadHomepageHiddenCheckoutProducts() {
    const container = document.getElementById('homepageHiddenCheckoutProducts');
    if (!container) return;
    try {
        const data = await authJSON(API + '/admin/homepage-checkout-products/hidden');
        const items = Array.isArray(data.items) ? data.items : [];
        container.innerHTML = items.length ? items.map(item => {
            const key = String(item?.key || item || '');
            const product = String(item?.product || key.replace(/^product:/, '') || 'Hidden product');
            return `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;border:1px solid #dbe3ef;border-radius:10px;padding:10px;margin-top:8px;"><span><strong>${escapeHtml(product)}</strong><br><span class="subtle-text">Hidden from public homepage</span></span><button class="secondary" type="button" onclick='restoreHomepageCheckoutProduct(${JSON.stringify(key)}, this)'>Restore</button></div>`;
        }).join('') : '<span>No checkout products are hidden from the homepage.</span>';
    } catch (err) {
        container.textContent = err.message || 'Failed to load hidden homepage products.';
    }
}

async function hideHomepageCheckoutProduct(product, button) {
    if (!product || !confirm(`Hide ${product} from the public homepage? The checkout and order history will remain saved.`)) return;
    const original = button?.textContent;
    if (button) { button.disabled = true; button.textContent = 'Hiding...'; }
    try {
        await authJSON(API + '/admin/homepage-checkout-products/hide', { method: 'POST', body: JSON.stringify({ product }) });
        await loadHomepageHiddenCheckoutProducts();
        if (button) button.textContent = 'Hidden';
    } catch (err) {
        alert(err.message || 'Failed to hide product.');
        if (button) { button.disabled = false; button.textContent = original || 'Hide from homepage'; }
    }
}

async function restoreHomepageCheckoutProduct(key, button) {
    const original = button?.textContent;
    if (button) { button.disabled = true; button.textContent = 'Restoring...'; }
    try {
        await authJSON(API + '/admin/homepage-checkout-products/hidden?key=' + encodeURIComponent(key), { method: 'DELETE' });
        await loadHomepageHiddenCheckoutProducts();
    } catch (err) {
        alert(err.message || 'Failed to restore product.');
        if (button) { button.disabled = false; button.textContent = original || 'Restore'; }
    }
}

async function loadWebhookSettings() {
    const urlInput = document.getElementById('websiteWebhookUrl');
    const monitorUrlInput = document.getElementById('monitorWebhookUrl');
    const discordInput = document.getElementById('discordRelayWebhookUrl');
    const superPublicCheckoutInput = document.getElementById('superAdminPublicCheckoutWebhookUrl');
    const adminDiscordInput = document.getElementById('adminDiscordRelayWebhookUrl');
    const errorDiscordInput = document.getElementById('checkoutErrorWebhookUrl');
    const adminErrorDiscordInput = document.getElementById('adminErrorDiscordRelayWebhookUrl');
    const adminBrandInput = document.getElementById('adminBrandLabel');
    const message = document.getElementById('webhookSettingsMessage');
    const createButton = document.getElementById('createWebhookButton');
    const createMonitorButton = document.getElementById('createMonitorWebhookButton');
    const superAdminField = document.getElementById('superAdminDiscordField');
    const monitorDedupeWindowInput = document.getElementById('monitorDedupeWindowSeconds');
    const queuePassReservedCountInput = document.getElementById('queuePassReservedCount');
    const superAdminMonitorGroups = document.getElementById('superAdminMonitorGroups');
    const adminMonitorGroupsSection = document.getElementById('adminMonitorGroupsSection');

    const monitorInputs = {
        pokemon: {
            webhook_url: document.getElementById('monitorPokemon'),
            ping_mode: document.getElementById('monitorPokemonPingMode'),
            role_mention: document.getElementById('monitorPokemonRole')
        },
        onepiece: {
            webhook_url: document.getElementById('monitorOnePiece'),
            ping_mode: document.getElementById('monitorOnePiecePingMode'),
            role_mention: document.getElementById('monitorOnePieceRole')
        },
        sports: {
            webhook_url: document.getElementById('monitorSports'),
            ping_mode: document.getElementById('monitorSportsPingMode'),
            role_mention: document.getElementById('monitorSportsRole')
        },
        othertcg: {
            webhook_url: document.getElementById('monitorOtherTcg'),
            ping_mode: document.getElementById('monitorOtherTcgPingMode'),
            role_mention: document.getElementById('monitorOtherTcgRole')
        },
        lowkey: {
            webhook_url: document.getElementById('monitorLowkey'),
            ping_mode: document.getElementById('monitorLowkeyPingMode'),
            role_mention: document.getElementById('monitorLowkeyRole')
        }
    };


    const adminMonitorInputs = {
        pokemon: {
            webhook_url: document.getElementById('adminMonitorPokemon'),
            ping_mode: document.getElementById('adminMonitorPokemonPingMode'),
            role_mention: document.getElementById('adminMonitorPokemonRole')
        },
        onepiece: {
            webhook_url: document.getElementById('adminMonitorOnePiece'),
            ping_mode: document.getElementById('adminMonitorOnePiecePingMode'),
            role_mention: document.getElementById('adminMonitorOnePieceRole')
        },
        sports: {
            webhook_url: document.getElementById('adminMonitorSports'),
            ping_mode: document.getElementById('adminMonitorSportsPingMode'),
            role_mention: document.getElementById('adminMonitorSportsRole')
        },
        othertcg: {
            webhook_url: document.getElementById('adminMonitorOtherTcg'),
            ping_mode: document.getElementById('adminMonitorOtherTcgPingMode'),
            role_mention: document.getElementById('adminMonitorOtherTcgRole')
        },
        lowkey: {
            webhook_url: document.getElementById('adminMonitorLowkey'),
            ping_mode: document.getElementById('adminMonitorLowkeyPingMode'),
            role_mention: document.getElementById('adminMonitorLowkeyRole')
        }
    };
    if (!urlInput) return;

    try {
        const data = await authJSON(API + '/admin/webhooks/settings');
        urlInput.value = data.inbound_webhook_url || '';
        if (monitorUrlInput) monitorUrlInput.value = data.monitor_webhook_url || '';
        if (discordInput) discordInput.value = data.discord_webhook_url || '';
        if (superPublicCheckoutInput) superPublicCheckoutInput.value = data.super_admin_public_checkout_webhook_url || '';
        if (errorDiscordInput) errorDiscordInput.value = data.checkout_error_webhook_url || '';
        if (adminDiscordInput) adminDiscordInput.value = data.admin_discord_webhook_url || '';
        if (adminErrorDiscordInput) adminErrorDiscordInput.value = data.admin_error_discord_webhook_url || '';
        if (monitorDedupeWindowInput) monitorDedupeWindowInput.value = String(data.monitor_dedupe_window_seconds ?? 90);
        if (queuePassReservedCountInput) queuePassReservedCountInput.value = String(data.queue_pass_reserved_count ?? 2);
        if (adminBrandInput) adminBrandInput.value = data.admin_brand_label || '';

        const monitorSettings = data.monitor_groups || {};
        Object.entries(monitorInputs).forEach(([key, inputs]) => {
            const raw = monitorSettings[key] || '';
            const cfg = typeof raw === 'string' ? { webhook_url: raw, ping_mode: 'none', role_mention: '' } : (raw || {});
            if (inputs.webhook_url) inputs.webhook_url.value = cfg.webhook_url || '';
            if (inputs.ping_mode) inputs.ping_mode.value = cfg.ping_mode || 'none';
            if (inputs.role_mention) inputs.role_mention.value = cfg.role_mention || '';
        });
        const adminMonitorSettings = data.admin_monitor_groups || {};
        Object.entries(adminMonitorInputs).forEach(([key, inputs]) => {
            const raw = adminMonitorSettings[key] || '';
            const cfg = typeof raw === 'string' ? { webhook_url: raw, ping_mode: 'none', role_mention: '' } : (raw || {});
            if (inputs.webhook_url) inputs.webhook_url.value = cfg.webhook_url || '';
            if (inputs.ping_mode) inputs.ping_mode.value = cfg.ping_mode || 'none';
            if (inputs.role_mention) inputs.role_mention.value = cfg.role_mention || '';
        });

        if (createButton) createButton.style.display = data.can_create_inbound ? '' : 'none';
        if (createMonitorButton) createMonitorButton.style.display = data.can_create_inbound ? '' : 'none';
        if (superAdminField) superAdminField.style.display = data.is_super_admin ? '' : 'none';
        const superAdminPublicCheckoutField = document.getElementById('superAdminPublicCheckoutDiscordField');
        if (superAdminPublicCheckoutField) superAdminPublicCheckoutField.style.display = data.is_super_admin ? '' : 'none';
        const superAdminErrorField = document.getElementById('superAdminErrorDiscordField');
        if (superAdminErrorField) superAdminErrorField.style.display = data.is_super_admin ? '' : 'none';
        const adminSuccessField = document.getElementById('adminSuccessDiscordField');
        if (adminSuccessField) adminSuccessField.style.display = data.is_super_admin ? 'none' : '';
        const adminErrorField = document.getElementById('adminErrorDiscordField');
        if (adminErrorField) adminErrorField.style.display = data.is_super_admin ? 'none' : '';
        const adminBrandLabelField = document.getElementById('adminBrandLabelField');
        if (adminBrandLabelField) adminBrandLabelField.style.display = data.is_super_admin ? 'none' : '';
        if (superAdminMonitorGroups) superAdminMonitorGroups.style.display = data.is_super_admin ? '' : 'none';
        if (adminMonitorGroupsSection) adminMonitorGroupsSection.style.display = data.is_super_admin ? 'none' : '';
        const webhookLogsSection = document.getElementById('webhookLogsSection');
        if (webhookLogsSection) webhookLogsSection.style.display = data.is_super_admin ? '' : 'none';

        if (message) {
            message.textContent = data.inbound_webhook_url
                ? 'Webhook settings loaded.'
                : 'No shared website webhook created yet.';
        }
        if (data.is_super_admin) {
            await loadWebhookLogs();
        }
    } catch (err) {
        if (message) message.textContent = err.message;
    }
}

async function createWebsiteWebhook() {
    const urlInput = document.getElementById('websiteWebhookUrl');
    const message = document.getElementById('webhookSettingsMessage');
    try {
        if (message) message.textContent = 'Creating website webhook...';
        const data = await authJSON(API + '/admin/webhooks/incoming/create', { method: 'POST' });
        if (urlInput) urlInput.value = data.inbound_webhook_url || '';
        if (message) message.textContent = 'Webhook created. Paste this URL into your bot.';
    } catch (err) {
        if (message) message.textContent = err.message;
    }
}

async function createMonitorWebhook() {
    const urlInput = document.getElementById('monitorWebhookUrl');
    const message = document.getElementById('webhookSettingsMessage');
    try {
        if (message) message.textContent = 'Creating monitor webhook...';
        const data = await authJSON(API + '/admin/webhooks/monitor/create', { method: 'POST' });
        if (urlInput) urlInput.value = data.monitor_webhook_url || '';
        if (message) message.textContent = 'Monitor webhook created. Paste this URL into your monitor bot.';
    } catch (err) {
        if (message) message.textContent = err.message;
    }
}

async function saveWebhookSettings() {
    const discordInput = document.getElementById('discordRelayWebhookUrl');
    const superPublicCheckoutInput = document.getElementById('superAdminPublicCheckoutWebhookUrl');
    const adminDiscordInput = document.getElementById('adminDiscordRelayWebhookUrl');
    const errorDiscordInput = document.getElementById('checkoutErrorWebhookUrl');
    const adminErrorDiscordInput = document.getElementById('adminErrorDiscordRelayWebhookUrl');
    const adminBrandInput = document.getElementById('adminBrandLabel');
    const monitorDedupeWindowInput = document.getElementById('monitorDedupeWindowSeconds');
    const queuePassReservedCountInput = document.getElementById('queuePassReservedCount');
    const message = document.getElementById('webhookSettingsMessage');

    try {
        await authJSON(API + '/admin/webhooks/settings', {
            method: 'POST',
            body: JSON.stringify({
                discord_webhook_url: discordInput ? discordInput.value : '',
                super_admin_public_checkout_webhook_url: superPublicCheckoutInput ? superPublicCheckoutInput.value : '',
                checkout_error_webhook_url: errorDiscordInput ? errorDiscordInput.value : '',
                admin_discord_webhook_url: adminDiscordInput ? adminDiscordInput.value : '',
                admin_error_discord_webhook_url: adminErrorDiscordInput ? adminErrorDiscordInput.value : '',
                monitor_dedupe_window_seconds: monitorDedupeWindowInput ? Number(monitorDedupeWindowInput.value || 90) : 90,
                queue_pass_reserved_count: queuePassReservedCountInput ? Number(queuePassReservedCountInput.value || 0) : 2,
                admin_brand_label: adminBrandInput ? adminBrandInput.value : '',
                monitor_groups: {
                    pokemon: {
                        webhook_url: document.getElementById('monitorPokemon')?.value || '',
                        ping_mode: document.getElementById('monitorPokemonPingMode')?.value || 'none',
                        role_mention: document.getElementById('monitorPokemonRole')?.value || ''
                    },
                    onepiece: {
                        webhook_url: document.getElementById('monitorOnePiece')?.value || '',
                        ping_mode: document.getElementById('monitorOnePiecePingMode')?.value || 'none',
                        role_mention: document.getElementById('monitorOnePieceRole')?.value || ''
                    },
                    sports: {
                        webhook_url: document.getElementById('monitorSports')?.value || '',
                        ping_mode: document.getElementById('monitorSportsPingMode')?.value || 'none',
                        role_mention: document.getElementById('monitorSportsRole')?.value || ''
                    },
                    othertcg: {
                        webhook_url: document.getElementById('monitorOtherTcg')?.value || '',
                        ping_mode: document.getElementById('monitorOtherTcgPingMode')?.value || 'none',
                        role_mention: document.getElementById('monitorOtherTcgRole')?.value || ''
                    },
                    lowkey: {
                        webhook_url: document.getElementById('monitorLowkey')?.value || '',
                        ping_mode: document.getElementById('monitorLowkeyPingMode')?.value || 'none',
                        role_mention: document.getElementById('monitorLowkeyRole')?.value || ''
                    }
                },
                admin_monitor_groups: {
                    pokemon: {
                        webhook_url: document.getElementById('adminMonitorPokemon')?.value || '',
                        ping_mode: document.getElementById('adminMonitorPokemonPingMode')?.value || 'none',
                        role_mention: document.getElementById('adminMonitorPokemonRole')?.value || ''
                    },
                    onepiece: {
                        webhook_url: document.getElementById('adminMonitorOnePiece')?.value || '',
                        ping_mode: document.getElementById('adminMonitorOnePiecePingMode')?.value || 'none',
                        role_mention: document.getElementById('adminMonitorOnePieceRole')?.value || ''
                    },
                    sports: {
                        webhook_url: document.getElementById('adminMonitorSports')?.value || '',
                        ping_mode: document.getElementById('adminMonitorSportsPingMode')?.value || 'none',
                        role_mention: document.getElementById('adminMonitorSportsRole')?.value || ''
                    },
                    othertcg: {
                        webhook_url: document.getElementById('adminMonitorOtherTcg')?.value || '',
                        ping_mode: document.getElementById('adminMonitorOtherTcgPingMode')?.value || 'none',
                        role_mention: document.getElementById('adminMonitorOtherTcgRole')?.value || ''
                    },
                    lowkey: {
                        webhook_url: document.getElementById('adminMonitorLowkey')?.value || '',
                        ping_mode: document.getElementById('adminMonitorLowkeyPingMode')?.value || 'none',
                        role_mention: document.getElementById('adminMonitorLowkeyRole')?.value || ''
                    }
                }
            })
        });

        if (message) message.textContent = 'Webhook settings saved.';
    } catch (err) {
        if (message) message.textContent = err.message;
    }
}

async function loadUserSettings() {
    const input = document.getElementById('userDiscordHandle');
    const message = document.getElementById('userSettingsMessage');
    const connectedBox = document.getElementById('discordConnectedBox');
    const connectButton = document.getElementById('connectDiscordButton');
    const disconnectButton = document.getElementById('disconnectDiscordButton');
    if (!input && !connectedBox) return;

    try {
        const data = await authJSON(API + '/user/settings');
        if (input) input.value = data.discord_user_id || '';
        const display = data.discord_display_name || data.discord_username || data.discord_user_id || '';
        if (connectedBox) {
            connectedBox.innerHTML = data.discord_connected
                ? `<strong>Discord Connected</strong><br><span class="subtle-text">✓ ${escapeHTML(display)}</span>`
                : '<strong>Discord Not Connected</strong><br><span class="subtle-text">Connect Discord so checkout webhooks can ping you automatically.</span>';
        }
        if (connectButton) connectButton.style.display = data.discord_connected ? 'none' : 'inline-flex';
        if (disconnectButton) disconnectButton.style.display = data.discord_connected ? 'inline-flex' : 'none';
        if (message) message.textContent = data.discord_connected ? 'Discord is connected.' : '';
    } catch (err) {
        if (message) message.textContent = err.message;
    }
}

async function saveUserSettings() {
    const input = document.getElementById('userDiscordHandle');
    const message = document.getElementById('userSettingsMessage');
    if (!input) return;

    try {
        const data = await authJSON(API + '/user/settings', {
            method: 'POST',
            body: JSON.stringify({
                discord_user_id: input.value || ''
            })
        });

        input.value = data.discord_user_id || '';
        if (message) message.textContent = 'Discord user ID saved.';
        await loadUserSettings();
    } catch (err) {
        if (message) message.textContent = err.message;
    }
}

async function disconnectDiscord() {
    const message = document.getElementById('userSettingsMessage');
    try {
        await authJSON(API + '/auth/discord/disconnect', { method: 'POST' });
        if (message) message.textContent = 'Discord disconnected.';
        await refreshCurrentUserFromServer();
        await loadUserSettings();
    } catch (err) {
        if (message) message.textContent = err.message;
    }
}




async function clearMyTargetProductSelections() {
    if (!confirm("Clear all of your saved Target product selections and selected Target checkout lists? You will start again with 0 selected Target products.")) return;
    const button = document.getElementById("clearMyTargetProductSelections");
    const message = document.getElementById("targetCheckoutListSelectionMessage");
    if (button) button.disabled = true;
    try {
        await authJSON(API + "/product-preferences", {
            method: "PUT",
            body: JSON.stringify({ site: "target", selected_product_ids: [], preferences: [] })
        });
        await authJSON(API + "/target-checkout-lists/selections", {
            method: "POST",
            body: JSON.stringify({ selected_list_ids: [] })
        });
        if (message) message.textContent = "All Target product and checkout-list selections were cleared.";
        await loadTargetCheckoutListsForUser();
        await loadStoreProductsForSite("target");
    } catch (err) {
        if (message) message.textContent = err.message || "Could not clear Target selections.";
    } finally {
        if (button) button.disabled = false;
    }
}

const storeProductCache = {};
const storeSelectedProductIds = {};
const storeProductAutosaveTimers = {};
const storeProductAutosaveControllers = {};
const storeProductQuantities = {};
const storePrimaryProductIds = {};

function getStoreSelectionLimit(site) {
    if (site === "amazon") return 9999;
    // Target and Sam's Club are uncapped on the dashboard. Admin exports still batch selected SKUs into 29-SKU lists.
    return 9999;
}

function renderStoreProductCard(product, site) {
    const title = product.product_name || product.sku || 'Product';
    const sku = product.sku || '-';
    const price = product.default_max_price !== null && product.default_max_price !== undefined ? formatMoney(product.default_max_price) : 'No limit';
    const credits = formatCredits(product.credit_cost || 0);
    const link = product.product_url ? `<a href="${escapeHTML(product.product_url)}" target="_blank" rel="noopener">Open</a>` : '';
    const selectable = site === 'target' || site === 'samsclub' || site === 'amazon' || site === 'pokemon';
    const inputType = 'checkbox';
    const selected = !!product.selected;
    const amazonOptions = site === 'amazon' ? `
        <div class="amazon-product-options">
            <label class="amazon-quantity-field">Qty
                <input type="number" min="1" max="99" step="1" value="${Number(product.quantity || 1)}" data-amazon-quantity data-product-id="${escapeHTML(product.id)}" ${selected ? '' : 'disabled'} />
            </label>
            <label class="amazon-primary-field">
                <input type="radio" name="amazonPrimaryProduct" data-amazon-primary data-product-id="${escapeHTML(product.id)}" ${product.is_primary ? 'checked' : ''} ${selected ? '' : 'disabled'} />
                <span>Main item</span>
            </label>
        </div>` : '';
    const control = selectable
        ? `<label class="checkbox-inline store-product-select"><input type="${inputType}" name="${site}ProductSelection" data-store-product-select="${escapeHTML(site)}" data-product-id="${escapeHTML(product.id)}" ${selected ? 'checked' : ''} /><span>${selected ? 'Selected' : 'Select'}</span></label>${amazonOptions}`
        : '';

    return `
        <article class="store-product-card ${selectable ? 'store-product-card--clickable' : ''} ${selected ? 'store-product-card--selected' : ''}" data-store-product-card="${escapeHTML(site)}" data-product-id="${escapeHTML(product.id)}">
            ${product.image_url ? `<img src="${escapeHTML(product.image_url)}" alt="" />` : ''}
            <div>
                <strong>${escapeHTML(title)}</strong>
                <span>SKU: ${escapeHTML(sku)}</span>
                <span>${escapeHTML(price)} • ${escapeHTML(credits)}</span>
                ${link}
                ${control}
            </div>
        </article>
    `;
}

function updateStoreSelectionSummary(site) {
    const summary = document.getElementById(site + "SelectionSummary");
    const selected = storeSelectedProductIds[site] || new Set();
    const skuUnits = countSelectedStoreSkuUnits(site);
    if (summary) {
        summary.textContent = site === "target"
            ? `${skuUnits} Target SKU${skuUnits === 1 ? "" : "s"} selected`
            : site === "samsclub"
                ? `${skuUnits} Sam's Club SKU${skuUnits === 1 ? "" : "s"} selected`
                : site === "pokemon"
                    ? `${skuUnits} Pokémon Center item${skuUnits === 1 ? "" : "s"} selected`
                    : site === "amazon"
                        ? `${selected.size} Amazon item${selected.size === 1 ? "" : "s"} selected${storePrimaryProductIds.amazon ? " • 1 main item" : ""}`
                        : `${selected.size} selected`;
    }
}

function applyStoreProductSelection(site, input) {
    const panel = document.getElementById(site + "ProductsPanel");
    if (!panel || !input) return;

    const selected = storeSelectedProductIds[site] || new Set();
    const productId = String(input.dataset.productId || "");
    const limit = getStoreSelectionLimit(site);

    if (site === "amazon") {
        if (input.checked) selected.add(productId); else selected.delete(productId);
        const qty = panel.querySelector(`[data-amazon-quantity][data-product-id="${CSS.escape(productId)}"]`);
        const primary = panel.querySelector(`[data-amazon-primary][data-product-id="${CSS.escape(productId)}"]`);
        if (qty) qty.disabled = !input.checked;
        if (primary) primary.disabled = !input.checked;
        if (input.checked && !storePrimaryProductIds.amazon) {
            storePrimaryProductIds.amazon = productId;
            if (primary) primary.checked = true;
        }
        if (!input.checked && storePrimaryProductIds.amazon === productId) {
            const nextId = [...selected][0] || '';
            storePrimaryProductIds.amazon = nextId;
            panel.querySelectorAll('[data-amazon-primary]').forEach((radio) => {
                radio.checked = String(radio.dataset.productId || '') === nextId;
            });
        }
    } else {
        if (input.checked) {
            const product = (storeProductCache[site] || []).find((row) => String(row.id) === productId);
            const currentSkuUnits = countSelectedStoreSkuUnits(site);
            const addedSkuUnits = selected.has(productId) ? 0 : getProductSkuUnitCount(product);
            if (currentSkuUnits + addedSkuUnits > limit && !selected.has(productId)) {
                input.checked = false;
                alert(`You can select up to ${limit} ${site === "samsclub" ? "Sam\'s Club" : site === "pokemon" ? "Pokémon Center" : "Target"} SKUs.`);
                return;
            }
            selected.add(productId);
        } else {
            selected.delete(productId);
        }
    }

    storeSelectedProductIds[site] = selected;

    const card = input.closest("[data-store-product-card]");
    if (card) card.classList.toggle("store-product-card--selected", input.checked);
    const labelSpan = input.closest("label")?.querySelector("span");
    if (labelSpan) labelSpan.textContent = input.checked ? "Selected" : "Select";

    updateStoreSelectionSummary(site);
}

function getStoreSelectionUnitLabel(site) {
    if (site === "amazon") return "Amazon item";
    if (site === "samsclub") return "Sam's Club SKU";
    if (site === "pokemon") return "Pokémon Center item";
    return "Target SKU";
}

async function saveStoreProductSelections(site, options = {}) {
    const msg = document.getElementById(site + "ProductSelectionMessage");
    const selected = Array.from(storeSelectedProductIds[site] || new Set());

    if (storeProductAutosaveControllers[site]) {
        try { storeProductAutosaveControllers[site].abort(); } catch (_) {}
    }

    const controller = new AbortController();
    storeProductAutosaveControllers[site] = controller;
    if (msg) msg.innerHTML = `<span class="autosave-pill">Saving selections...</span>`;

    try {
        await authJSON(API + "/product-preferences", {
            method: "PUT",
            body: JSON.stringify({ site, selected_product_ids: selected, preferences: selected.map((productId) => ({ catalog_product_id: productId, selected: true, quantity: Number(storeProductQuantities[site]?.[productId] || 1), is_primary: site === "amazon" && String(storePrimaryProductIds.amazon || "") === String(productId) })) }),
            signal: controller.signal
        });
        if (storeProductAutosaveControllers[site] === controller) {
            const savedCount = (site === "target" || site === "samsclub" || site === "pokemon") ? countSelectedStoreSkuUnits(site) : selected.length;
            const unitLabel = getStoreSelectionUnitLabel(site);
            if (msg) msg.innerHTML = `<span class="autosave-pill">Saved automatically: ${savedCount} ${unitLabel}${savedCount === 1 ? "" : "s"} selected.</span>`;
            storeProductAutosaveControllers[site] = null;
            loadUserProductExportStatus(site).catch(() => {});
        }
    } catch (err) {
        if (err?.name === "AbortError") return;
        if (msg) msg.textContent = err.message || "Could not save selections. Please try clicking the checkbox again.";
    }
}

function scheduleStoreProductAutosave(site) {
    clearTimeout(storeProductAutosaveTimers[site]);
    const msg = document.getElementById(site + "ProductSelectionMessage");
    if (msg) msg.innerHTML = `<span class="autosave-pill">Selection changed. Saving automatically...</span>`;
    storeProductAutosaveTimers[site] = setTimeout(() => {
        saveStoreProductSelections(site).catch(() => {});
    }, 350);
}

function bindStoreProductSelectionControls(site) {
    const panel = document.getElementById(site + "ProductsPanel");
    if (!panel) return;

    panel.querySelectorAll("[data-store-product-select]").forEach((input) => {
        input.addEventListener("change", () => {
            applyStoreProductSelection(site, input);
            scheduleStoreProductAutosave(site);
        });
    });

    if (site === "amazon") {
        panel.querySelectorAll("[data-amazon-quantity]").forEach((input) => {
            input.addEventListener("change", () => {
                const productId = String(input.dataset.productId || "");
                const qty = Math.max(1, Math.min(99, Math.round(Number(input.value || 1))));
                input.value = String(qty);
                storeProductQuantities.amazon = storeProductQuantities.amazon || {};
                storeProductQuantities.amazon[productId] = qty;
                scheduleStoreProductAutosave(site);
            });
        });
        panel.querySelectorAll("[data-amazon-primary]").forEach((input) => {
            input.addEventListener("change", () => {
                if (!input.checked) return;
                const productId = String(input.dataset.productId || "");
                if (!(storeSelectedProductIds.amazon || new Set()).has(productId)) return;
                storePrimaryProductIds.amazon = productId;
                updateStoreSelectionSummary(site);
                scheduleStoreProductAutosave(site);
            });
        });
    }

    panel.querySelectorAll("[data-store-product-card]").forEach((card) => {
        if (card.dataset.cardClickBound) return;
        card.dataset.cardClickBound = "1";
        card.addEventListener("click", (event) => {
            if (event.target.closest("a, button, input, label, select, textarea")) return;
            const input = card.querySelector("[data-store-product-select]");
            if (!input) return;
            input.checked = !input.checked;
            applyStoreProductSelection(site, input);
            scheduleStoreProductAutosave(site);
        });
    });
}


const PRODUCT_CATEGORY_ORDER = [
    "pokemon",
    "onepiece",
    "electronics",
    "needoh",
    "sports",
    "othertcg",
    "lowkey",
    "other"
];

const PRODUCT_CATEGORY_LABELS = {
    pokemon: "Pokémon",
    onepiece: "One Piece",
    electronics: "Electronics",
    needoh: "Needoh",
    sports: "Sports Cards",
    othertcg: "Other TCG",
    lowkey: "Other Lowkey Flips",
    other: "Other"
};

function normalizeProductCategory(value = "") {
    const raw = String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (["pokemon", "pokémon", "poke", "pkmn"].includes(raw)) return "pokemon";
    if (["onepiece", "onepiecetcg", "op"].includes(raw)) return "onepiece";
    if (["electronics", "electronic", "tech"].includes(raw)) return "electronics";
    if (["needoh", "neeDoh".toLowerCase()].includes(raw)) return "needoh";
    if (["sports", "sportscards", "sportsCard".toLowerCase(), "card"].includes(raw)) return "sports";
    if (["othertcg", "othercards", "tcg", "tradingcards"].includes(raw)) return "othertcg";
    if (["lowkey", "otherlowkey", "flips", "otherlowkeyflips"].includes(raw)) return "lowkey";
    return raw || "other";
}

function inferProductCategory(product = {}) {
    const metadata = product.metadata || {};
    const direct = metadata.category || metadata.product_type || metadata.type || product.category || product.product_type;
    const normalizedDirect = normalizeProductCategory(direct);
    if (normalizedDirect && normalizedDirect !== "other") return normalizedDirect;

    const text = `${product.product_name || ""} ${product.brand || ""} ${product.sku || ""}`.toLowerCase();

    if (text.includes("pokémon") || text.includes("pokemon") || text.includes("scarlet") || text.includes("violet") || text.includes("prismatic") || text.includes("mega evolution") || text.includes("etb") || text.includes("elite trainer")) return "pokemon";
    if (text.includes("one piece")) return "onepiece";
    if (text.includes("needoh") || text.includes("nee doh") || text.includes("nice cube") || text.includes("teenie")) return "needoh";
    if (text.includes("panini") || text.includes("topps") || text.includes("chrome") || text.includes("nba") || text.includes("nfl") || text.includes("football") || text.includes("basketball") || text.includes("baseball")) return "sports";
    if (text.includes("camera") || text.includes("canon") || text.includes("sony") || text.includes("nintendo") || text.includes("xbox") || text.includes("playstation") || text.includes("apple") || text.includes("ipad") || text.includes("console")) return "electronics";
    if (text.includes("trading card") || text.includes("booster") || text.includes("deck") || text.includes("tcg")) return "othertcg";
    return "lowkey";
}

function getProductCategoryRank(product = {}) {
    const category = inferProductCategory(product);
    const index = PRODUCT_CATEGORY_ORDER.indexOf(category);
    return index === -1 ? PRODUCT_CATEGORY_ORDER.length : index;
}

function sortStoreProducts(products = []) {
    return [...products].sort((a, b) => {
        const ca = getProductCategoryRank(a);
        const cb = getProductCategoryRank(b);
        if (ca !== cb) return ca - cb;
        const selectedDiff = Number(!!b.selected) - Number(!!a.selected);
        if (selectedDiff) return selectedDiff;
        return String(a.product_name || a.sku || "").localeCompare(String(b.product_name || b.sku || ""));
    });
}

function filterStoreProducts(site, products = []) {
    const search = String(document.getElementById(site + "ProductSearch")?.value || "").trim().toLowerCase();
    if (!search) return products;
    return products.filter((product) => {
        const haystack = [
            product.product_name,
            product.sku,
            product.brand,
            inferProductCategory(product),
            PRODUCT_CATEGORY_LABELS[inferProductCategory(product)]
        ].join(" ").toLowerCase();
        return haystack.includes(search);
    });
}

function renderStoreProductGroups(site, products = []) {
    const sorted = sortStoreProducts(filterStoreProducts(site, products));
    if (!sorted.length) {
        return '<div class="empty-card"><p>No products match your search.</p></div>';
    }

    const groups = new Map();
    sorted.forEach((product) => {
        const category = inferProductCategory(product);
        if (!groups.has(category)) groups.set(category, []);
        groups.get(category).push(product);
    });

    return PRODUCT_CATEGORY_ORDER.concat([...groups.keys()].filter((key) => !PRODUCT_CATEGORY_ORDER.includes(key))).map((category) => {
        const items = groups.get(category) || [];
        if (!items.length) return "";
        return `
            <section class="store-product-category">
                <div class="store-product-category-header">
                    <h3>${escapeHTML(PRODUCT_CATEGORY_LABELS[category] || category)}</h3>
                    <span class="badge">${items.length}</span>
                </div>
                <div class="store-product-grid">
                    ${items.map((product) => renderStoreProductCard(product, site)).join('')}
                </div>
            </section>
        `;
    }).join("");
}

function bindStoreProductSearch(site) {
    const input = document.getElementById(site + "ProductSearch");
    const grid = document.getElementById(site + "ProductGridWrap");
    if (!input || !grid || input.dataset.bound) return;
    input.dataset.bound = "1";
    input.addEventListener("input", () => {
        grid.innerHTML = renderStoreProductGroups(site, storeProductCache[site] || []);
        bindStoreProductSelectionControls(site);
        updateStoreSelectionSummary(site);
    });
}




function renderUserProductExportStatus(site, status = null, errorMessage = '') {
    const banner = document.getElementById(site + "UserProductExportStatus");
    if (!banner) return;
    const label = site === "samsclub" ? "Sam's Club" : site === "pokemon" ? "Pokémon Center" : site === "amazon" ? "Amazon" : site === "target" ? "Target" : "store";
    banner.className = "export-sync-banner export-sync-banner--neutral";

    if (errorMessage) {
        banner.textContent = errorMessage;
        return;
    }
    if (!status || Number(status.selection_count || 0) === 0) {
        banner.textContent = `No ${label} product selections are waiting to be copied yet.`;
        return;
    }
    if (status.changed_since_export) {
        banner.className = "export-sync-banner export-sync-banner--pending";
        banner.textContent = `🔴 Your ${label} product list has new changes. Your admin has not marked the updated list as copied yet.`;
    } else {
        banner.className = "export-sync-banner export-sync-banner--synced";
        banner.textContent = `🟢 Your ${label} product list is updated. Your admin has marked your latest selections as copied.`;
    }
}

async function loadUserProductExportStatus(site) {
    const banner = document.getElementById(site + "UserProductExportStatus");
    if (!banner) return;
    renderUserProductExportStatus(site, null);
    try {
        const data = await authJSON(API + "/product-selections/export-status?site=" + encodeURIComponent(site));
        renderUserProductExportStatus(site, data);
    } catch (err) {
        renderUserProductExportStatus(site, null, err.message || "Could not load product list update status.");
    }
}

async function loadTargetRecommendedLists() {
    const panel = document.getElementById("targetRecommendedListsPanel");
    if (!panel) return;

    panel.innerHTML = '<div class="subtle-text">Loading running lists...</div>';

    try {
        const data = await authJSON(API + "/target-recommended-lists");
        const lists = Array.isArray(data.lists) ? data.lists : [];

        if (!lists.length) {
            panel.innerHTML = '<div class="empty-card"><p>No super admin/admin Target running lists are posted yet.</p></div>';
            return;
        }

        panel.innerHTML = lists.map((list) => `
            <article class="recommended-list-card">
                <div class="recommended-list-card__header">
                    <div>
                        <h3>${escapeHTML(list.title || "Running List")}</h3>
                        <p class="subtle-text">${escapeHTML(list.subtitle || "")} • ${(list.product_ids || []).length} SKU${(list.product_ids || []).length === 1 ? "" : "s"}</p>
                    </div>
                    <button class="btn btn-primary" type="button" data-apply-recommended-target-list="${escapeHTML((list.product_ids || []).join(","))}">Apply List</button>
                </div>
                <div class="target-checkout-sku-scroll">
                    <table class="mini-table">
                        <thead><tr><th>SKU</th><th>Product</th><th>Price</th></tr></thead>
                        <tbody>
                            ${(list.products || []).map((row) => {
                                const product = row.product || {};
                                const price = row.max_price ?? product.default_max_price;
                                return `<tr><td>${escapeHTML(product.sku || "-")}</td><td>${escapeHTML(product.product_name || product.sku || "-")}</td><td>${price === null || price === undefined ? '<span class="subtle-text">No limit</span>' : escapeHTML(formatMoney(price))}</td></tr>`;
                            }).join("")}
                        </tbody>
                    </table>
                </div>
            </article>
        `).join("");

        panel.querySelectorAll("[data-apply-recommended-target-list]").forEach((button) => {
            button.addEventListener("click", () => {
                const ids = String(button.dataset.applyRecommendedTargetList || "").split(",").filter(Boolean);
                applyRecommendedTargetProductIds(ids);
            });
        });
    } catch (err) {
        panel.innerHTML = `<div class="empty-card"><p>${escapeHTML(err.message || "Could not load running lists.")}</p></div>`;
    }
}

function applyRecommendedTargetProductIds(productIds = []) {
    const site = "target";
    const available = new Set((storeProductCache[site] || []).map((product) => String(product.id)));
    const selected = storeSelectedProductIds[site] || new Set();

    let added = 0;
    for (const id of productIds.map(String)) {
        if (!available.has(id) || selected.has(id)) continue;
        const product = (storeProductCache[site] || []).find((row) => String(row.id) === String(id));
        selected.add(id);
        added += 1;
    }

    storeSelectedProductIds[site] = selected;

    document.querySelectorAll(`#${site}ProductsPanel [data-store-product-select]`).forEach((input) => {
        const isSelected = selected.has(String(input.dataset.productId || ""));
        input.checked = isSelected;
        const card = input.closest("[data-store-product-card]");
        if (card) card.classList.toggle("store-product-card--selected", isSelected);
        const labelSpan = input.closest("label")?.querySelector("span");
        if (labelSpan) labelSpan.textContent = isSelected ? "Selected" : "Select";
    });

    updateStoreSelectionSummary(site);
    const msg = document.getElementById("targetProductSelectionMessage");
    if (msg) {
        msg.textContent = added
            ? `Applied ${added} product${added === 1 ? "" : "s"} from that list. Saving automatically...`
            : "No products were added. They may already be selected.";
    }
    if (added) scheduleStoreProductAutosave(site);
}


async function loadStoreProductsForSite(site) {
    const panel = document.getElementById(site + "ProductsPanel");
    if (!panel) return;

    panel.innerHTML = '<div class="subtle-text">Loading products...</div>';

    try {
        const qs = new URLSearchParams({ site });
        const data = await authJSON(API + '/product-catalog?' + qs.toString());
        const products = dedupeMultiSkuProducts(migrateLegacyMultiSkuSelections(site, Array.isArray(data.products) ? data.products : []));
        storeProductCache[site] = products;
        storeSelectedProductIds[site] = new Set(products.filter((product) => !!product.selected).map((product) => String(product.id)));
        storeProductQuantities[site] = Object.fromEntries(products.map((product) => [String(product.id), Number(product.quantity || 1)]));
        if (site === "amazon") storePrimaryProductIds.amazon = String(products.find((product) => product.selected && product.is_primary)?.id || products.find((product) => product.selected)?.id || "");

        if (!products.length) {
            panel.innerHTML = '<div class="empty-card"><p>No products are currently listed for this store.</p></div>';
            return;
        }

        const selectable = site === 'target' || site === 'samsclub' || site === 'amazon' || site === 'pokemon';
        const limitText = site === 'target'
            ? 'Select all Target SKUs you want us to run.'
            : site === 'samsclub'
                ? "Select the Sam's Club SKUs you want us to run."
                : site === 'pokemon'
                    ? 'Select the Pokémon Center items you want us to run.'
                    : site === 'amazon'
                        ? 'Choose as many Amazon products as you want, set a quantity for each, and choose exactly one Main Item.'
                        : '';

        panel.innerHTML = `
            <div class="store-product-summary-row">
                <div>
                    <div class="store-product-summary">${products.length} product${products.length === 1 ? '' : 's'} available</div>
                    ${selectable ? `<div class="subtle-text" id="${site}SelectionSummary"></div>` : ''}
                </div>
            </div>
            <div class="toolbar-row store-product-search-row">
                <input id="${site}ProductSearch" class="input" type="search" placeholder="Search ${site} products by name, SKU, brand, or category" />
            </div>
            ${site === 'target' ? `<div id="targetUserProductExportStatus" class="export-sync-banner export-sync-banner--neutral">Loading product list update status...</div><section class="recommended-lists-section"><div class="panel-header panel-header--compact"><div><h3>Current Running Lists</h3><p class="subtle-text">Apply The Shore Shack list or your admin’s list.</p></div></div><div id="targetRecommendedListsPanel" class="recommended-list-grid"></div></section>` : ''}
            ${selectable ? `<div class="banner banner-soft"><strong>${escapeHTML(limitText)}</strong><p class="subtle-text">${site === "amazon" ? "Your Main Item uses the fastest checkout lane and has the best chance of success. The regular selected items run together as a slower backup checkout. The Main Item is also included in the regular multi-item export." : "You can pick your own products even if they are not currently recommended. Exports will still be split into 29-SKU batches for the bot."}</p><div id="${site}ProductSelectionMessage" class="subtle-text"></div></div>` : ''}
            <div class="store-product-scroll">
                <div id="${site}ProductGridWrap">
                    ${renderStoreProductGroups(site, products)}
                </div>
            </div>
        `;
        updateStoreSelectionSummary(site);
        bindStoreProductSearch(site);
        bindStoreProductSelectionControls(site);
        if (site === 'target') {
            try { await loadUserProductExportStatus(site); } catch (_) { }
            try { await loadTargetRecommendedLists(); } catch (_) { }
        }
    } catch (err) {
        panel.innerHTML = `<div class="empty-card"><p>${escapeHTML(err.message || 'Could not load products.')}</p></div>`;
    }
}

async function loadStoreProductPanels() {
    await Promise.all(['target', 'samsclub', 'walmart', 'amazon', 'general', 'crunchyroll', 'pokemon'].map(loadStoreProductsForSite));
}


function formatTargetCheckoutSkuList(items = []) {
    return (Array.isArray(items) ? items : []).map((item) => {
        const sku = String(item.sku || "").trim();
        const name = String(item.name || "").trim();
        const price = item.price === null || item.price === undefined ? "" : String(item.price);
        return `${sku};${name};${price}`;
    }).join("\n");
}

function parseTargetCheckoutListLineCount(value = "") {
    return String(value || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).length;
}

function renderTargetCheckoutListCard(list, options = {}) {
    const items = Array.isArray(list.items) ? list.items : [];
    const checked = options.selected ? "checked" : "";
    const selectable = options.selectable !== false;
    const controls = selectable
        ? `<label class="checkbox-inline"><input type="checkbox" data-target-checkout-list-select="${escapeHTML(list.id)}" ${checked} /><span>${options.selected ? "Selected" : "Select this list"}</span></label>`
        : "";
    const stellarLines = items.map((item) => {
        const price = item.price === null || item.price === undefined || item.price === "" ? "" : Number(item.price).toFixed(2);
        return `${item.sku || ""};${item.name || item.sku || ""};${price}`;
    }).join("\n");

    return `
        <article class="target-checkout-list-card ${options.selected ? "target-checkout-list-card--selected" : ""}" ${selectable ? `data-target-checkout-list-card="${escapeHTML(list.id)}" data-target-checkout-list-item-count="${items.length}" role="button" tabindex="0" aria-pressed="${options.selected ? "true" : "false"}` : ""}>
            <div class="target-checkout-list-card__header">
                <div>
                    <h3>${escapeHTML(list.title || "Untitled List")}</h3>
                    <p class="subtle-text">${items.length} SKU${items.length === 1 ? "" : "s"}</p>
                </div>
                ${controls}
            </div>
            <textarea class="input target-checkout-stellar-list" rows="${Math.min(12, Math.max(4, items.length + 1))}" readonly>${escapeHTML(stellarLines)}</textarea>
        </article>
    `;
}

async function saveTargetCheckoutListSelectionsFromPage() {
    const message = document.getElementById("targetCheckoutListSelectionMessage");
    const selectedIds = Array.from(document.querySelectorAll("[data-target-checkout-list-select]:checked"))
        .map((input) => input.dataset.targetCheckoutListSelect)
        .filter(Boolean);
    if (message) message.textContent = "Saving list selection and updating your Target products...";
    const data = await authJSON(API + "/target-checkout-lists/selections", {
        method: "POST",
        body: JSON.stringify({ selected_list_ids: selectedIds })
    });
    if (message) {
        const added = Number(data.products_added || 0);
        const removed = Number(data.products_removed || 0);
        const missing = Array.isArray(data.missing_skus) ? data.missing_skus.length : 0;
        message.textContent = `Saved automatically. ${Number(data.products_selected_from_lists || 0)} Target product${Number(data.products_selected_from_lists || 0) === 1 ? "" : "s"} supplied by selected lists.${added ? ` Added ${added}.` : ""}${removed ? ` Removed ${removed}.` : ""}${missing ? ` ${missing} SKU${missing === 1 ? " is" : "s are"} not yet in the catalog.` : ""}`;
    }
    await loadStoreProductsForSite("target");
    return data;
}

async function loadTargetCheckoutListsForUser() {
    const panel = document.getElementById("targetCheckoutListsUserPanel");
    if (!panel) return;

    const message = document.getElementById("targetCheckoutListSelectionMessage");
    panel.innerHTML = '<div class="subtle-text">Loading checkout lists...</div>';

    try {
        const data = await authJSON(API + "/target-checkout-lists");
        const lists = Array.isArray(data.lists) ? data.lists : [];
        const selected = new Set(Array.isArray(data.selected_list_ids) ? data.selected_list_ids.map(String) : []);

        if (!lists.length) {
            panel.innerHTML = '<div class="empty-card"><p>No active Target checkout lists have been posted yet.</p></div>';
            return;
        }

        panel.innerHTML = lists.map((list) => renderTargetCheckoutListCard(list, {
            selected: selected.has(String(list.id)),
            selectable: true
        })).join("");

        const setTargetListCardState = (input) => {
            const card = input.closest(".target-checkout-list-card");
            const label = input.closest("label")?.querySelector("span");
            if (card) {
                card.classList.toggle("target-checkout-list-card--selected", input.checked);
                card.setAttribute("aria-pressed", input.checked ? "true" : "false");
            }
            if (label) label.textContent = input.checked ? "Selected" : "Select this list";
        };

        const persistTargetListSelection = async (input) => {
            const isUnselecting = !input.checked;
            const card = input.closest(".target-checkout-list-card");
            const listTitle = card?.querySelector("h3")?.textContent?.trim() || "this checkout list";
            const itemCount = Number(card?.dataset.targetCheckoutListItemCount || 0);

            if (isUnselecting) {
                const confirmed = confirm(
                    `Unselect ${listTitle}?\n\nThis will remove all ${itemCount || ""} product${itemCount === 1 ? "" : "s"} from this list from your Target selections. You may need to reselect individual products you still want.`
                );
                if (!confirmed) {
                    input.checked = true;
                    setTargetListCardState(input);
                    return;
                }
            }

            setTargetListCardState(input);
            panel.querySelectorAll("[data-target-checkout-list-select]").forEach((box) => { box.disabled = true; });
            try {
                const result = await saveTargetCheckoutListSelectionsFromPage();
                if (isUnselecting && message) {
                    const removed = Number(result.products_removed || 0);
                    message.textContent = `${listTitle} was unselected. ${removed} product${removed === 1 ? " was" : "s were"} removed from your Target selections. Reselect any individual products you still want to run.`;
                }
            } catch (err) {
                input.checked = !input.checked;
                setTargetListCardState(input);
                if (message) message.textContent = err.message || "Could not save selected lists.";
            } finally {
                panel.querySelectorAll("[data-target-checkout-list-select]").forEach((box) => { box.disabled = false; });
            }
        };

        panel.querySelectorAll("[data-target-checkout-list-select]").forEach((input) => {
            input.addEventListener("change", () => persistTargetListSelection(input));
        });

        panel.querySelectorAll("[data-target-checkout-list-card]").forEach((card) => {
            const input = card.querySelector("[data-target-checkout-list-select]");
            if (!input) return;

            card.addEventListener("click", (event) => {
                if (input.disabled) return;
                if (event.target.closest("input, label, textarea, button, a, select")) return;
                input.checked = !input.checked;
                input.dispatchEvent(new Event("change", { bubbles: true }));
            });

            card.addEventListener("keydown", (event) => {
                if (input.disabled || (event.key !== "Enter" && event.key !== " ")) return;
                if (event.target.closest("textarea, input, button, a, select")) return;
                event.preventDefault();
                input.checked = !input.checked;
                input.dispatchEvent(new Event("change", { bubbles: true }));
            });
        });
    } catch (err) {
        panel.innerHTML = `<div class="empty-card"><p>${escapeHTML(err.message || "Could not load Target checkout lists.")}</p></div>`;
    }
}

function clearTargetCheckoutListAdminForm() {
    const id = document.getElementById("targetCheckoutListId");
    const title = document.getElementById("targetCheckoutListTitle");
    const skuList = document.getElementById("targetCheckoutSkuList");
    if (id) id.value = "";
    if (title) title.value = "";
    if (skuList) skuList.value = "";
}

async function loadTargetCheckoutListsAdmin() {
    const listEl = document.getElementById("targetCheckoutListsAdminList");
    if (!listEl) return;

    listEl.innerHTML = '<div class="subtle-text">Loading Target checkout lists...</div>';

    try {
        const data = await authJSON(API + "/admin/target-checkout-lists");
        const lists = Array.isArray(data.lists) ? data.lists : [];

        if (!lists.length) {
            listEl.innerHTML = '<div class="empty-card"><p>No Target checkout lists have been created yet.</p></div>';
            return;
        }

        listEl.innerHTML = lists.map((list) => `
            <section class="target-checkout-admin-list" data-target-checkout-list="${escapeHTML(list.id)}">
                <div class="target-checkout-list-card__header">
                    <div>
                        <h3>${escapeHTML(list.title || "Untitled List")}</h3>
                        <p class="subtle-text">${Array.isArray(list.items) ? list.items.length : 0} SKU${Array.isArray(list.items) && list.items.length === 1 ? "" : "s"} • Updated ${escapeHTML(formatDateTime(list.updated_at))}</p>
                    </div>
                    <div class="panel-actions">
                        <button class="btn" type="button" data-edit-target-checkout-list="${escapeHTML(list.id)}">Edit</button>
                        <button class="btn btn-danger" type="button" data-delete-target-checkout-list="${escapeHTML(list.id)}">Delete</button>
                    </div>
                </div>
                <pre class="sku-list-preview">${escapeHTML(formatTargetCheckoutSkuList(list.items))}</pre>
            </section>
        `).join("");

        listEl.querySelectorAll("[data-edit-target-checkout-list]").forEach((button) => {
            button.addEventListener("click", () => {
                const list = lists.find((entry) => String(entry.id) === String(button.dataset.editTargetCheckoutList));
                if (!list) return;
                document.getElementById("targetCheckoutListId").value = list.id;
                document.getElementById("targetCheckoutListTitle").value = list.title || "";
                document.getElementById("targetCheckoutSkuList").value = formatTargetCheckoutSkuList(list.items);
                document.getElementById("targetCheckoutListTitle").scrollIntoView({ behavior: "smooth", block: "center" });
            });
        });

        listEl.querySelectorAll("[data-delete-target-checkout-list]").forEach((button) => {
            button.addEventListener("click", async () => {
                if (!confirm("Delete this Target checkout list?")) return;
                try {
                    await authJSON(API + "/admin/target-checkout-lists/" + encodeURIComponent(button.dataset.deleteTargetCheckoutList), {
                        method: "DELETE"
                    });
                    await loadTargetCheckoutListsAdmin();
                } catch (err) {
                    const msg = document.getElementById("targetCheckoutListMessage");
                    if (msg) msg.textContent = err.message || "Could not delete list.";
                }
            });
        });
    } catch (err) {
        listEl.innerHTML = `<div class="empty-card"><p>${escapeHTML(err.message || "Could not load Target checkout lists.")}</p></div>`;
    }
}

function initTargetCheckoutListAdmin() {
    const form = document.getElementById("targetCheckoutListForm");
    if (!form || form.dataset.bound) return;

    const message = document.getElementById("targetCheckoutListMessage");
    const clearButton = document.getElementById("clearTargetCheckoutListForm");

    form.dataset.bound = "1";
    form.addEventListener("submit", async (event) => {
        event.preventDefault();

        const id = document.getElementById("targetCheckoutListId").value.trim();
        const title = document.getElementById("targetCheckoutListTitle").value.trim();
        const skuList = document.getElementById("targetCheckoutSkuList").value.trim();
        const count = parseTargetCheckoutListLineCount(skuList);

        if (!title) {
            if (message) message.textContent = "List title is required.";
            return;
        }
        if (!count) {
            if (message) message.textContent = "Add at least one SKU line.";
            return;
        }
        const submit = form.querySelector('button[type="submit"]');
        if (submit) submit.disabled = true;
        if (message) message.textContent = "Saving Target checkout list...";

        try {
            const data = await authJSON(API + "/admin/target-checkout-lists", {
                method: "POST",
                body: JSON.stringify({ id: id || undefined, title, sku_list: skuList })
            });
            const missing = Array.isArray(data.missing_skus) ? data.missing_skus : [];
            const sync = data.user_sync || {};
            const removedSkus = Array.isArray(sync.removed_skus) ? sync.removed_skus : [];
            const addedSkus = Array.isArray(sync.added_skus) ? sync.added_skus : [];
            const affectedUsers = Number(sync.affected_users || 0);
            const removedPreferences = Number(sync.product_preferences_removed || 0);
            const addedPreferences = Number(sync.product_preferences_added || 0);
            if (message) {
                const parts = ["Target checkout list saved."];
                if (removedSkus.length) {
                    parts.push(`Removed ${removedSkus.length} SKU${removedSkus.length === 1 ? "" : "s"} from users who currently have this checkout list selected (${removedPreferences} saved product selection${removedPreferences === 1 ? "" : "s"} removed).`);
                }
                if (addedSkus.length) {
                    parts.push(`Added ${addedSkus.length} new SKU${addedSkus.length === 1 ? "" : "s"} to users who currently have this checkout list selected (${addedPreferences} new saved product selection${addedPreferences === 1 ? "" : "s"} added).`);
                }
                if ((removedSkus.length || addedSkus.length) && affectedUsers) {
                    parts.push(`${affectedUsers} user${affectedUsers === 1 ? "" : "s"} had product selections updated.`);
                }
                if (missing.length) {
                    parts.push(`Added missing SKU${missing.length === 1 ? "" : "s"} to catalog as placeholder${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}. Go to Countdowns + Catalog, search the SKU, then fill product name/credits if needed.`);
                }
                message.textContent = parts.join(" ");
            }
            clearTargetCheckoutListAdminForm();
            await loadTargetCheckoutListsAdmin();
        } catch (err) {
            if (message) message.textContent = err.message || "Could not save checkout list.";
        } finally {
            if (submit) submit.disabled = false;
        }
    });

    if (clearButton) {
        clearButton.addEventListener("click", clearTargetCheckoutListAdminForm);
    }

    loadTargetCheckoutListsAdmin();
}


function initUserDashboardNavigation() {
    const buttons = Array.from(document.querySelectorAll('[data-user-nav]'));
    const panes = Array.from(document.querySelectorAll('[data-user-pane]'));
    if (!buttons.length || !panes.length) return;

    const activate = (key) => {
        const targetKey = panes.some((pane) => pane.dataset.userPane === key) ? key : buttons[0]?.dataset.userNav;
        buttons.forEach((button) => {
            button.classList.toggle('is-active', button.dataset.userNav === targetKey);
        });
        panes.forEach((pane) => {
            pane.classList.toggle('is-active', pane.dataset.userPane === targetKey);
        });
        try { localStorage.setItem("dashboardActiveTab", targetKey); } catch (_) { }
    };

    buttons.forEach((button) => {
        button.addEventListener('click', () => activate(button.dataset.userNav));
    });

    let preferredTab = null;
    try { preferredTab = localStorage.getItem("dashboardActiveTab"); } catch (_) { }
    const activeButton =
        (preferredTab && buttons.find((button) => button.dataset.userNav === preferredTab)) ||
        buttons.find((button) => button.classList.contains('is-active')) ||
        buttons[0];

    if (activeButton) {
        activate(activeButton.dataset.userNav);
    }
}

async function loadUserActivity() {
    const summary = document.getElementById('userHistorySummary');
    const ordersBody = document.getElementById('userHistoryOrdersBody');
    const txBody = document.getElementById('userHistoryTransactionsBody');
    if (!summary || !ordersBody || !txBody) return;
    try {
        const data = await authJSON(API + '/user/activity');
        const balance = Number(data.balance || 0);
        const creditStatus = data.credit_limit_exempt
            ? ' • Super admin credit exemption; stores never auto-pause'
            : data.needs_removal
            ? ` • Stores auto-paused — buy ${Number(data.credits_needed_for_reactivation || 0)} credits to reach 0; only credit-paused stores restore automatically`
            : data.is_negative_allowance
                ? ' • Active negative-credit allowance; stores pause below -15'
                : '';
        summary.textContent = `Current balance: ${balance} credits • Lifetime granted: ${Number(data.lifetime_credits_granted || 0)} • Lifetime spent: ${Number(data.lifetime_credits_spent || 0)}${creditStatus}`;
        const orders = Array.isArray(data.orders) ? data.orders : [];
        const statusLabel = (value) => {
            const raw = String(value || '').trim().toLowerCase();
            const labels = {
                success: 'Checkout received', waiting_confirmation: 'Waiting for confirmation', pending_email_verification: 'Waiting for confirmation',
                confirmed: 'Confirmed', processing: 'Processing', shipped: 'Shipped', delivered: 'Delivered', canceled: 'Canceled', refunded: 'Refunded',
                insufficient_credits: 'Insufficient credits', paid: 'Paid'
            };
            return labels[raw] || (raw ? raw.replace(/_/g, ' ') : 'Recorded');
        };
        const statusClass = (value) => {
            const raw = String(value || '').toLowerCase();
            if (raw.includes('cancel') || raw.includes('refund') || raw.includes('insufficient')) return 'is-danger';
            if (raw.includes('deliver')) return 'is-success';
            if (raw.includes('ship')) return 'is-shipped';
            if (raw.includes('confirm') || raw.includes('processing') || raw === 'success') return 'is-info';
            if (raw.includes('waiting') || raw.includes('pending')) return 'is-waiting';
            return '';
        };
        ordersBody.innerHTML = orders.length ? orders.map((order) => {
            const productName = order.product_name || order.sku || 'Checkout';
            const checkoutEmail = order.checkout_email || '';
            const image = order.image_url || '';
            const productUrl = order.product_url || '';
            const orderNumber = order.external_order_id || '-';
            const imageHtml = image
                ? `${productUrl ? `<a href="${escapeHTML(productUrl)}" target="_blank" rel="noopener">` : ''}<img class="history-order-image" src="${escapeHTML(image)}" alt="${escapeHTML(productName)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.closest('.history-order-media').classList.add('image-failed');this.remove();">${productUrl ? '</a>' : ''}`
                : '<div class="history-order-image-placeholder">No image</div>';
            return `
              <article class="history-order-item">
                <div class="history-order-media">${imageHtml}</div>
                <div class="history-order-main">
                  <div class="history-order-topline">
                    <span class="history-order-store">${escapeHTML(String(order.site || 'store').toUpperCase())}</span>
                    <span class="history-status ${statusClass(order.status)}">${escapeHTML(statusLabel(order.status))}</span>
                  </div>
                  <h4>${escapeHTML(productName)}</h4>
                  <div class="history-order-meta">
                    <div><span>Checkout email</span><strong>${escapeHTML(checkoutEmail || 'Not captured in original webhook')}</strong></div>
                    <div><span>Order / checkout ID</span><strong>${escapeHTML(orderNumber)}</strong></div>
                    <div><span>Date</span><strong>${escapeHTML(formatDateTime(order.created_at))}</strong></div>
                    <div><span>Credits</span><strong>${escapeHTML(String(order.credits_charged || 0))}</strong></div>
                  </div>
                </div>
              </article>`;
        }).join('') : '<div class="history-empty">No purchases yet.</div>';
        const txs = Array.isArray(data.transactions) ? data.transactions : [];
        txBody.innerHTML = txs.length ? txs.map((tx) => `
            <tr><td>${escapeHTML(formatDateTime(tx.created_at))}</td><td>${escapeHTML(String((tx.delta || 0) > 0 ? '+' : '') + String(tx.delta || 0))}</td><td>${escapeHTML(tx.reason || '-')}</td><td>${escapeHTML(tx.note || '-')}</td></tr>
        `).join('') : '<tr><td colspan="4">No credit transactions yet.</td></tr>';
    } catch (err) {
        summary.textContent = err.message;
        ordersBody.innerHTML = '<div class="history-empty">Could not load orders.</div>';
        txBody.innerHTML = '<tr><td colspan="4">Could not load credit transactions.</td></tr>';
    }
}

let selectedCreditReceiptUserId = '';

async function loadUserCreditReceipt(userId) {
    const summary = document.getElementById('creditReceiptSummary');
    const txBody = document.getElementById('creditTransactionsTableBody');
    const ordersBody = document.getElementById('userOrdersTableBody');
    if (!summary || !txBody || !ordersBody) return;
    selectedCreditReceiptUserId = String(userId || '');

    summary.textContent = 'Loading user receipt...';
    txBody.innerHTML = '<tr><td colspan="5">Loading transactions...</td></tr>';
    ordersBody.innerHTML = '<tr><td colspan="6">Loading orders...</td></tr>';

    try {
        const data = await authJSON(API + '/admin/users/' + encodeURIComponent(userId) + '/credits/history');
        const user = data.user || {};
        const balance = Number(data.balance || 0);
        const creditSummary = data.credit_summary || {};
        const creditStatus = data.credit_limit_exempt
            ? 'Super admin credit exemption (never auto-paused)'
            : data.needs_removal
            ? `Stores auto-paused; ${Number(data.credits_needed_for_reactivation || 0)} credits needed to reach 0`
            : data.is_negative_allowance
                ? 'Active negative-credit allowance (through -15)'
                : 'Eligible to activate stores';
        summary.innerHTML = `
            <strong>${escapeHTML(userDisplayName(user))}</strong>
            <span class="subtle-text"> • Balance: ${escapeHTML(String(balance))} credits • Purchased: ${escapeHTML(String(creditSummary.purchased || 0))} • Free / Bonus: ${escapeHTML(String(creditSummary.free_or_bonus || 0))} • Refunded: ${escapeHTML(String(creditSummary.refunded || 0))} • Checkout Charges: ${escapeHTML(String(creditSummary.checkout_charged || 0))} • ${escapeHTML(creditStatus)}</span>
        `;

        const transactions = Array.isArray(data.transactions) ? data.transactions : [];
        txBody.innerHTML = transactions.length ? transactions.map((item) => `
            <tr>
              <td>${escapeHTML(formatEasternTime(item.created_at || ''))} ET</td>
              <td>${Number(item.amount_delta || 0) >= 0 ? '+' : ''}${escapeHTML(String(item.amount_delta || 0))}</td>
              <td>${escapeHTML(String(item.balance_after ?? '-'))}</td>
              <td>${escapeHTML(item.reason || '-')}</td>
              <td>${escapeHTML((String(item.reason || '').toLowerCase().includes('refund') && item.metadata?.external_order_id && !String(item.note || '').includes(String(item.metadata.external_order_id))) ? `Order refunded • Order ${item.metadata.external_order_id}${item.note ? ` • ${item.note}` : ''}` : (item.note || '-'))}</td>
            </tr>`).join('') : '<tr><td colspan="5">No credit transactions found.</td></tr>';

        const orders = Array.isArray(data.orders) ? data.orders : [];
        ordersBody.innerHTML = orders.length ? orders.map((item) => {
            const credits = Number(item.credits_charged || 0);
            const isInsufficient = String(item.status || '') === 'insufficient_credits';
            const isRefunded = credits <= 0 && (String(item.status || '').includes('refund') || Number(item.metadata?.refund_credits || 0) > 0);
            const statusHtml = isInsufficient
                ? '<span class="status-tag status-tag--danger">Insufficient Credits</span>'
                : isRefunded
                    ? '<span class="status-tag">Refunded</span>'
                    : '<span class="status-tag status-tag--success">Charged</span>';
            return `
            <tr>
              <td>${escapeHTML(formatEasternTime(item.created_at || ''))} ET</td>
              <td>${escapeHTML(item.site || '-')}</td>
              <td>${escapeHTML(item.product_name || item.sku || '-')}</td>
              <td><strong>${escapeHTML(item.checkout_email || 'Not captured')}</strong></td>
              <td>${statusHtml}</td>
              <td>${escapeHTML(String(credits))}</td>
              <td>${escapeHTML(item.external_order_id || '-')}</td>
              <td>${credits > 0 ? `<button class="btn" type="button" data-linked-refund-order="${escapeHTML(item.id)}" data-linked-refund-amount="${escapeHTML(String(credits))}">Refund Order</button>` : '<span class="subtle-text">Refunded</span>'}</td>
            </tr>`;
        }).join('') : '<tr><td colspan="7">No linked orders found.</td></tr>';

        ordersBody.querySelectorAll('[data-linked-refund-order]').forEach((button) => {
            button.addEventListener('click', async () => {
                const amount = Math.round(Number(button.dataset.linkedRefundAmount || 0));
                if (!amount || !window.confirm(`Refund all ${amount} credits for this order?`)) return;
                const note = window.prompt('Optional refund note', 'Order canceled') || '';
                button.disabled = true;
                button.textContent = 'Refunding...';
                try {
                    await authJSON(API + '/admin/orders/' + encodeURIComponent(button.dataset.linkedRefundOrder) + '/refund-credits', {
                        method: 'POST',
                        body: JSON.stringify({ amount, note })
                    });
                    await loadCreditsAdminPane();
                    await loadUserCreditReceipt(userId);
                } catch (err) {
                    alert(err.message || 'Failed to refund order credits.');
                    button.disabled = false;
                    button.textContent = 'Refund Order';
                }
            });
        });
    } catch (err) {
        summary.textContent = err.message;
        txBody.innerHTML = `<tr><td colspan="5">${escapeHTML(err.message)}</td></tr>`;
        ordersBody.innerHTML = `<tr><td colspan="7">${escapeHTML(err.message)}</td></tr>`;
    }
}

let bulkCreditRefundPreview = null;

function resetBulkCreditRefundPreview() {
    bulkCreditRefundPreview = null;
    const scope = document.getElementById('bulkCreditRefundScope')?.value;
    document.getElementById('bulkCreditRefundHoursField').hidden = scope !== 'all_checkouts';
    document.getElementById('applyBulkCreditRefund').disabled = true;
    document.getElementById('bulkCreditRefundReview').hidden = true;
    document.getElementById('bulkCreditRefundMessage').textContent = scope === 'shikari_future_drawing_entries'
        ? 'Matches only Shikari Target “Entered Future Drawing” entries for Erika (TCIN 95173527) on December 4 Eastern. This excludes wins and genuine checkouts.'
        : scope === 'shikari_raffle_entries'
            ? 'Matches only Shikari Target “Joined Drawing” entries since December 1, 2026 at 9:00 p.m. Eastern.'
            : 'Preview first. Previously refunded credits will not be returned twice.';
}

async function runBulkCreditRefund(mode) {
    const scope = document.getElementById('bulkCreditRefundScope').value;
    const hoursInput = document.getElementById('bulkCreditRefundHours');
    const hours = Number(hoursInput.value);
    const message = document.getElementById('bulkCreditRefundMessage');
    const previewButton = document.getElementById('previewBulkCreditRefund');
    const applyButton = document.getElementById('applyBulkCreditRefund');
    const review = document.getElementById('bulkCreditRefundReview');
    const scopeInput = document.getElementById('bulkCreditRefundScope');
    const raffleScope = ['shikari_raffle_entries','shikari_future_drawing_entries'].includes(scope);
    if (scope === 'all_checkouts' && !hoursInput.checkValidity()) {
        message.textContent = 'Enter a whole number of hours from 1 through 24.';
        return;
    }
    const previous = bulkCreditRefundPreview;
    if (mode === 'apply') {
        if (!previous || previous.scope !== scope || previous.hours !== hours) return;
        if (!confirm(`Return ${previous.credits_to_refund} site credits across ${previous.orders_with_refund} orders for ${previous.by_user.length} users? This will not refund cash.`)) return;
    }
    bulkCreditRefundPreview = null;
    previewButton.disabled = applyButton.disabled = scopeInput.disabled = hoursInput.disabled = true;
    review.hidden = true;
    message.textContent = mode === 'preview' ? 'Checking matching credit transactions…' : 'Applying the previewed refund…';
    try {
        const result = await authJSON(API + '/admin/credits/bulk-checkout-refunds', {
            method:'POST',
            body:JSON.stringify({ scope, hours, mode,
                ...(mode === 'apply' ? { end_at:previous.end_at, preview_digest:previous.preview_digest } : {})
            })
        });
        const reviewRows = result.needs_manual_review || [];
        const summary = `${result.credits_to_refund} credits across ${result.orders_with_refund} orders for ${result.by_user.length} users.`;
        const windowLabel = `${formatWebhookEasternTime(result.start_at)} – ${formatWebhookEasternTime(result.end_at)}`;
        message.textContent = mode === 'apply'
            ? `Refund applied: ${summary}`
            : `Preview only: ${summary} Window: ${windowLabel}.`;
        if (reviewRows.length) {
            message.textContent += ` ${reviewRows.length} order(s) need manual review and are excluded.`;
            review.hidden = false;
            document.getElementById('bulkCreditRefundReviewList').textContent = reviewRows.map(row => `${row.id} · ${row.sku || 'no SKU'} · ${row.reason}`).join('\n');
        }
        if (raffleScope) {
            const audit = result.raffle_entry_audit;
            if (audit) {
                const counts = [
                    `${audit.refund_due} ${mode === 'apply' ? 'with refunds applied' : 'with refunds due'}`,
                    `${audit.already_refunded} already refunded`,
                    `${audit.no_debit} with no debit on the linked order`,
                    `${audit.no_linked_order} with no linked order`,
                    `${audit.pending_no_order} still marked received or processing with no linked order`,
                    `${audit.manual_review} needing review`
                ];
                message.textContent += ` ${audit.entries_checked} distinct raffle entries checked for TCIN ${audit.tcin}: ${counts.join('; ')}.`;
                if (audit.orders_without_matching_webhook) {
                    message.textContent += ` ${audit.orders_without_matching_webhook} saved raffle order(s) also checked without a matching webhook in this window.`;
                }
            } else {
                message.textContent += ` ${result.orders_to_correct} saved raffle order(s) ${mode === 'apply' ? 'corrected' : 'eligible for correction'}. The webhook count is not available; install the updated refund SQL and preview again.`;
            }
        }
        if (mode === 'preview') {
            bulkCreditRefundPreview = { ...result, hours };
            applyButton.disabled = !(result.credits_to_refund > 0 || (raffleScope && result.orders_to_correct > 0));
        } else {
            await loadCreditsAdminPane();
        }
    } catch (error) {
        message.textContent = error.message || 'Refund request failed. Preview again before retrying.';
    } finally {
        previewButton.disabled = scopeInput.disabled = hoursInput.disabled = false;
    }
}

async function loadCreditsAdminPane() {
    const usersBody = document.getElementById('creditsUsersTableBody');
    const ordersBody = document.getElementById('ordersTableBody');
    const message = document.getElementById('creditsAdminMessage');
    const bulkPanel = document.getElementById('bulkCreditRefundPanel');
    if (bulkPanel) bulkPanel.hidden = !isSuperAdmin();
    if (!usersBody || !ordersBody) return;
    try {
        const [usersData, ordersData] = await Promise.all([
            authJSON(API + '/admin/credits/users'),
            authJSON(API + '/admin/orders')
        ]);

        const users = Array.isArray(usersData.items) ? usersData.items : [];
        usersBody.innerHTML = users.length ? users.map((item) => `
            <tr>
              <td>${escapeHTML(userDisplayName(item))}</td>
              <td>${escapeHTML(item.role || '-')}</td>
              <td>${escapeHTML(String(item.credits_balance || 0))}</td>
              <td>${escapeHTML(String(item.credit_summary?.purchased || 0))}</td>
              <td>${escapeHTML(String(item.credit_summary?.free_or_bonus || 0))}</td>
              <td>${escapeHTML(String(item.credit_summary?.refunded || 0))}</td>
              <td>${escapeHTML(String(item.credit_summary?.checkout_charged || 0))}</td>
              <td>${item.credit_limit_exempt
                    ? '<span class="status-tag status-tag--success">Super admin exempt</span><br><span class="subtle-text">Never auto-paused for credits</span>'
                    : item.needs_removal
                    ? `<span class="status-tag status-tag--danger">Stores auto-paused</span><br><span class="subtle-text">Needs ${escapeHTML(String(item.credits_needed_for_reactivation || 0))} to reach 0</span>`
                    : item.is_negative_allowance
                        ? '<span class="status-tag credit-allowance-tag">Active allowance</span><br><span class="subtle-text">Pauses below -15</span>'
                        : '<span class="status-tag status-tag--success">Eligible</span>'}</td>
              <td class="table-actions">
                <button class="btn" type="button" data-credit-user="${escapeHTML(item.id)}" data-credit-action="details">Details</button>
                <button class="btn" type="button" data-credit-user="${escapeHTML(item.id)}" data-credit-action="add">Add</button>
                <button class="btn btn-danger" type="button" data-credit-user="${escapeHTML(item.id)}" data-credit-action="remove">Remove</button>
              </td>
            </tr>`).join('') : '<tr><td colspan="9">No users found.</td></tr>';

        usersBody.querySelectorAll('[data-credit-user]').forEach((button) => {
            button.addEventListener('click', async () => {
                if (button.dataset.creditAction === 'details') {
                    await loadUserCreditReceipt(button.dataset.creditUser);
                    return;
                }
                const amountText = window.prompt(`${button.dataset.creditAction === 'add' ? 'Add' : 'Remove'} how many credits?`, '10');
                if (amountText === null) return;
                const amount = Math.round(Number(amountText || 0));
                if (!Number.isFinite(amount) || amount <= 0) return;
                const signedAmount = button.dataset.creditAction === 'remove' ? -amount : amount;
                const note = window.prompt('Reason / note for this adjustment', button.dataset.creditAction === 'remove' ? 'Manual removal' : 'Manual credit grant') || '';
                try {
                    await authJSON(API + '/admin/users/' + button.dataset.creditUser + '/credits', { method: 'POST', body: JSON.stringify({ amount: signedAmount, note }) });
                    if (message) message.textContent = 'Credits updated.';
                    await loadCreditsAdminPane();
                    await loadUserCreditReceipt(button.dataset.creditUser);
                } catch (err) {
                    if (message) message.textContent = err.message;
                }
            });
        });

        const orders = Array.isArray(ordersData.items) ? ordersData.items : [];
        ordersBody.innerHTML = orders.length ? orders.map((item) => `
            <tr>
              <td>${escapeHTML(formatEasternTime(item.created_at || ''))} ET</td>
              <td>${escapeHTML(item.user_email || '-')}</td>
              <td>${escapeHTML(item.source || '-')}</td>
              <td>${escapeHTML(item.product_name || item.sku || '-')}</td>
              <td><strong>${escapeHTML(item.checkout_email || 'Not captured')}</strong></td>
              <td>${String(item.status || '') === 'insufficient_credits' ? '<span class="status-tag status-tag--danger">Insufficient Credits</span>' : '<span class="status-tag status-tag--success">Charged</span>'}</td>
              <td>${escapeHTML(String(item.credits_charged || 0))}</td>
              <td>${escapeHTML(item.external_order_id || '-')}</td>
              <td><div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                ${Number(item.credits_charged || 0) > 0 ? `<button class="btn" type="button" data-refund-order="${escapeHTML(item.id)}" data-refund-amount="${escapeHTML(String(item.credits_charged || 0))}">Refund Credits</button>` : '<span class="subtle-text">No charge</span>'}
                <button class="btn secondary" type="button" data-recheck-order="${escapeHTML(item.id)}">Recheck Credits</button>
              </div></td>
            </tr>`).join('') : '<tr><td colspan="9">No orders found yet.</td></tr>';

        ordersBody.querySelectorAll('[data-recheck-order]').forEach((button) => {
            button.addEventListener('click', async () => {
                await recheckOrderCredits(button.dataset.recheckOrder, button);
            });
        });

        ordersBody.querySelectorAll('[data-refund-order]').forEach((button) => {
            button.addEventListener('click', async () => {
                const amountText = window.prompt('Refund how many credits?', button.dataset.refundAmount || '0');
                if (amountText === null) return;
                const amount = Math.round(Number(amountText || 0));
                if (!Number.isFinite(amount) || amount <= 0) return;
                const note = window.prompt('Refund note', 'Order canceled') || '';
                try {
                    await authJSON(API + '/admin/orders/' + button.dataset.refundOrder + '/refund-credits', { method: 'POST', body: JSON.stringify({ amount, note }) });
                    if (message) message.textContent = 'Credits refunded.';
                    await loadCreditsAdminPane();
                    if (selectedCreditReceiptUserId) await loadUserCreditReceipt(selectedCreditReceiptUserId);
                } catch (err) {
                    if (message) message.textContent = err.message;
                }
            });
        });
    } catch (err) {
        usersBody.innerHTML = `<tr><td colspan="9">${escapeHTML(err.message)}</td></tr>`;
        ordersBody.innerHTML = `<tr><td colspan="9">${escapeHTML(err.message)}</td></tr>`;
    }
}




async function copyTextToClipboard(text) {
    const value = String(text || '');
    try {
        await navigator.clipboard.writeText(value);
    } catch (_) {
        const temp = document.createElement('textarea');
        temp.value = value;
        temp.setAttribute('readonly', '');
        temp.style.position = 'fixed';
        temp.style.left = '-9999px';
        document.body.appendChild(temp);
        temp.select();
        document.execCommand('copy');
        document.body.removeChild(temp);
    }
}

function skusFromProductSelectionLines(lines = []) {
    return [...new Set((Array.isArray(lines) ? lines : [])
        .flatMap((line) => String(line || '').split(/\n+/))
        .map((line) => line.split(';')[0].trim())
        .filter(Boolean))];
}

function renderProductSelectionExportBoxes(users = [], format = 'stellar') {
    const results = document.getElementById('productSelectionExportResults');
    if (!results) return;
    const boxes = [];
    users.forEach((user) => {
        const display = user.user_display || user.user_email || 'User';
        if (format === 'shikari') {
            const text = skusFromProductSelectionLines(user.lines).join(', ');
            if (text) boxes.push({ title: `${display} - Shikari SKUs`, text, count: skusFromProductSelectionLines(user.lines).length });
            return;
        }
        if (user.main_item?.line) {
            boxes.push({ title: `${display} - Amazon Main Item (Fast Checkout)`, text: user.main_item.line, count: 1, main: true });
        }
        const batches = Array.isArray(user.batches) && user.batches.length ? user.batches : chunkArray(Array.isArray(user.lines) ? user.lines : [], 29);
        batches.forEach((batch, index) => {
            boxes.push({ title: `${display} - Stellar Batch ${index + 1}`, text: batch.join('\n'), count: batch.length });
        });
    });
    if (!boxes.length) {
        results.innerHTML = '';
        return;
    }
    results.innerHTML = boxes.map((box, idx) => `
        <section class="panel panel--inner">
          <div class="panel-header"><div><h3>${escapeHTML(box.title)}</h3><p class="subtle-text">${box.main ? 'Fast checkout item; also included in the regular batch below.' : `${box.count} SKU${box.count === 1 ? '' : 's'}`}</p></div><div class="panel-actions"><button class="btn" type="button" data-copy-selection-box="${idx}">Copy ${format === 'shikari' ? 'Shikari List' : 'Batch'}</button></div></div>
          <textarea class="input" rows="${format === 'shikari' ? 4 : Math.min(14, Math.max(6, box.count + 1))}" readonly>${escapeHTML(box.text)}</textarea>
        </section>
    `).join('');
    results.querySelectorAll('[data-copy-selection-box]').forEach((button) => {
        button.addEventListener('click', async () => {
            const box = boxes[Number(button.dataset.copySelectionBox)];
            await copyTextToClipboard(box?.text || '');
            const original = button.textContent;
            button.textContent = 'Copied';
            setTimeout(() => { button.textContent = original; }, 1200);
        });
    });
}

function chunkArray(items = [], size = 29) {
    const out = [];
    const n = Math.max(1, Number(size) || 29);
    for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
    return out;
}

async function clearProductSelectionsForSelectedStore() {
    const site = document.getElementById("productSelectionExportSite")?.value || "target";
    const message = document.getElementById("productSelectionExportMessage");
    if (!["target", "amazon", "samsclub"].includes(site)) {
        if (message) message.textContent = "Only Target, Sam's Club, or Amazon selections can be cleared.";
        return;
    }
    if (!confirm(`Clear all saved ${site} product selections for users you manage? Users will need to reselect with the new limits.`)) return;

    try {
        if (message) message.textContent = `Clearing ${site} selections...`;
        await authJSON(API + "/admin/product-selections/clear?site=" + encodeURIComponent(site), { method: "DELETE" });
        if (message) message.textContent = `Cleared all ${site} selections.`;
        const output = document.getElementById("productSelectionExportText");
        if (output) output.value = "";
        await loadProductSelectionChanges();
    } catch (err) {
        if (message) message.textContent = err.message || "Could not clear selections.";
    }
}

async function loadProductSelectionChanges() {
    const body = document.getElementById("productSelectionChangesBody");
    if (!body) return;
    body.innerHTML = '<tr><td colspan="6">Loading changes...</td></tr>';
    try {
        const data = await authJSON(API + "/admin/product-selection-changes");
        const items = Array.isArray(data.items) ? data.items : [];
        body.innerHTML = items.length ? items.map((item) => {
            const product = item.product || {};
            return `<tr>
                <td>${escapeHTML(formatDateTime(item.created_at))}</td>
                <td>${escapeHTML(userExportDisplayName(item))}</td>
                <td>${escapeHTML(item.site || "-")}</td>
                <td>${escapeHTML(item.action || "-")}</td>
                <td>${escapeHTML(product.sku || "-")}</td>
                <td>${escapeHTML(product.product_name || product.sku || "-")}</td>
            </tr>`;
        }).join("") : '<tr><td colspan="6">No selection changes yet.</td></tr>';
    } catch (err) {
        body.innerHTML = `<tr><td colspan="6">${escapeHTML(err.message || "Could not load changes.")}</td></tr>`;
    }
}

let productSelectionExportUsersCache = [];
let productSelectionAccountSummaryRequest = 0;

function productSelectionRunStatusSite(site = '') {
    return String(site || '').toLowerCase() === 'pokemon' ? 'pokemoncenter' : String(site || '').toLowerCase();
}

async function loadProductSelectionAccountSummary() {
    const panel = document.getElementById('productSelectionAccountSummary');
    const userSelect = document.getElementById('productSelectionExportUser');
    const siteSelect = document.getElementById('productSelectionExportSite');
    if (!panel || !userSelect || !siteSelect) return;

    const userId = userSelect.value || '';
    const site = productSelectionRunStatusSite(siteSelect.value || 'target');
    const siteLabel = siteSelect.selectedOptions?.[0]?.textContent || 'Store';
    const selectedUser = productSelectionExportUsersCache.find((row) => String(row.user_id) === String(userId));
    const userLabel = selectedUser ? userExportDisplayName(selectedUser) : 'Selected user';
    const requestId = ++productSelectionAccountSummaryRequest;

    if (!userId) {
        panel.innerHTML = '<div class="profile-account-summary__empty">Choose a user to see the account emails assigned to this store.</div>';
        return;
    }

    panel.innerHTML = `<div class="profile-account-summary__empty">Loading ${escapeHTML(siteLabel)} account emails for ${escapeHTML(userLabel)}...</div>`;
    try {
        const params = new URLSearchParams({ site, user_id: userId });
        const data = await authJSON(API + '/admin/store-run-status?' + params.toString());
        if (requestId !== productSelectionAccountSummaryRequest) return;

        const user = (Array.isArray(data.users) ? data.users : []).find((row) => String(row.id) === String(userId));
        const store = (user?.stores || []).find((row) => String(row.site) === site);
        const profiles = Array.isArray(store?.profile_accounts) ? store.profile_accounts : [];
        const allEmails = [...new Set(profiles.flatMap((profile) => {
            const values = Array.isArray(profile.login_emails) && profile.login_emails.length
                ? profile.login_emails
                : [profile.login_email];
            return values.map((email) => String(email || '').trim().toLowerCase()).filter(Boolean);
        }))];
        const activeCount = store?.is_enabled ? profiles.length : 0;
        const stateLabel = store?.is_enabled
            ? `${activeCount} active ${siteLabel} account${activeCount === 1 ? '' : 's'}`
            : `0 active · ${profiles.length} assigned (store paused)`;

        panel.innerHTML = `
          <div class="profile-account-summary__header">
            <div>
              <h4>${escapeHTML(siteLabel)} accounts for ${escapeHTML(user?.user_display || user?.email || userLabel)}</h4>
              <p class="subtle-text">${escapeHTML(stateLabel)}. These are the retailer login emails assigned to this user for the selected store.</p>
            </div>
            <div class="panel-actions">
              <span class="status-pill ${store?.is_enabled ? 'status-success' : 'status-muted'}">${escapeHTML(store?.is_enabled ? `${activeCount} active` : 'Paused')}</span>
              ${allEmails.length ? '<button class="btn" type="button" data-copy-profile-account-emails>Copy account emails</button>' : ''}
            </div>
          </div>
          <div class="profile-account-summary__list">
            ${profiles.length ? profiles.map((profile, index) => {
                const loginEmails = Array.isArray(profile.login_emails) && profile.login_emails.length
                    ? profile.login_emails
                    : (profile.login_email ? [profile.login_email] : []);
                return `<div class="profile-account-summary__row">
                  <div class="profile-account-summary__identity">
                    <strong>${escapeHTML(profile.profile_name || `Profile ${index + 1}`)}</strong>
                    ${loginEmails.length
                        ? loginEmails.map((email) => `<span class="profile-account-summary__email">${escapeHTML(email)}</span>`).join('')
                        : '<span class="profile-account-summary__email profile-account-summary__email--missing">Login email missing on this profile</span>'}
                  </div>
                  <span class="status-pill ${store?.is_enabled ? 'status-success' : 'status-muted'}">${store?.is_enabled ? 'Active' : 'Paused'}</span>
                </div>`;
            }).join('') : `<div class="profile-account-summary__empty">No profiles are assigned to ${escapeHTML(siteLabel)} for this user.</div>`}
          </div>`;

        panel.querySelector('[data-copy-profile-account-emails]')?.addEventListener('click', async (event) => {
            await copyTextToClipboard(allEmails.join('\n'));
            const button = event.currentTarget;
            const original = button.textContent;
            button.textContent = 'Emails copied';
            setTimeout(() => { button.textContent = original; }, 1200);
        });
    } catch (err) {
        if (requestId !== productSelectionAccountSummaryRequest) return;
        panel.innerHTML = `<div class="profile-account-summary__empty">${escapeHTML(err.message || 'Could not load account emails.')}</div>`;
    }
}

function updateProductSelectionExportStatusBanner() {
    const banner = document.getElementById("productSelectionExportStatus");
    const select = document.getElementById("productSelectionExportUser");
    const siteSelect = document.getElementById("productSelectionExportSite");
    if (!banner || !select) return;

    const siteLabel = siteSelect?.selectedOptions?.[0]?.textContent || "this store";
    const userId = select.value || "";
    banner.className = "export-sync-banner export-sync-banner--neutral";

    if (!productSelectionExportUsersCache.length) {
        banner.textContent = `No users currently have selected products for ${siteLabel}.`;
        return;
    }

    if (!userId) {
        const pending = productSelectionExportUsersCache.filter((user) => user.changed_since_export).length;
        const synced = productSelectionExportUsersCache.length - pending;
        if (pending > 0) {
            banner.className = "export-sync-banner export-sync-banner--pending";
            banner.textContent = `Needs attention: ${pending} user${pending === 1 ? "" : "s"} have ${siteLabel} product changes that have not been marked copied. ${synced} synced.`;
        } else {
            banner.className = "export-sync-banner export-sync-banner--synced";
            banner.textContent = `All ${siteLabel} user product exports are synced. Products are running properly.`;
        }
        return;
    }

    const user = productSelectionExportUsersCache.find((row) => row.user_id === userId);
    if (!user) {
        banner.textContent = "Choose a user to check export status.";
        return;
    }

    if (user.changed_since_export) {
        banner.className = "export-sync-banner export-sync-banner--pending";
        banner.textContent = `Needs export update: ${userExportDisplayName(user)} changed ${siteLabel} selections. Copy the updated list, then click Mark Copied.`;
    } else {
        banner.className = "export-sync-banner export-sync-banner--synced";
        banner.textContent = `Export synced: ${userExportDisplayName(user)} has no new ${siteLabel} product changes. All products are running properly.`;
    }
}

async function loadProductSelectionExportUsers() {
    const select = document.getElementById("productSelectionExportUser");
    const site = document.getElementById("productSelectionExportSite")?.value || "target";
    if (!select) return;
    const currentValue = select.value;
    select.innerHTML = '<option value="">All users</option>';
    try {
        const data = await authJSON(API + "/admin/product-selection-export-users?site=" + encodeURIComponent(site));
        const users = Array.isArray(data.users) ? data.users : [];
        productSelectionExportUsersCache = users;
        users.forEach((user) => {
            const option = document.createElement("option");
            option.value = user.user_id;
            option.textContent = `${user.changed_since_export ? "🔴" : "🟢"} ${userExportDisplayName(user)} (${user.selection_count})${user.changed_since_export ? " - needs update" : " - synced"}`;
            option.dataset.changed = user.changed_since_export ? "1" : "0";
            select.appendChild(option);
        });
        if (currentValue && users.some((user) => user.user_id === currentValue)) select.value = currentValue;
        updateProductSelectionExportStatusBanner();
    } catch (_) {
        productSelectionExportUsersCache = [];
        updateProductSelectionExportStatusBanner();
    }
}

async function loadProductSelectionExport(format = 'stellar') {
    const site = document.getElementById("productSelectionExportSite")?.value || "target";
    const userId = document.getElementById("productSelectionExportUser")?.value || "";
    const output = document.getElementById("productSelectionExportText");
    const results = document.getElementById("productSelectionExportResults");
    const message = document.getElementById("productSelectionExportMessage");
    if (!output) return;
    if (message) message.textContent = format === 'shikari' ? "Loading Shikari export..." : "Loading Stellar export...";
    try {
        const qs = new URLSearchParams({ site });
        if (userId) qs.set("user_id", userId);
        const data = await authJSON(API + "/admin/product-selections/export?" + qs.toString());
        const users = Array.isArray(data.users) ? data.users : [];
        if (format === 'shikari') {
            const shikariText = users.map((user) => skusFromProductSelectionLines(user.lines).join(', ')).filter(Boolean).join('\n\n');
            output.value = shikariText;
            renderProductSelectionExportBoxes(users, 'shikari');
        } else {
            output.value = data.text || "";
            renderProductSelectionExportBoxes(users, 'stellar');
        }
        const count = userId ? (users[0]?.lines?.length || 0) : users.length;
        if (message) message.textContent = userId
            ? `Loaded ${count} selected product${count === 1 ? "" : "s"} for this user.`
            : `Loaded ${users.length} user export${users.length === 1 ? "" : "s"}.`;
        updateProductSelectionExportStatusBanner();
    } catch (err) {
        if (results) results.innerHTML = '';
        if (message) message.textContent = err.message || "Could not load export.";
    }
}

async function loadProductSelectionShikariExport() {
    return loadProductSelectionExport('shikari');
}

async function copyProductSelectionExport() {
    const output = document.getElementById("productSelectionExportText");
    const message = document.getElementById("productSelectionExportMessage");
    if (!output) return;
    await copyTextToClipboard(output.value || "");
    if (message) message.textContent = "Copied export to clipboard.";
}

async function markProductSelectionExported() {
    const site = document.getElementById("productSelectionExportSite")?.value || "target";
    const userId = document.getElementById("productSelectionExportUser")?.value || "";
    const message = document.getElementById("productSelectionExportMessage");
    if (!userId) {
        if (message) message.textContent = "Choose one user before marking copied.";
        return;
    }
    try {
        await authJSON(API + "/admin/product-selections/mark-exported", {
            method: "POST",
            body: JSON.stringify({ site, user_id: userId })
        });
        if (message) message.textContent = "Marked this user's list as copied. Future user changes will show as changed.";
        await loadProductSelectionExportUsers();
    } catch (err) {
        if (message) message.textContent = err.message || "Could not mark copied.";
    }
}

async function loadTargetRecommendedListNameAdmin() {
    const input = document.getElementById("targetRecommendedListNameInput");
    if (!input) return;
    try {
        const data = await authJSON(API + "/admin/target-recommended-list-name");
        input.value = data.name || data.default_name || "";
    } catch (_) { }
}

async function saveTargetRecommendedListNameAdmin() {
    const input = document.getElementById("targetRecommendedListNameInput");
    const message = document.getElementById("targetRecommendedListNameMessage");
    if (!input) return;
    try {
        const data = await authJSON(API + "/admin/target-recommended-list-name", {
            method: "POST",
            body: JSON.stringify({ name: input.value })
        });
        if (message) message.textContent = `Saved. Users will now see this running list as: ${data.name}.`;
    } catch (err) {
        if (message) message.textContent = err.message || "Could not save list name.";
    }
}

function initProductSelectionAdminTools() {
    const refresh = document.getElementById("refreshProductSelectionChangesButton");
    const loadExport = document.getElementById("loadProductSelectionExportButton");
    const copyExport = document.getElementById("copyProductSelectionExportButton");
    const shikariExport = document.getElementById("loadProductSelectionShikariExportButton");
    const markExported = document.getElementById("markProductSelectionExportedButton");
    const siteSelect = document.getElementById("productSelectionExportSite");
    const saveName = document.getElementById("saveTargetRecommendedListNameButton");

    if (refresh && !refresh.dataset.bound) {
        refresh.dataset.bound = "1";
        refresh.addEventListener("click", loadProductSelectionChanges);
    }
    if (loadExport && !loadExport.dataset.bound) {
        loadExport.dataset.bound = "1";
        loadExport.addEventListener("click", () => loadProductSelectionExport('stellar'));
    }
    if (copyExport && !copyExport.dataset.bound) {
        copyExport.dataset.bound = "1";
        copyExport.addEventListener("click", copyProductSelectionExport);
    }
    if (shikariExport && !shikariExport.dataset.bound) {
        shikariExport.dataset.bound = "1";
        shikariExport.addEventListener("click", loadProductSelectionShikariExport);
    }
    if (markExported && !markExported.dataset.bound) {
        markExported.dataset.bound = "1";
        markExported.addEventListener("click", markProductSelectionExported);
    }
    const exportUserSelect = document.getElementById("productSelectionExportUser");
    if (exportUserSelect && !exportUserSelect.dataset.statusBound) {
        exportUserSelect.dataset.statusBound = "1";
        exportUserSelect.addEventListener("change", () => {
            updateProductSelectionExportStatusBanner();
            loadProductSelectionAccountSummary().catch(() => {});
        });
    }
    if (siteSelect && !siteSelect.dataset.exportUsersBound) {
        siteSelect.dataset.exportUsersBound = "1";
        siteSelect.addEventListener("change", async () => {
            await loadProductSelectionExportUsers();
            const output = document.getElementById("productSelectionExportText");
            const results = document.getElementById("productSelectionExportResults");
            if (output) output.value = "";
            if (results) results.innerHTML = "";
            updateProductSelectionExportStatusBanner();
            await loadProductSelectionAccountSummary();
        });
    }
    if (saveName && !saveName.dataset.bound) {
        saveName.dataset.bound = "1";
        saveName.addEventListener("click", saveTargetRecommendedListNameAdmin);
    }
    const listNameInput = document.getElementById("targetRecommendedListNameInput");
    if (listNameInput && !listNameInput.dataset.bound) {
        listNameInput.dataset.bound = "1";
        listNameInput.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                event.preventDefault();
                saveTargetRecommendedListNameAdmin();
            }
        });
    }
    const clearButton = document.getElementById("clearProductSelectionsButton");
    if (clearButton && !clearButton.dataset.bound) {
        clearButton.dataset.bound = "1";
        clearButton.addEventListener("click", clearProductSelectionsForSelectedStore);
    }
    loadProductSelectionChanges().catch(() => {});
    loadProductSelectionExportUsers().then(loadProductSelectionAccountSummary).catch(() => {});
    loadTargetRecommendedListNameAdmin().catch(() => {});
}




/* ================= STORE RUN STATUS ================= */

const STORE_RUN_STATUS_OPTIONS = [
    { site: 'target', label: 'Target' },
    { site: 'walmart', label: 'Walmart' },
    { site: 'samsclub', label: "Sam's Club" },
    { site: 'costco', label: 'Costco' },
    { site: 'amazon', label: 'Amazon' },
    { site: 'general', label: 'General' },
    { site: 'crunchyroll', label: 'Crunchyroll' },
    { site: 'pokemoncenter', label: 'Pokémon Center' }
];

function formatDateTimeShort(value) {
    if (!value) return 'Never changed';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'Never changed';
    return date.toLocaleString();
}

async function loadStoreRunStatusPanel() {
    const panel = document.getElementById('storeRunStatusPanel');
    if (!panel || !token()) return;
    panel.innerHTML = '<div class="empty-card"><p>Loading store run status...</p></div>';
    try {
        const [data, profileSyncData] = await Promise.all([
            authJSON(API + '/store-run-status'),
            authJSON(API + '/profile-sync-status').catch(() => ({ stores: [] }))
        ]);
        const profileSyncBySite = new Map((profileSyncData.stores || []).map((row) => [row.site, row]));
        const stores = Array.isArray(data.stores) ? data.stores : [];
        const balance = Number(data.credit_balance || 0);
        const canEnableStores = data.can_enable_stores !== false;
        const creditsNeeded = Number(data.credits_needed_for_reactivation || 0);
        const creditPolicyBanner = data.credit_limit_exempt
            ? `<div class="credit-policy-banner"><strong>Super admin credit exemption</strong><p>Your credit balance is still tracked, but it will never automatically pause your stores or remove your account from product-selection exports.</p></div>`
            : data.stores_auto_paused
            ? `<div class="credit-policy-banner credit-policy-banner--danger"><strong>Stores automatically paused</strong><p>Your balance is ${escapeHTML(String(balance))} credits, below the -15 active limit. If a credit purchase brings you to 0 or higher, only the stores paused by this credit limit will turn back on automatically. Stores you paused yourself stay paused.</p></div>`
            : balance < 0
                ? `<div class="credit-policy-banner credit-policy-banner--warning"><strong>Negative-credit allowance in use</strong><p>Your balance is ${escapeHTML(String(balance))} credits. Active stores may continue through -15. If you pause a store, your balance must reach 0 before you can turn it back on.</p></div>`
                : '';
        const html = `
            ${creditPolicyBanner}
            <div class="store-run-status-list">
                ${stores.map((store) => {
                    const sync = profileSyncBySite.get(store.site) || {};
                    const needsUpdate = !!sync.changed_since_acknowledged;
                    return `
                    <article class="store-run-card ${store.is_enabled ? 'is-running' : ''}">
                        <div>
                            <h3>${escapeHTML(store.label)}</h3>
                            <p class="subtle-text">${store.is_enabled
                                ? 'Active: The Shore Shack may attempt checkouts for this store.'
                                : 'Paused: Your accounts should not be run for this store.'}</p>
                            <p class="subtle-text">Last updated: ${escapeHTML(formatDateTimeShort(store.updated_at))}</p>
                            ${!store.is_enabled && !canEnableStores ? '<p class="store-credit-lock">Reach 0 credits before reactivating this store.</p>' : ''}
                            <div class="export-sync-banner ${needsUpdate ? 'export-sync-banner--pending' : 'export-sync-banner--synced'}" style="margin-top:8px;">
                                ${needsUpdate
                                    ? `🔴 Profiles changed. Your admin still needs to update the ${escapeHTML(store.label)} profiles.`
                                    : `🟢 Profiles are synced. Your admin has the current ${escapeHTML(store.label)} profiles.`}
                            </div>
                        </div>
                        <label class="run-toggle">
                            <input type="checkbox" data-store-run-toggle="${escapeHTML(store.site)}" ${store.is_enabled ? 'checked' : ''} ${!store.is_enabled && !canEnableStores ? 'disabled' : ''} />
                            <span>${store.is_enabled ? 'Active' : 'Paused'}</span>
                        </label>
                    </article>
                `; }).join('')}
            </div>
            <div class="banner banner-soft" style="margin-top:12px;">
                <strong>Important</strong>
                <p class="subtle-text">Active means you are authorizing The Shore Shack to try running that store. It does not guarantee a successful checkout. Paused means your accounts should not be run for that store.</p>
            </div>
        `;
        panel.innerHTML = html;
        panel.querySelectorAll('[data-store-run-toggle]').forEach((input) => {
            input.addEventListener('change', async () => {
                const site = input.dataset.storeRunToggle;
                const enabled = input.checked;
                input.disabled = true;
                try {
                    await authJSON(API + '/store-run-status', {
                        method: 'PUT',
                        body: JSON.stringify({ site, is_enabled: enabled })
                    });
                    await loadStoreRunStatusPanel();
                } catch (err) {
                    input.checked = !enabled;
                    alert(err.message || 'Could not update store run status.');
                } finally {
                    input.disabled = false;
                }
            });
        });
    } catch (err) {
        panel.innerHTML = `<div class="empty-card"><p>${escapeHTML(err.message || 'Could not load store run status.')}</p></div>`;
    }
}

async function initAdminStoreRunStatus() {
    const ALL_EXCEPT_CURRENT_USER = '__all_except_current_user__';
    const RAFFLE_EXPORT = '__target_raffle_export__';
    const panel = document.getElementById('adminRunStatusPanel');
    const storeFilter = document.getElementById('adminRunStatusStoreFilter');
    const userFilter = document.getElementById('adminRunStatusUserFilter');
    const refreshButton = document.getElementById('adminRunStatusRefreshButton');
    const exportProfilesButton = document.getElementById('adminRunStatusExportProfilesButton');
    const exportStellarProfilesButton = document.getElementById('adminRunStatusExportStellarProfilesButton');
    const exportShikariProfilesButton = document.getElementById('adminRunStatusExportShikariProfilesButton');
    const exportPolarProfilesButton = document.getElementById('adminRunStatusExportPolarProfilesButton');
    const exportValorProfilesButton = document.getElementById('adminRunStatusExportValorProfilesButton');
    const exportAccountsButton = document.getElementById('adminRunStatusExportAccountsButton');
    const exportStellarAmazonAccountsButton = document.getElementById('adminRunStatusExportStellarAmazonAccountsButton');
    const exportCostcoAccountsButton = document.getElementById('adminRunStatusExportCostcoAccountsButton');
    const exportGmailButton = document.getElementById('adminRunStatusExportGmailButton');
    const summary = document.getElementById('adminRunStatusSummary');
    const syncBanner = document.getElementById('adminProfileSyncStatusBanner');
    const acknowledgeButton = document.getElementById('adminProfileSyncAcknowledgeButton');
    const targetBotSplitPanel = document.getElementById('adminTargetBotSplitPanel');
    const targetBotSplitMessage = document.getElementById('adminTargetBotSplitMessage');
    const targetBotSplitAddressTable = document.getElementById('adminTargetBotSplitAddressTable');
    const targetBotSplitRebalanceButton = document.getElementById('adminTargetBotSplitRebalanceButton');
    const targetBotSplitExportButtons = document.querySelectorAll('[data-target-bot-split-export]');
    const targetBotSplitActiveInputs = document.querySelectorAll('[data-target-bot-split-active]');
    const targetBotSplitCards = document.querySelectorAll('[data-target-bot-split-card]');
    if (!panel || !storeFilter || !userFilter) return;

    let lastUsers = [];
    let optionUsers = [];
    let lastData = null;
    let lastTargetBotSplitData = null;
    const targetBotOrder = ['refract', 'valor', 'shikari', 'polar'];
    const targetBotLabels = { refract: 'Refract', valor: 'Valor', shikari: 'Shikari', polar: 'Polar' };

    const renderUserOptions = (users) => {
        const current = userFilter.value;
        const byId = new Map();
        (users || []).forEach((user) => {
            if (user && user.id && !byId.has(user.id)) byId.set(user.id, user);
        });
        const combinedOption = lastData?.current_user?.role === 'super_admin'
            ? `<option value="${ALL_EXCEPT_CURRENT_USER}">All Admins + Users — Exclude My Profiles</option><option value="${RAFFLE_EXPORT}">Raffle Export</option>`
            : '';
        userFilter.innerHTML = '<option value="">All Users</option>' + combinedOption + [...byId.values()].map((user) => {
            const relevantStores = (user.stores || []).filter((store) => !storeFilter.value || store.site === storeFilter.value);
            const pending = relevantStores.some((store) => store.changed_since_acknowledged);
            return `<option value="${escapeHTML(user.id)}">${pending ? '🔴' : '🟢'} ${escapeHTML(user.user_display || user.email || 'User')}${pending ? ' - profiles need update' : ' - synced'}</option>`;
        }).join('');
        if ([...userFilter.options].some((opt) => opt.value === current)) userFilter.value = current;
    };

    const updateProfileSyncBanner = () => {
        if (!syncBanner) return;
        const selectedUser = lastUsers.find((user) => String(user.id) === String(userFilter.value));
        const selectedStore = storeFilter.value;
        syncBanner.className = 'export-sync-banner export-sync-banner--neutral';
        if (!selectedUser || !selectedStore) {
            const allStores = lastUsers.flatMap((user) => user.stores || []);
            const pendingCount = allStores.filter((store) => store.changed_since_acknowledged).length;
            if (pendingCount) {
                syncBanner.className = 'export-sync-banner export-sync-banner--pending';
                syncBanner.textContent = `🔴 ${pendingCount} user/store profile set${pendingCount === 1 ? '' : 's'} need to be updated. Choose a store and user, export the profiles, then click Mark Profiles Updated.`;
            } else {
                syncBanner.className = 'export-sync-banner export-sync-banner--synced';
                syncBanner.textContent = '🟢 All tracked user profiles are synced.';
            }
            return;
        }
        const row = (selectedUser.stores || []).find((store) => store.site === selectedStore);
        if (row?.changed_since_acknowledged) {
            syncBanner.className = 'export-sync-banner export-sync-banner--pending';
            syncBanner.textContent = `🔴 ${selectedUser.user_display || selectedUser.email} changed ${row.label} profiles. Export the current profiles, then click Mark Profiles Updated.`;
        } else {
            syncBanner.className = 'export-sync-banner export-sync-banner--synced';
            syncBanner.textContent = `🟢 ${selectedUser.user_display || selectedUser.email}'s ${row?.label || selectedStore} profiles are synced.`;
        }
    };

    const activeExportParams = () => {
        const selectedStore = storeFilter.value;
        if (!selectedStore) {
            alert('Select a specific store first, then export active profiles for that store.');
            return null;
        }
        if (userFilter.value === RAFFLE_EXPORT && selectedStore !== 'target') {
            alert('Raffle Export is Target-only. Select Target and try again.');
            return null;
        }
        const params = new URLSearchParams();
        params.set('group', selectedStore);
        params.set('active_only', '1');
        if (userFilter.value === ALL_EXCEPT_CURRENT_USER) params.set('exclude_current_user', '1');
        else if (userFilter.value === RAFFLE_EXPORT) params.set('raffle_export', '1');
        else if (userFilter.value) params.set('user_id', userFilter.value);
        return params;
    };

    const activeExportFilename = (prefix) => {
        const store = storeFilter.value || 'store';
        const date = new Date().toISOString().slice(0, 10);
        const audience = userFilter.value === ALL_EXCEPT_CURRENT_USER
            ? '-admins-users-excluding-mine'
            : (userFilter.value === RAFFLE_EXPORT ? '-raffle-export' : '');
        return `${prefix}-${store}${audience}-active-${date}`;
    };

    const exportActive = async (endpoint, prefix, ext) => {
        try {
            if (userFilter.value === RAFFLE_EXPORT && endpoint === '/admin/export/gmail-imap-txt') {
                alert('Raffle Export includes Target profiles and Target account logins. Open extra Target accounts do not have separate IMAP credentials.');
                return;
            }
            const params = activeExportParams();
            if (!params) return;
            const filename = promptForExportFilename(activeExportFilename(prefix));
            if (!filename) return;
            params.set('filename', filename);
            await downloadExportFile(API + endpoint + '?' + params.toString(), filename + ext);
        } catch (err) {
            if (err.message) alert(err.message);
        }
    };

    const exportActiveCostcoAccounts = async () => {
        try {
            if (userFilter.value === RAFFLE_EXPORT) {
                alert('Raffle Export is Target-only. Use one of the Target profile exports or Export Active Shikari Accounts.');
                return;
            }
            const params = new URLSearchParams({ group: 'costco', active_only: '1' });
            if (userFilter.value === ALL_EXCEPT_CURRENT_USER) params.set('exclude_current_user', '1');
            else if (userFilter.value) params.set('user_id', userFilter.value);
            const date = new Date().toISOString().slice(0, 10);
            const filename = promptForExportFilename(`shikari-accounts-costco-active-${date}`);
            if (!filename) return;
            params.set('filename', filename);
            await downloadExportFile(API + '/admin/export/accounts-txt?' + params.toString(), filename + '.csv');
        } catch (err) {
            if (err.message) alert(err.message);
        }
    };

    const exportActiveStellarAmazonAccounts = async () => {
        try {
            if (userFilter.value === RAFFLE_EXPORT) {
                alert('Raffle Export is Target-only. Use one of the Target profile exports or Export Active Shikari Accounts.');
                return;
            }
            const params = new URLSearchParams({ active_only: '1' });
            if (userFilter.value === ALL_EXCEPT_CURRENT_USER) params.set('exclude_current_user', '1');
            else if (userFilter.value) params.set('user_id', userFilter.value);
            const date = new Date().toISOString().slice(0, 10);
            const filename = promptForExportFilename(`stellar-accounts-amazon-active-${date}`);
            if (!filename) return;
            params.set('filename', filename);
            await downloadExportFile(API + '/admin/export/stellar-amazon-accounts-txt?' + params.toString(), filename + '.txt');
        } catch (err) {
            if (err.message) alert(err.message);
        }
    };

    const targetBotSplitIsAvailable = () =>
        storeFilter.value === 'target' && lastData?.current_user?.role === 'super_admin';

    const renderTargetBotSplit = (data) => {
        if (!targetBotSplitPanel) return;
        lastTargetBotSplitData = data;
        const counts = data?.counts || {};
        const total = Number(data?.total_profiles || 0);
        const activeBots = targetBotOrder.filter((bot) => (data?.active_bots || []).includes(bot));
        const activeSet = new Set(activeBots);
        const setCount = (id, bot) => {
            const element = document.getElementById(id);
            if (element) element.textContent = `${Number(counts[bot] || 0)} profile${Number(counts[bot] || 0) === 1 ? '' : 's'}`;
        };
        setCount('adminTargetBotSplitRefractCount', 'refract');
        setCount('adminTargetBotSplitValorCount', 'valor');
        setCount('adminTargetBotSplitShikariCount', 'shikari');
        setCount('adminTargetBotSplitPolarCount', 'polar');
        targetBotSplitActiveInputs.forEach((input) => {
            input.checked = activeSet.has(input.dataset.targetBotSplitActive);
        });
        targetBotSplitCards.forEach((card) => {
            card.classList.toggle('is-inactive', !activeSet.has(card.dataset.targetBotSplitCard));
        });
        targetBotSplitExportButtons.forEach((button) => {
            const bot = button.dataset.targetBotSplitExport;
            button.disabled = !activeSet.has(bot) || !Number(counts[bot] || 0);
        });
        if (targetBotSplitMessage) {
            const updated = data?.updated_at ? ` Saved ${formatDateTimeShort(data.updated_at)}.` : '';
            const refreshed = data?.auto_updated ? ' The saved split was refreshed because your Target profile list changed.' : '';
            const activeNames = activeBots.map((bot) => targetBotLabels[bot]).join(', ');
            const distribution = activeBots.length === 1
                ? `All ${total} profiles are in one ${activeNames} list.`
                : `${total} profiles are divided evenly across ${activeBots.length} lists: ${activeNames}.`;
            targetBotSplitMessage.textContent = `${distribution} Each physical address is also spread evenly between the active bots.${updated}${refreshed}`;
        }
        if (targetBotSplitAddressTable) {
            const rows = Array.isArray(data?.address_breakdown) ? data.address_breakdown : [];
            targetBotSplitAddressTable.innerHTML = rows.length ? `
                <table class="admin-table" style="margin-top:10px;">
                    <thead><tr><th>Physical address</th><th>Total</th>${activeBots.map((bot) => `<th>${escapeHTML(targetBotLabels[bot])}</th>`).join('')}</tr></thead>
                    <tbody>${rows.map((row) => `
                        <tr>
                            <td>${escapeHTML(row.address_label || 'Address unavailable')}</td>
                            <td>${Number(row.total || 0)}</td>
                            ${activeBots.map((bot) => `<td>${Number(row.counts?.[bot] || 0)}</td>`).join('')}
                        </tr>
                    `).join('')}</tbody>
                </table>
            ` : '<div class="empty-card"><p>No Target profiles were found in your super-admin account.</p></div>';
        }
    };

    const loadTargetBotSplit = async () => {
        if (!targetBotSplitPanel) return;
        if (!targetBotSplitIsAvailable()) {
            targetBotSplitPanel.style.display = 'none';
            return;
        }
        targetBotSplitPanel.style.display = '';
        if (targetBotSplitMessage) targetBotSplitMessage.textContent = 'Loading your saved Target bot split...';
        try {
            const data = await authJSON(API + '/admin/target-bot-split');
            renderTargetBotSplit(data);
        } catch (err) {
            if (targetBotSplitMessage) targetBotSplitMessage.textContent = err.message || 'Could not load your Target bot split.';
        }
    };

    const exportTargetBotSplit = async (bot) => {
        const exportsByBot = {
            refract: { endpoint: '/admin/export/profiles-json', prefix: 'refract-target-weekly-list', ext: '.json' },
            valor: { endpoint: '/admin/export/profiles-valor-json', prefix: 'valor-target-weekly-list', ext: '.json' },
            shikari: { endpoint: '/admin/export/profiles-shikari-csv', prefix: 'shikari-target-weekly-list', ext: '.csv' },
            polar: { endpoint: '/admin/export/profiles-polar-json', prefix: 'polar-target-weekly-list', ext: '.json' }
        };
        const config = exportsByBot[bot];
        if (!config || !targetBotSplitIsAvailable() || !(lastTargetBotSplitData?.active_bots || []).includes(bot)) return;
        const button = [...targetBotSplitExportButtons].find((item) => item.dataset.targetBotSplitExport === bot);
        if (button) button.disabled = true;
        try {
            const filename = `${config.prefix}-${new Date().toISOString().slice(0, 10)}`;
            const params = new URLSearchParams({
                group: 'target',
                target_bot_split: bot,
                filename
            });
            await downloadExportFile(API + config.endpoint + '?' + params.toString(), filename + config.ext);
        } catch (err) {
            alert(err.message || `Could not export the ${bot} Target split.`);
        } finally {
            if (button) button.disabled = !(lastTargetBotSplitData?.active_bots || []).includes(bot)
                || !Number(lastTargetBotSplitData?.counts?.[bot] || 0);
        }
    };

    if (exportProfilesButton) exportProfilesButton.addEventListener('click', () => exportActive('/admin/export/profiles-json', 'refract-profiles', '.json'));
    if (exportStellarProfilesButton) exportStellarProfilesButton.addEventListener('click', () => exportActive('/admin/export/profiles-stellar-json', 'stellar-profiles', '.json'));
    if (exportShikariProfilesButton) exportShikariProfilesButton.addEventListener('click', () => exportActive('/admin/export/profiles-shikari-csv', 'shikari-profiles', '.csv'));
    if (exportPolarProfilesButton) exportPolarProfilesButton.addEventListener('click', () => exportActive('/admin/export/profiles-polar-json', 'polar-profiles', '.json'));
    if (exportValorProfilesButton) exportValorProfilesButton.addEventListener('click', () => exportActive('/admin/export/profiles-valor-json', 'valor-profiles', '.json'));
    if (exportAccountsButton) exportAccountsButton.addEventListener('click', () => exportActive('/admin/export/accounts-txt', 'shikari-accounts', '.csv'));
    if (exportStellarAmazonAccountsButton) exportStellarAmazonAccountsButton.addEventListener('click', exportActiveStellarAmazonAccounts);
    if (exportCostcoAccountsButton) exportCostcoAccountsButton.addEventListener('click', exportActiveCostcoAccounts);
    if (exportGmailButton) exportGmailButton.addEventListener('click', () => exportActive('/admin/export/gmail-imap-txt', 'shikari-imap', '.csv'));
    targetBotSplitExportButtons.forEach((button) => {
        button.addEventListener('click', () => exportTargetBotSplit(button.dataset.targetBotSplitExport));
    });
    targetBotSplitActiveInputs.forEach((input) => {
        input.addEventListener('change', () => {
            if (targetBotSplitMessage) targetBotSplitMessage.textContent = 'Weekly bot selection changed. Click Save Weekly Bots & Rebalance to apply it and create the new lists.';
        });
    });
    if (targetBotSplitRebalanceButton) targetBotSplitRebalanceButton.addEventListener('click', async () => {
        if (!targetBotSplitIsAvailable()) return;
        const activeBots = [...targetBotSplitActiveInputs]
            .filter((input) => input.checked)
            .map((input) => input.dataset.targetBotSplitActive)
            .filter((bot) => targetBotOrder.includes(bot));
        if (!activeBots.length) {
            alert('Select at least one bot for this week.');
            return;
        }
        const activeNames = activeBots.map((bot) => targetBotLabels[bot]).join(', ');
        const description = activeBots.length === 1
            ? `All of your Target profiles will go into one ${activeNames} list.`
            : `Your Target profiles will be divided evenly across ${activeBots.length} lists: ${activeNames}.`;
        if (!window.confirm(`${description} Save this weekly setup and replace the current split?`)) return;
        targetBotSplitRebalanceButton.disabled = true;
        try {
            const data = await authJSON(API + '/admin/target-bot-split/rebalance', {
                method: 'POST',
                body: JSON.stringify({ active_bots: activeBots })
            });
            renderTargetBotSplit(data);
            if (targetBotSplitMessage) {
                const names = (data.active_bots || []).map((bot) => targetBotLabels[bot]).join(', ');
                targetBotSplitMessage.textContent = `${Number(data.total_profiles || 0)} Target profiles were rebalanced and saved for ${names}. Download each active list before this week's run.`;
            }
        } catch (err) {
            alert(err.message || 'Could not rebalance your Target profiles.');
        } finally {
            targetBotSplitRebalanceButton.disabled = false;
        }
    });

    const load = async () => {
        panel.innerHTML = '<div class="empty-card"><p>Loading store run status...</p></div>';
        const params = new URLSearchParams();
        if (storeFilter.value) params.set('site', storeFilter.value);
        const selectedAudience = userFilter.value;
        if (selectedAudience === ALL_EXCEPT_CURRENT_USER) params.set('exclude_current_user', '1');
        else if (selectedAudience === RAFFLE_EXPORT) {
            // Raffle Export is an export audience, not a database user. Load the
            // normal Target status table while keeping the special option selected.
        }
        else if (selectedAudience) params.set('user_id', selectedAudience);
        try {
            const data = await authJSON(API + '/admin/store-run-status' + (params.toString() ? `?${params.toString()}` : ''));
            lastData = data;
            const users = Array.isArray(data.users) ? data.users : [];
            // A selected-user request returns only that user. Merge that fresh row
            // into the full selector cache so the banner and dropdown immediately
            // use the same post-acknowledgment sync state as the table.
            const mergeUserCache = window.ProfileSyncState?.mergeUserCache;
            if (typeof mergeUserCache === 'function') {
                optionUsers = mergeUserCache(optionUsers, users, !selectedAudience);
            } else {
                const merged = new Map((!selectedAudience ? [] : optionUsers).map((user) => [String(user.id), user]));
                users.forEach((user) => merged.set(String(user.id), user));
                optionUsers = [...merged.values()];
            }
            lastUsers = users;
            renderUserOptions(optionUsers);
            if (params.get('exclude_current_user') === '1') userFilter.value = ALL_EXCEPT_CURRENT_USER;
            else if (selectedAudience === RAFFLE_EXPORT) userFilter.value = RAFFLE_EXPORT;
            else if (params.get('user_id')) userFilter.value = params.get('user_id');
            const activeSummary = STORE_RUN_STATUS_OPTIONS.map((store) => `${store.label}: ${Number(data.summary?.[store.site] || 0)} active`).join(' • ');
            if (summary) summary.textContent = activeSummary;
            updateProfileSyncBanner();
            await loadTargetBotSplit();

            if (!users.length) {
                panel.innerHTML = '<div class="empty-card"><p>No users found for this filter.</p></div>';
                return;
            }

            if (!storeFilter.value && !userFilter.value) {
                const storeTotals = STORE_RUN_STATUS_OPTIONS.map((store) => {
                    let assignedProfiles = 0;
                    let activeAssignedProfiles = 0;
                    let newestRunChange = null;
                    let newestProfileChange = null;
                    users.forEach((user) => {
                        const row = (user.stores || []).find((item) => item.site === store.site);
                        if (!row) return;
                        assignedProfiles += Number(row.profile_count || 0);
                        if (row.is_enabled) activeAssignedProfiles += Number(row.profile_count || 0);
                        if (row.updated_at && (!newestRunChange || new Date(row.updated_at) > new Date(newestRunChange))) newestRunChange = row.updated_at;
                        if (row.profile_updated_at && (!newestProfileChange || new Date(row.profile_updated_at) > new Date(newestProfileChange))) newestProfileChange = row.profile_updated_at;
                    });
                    return { store, assignedProfiles, activeAssignedProfiles, newestRunChange, newestProfileChange, activeUsers: Number(data.summary?.[store.site] || 0) };
                });

                panel.innerHTML = `
                    <table class="admin-table">
                        <thead>
                            <tr>
                                <th>Store</th>
                                <th>Active Users</th>
                                <th>Active Assigned Profiles</th>
                                <th>Total Assigned Profiles</th>
                                <th>Newest Run Change</th>
                                <th>Newest Profile Change</th>
                            </tr>
                        </thead>
                        <tbody>${storeTotals.map((row) => `
                            <tr>
                                <td>${escapeHTML(row.store.label)}</td>
                                <td>${row.activeUsers}</td>
                                <td>${row.activeAssignedProfiles}</td>
                                <td>${row.assignedProfiles}</td>
                                <td>${escapeHTML(formatDateTimeShort(row.newestRunChange))}</td>
                                <td>${escapeHTML(formatDateTimeShort(row.newestProfileChange))}</td>
                            </tr>
                        `).join('')}</tbody>
                    </table>
                    <div class="banner banner-soft" style="margin-top:12px;">
                        <strong>Export active profiles</strong>
                        <p class="subtle-text">Choose a specific store above, then use the export buttons. The export will include only users with that store marked Active.</p>
                    </div>
                `;
                return;
            }

            const rows = [];
            users.forEach((user) => {
                (user.stores || []).forEach((store) => {
                    rows.push(`
                        <tr>
                            <td>${escapeHTML(user.user_display || user.email || 'User')}</td>
                            <td>${escapeHTML(store.label)}</td>
                            <td><span class="status-pill ${store.is_enabled ? 'status-success' : 'status-muted'}">${store.is_enabled ? 'Active' : 'Paused'}</span></td>
                            <td>${Number(store.profile_count || 0)}</td>
                            <td>${escapeHTML(formatDateTimeShort(store.updated_at))}</td>
                            <td>${escapeHTML(formatDateTimeShort(store.profile_updated_at || store.changed_at))}</td>
                            <td><span class="status-pill ${store.changed_since_acknowledged ? 'status-danger' : 'status-success'}">${store.changed_since_acknowledged ? '🔴 Needs update' : '🟢 Synced'}</span></td>
                        </tr>
                    `);
                });
            });

            panel.innerHTML = `
                <table class="admin-table">
                    <thead>
                        <tr>
                            <th>User</th>
                            <th>Store</th>
                            <th>Run Status</th>
                            <th>Assigned Profiles</th>
                            <th>Run Status Changed</th>
                            <th>Profile Changed</th>
                            <th>Profile Sync</th>
                        </tr>
                    </thead>
                    <tbody>${rows.join('')}</tbody>
                </table>
            `;
        } catch (err) {
            panel.innerHTML = `<div class="empty-card"><p>${escapeHTML(err.message || 'Could not load store run status.')}</p></div>`;
        }
    };

    storeFilter.addEventListener('change', load);
    userFilter.addEventListener('change', () => {
        if (userFilter.value === RAFFLE_EXPORT) storeFilter.value = 'target';
        load();
    });
    if (acknowledgeButton) acknowledgeButton.addEventListener('click', async () => {
        if (userFilter.value === ALL_EXCEPT_CURRENT_USER || userFilter.value === RAFFLE_EXPORT) {
            alert('Choose one specific user before marking profiles updated. Combined export options do not acknowledge every user at once.');
            return;
        }
        if (!storeFilter.value || !userFilter.value) {
            alert('Choose one store and one user first. Export their current profiles before marking them updated.');
            return;
        }
        acknowledgeButton.disabled = true;
        try {
            const selectedUser = (lastData?.users || []).find((user) => String(user.id) === String(userFilter.value));
            const selectedStore = (selectedUser?.stores || []).find((store) => store.site === storeFilter.value);
            await authJSON(API + '/admin/profile-sync-status/acknowledge', {
                method: 'POST',
                body: JSON.stringify({
                    site: storeFilter.value,
                    user_id: userFilter.value,
                    profile_count: Number(selectedStore?.profile_count || 0),
                    is_enabled: !!selectedStore?.is_enabled
                })
            });
            await load();
        } catch (err) {
            alert(err.message || 'Could not mark profiles updated.');
        } finally {
            acknowledgeButton.disabled = false;
        }
    });
    if (refreshButton) refreshButton.addEventListener('click', load);
    await load();
}

async function loadTargetExtraAccountStatus() {
    const panel = document.getElementById('targetExtraAccountsPanel');
    const optIn = document.getElementById('targetExtraAccountsOptIn');
    const saveButton = document.getElementById('saveTargetExtraAccountsPreference');
    const message = document.getElementById('targetExtraAccountsMessage');
    const assigned = document.getElementById('targetExtraAccountsAssigned');
    if (!panel || !optIn || !saveButton || !message || !assigned) return;

    if (!optIn.dataset.targetExtraBound) {
        optIn.dataset.targetExtraBound = '1';
        saveButton.addEventListener('click', async () => {
            saveButton.disabled = true;
            message.textContent = 'Saving your preference...';
            try {
                await authJSON(API + '/target-extra-accounts/preference', {
                    method: 'PUT',
                    body: JSON.stringify({ opted_in: optIn.checked })
                });
                message.textContent = optIn.checked
                    ? 'Saved. You will be included in the next admin distribution round, and your share will be balanced across all of your Target addresses.'
                    : 'You are opted out. Your extra Target account assignments were released.';
                await loadTargetExtraAccountStatus();
            } catch (error) {
                message.textContent = error.message || 'Could not save the extra-account preference.';
            } finally {
                saveButton.disabled = false;
            }
        });
    }

    try {
        message.textContent = 'Loading extra Target account status...';
        const data = await authJSON(API + '/target-extra-accounts/status');
        const profiles = Array.isArray(data.target_profiles) ? data.target_profiles : [];
        optIn.checked = !!data.opted_in;
        const assignments = Array.isArray(data.assignments) ? data.assignments.filter((row) => row.status === 'available') : [];
        if (assignments.length) {
            assigned.innerHTML = assignments.map((row, index) => `
                <div class="target-extra-assignment-list__item">
                    <strong>${index + 1}. ${escapeHTML(row.email || 'Assigned Target account')}</strong>
                    <span>${escapeHTML(row.profile_name || 'Target profile')} · ${escapeHTML(row.address_label || 'Saved Target address')}</span>
                </div>
            `).join('');
        } else {
            assigned.innerHTML = '<div class="empty-card"><p>No extra Target accounts are assigned yet.</p></div>';
        }
        if (!profiles.length) {
            message.textContent = 'Create or assign at least one Target profile before opting in.';
            optIn.disabled = true;
            saveButton.disabled = true;
        } else if (data.opted_in) {
            const addressCount = Number(data.address_count || 0);
            message.textContent = `${Number(data.assigned_count || 0)} extra Target account${Number(data.assigned_count || 0) === 1 ? '' : 's'} assigned across ${addressCount} saved Target address${addressCount === 1 ? '' : 'es'}.`;
        } else {
            message.textContent = 'You are not currently opted in.';
        }
    } catch (error) {
        message.textContent = error.message || 'Could not load extra Target accounts.';
        assigned.innerHTML = '';
    }
}

async function initTargetExtraAccountsAdmin() {
    const nav = document.getElementById('targetExtraAccountsAdminNav');
    const pane = document.getElementById('targetExtraAccountsAdminPane');
    if (!nav || !pane) return;
    if (!isSuperAdmin()) {
        nav.style.display = 'none';
        return;
    }
    nav.style.display = '';

    const importText = document.getElementById('targetExtraAccountsImportText');
    const importButton = document.getElementById('importTargetExtraAccountsButton');
    const fillButton = document.getElementById('fillTargetExtraAccountsButton');
    const cycleButton = document.getElementById('newTargetExtraAccountsCycleButton');
    const limitInput = document.getElementById('targetExtraMaxPerProfile');
    const saveLimitButton = document.getElementById('saveTargetExtraAssignmentLimitButton');
    const refreshButton = document.getElementById('refreshTargetExtraAccountsAdmin');
    const message = document.getElementById('targetExtraAccountsAdminMessage');
    const stats = document.getElementById('targetExtraAccountsStats');
    const usersPanel = document.getElementById('targetExtraAccountsUsers');
    const inventoryPanel = document.getElementById('targetExtraAccountsInventory');
    const raffleAccountSelect = document.getElementById('targetRaffleAccountSelect');
    const raffleUserSelect = document.getElementById('targetRaffleUserSelect');
    const raffleLinkButton = document.getElementById('linkTargetRaffleCheckoutButton');
    const raffleMessage = document.getElementById('targetRaffleCheckoutMessage');
    const raffleLinksPanel = document.getElementById('targetRaffleCheckoutLinks');
    const raffleRecentPanel = document.getElementById('targetRaffleCheckoutRecent');
    let savedProfileLimit = 3;

    const setBusy = (busy) => [importButton, fillButton, cycleButton, saveLimitButton, refreshButton, raffleLinkButton].forEach((button) => { if (button) button.disabled = busy; });
    const render = (data) => {
        const counts = data?.counts || {};
        const settings = data?.settings || {};
        const profileLimit = Math.max(1, Number(settings.max_assignments_per_profile || 3));
        savedProfileLimit = profileLimit;
        if (limitInput) limitInput.value = String(profileLimit);
        const users = Array.isArray(data?.users) ? data.users : [];
        const optedInProfileCount = users.filter((user) => user.opted_in).reduce((total, user) => total + Number(user.target_profile_count || 0), 0);
        stats.innerHTML = [
            ['Pool', counts.total || 0], ['Enabled', counts.available || 0], ['Assigned', counts.assigned || 0],
            ['Open', counts.unassigned || 0], ['Opted in', counts.opted_in_users || 0],
            ['Cap / profile', profileLimit], ['Current capacity', optedInProfileCount * profileLimit]
        ].map(([label, value]) => `<div class="stat-card"><span class="stat-label">${escapeHTML(label)}</span><strong class="stat-value">${Number(value)}</strong></div>`).join('');

        usersPanel.innerHTML = users.length ? `<table class="admin-table"><thead><tr><th>User</th><th>Opted In</th><th>Assigned</th><th>Capacity</th><th>Target Addresses</th><th>Address Distribution</th></tr></thead><tbody>${users.map((user) => `
            <tr><td>${escapeHTML(user.user_display || user.user_email || 'User')}</td><td>${user.opted_in ? 'Yes' : 'No'}</td>
            <td>${Number(user.assigned_count || 0)}</td><td>${user.opted_in ? Number(user.target_profile_count || 0) * profileLimit : 0}</td><td>${Number(user.target_address_count || 0)} (${Number(user.target_profile_count || 0)} profiles)</td>
            <td>${(Array.isArray(user.assigned_by_address) ? user.assigned_by_address : []).map((row) => `${Number(row.assigned_count || 0)} × ${escapeHTML(row.address_label || 'Saved Target address')}`).join('<br>') || '—'}</td></tr>
        `).join('')}</tbody></table>` : '<div class="empty-card"><p>No users have saved an extra Target account preference.</p></div>';

        const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
        inventoryPanel.innerHTML = accounts.length ? `<table class="admin-table"><thead><tr><th>Target Login</th><th>Status</th><th>Assigned User</th><th>Assigned</th><th>Action</th></tr></thead><tbody>${accounts.map((account) => `
            <tr><td>${escapeHTML(account.email || '')}</td><td>${escapeHTML(account.status || '')}</td><td>${escapeHTML(account.assigned_user || 'Open')}</td>
            <td>${account.assigned_at ? escapeHTML(formatDateTimeShort(account.assigned_at)) : '—'}</td><td><button class="btn" type="button" data-target-extra-account-status="${account.status === 'available' ? 'disabled' : 'available'}" data-target-extra-account-id="${escapeHTML(account.id)}">${account.status === 'available' ? 'Disable' : 'Enable'}</button></td></tr>
        `).join('')}</tbody></table>` : '<div class="empty-card"><p>No extra Target accounts have been imported.</p></div>';
        inventoryPanel.querySelectorAll('[data-target-extra-account-id]').forEach((button) => {
            button.addEventListener('click', async () => {
                setBusy(true);
                try {
                    const next = await authJSON(API + `/admin/target-extra-accounts/${encodeURIComponent(button.dataset.targetExtraAccountId)}/status`, {
                        method: 'PATCH', body: JSON.stringify({ status: button.dataset.targetExtraAccountStatus })
                    });
                    render(next);
                    await loadRaffleCheckoutLinks();
                    message.textContent = 'Target account status updated.';
                } catch (error) { message.textContent = error.message; }
                finally { setBusy(false); }
            });
        });
    };

    const renderRaffleCheckoutLinks = (data) => {
        const selectedAccount = raffleAccountSelect?.value || '';
        const selectedUser = raffleUserSelect?.value || '';
        const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
        const websiteUsers = Array.isArray(data?.users) ? data.users : [];
        const activeLinks = Array.isArray(data?.active_links) ? data.active_links : [];
        const recentLinks = Array.isArray(data?.recent_links) ? data.recent_links : [];

        if (raffleAccountSelect) {
            raffleAccountSelect.innerHTML = '<option value="">Choose a Target email</option>' + accounts.map((account) =>
                `<option value="${escapeHTML(account.email || '')}">${escapeHTML(account.label || account.email || '')} · ${escapeHTML(account.current_owner || '')}</option>`
            ).join('');
            if (accounts.some((account) => account.email === selectedAccount)) raffleAccountSelect.value = selectedAccount;
        }
        if (raffleUserSelect) {
            raffleUserSelect.innerHTML = '<option value="">Choose a website user</option>' + websiteUsers.map((user) =>
                `<option value="${escapeHTML(user.id || '')}">${escapeHTML(user.display || user.email || 'Website user')} · ${escapeHTML(user.email || '')} (${escapeHTML(user.role || 'user')})</option>`
            ).join('');
            if (websiteUsers.some((user) => String(user.id) === selectedUser)) raffleUserSelect.value = selectedUser;
        }

        if (raffleLinksPanel) {
            raffleLinksPanel.innerHTML = activeLinks.length
                ? `<h3>Waiting for checkout</h3><table class="admin-table"><thead><tr><th>Winning Target Email</th><th>Website User</th><th>Linked</th><th>Action</th></tr></thead><tbody>${activeLinks.map((link) => `
                    <tr><td>${escapeHTML(link.account_email || '')}</td><td>${escapeHTML(link.user_display || link.user_email || 'User')}<br><span class="subtle-text">${escapeHTML(link.user_email || '')}</span></td>
                    <td>${link.linked_at ? escapeHTML(formatDateTimeShort(link.linked_at)) : '—'}</td><td><button class="btn btn-danger" type="button" data-release-target-raffle-link="${escapeHTML(link.account_email || '')}">Remove Link</button></td></tr>
                `).join('')}</tbody></table>`
                : '<div class="empty-card"><p>No raffle checkout links are waiting. Choose an account and user above before checkout.</p></div>';
            raffleLinksPanel.querySelectorAll('[data-release-target-raffle-link]').forEach((button) => {
                button.addEventListener('click', async () => {
                    setBusy(true);
                    if (raffleMessage) raffleMessage.textContent = 'Removing the one-time raffle checkout link...';
                    try {
                        const next = await authJSON(API + '/admin/target-raffle-checkout-links/release', {
                            method: 'POST',
                            body: JSON.stringify({ account_email: button.dataset.releaseTargetRaffleLink })
                        });
                        renderRaffleCheckoutLinks(next);
                        if (raffleMessage) raffleMessage.textContent = 'Raffle checkout link removed. Normal account ownership will be used.';
                    } catch (error) {
                        if (raffleMessage) raffleMessage.textContent = error.message || 'Could not remove the raffle checkout link.';
                    } finally { setBusy(false); }
                });
            });
        }

        if (raffleRecentPanel) {
            raffleRecentPanel.innerHTML = recentLinks.length
                ? `<details><summary>Recent completed or removed links (${recentLinks.length})</summary><table class="admin-table"><thead><tr><th>Target Email</th><th>User</th><th>Result</th><th>When</th></tr></thead><tbody>${recentLinks.map((link) => `
                    <tr><td>${escapeHTML(link.account_email || '')}</td><td>${escapeHTML(link.user_display || link.user_email || 'User')}</td><td>${escapeHTML(link.status || '')}${link.consumed_external_order_id ? `<br><span class="subtle-text">Order ${escapeHTML(link.consumed_external_order_id)}</span>` : ''}</td>
                    <td>${escapeHTML(formatDateTimeShort(link.consumed_at || link.released_at || link.linked_at || ''))}</td></tr>
                `).join('')}</tbody></table></details>`
                : '';
        }
    };

    const loadRaffleCheckoutLinks = async () => {
        const data = await authJSON(API + '/admin/target-raffle-checkout-links');
        renderRaffleCheckoutLinks(data);
        return data;
    };

    const load = async () => {
        setBusy(true);
        message.textContent = 'Loading Target extra accounts...';
        try {
            const [data, raffleData] = await Promise.all([
                authJSON(API + '/admin/target-extra-accounts'),
                authJSON(API + '/admin/target-raffle-checkout-links')
            ]);
            render(data);
            renderRaffleCheckoutLinks(raffleData);
            message.textContent = 'Target extra-account pool loaded. Passwords remain hidden.';
        } catch (error) { message.textContent = error.message || 'Could not load the Target account pool.'; }
        finally { setBusy(false); }
    };
    const distribute = async (mode) => {
        const profileLimit = savedProfileLimit;
        if (mode === 'new_cycle' && !confirm(`Start a new assignment round with a maximum of ${profileLimit} extra account${profileLimit === 1 ? '' : 's'} per profile? Current assignments will be released and redistributed within that cap. Historical orders will keep their original owner.`)) return;
        setBusy(true);
        message.textContent = mode === 'new_cycle' ? 'Starting a new assignment round...' : 'Filling open spots...';
        try {
            const result = await authJSON(API + '/admin/target-extra-accounts/distribute', { method: 'POST', body: JSON.stringify({ mode }) });
            render(result.snapshot);
            await loadRaffleCheckoutLinks();
            message.textContent = `Assigned ${Number(result.assigned || 0)}, preserved ${Number(result.preserved || 0)}, released ${Number(result.released || 0)}. Limit: ${Number(result.max_assignments_per_profile || profileLimit)} per profile. ${Number(result.unassigned || 0)} enabled accounts remain open.`;
        } catch (error) { message.textContent = error.message || 'Could not distribute Target accounts.'; }
        finally { setBusy(false); }
    };

    if (!pane.dataset.targetExtraAdminBound) {
        pane.dataset.targetExtraAdminBound = '1';
        refreshButton?.addEventListener('click', load);
        fillButton?.addEventListener('click', () => distribute('fill'));
        cycleButton?.addEventListener('click', () => distribute('new_cycle'));
        raffleLinkButton?.addEventListener('click', async () => {
            const accountEmail = String(raffleAccountSelect?.value || '').trim();
            const userId = String(raffleUserSelect?.value || '').trim();
            if (!accountEmail || !userId) return alert('Choose the winning Target email and the website user who should receive this checkout.');
            setBusy(true);
            if (raffleMessage) raffleMessage.textContent = 'Linking the next successful checkout...';
            try {
                const next = await authJSON(API + '/admin/target-raffle-checkout-links', {
                    method: 'POST',
                    body: JSON.stringify({ account_email: accountEmail, user_id: userId })
                });
                renderRaffleCheckoutLinks(next);
                if (raffleMessage) raffleMessage.textContent = 'Ready. The next successful Target checkout on this email will charge and appear for the selected user, then the link will clear automatically.';
            } catch (error) {
                if (raffleMessage) raffleMessage.textContent = error.message || 'Could not link the raffle checkout.';
            } finally { setBusy(false); }
        });
        saveLimitButton?.addEventListener('click', async () => {
            const requestedLimit = Number.parseInt(limitInput?.value || '', 10);
            if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 10) {
                return alert('Enter a maximum between 1 and 10 accounts per profile.');
            }
            setBusy(true);
            message.textContent = 'Saving the per-profile assignment limit...';
            try {
                const next = await authJSON(API + '/admin/target-extra-accounts/settings', {
                    method: 'PATCH', body: JSON.stringify({ max_assignments_per_profile: requestedLimit })
                });
                render(next);
                await loadRaffleCheckoutLinks();
                message.textContent = `Assignment limit saved at ${requestedLimit} extra Target account${requestedLimit === 1 ? '' : 's'} per profile. Use Fill Open Spots or Start New Assignment Round to apply it.`;
            } catch (error) { message.textContent = error.message || 'Could not save the assignment limit.'; }
            finally { setBusy(false); }
        });
        importButton?.addEventListener('click', async () => {
            if (!String(importText?.value || '').trim()) return alert('Paste at least one account as email:password.');
            setBusy(true);
            message.textContent = 'Checking duplicates and encrypting new Target accounts...';
            try {
                const result = await authJSON(API + '/admin/target-extra-accounts/import', {
                    method: 'POST', body: JSON.stringify({ accounts_text: importText.value })
                });
                if (importText) importText.value = '';
                render(result.snapshot);
                await loadRaffleCheckoutLinks();
                const skipped = Number(result.skipped_existing_pool?.length || 0) + Number(result.skipped_existing_target_profiles?.length || 0) + Number(result.duplicate_input?.length || 0);
                message.textContent = `Imported ${Number(result.inserted || 0)} account${Number(result.inserted || 0) === 1 ? '' : 's'}. Skipped ${skipped} duplicate${skipped === 1 ? '' : 's'} and ${Number(result.invalid?.length || 0)} invalid line${Number(result.invalid?.length || 0) === 1 ? '' : 's'}.`;
            } catch (error) { message.textContent = error.message || 'Could not import Target accounts.'; }
            finally { setBusy(false); }
        });
    }
    await load();
}


document.addEventListener("DOMContentLoaded", async () => {
    if (!requireAuthForPrivatePages()) return;
    try {
        if (token()) { await refreshCurrentUserFromServer(); }
    } catch (_) { }
    try { syncSuperAdminStorefrontLink(); } catch (_) { }
    try { await loadPublicCountdowns(); } catch (_) { }

    if (
        document.getElementById("dashboard") ||
        document.getElementById("targetProfilesPanel") ||
        document.getElementById("walmartProfilesPanel") ||
        document.getElementById("samsclubProfilesPanel") ||
        document.getElementById("costcoProfilesPanel") ||
        document.getElementById("amazonProfilesPanel") ||
        document.getElementById("generalProfilesPanel") ||
        document.getElementById("raffleProfilesPanel")
    ) {
        try { await loadDashboardRetailerPaymentAlerts(); } catch (err) { console.error('Retailer payment alerts failed:', err); }
        if (!dashboardPaymentAlertTimer) dashboardPaymentAlertTimer = setInterval(() => loadDashboardRetailerPaymentAlerts().catch(err => showDashboardPaymentAlertFailure(err.message)), 60000);
        initUserDashboardNavigation();
        await loadProfiles();
        try { await loadTargetExtraAccountStatus(); } catch (err) { console.error('Target extra-account status failed:', err); }
        try { await loadStoreRunStatusPanel(); } catch (err) { console.error("Store run status failed:", err); }
        try { await loadStoreProductPanels(); } catch (err) { console.error("Store products failed:", err); }
        try { await loadTargetCheckoutListsForUser(); } catch (err) { console.error("Target checkout lists failed:", err); }
        try { await loadCreditsBalance(); } catch (_) { }
        try { await loadUserActivity(); } catch (_) { }
        try { await initGuidedSetup(); } catch (err) { console.error("Guided setup failed:", err); }
    }

    if (document.getElementById("profileForm")) {
        await loadProfileEditor();
    }

    if (document.querySelector('[data-admin-nav]')) {
        initAdminSidebar();
        initAstralProductGroups();
        try { await initTargetExtraAccountsAdmin(); } catch (err) { console.error('Target extra-account admin failed:', err); }
    }

    if (document.getElementById("inviteTableBody")) {
        setupInviteControls();
        try { await loadOwnerAdminFilter(); } catch (_) { }
        try { await loadExportAccounts(); } catch (_) { }
        try { await loadInvites(1); } catch (_) { }
        try { await loadUsers(1); } catch (_) { }
        try { updateExportCount(); } catch (_) { }
        try { await initCountdownManager(); } catch (_) { }
        try { await initCatalogTools(); } catch (_) { }
        try { initProductSelectionAdminTools(); } catch (_) { }
        try { initTargetCheckoutListAdmin(); } catch (_) { }
        try { await loadCreditsAdminPane(); } catch (_) { }
        try { await loadWebhookSettings(); } catch (_) { }
        try { await loadAnnouncementSettings(); } catch (_) { }
        try { await loadSuccessNetwork(); } catch (_) { }
        try { await initAdminStoreRunStatus(); } catch (_) { }
    }
    if (document.getElementById('userDiscordHandle')) {
        try { await loadUserSettings(); } catch (_) { }
    }
    if (document.getElementById('customCreditsAmount')) {
        try { await loadCreditsBalance(); } catch (_) { }
    }
    try { await initSkuRequestForm(); } catch (_) { }
});


/* ================= FORGOT / RESET PASSWORD ================= */

const forgotPasswordForm = document.getElementById("forgotPasswordForm");
if (forgotPasswordForm) {
    forgotPasswordForm.onsubmit = async (e) => {
        e.preventDefault();
        try {
            const res = await fetch(API + "/auth/forgot-password", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ email: document.getElementById("email").value })
            });
            const data = await res.json();
            const msg = document.getElementById("error");
            msg.innerText = data.error || data.message || "If this email exists, a reset link has been sent.";
            msg.className = data.error ? "error-text" : "success-text";
        } catch {
            const msg = document.getElementById("error");
            msg.innerText = "Could not connect to the server.";
            msg.className = "error-text";
        }
    };
}

const resetPasswordForm = document.getElementById("resetPasswordForm");
if (resetPasswordForm) {
    const resetMessage = document.getElementById("error");
    const resetSubmitButton = resetPasswordForm.querySelector('button[type="submit"]');
    if (!pagePasswordResetToken) {
        resetMessage.innerText = "This password-reset link is missing or expired. Request a new reset email and open the newest link.";
        resetMessage.className = "error-text";
        if (resetSubmitButton) resetSubmitButton.disabled = true;
    }
    resetPasswordForm.onsubmit = async (e) => {
        e.preventDefault();
        try {
            const tokenValue = pagePasswordResetToken || capturePasswordResetToken();
            if (!tokenValue) {
                resetMessage.innerText = "This password-reset link is missing or expired. Request a new reset email and open the newest link.";
                resetMessage.className = "error-text";
                return;
            }
            const res = await fetch(API + "/auth/reset-password", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    token: tokenValue,
                    newPassword: document.getElementById("newPassword").value
                })
            });
            const data = await res.json();
            const msg = document.getElementById("error");
            msg.innerText = data.error || "Password reset successful. You can now log in.";
            msg.className = data.error ? "error-text" : "success-text";
            if (!data.error) {
                sessionStorage.removeItem(PASSWORD_RESET_SESSION_KEY);
                setTimeout(() => { window.location = "login.html"; }, 1200);
            } else if (/invalid|expired/i.test(String(data.error || ''))) {
                sessionStorage.removeItem(PASSWORD_RESET_SESSION_KEY);
            }
        } catch {
            const msg = document.getElementById("error");
            msg.innerText = "Could not connect to the server.";
            msg.className = "error-text";
        }
    };
}

// Toggle explanatory help text blocks such as Gmail app password guidance.
document.addEventListener('click', (event) => {
    const helpButton = event.target.closest('[data-toggle-help]');
    if (!helpButton) return;
    const helpId = helpButton.getAttribute('data-toggle-help');
    const helpEl = helpId ? document.getElementById(helpId) : null;
    if (helpEl) helpEl.hidden = !helpEl.hidden;
});


async function loadWebhookParserRules() {
    const container = document.getElementById('webhookParserRules');
    if (!container) return;
    try {
        container.textContent = 'Loading parser rules...';
        const data = await authJSON(API + '/admin/webhooks/parser-rules');
        const items = Array.isArray(data.items) ? data.items : [];
        if (!items.length) {
            container.innerHTML = '<div class="subtle-text">No parser rules saved yet.</div>';
            return;
        }
        container.innerHTML = `<div style="overflow:auto;"><table class="admin-table"><thead><tr><th>Label</th><th>Bot</th><th>Store</th><th>Type</th><th>Admin Fields</th><th>Super Admin Fields</th><th>Sample</th><th>Actions</th></tr></thead><tbody>${items.map((item) => `<tr><td>${escapeHtml(item.label || '-')}</td><td>${escapeHtml(item.bot || '-')}</td><td>${escapeHtml(item.site || '-')}</td><td>${escapeHtml(item.event_type || '-')}</td><td>${escapeHtml((item.admin_fields || []).join(', '))}</td><td>${escapeHtml((item.super_admin_fields || []).join(', '))}</td><td><details><summary>Raw sample</summary><pre style="white-space:pre-wrap;max-width:520px;">${escapeHtml(JSON.stringify(item.sample_payload || {}, null, 2))}</pre></details></td><td><button class="secondary" onclick="deleteWebhookParserRule('${escapeHtml(item.id)}')">Delete</button></td></tr>`).join('')}</tbody></table></div>`;
    } catch (err) {
        container.textContent = err.message || 'Failed to load parser rules.';
    }
}

async function saveWebhookParserRule() {
    try {
        const raw = document.getElementById('parserRuleSamplePayload')?.value || '';
        let sample = null;
        if (raw.trim()) sample = JSON.parse(raw);
        const body = {
            bot: document.getElementById('parserRuleBot')?.value || '',
            site: document.getElementById('parserRuleSite')?.value || '',
            event_type: document.getElementById('parserRuleEventType')?.value || 'checkout',
            label: document.getElementById('parserRuleLabel')?.value || '',
            admin_fields: String(document.getElementById('parserRuleAdminFields')?.value || '').split(',').map(x => x.trim()).filter(Boolean),
            super_admin_fields: String(document.getElementById('parserRuleSuperFields')?.value || '').split(',').map(x => x.trim()).filter(Boolean),
            sample_payload: sample
        };
        const data = await authJSON(API + '/admin/webhooks/parser-rules', { method: 'POST', body: JSON.stringify(body) });
        if (!data.ok) throw new Error(data.error || 'Failed to save parser rule');
        document.getElementById('parserRuleSamplePayload').value = '';
        await loadWebhookParserRules();
        alert('Parser rule saved.');
    } catch (err) {
        alert(err.message || 'Failed to save parser rule. Make sure the sample payload is valid JSON.');
    }
}

async function deleteWebhookParserRule(id) {
    if (!confirm('Delete this parser rule?')) return;
    await authJSON(API + '/admin/webhooks/parser-rules/' + encodeURIComponent(id), { method: 'DELETE' });
    await loadWebhookParserRules();
}

window.addEventListener('DOMContentLoaded', () => { try { loadWebhookParserRules(); } catch (_) {} });


document.addEventListener("click", (event) => {
    const button = event.target.closest("#clearMyTargetProductSelections");
    if (button) clearMyTargetProductSelections();
});

/* ================= GUIDED SETUP + HELP CENTER ================= */
let setupWizardState = null;
let setupWizardIndex = 0;

function navigateUserDashboardPane(key) {
    const button = document.querySelector(`[data-user-nav="${CSS.escape(String(key || ''))}"]`);
    if (button) {
        button.click();
        button.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

function onboardingProfileCredentialSummary(profiles = []) {
    const assignedStores = new Set();
    const completeStores = new Set();
    const missingStores = new Set();
    profiles.forEach((profile) => {
        profileAssignedStores(profile).forEach((store) => {
            assignedStores.add(store);
            const cfg = STORE_CREDENTIAL_CONFIG[store];
            if (!cfg) return;
            if (credentialStatusForStore(profile, store) === 'Login complete') completeStores.add(store);
            else missingStores.add(store);
        });
    });
    // A store is complete if at least one assigned profile has complete credentials.
    completeStores.forEach((store) => missingStores.delete(store));
    return { assignedStores, completeStores, missingStores };
}

async function collectSetupWizardState() {
    const profiles = Array.isArray(allDashboardProfiles) && allDashboardProfiles.length
        ? allDashboardProfiles
        : await authJSON(API + '/profiles').catch(() => []);
    const [runData, targetLists] = await Promise.all([
        authJSON(API + '/store-run-status').catch(() => ({ stores: [] })),
        authJSON(API + '/target-checkout-lists').catch(() => ({ lists: [], selected_list_ids: [] }))
    ]);
    const credentialSummary = onboardingProfileCredentialSummary(profiles);
    const enabledStores = new Set((runData.stores || []).filter((row) => row.is_enabled).map((row) => row.site));
    const selectedBySite = Object.fromEntries(Object.entries(storeSelectedProductIds || {}).map(([site, set]) => [site, set instanceof Set ? set.size : 0]));
    const selectedProductCount = Object.values(selectedBySite).reduce((sum, value) => sum + Number(value || 0), 0);
    const selectedTargetListCount = Array.isArray(targetLists.selected_list_ids) ? targetLists.selected_list_ids.length : 0;
    const hasCredentials = credentialSummary.assignedStores.size === 0
        ? false
        : Array.from(credentialSummary.assignedStores).filter((store) => STORE_CREDENTIAL_CONFIG[store]).every((store) => credentialSummary.completeStores.has(store));
    const steps = [
        {
            key: 'profiles', title: 'Create your first profile', complete: profiles.length > 0,
            description: 'Add your shipping, billing, phone, email, and payment information.',
            detail: profiles.length ? `${profiles.length} profile${profiles.length === 1 ? '' : 's'} saved.` : 'No profiles have been created yet.',
            nav: 'profiles', action: 'Open Profiles'
        },
        {
            key: 'assignments', title: 'Assign stores to your profiles', complete: credentialSummary.assignedStores.size > 0,
            description: 'Choose Target, Walmart, Costco, Amazon, Pokémon Center, General, or any other store that should use each profile.',
            detail: credentialSummary.assignedStores.size ? `Assigned stores: ${Array.from(credentialSummary.assignedStores).map((s) => STORE_CREDENTIAL_CONFIG[s]?.label || s).join(', ')}.` : 'Edit a profile and select at least one store.',
            nav: 'profiles', action: 'Edit Profiles'
        },
        {
            key: 'credentials', title: 'Complete store logins, IMAP, and 2FA', complete: hasCredentials,
            description: 'Store accounts need their required login details. Pokémon Center needs only the guest-checkout email and IMAP; Costco needs its login password and IMAP.',
            detail: credentialSummary.missingStores.size ? `Missing or incomplete: ${Array.from(credentialSummary.missingStores).map((s) => STORE_CREDENTIAL_CONFIG[s]?.label || s).join(', ')}.` : (hasCredentials ? 'Required credentials are complete.' : 'Assign a store before credentials can be checked.'),
            nav: 'profiles', action: 'Add Credentials', help: true
        },
        {
            key: 'run-status', title: 'Turn stores on', complete: enabledStores.size > 0,
            description: 'Enable every store you authorize The Shore Shack to run.',
            detail: enabledStores.size ? `Active stores: ${Array.from(enabledStores).join(', ')}.` : 'All stores are currently paused.',
            nav: 'run-status', action: 'Open Run Status'
        },
        {
            key: 'products', title: 'Select products or checkout lists', complete: selectedProductCount > 0 || selectedTargetListCount > 0,
            description: 'Select the products you want targeted. Target checkout lists can add many products at once.',
            detail: `${selectedProductCount} directly selected product${selectedProductCount === 1 ? '' : 's'}${selectedTargetListCount ? ` and ${selectedTargetListCount} Target list${selectedTargetListCount === 1 ? '' : 's'}` : ''}.`,
            nav: 'target', action: 'Select Products'
        },
        {
            key: 'ready', title: 'Final account check', complete: false,
            description: 'Your account is ready when every required step above is complete.',
            detail: '', nav: 'help', action: 'Review Help Center'
        }
    ];
    steps[steps.length - 1].complete = steps.slice(0, -1).every((step) => step.complete);
    steps[steps.length - 1].detail = steps[steps.length - 1].complete
        ? 'Your core setup is complete. Keep profiles and product selections current before releases.'
        : 'Complete the orange steps above before your next release.';
    return { profiles, credentialSummary, enabledStores, selectedBySite, selectedProductCount, selectedTargetListCount, steps };
}

function renderSetupHealth(state) {
    const card = document.getElementById('setupHealthCard');
    if (!card || !state) return;
    const coreSteps = state.steps.slice(0, -1);
    const completeCount = coreSteps.filter((step) => step.complete).length;
    const percent = Math.round((completeCount / coreSteps.length) * 100);
    const ring = document.getElementById('setupProgressRing');
    if (ring) ring.style.setProperty('--setup-progress', `${percent}%`);
    const percentNode = document.getElementById('setupProgressPercent');
    if (percentNode) percentNode.textContent = `${percent}%`;
    const bar = document.getElementById('setupProgressBar');
    if (bar) bar.style.width = `${percent}%`;
    const title = document.getElementById('setupHealthTitle');
    const summary = document.getElementById('setupHealthSummary');
    if (title) title.textContent = percent === 100 ? 'Your account setup is complete' : `Account setup is ${percent}% complete`;
    if (summary) summary.textContent = percent === 100
        ? 'Everything required for the core setup is ready. Review red profile or product sync notices before releases.'
        : `${coreSteps.length - completeCount} setup step${coreSteps.length - completeCount === 1 ? '' : 's'} still need attention.`;
    const compact = document.getElementById('setupChecklistCompact');
    if (compact) compact.innerHTML = coreSteps.map((step) => `<div class="setup-check-chip ${step.complete ? 'is-complete' : 'is-incomplete'}"><span>${step.complete ? '✓' : '!'}</span><span>${escapeHTML(step.title)}</span></div>`).join('');
    const openButton = document.getElementById('openSetupWizardButton');
    if (openButton) openButton.textContent = percent === 100 ? 'Review Setup' : 'Continue Setup';
}

function renderSetupWizardStep() {
    const state = setupWizardState;
    const container = document.getElementById('setupWizardSteps');
    if (!state || !container) return;
    const steps = state.steps;
    setupWizardIndex = Math.max(0, Math.min(setupWizardIndex, steps.length - 1));
    const step = steps[setupWizardIndex];
    const percent = Math.round(((setupWizardIndex + 1) / steps.length) * 100);
    container.innerHTML = `<div class="setup-wizard-step is-active"><div class="setup-wizard-step-card">
        <p class="eyebrow">Step ${setupWizardIndex + 1} of ${steps.length}</p>
        <h3>${escapeHTML(step.title)}</h3>
        <div class="setup-wizard-status ${step.complete ? 'is-complete' : 'is-incomplete'}">${step.complete ? '✓ Complete' : 'Needs attention'}</div>
        <p>${escapeHTML(step.description)}</p>
        <p class="subtle-text">${escapeHTML(step.detail)}</p>
        ${step.key === 'credentials' ? `<ul class="setup-step-list"><li>Target, Walmart, and Sam’s Club: retailer login plus mailbox app password/IMAP.</li><li>Amazon: retailer login, permanent authenticator setup key, plus Gmail app password/IMAP or AYCD for checkout confirmation.</li><li>Never paste a temporary six-digit code into the 2FA Secret field.</li></ul>` : ''}
        <div class="setup-step-actions">
          <button class="btn btn-primary" type="button" data-setup-go="${escapeHTML(step.nav)}">${escapeHTML(step.action)}</button>
          ${step.help ? '<button class="btn" type="button" data-setup-help>Read IMAP & 2FA Help</button>' : ''}
          <button class="btn" type="button" data-refresh-setup>Refresh Check</button>
        </div>
    </div></div>`;
    const wizardBar = document.getElementById('wizardProgressBar');
    if (wizardBar) wizardBar.style.width = `${percent}%`;
    const position = document.getElementById('setupWizardPosition');
    if (position) position.textContent = `${setupWizardIndex + 1} / ${steps.length}`;
    const prev = document.getElementById('setupWizardPrevious');
    const next = document.getElementById('setupWizardNext');
    if (prev) prev.disabled = setupWizardIndex === 0;
    if (next) next.textContent = setupWizardIndex === steps.length - 1 ? 'Finish' : 'Next Step';
    container.querySelector('[data-setup-go]')?.addEventListener('click', (event) => {
        closeSetupWizard();
        navigateUserDashboardPane(event.currentTarget.dataset.setupGo);
    });
    container.querySelector('[data-setup-help]')?.addEventListener('click', () => {
        closeSetupWizard();
        navigateUserDashboardPane('help');
        setTimeout(() => document.querySelector('[data-help-keywords*="imap"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
    });
    container.querySelector('[data-refresh-setup]')?.addEventListener('click', refreshSetupWizard);
}

async function refreshSetupWizard() {
    const button = document.querySelector('[data-refresh-setup]');
    if (button) button.disabled = true;
    try {
        setupWizardState = await collectSetupWizardState();
        renderSetupHealth(setupWizardState);
        renderSetupWizardStep();
    } finally {
        if (button) button.disabled = false;
    }
}

function openSetupWizard(index = null) {
    const backdrop = document.getElementById('setupWizardBackdrop');
    if (!backdrop) return;
    if (Number.isInteger(index)) setupWizardIndex = index;
    else if (setupWizardState) setupWizardIndex = Math.max(0, setupWizardState.steps.slice(0, -1).findIndex((step) => !step.complete));
    if (setupWizardIndex < 0) setupWizardIndex = 0;
    backdrop.hidden = false;
    document.body.style.overflow = 'hidden';
    renderSetupWizardStep();
}

function closeSetupWizard() {
    const backdrop = document.getElementById('setupWizardBackdrop');
    if (backdrop) backdrop.hidden = true;
    document.body.style.overflow = '';
}

function initHelpCenter() {
    const search = document.getElementById('helpCenterSearch');
    if (search) search.addEventListener('input', () => {
        const query = search.value.trim().toLowerCase();
        document.querySelectorAll('.help-topic').forEach((topic) => {
            const haystack = `${topic.dataset.helpKeywords || ''} ${topic.textContent || ''}`.toLowerCase();
            topic.style.display = !query || haystack.includes(query) ? '' : 'none';
        });
    });
    document.querySelectorAll('.help-jump').forEach((button) => button.addEventListener('click', () => navigateUserDashboardPane(button.dataset.helpNav)));
    document.getElementById('restartSetupWizardButton')?.addEventListener('click', () => openSetupWizard(0));
    document.getElementById('openHelpCenterButton')?.addEventListener('click', () => navigateUserDashboardPane('help'));
}

async function testProfileImapConnection(store, button) {
    const prefix = `store_${store}`;
    const emailInput = document.getElementById(`${prefix}_login_email`);
    const passwordInput = document.getElementById(`${prefix}_gmail_app_password`);
    const status = document.getElementById(`${prefix}_imap_test_status`);
    const email = String(emailInput?.value || '').trim();
    const password = String(passwordInput?.value || '').replace(/\s+/g, '');

    if (!email || !password) {
        if (status) { status.textContent = 'Enter the email and Gmail app password first.'; status.style.color = '#b42318'; }
        return;
    }

    const originalText = button?.textContent || 'Test IMAP Connection';
    if (button) { button.disabled = true; button.textContent = 'Testing…'; }
    if (status) { status.textContent = 'Connecting securely to the mailbox…'; status.style.color = ''; }

    try {
        const response = await fetch(API + '/orders/imap-test', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer ' + token()
            },
            body: JSON.stringify({ email, password, profile_id: localStorage.getItem('edit') || null })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'IMAP connection failed.');
        const count = Number(data.mailbox?.messages || 0);
        if (status) {
            status.textContent = data.saved ? `✓ Connected and linked to Order Tracker: ${data.email}. Inbox contains ${count.toLocaleString()} message${count === 1 ? '' : 's'}.` : `✓ Connected to ${data.email}. Inbox contains ${count.toLocaleString()} message${count === 1 ? '' : 's'}. Save the profile, then test again to link it.`;
            status.style.color = '#067647';
        }
        if (passwordInput) passwordInput.value = password;
    } catch (error) {
        if (status) { status.textContent = `✕ ${error.message}`; status.style.color = '#b42318'; }
    } finally {
        if (button) { button.disabled = false; button.textContent = originalText; }
    }
}

document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-test-imap]');
    if (!button) return;
    event.preventDefault();
    testProfileImapConnection(button.dataset.testImap, button);
});

async function initGuidedSetup() {
    if (!document.getElementById('setupHealthCard')) return;
    initHelpCenter();
    document.getElementById('openSetupWizardButton')?.addEventListener('click', () => openSetupWizard());
    document.getElementById('closeSetupWizardButton')?.addEventListener('click', closeSetupWizard);
    document.getElementById('setupWizardBackdrop')?.addEventListener('click', (event) => { if (event.target.id === 'setupWizardBackdrop') closeSetupWizard(); });
    document.getElementById('setupWizardPrevious')?.addEventListener('click', () => { setupWizardIndex -= 1; renderSetupWizardStep(); });
    document.getElementById('setupWizardNext')?.addEventListener('click', () => {
        if (!setupWizardState) return;
        if (setupWizardIndex >= setupWizardState.steps.length - 1) { closeSetupWizard(); return; }
        setupWizardIndex += 1;
        renderSetupWizardStep();
    });
    setupWizardState = await collectSetupWizardState();
    renderSetupHealth(setupWizardState);
    const coreComplete = setupWizardState.steps.slice(0, -1).every((step) => step.complete);
    if (!coreComplete && setupWizardState.profiles.length === 0) {
        const key = 'shoreShackSetupWizardShownThisSession';
        if (!sessionStorage.getItem(key)) {
            sessionStorage.setItem(key, '1');
            setTimeout(() => openSetupWizard(), 350);
        }
    }
}


async function loadAdminOrganizations() {
    const activeUser = currentUser();
    const body = document.getElementById('organizationsTableBody');
    if (!body) return;
    if (activeUser?.role !== 'super_admin') {
        body.innerHTML = '<tr><td colspan="4">Only the super admin can manage organizations.</td></tr>';
        return;
    }
    const [usersRes, orgRes] = await Promise.all([
        fetch(API + '/admin/users?all=1&role=admin', { headers: { Authorization: 'Bearer ' + token() } }),
        fetch(API + '/admin/organizations', { headers: { Authorization: 'Bearer ' + token() } })
    ]);
    const usersPayload = await usersRes.json();
    const admins = Array.isArray(usersPayload) ? usersPayload : (usersPayload.items || []);
    const orgs = await orgRes.json();
    if (orgs.error) { body.innerHTML = `<tr><td colspan="4">${escapeHTML(orgs.error)} Run backend/sql/ADMIN_ORGANIZATIONS.sql in Supabase first.</td></tr>`; return; }
    const options = admins.map(u => `<option value="${u.id}">${escapeHTML(u.email)}</option>`).join('');
    const owner = document.getElementById('orgOwner');
    const webhookOwner = document.getElementById('orgWebhookOwner');
    if (owner) owner.innerHTML = options;
    if (webhookOwner) webhookOwner.innerHTML = options;
    const choices = document.getElementById('orgMemberChoices');
    if (choices) choices.innerHTML = admins.map(u => `<label style="display:block;margin:6px 0"><input type="checkbox" class="org-member-check" value="${u.id}"> ${escapeHTML(u.email)}</label>`).join('');
    body.innerHTML = (orgs || []).length ? orgs.map(org => {
        const ownerMember = (org.members || []).find(m => m.id === org.owner_user_id);
        const webhookMember = (org.members || []).find(m => m.id === org.webhook_owner_user_id);
        return `<tr><td>${escapeHTML(org.name)}</td><td>${escapeHTML(ownerMember?.email || org.owner_user_id)}</td><td>${escapeHTML(webhookMember?.email || org.webhook_owner_user_id)}</td><td>${(org.members || []).map(m => escapeHTML(m.email)).join('<br>')}</td></tr>`;
    }).join('') : '<tr><td colspan="4">No organizations created yet.</td></tr>';
}

async function mergeAdminOrganization() {
    const name = document.getElementById('orgName')?.value.trim();
    const owner_user_id = document.getElementById('orgOwner')?.value;
    const webhook_owner_user_id = document.getElementById('orgWebhookOwner')?.value;
    const member_user_ids = [...document.querySelectorAll('.org-member-check:checked')].map(x => x.value);
    if (!name || !owner_user_id || !webhook_owner_user_id) return alert('Enter a name, owner, and webhook source.');
    if (!member_user_ids.includes(owner_user_id)) member_user_ids.push(owner_user_id);
    if (!member_user_ids.includes(webhook_owner_user_id)) member_user_ids.push(webhook_owner_user_id);
    if (member_user_ids.length < 2) return alert('Select at least two admin accounts to merge.');
    const sourceLabel = document.getElementById('orgWebhookOwner')?.selectedOptions?.[0]?.textContent || 'selected account';
    if (!confirm(`Create ${name} and share the existing webhooks from ${sourceLabel}? No webhook URLs will be deleted or overwritten.`)) return;
    const res = await fetch(API + '/admin/organizations/merge', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ name, owner_user_id, webhook_owner_user_id, member_user_ids })
    });
    const data = await res.json();
    if (!res.ok || data.error) return alert(data.error || 'Could not merge organization.');
    alert('Organization saved. Existing webhook settings were preserved and are now shared.');
    loadAdminOrganizations();
}
