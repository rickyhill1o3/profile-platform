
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


// ===== BOXLUNCH URL HELPERS =====
function slugifyBoxLunchTitle(title = "") {
  return String(title)
    .trim()
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-boxlunch-exclusive$/, "---boxlunch-exclusive");
}

function extractBoxLunchProductIdFromImage(imageUrl = "") {
  const match = String(imageUrl).match(/\/(\d{6,})_hi\b/i);
  return match ? match[1] : "";
}

function buildBoxLunchUrl({ title = "", image = "", url = "" }) {
  if (url) return url;

  const productId = extractBoxLunchProductIdFromImage(image);
  if (productId && title) {
    const slug = slugifyBoxLunchTitle(title);
    return `https://www.boxlunch.com/product/${slug}/${productId}.html`;
  }

  if (title) {
    return `https://www.boxlunch.com/search?q=${encodeURIComponent(title)}`;
  }

  return "";
}



function slugifyProductTitle(title = "") {
  return String(title)
    .trim()
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function buildHotTopicUrl({ title = "", image = "", url = "" }) {
  if (url) return url;
  const productId = extractBoxLunchProductIdFromImage(image);
  if (productId && title) {
    const slug = slugifyProductTitle(title);
    return `https://www.hottopic.com/product/${slug}/${productId}.html`;
  }
  if (title) {
    return `https://www.hottopic.com/search?q=${encodeURIComponent(title)}`;
  }
  return "";
}

const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const nodemailer = require("nodemailer");
const bodyParser = require("body-parser");
const Stripe = require("stripe");
const cheerio = require("cheerio");
const registerProductCatalogRoutes = require("./product-catalog-routes");
const registerShopRoutes = require("./shop-routes");
const registerSuccessNetwork = require("./success-network");
const {
    RECAP_TIME_ZONE,
    checkoutEventIsSuccessful,
    buildReleaseRecapSummary,
    buildReleaseRecapGif,
    buildReleaseRecapCaption
} = require("./release-success-recap");
const { loadAstralCheckoutActivity, isAstralActivity, removeDuplicateAstralActivity } = require('./astral-checkout-activity');
const { registerOrderTracker, notifyCheckoutForOrderTracker } = require("./order-tracker");
const { registerAstralMappings } = require('./astral-order-ownership');
const { RAFFLE_WEBHOOK_HANDLER_VERSION, readShikariTargetRaffleEntry, lookupShikariRaffleProducts, raffleProductName, buildRaffleEntryDiscordMessage } = require('./shikari-raffle-entry');
const { buildShikariAccountsCsv, buildShikariImapCsv } = require("./shikari-credential-exports");
const { buildStellarAmazonAccountsText } = require("./stellar-amazon-account-export");
const { buildValorProfileExport } = require("./valor-profile-export");
const { applyExcludeCurrentUserFilter } = require("./admin-export-audience");
const { validateTargetRaffleExport, buildTargetRaffleProfiles } = require("./target-raffle-export");
const {
    TARGET_RAFFLE_CHECKOUT_LINK_PREFIX,
    normalizeTargetRaffleEmail,
    targetRaffleCheckoutLinkKey,
    buildTargetRaffleCheckoutLink,
    targetRaffleCheckoutLinkIsActiveAt,
    consumeTargetRaffleCheckoutLink,
    releaseTargetRaffleCheckoutLink
} = require("./target-raffle-checkout-links");
const { buildStellarRowsFromImportedProfiles } = require("./shikari-pokemoncenter-stellar");
const { registerMarketValueEngine } = require("./market-value-engine");
const { registerMasterProductCatalog } = require("./master-product-catalog");
const { fetchAllSupabaseRows, fetchAllSupabaseRowsInBatches } = require("./supabase-pagination");
const { buildProfileAccountsByUserStore } = require("./profile-account-summary");
const {
    buildTargetProfileOwnershipIndex,
    resolveOwnedTargetProfile,
    buildUserScopedTargetEvents
} = require("./target-profile-event-ownership");
const { deriveTargetProfileHealthState, targetAddressVersionChangeTime } = require("./target-profile-health-state");
const {
    addPokemonCenterEvent,
    buildPokemonCenterProfileIndex,
    classifyPokemonCenterProfileWebhook,
    derivePokemonCenterProfileHealthState,
    normalizePokemonCenterIdentity,
    pokemonCenterEventTime,
    resolveOwnedPokemonCenterProfile,
    summarizePokemonCenterEvents
} = require("./pokemon-center-profile-health");
const { findPokemonCheckoutOwner, pokemonCheckoutOrderNumber } = require("./pokemon-center-webhook");
const { normalizeBulkProfileState } = require("./profile-bulk-update");
const {
    MAX_EXTRA_TARGET_ACCOUNTS,
    DEFAULT_MAX_ASSIGNMENTS_PER_PROFILE,
    normalizeEmail: normalizeTargetExtraEmail,
    parseExtraTargetAccountLines,
    clampMaxAssignmentsPerProfile,
    planEvenAssignments,
    buildSyntheticTargetProfile
} = require("./target-extra-accounts");
const {
    normalizeFiveDigitZip,
    normalizedAddressKey,
    buildZipAddressBalancePlan,
    addZipScopedIdealCounts
} = require("./target-address-zip-balancer");
const {
    targetBaseStreetParts,
    sameTargetPhysicalAddress
} = require("./target-physical-address");
const {
    buildGroupedUspsRandomizationPlan,
    validateGroupedUspsRandomizationPlan
} = require("./target-usps-secondary-randomizer");
const {
    TARGET_BOT_SPLIT_BOTS,
    DEFAULT_ACTIVE_TARGET_SPLIT_BOTS,
    normalizeSplitBot,
    normalizeActiveSplitBots,
    buildBalancedTargetBotSplit,
    isSplitCurrent
} = require("./target-bot-split");
const {
    CREDIT_AUTO_PAUSE_THRESHOLD,
    STORE_REACTIVATION_MINIMUM_BALANCE,
    shouldAutoPauseStores,
    crossedAutoPauseThreshold,
    canActivateStore,
    creditsNeededForReactivation,
    shouldRestoreAfterCreditPurchase,
    isCreditLimitExemptRole,
    shouldAutoPauseStoresForRole,
    canRoleActivateStore,
    creditsNeededForRoleReactivation
} = require("./credit-run-policy");
const {
    AUTO_PAUSE_SETTING_PREFIX,
    loadCreditAutoPauseState,
    pauseStoresForCreditLimit,
    markCreditPurchaseRestorePending,
    restoreAutomaticallyPausedStores,
    forgetAutomaticallyPausedStore,
    findCreditPurchaseRecovery,
    findLegacyRecoveryWindow,
    recoverLegacyAutomaticallyPausedStores
} = require("./credit-store-lifecycle");
const supabase = require("./database");
const { encrypt, decrypt } = require("./encryption");

const app = express();
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

app.use(cors());
app.use((req, res, next) => {
    if (req.originalUrl.startsWith("/webhooks/stripe")) {
        return next();
    }
    // Refract profile exports can be much larger than Express's default 100kb JSON limit.
    // Keep Stellar unchanged, but allow larger profile-import payloads to reach /profiles/import.
    express.json({ limit: "10mb" })(req, res, next);
});
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

const phoneRegex = /^[0-9]{10}$/;
const SUPER_ADMIN_EMAIL = "theshoreshacktcg@gmail.com";


let shopRoutes = null;

// =========================
// SUPABASE DISCOUNTS SYSTEM (FINAL CLEAN)
// =========================

async function getDiscount(code) {
    const { data } = await supabase
        .from("discounts")
        .select("*")
        .eq("code", code.toUpperCase())
        .single();

    return data;
}

// CREATE (ADMIN)
app.post("/api/discounts", auth, admin, async (req, res) => {
    const d = req.body;

    const { error } = await supabase.from("discounts").insert([{
        code: d.code.toUpperCase(),
        type: d.type,
        value: Number(d.value || 0),
        usage_limit: Number(d.usage_limit || 0),
        one_time_per_user: !!d.one_time_per_user,
        expires_at: d.expires_at || null,
        min_cart_value: Number(d.min_cart_value || 0),
        active: true,
        usage_count: 0,
        used_by: []
    }]);

    if (error) return res.json({ error: error.message });

    res.json({ success: true });
});

// GET ALL (ADMIN)
app.get("/api/discounts", auth, admin, async (req, res) => {
    const { data } = await supabase.from("discounts").select("*");
    res.json(data);
});

// DELETE
app.delete("/api/discounts/:code", auth, admin, async (req, res) => {
    await supabase
        .from("discounts")
        .delete()
        .eq("code", req.params.code.toUpperCase());

    res.json({ success: true });
});

// APPLY (PUBLIC)
async function validateDiscountCode({ code, cartTotal = 0, shippingTotal = 0, email = "" }) {
    const normalizedCode = String(code || "").trim().toUpperCase();
    if (!normalizedCode) {
        return { ok: false, error: "Discount code is required" };
    }

    const d = await getDiscount(normalizedCode);

    if (!d || !d.active) {
        return { ok: false, error: "Invalid code" };
    }

    if (d.expires_at && new Date() > new Date(d.expires_at)) {
        return { ok: false, error: "Expired code" };
    }

    if (d.usage_limit && d.usage_count >= d.usage_limit) {
        return { ok: false, error: "Usage limit reached" };
    }

    const usedBy = Array.isArray(d.used_by) ? d.used_by : [];
    const normalizedEmail = String(email || "").trim().toLowerCase();
    if (d.one_time_per_user && normalizedEmail && usedBy.includes(normalizedEmail)) {
        return { ok: false, error: "Already used" };
    }

    if (Number(cartTotal || 0) < Number(d.min_cart_value || 0)) {
        return { ok: false, error: "Minimum not met" };
    }

    let discountAmount = 0;
    let shippingDiscount = 0;

    if (d.type === "percent") {
        discountAmount = Number(cartTotal || 0) * (Number(d.value || 0) / 100);
    } else if (d.type === "fixed") {
        discountAmount = Number(d.value || 0);
    } else if (d.type === "free_shipping") {
        shippingDiscount = Number(shippingTotal || 0);
    }

    discountAmount = Math.max(0, Number(discountAmount.toFixed(2)));
    shippingDiscount = Math.max(0, Number(shippingDiscount.toFixed(2)));

    return {
        ok: true,
        code: d.code,
        discount: d,
        discountAmount,
        shippingDiscount,
        totalDiscount: Number((discountAmount + shippingDiscount).toFixed(2))
    };
}

app.post("/api/discounts/apply", async (req, res) => {
    const { code, cartTotal, email, shippingTotal = 0 } = req.body;

    const d = await getDiscount(code);

    if (!d || !d.active) return res.json({ error: "Invalid code" });

    if (d.expires_at && new Date() > new Date(d.expires_at))
        return res.json({ error: "Expired code" });

    if (d.usage_limit && d.usage_count >= d.usage_limit)
        return res.json({ error: "Usage limit reached" });

    if (d.one_time_per_user && Array.isArray(d.used_by) && d.used_by.includes(email))
        return res.json({ error: "Already used" });

    if (cartTotal < d.min_cart_value)
        return res.json({ error: "Minimum not met" });

    let discountAmount = 0;
    let shippingDiscount = 0;

    if (d.type === "percent") {
        discountAmount = cartTotal * (d.value / 100);
    }

    if (d.type === "fixed") {
        discountAmount = d.value;
    }

    if (d.type === "free_shipping") {
        shippingDiscount = shippingTotal;
    }

    return res.json({
        success: true,
        code: d.code,
        discountType: d.type,
        discountAmount,
        shippingDiscount,
        totalDiscount: discountAmount + shippingDiscount
    });
});
/* ================= AUTH HELPERS ================= */


async function auth(req, res, next) {
    const header = req.headers.authorization;
    if (!header) {
        return res.status(401).json({ error: "No token" });
    }

    const token = header.split(" ")[1];

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        const { data: user, error } = await supabase
            .from("users")
            .select("*")
            .eq("id", decoded.user_id)
            .single();

        if (error || !user) {
            return res.status(401).json({ error: "User not found" });
        }

        req.user_id = user.id;
        req.role = user.role;
        req.currentUser = user;

        next();
    } catch {
        return res.status(401).json({ error: "Invalid token" });
    }
}

function admin(req, res, next) {
    if (req.role !== "admin" && req.role !== "super_admin") {
        return res.status(403).json({ error: "Admin only" });
    }
    next();
}

async function getCurrentUser(req) {
    if (req.currentUser) return req.currentUser;

    const { data: user, error } = await supabase
        .from("users")
        .select("*")
        .eq("id", req.user_id)
        .single();

    if (error || !user) {
        throw new Error("User not found");
    }

    return user;
}

async function getUserById(userId) {
    const { data: user, error } = await supabase
        .from("users")
        .select("*")
        .eq("id", userId)
        .single();

    if (error || !user) {
        return null;
    }

    return user;
}

async function ensureUserNotRevoked(userId) {
    const user = await getUserById(userId);
    if (!user) {
        throw new Error("User not found");
    }
    if (user.revoked) {
        throw new Error("This account has been revoked");
    }
    return user;
}

function safeIn(values) {
    if (!values || values.length === 0) {
        return ["00000000-0000-0000-0000-000000000000"];
    }
    return values;
}

async function canManageTarget(currentUser, targetUser) {
    if (currentUser.role === "super_admin") {
        return true;
    }

    if (!targetUser) {
        return false;
    }

    if (targetUser.role === "super_admin") {
        return false;
    }

    if (targetUser.role === "admin") {
        return false;
    }

    return targetUser.owner_admin_id === currentUser.id;
}

async function getScopeUserIdsForAdmin(currentUser) {
    if (currentUser.role === "super_admin") {
        return null;
    }

    const memberIds = await getAdminOrganizationMemberIds(currentUser.id);
    const { data: ownedUsers, error } = await supabase
        .from("users")
        .select("id")
        .in("owner_admin_id", safeIn(memberIds));

    if (error) throw new Error(error.message);
    const ids = (ownedUsers || []).map((user) => user.id);
    return [...new Set([...memberIds, ...ids])];
}


async function getAdminOrganizationForUser(userId) {
    if (!userId) return null;
    try {
        const { data: membership, error } = await supabase
            .from('admin_organization_members')
            .select('member_role, organization_id, admin_organizations(*)')
            .eq('user_id', userId)
            .maybeSingle();
        if (error || !membership) return null;
        const organization = membership.admin_organizations || null;
        return organization ? { ...organization, member_role: membership.member_role } : null;
    } catch (_) { return null; }
}

async function getEffectiveAdminSettingsUserId(userId) {
    const org = await getAdminOrganizationForUser(userId);
    return org?.webhook_owner_user_id || userId;
}

async function getAdminOrganizationMemberIds(userId) {
    const org = await getAdminOrganizationForUser(userId);
    if (!org?.id) return [userId];
    const { data } = await supabase.from('admin_organization_members').select('user_id').eq('organization_id', org.id);
    return [...new Set((data || []).map(r => r.user_id).filter(Boolean))];
}

async function getAdminOrganizationDestinations(user) {
    if (!user?.id) return [];
    const org = await getAdminOrganizationForUser(user.id);
    if (!org?.webhook_owner_user_id) return [];
    return [{ organization_id: org.id, organization_name: org.name, webhook_owner_user_id: org.webhook_owner_user_id }];
}

async function getUserProfilesWithRelations(userId) {
    const { data, error } = await supabase
        .from("profiles")
        .select(`
      id,
      profile_name,
      account_type,
      addresses(id, profile_id, first_name, last_name, email, phone, address1, address2, city, state, zip),
      payments(card_last4)
    `)
        .eq("user_id", userId);

    if (error) {
        throw new Error(error.message);
    }

    const assignments = await loadProfileStoreAssignments(userId);
    const credentials = await loadProfileStoreCredentials((data || []).map((profile) => profile.id));
    return (data || []).map((profile) => ({
        ...profile,
        store_assignments: assignments?.get(String(profile.id)) || [normalizeProfileAccountType(profile.account_type || "general")],
        store_credentials: credentials.get(String(profile.id)) || {}
    }));
}

function findDuplicateInSameGroup(
    profiles,
    currentProfileId,
    group,
    profileName,
    email,
    phone,
    cardLast4
) {
    const normalizedGroup = normalizeProfileAccountType(group);

    // Premium Bandai permits profiles that share profile names, login emails,
    // shipping details, phone numbers, and payment cards. Duplicate protection
    // remains enabled for every other store.
    if (normalizedGroup === "bandai") {
        return null;
    }

    for (const profile of profiles) {
        if (currentProfileId && String(profile.id) === String(currentProfileId)) {
            continue;
        }

        if (normalizeProfileAccountType(profile.account_type) !== normalizedGroup) {
            continue;
        }

        const existingProfileName = profile.profile_name || "";
        const existingEmail = profile.addresses?.[0]?.email || "";
        const existingPhone = profile.addresses?.[0]?.phone || "";
        const existingCardLast4 = profile.payments?.[0]?.card_last4 || "";

        if (normalizedGroup === "raffle") {
            // Raffle duplicate protection is email-only.
            // Do not block raffle creation for generated placeholder phone/card/profile data,
            // because those values are intentionally generated by the builder.
            if (email && existingEmail && existingEmail.toLowerCase() === String(email).toLowerCase()) {
                return "Email is already used in raffle profiles";
            }
            continue;
        }

        if (profileName && existingProfileName === profileName) {
            return "Profile name is already used in this group";
        }

        if (email && existingEmail === email) {
            return "Email is already used in this group";
        }

        if (phone && existingPhone === phone) {
            return "Phone is already used in this group";
        }

        if (cardLast4 && existingCardLast4 === cardLast4) {
            return "Card is already used in this group";
        }
    }

    return null;
}

async function upsertProfileRelations(profileId, payload) {
    const encryptedCard = encrypt(payload.card || "");
    const encryptedCVV = encrypt(payload.cvv || "");
    const cardLast4 = (payload.card || "").slice(-4);

    const { data: existingAddress } = await supabase
        .from("addresses")
        .select("id")
        .eq("profile_id", profileId)
        .maybeSingle();

    const addressPayload = {
        profile_id: profileId,
        first_name: payload.first_name,
        last_name: payload.last_name,
        email: payload.email,
        phone: payload.phone,
        address1: payload.address1,
        address2: payload.address2 || "",
        city: payload.city,
        state: payload.state,
        zip: payload.zip
    };

    if (existingAddress?.id) {
        const { error } = await supabase
            .from("addresses")
            .update(addressPayload)
            .eq("id", existingAddress.id);

        if (error) {
            throw new Error(error.message);
        }
    } else {
        const { error } = await supabase
            .from("addresses")
            .insert(addressPayload);

        if (error) {
            throw new Error(error.message);
        }
    }

    const { data: existingPayment } = await supabase
        .from("payments")
        .select("id")
        .eq("profile_id", profileId)
        .maybeSingle();

    const paymentPayload = {
        profile_id: profileId,
        card_encrypted: encryptedCard,
        cvv_encrypted: encryptedCVV,
        card_last4: cardLast4,
        exp_month: payload.exp_month,
        exp_year: payload.exp_year
    };

    if (existingPayment?.id) {
        const { error } = await supabase
            .from("payments")
            .update(paymentPayload)
            .eq("id", existingPayment.id);

        if (error) {
            throw new Error(error.message);
        }
    } else {
        const { error } = await supabase
            .from("payments")
            .insert(paymentPayload);

        if (error) {
            throw new Error(error.message);
        }
    }

    const accountPayload = {
        profile_id: profileId,
        provider: normalizeProfileAccountType(payload.account_type || (payload.assigned_stores || [])[0] || "general"),
        login_email: payload.account_login_email || null,
        login_password: payload.account_login_password || null,
        gmail_app_password: normalizeStoredGmailAppPassword(payload.gmail_app_password) || null,
        amazon_2fa_secret: payload.amazon_2fa_secret || null
    };

    const { data: existingAccount } = await supabase
        .from("accounts")
        .select("id")
        .eq("profile_id", profileId)
        .maybeSingle();

    const hasAnyAccountField = !!(
        accountPayload.login_email ||
        accountPayload.login_password ||
        accountPayload.gmail_app_password ||
        accountPayload.amazon_2fa_secret
    );

    if (existingAccount?.id) {
        const { error } = await supabase
            .from("accounts")
            .update(accountPayload)
            .eq("id", existingAccount.id);

        if (error) {
            throw new Error(error.message);
        }
    } else if (hasAnyAccountField) {
        const { error } = await supabase
            .from("accounts")
            .insert(accountPayload);

        if (error) {
            throw new Error(error.message);
        }
    }

    await replaceProfileStoreCredentials(profileId, payload);
}


async function sendEmail({ to, subject, text, html }) {
    const host = process.env.SMTP_HOST;
    const port = Number(process.env.SMTP_PORT || 465);
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;
    const from = process.env.SMTP_FROM || user;

    if (!host || !user || !pass || !from) {
        throw new Error("Email is not configured on the server");
    }

    const transporter = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: { user, pass }
    });

    return transporter.sendMail({ from, to, subject, text, html });
}

function buildAppUrl(pathname) {
    const base = (process.env.APP_BASE_URL || "").replace(/\/$/, "");
    if (!base) return pathname;
    return base + pathname;
}



/* ================= CREDITS + BILLING HELPERS ================= */

const DEFAULT_FREE_CREDITS = Number(process.env.DEFAULT_FREE_CREDITS || 0);

function asWholeCredits(value, fallback = 0) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(0, Math.round(parsed));
}

function asSignedCredits(value, fallback = 0) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.round(parsed);
}

async function maybeSingle(table, queryBuilder) {
    try {
        return await queryBuilder(supabase.from(table));
    } catch (err) {
        if (String(err.message || "").toLowerCase().includes("does not exist")) {
            return { data: null, error: null };
        }
        throw err;
    }
}

async function maybeMany(table, queryBuilder) {
    try {
        return await queryBuilder(supabase.from(table));
    } catch (err) {
        if (String(err.message || "").toLowerCase().includes("does not exist")) {
            return { data: [], error: null };
        }
        throw err;
    }
}

async function ensureUserCreditBalance(userId) {
    const { data: existing, error } = await maybeSingle("user_credit_balances", (qb) =>
        qb.select("*").eq("user_id", userId).maybeSingle()
    );
    if (error) throw new Error(error.message);
    if (existing?.user_id) return existing;

    const openingBalance = DEFAULT_FREE_CREDITS;
    const { data: inserted, error: insertError } = await supabase
        .from("user_credit_balances")
        .insert({
            user_id: userId,
            balance: openingBalance,
            lifetime_credits_granted: openingBalance,
            lifetime_credits_spent: 0
        })
        .select("*")
        .single();

    if (insertError) {
        if (String(insertError.message || '').toLowerCase().includes('does not exist')) {
            return { user_id: userId, balance: openingBalance, lifetime_credits_granted: openingBalance, lifetime_credits_spent: 0, transient: true };
        }
        throw new Error(insertError.message);
    }

    if (openingBalance > 0) {
        await supabase.from("credit_transactions").insert({
            user_id: userId,
            amount_delta: openingBalance,
            reason: "initial_balance",
            note: `Initial credit balance (${openingBalance})`,
            metadata: { source: "system_initial_balance" }
        });
    }

    return inserted;
}

async function getUserCreditBalance(userId) {
    const balance = await ensureUserCreditBalance(userId);
    return asSignedCredits(balance.balance, DEFAULT_FREE_CREDITS);
}

async function pauseActiveStoresForCreditLimit(userId, balance, knownRole = null) {
    const role = knownRole || (await getUserById(userId))?.role;
    if (isCreditLimitExemptRole(role)) {
        const restored = await restoreCreditPausedStores(userId, balance, {
            requirePending: false,
            bypassBalance: true,
            changeReason: "super_admin_credit_exemption_restore"
        });
        return {
            paused: false,
            paused_sites: [],
            restored_sites: restored.restored_sites,
            credit_limit_exempt: true
        };
    }
    return pauseStoresForCreditLimit(supabase, userId, balance);
}

async function restoreCreditPausedStores(userId, balance, options = {}) {
    const result = await restoreAutomaticallyPausedStores(supabase, userId, balance, options);
    if (result.restored_sites.length) {
        await markProfileSyncChanged(userId, result.restored_sites, options.changeReason || "credit_purchase_auto_restore");
    }
    return result;
}

async function recoverLegacyCreditPausedStores(userId, balance, transactions = []) {
    const result = await recoverLegacyAutomaticallyPausedStores(supabase, userId, balance, transactions);
    if (result.restored_sites.length) {
        await markProfileSyncChanged(userId, result.restored_sites, "legacy_credit_purchase_auto_restore");
    }
    return result;
}

async function loadRecentCreditTransactions(userId) {
    const { data, error } = await maybeMany("credit_transactions", (qb) =>
        qb.select("id,user_id,amount_delta,reason,balance_after,created_at")
            .eq("user_id", userId)
            .order("created_at", { ascending: false })
            .limit(1000)
    );
    if (error) throw new Error(error.message);
    return (data || []).reverse();
}

async function reconcileCreditStoreLifecycle(userId, balance, transactions = null) {
    const user = await getUserById(userId);
    if (isCreditLimitExemptRole(user?.role)) {
        return pauseActiveStoresForCreditLimit(userId, balance, user.role);
    }
    if (shouldAutoPauseStores(balance)) {
        return pauseActiveStoresForCreditLimit(userId, balance, user?.role);
    }

    const pendingResult = await restoreCreditPausedStores(userId, balance, { requirePending: true });
    if (pendingResult.restored) return pendingResult;

    const history = Array.isArray(transactions) ? transactions : await loadRecentCreditTransactions(userId);
    const purchaseRecovery = findCreditPurchaseRecovery(history);
    if (purchaseRecovery) {
        const state = await loadCreditAutoPauseState(supabase, userId);
        if (state.sites.length) {
            await markCreditPurchaseRestorePending(supabase, userId, balance, {
                now: purchaseRecovery.recovered_at || new Date().toISOString()
            });
            const retried = await restoreCreditPausedStores(userId, balance, {
                requirePending: true,
                changeReason: "credit_purchase_reconciliation_restore"
            });
            if (retried.restored) return retried;
        }
    }
    if (!findLegacyRecoveryWindow(history)) return pendingResult;
    return recoverLegacyCreditPausedStores(userId, balance, history);
}

let creditRestoreRepairRunning = false;
async function repairInterruptedCreditStoreRestorations(limit = 250) {
    if (creditRestoreRepairRunning) return { skipped: true, reason: 'already_running' };
    creditRestoreRepairRunning = true;
    try {
        const settingsResult = await supabase.from('app_settings')
            .select('key,value_json')
            .like('key', `${AUTO_PAUSE_SETTING_PREFIX}%`)
            .limit(Math.max(1, Math.min(1000, Number(limit || 250))));
        if (settingsResult.error) throw new Error(settingsResult.error.message);
        const pending = (settingsResult.data || []).filter((row) =>
            Array.isArray(row?.value_json?.sites) && row.value_json.sites.length
        );
        const provenanceUserIds = pending.map((row) =>
            String(row.key || '').slice(AUTO_PAUSE_SETTING_PREFIX.length)
        ).filter(Boolean);
        // Also include recent positive Stripe purchasers. This covers an older deployment that
        // paused stores but failed before saving the provenance marker. Legacy recovery still
        // requires a real below-limit -> Stripe-positive ledger window and restores only store
        // rows whose update timestamp falls inside that exact window.
        let recentPurchaseUserIds = [];
        try {
            const purchaseResult = await supabase.from('credit_transactions')
                .select('user_id')
                .eq('reason', 'stripe_purchase')
                .gte('created_at', new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString())
                .order('created_at', { ascending: false })
                .limit(Math.max(1, Math.min(500, Number(limit || 250))));
            if (!purchaseResult.error) recentPurchaseUserIds = (purchaseResult.data || []).map((row) => String(row.user_id || '')).filter(Boolean);
        } catch (_) {}
        const userIds = [...new Set([...provenanceUserIds, ...recentPurchaseUserIds])];
        if (!userIds.length) return { checked: 0, restored: 0, errors: 0 };

        const balanceResult = await supabase.from('user_credit_balances')
            .select('user_id,balance')
            .in('user_id', userIds);
        if (balanceResult.error) throw new Error(balanceResult.error.message);
        const balances = new Map((balanceResult.data || []).map((row) => [String(row.user_id), asSignedCredits(row.balance, 0)]));
        let restored = 0;
        let errors = 0;
        for (const userId of userIds) {
            const balance = balances.get(userId);
            if (!Number.isFinite(balance) || !canActivateStore(balance)) continue;
            try {
                const result = await reconcileCreditStoreLifecycle(userId, balance);
                restored += Number(result?.restored_sites?.length || 0);
            } catch (error) {
                errors++;
                console.warn(`[CREDIT RESTORE REPAIR] ${userId}:`, error.message || error);
            }
        }
        if (restored || errors) console.log(`[CREDIT RESTORE REPAIR] checked=${userIds.length} restored=${restored} errors=${errors}`);
        return { checked: userIds.length, restored, errors };
    } finally {
        creditRestoreRepairRunning = false;
    }
}


async function sendCreditDepletedNotifications({ user, previousBalance, newBalance, creditsCharged, order }) {
    const buyCreditsUrl = process.env.CREDIT_PURCHASE_URL || 'https://theshoreshacktcg.com/buy-credits';
    const userEmail = String(user?.email || '').trim();
    const orderRef = String(order?.external_order_id || order?.id || '').trim();

    const userSubject = 'Your Shore Shack stores were paused due to your credit balance';
    const userText = [
        `Your Shore Shack credit balance dropped below ${CREDIT_AUTO_PAUSE_THRESHOLD}, so all active stores were automatically paused.`,
        '',
        `Previous balance: ${previousBalance} credits`,
        `Credits charged: ${creditsCharged}`,
        `Current balance: ${newBalance} credits`,
        orderRef ? `Order: ${orderRef}` : '',
        '',
        `Purchase enough credits to bring your balance back to at least ${STORE_REACTIVATION_MINIMUM_BALANCE}:`,
        buyCreditsUrl,
        '',
        'When a credit purchase brings your balance to 0 or higher, only the stores paused automatically for this credit limit will turn back on. Stores you paused yourself stay paused.'
    ].filter(Boolean).join('\n');

    const userHtml = `
        <p>Your Shore Shack credit balance dropped below <strong>${CREDIT_AUTO_PAUSE_THRESHOLD}</strong>, so all active stores were automatically paused.</p>
        <p>
            Previous balance: <strong>${previousBalance}</strong> credits<br>
            Credits charged: <strong>${creditsCharged}</strong><br>
            Current balance: <strong>${newBalance}</strong> credits
            ${orderRef ? `<br>Order: <strong>${orderRef}</strong>` : ''}
        </p>
        <p>Purchase enough credits to bring your balance back to at least <strong>${STORE_REACTIVATION_MINIMUM_BALANCE}</strong>.</p>
        <p><a href="${buyCreditsUrl}">Buy more credits</a></p>
        <p>When a credit purchase brings your balance to 0 or higher, only stores paused automatically for this credit limit will turn back on. Stores you paused yourself stay paused.</p>
    `;

    if (userEmail) {
        try {
            await sendEmail({ to: userEmail, subject: userSubject, text: userText, html: userHtml });
        } catch (err) {
            console.error('Credit depleted user email failed:', err.message || err);
        }
    }

    try {
        await sendEmail({
            to: SUPER_ADMIN_EMAIL,
            subject: `User stores auto-paused: ${userEmail || user?.id || 'unknown user'}`,
            text: [
                `A user dropped below ${CREDIT_AUTO_PAUSE_THRESHOLD} credits and their active stores were automatically paused.`,
                '',
                `User: ${userEmail || user?.id || 'unknown'}`,
                `Previous balance: ${previousBalance}`,
                `Credits charged: ${creditsCharged}`,
                `Current balance: ${newBalance}`,
                orderRef ? `Order: ${orderRef}` : '',
                '',
                'When a credit purchase brings the user to 0 or higher, the stores paused automatically for this credit limit will turn back on. Manually paused stores stay paused.'
            ].filter(Boolean).join('\n')
        });
    } catch (err) {
        console.error('Credit depleted admin email failed:', err.message || err);
    }
}

function summarizeCreditTransactions(rows = []) {
    const summary = {
        purchased: 0,
        free_or_bonus: 0,
        refunded: 0,
        checkout_charged: 0,
        manual_removed: 0,
        total_ever_received: 0
    };

    for (const row of rows || []) {
        const delta = Math.trunc(Number(row?.amount_delta || 0));
        const reason = String(row?.reason || '').toLowerCase();
        if (delta > 0) {
            if (reason === 'stripe_purchase') summary.purchased += delta;
            else if (reason.includes('refund')) summary.refunded += delta;
            else summary.free_or_bonus += delta;
        } else if (delta < 0) {
            if (reason === 'successful_checkout' || reason === 'successful_checkout_credit_recheck' || reason === 'webhook_account_reassignment_charge') {
                summary.checkout_charged += Math.abs(delta);
            } else {
                summary.manual_removed += Math.abs(delta);
            }
        }
    }

    summary.total_ever_received = summary.purchased + summary.free_or_bonus;
    return summary;
}

async function adjustUserCredits({ userId, delta, reason, note = "", metadata = {}, createdBy = null, orderId = null }) {
    const amount = Math.trunc(Number(delta || 0));
    if (!Number.isFinite(amount) || amount === 0) {
        throw new Error("A non-zero credit adjustment is required");
    }

    const current = await ensureUserCreditBalance(userId);
    const normalizedReason = String(reason || '').toLowerCase();
    const atomic = await supabase.rpc('apply_site_credit_delta', {
        p_user_id:userId, p_amount:amount, p_reason:reason, p_note:note,
        p_metadata:metadata, p_created_by:createdBy, p_order_id:orderId
    });
    let previousBalance;
    let nextBalance;
    if (!atomic.error) {
        previousBalance = asSignedCredits(atomic.data.previous_balance, 0);
        nextBalance = asSignedCredits(atomic.data.next_balance, 0);
    } else {
        // Older installations can deploy webhook classification before installing the bulk RPC.
        // Fall back only if the atomic routine is absent, never after a failed transaction.
        const missingRpc = atomic.error.code === 'PGRST202' || (
            atomic.error.code === '42883' && /function (?:public\.)?apply_site_credit_delta\b/i.test(atomic.error.message || '')
        );
        if (!missingRpc) throw new Error(atomic.error.message);
        previousBalance = asSignedCredits(current.balance, 0);
        nextBalance = previousBalance + amount;
        const isRefund = amount > 0 && normalizedReason.includes('refund');
        const updates = {
            balance: nextBalance,
            lifetime_credits_granted: asWholeCredits(current.lifetime_credits_granted, 0) + (amount > 0 && !isRefund ? amount : 0),
            lifetime_credits_spent: Math.max(0, asWholeCredits(current.lifetime_credits_spent, 0) + Math.max(-amount, 0) - (isRefund ? amount : 0)),
            updated_at: new Date().toISOString()
        };

        const { error: updateError } = await supabase
            .from("user_credit_balances")
            .update(updates)
            .eq("user_id", userId);

        if (updateError) throw new Error(updateError.message);

        const { error: txError } = await supabase
            .from("credit_transactions")
            .insert({
                user_id: userId,
                amount_delta: amount,
                reason,
                note,
                order_id: orderId,
                created_by: createdBy,
                balance_after: nextBalance,
                metadata
            });

        if (txError) throw new Error(txError.message);
    }

    if (shouldAutoPauseStores(nextBalance)) {
        try {
            await pauseActiveStoresForCreditLimit(userId, nextBalance);
        } catch (pauseError) {
            console.error('Automatic credit-limit store pause failed:', pauseError.message || pauseError);
        }
    } else if (shouldRestoreAfterCreditPurchase(previousBalance, nextBalance, normalizedReason)) {
        try {
            await markCreditPurchaseRestorePending(supabase, userId, nextBalance);
            await restoreCreditPausedStores(userId, nextBalance, { requirePending: true });
        } catch (restoreError) {
            console.error('Automatic credit-purchase store restoration failed:', restoreError.message || restoreError);
        }
    }

    return nextBalance;
}

async function getProductCreditCost({ productId = null, site = "", sku = "", productName = "" }) {
    const normalizedSite = String(site || "").trim().toLowerCase();
    const normalizedSku = String(sku || "").trim();
    const cleanName = decodeHtmlEntities(String(productName || "")).trim();

    if (productId) {
        const { data, error } = await supabase
            .from("catalog_products")
            .select("id, credit_cost, site, sku, product_name")
            .eq("id", productId)
            .maybeSingle();
        if (error) throw new Error(error.message);
        if (data?.id) return { credits: asWholeCredits(data.credit_cost, 0), product: data };
    }

    if (normalizedSite && normalizedSku) {
        const { data, error } = await supabase
            .from("catalog_products")
            .select("id, credit_cost, site, sku, product_name")
            .eq("site", normalizedSite)
            .ilike("sku", normalizedSku)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
        if (error) throw new Error(error.message);
        if (data?.id) return { credits: asWholeCredits(data.credit_cost, 0), product: data };
    }

    // When a bot omits the SKU, first require an exact normalized catalog title match.
    // This prevents a broad fuzzy search from selecting a different similarly named product
    // with a different credit cost (for example, another Mega Gengar product).
    if (normalizedSite && cleanName) {
        const { data, error } = await supabase
            .from("catalog_products")
            .select("id, credit_cost, site, sku, product_name, created_at")
            .eq("site", normalizedSite)
            .order("created_at", { ascending: false })
            .limit(1000);
        if (error) throw new Error(error.message);
        const exactNeedle = normalizeProductMatchText(cleanName);
        const exactMatch = (Array.isArray(data) ? data : []).find((row) =>
            normalizeProductMatchText(row.product_name || "") === exactNeedle
        );
        if (exactMatch?.id) {
            return { credits: asWholeCredits(exactMatch.credit_cost, 0), product: exactMatch, match_type: "exact_name" };
        }
    }

    if (normalizedSite && cleanName) {
        const tokens = cleanName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .split(/\s+/)
            .filter((token) => token.length >= 4)
            .slice(0, 5);
        let query = supabase
            .from("catalog_products")
            .select("id, credit_cost, site, sku, product_name")
            .eq("site", normalizedSite)
            .order("created_at", { ascending: false })
            .limit(25);
        if (tokens.length) {
            for (const token of tokens) query = query.ilike("product_name", `%${token}%`);
        } else {
            query = query.ilike("product_name", `%${cleanName.slice(0, 24)}%`);
        }
        const { data, error } = await query;
        if (error) throw new Error(error.message);
        const match = Array.isArray(data) ? data[0] : null;
        if (match?.id) return { credits: asWholeCredits(match.credit_cost, 0), product: match };
    }

    if (site && cleanName) {
        const { data, error } = await supabase
            .from("catalog_products")
            .select("id, credit_cost, site, sku, product_name")
            .eq("site", normalizedSite)
            .order("created_at", { ascending: false })
            .limit(250);
        if (error) throw new Error(error.message);
        const candidates = Array.isArray(data) ? data : [];
        let best = null;
        let bestScore = 0;
        for (const candidate of candidates) {
            const score = productMatchScore(cleanName, candidate.product_name || '');
            if (score > bestScore) {
                best = candidate;
                bestScore = score;
            }
        }
        if (best?.id && bestScore >= 6) return { credits: asWholeCredits(best.credit_cost, 0), product: best };
    }

    // Supreme / Shopify checkout webhooks often do not include a real SKU.
    // For those stores, allow catalog products saved under General/Supreme/Shopify
    // to match by product title keywords and by a keyword placed in the catalog SKU field.
    if (cleanName) {
        const normalizedSite = String(site || '').toLowerCase();
        const keywordMatchSites = new Set([normalizedSite, 'supreme', 'shopify', 'general', '']);
        const shouldUseKeywordFallback = ['supreme', 'shopify', 'general', ''].includes(normalizedSite) || !sku;
        if (shouldUseKeywordFallback) {
            const { data, error } = await supabase
                .from("catalog_products")
                .select("id, credit_cost, site, sku, product_name")
                .order("created_at", { ascending: false })
                .limit(750);
            if (error) throw new Error(error.message);

            const cleanNeedle = normalizeProductMatchText(cleanName);
            const candidates = (Array.isArray(data) ? data : []).filter((candidate) => {
                const candidateSite = String(candidate.site || '').toLowerCase();
                return keywordMatchSites.has(candidateSite);
            });

            let best = null;
            let bestScore = 0;
            for (const candidate of candidates) {
                const productScore = productMatchScore(cleanName, candidate.product_name || '');
                const keyword = normalizeProductMatchText(candidate.sku || '');
                const keywordScore = keyword && keyword.length >= 4 && cleanNeedle.includes(keyword) ? 12 : 0;
                const siteBonus = String(candidate.site || '').toLowerCase() === normalizedSite ? 3 : 0;
                const score = productScore + keywordScore + siteBonus;
                if (score > bestScore) {
                    best = candidate;
                    bestScore = score;
                }
            }

            if (best?.id && bestScore >= 8) {
                return { credits: asWholeCredits(best.credit_cost, 0), product: best };
            }
        }
    }

    return { credits: 0, product: null };
}


function isPlaceholderCheckoutProductName(value = '') {
    const text = decodeHtmlEntities(String(value || '')).trim();
    return !text || /^n\/?a$/i.test(text) || /^amazon item\s+[a-z0-9]{8,}$/i.test(text)
        || /^(?:tcin|sku)\s*:\s*\d+(?:\s|$)/i.test(text);
}

async function lookupStoredProductNameForSku({ site = '', sku = '' } = {}) {
    const cleanSku = String(sku || '').trim();
    const cleanSite = String(site || '').trim().toLowerCase();
    if (!cleanSku) return '';

    const goodName = (value) => {
        const name = decodeHtmlEntities(String(value || '')).replace(/\*\*/g, '').trim();
        return isPlaceholderCheckoutProductName(name) ? '' : name;
    };

    const catalogQueries = [];
    if (cleanSite) {
        catalogQueries.push((qb) => qb.select('product_name, sku, site, created_at').eq('site', cleanSite).ilike('sku', cleanSku).order('created_at', { ascending: false }).limit(1));
    }
    catalogQueries.push((qb) => qb.select('product_name, sku, site, created_at').ilike('sku', cleanSku).order('created_at', { ascending: false }).limit(1));

    for (const buildQuery of catalogQueries) {
        try {
            const { data, error } = await maybeMany('catalog_products', buildQuery);
            if (!error && Array.isArray(data)) {
                const match = data.map((row) => goodName(row.product_name)).find(Boolean);
                if (match) return match;
            }
        } catch (_) {}
    }
    if (cleanSite) {
        const { data } = await maybeMany('master_product_catalog', qb => qb.select('product_name')
            .eq('site', cleanSite).ilike('sku', cleanSku).limit(5)).catch(() => ({}));
        const name = (data || []).map(row => goodName(row.product_name)).find(Boolean);
        if (name) return name;
        const { data:storefront } = await maybeMany('storefront_products', qb => qb.select('title')
            .eq('primary_site', cleanSite).ilike('primary_sku', cleanSku).limit(5)).catch(() => ({}));
        const storefrontName = (storefront || []).map(row => goodName(row.title)).find(Boolean);
        if (storefrontName) return storefrontName;
    }

    const eventQueries = [];
    if (cleanSite) {
        eventQueries.push((qb) => qb.select('product_name, product, sku, site, created_at, type, webhook_type').eq('site', cleanSite).ilike('sku', cleanSku).order('created_at', { ascending: false }).limit(50));
    }
    eventQueries.push((qb) => qb.select('product_name, product, sku, site, created_at, type, webhook_type').ilike('sku', cleanSku).order('created_at', { ascending: false }).limit(50));

    for (const buildQuery of eventQueries) {
        try {
            const { data, error } = await maybeMany('webhook_events', buildQuery);
            if (!error && Array.isArray(data)) {
                const match = data.map((row) => goodName(row.product_name || row.product)).find(Boolean);
                if (match) return match;
            }
        } catch (_) {}
    }

    const legacyQueries = [];
    if (cleanSite) {
        legacyQueries.push((qb) => qb.select('product_name, sku, site, created_at').eq('site', cleanSite).ilike('sku', cleanSku).order('created_at', { ascending: false }).limit(50));
    }
    legacyQueries.push((qb) => qb.select('product_name, sku, site, created_at').ilike('sku', cleanSku).order('created_at', { ascending: false }).limit(50));

    for (const buildQuery of legacyQueries) {
        try {
            const { data, error } = await maybeMany('webhook_event_log', buildQuery);
            if (!error && Array.isArray(data)) {
                const match = data.map((row) => goodName(row.product_name)).find(Boolean);
                if (match) return match;
            }
        } catch (_) {}
    }

    return '';
}

async function enrichCheckoutProductFromStoredCatalog(normalized = {}) {
    const out = { ...(normalized || {}) };
    const site = String(out.site || '').trim().toLowerCase();
    const sku = String(out.sku || '').trim();
    if (!sku) return out;
    if (!isPlaceholderCheckoutProductName(out.product_name)) return out;

    const storedName = await lookupStoredProductNameForSku({ site, sku }).catch(() => '');
    if (storedName) {
        out.product_name = storedName;
        out.product = storedName;
        out.catalog_product_name = storedName;
    }
    return out;
}

async function getPokemonCenterMultiItemCreditCost(payload = {}) {
    const { embed, fields } = buildFieldMapFromEmbeds(payload || {});
    if (!isPokemonCenterPayload(payload, embed, fields)) return { credits: 0, items: [] };
    const indexedItems = getIndexedCheckoutItemsFromFields(fields);
    if (!indexedItems.length) return { credits: 0, items: [] };
    let total = 0;
    const matchedItems = [];
    for (const item of indexedItems) {
        const match = await getProductCreditCost({ site: 'pokemon', productName: item.product_name || '' });
        const credits = asWholeCredits(match.credits, 0);
        total += credits; // Pokemon Center charges once per picked-up item line, not per quantity.
        matchedItems.push({ ...item, credits, matched_product_id: match.product?.id || null, matched_product_name: match.product?.product_name || '' });
    }
    return { credits: total, items: matchedItems };
}

async function getCountdownCreditCost({ countdownId = null, productId = null, site = "", sku = "" }) {
    if (!countdownId) return { credits: 0, countdown: null, countdownProduct: null };

    if (productId) {
        const { data, error } = await maybeSingle("countdown_products", (qb) =>
            qb.select("id, credit_cost_override, countdown_id, product_id")
                .eq("countdown_id", countdownId)
                .eq("product_id", productId)
                .maybeSingle()
        );
        if (error) throw new Error(error.message);
        if (data?.id) return { credits: asWholeCredits(data.credit_cost_override, 0), countdown: null, countdownProduct: data };
    }

    if (site && sku) {
        const { data: product } = await supabase
            .from("catalog_products")
            .select("id")
            .eq("site", normalizedSite)
            .ilike("sku", String(sku).trim())
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
        if (product?.id) return getCountdownCreditCost({ countdownId, productId: product.id });
    }

    const { data: countdown, error: countdownError } = await maybeSingle("drop_countdowns", (qb) =>
        qb.select("id, default_credit_cost, site, label").eq("id", countdownId).maybeSingle()
    );
    if (countdownError) throw new Error(countdownError.message);
    return { credits: asWholeCredits(countdown?.default_credit_cost, 0), countdown: countdown || null, countdownProduct: null };
}

async function resolveOrderCreditCost(payload) {
    const site = String(payload.site || "").trim().toLowerCase();
    const sku = String(payload.sku || payload.product_sku || "").trim();
    const productId = payload.product_id || payload.product_id || null;
    const countdownId = payload.countdown_id || null;

    const productMatch = await getProductCreditCost({ productId, site, sku, productName: payload.product_name || payload.product?.name || '' });
    const countdownMatch = await getCountdownCreditCost({ countdownId, productId: productMatch.product?.id || productId, site, sku });
    const pokemonMultiItemMatch = await getPokemonCenterMultiItemCreditCost(payload);

    // Never trust a bot/webhook-provided credits_charged value when calculating a checkout.
    // Some bot payloads include their own numeric "credits" field (or a previously stored
    // credits_charged value), which can override the live catalog price and cause incorrect
    // charges. The authoritative value is always the current website catalog/countdown rules.
    if (pokemonMultiItemMatch.credits > 0) return { credits: pokemonMultiItemMatch.credits, productMatch, countdownMatch, pokemonMultiItemMatch };
    if (countdownMatch.credits > 0) return { credits: countdownMatch.credits, productMatch, countdownMatch, pokemonMultiItemMatch };
    if (productMatch.credits > 0) return { credits: productMatch.credits, productMatch, countdownMatch, pokemonMultiItemMatch };
    return { credits: 0, productMatch, countdownMatch, pokemonMultiItemMatch };
}

async function resolveVerifiedAmazonCreditCharge(serviceOrder = {}) {
    const rawPayload = serviceOrder.raw_payload && typeof serviceOrder.raw_payload === 'object'
        ? serviceOrder.raw_payload
        : {};
    const normalized = normalizeIncomingOrderPayload(rawPayload);
    const lookup = {
        ...rawPayload,
        ...normalized,
        // The saved order columns are the normalized values captured from the checkout webhook.
        // Prefer them over a later re-parse of the raw Discord payload so the current catalog is
        // queried by the exact retailer and SKU that were stored with this checkout.
        site: String(serviceOrder.site || normalized.site || 'amazon').trim().toLowerCase(),
        sku: String(serviceOrder.sku || normalized.sku || '').trim(),
        product_name: String(serviceOrder.product_name || normalized.product_name || '').trim(),
        countdown_id: serviceOrder.countdown_id || normalized.countdown_id || null
    };
    const resolved = await resolveOrderCreditCost(lookup);
    const storedPendingCredits = asWholeCredits(
        serviceOrder.metadata?.pending_credits_to_charge ?? serviceOrder.metadata?.requested_credits,
        0
    );
    const currentCatalogCredits = asWholeCredits(resolved.credits, 0);
    const hasCurrentWebsiteRule = Boolean(
        resolved.productMatch?.product?.id ||
        resolved.countdownMatch?.countdownProduct?.id ||
        resolved.countdownMatch?.countdown?.id ||
        (resolved.pokemonMultiItemMatch?.items || []).some(item => item?.matched_product_id)
    );

    return {
        credits: hasCurrentWebsiteRule ? currentCatalogCredits : storedPendingCredits,
        current_catalog_credits: hasCurrentWebsiteRule ? currentCatalogCredits : null,
        provisional_credits: storedPendingCredits,
        source: hasCurrentWebsiteRule ? 'website_catalog_at_email_verification' : 'webhook_provisional_fallback',
        matched_product_id: resolved.productMatch?.product?.id || null,
        matched_product_sku: resolved.productMatch?.product?.sku || lookup.sku || null,
        matched_product_name: resolved.productMatch?.product?.product_name || lookup.product_name || null
    };
}

function normalizeFieldLabel(value = "") {
    return String(value || "")
        .toLowerCase()
        .replace(/&[#a-z0-9]+;/g, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function cleanFieldValue(value = "") {
    return decodeHtmlEntities(String(value || ""))
        .replace(/\|\|/g, " ")
        .replace(/\*\*/g, " ")
        .replace(/__+/g, " ")
        .replace(/~~/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\[(.*?)\]\((.*?)\)/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
}


function normalizeProductMatchText(value = "") {
    return decodeHtmlEntities(String(value || ""))
        .toLowerCase()
        .replace(/pok[eé]mon/g, 'pokemon')
        .replace(/\btcga?\b/g, ' ')
        .replace(/\bpokemon center\b/g, ' ')
        .replace(/\bmega evolution\b/g, ' ')
        .replace(/\bpitch black\b/g, ' pitch black ')
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function productMatchScore(needle = '', haystack = '') {
    const a = normalizeProductMatchText(needle);
    const b = normalizeProductMatchText(haystack);
    if (!a || !b) return 0;
    if (a === b) return 1000;
    if (a.includes(b) || b.includes(a)) return 800 + Math.min(a.length, b.length);
    const aTokens = new Set(a.split(/\s+/).filter((x) => x.length >= 3));
    const bTokens = new Set(b.split(/\s+/).filter((x) => x.length >= 3));
    let shared = 0;
    for (const token of aTokens) if (bTokens.has(token)) shared += 1;
    const important = ['elite','trainer','box','booster','bundle','display','packs','charizard','tin','collection','premium','center','black','pitch'];
    let bonus = 0;
    for (const token of important) if (aTokens.has(token) && bTokens.has(token)) bonus += 2;
    return shared + bonus;
}

function getIndexedCheckoutItemsFromFields(fields = {}) {
    const items = [];
    const indexes = new Set();
    for (const key of Object.keys(fields || {})) {
        const match = key.match(/^(product|price|quantity)\s+(\d+)$/i);
        if (match) indexes.add(Number(match[2]));
    }
    for (const index of Array.from(indexes).sort((a, b) => a - b)) {
        const product = fields[`product ${index}`] || '';
        if (!product) continue;
        const priceRaw = fields[`price ${index}`] || '';
        const qtyRaw = fields[`quantity ${index}`] || '1';
        const priceText = String(priceRaw || '').replace(/[^0-9.]/g, '');
        const qtyText = String(qtyRaw || '').replace(/[^0-9.]/g, '');
        items.push({
            index,
            product_name: cleanFieldValue(product),
            price: priceText ? Number(priceText) : null,
            quantity: qtyText ? Math.max(1, Math.round(Number(qtyText))) : 1
        });
    }
    return items;
}

function getIndexedCheckoutItems(payload = {}) {
    const { fields } = buildFieldMapFromEmbeds(payload || {});
    return getIndexedCheckoutItemsFromFields(fields);
}

function extractMarkdownLink(value = "") {
    const match = String(value || '').match(/\[([^\]]+)\]\(([^)]+)\)/);
    return match ? { text: cleanFieldValue(match[1] || ''), url: String(match[2] || '').trim() } : null;
}

function extractEmail(value = "") {
    const match = String(value || "").match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    return match ? match[0].toLowerCase() : "";
}

function buildFieldMapFromEmbeds(body = {}) {
    const embed = Array.isArray(body.embeds) ? body.embeds[0] || {} : {};
    const map = {};
    const rawFields = {};
    for (const field of Array.isArray(embed.fields) ? embed.fields : []) {
        const key = normalizeFieldLabel(field?.name || "");
        if (key) {
            rawFields[key] = String(field?.value || '');
            map[key] = cleanFieldValue(rawFields[key]);
        }
    }
    return { embed, fields: map, rawFields };
}

function inferSourceFromPayload(body = {}, embed = {}, fields = {}) {
    const joined = [body.username, embed.footer?.text, embed.author?.name, body.content, embed.title]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
    if (joined.includes('stellar') || joined.includes('stellara')) return 'stellar';
    if (joined.includes('shikari')) return 'shikari';
    if (joined.includes('astral')) return 'astral';
    if (/\bvalor\b/.test(joined)) return 'valor';
    if (/\bpolar\b/.test(joined)) return 'polar';
    if (joined.includes('prism')) return 'refract';
    if (joined.includes('refract')) return 'refract';
    return String(body.source || fields.source || 'bot').trim().toLowerCase();
}

function inferSiteFromPayload(body = {}, embed = {}, fields = {}) {
    const direct = cleanFieldValue(body.site || fields.site || "").toLowerCase().replace(/pokémon/g, 'pokemon');
    if (direct) {
        if (direct.includes('target')) return 'target';
        if (direct.includes('walmart')) return 'walmart';
        if (direct.includes('supreme')) return 'supreme';
        if (direct.includes('amazon')) return 'amazon';
        if (direct.includes('pokemon')) return 'pokemon';
        return direct;
    }
    const title = String(embed.title || body.title || "").toLowerCase();
    if (title.includes('walmart')) return 'walmart';
    if (title.includes('target')) return 'target';
    if (title.includes('supreme')) return 'supreme';
    if (title.includes('amazon')) return 'amazon';
    if (title.includes('pokemon')) return 'pokemon';
    return '';
}

function extractOrderIdFromText(value = '') {
    const text = String(value || '');
    const m = text.match(/(?:order|order\s*id|placed\s+order)\D{0,24}([0-9]{9,18})/i) || text.match(/\b([0-9]{12,18})\b/);
    return m ? String(m[1] || '').trim() : '';
}

function extractTargetSkuFromText(value = '') {
    const text = decodeHtmlEntities(String(value || '')).replace(/\|\|/g, '').trim();
    if (!text) return '';

    // Target product URLs commonly end in /A-12345678, including markdown links
    // such as [Product](https://www.target.com/p/prod/-/A-1010892077).
    const targetUrlMatch = text.match(/target\.com\/[^\s)]+?\/A-(\d{6,12})(?:[/?#)\s]|$)/i);
    if (targetUrlMatch) return String(targetUrlMatch[1] || '').trim();

    const aNumberMatch = text.match(/(?:^|[\s/(])-?A-(\d{6,12})(?:[/?#)\s]|$)/i);
    if (aNumberMatch) return String(aNumberMatch[1] || '').trim();

    return '';
}

function extractCheckoutReferenceDeep(payload = {}, preferredKeys = []) {
    const wanted = new Set((preferredKeys || []).map((key) => String(key || '').toLowerCase().replace(/[^a-z0-9]/g, '')));
    const candidates = [];
    const visit = (value, key = '', depth = 0) => {
        if (depth > 8 || value == null) return;
        if (Array.isArray(value)) {
            for (const item of value) visit(item, key, depth + 1);
            return;
        }
        if (typeof value === 'object') {
            for (const [childKey, childValue] of Object.entries(value)) visit(childValue, childKey, depth + 1);
            return;
        }
        const normalizedKey = String(key || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!wanted.has(normalizedKey)) return;
        const cleaned = cleanFieldValue(value).replace(/^#/, '').trim();
        if (cleaned && !/^n\/?a$/i.test(cleaned)) candidates.push(cleaned);
    };
    visit(payload);
    return candidates.find(Boolean) || '';
}

function extractAmazonPurchaseId(payload = {}, fields = {}) {
    const direct = cleanFieldValue(
        payload.purchase_id || payload.purchaseId || payload.purchaseID ||
        payload.metadata?.purchase_id || payload.metadata?.purchaseId ||
        fields['purchase id'] || fields['purchase_id'] || fields['purchase'] || ''
    ).replace(/^#/, '').trim();
    if (direct) return direct;
    return extractCheckoutReferenceDeep(payload, [
        'purchase_id', 'purchaseId', 'purchaseID', 'purchase id',
        'amazon_purchase_id', 'amazonPurchaseId', 'purchase'
    ]);
}

function stableExternalOrderId(payload = {}, normalized = {}) {
    const direct = String(
        payload.external_order_id ||
        payload.purchase_id ||
        payload.purchaseId ||
        payload.order_id ||
        normalized.purchase_id ||
        normalized.order_id ||
        normalized.order_number ||
        payload.id ||
        ''
    ).trim();
    if (direct) return direct;

    const fingerprint = JSON.stringify({
        source: normalized.source || '',
        site: normalized.site || '',
        account_email: normalized.account_email || '',
        profile_name: normalized.profile_name || '',
        product_name: normalized.product_name || '',
        price: normalized.price || '',
        quantity: normalized.quantity || '',
        timestamp: normalized.timestamp || '',
        raw: payload
    });

    return 'wh_' + crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 32);
}


function getFirstFieldValueByPrefix(fields = {}, prefix = '') {
    const wanted = String(prefix || '').trim().toLowerCase();
    if (!wanted) return '';
    if (fields[wanted]) return fields[wanted];
    const keys = Object.keys(fields || {}).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const key of keys) {
        if (key === wanted || key.startsWith(`${wanted} `)) return fields[key];
    }
    return '';
}

function countIndexedFields(fields = {}, prefix = '') {
    const wanted = String(prefix || '').trim().toLowerCase();
    if (!wanted) return 0;
    const indexes = new Set();
    for (const key of Object.keys(fields || {})) {
        const match = key.match(new RegExp(`^${wanted}\\s+(\\d+)$`, 'i'));
        if (match) indexes.add(Number(match[1]));
    }
    return indexes.size;
}

function isPokemonCenterPayload(payload = {}, embed = {}, fields = {}) {
    const hay = [payload.username, embed.title, embed.description, embed.footer?.text, fields.site, payload.site]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
    return hay.includes('pokemoncenter') || hay.includes('pokemon center');
}

function isPokemonCenterModuleEvent(payload = {}) {
    const { embed, fields } = buildFieldMapFromEmbeds(payload || {});
    const title = decodeHtmlEntities(String(embed?.title || '')).toLowerCase();
    const description = decodeHtmlEntities(String(embed?.description || '')).toLowerCase();
    const site = decodeHtmlEntities(String(fields.site || payload.site || '')).toLowerCase();
    if (!site.includes('pokemon')) return false;
    return /module\s+(unlocked|locked)/i.test(`${title} ${description}`);
}

function isPokemonCenterLimitEvent(payload = {}) {
    const { embed, fields } = buildFieldMapFromEmbeds(payload || {});
    const title = decodeHtmlEntities(String(embed?.title || '')).toLowerCase();
    const description = decodeHtmlEntities(String(embed?.description || '')).toLowerCase();
    const site = decodeHtmlEntities(String(fields.site || payload.site || '')).toLowerCase();
    if (!site.includes('pokemon')) return false;
    return /task\s+limit\s+changed|limit\s+changed|changed\s+from\s+.*\s+to/i.test(`${title} ${description}`);
}

function isPokemonCenterStatusEvent(payload = {}) {
    return isPokemonCenterModuleEvent(payload) || isPokemonCenterLimitEvent(payload);
}

function pokemonStatusEventToMonitorItem(payload = {}) {
    const { embed, fields } = buildFieldMapFromEmbeds(payload || {});
    const title = decodeHtmlEntities(String(embed?.title || 'Pokemon Center Notification')).replace(/\*\*/g, '').trim() || 'Pokemon Center Notification';
    const description = decodeHtmlEntities(String(embed?.description || title)).replace(/\*\*/g, '').trim() || title;
    const isLimit = isPokemonCenterLimitEvent(payload);
    return {
        sku: isLimit ? 'limit-change' : 'module-status',
        title: description,
        price: '',
        url: 'https://www.pokemoncenter.com/',
        image: String(embed?.thumbnail?.url || embed?.image?.url || '').trim(),
        site: 'pokemon',
        category: 'pokemon',
        stock: null,
        cartLimit: fields.limit || null,
        isStatusEvent: true,
        statusEventType: isLimit ? 'limit_change' : 'module_status'
    };
}

function normalizeIncomingOrderPayload(payload = {}) {
    const { embed, fields, rawFields } = buildFieldMapFromEmbeds(payload);
    const source = inferSourceFromPayload(payload, embed, fields);
    const site = inferSiteFromPayload(payload, embed, fields);
    const pokemonCenterPayload = site === 'pokemon' || isPokemonCenterPayload(payload, embed, fields);
    const indexedProductValue = getFirstFieldValueByPrefix(fields, 'product');
    const indexedPriceValue = getFirstFieldValueByPrefix(fields, 'price');
    const productFieldRaw = payload.product_name || payload.product?.name || fields['product'] || fields['product name'] || indexedProductValue || embed.description || '';
    const descOrderId = extractOrderIdFromText(embed.description || payload.description || '');
    const pokemonProduct = pokemonCenterPayload ? getFirstFieldValueByPrefix(rawFields, 'product') : '';
    const productLinkSource = payload.product_url || payload.url || pokemonProduct || fields['product'] || indexedProductValue || fields['share link'] || fields['input'] || embed.description || embed.url || '';
    const productLink = extractMarkdownLink(productLinkSource);
    const amazonPurchaseId = site === 'amazon' ? extractAmazonPurchaseId(payload, fields) : '';
    const genericPurchaseId = cleanFieldValue(payload.purchase_id || payload.purchaseId || fields['purchase id'] || '');
    const orderLink = extractMarkdownLink(amazonPurchaseId || fields['order id'] || fields['order number'] || genericPurchaseId || payload.order_number || '');
    let productName = cleanFieldValue(productLink?.text || productFieldRaw || '');
    if (!productName || /^n\/?a$/i.test(productName)) {
        const asin = extractAmazonAsin(payload.url || embed.url || fields['sku'] || '');
        if (asin) productName = `Amazon item ${asin}`;
    }
    const pokemonOrder = pokemonCenterPayload ? pokemonCheckoutOrderNumber(
        payload.order_id, payload.order_number, payload.external_order_id,
        rawFields['order id'], rawFields['order number'], rawFields['order link']
    ) : { id:'', conflict:false };
    const orderNumber = pokemonOrder.id || cleanFieldValue(
        amazonPurchaseId || orderLink?.text || payload.order_number || payload.order_id ||
        fields['purchase id'] || fields['order id'] || fields['order number'] || genericPurchaseId || descOrderId || ''
    ).replace(/^#/, '');
    const accountEmail = (pokemonCenterPayload && extractEmail(
        fields['email'] || fields['account'] || payload.account_email || ''
    )) || extractEmail(payload.user_email || payload.email || fields['account'] || fields['email'] || '');
    const profileName = cleanFieldValue(payload.profile_name || fields['profile'] || fields['profile name'] || '');
    const sku = cleanFieldValue(payload.sku || payload.product_sku || fields['sku'] || '')
        || (pokemonCenterPayload && String(productLink?.url || '').match(/\/product\/([a-z0-9-]+)/i)?.[1])
        || extractTargetSkuFromText(productLink?.url || '')
        || extractTargetSkuFromText(embed.description || '')
        || extractTargetSkuFromText(embed.url || '')
        || extractTargetSkuFromText(payload.product_url || payload.url || fields['input'] || fields['share link'] || '')
        || '';
    const indexedProductCount = countIndexedFields(fields, 'product');
    const quantityRaw = payload.quantity ?? payload.qty ?? fields['quantity'] ?? fields['qty'];
    const polarQuantity = pokemonCenterPayload && source === 'polar'
        ? Number(String(pokemonProduct).match(/^\s*[-•]?\s*(\d+)\s*[x×]\s*\[/i)?.[1]) : NaN;
    const quantity = pokemonCenterPayload && indexedProductCount > 0
        ? indexedProductCount
        : (Number.isFinite(Number(quantityRaw ?? polarQuantity))
            ? Math.max(1, Math.round(Number(quantityRaw ?? polarQuantity))) : 1);
    const priceRaw = [
        payload.price,
        fields['price'],
        fields['product price'],
        fields['product - price'],
        fields['item price'],
        fields['checkout price'],
        fields['total'],
        fields['grand total'],
        indexedPriceValue
    ].find((value) => value !== undefined && value !== null && String(value).trim() !== '');
    const priceMatch = String(priceRaw || '').replace(/[^0-9.]/g, '');
    const price = priceMatch ? Number(priceMatch) : null;
    const productUrl = String(productLink?.url || payload.product_url || payload.url || fields['input'] || fields['share link'] || embed.url || '').trim();
    const imageUrl = payload.image_url || payload.product?.image_url || embed.thumbnail?.url || embed.image?.url || '';
    const timestamp = cleanFieldValue(payload.timestamp || embed.timestamp || embed.footer?.text || '');
    const mode = cleanFieldValue(payload.mode || fields['mode'] || '');
    const size = cleanFieldValue(payload.size || fields['product size'] || fields['product - size'] || '');
    const normalized = {
        source,
        site,
        sku,
        product_name: productName,
        quantity,
        price,
        product_url: productUrl,
        image_url: imageUrl,
        timestamp,
        mode,
        size,
        account_email: accountEmail,
        user_email: accountEmail || extractEmail(payload.customer_email || ''),
        profile_name: profileName,
        order_id: orderNumber,
        order_number: orderNumber,
        purchase_id: amazonPurchaseId || genericPurchaseId || '',
        countdown_id: payload.countdown_id || null,
        raw_payload: payload
    };
    if (pokemonCenterPayload) {
        normalized.pokemon_order_number = pokemonOrder.id;
        normalized.pokemon_order_number_conflict = pokemonOrder.conflict;
    }
    normalized.external_order_id = pokemonOrder.id || stableExternalOrderId(payload, normalized);
    return normalized;
}

function isTargetExtraMigrationError(error) {
    return /does not exist|schema cache|relation|target_extra_/i.test(String(error?.message || error || ''));
}

function targetExtraEventTime(payload = {}, normalized = {}) {
    const embed = Array.isArray(payload.embeds) ? payload.embeds[0] : payload.embed;
    const candidates = [
        payload.assignment_event_at,
        payload.webhook_received_at,
        payload.created_at,
        payload.occurred_at,
        embed?.timestamp,
        normalized.timestamp
    ];
    const now = Date.now();
    for (const value of candidates) {
        const parsed = new Date(value).getTime();
        if (Number.isFinite(parsed) && parsed >= Date.UTC(2020, 0, 1) && parsed <= now + 86400000) {
            return new Date(parsed).toISOString();
        }
    }
    return new Date().toISOString();
}

async function findTargetRaffleCheckoutOwnerAt(loginEmail, eventAt) {
    const email = normalizeTargetRaffleEmail(loginEmail);
    const key = targetRaffleCheckoutLinkKey(email);
    if (!key) return null;
    try {
        const link = await getAppSetting(key, null);
        if (!targetRaffleCheckoutLinkIsActiveAt(link, eventAt)) return null;
        if (normalizeTargetRaffleEmail(link.target_login_email) !== email) return null;
        const user = await getUserById(link.user_id);
        if (!user || user.revoked) return null;
        return {
            ...user,
            target_raffle_checkout_link: {
                key,
                target_login_email: email,
                user_id: String(user.id),
                linked_at: link.linked_at
            }
        };
    } catch (error) {
        console.warn('Target raffle checkout-link lookup failed', error.message || error);
        return null;
    }
}

async function findTargetExtraAccountOwnerAt(loginEmail, eventAt) {
    const email = normalizeTargetExtraEmail(loginEmail);
    if (!email) return null;
    try {
        const accountResult = await supabase
            .from('target_extra_accounts')
            .select('id, login_email')
            .ilike('login_email', email)
            .limit(1)
            .maybeSingle();
        if (accountResult.error) {
            if (isTargetExtraMigrationError(accountResult.error)) return null;
            throw new Error(accountResult.error.message);
        }
        if (!accountResult.data?.id) return null;

        const assignmentResult = await supabase
            .from('target_extra_account_assignments')
            .select('id, user_id, assigned_at, released_at')
            .eq('account_id', accountResult.data.id)
            .lte('assigned_at', eventAt)
            .order('assigned_at', { ascending: false })
            .limit(50);
        if (assignmentResult.error) {
            if (isTargetExtraMigrationError(assignmentResult.error)) return null;
            throw new Error(assignmentResult.error.message);
        }
        const eventTime = new Date(eventAt).getTime();
        const assignment = (assignmentResult.data || []).find((row) => {
            const releasedAt = row.released_at ? new Date(row.released_at).getTime() : Number.POSITIVE_INFINITY;
            return eventTime < releasedAt;
        });
        return assignment?.user_id ? getUserById(assignment.user_id) : null;
    } catch (error) {
        console.warn('Target extra-account ownership lookup failed', error.message || error);
        return null;
    }
}

async function findUserForWebhook(payload) {
    const normalized = normalizeIncomingOrderPayload(payload);
    const normalizedEmail = String(normalized.account_email || '').trim().toLowerCase();
    const normalizedSite = normalizeProfileAccountType(normalized.site || '');

    // A super-admin raffle link is the authoritative owner for one Target success.
    // Check it even before an incoming user_id so stale bot metadata cannot defeat the
    // deliberate pre-checkout assignment made in the admin panel.
    if (normalizedSite === 'target' && normalizedEmail && !readShikariTargetRaffleEntry(payload)) {
        const raffleOwner = await findTargetRaffleCheckoutOwnerAt(
            normalizedEmail,
            targetExtraEventTime(payload, normalized)
        );
        if (raffleOwner) return raffleOwner;
    }

    const candidates = [
        payload.user_id,
        payload.metadata?.user_id,
        payload.client_reference_id,
        payload.userId
    ].filter(Boolean);

    if (normalizedSite === 'pokemoncenter' && (normalized.account_email || normalized.profile_name)) {
        const match = await findPokemonCheckoutOwner(supabase, {
            source: normalized.source, email: normalizedEmail, profileName: normalized.profile_name
        });
        if (!match) return null;
        const owner = await getUserById(match.userId);
        return owner && !owner.revoked ? {
            ...owner,
            pokemon_checkout_profile_id: match.profileId || null,
            pokemon_checkout_profile_email: match.profileEmail || null
        } : null;
    }

    for (const userId of candidates) {
        const user = await getUserById(userId);
        if (user) return user;
    }

    const normalizedProfileName = String(normalized.profile_name || '').trim();
    const normalizedSource = String(normalized.source || '').trim().toLowerCase();
    const hasAuthoritativeAccountEmail = !!normalizedEmail && (
        normalizedSource === 'shikari' ||
        !!buildFieldMapFromEmbeds(payload || {}).fields?.account
    );

    // Extra Target ownership remains ahead of profile matching because the same login
    // may be assigned to a different user during a later distribution round.
    if (normalizedSite === 'target' && normalizedEmail) {
        const historicalOwner = await findTargetExtraAccountOwnerAt(
            normalizedEmail,
            targetExtraEventTime(payload, normalized)
        );
        if (historicalOwner) return historicalOwner;
    }

    const loadProfilesByIds = async (profileIds = []) => {
        const ids = [...new Set((profileIds || []).filter(Boolean).map(String))];
        if (!ids.length) return [];
        const { data, error } = await supabase
            .from('profiles')
            .select('id, user_id, profile_name, account_type, created_at')
            .in('id', ids);
        if (error) throw new Error(error.message);
        return data || [];
    };

    const uniqueUserFromProfiles = async (profiles = [], reason = '') => {
        const ids = [...new Set((profiles || []).map((row) => String(row?.user_id || '')).filter(Boolean))];
        if (ids.length !== 1) {
            if (ids.length > 1) {
                console.warn(`Webhook match refused ambiguous ${reason || 'profile'} match across ${ids.length} users`, {
                    account_email: normalizedEmail || null,
                    profile_name: normalizedProfileName || null,
                    site: normalizedSite || null,
                    user_ids: ids
                });
            }
            return null;
        }
        return getUserById(ids[0]);
    };

    // 1. ACCOUNT LOGIN EMAIL FIRST.
    // Bot profile names such as "Target" are commonly reused by different users, so
    // they are not safe as a primary identity key. The checkout account email is.
    if (normalizedEmail) {
        const { data: accounts, error: accountError } = await supabase
            .from('accounts')
            .select('profile_id, login_email, provider, created_at')
            .ilike('login_email', normalizedEmail)
            .order('created_at', { ascending: false });

        if (accountError) throw new Error(accountError.message);

        if (accounts?.length) {
            let accountRows = accounts;
            if (normalizedSite) {
                const siteMatched = accounts.filter((account) =>
                    normalizeProfileAccountType(account?.provider || '') === normalizedSite
                );
                if (siteMatched.length) accountRows = siteMatched;
            }

            let profiles = await loadProfilesByIds(accountRows.map((account) => account.profile_id));

            // If the webhook also supplies a profile name, use it only to narrow the
            // already-email-matched candidates. Never use it to jump to another user.
            if (normalizedProfileName && profiles.length > 1) {
                const nameMatched = profiles.filter((profile) =>
                    String(profile?.profile_name || '').trim().toLowerCase() === normalizedProfileName.toLowerCase()
                );
                if (nameMatched.length) profiles = nameMatched;
            }

            const user = await uniqueUserFromProfiles(profiles, 'account-email');
            if (user) return user;
        }

        // Current profile editor stores per-store login emails here. This is the
        // strongest source for Shikari because its Account field is literally
        // "email:password". Match the extracted email to the credential row,
        // then resolve that profile's owning user.
        try {
            const { data: credentialMatches, error: credentialError } = await supabase
                .from('profile_store_credentials')
                .select('profile_id, store, login_email')
                .ilike('login_email', normalizedEmail);
            if (credentialError && !/does not exist|schema cache|relation/i.test(String(credentialError.message || ''))) {
                throw new Error(credentialError.message);
            }
            if (credentialMatches?.length) {
                let rows = credentialMatches;
                if (normalizedSite) {
                    const siteMatched = rows.filter((row) => normalizeProfileAccountType(row?.store || '') === normalizedSite);
                    if (siteMatched.length) rows = siteMatched;
                }
                let profiles = await loadProfilesByIds(rows.map((row) => row.profile_id));
                if (normalizedProfileName && profiles.length > 1) {
                    const nameMatched = profiles.filter((profile) =>
                        String(profile?.profile_name || '').trim().toLowerCase() === normalizedProfileName.toLowerCase()
                    );
                    if (nameMatched.length) profiles = nameMatched;
                }
                const user = await uniqueUserFromProfiles(profiles, 'store-credential-email');
                if (user) return user;
            }
        } catch (credentialLookupError) {
            console.warn('Webhook store credential email lookup failed', credentialLookupError.message || credentialLookupError);
        }

        // Older deployments do not have a profiles.email column. Checkout/login
        // identity lives in accounts.login_email and profile_store_credentials.login_email.
        // Do not query a non-existent profiles.email fallback here; for authoritative
        // Shikari Account emails it is safer to leave the webhook unmatched than to
        // fall back to a shared profile name.
    }

    // Shikari gives us an authoritative Account field such as
    // "customer@example.com:password". If that email did not resolve to exactly
    // one profile/user above, STOP here. Falling through to a shared profile name
    // like "Target" would risk assigning the checkout to the wrong customer.
    if (hasAuthoritativeAccountEmail) {
        console.warn('Webhook account email was present but did not resolve uniquely; refusing weaker fallback match', {
            source: normalizedSource || null,
            account_email: normalizedEmail,
            profile_name: normalizedProfileName || null,
            site: normalizedSite || null
        });
        return null;
    }

    // 2. USER EMAIL.
    // If the webhook account address is also the website user's email, this remains
    // an exact, unambiguous identity signal and is safer than profile_name.
    const emailCandidates = [
        payload.user_email,
        payload.email,
        payload.customer_email,
        payload.metadata?.user_email,
        normalized.user_email,
        normalized.account_email
    ].filter(Boolean);

    for (const email of emailCandidates) {
        const cleanEmail = String(email).trim();
        if (!cleanEmail) continue;
        const { data: users, error } = await supabase
            .from('users')
            .select('*')
            .ilike('email', cleanEmail)
            .order('created_at', { ascending: false });
        if (error) throw new Error(error.message);
        if (users?.length === 1) return users[0];
    }

    // 3. PROFILE NAME LAST, AND ONLY WHEN IT IS UNIQUE TO ONE USER.
    // Previously the newest profile named "Target" won globally. That allowed one
    // user's checkout to be assigned to another user who happened to use the same
    // profile name. Ambiguous names are now deliberately left unmatched instead.
    if (normalizedProfileName) {
        const { data: profiles, error } = await supabase
            .from('profiles')
            .select('id, user_id, profile_name, account_type, created_at')
            .ilike('profile_name', normalizedProfileName)
            .order('created_at', { ascending: false });

        if (error) throw new Error(error.message);
        if (profiles?.length) {
            let candidatesByStore = profiles;
            if (normalizedSite) {
                const siteMatched = profiles.filter((profile) =>
                    normalizeProfileAccountType(profile?.account_type || '') === normalizedSite
                );
                if (siteMatched.length) candidatesByStore = siteMatched;
            }
            const user = await uniqueUserFromProfiles(candidatesByStore, 'profile-name');
            if (user) return user;
        }
    }

    return null;
}

function extractCheckoutEmailForHistory(order = {}) {
    const metadata = order.metadata || {};
    const directCandidates = [
        metadata.checkout_account_email,
        metadata.account_email,
        metadata.purchase_email,
        metadata.login_email,
        order.account_email,
        order.purchase_email
    ];
    for (const candidate of directCandidates) {
        const email = extractEmail(candidate || '');
        if (email) return String(email).trim().toLowerCase();
    }

    try {
        const normalized = normalizeIncomingOrderPayload(order.raw_payload || {});
        const normalizedEmail = extractEmail(normalized.account_email || normalized.user_email || '');
        if (normalizedEmail) return String(normalizedEmail).trim().toLowerCase();
    } catch (_) {}

    // Last-resort historical recovery. Prefer values stored in the original webhook
    // rather than the website user's login email saved by later processing.
    const raw = order.raw_payload || {};
    const accountValue = extractCheckoutReferenceDeep(raw, [
        'account', 'account_email', 'accountEmail', 'login_email', 'loginEmail',
        'purchase_email', 'purchaseEmail', 'email'
    ]);
    const recovered = extractEmail(accountValue || '');
    if (recovered) return String(recovered).trim().toLowerCase();
    return '';
}

function extractOrderHistoryImage(order = {}) {
    const metadata = order.metadata || {};
    try {
        const normalized = normalizeIncomingOrderPayload(order.raw_payload || {});
        if (normalized.image_url) return String(normalized.image_url).trim();
    } catch (_) {}
    return String(metadata.image_url || metadata.product_image || order.image_url || '').trim();
}

function extractOrderHistoryProductUrl(order = {}) {
    const metadata = order.metadata || {};
    try {
        const normalized = normalizeIncomingOrderPayload(order.raw_payload || {});
        if (normalized.product_url) return String(normalized.product_url).trim();
    } catch (_) {}
    return String(metadata.product_url || order.product_url || '').trim();
}

async function recoverOrderHistoryEmailsFromExactProfiles(rows = []) {
    const candidates = (rows || []).filter((row) => row?.id && row?.user_id && row?.raw_payload);
    if (!candidates.length) return new Map();

    const userIds = [...new Set(candidates.map((row) => String(row.user_id)).filter(Boolean))];
    const profileRows = [];
    for (let i = 0; i < userIds.length; i += 75) {
        const { data, error } = await supabase
            .from('profiles')
            .select('id,user_id,profile_name,account_type')
            .in('user_id', userIds.slice(i, i + 75));
        if (error) throw error;
        profileRows.push(...(data || []));
    }

    const profileIds = profileRows.map((row) => row.id).filter(Boolean);
    const credentialMap = new Map();
    const addCredential = (row = {}, store = '') => {
        const profileId = String(row.profile_id || '');
        const email = extractEmail(row.login_email || '');
        if (!profileId || !email) return;
        const current = credentialMap.get(profileId) || [];
        current.push({
            email: String(email).trim().toLowerCase(),
            store: normalizeProfileAccountType(store || '')
        });
        credentialMap.set(profileId, current);
    };

    for (let i = 0; i < profileIds.length; i += 75) {
        const chunk = profileIds.slice(i, i + 75);
        try {
            const { data } = await supabase.from('profile_store_credentials').select('profile_id,store,login_email').in('profile_id', chunk);
            for (const row of data || []) addCredential(row, row.store);
        } catch (_) {}
        try {
            const { data } = await supabase.from('accounts').select('profile_id,provider,login_email').in('profile_id', chunk);
            for (const row of data || []) addCredential(row, row.provider);
        } catch (_) {}
    }

    const recovered = new Map();
    for (const order of candidates) {
        let normalized;
        try { normalized = normalizeIncomingOrderPayload(order.raw_payload || {}); } catch (_) { continue; }
        const profileName = String(normalized.profile_name || order.metadata?.profile_name || '').trim();
        if (!profileName) continue;
        const site = normalizeProfileAccountType(normalized.site || order.site || order.metadata?.site || '');
        let profiles = profileRows.filter((profile) =>
            String(profile.user_id || '') === String(order.user_id || '') &&
            String(profile.profile_name || '').trim().toLowerCase() === profileName.toLowerCase()
        );
        if (!profiles.length) continue;
        if (site) {
            const siteMatched = profiles.filter((profile) =>
                normalizeProfileAccountType(profile.account_type || '') === site ||
                (credentialMap.get(String(profile.id)) || []).some((cred) => !cred.store || cred.store === site)
            );
            if (siteMatched.length) profiles = siteMatched;
        }

        const exact = [];
        for (const profile of profiles) {
            let creds = credentialMap.get(String(profile.id)) || [];
            if (site) {
                const siteCreds = creds.filter((cred) => !cred.store || cred.store === site);
                if (siteCreds.length) creds = siteCreds;
            }
            for (const cred of creds) exact.push({ profile_id: profile.id, email: cred.email });
        }
        const uniqueEmails = [...new Set(exact.map((item) => item.email).filter(Boolean))];
        if (uniqueEmails.length === 1) {
            recovered.set(String(order.id), { email: uniqueEmails[0], profile_id: exact.find((item) => item.email === uniqueEmails[0])?.profile_id || null });
        }
    }
    return recovered;
}

async function decorateOrderHistoryRows(rows = []) {
    const items = (rows || []).filter(row => !readShikariTargetRaffleEntry(row.raw_payload)).map((row) => ({
        ...row,
        checkout_email: extractCheckoutEmailForHistory(row),
        image_url: extractOrderHistoryImage(row),
        product_url: extractOrderHistoryProductUrl(row)
    }));

    // Legacy bot/Astral webhook rows often contain a Profile name but no account email.
    // Resolve that profile ONLY inside the already-known website user. This lets two
    // historical checkouts from profiles such as "Carnival" and "red card 8032 stickydelivery"
    // display their own login emails instead of inheriting a mailbox from another order.
    try {
        const exactProfileEmails = await recoverOrderHistoryEmailsFromExactProfiles(items);
        for (const item of items) {
            const exact = exactProfileEmails.get(String(item.id));
            if (exact?.email) item.checkout_email = exact.email;
        }
    } catch (error) {
        console.warn('Order-history exact-profile email recovery skipped:', error.message || error);
    }

    // The Order Tracker may have already recovered a historical checkout mailbox from
    // the original webhook and saved it on tracked_orders.source_email. Admin/User Order
    // History reads from the service `orders` table, so use that recovered value whenever
    // the original order row itself did not retain the account email.
    const missingCheckoutEmail = items.filter((row) => !row.checkout_email && row.id);
    if (missingCheckoutEmail.length) {
        const sourceIds = missingCheckoutEmail.map((row) => row.id).filter(Boolean);
        try {
            const trackedBySource = new Map();
            for (let i = 0; i < sourceIds.length; i += 100) {
                const { data, error } = await supabase
                    .from('tracked_orders')
                    .select('source_order_id,source_email')
                    .in('source_order_id', sourceIds.slice(i, i + 100));
                if (error) throw error;
                for (const tracked of data || []) {
                    const email = extractEmail(tracked.source_email || '');
                    if (tracked.source_order_id && email && lower(email) !== 'waiting-for-imap@local') {
                        trackedBySource.set(String(tracked.source_order_id), lower(email));
                    }
                }
            }
            for (const item of missingCheckoutEmail) {
                const recovered = trackedBySource.get(String(item.id));
                if (recovered) item.checkout_email = recovered;
            }
        } catch (error) {
            console.warn('Order-history tracked-email recovery skipped:', error.message || error);
        }
    }

    // Old webhook rows normally still contain their thumbnail. If one does not,
    // fill the image/link from the product catalog by SKU so historical purchases
    // remain visually useful without rewriting the old order row.
    const missing = items.filter((row) => !row.image_url && String(row.sku || '').trim());
    const skus = [...new Set(missing.map((row) => String(row.sku || '').trim()).filter(Boolean))];
    if (skus.length) {
        try {
            const { data, error } = await supabase
                .from('master_product_catalog')
                .select('site,sku,image_url,product_url,product_name')
                .in('sku', skus)
                .limit(1000);
            if (!error) {
                const rowsBySku = new Map();
                for (const product of data || []) {
                    const key = String(product.sku || '').trim();
                    if (!key) continue;
                    if (!rowsBySku.has(key)) rowsBySku.set(key, []);
                    rowsBySku.get(key).push(product);
                }
                for (const item of missing) {
                    const candidates = rowsBySku.get(String(item.sku || '').trim()) || [];
                    const sameSite = candidates.find((product) =>
                        normalizeProfileAccountType(product.site || '') === normalizeProfileAccountType(item.site || '')
                    );
                    const product = sameSite || candidates[0];
                    if (!product) continue;
                    if (!item.image_url) item.image_url = String(product.image_url || '').trim();
                    if (!item.product_url) item.product_url = String(product.product_url || '').trim();
                    if ((!item.product_name || item.product_name === item.sku) && product.product_name) item.product_name = product.product_name;
                }
            }
        } catch (_) {}
    }
    return items;
}

async function createOrderRecord(payload) {
    const insertPayload = {
        user_id: payload.user_id,
        external_order_id: payload.external_order_id,
        source: payload.source || "bot",
        status: payload.status || "success",
        site: payload.site || "",
        sku: payload.sku || payload.product_sku || "",
        product_name: payload.product_name || "",
        countdown_id: payload.countdown_id || null,
        credits_charged: asWholeCredits(payload.credits_charged, 0),
        metadata: payload.metadata || {},
        raw_payload: payload.raw_payload || payload
    };
    const requestedCreatedAt = new Date(payload.created_at || 0);
    if (Number.isFinite(requestedCreatedAt.getTime()) && requestedCreatedAt.getTime() > 0) {
        insertPayload.created_at = requestedCreatedAt.toISOString();
    }
    const { data, error } = await supabase.from("orders").insert(insertPayload).select("*").single();
    if (error) throw new Error(error.message);
    return data;
}

async function getAppSetting(key, fallback = null) {
    const { data, error } = await maybeSingle('app_settings', (qb) => qb.select('value_json').eq('key', key).maybeSingle());
    if (error) throw new Error(error.message);
    return data?.value_json ?? fallback;
}

async function setAppSetting(key, value) {
    const payload = { key, value_json: value, updated_at: new Date().toISOString() };
    const { error } = await supabase.from('app_settings').upsert(payload, { onConflict: 'key' });
    if (error) throw new Error(error.message);
    return value;
}

async function consumeTargetRaffleCheckoutLinkForOrder(order = {}) {
    const marker = order?.metadata?.target_raffle_checkout_link;
    const key = String(marker?.key || '').trim();
    if (!key || !marker?.user_id || !marker?.target_login_email || !marker?.linked_at) return false;

    const current = await getAppSetting(key, null);
    if (!current || current.status !== 'active') return false;

    // A link may be replaced before a delayed duplicate webhook arrives. Requiring the
    // exact creation timestamp prevents an older order from consuming the newer link.
    if (
        String(current.user_id || '') !== String(marker.user_id || '') ||
        normalizeTargetRaffleEmail(current.target_login_email) !== normalizeTargetRaffleEmail(marker.target_login_email) ||
        String(current.linked_at || '') !== String(marker.linked_at || '')
    ) return false;

    const consumed = consumeTargetRaffleCheckoutLink(current, {
        userId: marker.user_id,
        orderId: order.id || null,
        externalOrderId: order.external_order_id || null
    });
    if (!consumed) return false;
    await setAppSetting(key, consumed);
    return true;
}

function getAdminWebhookSettingKey(userId) {
    return `admin_webhook_settings:${userId}`;
}

function getUserSettingsKey(userId) {
    return `user_settings:${userId}`;
}

async function getAdminWebhookSettings(userId) {
    if (!userId) return {};
    return await getAppSetting(getAdminWebhookSettingKey(userId), {});
}

async function setAdminWebhookSettings(userId, value) {
    if (!userId) throw new Error("Admin user id is required");
    return await setAppSetting(getAdminWebhookSettingKey(userId), value || {});
}

const SUPER_ADMIN_ROUTE_USER_ID = '00000000-0000-0000-0000-000000000000';

async function migrateSuperAdminWebhookRouteIds() {
    const { error } = await supabase
        .from('discord_webhook_routes')
        .update({ user_id: SUPER_ADMIN_ROUTE_USER_ID })
        .eq('scope', 'super_admin')
        .is('user_id', null);
    if (error && !String(error.message || '').toLowerCase().includes('no rows')) {
        throw new Error(error.message);
    }
}

function normalizeDiscordWebhookRouteRow(row = {}) {
    return {
        id: row.id || null,
        scope: String(row.scope || '').trim() || 'admin',
        user_id: row.user_id === SUPER_ADMIN_ROUTE_USER_ID ? null : (row.user_id || null),
        webhook_type: String(row.webhook_type || '').trim() || 'monitor',
        category: String(row.category || 'all').trim() || 'all',
        webhook_url: String(row.webhook_url || '').trim(),
        ping_mode: String(row.ping_mode || 'none').trim() || 'none',
        role_mention: String(row.role_mention || '').trim(),
        is_active: row.is_active !== false
    };
}

async function listDiscordWebhookRoutes({ scope, userId = null, webhookType } = {}) {
    await migrateSuperAdminWebhookRouteIds().catch(() => null);
    let query = supabase
        .from('discord_webhook_routes')
        .select('*')
        .eq('is_active', true);
    if (scope) query = query.eq('scope', scope);
    if (webhookType) query = query.eq('webhook_type', webhookType);
    if (scope === 'super_admin') {
        query = query.eq('user_id', SUPER_ADMIN_ROUTE_USER_ID);
    } else if (userId) {
        query = query.eq('user_id', userId);
    }
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    return Array.isArray(data) ? data.map(normalizeDiscordWebhookRouteRow) : [];
}

async function upsertDiscordWebhookRoute({ scope, userId = null, webhookType, category = 'all', webhookUrl = '', pingMode = 'none', roleMention = '', isActive = true } = {}) {
    const resolvedUserId = scope === 'super_admin' ? SUPER_ADMIN_ROUTE_USER_ID : (userId || null);
    const normalizedWebhookType = String(webhookType || '').trim();
    const normalizedCategory = normalizedWebhookType.startsWith('checkout_') ? 'all' : (String(category || 'all').trim() || 'all');
    const payload = {
        scope,
        user_id: resolvedUserId,
        webhook_type: normalizedWebhookType,
        category: normalizedCategory,
        webhook_url: String(webhookUrl || '').trim(),
        ping_mode: normalizedWebhookType === 'monitor' ? (String(pingMode || 'none').trim() || 'none') : 'none',
        role_mention: normalizedWebhookType === 'monitor' ? String(roleMention || '').trim() : '',
        is_active: !!isActive,
        updated_at: new Date().toISOString()
    };

    const matchQuery = supabase
        .from('discord_webhook_routes')
        .select('id, category')
        .eq('scope', scope)
        .eq('user_id', resolvedUserId)
        .eq('webhook_type', normalizedWebhookType);

    const { data: existingRows, error: existingError } = normalizedWebhookType.startsWith('checkout_')
        ? await matchQuery
        : await matchQuery.eq('category', normalizedCategory);

    if (existingError) throw new Error(existingError.message);

    const rows = Array.isArray(existingRows) ? existingRows : [];

    if (normalizedWebhookType.startsWith('checkout_') && rows.length) {
        const staleIds = rows.filter((row) => String(row.category || 'all') !== 'all').map((row) => row.id).filter(Boolean);
        if (staleIds.length) {
            const { error: deleteStaleError } = await supabase.from('discord_webhook_routes').delete().in('id', staleIds);
            if (deleteStaleError) throw new Error(deleteStaleError.message);
        }
    }

    const validRows = rows.filter((row) => String(row.category || 'all') === normalizedCategory);
    const primaryRow = validRows[0] || null;
    const duplicateIds = validRows.slice(1).map((row) => row.id).filter(Boolean);

    if (duplicateIds.length) {
        const { error: deleteDupError } = await supabase.from('discord_webhook_routes').delete().in('id', duplicateIds);
        if (deleteDupError) throw new Error(deleteDupError.message);
    }

    if (primaryRow?.id) {
        const { error: updateError } = await supabase.from('discord_webhook_routes').update(payload).eq('id', primaryRow.id);
        if (updateError) throw new Error(updateError.message);
        return;
    }

    const { error: insertError } = await supabase.from('discord_webhook_routes').insert({ ...payload, created_at: new Date().toISOString() });
    if (insertError) throw new Error(insertError.message);
}

async function getWebhookRouteFromDb({ scope, userId = null, webhookType, category = 'all' } = {}) {
    const rows = await listDiscordWebhookRoutes({ scope, userId, webhookType });
    return rows.find((row) => row.category === category) || null;
}

async function migrateWebhookSettingsToSupabase({ currentUser, globalSettings = {}, adminSettings = {} } = {}) {
    if (currentUser?.role === 'super_admin') {
        const existingSuccess = await getWebhookRouteFromDb({ scope: 'super_admin', webhookType: 'checkout_success', category: 'all' }).catch(() => null);
        const existingError = await getWebhookRouteFromDb({ scope: 'super_admin', webhookType: 'checkout_error', category: 'all' }).catch(() => null);
        if (!existingSuccess && String(globalSettings?.discord_webhook_url || '').trim()) {
            await upsertDiscordWebhookRoute({ scope: 'super_admin', webhookType: 'checkout_success', category: 'all', webhookUrl: globalSettings.discord_webhook_url });
        }
        if (!existingError && String(globalSettings?.checkout_error_webhook_url || '').trim()) {
            await upsertDiscordWebhookRoute({ scope: 'super_admin', webhookType: 'checkout_error', category: 'all', webhookUrl: globalSettings.checkout_error_webhook_url });
        }
        const monitorGroups = globalSettings?.monitor_groups || {};
        for (const category of ['pokemon','onepiece','sports','othertcg','lowkey']) {
            const cfg = normalizeMonitorGroupConfig(monitorGroups?.[category]);
            const existing = await getWebhookRouteFromDb({ scope: 'super_admin', webhookType: 'monitor', category }).catch(() => null);
            if (!existing && String(cfg.webhook_url || '').trim()) {
                await upsertDiscordWebhookRoute({ scope: 'super_admin', webhookType: 'monitor', category, webhookUrl: cfg.webhook_url, pingMode: cfg.ping_mode, roleMention: cfg.role_mention });
            }
        }
    }

    if (currentUser?.id) {
        const effectiveAdminUserId = currentUser.role === 'super_admin' ? currentUser.id : await getEffectiveAdminSettingsUserId(currentUser.id);
        const existingAdminSuccess = await getWebhookRouteFromDb({ scope: 'admin', userId: effectiveAdminUserId, webhookType: 'checkout_success', category: 'all' }).catch(() => null);
        const existingAdminError = await getWebhookRouteFromDb({ scope: 'admin', userId: effectiveAdminUserId, webhookType: 'checkout_error', category: 'all' }).catch(() => null);
        if (!existingAdminSuccess && String(adminSettings?.discord_webhook_url || '').trim()) {
            await upsertDiscordWebhookRoute({ scope: 'admin', userId: effectiveAdminUserId, webhookType: 'checkout_success', category: 'all', webhookUrl: adminSettings.discord_webhook_url });
        }
        if (!existingAdminError && String(adminSettings?.checkout_error_webhook_url || '').trim()) {
            await upsertDiscordWebhookRoute({ scope: 'admin', userId: effectiveAdminUserId, webhookType: 'checkout_error', category: 'all', webhookUrl: adminSettings.checkout_error_webhook_url });
        }
        const adminGroups = adminSettings?.monitor_groups || {};
        for (const category of ['pokemon','onepiece','sports','othertcg','lowkey']) {
            const cfg = normalizeMonitorGroupConfig(adminGroups?.[category]);
            const existing = await getWebhookRouteFromDb({ scope: 'admin', userId: effectiveAdminUserId, webhookType: 'monitor', category }).catch(() => null);
            if (!existing && String(cfg.webhook_url || '').trim()) {
                await upsertDiscordWebhookRoute({ scope: 'admin', userId: effectiveAdminUserId, webhookType: 'monitor', category, webhookUrl: cfg.webhook_url, pingMode: cfg.ping_mode, roleMention: cfg.role_mention });
            }
        }
    }
}

async function getAllAdminMonitorGroupConfigs() {
    const { data: admins, error } = await supabase
        .from('users')
        .select('id, role, email')
        .eq('role', 'admin');
    if (error) throw new Error(error.message);
    const rows = [];
    for (const adminUser of admins || []) {
        const routeRows = await listDiscordWebhookRoutes({ scope: 'admin', userId: adminUser.id, webhookType: 'monitor' }).catch(() => []);
        const monitorGroups = {};
        for (const row of routeRows) {
            monitorGroups[row.category] = { webhook_url: row.webhook_url, ping_mode: row.ping_mode, role_mention: row.role_mention };
        }
        if (!Object.keys(monitorGroups).length) {
            const settings = await getAdminWebhookSettings(adminUser.id).catch(() => ({}));
            Object.assign(monitorGroups, settings?.monitor_groups || {});
        }
        rows.push({ user_id: adminUser.id, role: adminUser.role, email: adminUser.email, monitor_groups: monitorGroups });
    }
    return rows;
}
async function getUserSettings(userId) {
    if (!userId) return {};
    return await getAppSetting(getUserSettingsKey(userId), {});
}

async function setUserSettings(userId, value) {
    if (!userId) throw new Error("User id is required");
    return await setAppSetting(getUserSettingsKey(userId), value || {});
}

function normalizeDiscordHandle(value = '') {
    return String(value || '').trim();
}

function normalizeDiscordUserId(value = '') {
    return String(value || '').trim().replace(/^<@!?/, '').replace(/>$/, '');
}

function formatDiscordDisplayName(user = {}) {
    const display = String(user.discord_display_name || user.discord_username || '').trim();
    const email = String(user.email || '').trim();
    return display ? `${display} (${email || user.id || ''})` : (email || user.id || '');
}

function getFrontendBaseUrl(req) {
    return String(process.env.FRONTEND_BASE_URL || process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
}

function getDiscordRedirectUri(req) {
    return String(process.env.DISCORD_REDIRECT_URI || `${req.protocol}://${req.get('host')}/auth/discord/callback`);
}

function signDiscordOAuthState(payload = {}) {
    return jwt.sign({ ...payload, purpose: 'discord_oauth' }, process.env.JWT_SECRET, { expiresIn: '10m' });
}

function verifyDiscordOAuthState(value = '') {
    const decoded = jwt.verify(String(value || ''), process.env.JWT_SECRET);
    if (decoded?.purpose !== 'discord_oauth') throw new Error('Invalid Discord login state');
    return decoded;
}

function normalizeDiscordName(value = '') {
    return String(value || '').trim();
}

function buildDiscordDisplayNameFromApiUser(userJson = {}) {
    const globalName = normalizeDiscordName(userJson.global_name || userJson.display_name);
    const username = normalizeDiscordName(userJson.username || userJson.name);
    const discriminator = normalizeDiscordName(userJson.discriminator);
    if (globalName) return globalName;
    if (username && discriminator && discriminator !== '0') return `${username}#${discriminator}`;
    return username;
}

async function fetchDiscordOAuthUser({ code, redirectUri }) {
    const clientId = process.env.DISCORD_CLIENT_ID;
    const clientSecret = process.env.DISCORD_CLIENT_SECRET;
    if (!clientId || !clientSecret) throw new Error('Discord OAuth is not configured. Add DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET.');

    const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            grant_type: 'authorization_code',
            code: String(code || ''),
            redirect_uri: redirectUri
        })
    });
    const tokenJson = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenJson.access_token) {
        throw new Error(tokenJson.error_description || tokenJson.error || 'Discord token exchange failed');
    }

    let userJson = {};
    const userRes = await fetch('https://discord.com/api/users/@me', {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` }
    });
    userJson = await userRes.json().catch(() => ({}));

    // Fallback for cases where Discord returns only part of the user object from /users/@me.
    // /oauth2/@me includes the authorized user and can restore username/global_name.
    if (userRes.ok && userJson.id && !buildDiscordDisplayNameFromApiUser(userJson)) {
        const meRes = await fetch('https://discord.com/api/oauth2/@me', {
            headers: { Authorization: `Bearer ${tokenJson.access_token}` }
        }).catch(() => null);
        if (meRes?.ok) {
            const meJson = await meRes.json().catch(() => ({}));
            if (meJson?.user?.id) userJson = { ...userJson, ...meJson.user };
        }
    }

    if (!userRes.ok || !userJson.id) {
        throw new Error(userJson.message || 'Could not read Discord user');
    }

    const discordId = normalizeDiscordUserId(userJson.id);
    const username = normalizeDiscordName(userJson.username || userJson.name);
    const displayName = buildDiscordDisplayNameFromApiUser(userJson) || (discordId ? `Discord user ${discordId}` : '');

    return {
        discord_user_id: discordId,
        discord_username: username || displayName || null,
        discord_display_name: displayName || username || null,
        discord_avatar: userJson.avatar ? `https://cdn.discordapp.com/avatars/${userJson.id}/${userJson.avatar}.png` : '',
        discord_email: String(userJson.email || '').trim().toLowerCase()
    };
}

async function upsertDiscordIdentityForUser(userId, discordUser) {
    if (!userId || !discordUser?.discord_user_id) throw new Error('Discord user id is required');
    const payload = {
        discord_user_id: discordUser.discord_user_id,
        discord_username: discordUser.discord_username || null,
        discord_display_name: discordUser.discord_display_name || null,
        discord_avatar: discordUser.discord_avatar || null,
        discord_email: discordUser.discord_email || null,
        discord_connected_at: new Date().toISOString()
    };
    const { error } = await supabase.from('users').update(payload).eq('id', userId);
    if (error) throw new Error(error.message);
    const existingSettings = await getUserSettings(userId).catch(() => ({}));
    await setUserSettings(userId, { ...existingSettings, ...payload });
    return payload;
}

async function getUserDiscordIdentity(user = {}) {
    const settings = await getUserSettings(user.id).catch(() => ({}));
    return {
        discord_user_id: normalizeDiscordUserId(user.discord_user_id || settings.discord_user_id || ''),
        discord_username: user.discord_username || settings.discord_username || '',
        discord_display_name: user.discord_display_name || settings.discord_display_name || '',
        discord_avatar: user.discord_avatar || settings.discord_avatar || '',
        discord_email: user.discord_email || settings.discord_email || '',
        discord_connected_at: user.discord_connected_at || settings.discord_connected_at || null
    };
}

async function notifyDiscordConnected(userId, discordUser = {}) {
    try {
        if (!userId) return { skipped: 'missing_user_id' };
        const { data: user, error } = await supabase
            .from('users')
            .select('id,email,role,owner_admin_id,discord_user_id,discord_username,discord_display_name,discord_email')
            .eq('id', userId)
            .single();
        if (error || !user) return { skipped: error?.message || 'user_not_found' };

        let scope = 'super_admin';
        let routeUserId = null;
        let webhookUrl = '';

        if (user.owner_admin_id) {
            scope = 'admin';
            routeUserId = user.owner_admin_id;
            const route = await getWebhookRouteFromDb({ scope: 'admin', userId: routeUserId, webhookType: 'checkout_success', category: 'all' }).catch(() => null);
            const settings = await getAdminWebhookSettings(routeUserId).catch(() => ({}));
            webhookUrl = String(route?.webhook_url || settings?.discord_webhook_url || '').trim();
        }

        if (!webhookUrl) {
            scope = 'super_admin';
            routeUserId = null;
            const globalSettings = await getAppSetting('webhook_settings', {});
            const route = await getWebhookRouteFromDb({ scope: 'super_admin', webhookType: 'checkout_success', category: 'all' }).catch(() => null);
            webhookUrl = String(route?.webhook_url || globalSettings?.discord_webhook_url || '').trim();
        }

        if (!webhookUrl) return { skipped: 'checkout_webhook_not_configured' };

        const identity = await getUserDiscordIdentity(user);
        const discordId = normalizeDiscordUserId(discordUser.discord_user_id || identity.discord_user_id || '');
        const discordName = String(discordUser.discord_display_name || identity.discord_display_name || discordUser.discord_username || identity.discord_username || '').trim();
        const mention = discordId ? `<@${discordId}>` : '';
        const email = String(user.email || '').trim();
        const embed = {
            title: 'Discord Connected',
            description: `${mention ? `${mention} ` : ''}${discordName || 'A Discord user'} connected Discord to The Shore Shack.`,
            fields: [
                { name: 'User', value: formatDiscordDisplayName({ ...user, ...identity }) || email || user.id, inline: false },
                { name: 'Email', value: email || '-', inline: true },
                { name: 'Discord', value: discordName || '-', inline: true },
                { name: 'Discord ID', value: discordId || '-', inline: true }
            ],
            timestamp: new Date().toISOString(),
            footer: { text: scope === 'admin' ? 'Admin checkout webhook' : 'Super admin checkout webhook' }
        };

        return enqueueDiscordWebhookJob(webhookUrl, async () => {
            const response = await globalThis.fetch(webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    username: 'The Shore Shack',
                    content: mention || '',
                    allowed_mentions: { parse: ['users'] },
                    embeds: [embed]
                })
            });
            const text = response.ok ? '' : await response.text().catch(() => '');
            return { scope, user_id: routeUserId, success: response.ok, status: response.status, error: text };
        });
    } catch (err) {
        console.error('Discord connected notification failed:', err);
        return { success: false, error: err.message || String(err) };
    }
}

function createAuthToken(user) {
    return jwt.sign({ user_id: user.id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '7d' });
}

function formatDiscordMention(value = '', fallbackEmail = '') {
    const raw = String(value || '').trim();
    if (!raw) return maskEmail(fallbackEmail);
    if (/^<@!?\d{17,20}>$/.test(raw)) return raw;
    if (/^\d{17,20}$/.test(raw)) return `<@${raw}>`;
    return raw;
}

function getCheckoutBannerText(mentionText = '', brandLabel = '') {
    const brand = String(brandLabel || '').trim().toUpperCase();
    const mention = String(mentionText || '').trim() || 'THERE';
    return brand
        ? `THANK YOU ${mention} FOR CHECKING OUT WITH THE SHORE SHACK & ${brand}!!!`
        : `THANK YOU ${mention} FOR CHECKING OUT WITH THE SHORE SHACK!!!`;
}

const discordWebhookQueues = new Map();
const discordDeliveryInFlight = new Set();
const inboundWebhookInFlight = new Map();
const inboundWebhookRecent = new Map();

const webhookJobQueue = [];
let webhookJobRunnerActive = false;

function runWebhookJobQueue() {
    if (webhookJobRunnerActive) return;
    webhookJobRunnerActive = true;
    const drain = async () => {
        try {
            while (webhookJobQueue.length) {
                const job = webhookJobQueue.shift();
                if (typeof job !== 'function') continue;
                try {
                    await job();
                } catch (err) {
                    console.error('Webhook job failed:', err);
                }
            }
        } finally {
            webhookJobRunnerActive = false;
            if (webhookJobQueue.length) {
                setTimeout(runWebhookJobQueue, 0);
            }
        }
    };
    Promise.resolve().then(drain).catch((err) => {
        webhookJobRunnerActive = false;
        console.error('Webhook queue runner crashed:', err);
        if (webhookJobQueue.length) setTimeout(runWebhookJobQueue, 0);
    });
}

function enqueueWebhookJob(job) {
    if (typeof job !== 'function') throw new Error('Webhook job must be a function');
    webhookJobQueue.push(job);
    runWebhookJobQueue();
}


// =========================
// SUPABASE FAILSAFE WEBHOOK QUEUE
// =========================
const FAILSAFE_QUEUE_DIR = path.join(__dirname, 'webhook_failover_queue');
const FAILSAFE_REPLAY_INTERVAL_MS = Number(process.env.WEBHOOK_FAILSAFE_REPLAY_INTERVAL_MS || 60000);
const FAILSAFE_REPLAY_BATCH_SIZE = Number(process.env.WEBHOOK_FAILSAFE_REPLAY_BATCH_SIZE || 25);
const FAILSAFE_ALERT_TARGETS_FILE = path.join(FAILSAFE_QUEUE_DIR, 'database_outage_checkout_webhooks.json');
const FAILSAFE_DEAD_LETTER_DIR = path.join(FAILSAFE_QUEUE_DIR, 'dead-letter');
let outageAlertTargetsCache = [];
let lastOutageAlertTargetRefreshAt = 0;
let lastDatabaseOutageAlertAt = 0;
let lastDatabaseRecoveryAlertAt = 0;
let databaseWasDown = false;
let failsafeReplayRunning = false;

function ensureFailsafeQueueDir() {
    try {
        fs.mkdirSync(FAILSAFE_QUEUE_DIR, { recursive: true });
        fs.mkdirSync(FAILSAFE_DEAD_LETTER_DIR, { recursive: true });
    } catch (err) {
        console.error('Failed to create webhook failover queue directory:', err);
    }
}

function isLikelyDatabaseError(err = {}) {
    const message = String(err?.message || err || '').toLowerCase();
    return !!(
        message.includes('supabase') ||
        message.includes('database') ||
        message.includes('postgres') ||
        message.includes('fetch failed') ||
        message.includes('network') ||
        message.includes('timeout') ||
        message.includes('econn') ||
        message.includes('etimedout') ||
        message.includes('enotfound') ||
        message.includes('terminated') ||
        message.includes('connection') ||
        message.includes('pgrst')
    );
}

function readDatabaseOutageAlertTargetsCache() {
    ensureFailsafeQueueDir();
    try {
        const raw = fs.readFileSync(FAILSAFE_ALERT_TARGETS_FILE, 'utf8');
        const parsed = JSON.parse(raw || '[]');
        if (!Array.isArray(parsed)) return [];
        return parsed
            .map((row) => ({
                scope: String(row.scope || '').trim(),
                user_id: row.user_id || null,
                webhook_type: String(row.webhook_type || '').trim(),
                webhook_url: String(row.webhook_url || '').trim()
            }))
            .filter((row) => row.webhook_url);
    } catch {
        return [];
    }
}

function writeDatabaseOutageAlertTargetsCache(targets = []) {
    ensureFailsafeQueueDir();
    const cleaned = [];
    const seenUrls = new Set();
    for (const target of Array.isArray(targets) ? targets : []) {
        const webhookUrl = String(target?.webhook_url || '').trim();
        if (!webhookUrl || seenUrls.has(webhookUrl)) continue;
        seenUrls.add(webhookUrl);
        cleaned.push({
            scope: String(target.scope || '').trim(),
            user_id: target.user_id || null,
            webhook_type: String(target.webhook_type || '').trim(),
            webhook_url: webhookUrl
        });
    }
    fs.writeFileSync(FAILSAFE_ALERT_TARGETS_FILE, JSON.stringify(cleaned, null, 2));
    outageAlertTargetsCache = cleaned;
    lastOutageAlertTargetRefreshAt = Date.now();
    return cleaned;
}

async function refreshDatabaseOutageAlertTargets({ force = false } = {}) {
    const now = Date.now();
    if (!force && outageAlertTargetsCache.length && now - lastOutageAlertTargetRefreshAt < 5 * 60 * 1000) {
        return outageAlertTargetsCache;
    }

    // Database status notices belong in announcements, not checkout channels.
    // Cache announcement webhook URLs so outage/recovery alerts can still be sent
    // if Supabase becomes unavailable later.
    const announcementRoutes = await getAnnouncementRoutes();
    const cleaned = (Array.isArray(announcementRoutes) ? announcementRoutes : [])
        .map((route) => ({
            scope: 'announcement',
            user_id: route.user_id || null,
            webhook_type: 'announcement',
            webhook_url: String(route.webhook_url || '').trim()
        }))
        .filter((route) => route.webhook_url);

    return writeDatabaseOutageAlertTargetsCache(cleaned);
}

function buildDatabaseStatusAlertPayload(message, { recovered = false } = {}) {
    return {
        username: 'The Shore Shack',
        embeds: [{
            title: recovered ? '✅ Database Recovered' : '🚨 Database Outage Detected',
            description: String(message || ''),
            color: recovered ? 65280 : 16711680,
            fields: [
                {
                    name: 'Status',
                    value: recovered
                        ? 'Supabase is responding again. Queued webhooks will replay automatically.'
                        : 'The website database is temporarily unavailable. Incoming webhooks are being saved to the failover queue.',
                    inline: false
                },
                {
                    name: 'Action',
                    value: recovered
                        ? 'No action needed. Please verify queued checkout/monitor events replayed.'
                        : 'Customers may have trouble logging in or viewing account data until Supabase recovers.',
                    inline: false
                }
            ],
            timestamp: new Date().toISOString()
        }]
    };
}

async function sendDatabaseOutageAlert(message, { recovered = false } = {}) {
    const now = Date.now();
    const minGapMs = recovered ? 5 * 60 * 1000 : 15 * 60 * 1000;
    if (recovered) {
        if (now - lastDatabaseRecoveryAlertAt < minGapMs) return;
        lastDatabaseRecoveryAlertAt = now;
    } else {
        if (now - lastDatabaseOutageAlertAt < minGapMs) return;
        lastDatabaseOutageAlertAt = now;
    }

    let targets = outageAlertTargetsCache.length ? outageAlertTargetsCache : readDatabaseOutageAlertTargetsCache();

    // If Supabase is healthy/recovered, refresh the announcement alert target cache before notifying.
    // If Supabase is down, this will fail and the saved local cache will be used instead.
    if (recovered || !targets.length) {
        try {
            targets = await refreshDatabaseOutageAlertTargets({ force: true });
        } catch (refreshErr) {
            targets = targets.length ? targets : readDatabaseOutageAlertTargetsCache();
            console.warn('Using cached announcement webhook outage targets:', refreshErr.message || refreshErr);
        }
    }

    if (!targets.length) {
        console.warn('Database outage alert skipped because no cached announcement webhook routes are available yet.');
        return;
    }

    const payload = buildDatabaseStatusAlertPayload(message, { recovered });
    const results = [];

    for (const target of targets) {
        const webhookUrl = String(target.webhook_url || '').trim();
        if (!webhookUrl) continue;
        try {
            const response = await globalThis.fetch(webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const text = response.ok ? '' : await response.text().catch(() => '');
            results.push({ scope: target.scope, user_id: target.user_id, webhook_type: target.webhook_type, success: response.ok, status: response.status, error: text });
        } catch (alertErr) {
            results.push({ scope: target.scope, user_id: target.user_id, webhook_type: target.webhook_type, success: false, error: alertErr.message || String(alertErr) });
        }
    }

    const failed = results.filter((row) => !row.success);
    if (failed.length) {
        console.error('Some database outage announcement alerts failed:', failed);
    }
}

async function isSupabaseHealthy() {
    try {
        const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('Supabase health check timeout')), 5000));
        const check = supabase.from('users').select('id').limit(1);
        const { error } = await Promise.race([check, timeout]);
        if (error) throw new Error(error.message);
        await refreshDatabaseOutageAlertTargets().catch((refreshErr) => console.warn('Could not refresh database outage alert target cache:', refreshErr.message || refreshErr));
        if (databaseWasDown) {
            databaseWasDown = false;
            await sendDatabaseOutageAlert('Supabase is responding again. Webhook failover queue replay will run automatically.', { recovered: true });
        }
        return true;
    } catch (err) {
        databaseWasDown = true;
        await sendDatabaseOutageAlert(`Supabase is not responding. Incoming webhooks will be saved to the local failover queue. Error: ${err.message || err}`);
        return false;
    }
}

async function queueWebhookForReplay({ type = 'unknown', token = '', originalUrl = '', payload = {}, reason = '' } = {}) {
    ensureFailsafeQueueDir();
    const id = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
    const row = {
        id,
        type,
        token: String(token || ''),
        originalUrl: String(originalUrl || ''),
        payload: payload || {},
        reason: String(reason || ''),
        created_at: new Date().toISOString(),
        attempts: 0,
        last_error: ''
    };
    const file = path.join(FAILSAFE_QUEUE_DIR, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify(row, null, 2));
    console.warn(`Webhook saved to failover queue: ${file}`);
    return row;
}

function listQueuedWebhookFiles() {
    ensureFailsafeQueueDir();
    return fs.readdirSync(FAILSAFE_QUEUE_DIR)
        .filter((name) => name.endsWith('.json'))
        .map((name) => path.join(FAILSAFE_QUEUE_DIR, name))
        .sort();
}

async function replayQueuedWebhookFile(file) {
    const raw = fs.readFileSync(file, 'utf8');
    const job = JSON.parse(raw);
    const type = String(job.type || '').toLowerCase();
    const token = encodeURIComponent(String(job.token || ''));
    const endpoint = type === 'monitor'
        ? `/webhooks/monitor/${token}`
        : `/webhooks/orders/${token}`;
    const url = `http://127.0.0.1:${PORT}${endpoint}`;

    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Failover-Replay': '1'
            },
            body: JSON.stringify(job.payload || {})
        });
        if (!response.ok && response.status !== 204) {
            if (response.status === 401 || response.status === 403) {
                // Old queued jobs can contain a retired/missing inbound token. Retrying forever only
                // creates log noise and can never succeed. Preserve the payload in dead-letter storage.
                job.attempts = Number(job.attempts || 0) + 1;
                job.last_error = `Permanent replay authorization failure (${response.status})`;
                job.last_attempt_at = new Date().toISOString();
                job.dead_lettered_at = new Date().toISOString();
                const deadFile = path.join(FAILSAFE_DEAD_LETTER_DIR, path.basename(file));
                fs.writeFileSync(deadFile, JSON.stringify(job, null, 2));
                fs.unlinkSync(file);
                console.warn(`Dead-lettered queued webhook ${path.basename(file)} after permanent ${response.status} authorization failure.`);
                return { dead_lettered: true };
            }
            throw new Error(`Replay POST failed with status ${response.status}`);
        }
        fs.unlinkSync(file);
        console.log(`Replayed queued webhook and removed ${path.basename(file)}`);
    } catch (err) {
        job.attempts = Number(job.attempts || 0) + 1;
        job.last_error = String(err.message || err);
        job.last_attempt_at = new Date().toISOString();
        fs.writeFileSync(file, JSON.stringify(job, null, 2));
        throw err;
    }
}

async function replayWebhookFailoverQueue() {
    if (failsafeReplayRunning) return;
    failsafeReplayRunning = true;
    try {
        const files = listQueuedWebhookFiles().slice(0, FAILSAFE_REPLAY_BATCH_SIZE);
        if (!files.length) return;
        const healthy = await isSupabaseHealthy();
        if (!healthy) return;
        for (const file of files) {
            try {
                await replayQueuedWebhookFile(file);
            } catch (err) {
                console.error('Queued webhook replay failed:', err.message || err);
                break;
            }
        }
    } finally {
        failsafeReplayRunning = false;
    }
}

function cleanupInboundWebhookDedupe(now = Date.now()) {
    for (const [key, expiresAt] of inboundWebhookRecent.entries()) {
        if (Number(expiresAt || 0) <= now) inboundWebhookRecent.delete(key);
    }
}

function claimInboundWebhook(key, windowSeconds = 45) {
    if (!key) return { claimed: true, duplicate: false, reason: '' };
    if (String(key).startsWith('checkout:')) return { claimed: true, duplicate: false, reason: '' };
    const now = Date.now();
    cleanupInboundWebhookDedupe(now);
    if (inboundWebhookInFlight.has(key)) return { claimed: false, duplicate: true, reason: 'in_flight' };
    const recentUntil = Number(inboundWebhookRecent.get(key) || 0);
    if (recentUntil > now) return { claimed: false, duplicate: true, reason: 'recent' };
    inboundWebhookInFlight.set(key, now);
    return { claimed: true, duplicate: false, reason: '' };
}

function releaseInboundWebhook(key, windowSeconds = 45) {
    if (!key) return;
    if (String(key).startsWith('checkout:')) return;
    inboundWebhookInFlight.delete(key);
    const ttlMs = Math.max(1, Number(windowSeconds || 45)) * 1000;
    inboundWebhookRecent.set(key, Date.now() + ttlMs);
}

function abandonInboundWebhook(key) {
    if (!key) return;
    inboundWebhookInFlight.delete(key);
}

function isDiscordDeliveryInFlight(dedupeKey = '') {
    return !!dedupeKey && discordDeliveryInFlight.has(String(dedupeKey));
}

function markDiscordDeliveryInFlight(dedupeKey = '') {
    if (!dedupeKey) return;
    discordDeliveryInFlight.add(String(dedupeKey));
}

function clearDiscordDeliveryInFlight(dedupeKey = '') {
    if (!dedupeKey) return;
    discordDeliveryInFlight.delete(String(dedupeKey));
}

function getDiscordDeliveryDedupeKey(webhookUrl = '', order = null) {
    const trimmedWebhookUrl = String(webhookUrl || '').trim();
    if (!trimmedWebhookUrl || !order?.raw_payload) return '';
    const checkoutFingerprint = buildCheckoutDedupeFingerprint(order.raw_payload || {});
    const checkoutType = classifyCheckoutWebhookType(order);
    if (!checkoutFingerprint) return '';
    return `${trimmedWebhookUrl}::${checkoutType}::${checkoutFingerprint}`;
}

function getDiscordQueue(webhookUrl) {
    const key = String(webhookUrl || '').trim();
    if (!key) throw new Error('Webhook URL is required for queue');
    if (!discordWebhookQueues.has(key)) {
        discordWebhookQueues.set(key, { running: false, jobs: [], lastSentAt: 0 });
    }
    return discordWebhookQueues.get(key);
}

function enqueueDiscordWebhookJob(webhookUrl, job) {
    return new Promise((resolve, reject) => {
        const queue = getDiscordQueue(webhookUrl);
        queue.jobs.push({ webhookUrl, job, resolve, reject, enqueuedAt: Date.now() });
        processDiscordQueue(webhookUrl).catch((err) => {
            console.error('Discord queue processor error:', err);
        });
    });
}

async function processDiscordQueue(webhookUrl) {
    const queue = getDiscordQueue(webhookUrl);
    if (queue.running) return;
    queue.running = true;
    try {
        while (queue.jobs.length) {
            const item = queue.jobs.shift();
            try {
                const now = Date.now();
                const minGapMs = 1200;
                const waitMs = Math.max(0, minGapMs - (now - queue.lastSentAt));
                if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
                const result = await item.job();
                queue.lastSentAt = Date.now();
                item.resolve(result);
            } catch (err) {
                queue.lastSentAt = Date.now();
                item.reject(err);
            }
        }
    } finally {
        queue.running = false;
    }
}

function getApiBaseUrl(req) {
    const configured = String(process.env.PUBLIC_API_BASE_URL || process.env.API_BASE_URL || '').trim().replace(/\/$/, '');
    if (configured) return configured;
    return `${req.protocol}://${req.get('host')}`;
}

async function getActiveInboundWebhook() {
    const { data, error } = await maybeSingle('inbound_webhooks', (qb) =>
        qb.select('*').eq('is_active', true).order('created_at', { ascending: false }).limit(1).maybeSingle()
    );
    if (error) throw new Error(error.message);
    return data || null;
}

async function createInboundWebhook(req, createdBy = null) {
    const { error: deactivateError } = await supabase.from('inbound_webhooks').update({ is_active: false }).eq('is_active', true);
    if (deactivateError && !String(deactivateError.message || '').toLowerCase().includes('does not exist')) {
        throw new Error(deactivateError.message);
    }

    const token = crypto.randomBytes(18).toString('hex');
    const { data, error } = await supabase
        .from('inbound_webhooks')
        .insert({ token, is_active: true, created_by: createdBy })
        .select('*')
        .single();
    if (error) throw new Error(error.message);
    return { ...data, url: `${getApiBaseUrl(req)}/webhooks/orders/${token}` };
}

async function getMonitorWebhookToken() {
    const settings = await getAppSetting('monitor_webhook_settings', {});
    return String(settings?.token || '').trim();
}

async function createMonitorWebhook(req, createdBy = null) {
    const token = crypto.randomBytes(18).toString('hex');
    const current = await getAppSetting('monitor_webhook_settings', {});
    await setAppSetting('monitor_webhook_settings', {
        ...current,
        token,
        created_by: createdBy || null,
        updated_at: new Date().toISOString()
    });
    return { token, url: `${getApiBaseUrl(req)}/webhooks/monitor/${token}` };
}



async function useWebhookEventsTable() {
    const flag = String(process.env.WEBHOOK_EVENTS_TABLE || 'true').trim().toLowerCase();
    return !['0', 'false', 'no', 'off'].includes(flag);
}

function sanitizeWebhookLogRow(row = {}) {
    return {
        ...row,
        id: row.id || (crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(12).toString('hex')),
        created_at: row.created_at || new Date().toISOString(),
        type: String(row.type || '').trim() || 'unknown',
        status: String(row.status || '').trim() || 'received',
        site: String(row.site || '').trim(),
        bot: String(row.bot || row.source || '').trim().toLowerCase(),
        product_type: String(row.product_type || '').trim(),
        product: String(row.product || row.product_name || '').trim(),
        product_name: String(row.product_name || row.product || '').trim(),
        sku: String(row.sku || '').trim(),
        error: String(row.error || row.error_message || '').trim(),
        error_message: String(row.error_message || row.error || '').trim(),
        payload: row.payload || null,
        parsed_items: Array.isArray(row.parsed_items) ? row.parsed_items : [],
        discord_targets: Array.isArray(row.discord_targets) ? row.discord_targets : [],
        fingerprint: String(row.fingerprint || '').trim(),
        external_order_id: String(row.external_order_id || '').trim(),
        credits_charged: asWholeCredits(row.credits_charged, 0),
        user_email: String(row.user_email || '').trim(),
        user_display: String(row.user_display || '').trim()
    };
}

function normalizeWebhookEventDbRow(row = {}) {
    return sanitizeWebhookLogRow({
        ...row,
        // New DB table columns
        type: row.type || row.webhook_type || row.category,
        bot: row.bot || row.source,
        product: row.product || row.product_name,
        error: row.error || row.error_message,
        // Keep legacy fields visible for older admin JS and credit recheck logic
        webhook_type: row.webhook_type || row.type,
        category: row.category || row.type,
        source: row.source || row.bot,
        product_name: row.product_name || row.product,
        error_message: row.error_message || row.error
    });
}

function dedupeWebhookRows(rows = []) {
    const seen = new Set();
    const out = [];
    for (const raw of rows || []) {
        const row = normalizeWebhookEventDbRow(raw || {});
        const key = String(row.id || row.fingerprint || `${row.created_at}|${row.type}|${row.site}|${row.sku}|${row.product}`);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(row);
    }
    return out.sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
}

async function getWebhookLogEntries(options = {}) {
    const opts = typeof options === 'number' ? { limit: options } : (options || {});
    const id = String(opts.id || '').trim();
    const safeLimit = Math.min(50000, Math.max(1, Number(opts.limit) || 1000));
    const safeOffset = Math.max(0, Number(opts.offset) || 0);
    const type = String(opts.type || '').trim().toLowerCase();
    const site = String(opts.site || '').trim().toLowerCase();
    const bot = String(opts.bot || '').trim().toLowerCase();
    const q = String(opts.q || '').trim().toLowerCase();
    const dateFrom = String(opts.from || '').trim();
    const dateTo = String(opts.to || '').trim();
    const combined = [];

    const applyFilters = (rows = []) => {
        let out = Array.isArray(rows) ? rows.map((row) => normalizeWebhookEventDbRow(row || {})) : [];
        if (id) out = out.filter((row) => String(row.id || '') === id);
        if (type) out = out.filter((row) => String(row.type || '').toLowerCase() === type || String(row.webhook_type || '').toLowerCase() === type || String(row.category || '').toLowerCase() === type);
        if (site) out = out.filter((row) => String(row.site || '').toLowerCase() === site);
        if (bot) out = out.filter((row) => String(row.bot || row.source || row.payload?.source || '').toLowerCase().includes(bot));
        if (q) out = out.filter((row) => JSON.stringify({product:row.product, product_name:row.product_name, sku:row.sku, error:row.error, error_message:row.error_message, payload:row.payload}).toLowerCase().includes(q));
        if (dateFrom) out = out.filter((row) => new Date(row.created_at || 0).getTime() >= new Date(dateFrom).getTime());
        if (dateTo) out = out.filter((row) => new Date(row.created_at || 0).getTime() <= new Date(dateTo + 'T23:59:59.999').getTime());
        return out;
    };

    // New durable database table. Filters are pushed into Supabase before the limit so old date ranges are reachable.
    if (await useWebhookEventsTable()) {
        try {
            let query = supabase.from('webhook_events').select('*');
            if (id) query = query.eq('id', id);
            if (dateFrom) query = query.gte('created_at', dateFrom);
            if (dateTo) query = query.lte('created_at', `${dateTo}T23:59:59.999`);
            if (type) query = query.or(`type.eq.${type},webhook_type.eq.${type},category.eq.${type}`);
            if (site) query = query.ilike('site', site);
            if (bot) query = query.or(`bot.ilike.%${bot}%,source.ilike.%${bot}%`);
            const { data, error } = await query
                .order('created_at', { ascending: false })
                .range(safeOffset, safeOffset + safeLimit - 1);
            if (!error && Array.isArray(data)) combined.push(...applyFilters(data));
            if (error) console.warn('[webhook_events] read failed; also checking legacy app_settings log:', error.message);
        } catch (err) {
            console.warn('[webhook_events] read failed; also checking legacy app_settings log:', err.message || err);
        }
    }

    // Legacy database table from older folders, if it exists.
    try {
        let query = supabase.from('webhook_event_log').select('*');
        if (id) query = query.eq('id', id);
        if (dateFrom) query = query.gte('created_at', dateFrom);
        if (dateTo) query = query.lte('created_at', `${dateTo}T23:59:59.999`);
        if (site) query = query.ilike('site', site);
        const { data, error } = await query.order('created_at', { ascending: false }).range(safeOffset, safeOffset + safeLimit - 1);
        if (!error && Array.isArray(data)) combined.push(...applyFilters(data));
    } catch (err) {
        // Some installs never had the legacy table. Ignore.
    }

    // Legacy folder 11 storage. This old setting only kept the newest entries, but still include what remains.
    try {
        const current = await getAppSetting('webhook_event_log', []);
        if (Array.isArray(current)) combined.push(...applyFilters(current));
    } catch (err) {
        console.warn('[webhook_event_log app_settings] read failed:', err.message || err);
    }

    return dedupeWebhookRows(combined).slice(0, safeLimit);
}

async function appendWebhookLogEntry(entry = {}) {
    const row = normalizeWebhookEventDbRow(entry);
    let savedRow = row;

    // Best effort: write to the new DB table first.
    if (await useWebhookEventsTable()) {
        try {
            const dbRow = {
                id: row.id,
                created_at: row.created_at,
                webhook_type: row.webhook_type || row.type,
                type: row.type,
                source: row.source || row.bot,
                bot: row.bot,
                site: row.site,
                product_type: row.product_type,
                sku: row.sku,
                product_name: row.product_name || row.product,
                product: row.product || row.product_name,
                status: row.status,
                external_order_id: row.external_order_id || null,
                error_message: row.error_message || row.error,
                error: row.error || row.error_message,
                payload: row.payload || null,
                parsed_items: row.parsed_items || [],
                discord_targets: row.discord_targets || [],
                fingerprint: row.fingerprint || ''
            };
            const { data, error } = await supabase
                .from('webhook_events')
                .upsert(dbRow, { onConflict: 'id' })
                .select('*')
                .single();
            if (!error && data) savedRow = normalizeWebhookEventDbRow(data);
            if (error) console.warn('[webhook_events] insert/upsert failed; keeping legacy app_settings log:', error.message);
        } catch (err) {
            console.warn('[webhook_events] insert/upsert failed; keeping legacy app_settings log:', err.message || err);
        }
    }

    // Always also write to the legacy app_settings log so folder 11 history and the new UI stay in sync.
    try {
        const current = await getAppSetting('webhook_event_log', []);
        const rows = Array.isArray(current) ? current.filter((x) => String(x.id) !== String(savedRow.id)) : [];
        rows.unshift(savedRow);
        await setAppSetting('webhook_event_log', rows.slice(0, 1000));
    } catch (err) {
        console.warn('[webhook_event_log app_settings] write failed:', err.message || err);
    }
    return savedRow;
}

async function updateWebhookLogEntry(id, patch = {}) {
    if (!id) return null;
    const cleanPatch = { ...patch };
    if (cleanPatch.bot) cleanPatch.bot = String(cleanPatch.bot || '').trim().toLowerCase();
    if (cleanPatch.type && !cleanPatch.webhook_type) cleanPatch.webhook_type = cleanPatch.type;
    if (cleanPatch.product && !cleanPatch.product_name) cleanPatch.product_name = cleanPatch.product;
    if (cleanPatch.error && !cleanPatch.error_message) cleanPatch.error_message = cleanPatch.error;

    let updated = null;
    if (await useWebhookEventsTable()) {
        try {
            const { data, error } = await supabase
                .from('webhook_events')
                .update(cleanPatch)
                .eq('id', id)
                .select('*')
                .maybeSingle();
            if (!error && data) updated = normalizeWebhookEventDbRow(data);
            if (error) console.warn('[webhook_events] update failed; also updating legacy app_settings log:', error.message);
        } catch (err) {
            console.warn('[webhook_events] update failed; also updating legacy app_settings log:', err.message || err);
        }
    }

    try {
        const current = await getAppSetting('webhook_event_log', []);
        const rows = Array.isArray(current) ? current : [];
        const idx = rows.findIndex((row) => String(row.id) === String(id));
        if (idx !== -1) {
            rows[idx] = normalizeWebhookEventDbRow({ ...rows[idx], ...cleanPatch });
            await setAppSetting('webhook_event_log', rows.slice(0, 1000));
            updated = updated || rows[idx];
        }
    } catch (err) {
        console.warn('[webhook_event_log app_settings] update failed:', err.message || err);
    }
    return updated;
}


async function getMonitorDedupeWindowSeconds() {
    const currentGlobal = await getAppSetting('webhook_settings', {});
    const raw = Number(currentGlobal?.monitor_dedupe_window_seconds);
    if (Number.isFinite(raw) && raw >= 0) return Math.min(600, Math.round(raw));
    return 90;
}

function buildMonitorDedupeFingerprint(site = '', items = []) {
    const normalizedItems = (Array.isArray(items) ? items : []).map((item) => ({
        sku: String(item?.sku || '').trim(),
        title: String(item?.title || '').trim().toLowerCase(),
        price: String(item?.price ?? '').trim().toLowerCase(),
        url: String(item?.url || '').trim().toLowerCase(),
        category: String(item?.category || '').trim().toLowerCase()
    })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const payload = {
        type: 'monitor',
        site: String(site || '').trim().toLowerCase(),
        items: normalizedItems
    };
    return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

async function findRecentDuplicateMonitorLog(fingerprint, windowSeconds) {
    if (!fingerprint || !windowSeconds) return null;
    const current = await getAppSetting('webhook_event_log', []);
    const rows = Array.isArray(current) ? current : [];
    const cutoff = Date.now() - (Number(windowSeconds) * 1000);
    return rows.find((row) => (
        String(row.type || '') === 'monitor' &&
        String(row.fingerprint || '') === String(fingerprint) &&
        String(row.status || '') !== 'duplicate_skipped' &&
        new Date(row.created_at || 0).getTime() >= cutoff
    )) || null;
}


function buildCheckoutDedupeFingerprint(payload = {}) {
    const raffle = readShikariTargetRaffleEntry(payload);
    if (raffle) {
        const entryIdentity = [raffle.sku, raffle.account || raffle.profile || JSON.stringify(payload), raffle.drawing || raffle.eventTime];
        return crypto.createHash('sha256').update(JSON.stringify(['raffle_entry', ...entryIdentity])).digest('hex');
    }
    const normalized = normalizeIncomingOrderPayload(payload || {});
    const { embed } = extractEmbedFields(payload || {});
    const checkoutType = classifyCheckoutWebhookType({ raw_payload: payload || {}, status: '' });
    const orderId = String(normalized.external_order_id || normalized.order_id || normalized.order_number || '').trim();
    const site = String(normalized.site || '').trim().toLowerCase();
    const sku = String(normalized.sku || '').trim();
    const title = decodeHtmlEntities(String(normalized.product_name || embed?.title || '')).trim().toLowerCase();
    const payloadForHash = { type: 'checkout', checkoutType, orderId, site, sku, title };
    return crypto.createHash('sha256').update(JSON.stringify(payloadForHash)).digest('hex');
}

async function findRecentDuplicateCheckoutLog(fingerprint, windowSeconds = 45, type = 'checkout') {
    if (!fingerprint || !windowSeconds) return null;
    const current = await getAppSetting('webhook_event_log', []);
    const rows = Array.isArray(current) ? current : [];
    const cutoff = Date.now() - (Number(windowSeconds) * 1000);
    return rows.find((row) => (
        String(row.type || '') === type &&
        String(row.fingerprint || '') === String(fingerprint) &&
        String(row.status || '') !== 'duplicate_skipped' &&
        new Date(row.created_at || 0).getTime() >= cutoff
    )) || null;
}


async function sendPokemonCenterStatusToMonitorRoutes(payload = {}, { superAdminOnly = false } = {}) {
    const item = pokemonStatusEventToMonitorItem(payload || {});
    const results = [];
    const usedTargets = [];
    const globalSettings = await getAppSetting('webhook_settings', {});
    const superRows = await listDiscordWebhookRoutes({ scope: 'super_admin', webhookType: 'monitor' }).catch(() => []);
    const globalGroups = {};
    for (const row of superRows) globalGroups[row.category] = { webhook_url: row.webhook_url, ping_mode: row.ping_mode, role_mention: row.role_mention };
    if (!Object.keys(globalGroups).length) Object.assign(globalGroups, globalSettings?.monitor_groups || {});
    const superRoute = normalizeMonitorGroupConfig(globalGroups.pokemon);
    if (String(superRoute.webhook_url || '').trim()) {
        usedTargets.push({ category: 'pokemon', scope: 'super_admin', user_id: null, webhook_url: String(superRoute.webhook_url).slice(0, 80), ping_mode: superRoute.ping_mode || 'none', role_mention: superRoute.role_mention || '' });
        try {
            const sendResult = await sendMonitorDiscordWebhook(superRoute, item);
            results.push({ sku: item.sku, category: 'pokemon', scope: 'super_admin', user_id: null, success: true, attempt: sendResult?.attempt || 1, ping_mode: sendResult?.ping_mode || 'none', role_mention: sendResult?.role_mention || '' });
        } catch (err) {
            results.push({ sku: item.sku, category: 'pokemon', scope: 'super_admin', user_id: null, success: false, error: err.message || String(err) });
        }
    } else {
        results.push({ sku: item.sku, category: 'pokemon', scope: 'super_admin', skipped: 'monitor_webhook_not_configured' });
    }

    if (!superAdminOnly) {
        const adminMonitorConfigs = await getAllAdminMonitorGroupConfigs().catch(() => []);
        const seen = new Set([String(superRoute.webhook_url || '').trim()].filter(Boolean));
        for (const adminConfig of adminMonitorConfigs) {
            const route = normalizeMonitorGroupConfig(adminConfig.monitor_groups?.pokemon);
            const url = String(route.webhook_url || '').trim();
            if (!url || seen.has(url)) continue;
            seen.add(url);
            usedTargets.push({ category: 'pokemon', scope: 'admin', user_id: adminConfig.user_id, webhook_url: url.slice(0, 80), ping_mode: route.ping_mode || 'none', role_mention: route.role_mention || '' });
            try {
                const sendResult = await sendMonitorDiscordWebhook(route, item);
                results.push({ sku: item.sku, category: 'pokemon', scope: 'admin', user_id: adminConfig.user_id, success: true, attempt: sendResult?.attempt || 1, ping_mode: sendResult?.ping_mode || 'none', role_mention: sendResult?.role_mention || '' });
            } catch (err) {
                results.push({ sku: item.sku, category: 'pokemon', scope: 'admin', user_id: adminConfig.user_id, success: false, error: err.message || String(err) });
            }
        }
    }
    return { item, results, usedTargets };
}


function isQueuePassPayload(payload = {}) {
    const { embed, fields } = extractEmbedFields(payload || {});
    const site = String(fields['site'] || payload.site || '').trim().toLowerCase();
    const title = decodeHtmlEntities(String(embed?.title || '')).replace(/\*\*/g, '').trim().toLowerCase();
    return site === 'queueit' || title.includes('successful queue pass');
}

function extractQueuePassData(payload = {}) {
    const { embed, fields } = extractEmbedFields(payload || {});
    const clean = (value = '') => decodeHtmlEntities(String(value || '')).replace(/\|\|/g, '').trim();
    const checkoutLink = clean(embed?.description || payload.checkout_link || payload.url || '');
    const extensionLink = clean(fields['extension link'] || payload.extension_link || '');
    const mode = clean(fields['mode'] || payload.mode || 'normal');
    return { checkoutLink, extensionLink, mode };
}

function queuePassEventKey(payload = {}) {
    const data = extractQueuePassData(payload);
    const stable = data.checkoutLink || data.extensionLink || JSON.stringify(payload || {});
    return crypto.createHash('sha256').update(stable).digest('hex');
}

async function claimQueuePassDiscordDestination(payload = {}) {
    const settings = await getAppSetting('webhook_settings', {});
    const reservedCount = Math.max(0, Math.min(100, Number(settings?.queue_pass_reserved_count ?? 2) || 0));
    const eventKey = queuePassEventKey(payload);
    const { data, error } = await supabase.rpc('claim_queue_pass_destination', {
        p_event_key: eventKey,
        p_reserved_count: reservedCount
    });
    if (error) throw new Error(`Queue-pass routing SQL is not installed or failed: ${error.message}`);
    const row = Array.isArray(data) ? data[0] : data;
    if (!row?.webhook_url) throw new Error('No eligible queue-pass Discord webhook is configured. Add the super-admin public checkout webhook and at least one admin checkout webhook.');
    return {
        eventKey,
        reservedCount,
        routeId: row.route_id || null,
        scope: row.destination_scope || 'unknown',
        userId: row.destination_user_id || null,
        webhookUrl: String(row.webhook_url || '').trim(),
        brandLabel: String(row.brand_label || '').trim(),
        destinationName: String(row.destination_name || '').trim(),
        reused: !!row.reused
    };
}

async function sendQueuePassDiscordNotification(payload = {}) {
    const route = await claimQueuePassDiscordDestination(payload);
    const data = extractQueuePassData(payload);
    const destinationLabel = route.destinationName || (route.scope === 'super_admin_reserved'
        ? 'theshoreshacktcg super admin'
        : route.scope === 'super_admin_public'
            ? 'theshoreshacktcg public'
            : (route.brandLabel || 'Admin group'));
    const embed = {
        title: 'Successful Queue Pass',
        description: data.checkoutLink
            ? `[Open checkout link](${data.checkoutLink})`
            : 'A queue pass was received, but no checkout URL was found.',
        fields: [
            { name: 'Site', value: 'queueit', inline: true },
            { name: 'Mode', value: data.mode || 'normal', inline: true },
            { name: 'Assigned Group', value: destinationLabel, inline: true },
            { name: 'Important', value: 'This link is assigned to this Discord group. Open it only when you are ready to complete checkout so two people do not use the same pass.', inline: false }
        ],
        color: 65280,
        timestamp: new Date().toISOString(),
        footer: { text: route.scope === 'super_admin_reserved' ? 'Private reserved queue pass' : 'Round-robin queue-pass distribution' }
    };
    if (data.extensionLink) {
        embed.fields.push({ name: 'Extension Link', value: `[Open extension link](${data.extensionLink})`, inline: false });
    }
    return enqueueDiscordWebhookJob(route.webhookUrl, async () => {
        const response = await globalThis.fetch(route.webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: route.brandLabel || 'The Shore Shack', embeds: [embed] })
        });
        const text = response.ok ? '' : await response.text().catch(() => '');
        if (!response.ok) throw new Error(`Discord webhook failed (${response.status}): ${text}`);
        return { success: true, scope: route.scope, admin_user_id: route.userId, destination_name: destinationLabel, route_id: route.routeId, reused: route.reused, queue_pass: true };
    });
}

async function sendCheckoutDiscordNotificationsForPayload(payload = {}, matchedUser = null, extra = {}) {
    const raffle = readShikariTargetRaffleEntry(payload);
    if (raffle) {
        const product = extra.raffleProduct || (await lookupShikariRaffleProducts(supabase, [raffle.sku])).get(raffle.sku) || {};
        return sendCheckoutDiscordNotifications({
            raw_payload:payload,
            status:'raffle_entered',
            site:'target',
            source:'shikari',
            sku:raffle.sku,
            credits_charged:0,
            raffle_product:product
        }, matchedUser || null, { routingMode:extra.routingMode || (matchedUser?.id ? 'all' : 'super_admin_only') });
    }
    if (isQueuePassPayload(payload)) {
        return [await sendQueuePassDiscordNotification(payload)];
    }
    if (extra?.order && typeof extra.order === 'object') {
        return sendCheckoutDiscordNotifications(extra.order, matchedUser || null, { routingMode: extra?.routingMode || 'all' });
    }

    const normalized = await enrichCheckoutProductFromStoredCatalog(normalizeIncomingOrderPayload(payload || {}));
    const explicitCredits = extra?.credits_charged !== undefined && extra?.credits_charged !== null
        ? asWholeCredits(extra.credits_charged, 0)
        : asWholeCredits(payload?.credits_charged ?? payload?.credits ?? normalized?.credits_charged ?? 0, 0);
    const pseudoOrder = {
        raw_payload: payload,
        status: extra.status || 'processed',
        site: normalized.site,
        source: normalized.source,
        credits_charged: explicitCredits,
        product_name: normalized.product_name,
        external_order_id: normalized.external_order_id,
        order_number: normalized.order_number,
        sku: normalized.sku
    };
    return sendCheckoutDiscordNotifications(pseudoOrder, matchedUser || null, { routingMode: extra?.routingMode || 'all' });
}

async function sendUnmatchedCheckoutDiscordNotification(payload = {}, errorMessage = '') {
    const globalSettings = await getAppSetting('webhook_settings', {});
    const webhookUrl = String(globalSettings?.discord_webhook_url || '').trim();
    if (!webhookUrl) return { skipped: 'discord_webhook_not_configured' };
    const normalized = await enrichCheckoutProductFromStoredCatalog(normalizeIncomingOrderPayload(payload || {}));
    const body = JSON.stringify({
        username: 'The Shore Shack',
        embeds: [{
            title: 'Checkout Webhook Received • Unmatched User',
            description: normalized.product_name || payload.product_name || 'Checkout webhook received',
            fields: [
                { name: 'Site', value: String(normalized.site || payload.site || '-'), inline: true },
                { name: 'Source', value: String(normalized.source || payload.source || '-'), inline: true },
                { name: 'Profile / Email', value: String(payload.profile_name || payload.email || payload.customer_email || '-'), inline: true },
                { name: 'SKU', value: String(normalized.sku || payload.sku || '-'), inline: true },
                { name: 'Quantity', value: String(normalized.quantity || payload.quantity || 1), inline: true },
                { name: 'Error', value: errorMessage || 'Could not match webhook payload to a user', inline: false },
                { name: 'Product Link', value: String(normalized.product_url || payload.product_url || '-'), inline: false }
            ],
            thumbnail: normalized.image_url ? { url: normalized.image_url } : undefined,
            timestamp: new Date().toISOString()
        }]
    });
    return enqueueDiscordWebhookJob(webhookUrl, async () => {
        const response = await globalThis.fetch(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
        if (!response.ok) throw new Error(`Discord webhook failed (${response.status})`);
        return { success: true };
    });
}

function decodeHtmlEntities(value = '') {
    let text = String(value || '');
    if (!text) return '';
    const named = {
        amp: '&',
        lt: '<',
        gt: '>',
        quot: '"',
        apos: "'",
        nbsp: ' ',
        mdash: '—',
        ndash: '–',
        rsquo: '’',
        lsquo: '‘',
        rdquo: '”',
        ldquo: '“',
        hellip: '…',
        copy: '©',
        reg: '®',
        trade: '™',
        eacute: 'é',
        Eacute: 'É'
    };
    text = text.replace(/&#(\d+);/g, (_, n) => {
        const code = Number(n);
        return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    });
    text = text.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
        const code = parseInt(h, 16);
        return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    });
    text = text.replace(/&([a-zA-Z]+);/g, (m, name) => Object.prototype.hasOwnProperty.call(named, name) ? named[name] : m);
    return text;
}

function normalizeMonitorType(value = '') {
    const t = String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (['pokemon','pokmon'].includes(t)) return 'pokemon';
    if (['onepiece'].includes(t)) return 'onepiece';
    if (['sport','sports','sportscards','sportscard'].includes(t)) return 'sports';
    if (['othertcg','mtg','magic','lorcana','yugioh','yugio','digimon','dragonball','unionarena','weiss'].includes(t)) return 'othertcg';
    if (['lowkey','other','lowkeyflips','flips'].includes(t)) return 'lowkey';
    return '';
}

function classifyMonitorType({ title = '', productType = '', url = '' }) {
    const explicit = normalizeMonitorType(productType);
    if (explicit) return explicit;
    const hay = decodeHtmlEntities(`${title} ${url}`).toLowerCase();
    if (/pokemon|pok[eé]mon/.test(hay)) return 'pokemon';
    if (/one\s*piece/.test(hay)) return 'onepiece';
    if (/magic|mtg|lorcana|yu-?gi-?oh|yugioh|digimon|dragon ball|union arena|weiss/.test(hay)) return 'othertcg';
    if (/topps|panini|upper deck|sports card|baseball card|basketball card|football card|soccer card|hockey card/.test(hay)) return 'sports';
    return 'lowkey';
}


function extractEmbedFields(payload = {}) {
    const embed = Array.isArray(payload.embeds) ? (payload.embeds[0] || {}) : {};
    const fields = Array.isArray(embed.fields) ? embed.fields : [];
    const map = {};
    const list = [];
    for (const field of fields) {
        const key = String(field?.name || '').trim().toLowerCase();
        const value = decodeHtmlEntities(String(field?.value || '').trim());
        if (key) map[key] = value;
        list.push({ key, value, raw: field });
    }
    return { embed, fields: map, fieldList: list };
}

function extractMarkdownLink(value = '') {
    const match = String(value || '').match(/\[([^\]]+)\]\(([^)]+)\)/);
    return match ? { text: String(match[1] || '').trim(), url: String(match[2] || '').trim() } : null;
}

function looksLikeUrl(value = '') {
    return /^https?:\/\//i.test(String(value || '').trim());
}

function splitMonitorPipeValues(value = '') {
    return String(value || '')
        .split(/\s*\|\s*/)
        .map((v) => String(v || '').trim())
        .filter(Boolean);
}

function cleanMonitorPriceValue(value) {
    if (value == null) return '';
    const raw = String(value).trim();
    if (!raw) return '';
    const money = raw.match(/\$?\d+(?:\.\d{1,2})?/);
    if (!money) return raw.replace(/^\$+/, '');
    return money[0].replace(/^\$+/, '');
}

function normalizeMonitorSite(value = '') {
    const raw = String(value || '').trim().toLowerCase();
    if (raw.startsWith('target')) return 'target';
    if (raw.startsWith('walmart')) return 'walmart';
    if (raw.startsWith('amazon')) return 'amazon';
    if (raw.startsWith('hot topic') || raw.startsWith('hottopic')) return 'hottopic';
    if (raw.startsWith('box lunch') || raw.startsWith('boxlunch')) return 'boxlunch';
    return raw;
}


function extractAmazonAsin(value = '') {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const direct = raw.match(/(B0[A-Z0-9]{8})/i);
    if (direct) return String(direct[1] || '').toUpperCase();
    const fromDp = raw.match(/\/dp\/([A-Z0-9]{10})/i);
    if (fromDp) return String(fromDp[1] || '').toUpperCase();
    return '';
}

function siteAliasesForCatalog(site = '') {
    const normalized = normalizeMonitorSite(site);
    if (normalized === 'amazon') return ['amazon', 'amazonv3'];
    if (normalized === 'target') return ['target', 'targetgo'];
    if (normalized === 'walmart') return ['walmart'];
    return [normalized].filter(Boolean);
}

async function fetchCatalogProductDetailsForMonitor(item = {}) {
    try {
        const aliases = siteAliasesForCatalog(item.site);
        const sku = String(item.sku || '').trim();
        if (!aliases.length || !sku) return null;
        const { data, error } = await supabase
            .from('catalog_products')
            .select('site, sku, product_name, image_url, product_url, default_max_price')
            .in('site', aliases)
            .eq('sku', sku)
            .limit(1)
            .maybeSingle();
        if (error) return null;
        if (!data) return null;
        return {
            title: String(data.product_name || '').trim(),
            image: String(data.image_url || '').trim(),
            url: String(data.product_url || '').trim(),
            price: data.default_max_price == null ? '' : String(Number(data.default_max_price).toFixed(2)),
            site: String(data.site || '').trim().toLowerCase(),
            category: classifyMonitorType({ title: String(data.product_name || ''), productType: '', url: String(data.product_url || '') })
        };
    } catch {
        return null;
    }
}

async function fetchTargetItemDetailsBySku(sku) {
    const clean = String(sku || '').trim();
    if (!clean) return null;
    const url = `https://www.target.com/p/-/A-${encodeURIComponent(clean)}`;
    const response = await globalThis.fetch(url, {
        headers: {
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
            'accept-language': 'en-US,en;q=0.9'
        }
    });
    if (!response.ok) return null;
    const html = await response.text();
    if (!html || html.length < 1000) return null;
    const $ = cheerio.load(html);
    const title = $('meta[property="og:title"]').attr('content') || $('title').text().trim() || '';
    const image = $('meta[property="og:image"]').attr('content') || $('img[src*="target.scene7"]').first().attr('src') || '';
    const priceText = $('meta[property="product:price:amount"]').attr('content') || $('[data-test="product-price"]').first().text().trim() || $('[data-test="current-price"]').first().text().trim() || '';
    const price = cleanMonitorPriceValue(priceText || '');
    let cartLimit = null;
    const limitPatterns = [
        /maxOrderQuantity"?\s*[:=]\s*(\d{1,3})/i,
        /order[_ ]?limit"?\s*[:=]\s*(\d{1,3})/i,
        /max[_ ]?quantity"?\s*[:=]\s*(\d{1,3})/i,
        /limit\s+(?:of\s+)?(\d{1,3})\s+(?:per|qty|quantity)/i
    ];
    for (const pattern of limitPatterns) {
        const m = html.match(pattern);
        if (m) {
            cartLimit = Number(m[1]);
            break;
        }
    }
    return {
        title: decodeHtmlEntities(String(title || '').replace(/\s*:[^:]*Target\s*$/i, '').trim()),
        image: String(image || '').trim(),
        price,
        url,
        cartLimit
    };
}

async function enrichMonitorItems(items = []) {
    const enriched = [];
    for (const item of items) {
        const next = { ...item };
        next.site = normalizeMonitorSite(next.site);
        next.title = decodeHtmlEntities(String(next.title || '').trim());

        if (next.site === 'amazon') {
            const asin = extractAmazonAsin(next.sku || next.url || next.title);
            if (asin) {
                next.sku = asin;
                next.url = next.url || `https://www.amazon.com/dp/${asin}`;
            }
            const catalog = await fetchCatalogProductDetailsForMonitor(next);
            if (catalog) {
                next.title = catalog.title || next.title;
                next.image = catalog.image || next.image;
                next.url = next.url || catalog.url || next.url;
                next.price = cleanMonitorPriceValue(next.price) || cleanMonitorPriceValue(catalog.price) || next.price;
                next.category = catalog.category || next.category;
            }
            next.price = cleanMonitorPriceValue(next.price);
            if (!next.category || next.category === 'lowkey') {
                next.category = classifyMonitorType({ title: next.title, productType: next.productType, url: next.url });
            }
            enriched.push(next);
            continue;
        }

        // Target catalog data is authoritative for identity fields. Always check it when a SKU is
        // present so a manually shortened webhook title (for example "Star Trek Bundle") cannot
        // hide the official Target title and send the item to the wrong Discord category.
        const preferTargetCatalog = next.site === 'target' && !!next.sku;
        const needsCatalog = !!next.sku && (preferTargetCatalog || !next.image || !next.url || !next.title || !cleanMonitorPriceValue(next.price));
        if (needsCatalog) {
            const catalog = await fetchCatalogProductDetailsForMonitor(next);
            if (catalog) {
                next.title = preferTargetCatalog ? (catalog.title || next.title) : (next.title || catalog.title || next.title);
                next.image = preferTargetCatalog ? (catalog.image || next.image) : (next.image || catalog.image || next.image);
                next.url = preferTargetCatalog ? (catalog.url || next.url) : (next.url || catalog.url || next.url);
                next.price = cleanMonitorPriceValue(next.price) || cleanMonitorPriceValue(catalog.price) || next.price;
                next.category = preferTargetCatalog ? (catalog.category || next.category) : (next.category || catalog.category || next.category);
            }
        }

        const site = String(next.site || '').toLowerCase();
        const needsLookup = site.includes('target') && (!!next.sku) && (!next.image || !next.url || !next.title || !cleanMonitorPriceValue(next.price));
        if (needsLookup) {
            try {
                const details = await fetchTargetItemDetailsBySku(next.sku);
                if (details) {
                    next.title = next.title || details.title || next.title;
                    next.image = next.image || details.image || next.image;
                    next.url = next.url || details.url || next.url;
                    next.price = cleanMonitorPriceValue(next.price) || details.price || next.price;
                    next.cartLimit = next.cartLimit || details.cartLimit || null;
                }
            } catch (err) {
                console.error('Target monitor enrichment failed:', err.message || err);
            }
        }
        next.price = cleanMonitorPriceValue(next.price);
        if (!next.category || next.category === 'lowkey') {
            next.category = classifyMonitorType({ title: next.title, productType: next.productType, url: next.url });
        }
        enriched.push(next);
    }
    return enriched;
}

function extractMonitorItems(payload = {}) {
    const items = [];
    const { embed, fields, fieldList } = extractEmbedFields(payload);
    const baseSite = normalizeMonitorSite(String(payload.site || payload.source || fields['site'] || '').trim().toLowerCase());
    const explicitType = String(payload.product_type || payload.category || fields['category'] || '').trim();
    const baseImage = String(payload.image_url || payload.image || embed.thumbnail?.url || embed.image?.url || '').trim();
    const productFieldValue = String(fields['product'] || '').trim();
    const productFieldLink = extractMarkdownLink(productFieldValue);
    const rawBaseUrl = payload.product_url || payload.url || payload.link || fields['product link'] || productFieldLink?.url || embed.url || '';
    const baseUrl = looksLikeUrl(rawBaseUrl) ? String(rawBaseUrl).trim() : '';
    const basePrice = payload.price ?? payload.Price ?? fields['price'] ?? null;
    const skuFieldRaw = String(fields['sku'] || payload.sku || payload.SKU || '').trim();
    const fallbackSku = extractAmazonAsin(skuFieldRaw || ((baseSite.includes('amazon') && productFieldValue) ? productFieldValue : '')) || skuFieldRaw || ((baseSite.includes('amazon') && productFieldValue) ? productFieldValue : '');
    const offerId = String(fields['offer id'] || payload.offer_id || payload.offerId || '').trim();
    const amazonAtcLinks = fieldList
        .filter((field) => field.key.startsWith('atc link'))
        .map((field) => ({
            label: String(field.raw?.name || field.key || '').trim(),
            url: extractMarkdownLink(field.value)?.url || ''
        }))
        .filter((row) => row.url);

    const arr = Array.isArray(payload.items) ? payload.items : [];
    for (const row of arr) {
        items.push({
            sku: String(row.sku || row.SKU || '').trim(),
            title: decodeHtmlEntities(String(row.title || row.name || row.product_name || '').trim()),
            price: row.price ?? row.Price ?? null,
            url: String(row.url || row.product_url || row.link || '').trim(),
            image: String(row.image || row.image_url || row.thumbnail || '').trim(),
            site: String(row.site || baseSite).trim().toLowerCase(),
            stock: row.stock ?? row.stock_count ?? row.quantity ?? null,
            cartLimit: row.cart_limit ?? row.max_order_quantity ?? row.cart_limit_qty ?? null,
            productType: String(row.product_type || explicitType || '').trim(),
            offerId: String(row.offer_id || row.offerId || offerId || '').trim(),
            atcLinks: Array.isArray(row.atcLinks) ? row.atcLinks : amazonAtcLinks
        });
    }

    const skuFromField = String(fields['instock skus'] || fields['instock sku'] || payload.instock_skus || payload.skus || '').trim();
    const skuList = splitMonitorPipeValues(skuFromField);
    const titleSkuField = String(fields['title/sku'] || fields['title sku'] || payload.title || payload.product_name || '').trim();
    const titleList = splitMonitorPipeValues(titleSkuField);
    const priceList = splitMonitorPipeValues(basePrice || '');

    if (skuList.length) {
        for (let i = 0; i < skuList.length; i += 1) {
            const sku = skuList[i];
            const resolvedSku = extractAmazonAsin(sku) || sku;
            items.push({
                sku: resolvedSku,
                title: decodeHtmlEntities(titleList[i] || titleList[0] || ''),
                price: priceList[i] || priceList[0] || '',
                url: baseUrl,
                image: baseImage,
                site: baseSite,
                stock: payload.stock_count ?? fields['stock'] ?? null,
                cartLimit: payload.cart_limit ?? fields['cart limit'] ?? null,
                productType: explicitType,
                offerId,
                atcLinks: amazonAtcLinks
            });
        }
    }

    if (!items.length) {
        const possibleSku = String(payload.sku || payload.SKU || '').trim();
        items.push({
            sku: possibleSku || fallbackSku,
            title: decodeHtmlEntities(titleList[0] || (productFieldLink?.text || (!looksLikeUrl(productFieldValue) ? productFieldValue : '')) || ''),
            price: priceList[0] || cleanMonitorPriceValue(basePrice || ''),
            url: baseUrl,
            image: baseImage,
            site: baseSite,
            stock: payload.stock_count ?? fields['stock'] ?? null,
            cartLimit: payload.cart_limit ?? fields['cart limit'] ?? null,
            productType: explicitType,
            offerId,
            atcLinks: amazonAtcLinks
        });
    }

    const deduped = [];
    const seen = new Set();
    for (const item of items.filter((x) => x.sku || x.title || x.url)) {
        const key = `${String(item.sku || '').trim()}::${String(item.title || '').trim()}::${String(item.url || '').trim()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(item);
    }
    return deduped;
}

function buildProductUrl(site, sku, fallbackUrl='', title = '', image = '') {
    if (fallbackUrl) return fallbackUrl;
    const s = String(site||'').toLowerCase();
    const clean = String(sku||'').trim();
    if (s.includes('boxlunch')) {
        return buildBoxLunchUrl({ title, image, url: fallbackUrl });
    }
    if (s.includes('hottopic') || s.includes('hot topic')) {
        return buildHotTopicUrl({ title, image, url: fallbackUrl });
    }
    if (s.includes('amazon')) {
        if (clean) return `https://www.amazon.com/dp/${clean}`;
        return '';
    }
    if (!clean) return '';
    if (s.includes('target')) return `https://www.target.com/p/-/A-${clean}`;
    if (s.includes('walmart')) return `https://www.walmart.com/ip/${clean}`;
    if (s.includes('sams')) return `https://www.samsclub.com/s/${encodeURIComponent(clean)}`;
    return '';
}

function normalizeMonitorGroupConfig(raw) {
    if (typeof raw === 'string') {
        return { webhook_url: String(raw || '').trim(), ping_mode: 'none', role_mention: '' };
    }
    const value = raw && typeof raw === 'object' ? raw : {};
    const pingMode = ['none', 'everyone', 'role'].includes(String(value.ping_mode || '').trim().toLowerCase())
        ? String(value.ping_mode || '').trim().toLowerCase()
        : 'none';
    return {
        webhook_url: String(value.webhook_url || value.url || '').trim(),
        ping_mode: pingMode,
        role_mention: String(value.role_mention || '').trim()
    };
}

function getMonitorMentionText(routeConfig) {
    const config = normalizeMonitorGroupConfig(routeConfig);
    if (config.ping_mode === 'everyone') return '@everyone';
    if (config.ping_mode === 'role' && config.role_mention) return config.role_mention;
    return '';
}

async function sendMonitorDiscordWebhook(routeConfigOrUrl, item) {
    const routeConfig = normalizeMonitorGroupConfig(routeConfigOrUrl);
    const webhookUrl = routeConfig.webhook_url || (typeof routeConfigOrUrl === 'string' ? String(routeConfigOrUrl).trim() : '');
    const finalUrl = buildProductUrl(item.site, item.sku, item.url, item.title, item.image);
    const cleanPrice = cleanMonitorPriceValue(item.price);
    const mentionText = getMonitorMentionText(routeConfig);
    const displayPrice = cleanPrice && cleanPrice.toUpperCase() !== 'N/A' ? `$${cleanPrice}` : '-';
    const fields = [
        { name: 'Site', value: String(item.site || '-'), inline: true },
        { name: 'Category', value: String(item.category || 'lowkey'), inline: true },
        { name: 'SKU', value: String(item.sku || '-'), inline: true },
        { name: 'Price', value: displayPrice, inline: true }
    ];
    if (item.offerId) {
        fields.push({ name: 'Offer ID', value: String(item.offerId), inline: false });
    }
    if (item.cartLimit != null && String(item.cartLimit).trim() !== '') {
        fields.push({ name: 'Cart Limit', value: String(item.cartLimit), inline: true });
    }
    if (finalUrl) {
        fields.push({ name: 'Product Link', value: finalUrl, inline: false });
    }
    const atcLinks = Array.isArray(item.atcLinks) ? item.atcLinks.filter((row) => row && row.url) : [];
    if (atcLinks.length) {
        const allowedQty = new Set(['1', '3', '5']);
        const formattedAtcLinks = atcLinks
            .map((row) => {
                const qtyMatch = String(row.label || '').match(/(\d+)x/i);
                const qty = qtyMatch ? String(qtyMatch[1]) : '';
                if (qty && !allowedQty.has(qty)) return null;
                const label = qty ? `ATC ${qty}x` : String(row.label || 'ATC').replace(/^ATC Link\s*/i, 'ATC ');
                return `[${label}](${row.url})`;
            })
            .filter(Boolean)
            .slice(0, 3);
        if (formattedAtcLinks.length) {
            fields.push({ name: 'ATC Links', value: formattedAtcLinks.join(' • '), inline: false });
        }
    }
    const body = JSON.stringify({
        username: 'In Stock Monitor',
        content: mentionText || undefined,
        allowed_mentions: { parse: ['everyone', 'roles'] },
        embeds: [{
            title: decodeHtmlEntities(item.title || item.sku || 'In stock item'),
            description: item.isStatusEvent ? 'Pokemon Center status notification' : 'Item restocked',
            url: finalUrl || undefined,
            fields,
            thumbnail: item.image ? { url: item.image } : undefined,
            timestamp: new Date().toISOString()
        }]
    });
    return enqueueDiscordWebhookJob(webhookUrl, async () => {
        for (let attempt = 1; attempt <= 5; attempt++) {
            const response = await globalThis.fetch(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
            if (response.ok) return { success: true, attempt, ping_mode: routeConfig.ping_mode || 'none', role_mention: routeConfig.role_mention || '' };
            const text = await response.text().catch(() => '');
            if (response.status === 429) {
                let retryMs = 5000;
                try {
                    const parsed = JSON.parse(text || '{}');
                    if (parsed?.retry_after != null) retryMs = Math.ceil(Number(parsed.retry_after) * 1000);
                } catch {}
                await new Promise((resolve) => setTimeout(resolve, retryMs));
                continue;
            }
            throw new Error(`Discord webhook failed (${response.status}): ${text || response.statusText}`);
        }
        throw new Error('Discord webhook failed after maximum retry attempts');
    });
}


function buildMonitorDiscordEmbed(item = {}) {
    const finalUrl = buildProductUrl(item.site, item.sku, item.url, item.title, item.image);
    const cleanPrice = cleanMonitorPriceValue(item.price);
    const displayPrice = cleanPrice && cleanPrice.toUpperCase() !== 'N/A' ? `$${cleanPrice}` : '-';
    const fields = [
        { name: 'Site', value: String(item.site || '-'), inline: true },
        { name: 'Category', value: String(item.category || 'lowkey'), inline: true },
        { name: 'SKU', value: String(item.sku || '-'), inline: true },
        { name: 'Price', value: displayPrice, inline: true }
    ];
    if (item.offerId) fields.push({ name: 'Offer ID', value: String(item.offerId), inline: false });
    if (item.cartLimit != null && String(item.cartLimit).trim() !== '') {
        fields.push({ name: 'Cart Limit', value: String(item.cartLimit), inline: true });
    }
    if (finalUrl) fields.push({ name: 'Product Link', value: finalUrl, inline: false });

    const atcLinks = Array.isArray(item.atcLinks) ? item.atcLinks.filter((row) => row && row.url) : [];
    if (atcLinks.length) {
        const allowedQty = new Set(['1', '3', '5']);
        const formattedAtcLinks = atcLinks
            .map((row) => {
                const qtyMatch = String(row.label || '').match(/(\d+)x/i);
                const qty = qtyMatch ? String(qtyMatch[1]) : '';
                if (qty && !allowedQty.has(qty)) return null;
                const label = qty ? `ATC ${qty}x` : String(row.label || 'ATC').replace(/^ATC Link\s*/i, 'ATC ');
                return `[${label}](${row.url})`;
            })
            .filter(Boolean)
            .slice(0, 3);
        if (formattedAtcLinks.length) fields.push({ name: 'ATC Links', value: formattedAtcLinks.join(' • '), inline: false });
    }

    return {
        title: decodeHtmlEntities(item.title || item.sku || 'In stock item'),
        description: item.isStatusEvent ? 'Pokemon Center status notification' : 'Item restocked',
        url: finalUrl || undefined,
        fields,
        thumbnail: item.image ? { url: item.image } : undefined,
        timestamp: new Date().toISOString()
    };
}

async function sendMonitorDiscordWebhookBatch(routeConfigOrUrl, items = []) {
    const routeConfig = normalizeMonitorGroupConfig(routeConfigOrUrl);
    const webhookUrl = routeConfig.webhook_url || (typeof routeConfigOrUrl === 'string' ? String(routeConfigOrUrl).trim() : '');
    if (!webhookUrl) throw new Error('Monitor Discord webhook URL is missing');
    const validItems = Array.isArray(items) ? items.filter(Boolean) : [];
    if (!validItems.length) return { success: true, sent: 0, attempts: [], message_ids: [] };

    // Discord allows up to 10 embeds, but the complete message also has a shared
    // character/size limit. Large product titles, links, and image URLs can make a
    // 9- or 10-embed monitor payload fail or disappear. Three embeds per request is
    // deliberately conservative and still avoids rapid one-request-per-SKU bursts.
    const mentionText = getMonitorMentionText(routeConfig);
    const chunks = [];
    for (let i = 0; i < validItems.length; i += 3) chunks.push(validItems.slice(i, i + 3));
    const attempts = [];
    const messageIds = [];

    // wait=true makes Discord return the created message instead of a bare 204.
    // This lets us verify that Discord actually created every monitor message.
    const deliveryUrl = (() => {
        try {
            const parsed = new URL(webhookUrl);
            parsed.searchParams.set('wait', 'true');
            return parsed.toString();
        } catch {
            return webhookUrl.includes('?') ? `${webhookUrl}&wait=true` : `${webhookUrl}?wait=true`;
        }
    })();

    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
        const chunk = chunks[chunkIndex];
        const body = JSON.stringify({
            username: 'In Stock Monitor',
            content: chunkIndex === 0 ? (mentionText || undefined) : undefined,
            allowed_mentions: { parse: ['everyone', 'roles'] },
            embeds: chunk.map(buildMonitorDiscordEmbed)
        });

        const result = await enqueueDiscordWebhookJob(webhookUrl, async () => {
            for (let attempt = 1; attempt <= 7; attempt += 1) {
                const response = await globalThis.fetch(deliveryUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body
                });
                const text = await response.text().catch(() => '');
                if (response.ok) {
                    let messageId = '';
                    if (text) {
                        try { messageId = String(JSON.parse(text)?.id || ''); } catch {}
                    }
                    if (!messageId && response.status !== 204) {
                        throw new Error(`Discord returned success without a message id: ${text || response.statusText}`);
                    }
                    return { success: true, attempt, message_id: messageId };
                }
                if (response.status === 429) {
                    let retryMs = 5000;
                    try {
                        const parsed = JSON.parse(text || '{}');
                        if (parsed?.retry_after != null) {
                            const rawRetry = Number(parsed.retry_after);
                            retryMs = rawRetry > 1000 ? Math.ceil(rawRetry) : Math.ceil(rawRetry * 1000);
                        }
                    } catch {}
                    await new Promise((resolve) => setTimeout(resolve, Math.max(1000, retryMs + 250)));
                    continue;
                }
                if (response.status >= 500) {
                    await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
                    continue;
                }
                throw new Error(`Discord webhook failed (${response.status}): ${text || response.statusText}`);
            }
            throw new Error('Discord webhook failed after maximum retry attempts');
        });
        attempts.push(result?.attempt || 1);
        if (result?.message_id) messageIds.push(result.message_id);
    }

    return {
        success: true,
        sent: validItems.length,
        chunks: chunks.length,
        attempts,
        message_ids: messageIds,
        ping_mode: routeConfig.ping_mode || 'none',
        role_mention: routeConfig.role_mention || ''
    };
}

function maskEmail(email = '') {
    const value = String(email || '').trim().toLowerCase();
    const parts = value.split('@');
    if (parts.length !== 2) return value || '-';
    const [name, domain] = parts;
    const maskedName = name.length <= 2 ? `${name[0] || '*'}*` : `${name.slice(0, 2)}***`;
    return `${maskedName}@${domain}`;
}

function spoilerDiscordValue(value = '') {
    const raw = String(value || '').trim();
    if (!raw || raw === '-') return '-';
    if (/^\|\|[\s\S]*\|\|$/.test(raw)) return raw;
    return `||${raw}||`;
}


function stripDiscordSpoilerValue(value = '') {
    return decodeHtmlEntities(String(value || '')).replace(/^\|\|/, '').replace(/\|\|$/, '').trim();
}

function extractCheckoutLineItems(payload = {}) {
    const { fields: rawFields } = extractEmbedFields(payload || {});
    const itemsByIndex = new Map();
    let globalQuantity = 1;

    for (const [rawName, rawValue] of Object.entries(rawFields || {})) {
        const name = String(rawName || '').trim();
        const lowerName = name.toLowerCase();
        const value = stripDiscordSpoilerValue(rawValue);

        if (/^(quantity|qty)$/i.test(name)) {
            const qty = Number(String(value).replace(/[^0-9.-]/g, ''));
            if (Number.isFinite(qty) && qty > 0) globalQuantity = Math.max(1, Math.round(qty));
            continue;
        }

        // Existing multi-item formats: Product (1), Price (1), Quantity (1)
        let match = lowerName.match(/^(product|price|quantity)\s*\((\d+)\)$/i);
        if (match) {
            const key = match[1].toLowerCase();
            const index = Number(match[2]);
            if (!Number.isFinite(index) || index < 1) continue;
            const current = itemsByIndex.get(index) || { index };
            if (key === 'product') current.product = value;
            if (key === 'price') {
                current.price = value;
                const priceNumber = Number(String(value).replace(/[^0-9.-]/g, ''));
                if (Number.isFinite(priceNumber)) current.priceNumber = priceNumber;
            }
            if (key === 'quantity') {
                current.quantity = value;
                const qtyNumber = Number(String(value).replace(/[^0-9.-]/g, ''));
                if (Number.isFinite(qtyNumber)) current.quantityNumber = Math.max(1, Math.round(qtyNumber));
            }
            itemsByIndex.set(index, current);
            continue;
        }

        // Stellar Supreme format: Product 1 - Name / Size / Price, and singular Product - Name.
        match = lowerName.match(/^product\s*(\d+)?\s*-\s*(name|size|price|quantity)$/i);
        if (match) {
            const index = Number(match[1] || 1);
            const key = match[2].toLowerCase();
            const current = itemsByIndex.get(index) || { index };
            if (key === 'name') current.product = value;
            if (key === 'size') current.size = value;
            if (key === 'price') {
                current.price = value;
                const priceNumber = Number(String(value).replace(/[^0-9.-]/g, ''));
                if (Number.isFinite(priceNumber)) current.priceNumber = priceNumber;
            }
            if (key === 'quantity') {
                const qtyNumber = Number(String(value).replace(/[^0-9.-]/g, ''));
                if (Number.isFinite(qtyNumber)) current.quantityNumber = Math.max(1, Math.round(qtyNumber));
            }
            itemsByIndex.set(index, current);
        }
    }

    return Array.from(itemsByIndex.values())
        .sort((a, b) => a.index - b.index)
        .filter((item) => item.product && !/^n\/?a$/i.test(item.product) && Number(item.priceNumber ?? 1) !== 0)
        .map((item) => ({
            index: item.index,
            product: item.product,
            size: item.size || '',
            price: item.price || '-',
            priceNumber: item.priceNumber,
            quantity: item.quantityNumber || globalQuantity || 1
        }));
}

function getBotCheckoutTime(payload = {}, order = {}) {
    const { embed } = extractEmbedFields(payload || {});
    const rawFooter = decodeHtmlEntities(String(embed?.footer?.text || '')).trim();
    const explicit = decodeHtmlEntities(String(payload.checkout_time || payload.timestamp || embed?.timestamp || '')).trim();
    const candidates = [explicit, rawFooter];
    for (const raw of candidates) {
        const m = String(raw || '').match(/\b(\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM))\b/i);
        if (m) return m[1].replace(/\s+/g, ' ').toUpperCase();
    }
    const created = new Date(order?.created_at || 0);
    if (Number.isFinite(created.getTime())) {
        try {
            return new Intl.DateTimeFormat('en-US', {
                timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true
            }).format(created);
        } catch (_) {}
    }
    return '';
}

function formatCheckoutItemsForDiscord(items = []) {
    const lines = (Array.isArray(items) ? items : []).map((item) => {
        const qty = item.quantity || 1;
        const price = item.price && item.price !== '-' ? `$${String(item.price).replace(/^\$/, '')}` : '-';
        const size = item.size ? ` — Size ${item.size}` : '';
        return `${item.index || ''}. ${item.product || '-'}${size} — Qty ${qty} — ${price}`;
    }).filter(Boolean);
    const text = lines.join('\n');
    return text.length > 1000 ? `${text.slice(0, 997)}...` : (text || '-');
}


function maskSensitiveAccountForAdmin(value = '') {
    const raw = String(value || '').replace(/\|\|/g, '').trim();
    if (!raw) return '-';
    const email = extractEmail(raw);
    if (email) return maskEmail(email);
    if (raw.includes(':')) return `${raw.split(':')[0]}:hidden`;
    return raw.length > 6 ? `${raw.slice(0, 3)}***` : 'hidden';
}

async function buildCheckoutDiscordBody({
    order,
    userEmail = '',
    discordHandle = '',
    brandLabel = '',
    username = 'The Shore Shack',
    includeSensitive = false
}) {
    const payload = order.raw_payload || {};
    const raffle = readShikariTargetRaffleEntry(payload);
    if (raffle) {
        const product = order.raffle_product || (await lookupShikariRaffleProducts(supabase, [raffle.sku])).get(raffle.sku) || {};
        return JSON.stringify(buildRaffleEntryDiscordMessage(raffle, {
            productName:product.name || raffleProductName(order.product_name),
            productImageUrl:product.imageUrl,
            discordHandle, username, includeSensitive
        }));
    }
    const normalized = await enrichCheckoutProductFromStoredCatalog(normalizeIncomingOrderPayload(payload));
    const checkoutType = classifyCheckoutWebhookType(order);
    const isInsufficient = String(order.status || '') === 'insufficient_credits';
    const mentionText = checkoutType === 'success' ? formatDiscordMention(discordHandle, userEmail) : '';
    const { fields: rawFields } = extractEmbedFields(payload);
    const fraudStatus = decodeHtmlEntities(String(rawFields['fraud status'] || payload.fraud_status || '')).trim();
    const proxyValue = decodeHtmlEntities(String(rawFields['proxy'] || payload.proxy || payload.proxy_used || '')).trim();

    const siteLabel = String(order.site || normalized.site || order.source || 'Bot');
    let title = '';
    let footerText = '';
    let description = '';

    if (checkoutType === 'error') {
        const { embed } = extractEmbedFields(payload);
        const rawTitle = decodeHtmlEntities(String(embed?.title || '')).replace(/\*\*/g, '').trim();
        const rawDesc = decodeHtmlEntities(String(embed?.description || '')).trim();
        title = `${rawTitle || 'Checkout Error'} • ${siteLabel}${fraudStatus ? ` • ${fraudStatus}` : ''}`;
        description = rawDesc || normalized.product_name || order.product_name || 'Checkout error received';
        footerText = decodeHtmlEntities(String(embed?.footer?.text || '')).trim() || 'Checkout error captured by The Shore Shack';
    } else {
        const statusValue = String(order.status || '');
        const awaitingConfirmation = statusValue === 'waiting_confirmation';
        const pendingAmazonEmailVerification = statusValue === 'pending_email_verification';
        title = isInsufficient
            ? `Checkout Logged • Credits Needed`
            : pendingAmazonEmailVerification
                ? `Possible Amazon Checkout • Pending Email Verification`
                : awaitingConfirmation
                    ? `Checkout Submitted • Awaiting Email Confirmation • ${siteLabel}`
                    : `Successful Checkout • ${siteLabel}`;
        description = normalized.product_name || order.product_name || 'Checkout received';
        footerText = isInsufficient
            ? 'Order saved without charging credits'
            : pendingAmazonEmailVerification
                ? 'Private super-admin alert only • no credits charged and no user-facing success sent yet'
                : awaitingConfirmation
                    ? 'The Shore Shack is waiting for the retailer confirmation email'
                    : 'Youve Been Served by The Shore Shack';
    }

    const checkoutItems = extractCheckoutLineItems(payload);
    let totalQuantity = checkoutItems.length
        ? checkoutItems.reduce((sum, item) => sum + (Number.isFinite(Number(item.quantity)) ? Math.max(1, Math.round(Number(item.quantity))) : 1), 0)
        : (Number(normalized.quantity) || 1);
    // Stellar's Amazon webhook quantity is the attempted/task quantity and can be different
    // from what Amazon actually accepted. Once IMAP verifies the receipt, the email quantity
    // is authoritative for the user-facing confirmation message.
    const verifiedAmazonQuantity = Number(order.metadata?.email_quantity);
    if (order.metadata?.email_verified_at && Number.isFinite(verifiedAmazonQuantity) && verifiedAmazonQuantity > 0) {
        totalQuantity = Math.max(1, Math.round(verifiedAmazonQuantity));
    }
    const totalPriceNumber = checkoutItems.reduce((sum, item) => {
        const price = Number(item.priceNumber);
        const qty = Number.isFinite(Number(item.quantity)) ? Math.max(1, Math.round(Number(item.quantity))) : 1;
        return Number.isFinite(price) ? sum + (price * qty) : sum;
    }, 0);
    const priceNumber = Number(normalized.price);
    const priceValue = checkoutItems.length
        ? (checkoutItems.length > 1 ? `$${totalPriceNumber.toFixed(2)} total` : `$${totalPriceNumber.toFixed(2)}`)
        : (Number.isFinite(priceNumber) ? `$${priceNumber.toFixed(2)}` : '-');

    if (checkoutItems.length && checkoutItems[0]?.product) {
        description = checkoutItems.length > 1
            ? `${checkoutItems[0].product} + ${checkoutItems.length - 1} more`
            : checkoutItems[0].product;
    }

    const isCreditRecheckNotice = !!order.metadata?.credit_recheck_notice;
    const isAccountReassignmentNotice = !!order.metadata?.account_reassignment_notice;
    if (isAccountReassignmentNotice && checkoutType === 'success') {
        const reassignmentRole = String(order.metadata?.account_reassignment_role || '').toLowerCase();
        title = reassignmentRole === 'previous_user'
            ? `Checkout Account Corrected • Credits Refunded • ${siteLabel}`
            : `Checkout Account Corrected • Assigned to You • ${siteLabel}`;
        description = normalized.product_name || order.product_name || 'Checkout account assignment corrected';
        footerText = 'The Shore Shack corrected the checkout owner from the authoritative account email in the webhook';
    } else if (isCreditRecheckNotice && checkoutType === 'success') {
        title = `Credit Recheck • ${title}`;
    }

    const botCheckoutTime = getBotCheckoutTime(payload, order);
    const embed = {
        title,
        description,
        fields: [
            { name: 'Site', value: String(order.site || normalized.site || '-'), inline: true },
            { name: 'Source', value: String(order.source || normalized.source || '-'), inline: true },
            { name: checkoutItems.length > 1 ? 'Total Quantity' : 'Quantity', value: String(totalQuantity), inline: true },
            { name: checkoutItems.length > 1 ? 'Total Price' : 'Price', value: priceValue, inline: true },
            ...(botCheckoutTime ? [{ name: 'Checkout Time', value: botCheckoutTime, inline: true }] : [])
        ],
        footer: { text: footerText },
        timestamp: new Date().toISOString()
    };

    if (isAccountReassignmentNotice) {
        embed.fields.unshift({
            name: 'Account Correction',
            value: String(order.metadata.account_reassignment_message || 'The checkout account owner was corrected.'),
            inline: false
        });
    } else if (isCreditRecheckNotice) {
        embed.fields.unshift({
            name: 'Credit Recheck',
            value: String(order.metadata.credit_recheck_message || 'Credits were rechecked for this checkout.'),
            inline: false
        });
    }

    if (checkoutItems.length > 1 || (checkoutItems.length && String(normalized.site || order.site || '').toLowerCase().includes('supreme'))) {
        embed.fields.push({ name: 'Items', value: formatCheckoutItemsForDiscord(checkoutItems), inline: false });
    }

    if (checkoutType === 'success') {
        embed.fields.push({ name: 'Credits', value: String(order.credits_charged || 0), inline: true });
        if (String(order.status || '') === 'waiting_confirmation') {
            embed.fields.push({ name: 'Confirmation', value: 'Waiting for retailer email', inline: true });
        }
    }

    if (normalized.sku) {
        embed.fields.push({ name: 'SKU', value: spoilerDiscordValue(normalized.sku), inline: true });
    }
    const verifiedAmazonOrderId = String(order.metadata?.amazon_order_number || '').trim();
    const displayedOrderId = verifiedAmazonOrderId || normalized.order_number || normalized.external_order_id || order.external_order_id;
    // A verified Amazon number belongs to the receipt that triggered this user notification,
    // so show it (behind a Discord spoiler) even though ordinary non-super-admin messages hide
    // webhook order references. The provisional Stellar ID is never shown as the final order ID.
    if ((includeSensitive || (order.metadata?.email_verified_at && verifiedAmazonOrderId)) && displayedOrderId) {
        embed.fields.push({ name: 'Order ID', value: spoilerDiscordValue(displayedOrderId), inline: true });
    }
    if (fraudStatus) {
        embed.fields.push({ name: 'Fraud Status', value: fraudStatus, inline: true });
    }
    const orderStatus = decodeHtmlEntities(String(rawFields['order status'] || payload.order_status || '')).trim();
    const statusDescription = decodeHtmlEntities(String(rawFields['status description'] || payload.status_description || '')).trim();
    const betaFlow = decodeHtmlEntities(String(rawFields['beta flow'] || payload.beta_flow || '')).trim();
    const shapeMethod = decodeHtmlEntities(String(rawFields['shape method'] || payload.shape_method || '')).trim();
    const accountValue = decodeHtmlEntities(String(rawFields['account'] || payload.account || normalized.account_email || '')).trim();
    const offerId = decodeHtmlEntities(String(rawFields['offer id'] || payload.offer_id || '')).trim();
    const grandTotal = decodeHtmlEntities(String(rawFields['grand total'] || payload.grand_total || '')).trim();
    const astralVersion = decodeHtmlEntities(String(payload?.embeds?.[0]?.footer?.text || '')).trim();

    if (orderStatus) {
        embed.fields.push({ name: 'Order Status', value: orderStatus, inline: true });
    }

    if (statusDescription) {
        embed.fields.push({ name: 'Status Description', value: statusDescription, inline: true });
    }

    if (shapeMethod) {
        embed.fields.push({ name: 'Shape Method', value: shapeMethod, inline: true });
    }

    if (betaFlow) {
        embed.fields.push({ name: 'Beta Flow', value: betaFlow, inline: true });
    }

    if (accountValue) {
        const adminAccountValue = includeSensitive ? accountValue : maskSensitiveAccountForAdmin(accountValue);
        embed.fields.push({ name: 'Account', value: spoilerDiscordValue(adminAccountValue), inline: true });
    }

    if (includeSensitive && offerId) {
        embed.fields.push({ name: 'Offer ID', value: spoilerDiscordValue(offerId), inline: false });
    }

    if (grandTotal) {
        embed.fields.push({ name: 'Grand Total', value: spoilerDiscordValue(grandTotal), inline: true });
    }

    if (astralVersion) {
        embed.fields.push({ name: 'Astral Version', value: astralVersion, inline: false });
    }

    if (includeSensitive && proxyValue) {
        embed.fields.push({ name: 'Proxy', value: spoilerDiscordValue(proxyValue), inline: true });
    }
    const profileValue = normalized.profile_name || normalized.account_email || userEmail;
    if (profileValue) {
        embed.fields.push({ name: 'Profile', value: spoilerDiscordValue(profileValue), inline: true });
    }
    if (normalized.size) {
        embed.fields.push({ name: 'Size', value: normalized.size, inline: true });
    }
    if (normalized.mode) {
        embed.fields.push({ name: 'Mode', value: normalized.mode, inline: true });
    }
    if (normalized.product_url) {
        embed.fields.push({ name: 'Product Link', value: normalized.product_url, inline: false });
    }
    if (normalized.image_url) {
        embed.thumbnail = { url: normalized.image_url };
    }

    return JSON.stringify({
        username,
        content: checkoutType === 'success' ? getCheckoutBannerText(mentionText, brandLabel) : '',
        allowed_mentions: { parse: ['users'] },
        embeds: [embed]
    });
}

async function sendDiscordWebhookToTarget(options) {
    const { order, webhookUrl } = options;
    const trimmedWebhookUrl = String(webhookUrl || '').trim();
    if (!trimmedWebhookUrl) return { skipped:'discord_webhook_not_configured' };
    const body = await buildCheckoutDiscordBody(options);
    const deliveryDedupeKey = getDiscordDeliveryDedupeKey(trimmedWebhookUrl, order);
    if (isDiscordDeliveryInFlight(deliveryDedupeKey)) {
        console.log(`Discord delivery in-flight dedupe skipped -> ${trimmedWebhookUrl.slice(0, 40)}...`);
        return { success: true, queued: false, dedupe_skipped: true, dedupe_reason: 'in_flight' };
    }

    markDiscordDeliveryInFlight(deliveryDedupeKey);
    try {
        return await enqueueDiscordWebhookJob(trimmedWebhookUrl, async () => {
            for (let attempt = 1; attempt <= 5; attempt++) {
                console.log(`Discord queue send attempt ${attempt} -> ${trimmedWebhookUrl.slice(0, 40)}...`);
                const response = await globalThis.fetch(trimmedWebhookUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body
                });
                if (response.ok) {
                    console.log(`Discord queue send success on attempt ${attempt}`);
                    return { success: true, attempt, queued: true };
                }
                const contentType = response.headers.get('content-type') || '';
                let bodyText = '';
                let json = null;
                if (contentType.includes('application/json')) {
                    json = await response.json().catch(() => null);
                    bodyText = JSON.stringify(json || {});
                } else {
                    bodyText = await response.text().catch(() => '');
                }
                console.error(`Discord queue send response ${response.status} on attempt ${attempt}: ${bodyText}`);
                if (response.status === 429) {
                    let retryAfterMs = 5000;
                    if (json?.retry_after != null) {
                        retryAfterMs = Math.ceil(Number(json.retry_after) * 1000);
                    } else {
                        const retryAfterHeader = response.headers.get('retry-after');
                        if (retryAfterHeader) retryAfterMs = Math.ceil(Number(retryAfterHeader) * 1000) || retryAfterMs;
                    }
                    console.log(`Discord queue rate limited. Waiting ${retryAfterMs}ms before retry...`);
                    await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
                    continue;
                }
                if (response.status === 403 || bodyText.includes('Error 1015') || bodyText.includes('rate limited')) {
                    const backoffMs = 15000 * attempt;
                    console.log(`Discord queue Cloudflare/backoff wait ${backoffMs}ms...`);
                    await new Promise((resolve) => setTimeout(resolve, backoffMs));
                    continue;
                }
                throw new Error(`Discord webhook failed (${response.status}): ${bodyText || response.statusText}`);
            }
            throw new Error('Discord webhook failed after maximum retry attempts');
        });
    } finally {
        clearDiscordDeliveryInFlight(deliveryDedupeKey);
    }
}

function isTargetMinimumBypassManualReview(payload = {}) {
    const { embed } = extractEmbedFields(payload || {});
    const hay = decodeHtmlEntities(`${embed?.title || ''} ${embed?.description || ''} ${embed?.author?.name || ''}`).toLowerCase();
    return hay.includes('$35 minimum bypass') || hay.includes('minimum bypass failed') || (hay.includes('target placed order') && hay.includes('without it'));
}

function classifyCheckoutWebhookType(order) {
    const payload = order?.raw_payload || {};
    if (readShikariTargetRaffleEntry(payload)) return 'raffle_entry';
    if (isPokemonCenterStatusEvent(payload)) return 'error';
    if (isTargetMinimumBypassManualReview(payload)) return 'success';
    const { embed } = extractEmbedFields(payload);
    const title = decodeHtmlEntities(String(embed?.title || '')).toLowerCase();
    const description = decodeHtmlEntities(String(embed?.description || '')).toLowerCase();
    const authorName = decodeHtmlEntities(String(embed?.author?.name || '')).toLowerCase();
    const hay = `${title} ${description} ${authorName}`;
    if (/relogin|required|action required|warning|login required|account locked|account disabled|account verification|captcha|checkout oos|failed|declined|error|canceled|cancelled|payment failed|out of stock/.test(hay)) return 'error';
    if (/successful checkout|success|confirmed|order confirmed/.test(hay)) return 'success';
    return String(order?.status || '').includes('insufficient') ? 'error' : 'success';
}

function isRecoverablePokemonCheckout(payload, normalized = normalizeIncomingOrderPayload(payload)) {
    return normalized.site === 'pokemon' && !!normalized.pokemon_order_number && !!normalized.account_email &&
        classifyPokemonCenterProfileWebhook(payload).category === 'success' &&
        classifyCheckoutWebhookType({ raw_payload:payload }) === 'success';
}

async function sendCheckoutDiscordNotifications(order, user, options = {}) {
    const results = [];

    // Always hydrate the matched user from the users table before deciding Discord
    // destinations. Some webhook matching paths can carry a partial user object.
    // owner_admin_id is authoritative for routing a normal user's checkout to the
    // admin group that owns that user.
    let routingUser = user || null;
    if (user?.id) {
        const freshUser = await getUserById(user.id).catch(() => null);
        if (freshUser?.id) routingUser = freshUser;
    }

    const userEmail = String(routingUser?.email || user?.email || '');
    const userSettings = routingUser?.id ? await getUserSettings(routingUser.id) : {};
    const discordHandle = normalizeDiscordUserId(routingUser?.discord_user_id || userSettings?.discord_user_id || '');

    const checkoutType = classifyCheckoutWebhookType(order);
    const globalSettings = await getAppSetting('webhook_settings', {});
    const globalRoute = await getWebhookRouteFromDb({ scope: 'super_admin', webhookType: checkoutType === 'error' ? 'checkout_error' : 'checkout_success', category: 'all' }).catch(() => null);
    const globalWebhookUrl = String((globalRoute?.webhook_url || (checkoutType === 'error' ? globalSettings?.checkout_error_webhook_url : globalSettings?.discord_webhook_url)) || '').trim();
    const useSuccessRoutes = checkoutType === 'success' || checkoutType === 'raffle_entry';
    const superPublicRoute = useSuccessRoutes
        ? await getWebhookRouteFromDb({ scope: 'super_admin_public', webhookType: 'checkout_success', category: 'all' }).catch(() => null)
        : null;
    const superPublicWebhookUrl = useSuccessRoutes
        ? String((superPublicRoute?.webhook_url || globalSettings?.super_admin_public_checkout_webhook_url || '')).trim()
        : '';

    const destinations = [];
    const seen = new Set();

    function addDestination(scope, webhookUrl, extra = {}) {
        const url = String(webhookUrl || '').trim();
        if (!url) return;
        if (seen.has(url)) return;
        seen.add(url);
        destinations.push({ scope, webhookUrl: url, ...extra });
    }

    const routingMode = String(options?.routingMode || 'all').trim().toLowerCase();
    const includePrivateSuperAdmin = routingMode !== 'public_and_admin_only';
    const includePublicAndAdmin = routingMode !== 'super_admin_only';

    if (includePrivateSuperAdmin) {
        addDestination('super_admin', globalWebhookUrl, { brandLabel: '', username: 'The Shore Shack' });
    }
    // Optional super-admin public checkout feed for Discord channels where users can see checkouts.
    // This uses the same sanitized payload as an admin webhook: no proxy, password, offer ID, or private order ID.
    if (useSuccessRoutes && includePublicAndAdmin && (checkoutType !== 'raffle_entry' || routingUser?.id)) {
        addDestination('super_admin_public', superPublicWebhookUrl, { brandLabel: '', username: 'The Shore Shack' });
    }

    // Admin checkout routing:
    // - top-level admins send their own personal checkouts to their own admin webhook.
    // - admins that still belong under another admin keep their personal checkouts under that owner admin.
    //   Their own admin webhook is used for users they invite/create, not for their original personal account.
    if (includePublicAndAdmin && routingUser?.role === 'admin' && routingUser?.id && !routingUser?.owner_admin_id) {
        const adminSettings = await getAdminWebhookSettings(routingUser.id);
        const adminRoute = await getWebhookRouteFromDb({ scope: 'admin', userId: routingUser.id, webhookType: checkoutType === 'error' ? 'checkout_error' : 'checkout_success', category: 'all' }).catch(() => null);
        const adminWebhookUrl = String((adminRoute?.webhook_url || (checkoutType === 'error' ? adminSettings?.checkout_error_webhook_url : adminSettings?.discord_webhook_url)) || '').trim();
        const brandLabel = String(adminSettings?.brand_label || '').trim();
        addDestination('owner_admin', adminWebhookUrl, { admin_user_id: routingUser.id, brandLabel, username: brandLabel || 'The Shore Shack' });
    }

    if (includePublicAndAdmin && routingUser?.owner_admin_id) {
        const ownerAdminId = routingUser.owner_admin_id;

        // First preserve the owning admin's own configured checkout destination.
        const ownerSettings = await getAdminWebhookSettings(ownerAdminId).catch(() => ({}));
        const ownerRoute = await getWebhookRouteFromDb({ scope: 'admin', userId: ownerAdminId, webhookType: checkoutType === 'error' ? 'checkout_error' : 'checkout_success', category: 'all' }).catch(() => null);
        const ownerWebhookUrl = String((ownerRoute?.webhook_url || (checkoutType === 'error' ? ownerSettings?.checkout_error_webhook_url : ownerSettings?.discord_webhook_url)) || '').trim();
        const ownerBrandLabel = String(ownerSettings?.brand_label || '').trim();
        addDestination('owner_admin', ownerWebhookUrl, { admin_user_id: ownerAdminId, brandLabel: ownerBrandLabel, username: ownerBrandLabel || 'The Shore Shack' });

        // If that admin is part of an admin organization, also route the user's
        // checkout to the organization's selected shared webhook owner. This is
        // intentionally additive; the Shore Shack/private destination above and
        // the admin's own destination are not removed.
        const ownerOrg = await getAdminOrganizationForUser(ownerAdminId).catch(() => null);
        if (ownerOrg?.webhook_owner_user_id) {
            const orgSettingsUserId = ownerOrg.webhook_owner_user_id;
            const orgSettings = await getAdminWebhookSettings(orgSettingsUserId).catch(() => ({}));
            const orgRoute = await getWebhookRouteFromDb({ scope: 'admin', userId: orgSettingsUserId, webhookType: checkoutType === 'error' ? 'checkout_error' : 'checkout_success', category: 'all' }).catch(() => null);
            const orgWebhookUrl = String((orgRoute?.webhook_url || (checkoutType === 'error' ? orgSettings?.checkout_error_webhook_url : orgSettings?.discord_webhook_url)) || '').trim();
            const orgBrandLabel = String(orgSettings?.brand_label || ownerOrg.name || '').trim();
            addDestination('owner_admin_organization', orgWebhookUrl, {
                admin_user_id: orgSettingsUserId,
                owner_admin_id: ownerAdminId,
                organization_id: ownerOrg.id,
                brandLabel: orgBrandLabel,
                username: orgBrandLabel || 'The Shore Shack'
            });
        }
    }


    // An admin may belong to an organization while retaining an upstream owner admin.
    // This sends the checkout to the organization's shared Discord in addition to the inviter's Discord.
    const organizationDestinations = includePublicAndAdmin ? await getAdminOrganizationDestinations(routingUser) : [];
    for (const orgDest of organizationDestinations) {
        const settingsUserId = orgDest.webhook_owner_user_id;
        const orgSettings = await getAdminWebhookSettings(settingsUserId).catch(() => ({}));
        const orgRoute = await getWebhookRouteFromDb({ scope: 'admin', userId: settingsUserId, webhookType: checkoutType === 'error' ? 'checkout_error' : 'checkout_success', category: 'all' }).catch(() => null);
        const orgWebhookUrl = String((orgRoute?.webhook_url || (checkoutType === 'error' ? orgSettings?.checkout_error_webhook_url : orgSettings?.discord_webhook_url)) || '').trim();
        const brandLabel = String(orgSettings?.brand_label || orgDest.organization_name || '').trim();
        addDestination('admin_organization', orgWebhookUrl, { admin_user_id: settingsUserId, organization_id: orgDest.organization_id, brandLabel, username: brandLabel || 'The Shore Shack' });
    }

    if (!destinations.length) {
        return [{ scope: 'none', skipped: 'discord_webhook_not_configured' }];
    }

    for (const dest of destinations) {
        results.push({
            scope: dest.scope,
            ...(dest.admin_user_id ? { admin_user_id: dest.admin_user_id } : {}),
            ...(await sendDiscordWebhookToTarget({
                webhookUrl: dest.webhookUrl,
                order,
                userEmail,
                discordHandle,
                brandLabel: dest.brandLabel || '',
                username: dest.username || 'The Shore Shack',
                includeSensitive: dest.scope === 'super_admin'
            }))
        });
    }

    return results;
}

const pokemonCheckoutWrites = new Map();

async function recordSuccessfulCheckout(payload, options = {}) {
    if (readShikariTargetRaffleEntry(payload)) throw new Error('Raffle entries must not create orders or charge credits.');
    const parsed = normalizeIncomingOrderPayload(payload);
    if (parsed.pokemon_order_number_conflict) throw new Error('Conflicting Pokémon Center order numbers; manual review is required.');
    const write = async () => persistSuccessfulCheckout(payload, options, await enrichCheckoutProductFromStoredCatalog(parsed));
    const key = parsed.pokemon_order_number;
    if (!key) return write();
    // Within this service, serialize webhook delivery and manual recovery of the same order.
    const previous = pokemonCheckoutWrites.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(write);
    pokemonCheckoutWrites.set(key, current);
    try {
        return await current;
    } finally {
        if (pokemonCheckoutWrites.get(key) === current) pokemonCheckoutWrites.delete(key);
    }
}

async function persistSuccessfulCheckout(payload, options, normalized) {
    const externalOrderId = normalized.external_order_id;

    if (!externalOrderId) {
        throw new Error("external_order_id could not be determined");
    }

    // Prevent duplicates
    const { data: existing, error: existingError } = await maybeSingle("orders", (qb) =>
        qb.select("*").eq("external_order_id", externalOrderId).maybeSingle()
    );
    if (existingError) throw existingError;

    if (existing?.id) {
        await consumeTargetRaffleCheckoutLinkForOrder(existing).catch((error) => {
            console.warn('Could not repair Target raffle checkout-link consumption for duplicate order', error.message || error);
        });
        return { order: existing, duplicate: true };
    }

    // Find user
    const user = options.matchedUser?.id
        ? options.matchedUser
        : await findUserForWebhook({ ...payload, ...normalized });
    if (!user?.id) {
        throw new Error("Could not match webhook payload to a user");
    }

    // Ensure credit balance
    await ensureUserCreditBalance(user.id);

    // Calculate credits
    const resolvedCost = await resolveOrderCreditCost({ ...payload, ...normalized });
    const creditsToCharge = asWholeCredits(resolvedCost.credits, 0);

    const currentBalance = await getUserCreditBalance(user.id);
    const projectedBalance = currentBalance - creditsToCharge;
    const willCrossAutoPauseThreshold = creditsToCharge > 0
        && !isCreditLimitExemptRole(user.role)
        && crossedAutoPauseThreshold(currentBalance, projectedBalance);

    const isAmazonPendingVerification = String(normalized.site || '').toLowerCase().includes('amazon');
    const trustedCreatedAt = new Date(options.createdAt || 0);
    const checkoutCreatedAt = Number.isFinite(trustedCreatedAt.getTime()) && trustedCreatedAt.getTime() > 0
        ? trustedCreatedAt.toISOString()
        : new Date().toISOString();

    // Amazon Fast can emit ghost success webhooks. Save those as pending and do not
    // charge credits until a distinct confirmation email is matched one-to-one.
    const order = await createOrderRecord({
        ...payload,
        ...normalized,
        user_id: user.id,
        external_order_id: externalOrderId,
        status: isAmazonPendingVerification ? "pending_email_verification" : "waiting_confirmation",
        credits_charged: isAmazonPendingVerification ? 0 : creditsToCharge,
        metadata: {
            ...(payload.metadata || {}),
            matched_user_email: user.email,
            checkout_account_email: normalized.account_email || null,
            ...(normalized.site === 'pokemon' ? {
                pokemon_checkout_profile_id: user.pokemon_checkout_profile_id || null,
                pokemon_checkout_profile_email: user.pokemon_checkout_profile_email || null
            } : {}),
            ...(options.webhookLogId ? { source_webhook_log_id: options.webhookLogId } : {}),
            image_url: normalized.image_url || null,
            product_url: normalized.product_url || null,
            purchase_id: normalized.purchase_id || normalized.order_number || null,
            order_number: normalized.order_number || null,
            confirmation_status: isAmazonPendingVerification ? 'pending_email_verification' : 'waiting_confirmation',
            waiting_for_confirmation_since: checkoutCreatedAt,
            requested_credits: creditsToCharge,
            pending_credits_to_charge: isAmazonPendingVerification ? creditsToCharge : 0,
            quantity: Number(normalized.quantity || 1) || 1,
            purchase_price: Number(normalized.price || 0) || 0,
            email_verification_required: isAmazonPendingVerification,
            previous_balance: currentBalance,
            projected_balance_after_charge: projectedBalance,
            balance_went_zero_or_negative: creditsToCharge > 0 && projectedBalance <= 0,
            balance_crossed_auto_pause_limit: willCrossAutoPauseThreshold,
            pokemon_credit_items: resolvedCost.pokemonMultiItemMatch?.items || [],
            ...(user.target_raffle_checkout_link
                ? { target_raffle_checkout_link: user.target_raffle_checkout_link }
                : {})
        },
        raw_payload: payload,
        created_at:checkoutCreatedAt
    });

    let balanceAfter = currentBalance;

    // Charge credits. This intentionally allows negative balances.
    if (!isAmazonPendingVerification && creditsToCharge > 0) {
        balanceAfter = await adjustUserCredits({
            userId: user.id,
            delta: -creditsToCharge,
            reason: "successful_checkout",
            note: `Credits charged for checkout ${externalOrderId}`,
            metadata: {
                previous_balance: currentBalance,
                balance_after: currentBalance - creditsToCharge,
                allowed_negative_balance: true
            },
            orderId: order.id
        });

        if (willCrossAutoPauseThreshold) {
            await sendCreditDepletedNotifications({
                user,
                previousBalance: currentBalance,
                newBalance: balanceAfter,
                creditsCharged: creditsToCharge,
                order
            });
        }
    }

    if (user.target_raffle_checkout_link) {
        await consumeTargetRaffleCheckoutLinkForOrder(order).catch((error) => {
            // The checkout is already safely recorded and charged. Leave the marker on
            // the order so a duplicate webhook can retry consumption without double charge.
            console.warn('Could not consume Target raffle checkout link after successful order', error.message || error);
        });
    }

    return {
        order,
        duplicate: false,
        credits_charged: isAmazonPendingVerification ? 0 : creditsToCharge,
        pending_credits: isAmazonPendingVerification ? creditsToCharge : 0,
        pending_email_verification: isAmazonPendingVerification,
        balance_after: balanceAfter
    };
}

app.post("/webhooks/stripe", bodyParser.raw({ type: "application/json" }), async (req, res) => {
    if (!stripe) {
        console.error("Stripe webhook hit but Stripe is not configured");
        return res.status(400).json({ error: "Stripe is not configured" });
    }
    try {
        console.log("Stripe webhook hit");

        const signature = req.headers["stripe-signature"];
        const secret = process.env.STRIPE_WEBHOOK_SECRET;

        if (!signature || !secret) {
            throw new Error("Missing Stripe signature or webhook secret");
        }

        console.log("Stripe webhook info:", {
            hasSignature: !!signature,
            hasSecret: !!secret,
            secretPrefix: secret ? String(secret).slice(0, 8) : null,
            bodyIsBuffer: Buffer.isBuffer(req.body),
            bodyLength: Buffer.isBuffer(req.body) ? req.body.length : null
        });

        const event = stripe.webhooks.constructEvent(req.body, signature, secret);

        console.log("Stripe event type:", event.type);

        if (event.type === "checkout.session.completed") {
            const session = event.data.object || {};
            console.log("Stripe checkout session completed:", {
                sessionId: session.id,
                customer_email: session.customer_email || session.customer_details?.email || null,
                metadata: session.metadata || {}
            });

            if (String(session.metadata?.checkout_type || "") === "raffle_winner_purchase") {
                if (!shopRoutes?.recordRaffleWinnerSaleFromStripeSession) {
                    throw new Error("Raffle storefront sale handler is not available");
                }
                const raffleSaleResult = await shopRoutes.recordRaffleWinnerSaleFromStripeSession(session);
                console.log("Raffle winner Stripe sale processed:", raffleSaleResult);
                return res.json({ received: true, raffle_purchase: true, result: raffleSaleResult });
            }

            if (String(session.metadata?.checkout_type || "") === "storefront_purchase") {
                if (shopRoutes?.recordStorefrontSaleFromStripeSession) {
                    const saleResult = await shopRoutes.recordStorefrontSaleFromStripeSession(session);
                    console.log("Storefront Stripe sale processed:", saleResult);
                }
                if (session.metadata?.discount_code) {
                    const d = await getDiscount(session.metadata.discount_code);

                    if (d) {
                        await supabase
                            .from("discounts")
                            .update({
                                usage_count: d.usage_count + 1,
                                used_by: [...(d.used_by || []), session.customer_details?.email || ""]
                            })
                            .eq("code", session.metadata.discount_code);
                    }
                }
            }

            const user = await findUserForWebhook(session);
            if (!user?.id) {
                console.error("Stripe webhook user not found");
                return res.json({ received: true, skipped: "user_not_found" });
            }

            const credits = asWholeCredits(session.metadata?.credits, 0);
            const externalOrderId = String(session.id || "");

            const { data: existing } = await maybeSingle("orders", (qb) =>
                qb.select("id").eq("external_order_id", externalOrderId).maybeSingle()
            );

            if (existing?.id) {
                console.log("Stripe purchase already processed:", existing.id);
                const balance = await getUserCreditBalance(user.id);
                await reconcileCreditStoreLifecycle(user.id, balance).catch((error) => {
                    console.warn('Stripe duplicate credit-store restoration retry failed:', error.message || error);
                });
                return res.json({ received: true, duplicate: true });
            }

            await createOrderRecord({
                user_id: user.id,
                external_order_id: externalOrderId,
                source: "stripe",
                status: "paid",
                product_name: `${credits} credit purchase`,
                credits_charged: 0,
                metadata: {
                    checkout_type: "credit_purchase",
                    credits_purchased: credits,
                    customer_email: session.customer_details?.email || session.customer_email || ""
                },
                raw_payload: session
            });

            if (credits > 0) {
                const balance = await adjustUserCredits({
                    userId: user.id,
                    delta: credits,
                    reason: "stripe_purchase",
                    note: `Purchased ${credits} credits via Stripe`,
                    metadata: { stripe_checkout_session_id: session.id },
                    createdBy: null
                });

                console.log("Stripe credits added successfully:", {
                    creditsAdded: credits,
                    balanceAfter: balance
                });
            }
        }

        res.json({ received: true });
    } catch (err) {
        console.error("Stripe webhook error:", err);
        res.status(400).json({ error: err.message });
    }
});

app.get("/credits/me", auth, async (req, res) => {
    try {
        const balanceRow = await ensureUserCreditBalance(req.user_id);
        const balance = asSignedCredits(balanceRow.balance, 0);
        await reconcileCreditStoreLifecycle(req.user_id, balance);
        const creditLimitExempt = isCreditLimitExemptRole(req.role);
        res.json({
            balance,
            free_starter_credits: DEFAULT_FREE_CREDITS,
            lifetime_credits_granted: asWholeCredits(balanceRow.lifetime_credits_granted, 0),
            lifetime_credits_spent: asWholeCredits(balanceRow.lifetime_credits_spent, 0),
            monthly_fee_cents: Number(process.env.MONTHLY_MEMBERSHIP_FEE_CENTS || 0),
            auto_pause_threshold: CREDIT_AUTO_PAUSE_THRESHOLD,
            reactivation_minimum_balance: STORE_REACTIVATION_MINIMUM_BALANCE,
            can_enable_stores: canRoleActivateStore(balance, req.role),
            credits_needed_for_reactivation: creditsNeededForRoleReactivation(balance, req.role),
            stores_auto_paused: shouldAutoPauseStoresForRole(balance, req.role),
            automatic_credit_purchase_restore: !creditLimitExempt,
            credit_limit_exempt: creditLimitExempt
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/billing/create-checkout-session", auth, async (req, res) => {
    try {
        if (!stripe) return res.status(400).json({ error: "Stripe is not configured yet" });

        const credits = asWholeCredits(req.body?.credits, 0);
        if (credits <= 0) return res.status(400).json({ error: "credits must be greater than 0" });

        const user = await getCurrentUser(req);
        const successUrl = buildAppUrl("/dashboard.html?credits=success");
        const cancelUrl = buildAppUrl("/dashboard.html?credits=cancel");

        const session = await stripe.checkout.sessions.create({
            mode: "payment",
            client_reference_id: user.id,
            customer_email: user.email,
            success_url: successUrl,
            cancel_url: cancelUrl,
            metadata: {
                user_id: user.id,
                user_email: user.email,
                credits: String(credits)
            },
            line_items: [{
                quantity: 1,
                price_data: {
                    currency: (process.env.STRIPE_CURRENCY || "usd"),
                    unit_amount: credits * 100,
                    product_data: {
                        name: `${credits} Credits`,
                        description: `$1 = 1 credit`
                    }
                }
            }]
        });

        res.json({ url: session.url, id: session.id });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


app.get('/api/health/database', async (req, res) => {
    const healthy = await isSupabaseHealthy();
    const queued = listQueuedWebhookFiles().length;
    res.set('Cache-Control', 'no-store');
    res.status(healthy ? 200 : 503).json({
        ok: healthy,
        database: healthy ? 'online' : 'offline',
        queued_webhooks: queued,
        raffle_webhook_handler: RAFFLE_WEBHOOK_HANDLER_VERSION
    });
});

async function validateInboundWebhookToken(req) {
    const active = await getActiveInboundWebhook();
    if (!active?.token) return true;
    const token = String(req.params.token || req.query.token || '').trim();
    return token && token === active.token;
}


app.post(["/webhooks/monitor", "/webhooks/monitor/:token"], async (req, res) => {
    const payload = req.body || {};
    const requestMeta = { path: req.originalUrl, hasToken: !!req.params.token, body: payload };

    try {
        console.log('📩 MONITOR WEBHOOK HIT', requestMeta);
        const token = String(req.params.token || req.query.token || '').trim();
        const expected = await getMonitorWebhookToken();
        if (expected && token !== expected) return res.status(401).json({ error: 'Invalid monitor webhook url' });

        const rawItems = extractMonitorItems(payload).map((item) => ({
            ...item,
            category: classifyMonitorType({ title: item.title, productType: item.productType, url: item.url }),
            url: buildProductUrl(item.site, item.sku, item.url, item.title, item.image)
        }));
        const items = await enrichMonitorItems(rawItems);
        const first = items[0] || {};
        const site = String(first.site || payload.site || payload.source || '').trim().toLowerCase();
        const dedupeWindowSeconds = await getMonitorDedupeWindowSeconds();
        const fingerprint = buildMonitorDedupeFingerprint(site, items);
        const claim = claimInboundWebhook(`monitor:${fingerprint}`, dedupeWindowSeconds);

        if (claim.duplicate) {
            const duplicate = await findRecentDuplicateMonitorLog(fingerprint, dedupeWindowSeconds);
            await appendWebhookLogEntry({
                type: 'monitor',
                status: 'duplicate_skipped',
                site,
                product_type: String(first.category || ''),
                product: String(first.title || first.url || ''),
                sku: String(first.sku || ''),
                error: `Skipped duplicate monitor webhook within ${dedupeWindowSeconds} seconds`,
                payload,
                fingerprint,
                parsed_items: items.map((item) => ({
                    title: item.title || '', sku: item.sku || '', site: item.site || '', price: item.price ?? null,
                    stock: item.stock ?? null, cartLimit: item.cartLimit ?? null, offerId: item.offerId || '', url: item.url || '', image: item.image || '', category: item.category || ''
                })),
                discord_targets: duplicate?.discord_targets || []
            }).catch(() => null);
            return res.status(204).end();
        }

        const processMonitorWebhook = async () => {
            let logId = null;
            try {
                if (!(await isSupabaseHealthy())) {
                    await queueWebhookForReplay({ type: 'monitor', token: String(req.params.token || req.query.token || ''), originalUrl: req.originalUrl, payload, reason: 'Supabase unavailable before monitor processing' });
                    return;
                }
                logId = (await appendWebhookLogEntry({
                    type: 'monitor',
                    status: 'received',
                    site,
                    product_type: String(first.category || ''),
                    product: String(first.title || first.url || ''),
                    sku: String(first.sku || ''),
                    payload,
                    fingerprint,
                    parsed_items: items.map((item) => ({
                        title: item.title || '', sku: item.sku || '', site: item.site || '', price: item.price ?? null,
                        stock: item.stock ?? null, cartLimit: item.cartLimit ?? null, offerId: item.offerId || '', url: item.url || '', image: item.image || '', category: item.category || ''
                    }))
                })).id;

                const globalSettings = await getAppSetting('webhook_settings', {});
                const superRows = await listDiscordWebhookRoutes({ scope: 'super_admin', webhookType: 'monitor' }).catch(() => []);
                const globalGroups = {};
                for (const row of superRows) globalGroups[row.category] = { webhook_url: row.webhook_url, ping_mode: row.ping_mode, role_mention: row.role_mention };
                if (!Object.keys(globalGroups).length) Object.assign(globalGroups, globalSettings?.monitor_groups || {});
                const adminMonitorConfigs = await getAllAdminMonitorGroupConfigs();
                const results = [];
                const usedTargets = [];

                if (!items.length) {
                    const fallbackCategory = 'lowkey';
                    const superRoute = normalizeMonitorGroupConfig(globalGroups[fallbackCategory] || {});
                    const superUrl = String(superRoute.webhook_url || '').trim();
                    if (superUrl) {
                        usedTargets.push({ category: fallbackCategory, scope: 'super_admin', user_id: null, webhook_url: superUrl.slice(0, 80), ping_mode: superRoute.ping_mode || 'none', role_mention: superRoute.role_mention || '' });
                        try {
                            const embed = Array.isArray(payload?.embeds) ? payload.embeds[0] || {} : {};
                            const testItem = {
                                title: String(embed?.author?.name || embed?.title || 'Monitor Test'),
                                sku: '',
                                site: String((Array.isArray(embed?.fields) ? (embed.fields.find((f) => String(f?.name || '').toLowerCase() === 'site')?.value || '') : '') || payload.site || 'unknown').trim().toLowerCase(),
                                price: '',
                                stock: null,
                                cartLimit: null,
                                url: '',
                                image: String(embed?.thumbnail?.url || payload?.avatar_url || ''),
                                category: fallbackCategory
                            };
                            const sendResult = await sendMonitorDiscordWebhook(superRoute, testItem);
                            results.push({ sku: '', category: fallbackCategory, scope: 'super_admin', user_id: null, success: true, attempt: sendResult?.attempt || 1, ping_mode: sendResult?.ping_mode || 'none', role_mention: sendResult?.role_mention || '' });
                        } catch (sendErr) {
                            results.push({ sku: '', category: fallbackCategory, scope: 'super_admin', user_id: null, success: false, error: sendErr.message });
                        }
                    } else {
                        results.push({ sku: '', skipped: 'monitor_webhook_not_configured', category: fallbackCategory });
                    }
                }

                // Group all parsed monitor items by destination webhook and send up to 10 embeds
                // in one Discord request. This prevents partial delivery when many SKUs restock together.
                const deliveriesByTarget = new Map();
                for (const item of items) {
                    const targets = [];
                    const seenTargetUrls = new Set();
                    const superRoute = normalizeMonitorGroupConfig(globalGroups[item.category]);
                    const superUrl = String(superRoute.webhook_url || '').trim();
                    if (superUrl) {
                        targets.push({ scope: 'super_admin', user_id: null, route: superRoute });
                        seenTargetUrls.add(superUrl);
                    }
                    for (const adminConfig of adminMonitorConfigs) {
                        const route = normalizeMonitorGroupConfig(adminConfig.monitor_groups?.[item.category]);
                        const routeUrl = String(route.webhook_url || '').trim();
                        if (!routeUrl) continue;
                        if (adminConfig.role === 'super_admin') {
                            if (seenTargetUrls.has(routeUrl)) continue;
                            continue;
                        }
                        if (seenTargetUrls.has(routeUrl)) continue;
                        seenTargetUrls.add(routeUrl);
                        targets.push({ scope: 'admin', user_id: adminConfig.user_id, route });
                    }
                    if (!targets.length) {
                        results.push({ sku: item.sku, skipped: 'monitor_webhook_not_configured', category: item.category });
                        continue;
                    }
                    for (const target of targets) {
                        const url = String(target.route.webhook_url || '').trim();
                        const targetKey = `${target.scope}:${target.user_id || 'super'}:${url}`;
                        if (!deliveriesByTarget.has(targetKey)) {
                            deliveriesByTarget.set(targetKey, { ...target, url, items: [] });
                        }
                        deliveriesByTarget.get(targetKey).items.push(item);
                    }
                }

                for (const delivery of deliveriesByTarget.values()) {
                    usedTargets.push({
                        category: [...new Set(delivery.items.map((item) => item.category))].join(','),
                        scope: delivery.scope,
                        user_id: delivery.user_id,
                        webhook_url: delivery.url.slice(0, 80),
                        ping_mode: delivery.route.ping_mode || 'none',
                        role_mention: delivery.route.role_mention || '',
                        item_count: delivery.items.length,
                        skus: delivery.items.map((item) => item.sku || '').filter(Boolean)
                    });
                    try {
                        const sendResult = await sendMonitorDiscordWebhookBatch(delivery.route, delivery.items);
                        for (const item of delivery.items) {
                            results.push({
                                sku: item.sku,
                                category: item.category,
                                scope: delivery.scope,
                                user_id: delivery.user_id,
                                success: true,
                                batch_sent: true,
                                batch_size: delivery.items.length,
                                chunks: sendResult?.chunks || 1,
                                discord_message_ids: sendResult?.message_ids || [],
                                ping_mode: sendResult?.ping_mode || 'none',
                                role_mention: sendResult?.role_mention || ''
                            });
                        }
                    } catch (sendErr) {
                        for (const item of delivery.items) {
                            results.push({
                                sku: item.sku,
                                category: item.category,
                                scope: delivery.scope,
                                user_id: delivery.user_id,
                                success: false,
                                batch_sent: true,
                                batch_size: delivery.items.length,
                                error: sendErr.message
                            });
                        }
                    }
                }

                const failed = results.filter((r) => !r.success && !r.skipped);
                const skipped = results.filter((r) => r.skipped);

                await updateWebhookLogEntry(logId, {
                    status: failed.length ? 'failed' : 'processed',
                    product_type: String(first.category || ''),
                    product: String(first.title || first.url || ''),
                    sku: String(first.sku || ''),
                    error: failed.length ? failed.map((x) => `${x.sku || '-'}: ${x.error}`).join(' | ') : (skipped.length ? 'Some items skipped due to missing group webhook url' : ''),
                    parsed_items: items.map((item) => ({
                        title: item.title || '', sku: item.sku || '', site: item.site || '', price: item.price ?? null,
                        stock: item.stock ?? null, cartLimit: item.cartLimit ?? null, offerId: item.offerId || '', url: item.url || '', image: item.image || '', category: item.category || ''
                    })),
                    discord_targets: usedTargets,
                    fingerprint
                });
            } catch (err) {
                console.error('Monitor webhook processing failed:', err);
                if (logId) await updateWebhookLogEntry(logId, { status: 'failed', error: err.message || String(err), fingerprint }).catch(() => null);
                else await appendWebhookLogEntry({ type: 'monitor', status: 'failed', site, product_type: String(first.category || ''), product: String(first.title || first.url || ''), sku: String(first.sku || ''), error: err.message || String(err), payload, fingerprint }).catch(() => null);
            } finally {
                releaseInboundWebhook(`monitor:${fingerprint}`, dedupeWindowSeconds);
            }
        };

        enqueueWebhookJob(async () => {
            await processMonitorWebhook();
        });
        return res.status(204).end();
    } catch (err) {
        console.error('Monitor webhook setup failed:', err);
        return res.status(500).json({ error: err.message || String(err) });
    }
});

app.post(["/webhooks/orders", "/webhooks/orders/:token"], async (req, res) => {
    const payload = req.body || {};

    try {
        console.log("Inbound webhook hit", {
            path: req.originalUrl,
            hasToken: !!req.params.token,
            tokenPreview: req.params.token ? String(req.params.token).slice(0, 8) : null
        });

        const active = await getActiveInboundWebhook();
        console.log("Active webhook token preview:", active?.token ? String(active.token).slice(0, 8) : null);

        const allowed = await validateInboundWebhookToken(req);
        if (!allowed) {
            console.log("Inbound webhook rejected: invalid token", {
                provided: req.params.token ? String(req.params.token).slice(0, 8) : null,
                expected: active?.token ? String(active.token).slice(0, 8) : null
            });
            return res.status(401).json({ error: "Invalid webhook url" });
        }

        console.log("Inbound webhook accepted");
        // The exact same raw-payload test used by the homepage is the first
        // classifier here, before any checkout parser or credit logic.
        const raffleEntry = readShikariTargetRaffleEntry(payload);
        const normalized = raffleEntry
            ? { site:'target', source:'shikari', sku:raffleEntry.sku }
            : normalizeIncomingOrderPayload(payload);
        const checkoutType = raffleEntry ? 'raffle_entry' : classifyCheckoutWebhookType({ raw_payload:payload, status:'' });
        const intakeType = checkoutType === 'raffle_entry' ? 'raffle_entry' : 'checkout';
        const fingerprint = buildCheckoutDedupeFingerprint(payload);
        const dedupeWindowSeconds = 45;
        const claim = claimInboundWebhook(`checkout:${fingerprint}`, dedupeWindowSeconds);

        if (claim.duplicate) {
            const duplicateRow = await findRecentDuplicateCheckoutLog(fingerprint, dedupeWindowSeconds, intakeType);
            await appendWebhookLogEntry({
                type: intakeType,
                status: 'duplicate_skipped',
                site: String(normalized.site || payload.site || '').trim(),
                bot: String(normalized.source || '').trim(),
                product_type: '',
                product: String(normalized.product_name || payload.product_name || ''),
                sku: String(normalized.sku || payload.sku || ''),
                // Keep the bot's stable checkout reference on the durable webhook row. Amazon
                // later replaces orders.external_order_id with the retailer order number after
                // IMAP confirmation, but this original reference must continue to identify the
                // webhook and its user.
                external_order_id: normalized.external_order_id || null,
                payload,
                fingerprint,
                error: `Skipped duplicate checkout webhook within ${dedupeWindowSeconds} seconds`,
                discord_targets: duplicateRow?.discord_targets || []
            }).catch(() => null);
            return res.status(204).end();
        }


        // DURABLE INTAKE: save the raw checkout webhook BEFORE any slow processing.
        // This is what prevents missed checkouts when many bots hit the webhook URL at once.
        // Discord sending, user matching, credit recording, and parsing happen after the raw row is saved.
        let durableLogId = null;
        let durableLogCreatedAt = null;
        try {
            const saved = await appendWebhookLogEntry({
                type: intakeType,
                status: 'received',
                site: String(normalized.site || payload.site || '').trim(),
                bot: String(normalized.source || '').trim(),
                product_type: '',
                product: String(normalized.product_name || payload.product_name || ''),
                sku: String(normalized.sku || payload.sku || ''),
                payload,
                parsed_items: (() => {
                    if (raffleEntry) {
                        return [{ title:'Target drawing', sku:raffleEntry.sku, site:'target', image:raffleEntry.imageUrl }];
                    }
                    const indexed = getIndexedCheckoutItems(payload).map((x) => ({
                        title: x.product_name,
                        price: x.price,
                        quantity: x.quantity,
                        sku: x.sku || normalized.sku || '',
                        site: normalized.site || '',
                        url: x.product_url || normalized.product_url || '',
                        image: x.image_url || x.image || normalized.image_url || ''
                    }));
                    if (indexed.length) return indexed;
                    return [{
                        title: normalized.product_name || payload.product_name || '',
                        price: normalized.price,
                        quantity: normalized.quantity || 1,
                        sku: normalized.sku || '',
                        site: normalized.site || '',
                        url: normalized.product_url || '',
                        image: normalized.image_url || ''
                    }];
                })(),
                fingerprint
            });
            durableLogId = saved?.id || null;
            durableLogCreatedAt = saved?.created_at || null;
        } catch (intakeErr) {
            console.error('Durable checkout intake failed before processing:', intakeErr);
            await queueWebhookForReplay({
                type: 'checkout',
                token: String(req.params.token || req.query.token || ''),
                originalUrl: req.originalUrl,
                payload,
                reason: `Durable intake failed: ${intakeErr.message || intakeErr}`
            }).catch((queueErr) => console.error('Failed to queue checkout webhook after durable intake error:', queueErr));
            return res.status(204).end();
        }

        const processCheckoutWebhook = async () => {
            let logId = null;
            let checkoutDiscordSent = false;
            try {
                if (!(await isSupabaseHealthy())) {
                    await queueWebhookForReplay({ type: 'checkout', token: String(req.params.token || req.query.token || ''), originalUrl: req.originalUrl, payload, reason: 'Supabase unavailable before checkout processing' });
                    return;
                }
                logId = durableLogId;
                if (logId) {
                    await updateWebhookLogEntry(logId, { status: 'processing' }).catch(() => null);
                }
                // Persist the durable intake time in the saved raw checkout payload. This
                // lets a later retry resolve an extra Target account against the assignment
                // that was active for this order, even after a new weekly round begins.
                const assignmentEventPayload = {
                    ...payload,
                    assignment_event_at: durableLogCreatedAt || payload.assignment_event_at || new Date().toISOString()
                };

                if (raffleEntry) {
                    const owner = await findUserForWebhook(assignmentEventPayload).catch(() => null);
                    const product = (await lookupShikariRaffleProducts(supabase, [raffleEntry.sku])).get(raffleEntry.sku) || {};
                    const results = await sendCheckoutDiscordNotificationsForPayload(payload, owner?.id ? owner : null, {
                        status:'raffle_entered',
                        credits_charged:0,
                        raffleProduct:product,
                        routingMode:owner?.id ? 'all' : 'super_admin_only'
                    }).catch(err => [{ success:false, error:err.message || String(err) }]);
                    const failures = results.filter(result => result.success === false);
                    checkoutDiscordSent = true;
                    await updateWebhookLogEntry(logId, {
                        status:'raffle_entered',
                        ...(product.name ? { product:product.name } : {}),
                        parsed_items:[{
                            title:product.name || 'Target drawing', sku:raffleEntry.sku, site:'target',
                            image:product.imageUrl || raffleEntry.imageUrl
                        }],
                        error:failures.map(result => result.error || 'Discord send failed').join(' | '),
                        discord_targets:results
                    }).catch(() => null);
                    return;
                }

                const enrichedNormalizedForLog = await enrichCheckoutProductFromStoredCatalog(normalized).catch(() => normalized);
                if (logId && enrichedNormalizedForLog?.product_name && enrichedNormalizedForLog.product_name !== normalized.product_name) {
                    await updateWebhookLogEntry(logId, { product: String(enrichedNormalizedForLog.product_name || ''), sku: String(enrichedNormalizedForLog.sku || normalized.sku || '') }).catch(() => null);
                }

                if (isPokemonCenterStatusEvent(payload)) {
                    const superAdminOnly = isPokemonCenterLimitEvent(payload);
                    const statusResult = await sendPokemonCenterStatusToMonitorRoutes(payload, { superAdminOnly });
                    const failed = statusResult.results.filter((r) => !r.success && !r.skipped);
                    await updateWebhookLogEntry(logId, {
                        type: 'monitor',
                        status: failed.length ? 'failed' : 'processed',
                        site: 'pokemon',
                        product_type: 'pokemon',
                        product: String(statusResult.item.title || ''),
                        sku: String(statusResult.item.sku || ''),
                        error: failed.length ? failed.map((x) => x.error).join(' | ') : '',
                        parsed_items: [{ title: statusResult.item.title || '', sku: statusResult.item.sku || '', site: 'pokemon', price: '', stock: null, cartLimit: statusResult.item.cartLimit ?? null, url: statusResult.item.url || '', image: statusResult.item.image || '', category: 'pokemon' }],
                        discord_targets: statusResult.usedTargets
                    }).catch(() => null);
                    return;
                }
                if (isQueuePassPayload(payload)) {
                    const queueResult = await sendQueuePassDiscordNotification(payload);
                    const queueData = extractQueuePassData(payload);
                    await updateWebhookLogEntry(logId, {
                        status: 'distributed',
                        site: 'queueit',
                        product: String(queueData.checkoutLink || queueData.extensionLink || 'Queue pass'),
                        sku: '',
                        error: '',
                        discord_targets: [queueResult]
                    }).catch(() => null);
                    checkoutDiscordSent = true;
                    return;
                }

                const matchedUser = await findUserForWebhook(assignmentEventPayload).catch(() => null);
                let resolvedUser = matchedUser?.id ? matchedUser : null;
                let finalDiscordResults = [];
                let finalStatus = resolvedUser?.id ? 'processed' : 'unmatched_user';
                let finalError = resolvedUser?.id ? '' : 'Could not match webhook payload to a user';
                if (isTargetMinimumBypassManualReview(payload)) finalError = 'Manual review needed: Target placed the order but filler/item changed during $35 minimum bypass.';

                if (checkoutType === 'error') {
                    if (resolvedUser?.id) {
                        await recordTargetProfileAddressOutcome({ payload, resolvedUser, webhookLogId: logId, eventAt: durableLogCreatedAt }).catch((err) => {
                            console.error('Target address outcome capture failed:', err.message || err);
                        });
                        await recordPokemonCenterProfileOutcome({ payload, resolvedUser, webhookLogId: logId, eventAt: durableLogCreatedAt }).catch((err) => {
                            console.error('Pokémon Center profile outcome capture failed:', err.message || err);
                        });
                    }
                    finalDiscordResults = await sendCheckoutDiscordNotificationsForPayload(payload, resolvedUser, {
                        status: 'checkout_error'
                    }).catch((err) => {
                        console.error('Checkout discord relay failed:', err);
                        return [{ success: false, error: err.message || String(err) }];
                    });
                    checkoutDiscordSent = true;
                    await updateWebhookLogEntry(logId, {
                        status: finalStatus,
                        error: finalError,
                        discord_targets: Array.isArray(finalDiscordResults) ? finalDiscordResults : []
                    }).catch(() => null);
                    return;
                }

                let recordedOrder = null;
                let recordedCreditsCharged = null;
                if (resolvedUser?.id) {
                    try {
                        const result = await recordSuccessfulCheckout(assignmentEventPayload, { matchedUser: resolvedUser });
                        recordedOrder = result?.order || null;
                        recordedCreditsCharged = result?.order?.credits_charged ?? result?.credits_charged ?? null;
                        if (recordedOrder?.id && logId && !result?.duplicate) {
                            const associationMetadata = {
                                ...(recordedOrder.metadata || {}),
                                source_webhook_log_id:logId,
                                webhook_checkout_reference:normalized.external_order_id || recordedOrder.external_order_id || null,
                                webhook_matched_user_id:recordedOrder.user_id || resolvedUser.id,
                                webhook_matched_user_email:resolvedUser.email || recordedOrder.metadata?.matched_user_email || null
                            };
                            const association = await supabase.from('orders').update({ metadata:associationMetadata })
                                .eq('id',recordedOrder.id).select('*').maybeSingle();
                            if (!association.error && association.data) recordedOrder = association.data;
                            await updateWebhookLogEntry(logId, {
                                external_order_id:normalized.external_order_id || recordedOrder.external_order_id || null
                            }).catch(() => null);
                        }
                        // Save the new tracker row without starting daytime mailbox work.
                        notifyCheckoutForOrderTracker(resolvedUser.id, recordedOrder?.id);
                        if (result?.duplicate) {
                            finalStatus = 'duplicate_skipped';
                            finalError = 'Skipped duplicate checkout webhook by order id';
                        }
                    } catch (recordErr) {
                        const message = recordErr?.message || String(recordErr);
                        if (/could not match webhook payload to a user/i.test(message)) {
                            resolvedUser = null;
                            finalStatus = 'unmatched_user';
                            finalError = 'Could not match webhook payload to a user';
                        } else if (/external_order_id could not be determined/i.test(message)) {
                            finalStatus = resolvedUser?.id ? 'processed' : 'unmatched_user';
                            finalError = resolvedUser?.id ? '' : 'Could not match webhook payload to a user';
                        } else {
                            throw recordErr;
                        }
                    }
                }

                if (resolvedUser?.id) {
                    await recordTargetProfileAddressOutcome({ payload, resolvedUser, webhookLogId: logId, eventAt: durableLogCreatedAt }).catch((err) => {
                        console.error('Target address outcome capture failed:', err.message || err);
                    });
                    await recordPokemonCenterProfileOutcome({ payload, resolvedUser, webhookLogId: logId, eventAt: durableLogCreatedAt }).catch((err) => {
                        console.error('Pokémon Center profile outcome capture failed:', err.message || err);
                    });
                }

                const pendingAmazonVerification = recordedOrder?.status === 'pending_email_verification' || recordedOrder?.metadata?.email_verification_required === true;
                finalDiscordResults = await sendCheckoutDiscordNotificationsForPayload(payload, resolvedUser, {
                    status: pendingAmazonVerification ? 'pending_email_verification' : 'processed',
                    ...(recordedOrder ? { order: recordedOrder } : {}),
                    ...(recordedCreditsCharged !== null ? { credits_charged: recordedCreditsCharged } : {}),
                    routingMode: pendingAmazonVerification ? 'super_admin_only' : 'all'
                }).catch((err) => {
                    console.error('Checkout discord relay failed:', err);
                    return [{ success: false, error: err.message || String(err) }];
                });
                checkoutDiscordSent = true;
                if (pendingAmazonVerification) {
                    finalStatus = 'pending_email_verification';
                    finalError = 'Amazon possible checkout sent privately to the super-admin. Waiting for one-to-one email confirmation before credits are charged or any user-facing success is sent.';
                }

                await updateWebhookLogEntry(logId, {
                    status: finalStatus,
                    error: finalError,
                    discord_targets: Array.isArray(finalDiscordResults) ? finalDiscordResults : []
                }).catch(() => null);
                console.log("Inbound webhook processed successfully");
            } catch (err) {
                console.error("Inbound webhook error:", err);
                if (raffleEntry) {
                    await updateWebhookLogEntry(logId || durableLogId, {
                        status:'raffle_entry_error',
                        error:err.message || 'Could not process raffle notification'
                    }).catch(() => null);
                    return;
                }
                try {
                    const relayStatus = checkoutType === 'error' ? 'checkout_error' : 'processed';
                    let discordResults = [];
                    if (!checkoutDiscordSent) {
                        const fallbackMatchedUser = await findUserForWebhook({
                            ...payload,
                            assignment_event_at: durableLogCreatedAt || payload.assignment_event_at || new Date().toISOString()
                        }).catch(() => null);
                        discordResults = await sendCheckoutDiscordNotificationsForPayload(payload, fallbackMatchedUser?.id ? fallbackMatchedUser : null, { status: relayStatus });
                        checkoutDiscordSent = true;
                    }
                    if (logId) await updateWebhookLogEntry(logId, { status: 'unmatched_user', error: `${err.message || 'Could not match webhook payload to a user'}`, discord_targets: Array.isArray(discordResults) ? discordResults : [] }).catch(() => null);
                    else await appendWebhookLogEntry({ type: intakeType, status: 'unmatched_user', site: String(normalized.site || payload.site || '').trim(), bot: String(normalized.source || '').trim(), product: String(normalized.product_name || payload.product_name || ''), sku: String(normalized.sku || payload.sku || ''), error: `${err.message || 'Could not match webhook payload to a user'}`, payload, fingerprint, discord_targets: Array.isArray(discordResults) ? discordResults : [] }).catch(() => null);
                } catch (discordErr) {
                    console.error('Unmatched checkout discord relay failed:', discordErr);
                    if (logId) await updateWebhookLogEntry(logId, { status: 'unmatched_user', error: `${err.message || 'Could not match webhook payload to a user'} | Discord relay failed: ${discordErr.message || discordErr}` }).catch(() => null);
                }
            } finally {
                releaseInboundWebhook(`checkout:${fingerprint}`, dedupeWindowSeconds);
            }
        };

        enqueueWebhookJob(async () => {
            await processCheckoutWebhook();
        });
        return res.status(204).end();
    } catch (err) {
        console.error('Inbound webhook setup error:', err);
        if (isLikelyDatabaseError(err)) {
            await queueWebhookForReplay({ type: 'checkout', token: String(req.params.token || req.query.token || ''), originalUrl: req.originalUrl, payload, reason: err.message || String(err) }).catch((queueErr) => console.error('Failed to queue checkout webhook after setup error:', queueErr));
            if (!res.headersSent) return res.status(204).end();
        }
        if (!res.headersSent) return res.status(500).json({ error: err.message });
    }
});

app.get("/admin/credits/users", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const scopedUserIds = await getScopeUserIdsForAdmin(currentUser);

        let query = supabase.from("users").select("id, email, role, owner_admin_id, created_at, discord_username, discord_display_name").order("created_at", { ascending: false });
        if (scopedUserIds && scopedUserIds.length) query = query.in("id", scopedUserIds);

        const { data: users, error } = await query;
        if (error) return res.status(500).json({ error: error.message });

        const userIds = (users || []).map((row) => row.id);
        const balancesByUser = new Map();
        if (userIds.length) {
            const { data: balances, error: balanceError } = await maybeMany("user_credit_balances", (qb) =>
                qb.select("*").in("user_id", userIds)
            );
            if (balanceError) return res.status(500).json({ error: balanceError.message });
            (balances || []).forEach((row) => balancesByUser.set(row.user_id, row));
        }

        const creditSummaryByUser = new Map();
        const transactionsByUser = new Map();
        if (userIds.length) {
            const { data: transactions, error: transactionError } = await maybeMany("credit_transactions", (qb) =>
                qb.select("id,user_id,amount_delta,reason,balance_after,created_at").in("user_id", userIds)
            );
            if (transactionError) return res.status(500).json({ error: transactionError.message });
            for (const row of transactions || []) {
                if (!transactionsByUser.has(row.user_id)) transactionsByUser.set(row.user_id, []);
                transactionsByUser.get(row.user_id).push(row);
            }
            for (const userId of userIds) creditSummaryByUser.set(userId, summarizeCreditTransactions(transactionsByUser.get(userId) || []));
        }

        const insufficientCounts = new Map();
        if (userIds.length) {
            const { data: flaggedOrders, error: flaggedError } = await supabase
                .from("orders")
                .select("user_id, status")
                .in("user_id", userIds)
                .eq("status", "insufficient_credits");
            if (flaggedError) return res.status(500).json({ error: flaggedError.message });
            for (const row of flaggedOrders || []) {
                insufficientCounts.set(row.user_id, (insufficientCounts.get(row.user_id) || 0) + 1);
            }
        }

        const items = [];
        for (const user of users || []) {
            const balance = balancesByUser.get(user.id) || await ensureUserCreditBalance(user.id);
            const creditsBalance = asSignedCredits(balance.balance, 0);
            const userTransactions = transactionsByUser.get(user.id) || [];
            const creditLimitExempt = isCreditLimitExemptRole(user.role);
            if (creditLimitExempt || shouldAutoPauseStores(creditsBalance) || findLegacyRecoveryWindow(userTransactions)) {
                await reconcileCreditStoreLifecycle(user.id, creditsBalance, userTransactions);
            }
            items.push({
                ...user,
                user_display: formatDiscordDisplayName(user),
                credits_balance: creditsBalance,
                lifetime_credits_granted: asWholeCredits(balance.lifetime_credits_granted, 0),
                lifetime_credits_spent: asWholeCredits(balance.lifetime_credits_spent, 0),
                credit_summary: creditSummaryByUser.get(user.id) || summarizeCreditTransactions([]),
                insufficient_orders: insufficientCounts.get(user.id) || 0,
                needs_removal: shouldAutoPauseStoresForRole(creditsBalance, user.role),
                can_reactivate: canRoleActivateStore(creditsBalance, user.role),
                is_negative_allowance: creditsBalance < 0 && !creditLimitExempt && !shouldAutoPauseStores(creditsBalance),
                credits_needed_for_reactivation: creditsNeededForRoleReactivation(creditsBalance, user.role),
                credit_limit_exempt: creditLimitExempt
            });
        }

        res.json({ items });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/admin/users/:id/credits", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const targetUser = await getUserById(req.params.id);
        if (!(await canManageTarget(currentUser, targetUser))) {
            return res.status(403).json({ error: "You do not have access to this user." });
        }

        const amount = Math.trunc(Number(req.body?.amount || 0));
        if (!Number.isFinite(amount) || amount === 0) return res.status(400).json({ error: "amount must be a non-zero integer" });

        const balance = await adjustUserCredits({
            userId: targetUser.id,
            delta: amount,
            reason: amount > 0 ? "admin_adjustment_add" : "admin_adjustment_remove",
            note: String(req.body?.note || "").trim(),
            metadata: { admin_email: currentUser.email },
            createdBy: currentUser.id
        });

        res.json({ success: true, balance });
    } catch (err) {
        const status = err.message === "Insufficient credits" ? 400 : 500;
        res.status(status).json({ error: err.message });
    }
});


app.get("/admin/users/:id/credits/history", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const targetUser = await getUserById(req.params.id);
        if (!(await canManageTarget(currentUser, targetUser))) {
            return res.status(403).json({ error: "You do not have access to this user." });
        }

        const [balanceRow, txRows, orderRows] = await Promise.all([
            ensureUserCreditBalance(targetUser.id),
            (async () => {
                const { data, error } = await maybeMany("credit_transactions", (qb) =>
                    qb.select("*").eq("user_id", targetUser.id).order("created_at", { ascending: false }).limit(250)
                );
                if (error) throw new Error(error.message);
                return data || [];
            })(),
            (async () => {
                const { data, error } = await maybeMany("orders", (qb) =>
                    qb.select("*").eq("user_id", targetUser.id).order("created_at", { ascending: false }).limit(250)
                );
                if (error) throw new Error(error.message);
                return data || [];
            })()
        ]);

        const decoratedOrders = await decorateOrderHistoryRows(orderRows);

        const balance = asSignedCredits(balanceRow.balance, 0);
        await reconcileCreditStoreLifecycle(targetUser.id, balance, txRows);
        const creditLimitExempt = isCreditLimitExemptRole(targetUser.role);

        res.json({
            user: { id: targetUser.id, email: targetUser.email, role: targetUser.role, discord_username: targetUser.discord_username || '', discord_display_name: targetUser.discord_display_name || '', user_display: formatDiscordDisplayName(targetUser) },
            balance,
            lifetime_credits_granted: asWholeCredits(balanceRow.lifetime_credits_granted, 0),
            lifetime_credits_spent: asWholeCredits(balanceRow.lifetime_credits_spent, 0),
            credit_summary: summarizeCreditTransactions(txRows),
            needs_removal: shouldAutoPauseStoresForRole(balance, targetUser.role),
            can_reactivate: canRoleActivateStore(balance, targetUser.role),
            is_negative_allowance: balance < 0 && !creditLimitExempt && !shouldAutoPauseStores(balance),
            credits_needed_for_reactivation: creditsNeededForRoleReactivation(balance, targetUser.role),
            credit_limit_exempt: creditLimitExempt,
            transactions: txRows,
            orders: decoratedOrders
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/admin/orders", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const scopedUserIds = await getScopeUserIdsForAdmin(currentUser);

        let query = supabase.from("orders").select("*").order("created_at", { ascending: false }).limit(250);
        if (scopedUserIds && scopedUserIds.length) query = query.in("user_id", scopedUserIds);

        const { data: orders, error } = await query;
        if (error) return res.status(500).json({ error: error.message });

        const userIds = [...new Set((orders || []).map((row) => row.user_id).filter(Boolean))];
        const userMap = new Map();
        if (userIds.length) {
            const { data: users, error: usersError } = await supabase.from("users").select("id, email").in("id", userIds);
            if (usersError) return res.status(500).json({ error: usersError.message });
            (users || []).forEach((row) => userMap.set(row.id, row.email));
        }

        const decoratedOrders = await decorateOrderHistoryRows(orders || []);
        res.json({
            items: decoratedOrders.map((row) => ({
                ...row,
                user_email: userMap.get(row.user_id) || row.user_id
            }))
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/admin/credits/bulk-checkout-refunds', auth, admin, async (req, res) => {
    try {
        const actor = await getCurrentUser(req);
        if (actor?.role !== 'super_admin') return res.status(403).json({ error:'Only super admins can run bulk credit refunds.' });
        const scope = req.body?.scope;
        const mode = req.body?.mode;
        if (!['shikari_raffle_entries','shikari_future_drawing_entries','all_checkouts'].includes(scope) || !['preview','apply'].includes(mode)) {
            return res.status(400).json({ error:'Choose a refund scope and preview it first.' });
        }
        const hours = Number(req.body?.hours);
        if (scope === 'all_checkouts' && (!Number.isInteger(hours) || hours < 1 || hours > 24)) {
            return res.status(400).json({ error:'Choose a whole number of hours from 1 through 24.' });
        }
        const now = Date.now();
        const futureDrawingIncident = scope === 'shikari_future_drawing_entries';
        const incidentStart = Date.parse('2026-12-04T00:00:00-05:00');
        const incidentEnd = Date.parse('2026-12-05T00:00:00-05:00');
        const endMs = mode === 'preview' ? (futureDrawingIncident ? Math.min(now, incidentEnd) : now) : Date.parse(req.body?.end_at || '');
        const digest = mode === 'apply' ? String(req.body?.preview_digest || '') : null;
        const fixedHistoricalWindow = futureDrawingIncident && endMs === incidentEnd;
        if (!Number.isFinite(endMs) || endMs > now || (futureDrawingIncident && (endMs <= incidentStart || endMs > incidentEnd)) ||
            (mode === 'apply' && ((!fixedHistoricalWindow && now - endMs > 15 * 60 * 1000) || !/^[a-f0-9]{32}$/.test(digest)))) {
            return res.status(409).json({ error:'That preview is no longer valid. Preview the refund again.' });
        }
        const startMs = futureDrawingIncident ? incidentStart :
            (scope === 'shikari_raffle_entries' ? Date.parse('2026-12-01T21:00:00-05:00') : endMs - hours * 3600000);
        const result = await supabase.rpc('admin_bulk_refund_checkout_credits', {
            p_start:new Date(startMs).toISOString(), p_end:new Date(endMs).toISOString(),
            p_scope:scope, p_preview_digest:digest, p_actor:actor.id
        });
        if (result.error) {
            if (['PGRST202','42883'].includes(result.error.code)) {
                return res.status(503).json({ error:'Install BULK_CHECKOUT_CREDIT_REFUNDS.sql in Supabase first.' });
            }
            if (result.error.code === '55P03') return res.status(409).json({ error:'The credits ledger is busy. No refunds were applied; preview again shortly.' });
            console.error('[BULK CHECKOUT CREDIT REFUND]', result.error.message);
            return res.status(500).json({ error:'The bulk refund could not be completed. Preview again to check the ledger before retrying.' });
        }
        if (result.data?.mode === 'stale_preview') return res.status(409).json({ error:'The matching charges changed. No refunds were applied. Preview again.' });
        return res.json(result.data);
    } catch (error) {
        console.error('[BULK CHECKOUT CREDIT REFUND]', error.message || error);
        return res.status(500).json({ error:'Could not process the bulk credit refund.' });
    }
});

app.post("/admin/orders/:id/recheck-credits", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const { data: order, error } = await supabase.from("orders").select("*").eq("id", req.params.id).maybeSingle();
        if (error) return res.status(500).json({ error: error.message });
        if (!order?.id) return res.status(404).json({ error: "Order not found" });
        const result = await recheckSuccessfulOrderCredits({ currentUser, order, resendDiscord: true });
        res.json(result);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message || String(err) });
    }
});

app.post("/admin/orders/:id/refund-credits", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const { data: order, error } = await supabase.from("orders").select("*").eq("id", req.params.id).maybeSingle();
        if (error) return res.status(500).json({ error: error.message });
        if (!order?.id) return res.status(404).json({ error: "Order not found" });

        const targetUser = await getUserById(order.user_id);
        if (!(await canManageTarget(currentUser, targetUser))) {
            return res.status(403).json({ error: "You do not have access to this user." });
        }

        const remainingCharge = asWholeCredits(order.credits_charged, 0);
        if (remainingCharge <= 0) return res.status(400).json({ error: "This order has already been fully refunded." });

        const amount = asWholeCredits(req.body?.amount, remainingCharge);
        if (amount <= 0) return res.status(400).json({ error: "Refund amount must be greater than 0" });
        if (amount > remainingCharge) return res.status(400).json({ error: `Refund cannot exceed the ${remainingCharge} credits still charged to this order.` });

        const externalOrderId = String(order.external_order_id || order.id);
        const adminNote = String(req.body?.note || "").trim();
        const transactionNote = `Order refunded • Order ${externalOrderId}${adminNote ? ` • ${adminNote}` : ''}`;
        const newCharge = Math.max(0, remainingCharge - amount);
        const previouslyRefunded = asWholeCredits(order.metadata?.refund_credits, 0);

        const balance = await adjustUserCredits({
            userId: order.user_id,
            delta: amount,
            reason: "order_refunded",
            note: transactionNote,
            metadata: { order_id: order.id, external_order_id: externalOrderId, refunded_by: currentUser.email, refund_amount: amount },
            createdBy: currentUser.id,
            orderId: order.id
        });

        const { error: updateError } = await supabase.from("orders").update({
            credits_charged: newCharge,
            metadata: {
                ...(order.metadata || {}),
                original_credits_charged: asWholeCredits(order.metadata?.original_credits_charged, remainingCharge + previouslyRefunded),
                refund_credits: previouslyRefunded + amount,
                refund_note: adminNote,
                last_refunded_at: new Date().toISOString()
            },
            status: newCharge === 0 ? "refunded" : `${String(order.status || "success").replace(/_credited$/, '')}_partially_refunded`
        }).eq("id", order.id);
        if (updateError) return res.status(500).json({ error: updateError.message });

        res.json({ success: true, balance, refunded: amount, credits_charged: newCharge, order_id: externalOrderId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});



function parseTargetCheckoutSkuLines(rawValue = "") {
    const raw = String(rawValue || "").trim();
    const lines = raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

    const items = [];
    const errors = [];

    // Accept either Stellar lines (sku;name;price) or Shikari SKU lists
    // (sku1,sku2,sku3). Mixed input is also supported.
    lines.forEach((line, index) => {
        if (!line.includes(";") && line.includes(",")) {
            line.split(",").map((part) => part.trim()).filter(Boolean).forEach((sku) => {
                items.push({ sku, name: sku, price: null, price_source: "catalog" });
            });
            return;
        }

        if (!line.includes(";")) {
            const sku = line.trim();
            if (!sku) errors.push(`Line ${index + 1}: SKU is required`);
            else items.push({ sku, name: sku, price: null, price_source: "catalog" });
            return;
        }

        const parts = line.split(";").map((part) => String(part || "").trim());
        const sku = parts[0] || "";
        const name = parts[1] || sku;
        const priceRaw = parts[2] || "";
        const cleanPrice = String(priceRaw).replace(/[^0-9.]/g, "");
        const price = cleanPrice === "" ? null : Number(cleanPrice);

        if (!sku) {
            errors.push(`Line ${index + 1}: SKU is required`);
            return;
        }
        if (price !== null && (!Number.isFinite(price) || price < 0)) {
            errors.push(`Line ${index + 1}: price must be blank or a valid number`);
            return;
        }

        items.push({
            sku,
            name,
            price: price === null ? null : Number(price.toFixed(2)),
            price_source: price === null ? "catalog" : "input"
        });
    });

    const unique = [];
    const seen = new Set();
    items.forEach((item) => {
        const key = String(item.sku || "").trim();
        if (!key || seen.has(key)) return;
        seen.add(key);
        unique.push(item);
    });

    return { items: unique, errors };
}

async function ensureTargetCatalogForCheckoutLists() {
    let { data: activeCatalog, error: catalogError } = await supabase
        .from("product_catalogs")
        .select("id, site, name, export_date")
        .eq("site", "target")
        .eq("is_active", true)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

    if (catalogError) throw new Error(catalogError.message);

    if (!activeCatalog?.id) {
        const { data: createdCatalog, error: createCatalogError } = await supabase
            .from("product_catalogs")
            .insert({
                site: "target",
                name: "Target checkout list products",
                is_active: true,
                export_date: new Date().toISOString()
            })
            .select("id, site, name, export_date")
            .single();

        if (createCatalogError) throw new Error(createCatalogError.message);
        activeCatalog = createdCatalog;
    }

    return activeCatalog;
}

async function applyCatalogNamesToTargetCheckoutItems(items = []) {
    const normalizedItems = Array.isArray(items) ? items : [];
    const skus = [...new Set(normalizedItems.map((item) => String(item.sku || "").trim()).filter(Boolean))];

    if (!skus.length) return { items: normalizedItems, missing_skus: [], created_products: [] };

    try {
        const { data, error } = await supabase
            .from("catalog_products")
            .select("id, sku, product_name, site, default_max_price, credit_cost, created_at")
            .eq("site", "target")
            .in("sku", skus)
            .order("created_at", { ascending: false });

        if (error) throw new Error(error.message);

        const catalogBySku = new Map();
        (data || []).forEach((row) => {
            const key = String(row.sku || "").trim();
            if (key && !catalogBySku.has(key)) catalogBySku.set(key, row);
        });

        const missingItems = normalizedItems.filter((item) => !catalogBySku.has(String(item.sku || "").trim()));
        const missing_skus = missingItems.map((item) => String(item.sku || "").trim()).filter(Boolean);
        const created_products = [];

        if (missingItems.length) {
            const activeCatalog = await ensureTargetCatalogForCheckoutLists();
            const insertPayload = missingItems.map((item) => ({
                catalog_id: activeCatalog.id,
                site: "target",
                sku: String(item.sku || "").trim(),
                product_name: String(item.name || item.sku || "").trim(),
                brand: "Target",
                default_max_price: item.price === null || item.price === undefined ? null : Number(item.price),
                credit_cost: 0,
                release_mode_default: "current",
                is_enabled: true,
                metadata: {
                    source: "target_checkout_list",
                    needs_details: true,
                    note: "Created automatically from Target checkout list input. Please review product name, price, credits, image, and URL."
                }
            })).filter((row) => row.sku && row.product_name);

            if (insertPayload.length) {
                const { data: inserted, error: insertError } = await supabase
                    .from("catalog_products")
                    .insert(insertPayload)
                    .select("id, sku, product_name, site, default_max_price, credit_cost, created_at");

                if (insertError) throw new Error(insertError.message);

                (inserted || []).forEach((row) => {
                    created_products.push(row);
                    const key = String(row.sku || "").trim();
                    if (key && !catalogBySku.has(key)) catalogBySku.set(key, row);
                });
            }
        }

        const itemsWithCatalogData = normalizedItems.map((item) => {
            const sku = String(item.sku || "").trim();
            const catalog = catalogBySku.get(sku);
            const catalogPrice =
                catalog?.default_max_price === null || catalog?.default_max_price === undefined || catalog?.default_max_price === ""
                    ? null
                    : Number(catalog.default_max_price);
            const hasInputPrice = item.price !== null && item.price !== undefined && Number.isFinite(Number(item.price));
            const hasCatalogPrice = Number.isFinite(catalogPrice);

            return {
                ...item,
                name: String(catalog?.product_name || "").trim() || item.name,
                price: hasInputPrice ? Number(Number(item.price).toFixed(2)) : (hasCatalogPrice ? Number(catalogPrice.toFixed(2)) : null),
                price_source: hasInputPrice ? "input" : (hasCatalogPrice ? "catalog" : "none"),
                catalog_product_id: catalog?.id || null,
                needs_catalog_details: !catalog || !!(catalog.metadata && catalog.metadata.needs_details)
            };
        });

        return { items: itemsWithCatalogData, missing_skus, created_products };
    } catch (err) {
        console.warn("Could not apply Target catalog data to checkout list:", err.message);
        return { items: normalizedItems, missing_skus: [], created_products: [], warning: err.message };
    }
}

function normalizeTargetCheckoutLists(value) {
    const rawLists = Array.isArray(value) ? value : [];
    return rawLists.map((list) => ({
        id: String(list.id || `target-list-${Date.now()}-${Math.random().toString(16).slice(2)}`),
        title: String(list.title || "Untitled List").trim() || "Untitled List",
        items: Array.isArray(list.items) ? list.items.map((item) => {
            const numericPrice = item.price === null || item.price === undefined || item.price === "" ? null : Number(item.price);
            return {
                sku: String(item.sku || "").trim(),
                name: String(item.name || "").trim(),
                price: Number.isFinite(numericPrice) ? Number(numericPrice.toFixed(2)) : null,
                price_source: item.price_source || (Number.isFinite(numericPrice) ? "input" : "none"),
                catalog_product_id: item.catalog_product_id || null,
                needs_catalog_details: !!item.needs_catalog_details
            };
        }).filter((item) => item.sku && item.name) : [],
        created_at: list.created_at || new Date().toISOString(),
        updated_at: list.updated_at || list.created_at || new Date().toISOString()
    })).filter((list) => list.items.length);
}

async function syncTargetCheckoutListChangesToUsers({ listId, previousList, nextList, allLists }) {
    const previousSkus = new Set((previousList?.items || []).map((item) => String(item.sku || '').trim()).filter(Boolean));
    const nextSkus = new Set((nextList?.items || []).map((item) => String(item.sku || '').trim()).filter(Boolean));
    const removedSkus = [...previousSkus].filter((sku) => !nextSkus.has(sku));
    const addedSkus = [...nextSkus].filter((sku) => !previousSkus.has(sku));

    if (!previousList || (!removedSkus.length && !addedSkus.length)) {
        return { removed_skus: [], added_skus: [], affected_users: 0, product_preferences_removed: 0, product_preferences_added: 0 };
    }

    // A checkout list is authoritative for users who chose it. Find every account whose
    // saved checkout-list selection still contains this list ID.
    const { data: selectionSettings, error: settingsError } = await supabase
        .from('app_settings')
        .select('key,value_json')
        .ilike('key', 'target_checkout_list_selections:%');
    if (settingsError) throw new Error(settingsError.message);

    const affected = (selectionSettings || []).map((row) => {
        const selectedIds = Array.isArray(row?.value_json?.selected_list_ids)
            ? row.value_json.selected_list_ids.map(String)
            : [];
        return {
            user_id: String(row.key || '').slice('target_checkout_list_selections:'.length),
            selected_list_ids: selectedIds
        };
    }).filter((row) => row.user_id && row.selected_list_ids.includes(String(listId)));

    if (!affected.length) {
        return { removed_skus: removedSkus, added_skus: addedSkus, affected_users: 0, product_preferences_removed: 0, product_preferences_added: 0 };
    }

    // Resolve removed SKUs to catalog product IDs. Multi-SKU catalog rows are included
    // whenever any SKU on the row matches one of the removed checkout-list SKUs.
    const { data: catalogRows, error: catalogError } = await supabase
        .from('catalog_products')
        .select('id,sku,default_max_price,release_mode_default')
        .eq('site', 'target');
    if (catalogError) throw new Error(catalogError.message);

    const changedSkus = [...new Set([...removedSkus, ...addedSkus])];
    const rowsBySku = new Map(changedSkus.map((sku) => [sku, []]));
    for (const row of (catalogRows || [])) {
        const rowSkus = parseMultiSkuValue(row.sku);
        for (const sku of changedSkus) {
            if (rowSkus.includes(sku)) rowsBySku.get(sku).push(row);
        }
    }

    const listMap = new Map((allLists || []).map((list) => [String(list.id), list]));
    let preferencesRemoved = 0;
    let preferencesAdded = 0;
    let usersChanged = 0;
    const changedAt = new Date().toISOString();

    for (const account of affected) {
        // Do not remove a SKU if another checkout list that this same user selected
        // still supplies it.
        const otherSelectedSkus = new Set(
            account.selected_list_ids
                .filter((id) => String(id) !== String(listId))
                .flatMap((id) => (listMap.get(String(id))?.items || []).map((item) => String(item.sku || '').trim()))
                .filter(Boolean)
        );
        const skusToRemoveForUser = removedSkus.filter((sku) => !otherSelectedSkus.has(sku));
        const productIds = [...new Set(skusToRemoveForUser.flatMap((sku) => (rowsBySku.get(sku) || []).map((row) => String(row.id))))];

        const { data: deletedRows, error: deleteError } = await supabase
            .from('user_product_preferences')
            .delete()
            .eq('user_id', account.user_id)
            .in('catalog_product_id', productIds.length ? productIds : ['00000000-0000-0000-0000-000000000000'])
            .select('id');
        if (deleteError) throw new Error(deleteError.message);

        const deletedCount = (deletedRows || []).length;
        preferencesRemoved += deletedCount;

        // Any SKU newly added to a checkout list is immediately selected for every user
        // who already has that list selected. Existing/manual selections are left intact.
        const addedProducts = [...new Map(
            addedSkus.flatMap((sku) => rowsBySku.get(sku) || []).map((row) => [String(row.id), row])
        ).values()];
        let addedCount = 0;
        if (addedProducts.length) {
            const addIds = addedProducts.map((row) => String(row.id));
            const { data: existingAddedRows, error: existingAddedError } = await supabase
                .from('user_product_preferences')
                .select('catalog_product_id')
                .eq('user_id', account.user_id)
                .in('catalog_product_id', addIds);
            if (existingAddedError) throw new Error(existingAddedError.message);
            const existingAddedIds = new Set((existingAddedRows || []).map((row) => String(row.catalog_product_id)));
            const rowsToInsert = addedProducts.filter((row) => !existingAddedIds.has(String(row.id)));
            if (rowsToInsert.length) {
                const { error: insertError } = await supabase.from('user_product_preferences').insert(rowsToInsert.map((product) => ({
                    user_id: account.user_id,
                    catalog_product_id: product.id,
                    selected: true,
                    run_mode: product.release_mode_default || 'current',
                    max_price: product.default_max_price ?? null,
                    quantity: 1,
                    is_primary: false
                })));
                if (insertError) throw new Error(insertError.message);
                addedCount = rowsToInsert.length;
                preferencesAdded += addedCount;
            }
        }

        if (!deletedCount && !addedCount) continue;
        usersChanged += 1;

        // Touch the user's remaining Target selections so the existing admin/user export
        // status correctly reports that their bot list changed and needs to be recopied.
        const { data: remainingTargetRows } = await supabase
            .from('user_product_preferences')
            .select('id,catalog_products!inner(site)')
            .eq('user_id', account.user_id)
            .eq('selected', true)
            .eq('catalog_products.site', 'target')
            .limit(1);
        const remainingId = remainingTargetRows?.[0]?.id;
        if (remainingId) {
            const { error: touchError } = await supabase
                .from('user_product_preferences')
                .update({ updated_at: changedAt })
                .eq('id', remainingId);
            if (touchError) throw new Error(touchError.message);
        }
    }

    return {
        removed_skus: removedSkus,
        added_skus: addedSkus,
        affected_users: usersChanged,
        product_preferences_removed: preferencesRemoved,
        product_preferences_added: preferencesAdded
    };
}

app.get('/target-checkout-lists', auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const lists = normalizeTargetCheckoutLists(await getAppSetting('target_checkout_lists', []));
        const userSettings = await getAppSetting(`target_checkout_list_selections:${req.user_id}`, { selected_list_ids: [] });
        res.json({
            lists,
            selected_list_ids: Array.isArray(userSettings?.selected_list_ids) ? userSettings.selected_list_ids : []
        });
    } catch (err) {
        const status = err.message === 'This account has been revoked' ? 403 : 500;
        res.status(status).json({ error: err.message });
    }
});

app.post('/target-checkout-lists/selections', auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const lists = normalizeTargetCheckoutLists(await getAppSetting('target_checkout_lists', []));
        const allowed = new Set(lists.map((list) => String(list.id)));
        const selected = [...new Set(Array.isArray(req.body?.selected_list_ids)
            ? req.body.selected_list_ids.map(String).filter((id) => allowed.has(id))
            : [])];

        const previousSettings = await getAppSetting(`target_checkout_list_selections:${req.user_id}`, { selected_list_ids: [] });
        const previousIds = new Set(Array.isArray(previousSettings?.selected_list_ids) ? previousSettings.selected_list_ids.map(String) : []);
        const nextIds = new Set(selected);

        const skuSetFor = (idSet) => new Set(lists
            .filter((list) => idSet.has(String(list.id)))
            .flatMap((list) => (list.items || []).map((item) => String(item.sku || '').trim()))
            .filter(Boolean));

        const previousSkus = skuSetFor(previousIds);
        const nextSkus = skuSetFor(nextIds);
        const allListSkus = [...new Set([...previousSkus, ...nextSkus])];

        let catalogRows = [];
        if (allListSkus.length) {
            const { data, error } = await supabase
                .from('catalog_products')
                .select('id, sku, default_max_price, release_mode_default')
                .eq('site', 'target')
                .eq('is_enabled', true)
                .in('sku', allListSkus);
            if (error) throw new Error(error.message);
            catalogRows = data || [];
        }

        const productBySku = new Map(catalogRows.map((row) => [String(row.sku || '').trim(), row]));
        const previousProductIds = new Set([...previousSkus].map((sku) => productBySku.get(sku)?.id).filter(Boolean).map(String));
        const nextProducts = [...nextSkus].map((sku) => productBySku.get(sku)).filter(Boolean);
        const nextProductIds = new Set(nextProducts.map((row) => String(row.id)));

        const { data: existingRows, error: existingError } = await supabase
            .from('user_product_preferences')
            .select('catalog_product_id, selected')
            .eq('user_id', req.user_id)
            .eq('selected', true);
        if (existingError) throw new Error(existingError.message);
        const existingIds = new Set((existingRows || []).map((row) => String(row.catalog_product_id)));

        // Remove only products that were supplied by a previously selected checkout list
        // and are no longer supplied by any selected checkout list. Manual selections that
        // were never part of a selected list remain untouched.
        const removeIds = [...previousProductIds].filter((id) => !nextProductIds.has(id));
        if (removeIds.length) {
            const { error } = await supabase
                .from('user_product_preferences')
                .delete()
                .eq('user_id', req.user_id)
                .in('catalog_product_id', removeIds);
            if (error) throw new Error(error.message);
        }

        const addProducts = nextProducts.filter((product) => !existingIds.has(String(product.id)));
        if (addProducts.length) {
            const { error } = await supabase.from('user_product_preferences').insert(addProducts.map((product) => ({
                user_id: req.user_id,
                catalog_product_id: product.id,
                selected: true,
                run_mode: product.release_mode_default || 'current',
                max_price: product.default_max_price ?? null,
                quantity: 1,
                is_primary: false
            })));
            if (error) throw new Error(error.message);
        }

        const saved = await setAppSetting(`target_checkout_list_selections:${req.user_id}`, {
            selected_list_ids: selected,
            updated_at: new Date().toISOString()
        });

        res.json({
            success: true,
            ...saved,
            products_added: addProducts.length,
            products_removed: removeIds.length,
            products_selected_from_lists: nextProductIds.size,
            missing_skus: [...nextSkus].filter((sku) => !productBySku.has(sku))
        });
    } catch (err) {
        const status = err.message === 'This account has been revoked' ? 403 : 500;
        res.status(status).json({ error: err.message });
    }
});

app.get('/admin/target-checkout-lists', auth, admin, async (req, res) => {
    try {
        const lists = normalizeTargetCheckoutLists(await getAppSetting('target_checkout_lists', []));
        res.json({ lists });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/admin/target-checkout-lists', auth, admin, async (req, res) => {
    try {
        const title = String(req.body?.title || '').trim();
        const rawSkuList = String(req.body?.sku_list || '').trim();
        if (!title) return res.status(400).json({ error: 'List title is required.' });

        const parsed = parseTargetCheckoutSkuLines(rawSkuList);
        if (parsed.errors.length) return res.status(400).json({ error: parsed.errors[0], errors: parsed.errors });
        if (!parsed.items.length) return res.status(400).json({ error: 'Add at least one SKU line.' });

        const current = normalizeTargetCheckoutLists(await getAppSetting('target_checkout_lists', []));
        const catalogResult = await applyCatalogNamesToTargetCheckoutItems(parsed.items);
        const catalogNamedItems = catalogResult.items || parsed.items;
        const now = new Date().toISOString();
        const id = String(req.body?.id || `target-list-${Date.now()}-${Math.random().toString(16).slice(2)}`);
        const existing = current.find((list) => list.id === id);
        const nextList = {
            id,
            title,
            items: catalogNamedItems,
            created_at: existing?.created_at || now,
            updated_at: now
        };
        const next = [nextList, ...current.filter((list) => list.id !== id)];
        await setAppSetting('target_checkout_lists', next);

        // When an admin edits an existing checkout list, immediately remove SKUs that
        // were deleted from that list from every user who currently has that exact list
        // selected. Users who did not choose this list are never touched.
        const userSync = existing
            ? await syncTargetCheckoutListChangesToUsers({
                listId: id,
                previousList: existing,
                nextList,
                allLists: next
            })
            : { removed_skus: [], added_skus: [], affected_users: 0, product_preferences_removed: 0, product_preferences_added: 0 };

        res.json({
            success: true,
            list: nextList,
            lists: next,
            missing_skus: catalogResult.missing_skus || [],
            created_products: catalogResult.created_products || [],
            warning: catalogResult.warning || null,
            user_sync: userSync
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/admin/target-checkout-lists/:id', auth, admin, async (req, res) => {
    try {
        const id = String(req.params.id || '');
        const current = normalizeTargetCheckoutLists(await getAppSetting('target_checkout_lists', []));
        const next = current.filter((list) => list.id !== id);
        await setAppSetting('target_checkout_lists', next);
        res.json({ success: true, deleted: current.length - next.length, lists: next });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


app.get('/admin/webhooks/settings', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const active = await getActiveInboundWebhook();
        const globalSettings = await getAppSetting('webhook_settings', {});
        const monitorSettings = await getAppSetting('monitor_webhook_settings', {});
        const effectiveAdminUserId = currentUser.role === 'super_admin' ? currentUser.id : await getEffectiveAdminSettingsUserId(currentUser.id);
        const adminSettings = await getAdminWebhookSettings(effectiveAdminUserId);
        await migrateWebhookSettingsToSupabase({ currentUser, globalSettings, adminSettings }).catch(() => null);

        const superSuccess = await getWebhookRouteFromDb({ scope: 'super_admin', webhookType: 'checkout_success', category: 'all' }).catch(() => null);
        const superPublicSuccess = await getWebhookRouteFromDb({ scope: 'super_admin_public', webhookType: 'checkout_success', category: 'all' }).catch(() => null);
        const superError = await getWebhookRouteFromDb({ scope: 'super_admin', webhookType: 'checkout_error', category: 'all' }).catch(() => null);
        const adminSuccess = currentUser.role === 'super_admin' ? null : await getWebhookRouteFromDb({ scope: 'admin', userId: effectiveAdminUserId, webhookType: 'checkout_success', category: 'all' }).catch(() => null);
        const adminError = currentUser.role === 'super_admin' ? null : await getWebhookRouteFromDb({ scope: 'admin', userId: effectiveAdminUserId, webhookType: 'checkout_error', category: 'all' }).catch(() => null);
        const superMonitorRows = currentUser.role === 'super_admin' ? await listDiscordWebhookRoutes({ scope: 'super_admin', webhookType: 'monitor' }).catch(() => []) : [];
        const adminMonitorRows = currentUser.role === 'super_admin' ? [] : await listDiscordWebhookRoutes({ scope: 'admin', userId: effectiveAdminUserId, webhookType: 'monitor' }).catch(() => []);
        const superMonitorGroups = {};
        for (const row of superMonitorRows) superMonitorGroups[row.category] = { webhook_url: row.webhook_url, ping_mode: row.ping_mode, role_mention: row.role_mention };
        const adminMonitorGroups = {};
        for (const row of adminMonitorRows) adminMonitorGroups[row.category] = { webhook_url: row.webhook_url, ping_mode: row.ping_mode, role_mention: row.role_mention };

        res.json({
            inbound_webhook_url: active?.token ? `${getApiBaseUrl(req)}/webhooks/orders/${active.token}` : '',
            monitor_webhook_url: monitorSettings?.token ? `${getApiBaseUrl(req)}/webhooks/monitor/${monitorSettings.token}` : '',
            discord_webhook_url: String(superSuccess?.webhook_url || globalSettings?.discord_webhook_url || ''),
            super_admin_public_checkout_webhook_url: String(superPublicSuccess?.webhook_url || globalSettings?.super_admin_public_checkout_webhook_url || ''),
            checkout_error_webhook_url: String(superError?.webhook_url || globalSettings?.checkout_error_webhook_url || ''),
            admin_discord_webhook_url: String(adminSuccess?.webhook_url || adminSettings?.discord_webhook_url || ''),
            admin_error_discord_webhook_url: String(adminError?.webhook_url || adminSettings?.checkout_error_webhook_url || ''),
            admin_brand_label: String(adminSettings?.brand_label || ''),
            monitor_groups: Object.keys(superMonitorGroups).length ? superMonitorGroups : (globalSettings?.monitor_groups || {}),
            admin_monitor_groups: Object.keys(adminMonitorGroups).length ? adminMonitorGroups : (adminSettings?.monitor_groups || {}),
            monitor_dedupe_window_seconds: Number(globalSettings?.monitor_dedupe_window_seconds || 90),
            queue_pass_reserved_count: Math.max(0, Number(globalSettings?.queue_pass_reserved_count ?? 2) || 0),
            can_create_inbound: currentUser.role === 'super_admin',
            is_super_admin: currentUser.role === 'super_admin'
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});



app.get('/admin/webhooks/parser-rules', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can manage webhook parser rules.' });
        let rows = [];
        try {
            const { data, error } = await supabase.from('webhook_parser_rules').select('*').order('created_at', { ascending: false }).limit(500);
            if (error) throw error;
            rows = data || [];
        } catch (err) {
            rows = await getAppSetting('webhook_parser_rules', []);
        }
        res.json({ items: Array.isArray(rows) ? rows : [] });
    } catch (err) { res.status(500).json({ error: err.message || String(err) }); }
});

app.post('/admin/webhooks/parser-rules', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can manage webhook parser rules.' });
        const body = req.body || {};
        const row = {
            id: body.id || (crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(12).toString('hex')),
            bot: String(body.bot || '').trim().toLowerCase(),
            site: String(body.site || '').trim().toLowerCase(),
            event_type: String(body.event_type || 'checkout').trim().toLowerCase(),
            label: String(body.label || '').trim(),
            admin_fields: Array.isArray(body.admin_fields) ? body.admin_fields : [],
            super_admin_fields: Array.isArray(body.super_admin_fields) ? body.super_admin_fields : [],
            sample_payload: body.sample_payload || null,
            is_active: body.is_active !== false,
            updated_at: new Date().toISOString(),
            created_at: body.created_at || new Date().toISOString()
        };
        try {
            const { data, error } = await supabase.from('webhook_parser_rules').upsert(row, { onConflict: 'id' }).select('*').single();
            if (error) throw error;
            return res.json({ ok: true, item: data });
        } catch (err) {
            const current = await getAppSetting('webhook_parser_rules', []);
            const rows = Array.isArray(current) ? current.filter((x) => String(x.id) !== String(row.id)) : [];
            rows.unshift(row);
            await setAppSetting('webhook_parser_rules', rows.slice(0, 500));
            return res.json({ ok: true, item: row, fallback: true });
        }
    } catch (err) { res.status(500).json({ error: err.message || String(err) }); }
});

app.delete('/admin/webhooks/parser-rules/:id', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can manage webhook parser rules.' });
        try { await supabase.from('webhook_parser_rules').delete().eq('id', req.params.id); } catch (_) {}
        const current = await getAppSetting('webhook_parser_rules', []);
        if (Array.isArray(current)) await setAppSetting('webhook_parser_rules', current.filter((x) => String(x.id) !== String(req.params.id)));
        res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err.message || String(err) }); }
});

app.get('/admin/webhooks/logs', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can view webhook logs.' });
        const requestedLimit = Math.min(50000, Math.max(1, Number(req.query.limit) || 1000));
        const requestedOffset = Math.max(0, Number(req.query.offset) || 0);
        const type = String(req.query.type || '').trim().toLowerCase();
        const site = String(req.query.site || '').trim().toLowerCase();
        const bot = String(req.query.bot || '').trim().toLowerCase();
        const q = String(req.query.q || '').trim().toLowerCase();
        const dateFrom = String(req.query.from || '').trim();
        const dateTo = String(req.query.to || '').trim();
        let rows = await getWebhookLogEntries({
            limit: requestedLimit,
            offset: requestedOffset,
            type, site, bot, q,
            from: dateFrom,
            to: dateTo
        });
        const orderIds = [];
        const rowOrderIdMap = new Map();
        for (const row of rows) {
            if (row.payload && String(row.type || '') === 'checkout') {
                try {
                    const normalized = normalizeIncomingOrderPayload(row.payload);
                    if (normalized.external_order_id) {
                        rowOrderIdMap.set(row.id, normalized.external_order_id);
                        orderIds.push(normalized.external_order_id);
                    }
                } catch (_) {}
            }
        }
        const orderByExternalId = new Map();
        const userIds = new Set();
        if (orderIds.length) {
            const uniqueOrderIds = [...new Set(orderIds.map(String).filter(Boolean))];
            const select = 'id,user_id,external_order_id,status,credits_charged,metadata,raw_payload';
            const directResult = await fetchAllSupabaseRowsInBatches(uniqueOrderIds, batch => supabase.from('orders')
                .select(select).in('external_order_id',batch), { batchSize:100, pageSize:1000 });
            const foundOrders = [...(directResult.data || [])];
            const directlyMatched = new Set(foundOrders.flatMap(order => [...releaseRecapOrderRefs(order)]));
            const missingIds = uniqueOrderIds.filter(value => !directlyMatched.has(value));
            if (missingIds.length) {
                // IMAP-confirmed Amazon rows use the retailer number as external_order_id. The
                // original bot reference is retained in metadata, so use it to keep the Webhooks
                // page attached to the same user after confirmation and credit charging.
                const amazonResult = await fetchAllSupabaseRowsInBatches(missingIds, batch => supabase.from('orders')
                    .select(select).in('metadata->>amazon_webhook_reference',batch), { batchSize:100, pageSize:1000 });
                if (!amazonResult.error) foundOrders.push(...(amazonResult.data || []));
            }
            const uniqueFoundOrders = new Map(foundOrders.filter(order => order?.id).map(order => [String(order.id),order]));
            for (const order of uniqueFoundOrders.values()) {
                for (const ref of releaseRecapOrderRefs(order)) orderByExternalId.set(String(ref), order);
                if (order.user_id) userIds.add(order.user_id);
            }
        }
        const userById = new Map();
        if (userIds.size) {
            const { data: userRows } = await supabase.from('users').select('id,email,discord_username,discord_display_name').in('id', [...userIds]);
            for (const user of userRows || []) userById.set(user.id, user);
        }
        rows = rows.map((row) => {
            const order = orderByExternalId.get(String(rowOrderIdMap.get(row.id) || ''));
            const user = order?.user_id ? userById.get(order.user_id) : null;
            const raffle = readShikariTargetRaffleEntry(row.payload);
            return {
                ...row,
                ...(raffle ? { type:'raffle_entry', status:order?.metadata?.shikari_raffle_entry_corrected_at
                    ? 'entry_credits_corrected' : row.status === 'processed' ? 'raffle_entered' : row.status } : {}),
                order_id: order?.id || null,
                can_recover_pokemon_checkout: !order && row.type === 'checkout' &&
                    row.status === 'unmatched_user' && !!row.payload &&
                    isRecoverablePokemonCheckout(row.payload),
                order_status: order?.status || row.status || '',
                amazon_email_verified: Boolean(order?.metadata?.email_verified_at),
                credits_charged: order ? asWholeCredits(order.credits_charged, 0) : asWholeCredits(row.credits_charged, 0),
                user_email: user?.email || row.user_email || '',
                user_display: user ? formatDiscordDisplayName(user) : (row.user_display || '')
            };
        });
        res.json({ items: rows, limit: requestedLimit, offset: requestedOffset });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});




function homepageCheckoutProductKey(product) {
    const normalized = String(product || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
        .replace(/\b(pokemon|pokémon)\s+(trading card game|tcg)\b/g, 'pokemon')
        .replace(/\b(target|walmart|pokemon center|pokémon center|amazon|sams club)\b/g, '')
        .replace(/\s+/g, ' ').trim();
    return normalized ? `product:${normalized}` : '';
}

app.get('/admin/homepage-checkout-products/hidden', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can manage homepage checkout products.' });
        const items = await getAppSetting('homepage_hidden_checkout_products', []);
        res.json({ items: Array.isArray(items) ? items : [] });
    } catch (err) { res.status(500).json({ error: err.message || String(err) }); }
});

app.post('/admin/homepage-checkout-products/hide', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can manage homepage checkout products.' });
        const product = String(req.body?.product || '').trim();
        const key = String(req.body?.key || homepageCheckoutProductKey(product)).trim();
        if (!key) return res.status(400).json({ error: 'Product name is required.' });
        const current = await getAppSetting('homepage_hidden_checkout_products', []);
        const items = Array.isArray(current) ? current : [];
        const without = items.filter(item => String(item?.key || item) !== key);
        without.unshift({ key, product: product || key.replace(/^product:/, ''), hidden_at: new Date().toISOString() });
        await setAppSetting('homepage_hidden_checkout_products', without.slice(0, 500));
        res.json({ ok: true, item: without[0] });
    } catch (err) { res.status(500).json({ error: err.message || String(err) }); }
});

app.delete('/admin/homepage-checkout-products/hidden', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can manage homepage checkout products.' });
        const key = String(req.query.key || '').trim();
        if (!key) return res.status(400).json({ error: 'Product key is required.' });
        const current = await getAppSetting('homepage_hidden_checkout_products', []);
        const items = (Array.isArray(current) ? current : []).filter(item => String(item?.key || item) !== key);
        await setAppSetting('homepage_hidden_checkout_products', items);
        res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err.message || String(err) }); }
});

app.post('/admin/webhooks/logs/:id/resend', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can resend webhook logs.' });
        const rows = await getWebhookLogEntries(500);
        const row = rows.find((item) => String(item.id) === String(req.params.id));
        if (!row) return res.status(404).json({ error: 'Webhook log not found.' });
        if (!row.payload) return res.status(400).json({ error: 'This log does not have a raw payload to resend.' });
        const checkoutType = classifyCheckoutWebhookType({ raw_payload: row.payload, status: '' });
        if (String(row.type || '') !== 'checkout' && checkoutType !== 'raffle_entry') return res.status(400).json({ error: 'Only checkout and raffle entry webhook logs can be resent.' });

        const matchedUser = await findUserForWebhook({ ...row.payload, assignment_event_at:row.created_at }).catch(() => null);
        const normalized = checkoutType === 'raffle_entry' ? null : normalizeIncomingOrderPayload(row.payload || {});
        let resendOrder = null;
        if (normalized?.external_order_id) {
            const { data: existingOrder } = await maybeSingle('orders', (qb) =>
                qb.select('*').eq('external_order_id', normalized.external_order_id).maybeSingle()
            ).catch(() => ({ data: null }));
            if (existingOrder?.id) resendOrder = existingOrder;
        }
        const results = await sendCheckoutDiscordNotificationsForPayload(row.payload, matchedUser?.id ? matchedUser : null, {
            status: checkoutType === 'error' ? 'checkout_error' : 'processed',
            ...(resendOrder ? { order: resendOrder } : {}),
            credits_charged: checkoutType === 'raffle_entry' ? 0 : (resendOrder ? asWholeCredits(resendOrder.credits_charged, 0) : asWholeCredits(row.credits_charged, 0)),
            ...(checkoutType === 'raffle_entry' && !matchedUser?.id ? { routingMode:'super_admin_only' } : {})
        });
        await updateWebhookLogEntry(row.id, {
            discord_targets: Array.isArray(results) ? results : [],
            error: Array.isArray(results) && results.some((r) => r && r.success === false)
                ? results.filter((r) => r && r.success === false).map((r) => r.error || 'Discord resend failed').join(' | ')
                : String(row.error || '')
        }).catch(() => null);
        res.json({ ok: true, results });
    } catch (err) {
        res.status(500).json({ error: err.message || String(err) });
    }
});



async function recheckSuccessfulOrderCredits({ currentUser, order = null, webhookLogRow = null, resendDiscord = true }) {
    if (!currentUser?.id) throw new Error('Current admin is required.');
    let targetOrder = order;
    let payload = webhookLogRow?.payload || targetOrder?.raw_payload || null;

    if (!targetOrder?.id && webhookLogRow?.payload) {
        const normalizedFromLog = normalizeIncomingOrderPayload(webhookLogRow.payload);
        if (normalizedFromLog.external_order_id) {
            const { data, error } = await maybeSingle('orders', (qb) =>
                qb.select('*').eq('external_order_id', normalizedFromLog.external_order_id).maybeSingle()
            );
            if (error) throw new Error(error.message);
            targetOrder = data || null;
        }
    }

    if (!targetOrder?.id) throw new Error('Matching order record was not found. Re-send the original webhook first.');
    if (!payload) throw new Error('This order does not have a raw webhook payload to recheck.');

    const targetUser = await getUserById(targetOrder.user_id);
    if (!(await canManageTarget(currentUser, targetUser))) {
        const err = new Error('You do not have access to this order.');
        err.status = 403;
        throw err;
    }

    const checkoutType = classifyCheckoutWebhookType({ raw_payload: payload, status: targetOrder.status || '' });
    if (checkoutType === 'raffle_entry' || readShikariTargetRaffleEntry(targetOrder.raw_payload)) {
        throw Object.assign(new Error('Raffle entries do not charge credits. Use the raffle-entry correction to refund a historical charge.'), { status:409 });
    }
    if (targetOrder.metadata?.bulk_checkout_credits_refunded_at) {
        throw Object.assign(new Error('This order was intentionally refunded in bulk. Recheck will not charge it again.'), { status:409 });
    }
    if (checkoutType === 'error') throw new Error('Declined/error checkout logs do not charge credits.');

    const normalized = normalizeIncomingOrderPayload(payload);
    // Older Shikari/Target payloads may omit a SKU in the raw webhook. Preserve the
    // SKU/site/product already stored on the order instead of replacing them with blanks.
    const creditLookupInput = {
        ...payload,
        ...normalized,
        site: normalized.site || targetOrder.site || payload.site || '',
        sku: normalized.sku || targetOrder.sku || payload.sku || payload.product_sku || '',
        product_name: normalized.product_name || targetOrder.product_name || payload.product_name || ''
    };
    const resolvedCost = await resolveOrderCreditCost(creditLookupInput);
    const expectedCredits = asWholeCredits(resolvedCost.credits, 0);
    const existingCredits = asWholeCredits(targetOrder.credits_charged, 0);
    const deltaNeeded = expectedCredits - existingCredits;
    let balanceAfter = await getUserCreditBalance(targetUser.id);
    let changed = false;
    let message = '';

    if (deltaNeeded > 0) {
        const previousBalance = balanceAfter;
        balanceAfter = await adjustUserCredits({
            userId: targetUser.id,
            delta: -deltaNeeded,
            reason: 'successful_checkout_credit_recheck',
            note: `Credit recheck charged missing ${deltaNeeded} credits for checkout ${targetOrder.external_order_id || normalized.external_order_id}`,
            metadata: {
                previous_credits_charged: existingCredits,
                corrected_credits_charged: expectedCredits,
                pokemon_credit_items: resolvedCost.pokemonMultiItemMatch?.items || [],
                catalog_credit_match: resolvedCost.productMatch?.product || null,
                catalog_credit_match_type: resolvedCost.productMatch?.match_type || (resolvedCost.productMatch?.product?.id ? 'catalog' : 'none'),
                webhook_log_id: webhookLogRow?.id || null
            },
            orderId: targetOrder.id,
            createdBy: currentUser.id
        });
        const { error: updateError } = await supabase.from('orders').update({
            credits_charged: expectedCredits,
            metadata: {
                ...(targetOrder.metadata || {}),
                credit_rechecked_at: new Date().toISOString(),
                previous_credits_charged: existingCredits,
                corrected_credits_charged: expectedCredits,
                pokemon_credit_items: resolvedCost.pokemonMultiItemMatch?.items || []
            }
        }).eq('id', targetOrder.id);
        if (updateError) throw new Error(updateError.message);
        targetOrder = { ...targetOrder, credits_charged: expectedCredits, metadata: { ...(targetOrder.metadata || {}), corrected_credits_charged: expectedCredits } };
        changed = true;
        message = `Credits were rechecked. Previous charge: ${existingCredits}. Correct charge: ${expectedCredits}. Charged ${deltaNeeded} additional credits.`;
        if (!isCreditLimitExemptRole(targetUser.role) && crossedAutoPauseThreshold(previousBalance, balanceAfter)) {
            await sendCreditDepletedNotifications({ user: targetUser, previousBalance, newBalance: balanceAfter, creditsCharged: deltaNeeded, order: targetOrder });
        }
    } else if (deltaNeeded === 0) {
        message = `Credits were rechecked. The credits were already correct at ${existingCredits}. No charge or refund was made.`;
    } else {
        const refundAmount = Math.abs(deltaNeeded);
        balanceAfter = await adjustUserCredits({
            userId: targetUser.id,
            delta: refundAmount,
            reason: 'successful_checkout_credit_recheck_refund',
            note: `Credit recheck refunded ${refundAmount} credits for checkout ${targetOrder.external_order_id || normalized.external_order_id}`,
            metadata: {
                previous_credits_charged: existingCredits,
                corrected_credits_charged: expectedCredits,
                refunded_credits: refundAmount,
                pokemon_credit_items: resolvedCost.pokemonMultiItemMatch?.items || [],
                catalog_credit_match: resolvedCost.productMatch?.product || null,
                catalog_credit_match_type: resolvedCost.productMatch?.match_type || (resolvedCost.productMatch?.product?.id ? 'catalog' : 'none'),
                webhook_log_id: webhookLogRow?.id || null
            },
            orderId: targetOrder.id,
            createdBy: currentUser.id
        });
        const { error: updateError } = await supabase.from('orders').update({
            credits_charged: expectedCredits,
            metadata: {
                ...(targetOrder.metadata || {}),
                credit_rechecked_at: new Date().toISOString(),
                previous_credits_charged: existingCredits,
                corrected_credits_charged: expectedCredits,
                refunded_credits: refundAmount,
                pokemon_credit_items: resolvedCost.pokemonMultiItemMatch?.items || []
            }
        }).eq('id', targetOrder.id);
        if (updateError) throw new Error(updateError.message);
        targetOrder = { ...targetOrder, credits_charged: expectedCredits, metadata: { ...(targetOrder.metadata || {}), corrected_credits_charged: expectedCredits, refunded_credits: refundAmount } };
        changed = true;
        message = `Credits were rechecked. Previous charge: ${existingCredits}. Correct charge: ${expectedCredits}. Refunded ${refundAmount} credits.`;
    }

    const finalCreditsCharged = expectedCredits;
    const logMessage = deltaNeeded > 0
        ? `Credit recheck charged missing ${deltaNeeded} credits. Correct total: ${expectedCredits}.`
        : (deltaNeeded < 0
            ? `Credit recheck refunded ${Math.abs(deltaNeeded)} credits. Correct total: ${expectedCredits}.`
            : `Credit recheck OK. Already charged ${existingCredits} credits.`);

    let results = [];
    if (resendDiscord) {
        const notificationOrder = {
            ...targetOrder,
            raw_payload: payload,
            credits_charged: finalCreditsCharged,
            metadata: {
                ...(targetOrder.metadata || {}),
                credit_recheck_notice: true,
                credit_recheck_message: message,
                credit_recheck_delta: deltaNeeded,
                credit_recheck_previous_credits: existingCredits,
                credit_recheck_correct_credits: expectedCredits
            }
        };
        results = await sendCheckoutDiscordNotifications(notificationOrder, targetUser);
    }

    if (webhookLogRow?.id) {
        await updateWebhookLogEntry(webhookLogRow.id, {
            error: logMessage,
            credits_charged: finalCreditsCharged,
            user_email: targetUser.email || '',
            user_display: formatDiscordDisplayName(targetUser),
            discord_targets: Array.isArray(results) ? results : []
        }).catch(() => null);
    } else {
        const logRows = await getWebhookLogEntries(500).catch(() => []);
        const matchingLog = logRows.find((item) => {
            try {
                const n = item.payload ? normalizeIncomingOrderPayload(item.payload) : {};
                return n.external_order_id && String(n.external_order_id) === String(targetOrder.external_order_id || normalized.external_order_id);
            } catch (_) { return false; }
        });
        if (matchingLog?.id) {
            await updateWebhookLogEntry(matchingLog.id, {
                error: logMessage,
                credits_charged: finalCreditsCharged,
                user_email: targetUser.email || '',
                user_display: formatDiscordDisplayName(targetUser),
                discord_targets: Array.isArray(results) ? results : []
            }).catch(() => null);
        }
    }

    return {
        ok: true,
        changed,
        expectedCredits,
        existingCredits,
        chargedNow: Math.max(0, deltaNeeded),
        balanceAfter,
        message,
        items: resolvedCost.pokemonMultiItemMatch?.items || [],
        results
    };
}


async function moveTrackedOrderToCorrectUser({ serviceOrder, fromUser, toUser, accountEmail = '' }) {
    if (!serviceOrder?.id || !toUser?.id) return { moved: false, created: false, tracked_order_id: null, action: 'none' };

    const normalized = normalizeIncomingOrderPayload(serviceOrder.raw_payload || {});
    const store = String(serviceOrder.site || serviceOrder.metadata?.site || normalized.site || 'unknown')
        .trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const orderNumber = String(
        serviceOrder.external_order_id ||
        normalized.external_order_id ||
        normalized.order_number ||
        normalized.order_id ||
        ''
    ).trim();
    const normalizedEmail = String(accountEmail || normalized.account_email || '').trim().toLowerCase();

    // Resolve the exact profile that owns the retailer account email. This is important
    // when multiple users reuse generic profile names such as "Target".
    let targetProfileId = null;
    try {
        const { data: profileRows } = await supabase.from('profiles').select('id,user_id').eq('user_id', toUser.id).limit(2000);
        const profileIds = (profileRows || []).map(p => p.id).filter(Boolean);
        if (profileIds.length && normalizedEmail) {
            for (let i = 0; i < profileIds.length && !targetProfileId; i += 75) {
                const chunk = profileIds.slice(i, i + 75);
                const { data: creds, error: credsError } = await supabase
                    .from('profile_store_credentials')
                    .select('profile_id,store,login_email')
                    .in('profile_id', chunk)
                    .ilike('login_email', normalizedEmail);
                if (!credsError) {
                    const exact = (creds || []).find(c => {
                        const cStore = String(c.store || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
                        return String(c.login_email || '').trim().toLowerCase() === normalizedEmail && (!store || cStore === store);
                    }) || (creds || []).find(c => String(c.login_email || '').trim().toLowerCase() === normalizedEmail);
                    if (exact?.profile_id) targetProfileId = exact.profile_id;
                }
            }
            // Legacy credentials fallback.
            if (!targetProfileId) {
                for (let i = 0; i < profileIds.length && !targetProfileId; i += 75) {
                    const chunk = profileIds.slice(i, i + 75);
                    const { data: accounts, error: accountsError } = await supabase
                        .from('accounts')
                        .select('profile_id,login_email')
                        .in('profile_id', chunk)
                        .ilike('login_email', normalizedEmail);
                    if (!accountsError) {
                        const exact = (accounts || []).find(a => String(a.login_email || '').trim().toLowerCase() === normalizedEmail);
                        if (exact?.profile_id) targetProfileId = exact.profile_id;
                    }
                }
            }
        }
    } catch (_) {}

    // Find any tracker row already created for this service order, regardless of which
    // user owns it. Older bad webhook assignments may have created the tracker under the
    // wrong owner, so source_order_id is the canonical link here.
    const { data: oldTrackedRows, error: oldTrackedError } = await supabase
        .from('tracked_orders')
        .select('*')
        .eq('source_order_id', serviceOrder.id);
    if (oldTrackedError && !/does not exist|schema cache|relation/i.test(String(oldTrackedError.message || ''))) throw new Error(oldTrackedError.message);
    const oldTracked = (oldTrackedRows || [])[0] || null;

    // If the correct user already has the same retailer order, reuse it instead of making
    // a duplicate. This also repairs a tracker row that may have been created by IMAP first.
    let correctExisting = null;
    if (orderNumber) {
        let existingQuery = supabase.from('tracked_orders').select('*').eq('user_id', toUser.id).eq('order_number', orderNumber);
        if (store) existingQuery = existingQuery.eq('store', store);
        const existingResult = await existingQuery.limit(5);
        if (existingResult.error) throw new Error(existingResult.error.message);
        correctExisting = (existingResult.data || [])[0] || null;
    }

    let targetTrackedId = correctExisting?.id || oldTracked?.id || null;
    let action = 'none';

    if (correctExisting?.id) {
        targetTrackedId = correctExisting.id;
        const patch = {
            user_id: toUser.id,
            source_order_id: serviceOrder.id,
            service_order_external_id: serviceOrder.external_order_id || null,
            source_email: normalizedEmail || correctExisting.source_email || '',
            profile_id: targetProfileId || correctExisting.profile_id || null,
            credits_spent: Number(serviceOrder.credits_charged || 0),
            product_summary: String(serviceOrder.product_name || normalized.product_name || serviceOrder.sku || correctExisting.product_summary || 'Checkout').trim().slice(0, 500),
            updated_at: new Date().toISOString()
        };
        const updated = await supabase.from('tracked_orders').update(patch).eq('id', targetTrackedId).select('*').single();
        if (updated.error) throw new Error(updated.error.message);
        action = oldTracked?.id && String(oldTracked.id) !== String(targetTrackedId) ? 'merged' : 'linked';

        if (oldTracked?.id && String(oldTracked.id) !== String(targetTrackedId)) {
            await supabase.from('tracked_order_events').update({ user_id: toUser.id, order_id: targetTrackedId }).eq('order_id', oldTracked.id);
            await supabase.from('email_messages').update({ linked_order_id: targetTrackedId }).eq('linked_order_id', oldTracked.id);
            const del = await supabase.from('tracked_orders').delete().eq('id', oldTracked.id);
            if (del.error) throw new Error(del.error.message);
        }
    } else if (oldTracked?.id) {
        const patch = {
            user_id: toUser.id,
            source_email: normalizedEmail || oldTracked.source_email || '',
            profile_id: targetProfileId || oldTracked.profile_id || null,
            credits_spent: Number(serviceOrder.credits_charged || 0),
            product_summary: String(serviceOrder.product_name || normalized.product_name || serviceOrder.sku || oldTracked.product_summary || 'Checkout').trim().slice(0, 500),
            updated_at: new Date().toISOString()
        };
        const moved = await supabase.from('tracked_orders').update(patch).eq('id', oldTracked.id).select('*').single();
        if (moved.error) throw new Error(moved.error.message);
        targetTrackedId = oldTracked.id;
        await supabase.from('tracked_order_events').update({ user_id: toUser.id }).eq('order_id', oldTracked.id);
        action = 'moved';
    } else {
        // No tracker row exists yet. Reassignment must still create one for the corrected
        // owner so that Jose (or any corrected user) can immediately see the checkout and
        // the Order Tracker can scan that exact account email for confirmation/shipping mail.
        const statusRaw = String(serviceOrder.status || '').trim().toLowerCase();
        const trackedStatus = ['confirmed','processing','shipped','delivered','canceled','refunded'].includes(statusRaw)
            ? statusRaw
            : 'waiting_confirmation';
        const payload = {
            user_id: toUser.id,
            source_order_id: serviceOrder.id,
            service_order_external_id: serviceOrder.external_order_id || null,
            profile_id: targetProfileId || null,
            source_email: normalizedEmail,
            store: store || 'unknown',
            order_number: orderNumber,
            status: trackedStatus,
            order_date: serviceOrder.created_at || new Date().toISOString(),
            last_status_at: serviceOrder.created_at || new Date().toISOString(),
            credits_spent: Number(serviceOrder.credits_charged || 0),
            product_summary: String(serviceOrder.product_name || normalized.product_name || serviceOrder.sku || 'Checkout').trim().slice(0, 500),
            updated_at: new Date().toISOString()
        };
        const inserted = await supabase.from('tracked_orders').insert(payload).select('*').single();
        if (inserted.error) {
            // A concurrent IMAP/order sync may have created it between our lookup and insert.
            if (!/duplicate|unique/i.test(String(inserted.error.message || ''))) throw new Error(inserted.error.message);
            let fallbackQuery = supabase.from('tracked_orders').select('*').eq('user_id', toUser.id).eq('order_number', orderNumber);
            if (store) fallbackQuery = fallbackQuery.eq('store', store);
            const fallback = await fallbackQuery.limit(5);
            if (fallback.error) throw new Error(fallback.error.message);
            const row = (fallback.data || [])[0] || null;
            if (!row?.id) throw new Error('Tracked order could not be created or recovered after reassignment.');
            targetTrackedId = row.id;
            await supabase.from('tracked_orders').update({
                source_order_id: serviceOrder.id,
                service_order_external_id: serviceOrder.external_order_id || null,
                source_email: normalizedEmail || row.source_email || '',
                profile_id: targetProfileId || row.profile_id || null,
                credits_spent: Number(serviceOrder.credits_charged || 0),
                updated_at: new Date().toISOString()
            }).eq('id', row.id);
            action = 'linked';
        } else {
            targetTrackedId = inserted.data?.id || null;
            action = 'created';
        }
    }

    // Any email metadata already linked to this service order's stale tracker should follow
    // the corrected tracker. Future IMAP/AYCD scans will use source_email/profile_id to find
    // the correct mailbox and update this row normally.
    if (targetTrackedId && normalizedEmail) {
        try {
            await supabase.from('email_messages')
                .update({ linked_order_id: targetTrackedId })
                .eq('order_number', orderNumber)
                .eq('mailbox_email', normalizedEmail);
        } catch (_) {}
    }

    // Investment rows are derived from the same service order and should follow the owner.
    try {
        await supabase.from('investment_products').update({ user_id: toUser.id, order_id: targetTrackedId || undefined, updated_at: new Date().toISOString() }).eq('source_order_id', serviceOrder.id);
    } catch (_) {}

    return {
        moved: ['moved','merged','linked','created'].includes(action),
        created: action === 'created',
        tracked_order_id: targetTrackedId,
        action,
        source_email: normalizedEmail,
        profile_id: targetProfileId || null
    };
}

async function sendAccountReassignmentNotices({ serviceOrder, previousUser, correctUser, credits, accountEmail }) {
    const stamp = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const oldMessage = credits > 0
        ? `This checkout was matched to the wrong account. ${credits} credits were returned to ${previousUser?.email || 'the previous user'}. Any tracker ownership for this checkout has been removed from the previous user.`
        : `This checkout was matched to the wrong account. Any tracker ownership for this checkout has been removed from ${previousUser?.email || 'the previous user'} and no credit refund was required.`;
    const newMessage = credits > 0
        ? `This checkout belongs to ${correctUser?.email || accountEmail}. ${credits} credits were charged to the correct user. The Order Tracker is now linked to ${accountEmail || 'the corrected retailer account'} so confirmation and shipping emails can be matched under the correct user.`
        : `This checkout belongs to ${correctUser?.email || accountEmail}. The Order Tracker is now linked to ${accountEmail || 'the corrected retailer account'} so confirmation and shipping emails can be matched under the correct user.`;

    const makeNoticeOrder = (userRole, message, creditsCharged) => ({
        ...serviceOrder,
        // Vary the raw payload title so the Discord in-flight dedupe key is different
        // for the previous-user and correct-user correction messages.
        raw_payload: {
            ...(serviceOrder.raw_payload || {}),
            _shore_shack_reassignment_notice: `${userRole}:${stamp}`,
            product_name: serviceOrder.product_name || normalizeIncomingOrderPayload(serviceOrder.raw_payload || {}).product_name || '',
            embeds: Array.isArray(serviceOrder.raw_payload?.embeds)
                ? serviceOrder.raw_payload.embeds.map((embed, index) => index === 0 ? { ...embed, title: `${embed?.title || 'Successful Checkout'} • Account Correction • ${userRole} • ${stamp}` } : embed)
                : serviceOrder.raw_payload?.embeds
        },
        status: 'success',
        credits_charged: creditsCharged,
        metadata: {
            ...(serviceOrder.metadata || {}),
            account_reassignment_notice: true,
            account_reassignment_role: userRole,
            account_reassignment_message: message,
            account_reassignment_at: new Date().toISOString(),
            account_email: accountEmail || null
        }
    });

    const results = [];
    if (previousUser?.id) {
        const oldOrder = makeNoticeOrder('previous_user', oldMessage, 0);
        results.push(...await sendCheckoutDiscordNotifications(oldOrder, previousUser, { routingMode: 'all' }).catch(err => [{ success: false, scope: 'previous_user', error: err.message || String(err) }]));
    }
    if (correctUser?.id) {
        const newOrder = makeNoticeOrder('correct_user', newMessage, credits);
        results.push(...await sendCheckoutDiscordNotifications(newOrder, correctUser, { routingMode: 'all' }).catch(err => [{ success: false, scope: 'correct_user', error: err.message || String(err) }]));
    }
    return results;
}

app.post('/admin/webhooks/logs/:id/recheck-account-user', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can recheck checkout account ownership.' });
        const useRaffleLink = req.body?.use_raffle_link === true;

        const rows = await getWebhookLogEntries({ id:req.params.id, limit:1 });
        const row = (rows || []).find((item) => String(item.id) === String(req.params.id));
        if (!row) return res.status(404).json({ error: 'Webhook log not found.' });
        if (String(row.type || '') !== 'checkout') return res.status(400).json({ error: 'Only checkout webhook logs can have their account user rechecked.' });
        if (!row.payload) return res.status(400).json({ error: 'This webhook log does not contain the raw checkout payload.' });
        if (readShikariTargetRaffleEntry(row.payload)) return res.status(409).json({ error:'Raffle entries cannot move checkout ownership or credits.' });

        const normalized = normalizeIncomingOrderPayload(row.payload || {});
        const accountEmail = String(normalized.account_email || '').trim().toLowerCase();
        if (!accountEmail) return res.status(400).json({ error: 'The webhook does not contain an Account email, so the user cannot be reassigned safely.' });
        const recoverUnmatched = req.body?.recover_unmatched === true;
        const isPokemonCheckout = normalized.site === 'pokemon';
        if (recoverUnmatched && (
            useRaffleLink || !isRecoverablePokemonCheckout(row.payload, normalized) ||
            !['unmatched_user', 'processed'].includes(String(row.status || ''))
        )) return res.status(409).json({ error: 'Only an unmatched Pokémon Center success with a single valid order number and checkout email can be recovered.' });
        if (normalized.pokemon_order_number_conflict) return res.status(409).json({ error: 'Conflicting Pokémon Center order numbers require manual review.' });

        // A retroactive raffle correction is deliberately evaluated at the time the
        // super admin presses the button. The original checkout happened before the link
        // was created, so its historical embed timestamp must not reject this explicit fix.
        const correctUser = useRaffleLink
            ? await findTargetRaffleCheckoutOwnerAt(accountEmail, new Date().toISOString())
            : await findUserForWebhook(row.payload || {});
        if (useRaffleLink && !correctUser?.target_raffle_checkout_link) {
            return res.status(409).json({ error: `No active raffle checkout link exists for ${accountEmail}. Create the link under Target Extra Accounts, then press Recheck raffle user again.` });
        }
        if (!correctUser?.id) return res.status(409).json({ error: `No unique user could be matched to checkout account ${accountEmail}. No credits or orders were changed.` });

        const externalOrderId = String(normalized.external_order_id || normalized.order_number || normalized.order_id || '').trim();
        if (!externalOrderId) return res.status(400).json({ error: 'The webhook does not contain a usable order ID.' });

        const { data: orderRows, error: orderError } = await supabase.from('orders').select('*').eq('external_order_id', externalOrderId).order('created_at', { ascending: false }).limit(20);
        if (orderError) throw new Error(orderError.message);
        if (recoverUnmatched) {
            if ((orderRows || []).length > 1 || (orderRows || []).some((order) => String(order.user_id) !== String(correctUser.id))) {
                return res.status(409).json({ error: 'An order already exists under a different member or has duplicates. Recovery did not change any orders or credits.' });
            }
            if (!orderRows?.length && row.status !== 'unmatched_user') {
                return res.status(409).json({ error: 'This log is no longer unmatched. Refresh the webhook log before retrying.' });
            }
            const result = await recordSuccessfulCheckout(row.payload, {
                matchedUser: correctUser, createdAt: row.created_at, webhookLogId: row.id
            });
            if (!result.order?.id || String(result.order.user_id) !== String(correctUser.id)) {
                return res.status(409).json({ error: 'Another order took this order number. Recovery did not change its owner or credits.' });
            }
            notifyCheckoutForOrderTracker(correctUser.id, result.order.id);
            await updateWebhookLogEntry(row.id, {
                status: 'processed',
                bot: normalized.source,
                external_order_id: externalOrderId,
                error: '',
                user_email: correctUser.email || '',
                user_display: formatDiscordDisplayName(correctUser)
            });
            return res.json({
                success: true, recovered: !result.duplicate, correct_user_email: correctUser.email || '',
                charged_credits: result.duplicate ? 0 : result.credits_charged,
                message: result.duplicate
                    ? 'This checkout was already saved for the correct member. No additional credits were charged.'
                    : 'Checkout recovered for the matched member and queued for Order Tracker. No Discord message was replayed.'
            });
        }
        const matchingOrders = isPokemonCheckout
            ? (orderRows || []).filter((order) => normalizeProfileAccountType(order.site || '') === 'pokemoncenter')
            : orderRows || [];
        if (isPokemonCheckout && matchingOrders.length > 1) {
            return res.status(409).json({ error: 'More than one Pokémon Center order has this number. Resolve the duplicates before reassigning credits.' });
        }
        let serviceOrder = matchingOrders.find((order) => {
            const orderPayload = order.raw_payload || {};
            const orderNormalized = normalizeIncomingOrderPayload(orderPayload);
            return String(orderNormalized.account_email || '').trim().toLowerCase() === accountEmail;
        }) || matchingOrders[0] || null;
        if (!serviceOrder?.id) return res.status(404).json({ error: `No saved service order was found for ${externalOrderId}.` });

        const previousUser = await getUserById(serviceOrder.user_id);
        if (!previousUser?.id) return res.status(404).json({ error: 'The currently assigned user could not be loaded.' });

        if (String(previousUser.id) === String(correctUser.id)) {
            if (correctUser.target_raffle_checkout_link) {
                const metadata = {
                    ...(serviceOrder.metadata || {}),
                    target_raffle_checkout_link: correctUser.target_raffle_checkout_link,
                    raffle_account_rechecked_at: new Date().toISOString(),
                    raffle_account_rechecked_by: currentUser.id
                };
                const updateResult = await supabase.from('orders').update({ metadata }).eq('id', serviceOrder.id).select('*').single();
                if (updateResult.error) throw new Error(updateResult.error.message);
                serviceOrder = updateResult.data;
            }
            const trackerResult = await moveTrackedOrderToCorrectUser({ serviceOrder, fromUser: previousUser, toUser: correctUser, accountEmail });
            const raffleLinkConsumed = correctUser.target_raffle_checkout_link
                ? await consumeTargetRaffleCheckoutLinkForOrder(serviceOrder)
                : false;
            await updateWebhookLogEntry(row.id, {
                status: 'processed',
                error: '',
                user_email: correctUser.email || '',
                user_display: formatDiscordDisplayName(correctUser)
            }).catch(() => null);
            return res.json({
                success: true,
                changed: false,
                message: `This checkout is already assigned to ${correctUser.email || accountEmail}.`,
                correct_user_id: correctUser.id,
                correct_user_email: correctUser.email || '',
                tracked_order_moved: !!trackerResult.moved,
                tracked_order_action: trackerResult.action || 'none',
                tracked_order_created: !!trackerResult.created,
                refunded_credits: 0,
                charged_credits: 0,
                raffle_link_consumed: raffleLinkConsumed
            });
        }

        const credits = asWholeCredits(serviceOrder.credits_charged, 0);
        const reassignmentKey = `account-reassignment:${serviceOrder.id}:${previousUser.id}:${correctUser.id}`;

        // Ledger-level idempotency: if a previous attempt completed one side of the
        // transfer before an error, pressing the button again only performs the missing side.
        const { data: priorTx, error: priorTxError } = await supabase.from('credit_transactions')
            .select('id,user_id,amount_delta,reason,metadata')
            .eq('order_id', serviceOrder.id)
            .in('reason', ['webhook_account_reassignment_refund', 'webhook_account_reassignment_charge']);
        if (priorTxError && !/does not exist|schema cache|relation/i.test(String(priorTxError.message || ''))) throw new Error(priorTxError.message);
        const txRows = priorTx || [];
        const alreadyRefunded = txRows.some(tx => tx.reason === 'webhook_account_reassignment_refund' && String(tx.user_id) === String(previousUser.id) && String(tx.metadata?.reassignment_key || '') === reassignmentKey);
        const alreadyCharged = txRows.some(tx => tx.reason === 'webhook_account_reassignment_charge' && String(tx.user_id) === String(correctUser.id) && String(tx.metadata?.reassignment_key || '') === reassignmentKey);

        let refundedCredits = 0;
        let chargedCredits = 0;
        if (credits > 0 && !alreadyRefunded) {
            await adjustUserCredits({
                userId: previousUser.id,
                delta: credits,
                reason: 'webhook_account_reassignment_refund',
                note: `Refunded ${credits} credits because checkout ${externalOrderId} belongs to ${correctUser.email || accountEmail}`,
                metadata: { reassignment_key: reassignmentKey, webhook_log_id: row.id, correct_user_id: correctUser.id, account_email: accountEmail },
                createdBy: currentUser.id,
                orderId: serviceOrder.id
            });
            refundedCredits = credits;
        }
        if (credits > 0 && !alreadyCharged) {
            await adjustUserCredits({
                userId: correctUser.id,
                delta: -credits,
                reason: 'webhook_account_reassignment_charge',
                note: `Charged ${credits} credits after checkout ${externalOrderId} was reassigned from ${previousUser.email || previousUser.id}`,
                metadata: { reassignment_key: reassignmentKey, webhook_log_id: row.id, previous_user_id: previousUser.id, account_email: accountEmail },
                createdBy: currentUser.id,
                orderId: serviceOrder.id
            });
            chargedCredits = credits;
        }

        const updatedMetadata = {
            ...(serviceOrder.metadata || {}),
            matched_user_email: correctUser.email || accountEmail,
            checkout_account_email: accountEmail,
            account_reassigned_at: new Date().toISOString(),
            account_reassigned_by: currentUser.id,
            account_reassigned_from_user_id: previousUser.id,
            account_reassigned_from_email: previousUser.email || '',
            account_reassigned_to_user_id: correctUser.id,
            account_reassigned_to_email: correctUser.email || '',
            account_reassignment_key: reassignmentKey,
            ...(isPokemonCheckout ? {
                pokemon_checkout_profile_id: correctUser.pokemon_checkout_profile_id || null,
                pokemon_checkout_profile_email: correctUser.pokemon_checkout_profile_email || null
            } : {}),
            ...(correctUser.target_raffle_checkout_link ? {
                target_raffle_checkout_link: correctUser.target_raffle_checkout_link,
                raffle_account_rechecked_at: new Date().toISOString(),
                raffle_account_rechecked_by: currentUser.id
            } : {})
        };
        const updatedOrderResult = await supabase.from('orders').update({ user_id: correctUser.id, metadata: updatedMetadata }).eq('id', serviceOrder.id).select('*').single();
        if (updatedOrderResult.error) throw new Error(updatedOrderResult.error.message);
        serviceOrder = updatedOrderResult.data;

        const trackerResult = await moveTrackedOrderToCorrectUser({ serviceOrder, fromUser: previousUser, toUser: correctUser, accountEmail });
        const discordResults = await sendAccountReassignmentNotices({ serviceOrder, previousUser, correctUser, credits, accountEmail });
        const raffleLinkConsumed = correctUser.target_raffle_checkout_link
            ? await consumeTargetRaffleCheckoutLinkForOrder(serviceOrder)
            : false;

        await updateWebhookLogEntry(row.id, {
            status: 'processed_reassigned',
            error: `Account user corrected from ${previousUser.email || previousUser.id} to ${correctUser.email || accountEmail}`,
            user_email: correctUser.email || '',
            user_display: formatDiscordDisplayName(correctUser),
            discord_targets: discordResults
        }).catch(() => null);

        return res.json({
            success: true,
            changed: true,
            external_order_id: externalOrderId,
            account_email: accountEmail,
            previous_user_id: previousUser.id,
            previous_user_email: previousUser.email || '',
            correct_user_id: correctUser.id,
            correct_user_email: correctUser.email || '',
            refunded_credits: alreadyRefunded ? 0 : refundedCredits,
            charged_credits: alreadyCharged ? 0 : chargedCredits,
            refund_already_applied: alreadyRefunded,
            charge_already_applied: alreadyCharged,
            tracked_order_moved: !!trackerResult.moved,
            tracked_order_action: trackerResult.action || 'none',
            tracked_order_created: !!trackerResult.created,
            tracked_order_id: trackerResult.tracked_order_id || null,
            raffle_link_consumed: raffleLinkConsumed,
            discord_results: discordResults
        });
    } catch (err) {
        console.error('Webhook account user recheck failed:', err);
        return res.status(500).json({ error: err.message || String(err) });
    }
});

app.post('/admin/webhooks/logs/:id/recheck-credits', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can recheck credit charges.' });
        const rows = await getWebhookLogEntries(500);
        const row = rows.find((item) => String(item.id) === String(req.params.id));
        if (!row) return res.status(404).json({ error: 'Webhook log not found.' });
        if (!row.payload) return res.status(400).json({ error: 'This log does not have a raw payload to recheck.' });
        if (String(row.type || '') !== 'checkout') return res.status(400).json({ error: 'Only checkout webhook logs can be rechecked.' });
        const result = await recheckSuccessfulOrderCredits({ currentUser, webhookLogRow: row, resendDiscord: true });
        res.json(result);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message || String(err) });
    }
});



function chunkDiscordText(text, maxLength = 1800) {
    const raw = String(text || '').trim();
    if (!raw) return [];
    const chunks = [];
    let remaining = raw;
    while (remaining.length > maxLength) {
        let cut = remaining.lastIndexOf('\n', maxLength);
        if (cut < 400) cut = maxLength;
        chunks.push(remaining.slice(0, cut).trim());
        remaining = remaining.slice(cut).trim();
    }
    if (remaining) chunks.push(remaining);
    return chunks;
}

function normalizeAnnouncementConfig(raw) {
    const value = raw && typeof raw === 'object' ? raw : {};
    const pingMode = ['none', 'everyone', 'role'].includes(String(value.announcement_ping_mode || value.ping_mode || '').trim().toLowerCase())
        ? String(value.announcement_ping_mode || value.ping_mode || '').trim().toLowerCase()
        : 'none';
    return {
        webhook_url: String(value.announcement_webhook_url || value.webhook_url || '').trim(),
        ping_mode: pingMode,
        role_mention: String(value.announcement_role_mention || value.role_mention || '').trim()
    };
}

function getAnnouncementMentionText(routeConfig) {
    const config = normalizeAnnouncementConfig(routeConfig);
    if (config.ping_mode === 'everyone') return '@everyone';
    if (config.ping_mode === 'role' && config.role_mention) return config.role_mention;
    return '';
}

async function postAnnouncementDiscordWebhook(webhookUrl, content, embeds = null) {
    const trimmed = String(webhookUrl || '').trim();
    if (!trimmed) return { success: false, error: 'Webhook URL is missing' };
    const payload = { username: 'The Shore Shack Announcements' };
    if (content) payload.content = String(content).slice(0, 2000);
    if (Array.isArray(embeds) && embeds.length) payload.embeds = embeds.slice(0, 10);
    const response = await globalThis.fetch(trimmed, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    if (!response.ok) {
        const body = await response.text().catch(() => '');
        return { success: false, status: response.status, error: body || response.statusText };
    }
    return { success: true, status: response.status };
}

async function getAnnouncementRoutes() {
    const { data, error } = await supabase
        .from('app_settings')
        .select('key,value_json')
        .ilike('key', 'admin_webhook_settings:%');
    if (error) throw new Error(error.message);
    const seen = new Set();
    return (Array.isArray(data) ? data : [])
        .map((row) => {
            const cfg = normalizeAnnouncementConfig(row.value_json || {});
            return {
                key: row.key,
                webhook_url: cfg.webhook_url,
                ping_mode: cfg.ping_mode,
                role_mention: cfg.role_mention
            };
        })
        .filter((row) => {
            if (!row.webhook_url || seen.has(row.webhook_url)) return false;
            seen.add(row.webhook_url);
            return true;
        });
}

async function sendAnnouncementToAllWebhooks(message, embeds = null) {
    const routes = await getAnnouncementRoutes();
    const chunks = chunkDiscordText(message || '');
    const payloadChunks = chunks.length ? chunks : [''];
    let sent = 0;
    let failed = 0;
    const results = [];
    for (const route of routes) {
        let routeOk = true;
        const mentionText = getAnnouncementMentionText(route);
        for (let i = 0; i < payloadChunks.length; i += 1) {
            const chunkContent = i === 0 && mentionText ? `${mentionText}
${payloadChunks[i] || ''}`.trim() : payloadChunks[i];
            const result = await postAnnouncementDiscordWebhook(route.webhook_url, chunkContent, i === 0 ? embeds : null).catch((err) => ({ success: false, error: err.message || String(err) }));
            if (!result.success) routeOk = false;
            results.push({ user_id: route.user_id, webhook_type: route.webhook_type, success: !!result.success, error: result.error || '', status: result.status || null });
        }
        if (routeOk) sent += 1; else failed += 1;
    }
    return { sent, failed, target_count: routes.length, results };
}

function parseReleaseRecapRange(body = {}) {
    const from = new Date(body.from || '');
    const to = new Date(body.to || '');
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime())) {
        const error = new Error('Choose a valid recap start and end time.');
        error.status = 400;
        throw error;
    }
    if (from >= to) {
        const error = new Error('The recap end time must be after the start time.');
        error.status = 400;
        throw error;
    }
    const durationMs = to.getTime() - from.getTime();
    if (durationMs > 72 * 60 * 60 * 1000) {
        const error = new Error('A release recap can cover at most 72 hours.');
        error.status = 400;
        throw error;
    }
    if (to.getTime() > Date.now() + 5 * 60 * 1000) {
        const error = new Error('The recap end time cannot be in the future.');
        error.status = 400;
        throw error;
    }
    return { from: from.toISOString(), to: to.toISOString() };
}

function releaseRecapOrderRefs(order = {}) {
    const values = [
        order.external_order_id,
        order.metadata?.purchase_id,
        order.metadata?.order_number,
        order.raw_payload?.external_order_id,
        order.raw_payload?.purchase_id,
        order.raw_payload?.purchaseId,
        order.raw_payload?.order_id,
        order.raw_payload?.order_number
    ];
    return new Set(values.map(value => String(value || '').trim()).filter(Boolean));
}

function releaseRecapTrackedTotal(row = {}) {
    const direct = Number(row.total);
    if (Number.isFinite(direct) && direct > 0) return Math.round(direct * 100) / 100;
    const parts = [row.subtotal, row.tax, row.shipping].map(Number).filter(Number.isFinite);
    if (parts.length && parts.some(value => value > 0)) return Math.round(parts.reduce((sum, value) => sum + value, 0) * 100) / 100;
    return null;
}

async function loadReleaseRecapEvents(from, to) {
    const result = await fetchAllSupabaseRows(() => supabase.from('webhook_events')
        .select('id,site,product,product_name,sku,parsed_items,payload,created_at,status,type,webhook_type,error,error_message,external_order_id')
        .gte('created_at', from)
        .lte('created_at', to)
        .order('created_at', { ascending: true }), 1000);
    if (result.error) throw new Error(result.error.message);
    return (result.data || []).filter(checkoutEventIsSuccessful);
}

async function loadReleaseRecapCatalogRows() {
    const result = await fetchAllSupabaseRows(() => supabase.from('catalog_products')
        .select('site,sku,product_name,image_url,default_max_price')
        .order('created_at', { ascending: true }), 1000);
    if (result.error) throw new Error(result.error.message);
    return result.data || [];
}

function releaseRecapOrderMatchScore(event, normalizedEvent, order) {
    const eventTime = new Date(event.created_at || 0).getTime();
    const orderTime = new Date(order.created_at || 0).getTime();
    const timeDiff = Math.abs(eventTime - orderTime);
    if (!Number.isFinite(timeDiff) || timeDiff > 20 * 60 * 1000) return -1;
    const normalizedOrder = normalizeIncomingOrderPayload(order.raw_payload || {});
    let score = Math.max(0, 20 - Math.floor(timeDiff / 60000));
    if (normalizeProfileAccountType(order.site || normalizedOrder.site) === normalizeProfileAccountType(event.site || normalizedEvent.site)) score += 25;
    if (normalizedEvent.sku && normalizedOrder.sku && String(normalizedEvent.sku).trim().toLowerCase() === String(normalizedOrder.sku).trim().toLowerCase()) score += 35;
    if (normalizedEvent.account_email && normalizedOrder.account_email && normalizedEvent.account_email === normalizedOrder.account_email) score += 50;
    if (normalizeProductMatchText(normalizedEvent.product_name) && normalizeProductMatchText(normalizedEvent.product_name) === normalizeProductMatchText(order.product_name || normalizedOrder.product_name)) score += 20;
    return score;
}

async function loadReleaseRecapTrackedTotals(events, from, to) {
    if (!events.length) return new Map();
    const paddedFrom = new Date(new Date(from).getTime() - 60 * 60 * 1000).toISOString();
    const paddedTo = new Date(new Date(to).getTime() + 60 * 60 * 1000).toISOString();
    const orderResult = await fetchAllSupabaseRows(() => supabase.from('orders')
        .select('id,external_order_id,site,sku,product_name,raw_payload,metadata,created_at,status')
        .gte('created_at', paddedFrom)
        .lte('created_at', paddedTo)
        .order('created_at', { ascending: true }), 1000);
    if (orderResult.error) throw new Error(orderResult.error.message);
    const orders = (orderResult.data || []).filter(order => !readShikariTargetRaffleEntry(order.raw_payload));
    const ordersByRef = new Map();
    for (const order of orders) for (const ref of releaseRecapOrderRefs(order)) if (!ordersByRef.has(ref)) ordersByRef.set(ref, order);

    const orderByEventId = new Map();
    const claimedOrderIds = new Set();
    for (const event of events) {
        const normalizedEvent = normalizeIncomingOrderPayload(event.payload || {});
        const refs = [event.external_order_id, normalizedEvent.external_order_id, normalizedEvent.purchase_id, normalizedEvent.order_number]
            .map(value => String(value || '').trim()).filter(Boolean);
        let order = refs.map(ref => ordersByRef.get(ref)).find(candidate => candidate?.id && !claimedOrderIds.has(String(candidate.id))) || null;
        if (!order) {
            let best = null;
            let bestScore = -1;
            for (const candidate of orders) {
                if (!candidate?.id || claimedOrderIds.has(String(candidate.id))) continue;
                const score = releaseRecapOrderMatchScore(event, normalizedEvent, candidate);
                if (score > bestScore) { bestScore = score; best = candidate; }
            }
            if (bestScore >= 40) order = best;
        }
        if (order?.id) {
            orderByEventId.set(String(event.id), order);
            claimedOrderIds.add(String(order.id));
        }
    }

    const orderIds = [...new Set([...orderByEventId.values()].map(order => order.id).filter(Boolean))];
    if (!orderIds.length) return new Map();
    const trackedResult = await fetchAllSupabaseRowsInBatches(orderIds, batch => supabase.from('tracked_orders')
        .select('source_order_id,status,total,subtotal,tax,shipping,updated_at')
        .in('source_order_id', batch), { batchSize: 100, pageSize: 1000 });
    if (trackedResult.error) throw new Error(trackedResult.error.message);
    const trackedBySource = new Map();
    for (const row of trackedResult.data || []) {
        const key = String(row.source_order_id || '');
        const current = trackedBySource.get(key);
        if (!current || new Date(row.updated_at || 0) > new Date(current.updated_at || 0)) trackedBySource.set(key, row);
    }

    const totals = new Map();
    for (const [eventId, order] of orderByEventId.entries()) {
        const tracked = trackedBySource.get(String(order.id));
        if (!tracked) continue;
        totals.set(eventId, {
            total: releaseRecapTrackedTotal(tracked),
            status: String(tracked.status || '')
        });
    }
    return totals;
}

async function buildReleaseRecapData(range) {
    const [recordedEvents, catalogRows, routes, astral] = await Promise.all([
        loadReleaseRecapEvents(range.from, range.to),
        loadReleaseRecapCatalogRows(),
        getAnnouncementRoutes(),
        loadAstralCheckoutActivity(supabase, range)
    ]);
    const events = removeDuplicateAstralActivity([...recordedEvents, ...astral]);
    const trackedTotalsByEventId = await loadReleaseRecapTrackedTotals(events.filter(event => !isAstralActivity(event)), range.from, range.to);
    const summary = buildReleaseRecapSummary({
        events,
        catalogRows,
        trackedTotalsByEventId,
        from: range.from,
        to: range.to,
        timeZone: RECAP_TIME_ZONE
    });
    const rangeFingerprint = crypto.createHash('sha256').update(JSON.stringify({
        from: range.from,
        to: range.to,
        checkout_count: summary.checkout_count,
        bot_reported_checkout_count: summary.bot_reported_checkout_count,
        item_count: summary.item_count,
        total_spend: summary.total_spend,
        retailer_confirmed_spend: summary.retailer_confirmed_spend,
        catalog_estimated_spend: summary.catalog_estimated_spend,
        unresolved_checkout_count: summary.unresolved_checkout_count,
        products: summary.products.map(product => [product.site, product.sku, product.product, product.item_count])
    })).digest('hex').slice(0, 24);
    return { summary, range_fingerprint: rangeFingerprint, announcement_target_count: routes.length };
}

function releaseRecapEmbed(summary, animationUrl) {
    const money = value => Number(value || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
    return {
        title: 'The Shore Shack Release Recap',
        description: `${summary.checkout_count} checkouts • ${summary.item_count} items • ${summary.unique_product_count} unique products`,
        color: 0x4f46e5,
        fields: [
            { name: 'Total spend', value: money(summary.total_spend), inline: true },
            { name: 'Retailer-confirmed', value: `${money(summary.retailer_confirmed_spend)} • ${summary.retailer_confirmed_checkout_count} checkout${summary.retailer_confirmed_checkout_count === 1 ? '' : 's'}`, inline: true },
            { name: 'Catalog-estimated', value: `${money(summary.catalog_estimated_spend)} • ${summary.catalog_estimated_checkout_count} checkout${summary.catalog_estimated_checkout_count === 1 ? '' : 's'}`, inline: true },
            { name: 'Release window', value: summary.range_label || 'Selected release window', inline: false },
            ...(summary.bot_reported_checkout_count ? [{ name: 'Astral activity', value: `${summary.bot_reported_checkout_count} bot-reported checkout(s) counted; not included in spend.`, inline: false }] : []),
            ...(summary.unresolved_checkout_count ? [{ name: 'Still missing a total', value: `${summary.unresolved_checkout_count} checkout${summary.unresolved_checkout_count === 1 ? '' : 's'} could not yet be fully priced.`, inline: false }] : [])
        ],
        image: { url: animationUrl },
        footer: { text: 'Community totals only • no customer information' },
        timestamp: new Date().toISOString()
    };
}

function formatAnnouncementProductLine(product) {
    const sku = String(product.sku || '').trim();
    const name = String(product.product_name || product.name || product.title || '').trim();
    const site = String(product.site || product.store || '').trim();
    const priceRaw = product.default_max_price ?? product.price ?? '';
    const price = priceRaw === null || priceRaw === undefined || priceRaw === '' ? '' : ` - $${Number(priceRaw).toFixed(2)}`;
    return `${sku}${name ? ` - ${name}` : ''}${site ? ` (${site})` : ''}${price}`.trim();
}

async function getNewCatalogProductsSince(sinceIso) {
    const selectCols = 'sku,product_name,site,default_max_price,created_at,updated_at';
    let { data, error } = await supabase
        .from('catalog_products')
        .select(selectCols)
        .gte('created_at', sinceIso)
        .order('created_at', { ascending: false })
        .limit(200);
    if (error) {
        const fallback = await supabase
            .from('catalog_products')
            .select(selectCols)
            .gte('updated_at', sinceIso)
            .order('updated_at', { ascending: false })
            .limit(200);
        if (fallback.error) throw new Error(fallback.error.message);
        data = fallback.data || [];
    }
    return Array.isArray(data) ? data : [];
}

const ANNOUNCEMENT_CATALOG_TIMEZONE = 'America/New_York';
const ANNOUNCEMENT_CATALOG_SEND_HOUR = 15;
const ANNOUNCEMENT_CATALOG_SEND_MINUTE = 0;
const ANNOUNCEMENT_CATALOG_SCHEDULER_INTERVAL_MS = 60 * 1000;

function getDatePartsInTimeZone(date = new Date(), timeZone = ANNOUNCEMENT_CATALOG_TIMEZONE) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).formatToParts(date).reduce((acc, part) => {
        if (part.type !== 'literal') acc[part.type] = part.value;
        return acc;
    }, {});

    return {
        year: Number(parts.year),
        month: Number(parts.month),
        day: Number(parts.day),
        hour: Number(parts.hour),
        minute: Number(parts.minute),
        dateKey: `${parts.year}-${parts.month}-${parts.day}`
    };
}

async function sendDailyCatalogAnnouncement({ force = false } = {}) {
    const now = new Date();
    const easternNow = getDatePartsInTimeZone(now);
    const settings = await getAppSetting('announcement_catalog_update', {});
    if (!force && settings?.last_checked_date === easternNow.dateKey) {
        return { skipped: true, reason: 'already_checked_today', sent: 0, failed: 0, product_count: 0 };
    }

    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const products = await getNewCatalogProductsSince(since);
    const lines = products.map(formatAnnouncementProductLine).filter(Boolean);

    // Do not post daily "no new products" messages. Announcements should only fire
    // when there are actual catalog additions in the last 24 hours.
    if (!lines.length) {
        await setAppSetting('announcement_catalog_update', {
            ...(settings || {}),
            last_checked_at: now.toISOString(),
            last_checked_date: easternNow.dateKey,
            last_checked_timezone: ANNOUNCEMENT_CATALOG_TIMEZONE,
            last_product_count: 0
        });
        return { skipped: true, reason: 'no_new_products', sent: 0, failed: 0, product_count: 0 };
    }

    const bySite = new Map();
    for (const product of products) {
        const site = String(product.site || product.store || 'Other').trim() || 'Other';
        const line = formatAnnouncementProductLine(product);
        if (!line) continue;
        if (!bySite.has(site)) bySite.set(site, []);
        bySite.get(site).push(line);
    }
    const groupedLines = [...bySite.entries()]
        .map(([site, siteLines]) => `**${site} (${siteLines.length})**\n${siteLines.join('\n')}`)
        .join('\n\n');
    const message = `**The Shore Shack Catalog Update**\n${lines.length} new product${lines.length === 1 ? '' : 's'} added in the last 24 hours.\n\n${groupedLines}`;
    const result = await sendAnnouncementToAllWebhooks(message);
    await setAppSetting('announcement_catalog_update', {
        ...(settings || {}),
        last_checked_at: now.toISOString(),
        last_checked_date: easternNow.dateKey,
        last_sent_at: now.toISOString(),
        last_sent_date: easternNow.dateKey,
        last_sent_timezone: ANNOUNCEMENT_CATALOG_TIMEZONE,
        last_product_count: lines.length
    });
    return { ...result, product_count: lines.length };
}

function shouldRunAnnouncementCatalogUpdate(date = new Date()) {
    const easternNow = getDatePartsInTimeZone(date);
    return easternNow.hour === ANNOUNCEMENT_CATALOG_SEND_HOUR && easternNow.minute === ANNOUNCEMENT_CATALOG_SEND_MINUTE;
}

function startAnnouncementCatalogScheduler() {
    console.log(`Announcement catalog scheduler enabled: daily at 3:00 PM ${ANNOUNCEMENT_CATALOG_TIMEZONE} / 12:00 PM Pacific.`);
    setInterval(() => {
        if (shouldRunAnnouncementCatalogUpdate(new Date())) {
            sendDailyCatalogAnnouncement().catch((err) => console.error('Daily announcement catalog update failed:', err));
        }
    }, ANNOUNCEMENT_CATALOG_SCHEDULER_INTERVAL_MS);
}

app.get('/admin/announcements/settings', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const adminSettings = await getAdminWebhookSettings(currentUser.id).catch(() => ({}));

        res.json({
            announcement_webhook_url: String(adminSettings?.announcement_webhook_url || ''),
            announcement_ping_mode: normalizeAnnouncementConfig(adminSettings).ping_mode,
            announcement_role_mention: normalizeAnnouncementConfig(adminSettings).role_mention,
            is_super_admin: currentUser.role === 'super_admin'
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/admin/announcements/settings', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const announcementWebhookUrl = String(req.body?.announcement_webhook_url || '').trim();
        const announcementPingMode = ['none', 'everyone', 'role'].includes(String(req.body?.announcement_ping_mode || '').trim().toLowerCase())
            ? String(req.body?.announcement_ping_mode || '').trim().toLowerCase()
            : 'none';
        const announcementRoleMention = String(req.body?.announcement_role_mention || '').trim();
        const existing = await getAdminWebhookSettings(currentUser.id).catch(() => ({}));
        await setAdminWebhookSettings(currentUser.id, {
            ...(existing || {}),
            announcement_webhook_url: announcementWebhookUrl,
            announcement_ping_mode: announcementPingMode,
            announcement_role_mention: announcementRoleMention
        });
        res.json({ success: true, announcement_webhook_url: announcementWebhookUrl, announcement_ping_mode: announcementPingMode, announcement_role_mention: announcementRoleMention });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/admin/announcements/release-recap/preview', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can preview release recaps.' });
        const range = parseReleaseRecapRange(req.body || {});
        const data = await buildReleaseRecapData(range);
        res.json({ success: true, ...data });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
});

app.get('/admin/announcements/release-recap/latest', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can view release recaps.' });
        const recap = await getAppSetting('announcement_release_recap_last', null);
        res.json({ success: true, recap });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/admin/announcements/release-recap/download', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can download release recap animations.' });
        const range = parseReleaseRecapRange(req.body || {});
        const data = await buildReleaseRecapData(range);
        const { summary } = data;
        if (!summary.checkout_count || !summary.products.length) {
            return res.status(400).json({ error: 'No successful checkout products were found in that release window.' });
        }

        const animation = await buildReleaseRecapGif(summary);
        const datePart = new Date(range.from).toISOString().slice(0, 10);
        res.setHeader('Content-Type', 'image/gif');
        res.setHeader('Content-Disposition', `attachment; filename="shore-shack-release-recap-${datePart}.gif"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.send(animation);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
});

app.post('/admin/announcements/release-recap/send', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can send release recaps.' });
        const range = parseReleaseRecapRange(req.body || {});
        const data = await buildReleaseRecapData(range);
        const { summary } = data;
        if (!summary.checkout_count || !summary.products.length) {
            return res.status(400).json({ error: 'No successful checkout products were found in that release window.' });
        }

        const previous = await getAppSetting('announcement_release_recap_last', null).catch(() => null);
        if (previous?.range_fingerprint === data.range_fingerprint && previous?.animation_url) {
            return res.json({ success: true, already_sent: true, recap: previous });
        }

        const animation = await buildReleaseRecapGif(summary);
        const recapId = crypto.randomBytes(16).toString('hex');
        const datePart = new Date(range.from).toISOString().slice(0, 10);
        const bucket = String(process.env.COMMUNITY_SUCCESS_BUCKET || 'community-success').trim();
        const storagePath = `release-recaps/${datePart}-${recapId}.gif`;
        const upload = await supabase.storage.from(bucket).upload(storagePath, animation, {
            contentType: 'image/gif',
            cacheControl: '31536000',
            upsert: false
        });
        if (upload.error) throw new Error(`Could not save the recap animation: ${upload.error.message}`);
        const publicData = supabase.storage.from(bucket).getPublicUrl(storagePath);
        const animationUrl = String(publicData?.data?.publicUrl || '').trim();
        if (!animationUrl) throw new Error('The recap animation was saved, but no public link was returned.');

        const webhookCaption = buildReleaseRecapCaption(summary);
        const shareText = buildReleaseRecapCaption(summary, animationUrl);
        const delivery = await sendAnnouncementToAllWebhooks(webhookCaption, [releaseRecapEmbed(summary, animationUrl)]);
        const recap = {
            id: recapId,
            range_fingerprint: data.range_fingerprint,
            from: range.from,
            to: range.to,
            summary,
            animation_url: animationUrl,
            storage_path: storagePath,
            share_text: shareText,
            sent_at: new Date().toISOString(),
            sent: delivery.sent,
            failed: delivery.failed,
            target_count: delivery.target_count
        };
        await Promise.all([
            setAppSetting('announcement_release_recap_last', recap),
            setAppSetting(`announcement_release_recap:${recapId}`, recap)
        ]);
        res.json({ success: true, already_sent: false, recap });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
});

app.post('/admin/announcements/send', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can send announcements.' });
        const message = String(req.body?.message || '').trim();
        if (!message) return res.status(400).json({ error: 'Announcement message is required.' });
        const result = await sendAnnouncementToAllWebhooks(message);
        res.json({ success: true, ...result });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/admin/announcements/catalog-update/send', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can send catalog announcements.' });
        const result = await sendDailyCatalogAnnouncement({ force: true });
        res.json({ success: true, ...result });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/admin/webhooks/incoming/create', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') {
            return res.status(403).json({ error: 'Only super admin can create the shared website webhook.' });
        }

        const webhook = await createInboundWebhook(req, currentUser.id);
        res.json({ success: true, inbound_webhook_url: webhook.url });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/admin/webhooks/settings', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);

        const adminDiscordWebhookUrl = String(req.body?.admin_discord_webhook_url || '').trim();
        const adminErrorDiscordWebhookUrl = String(req.body?.admin_error_discord_webhook_url || '').trim();
        const adminBrandLabel = String(req.body?.admin_brand_label || '').trim();

        if (currentUser.role !== 'super_admin') {
            const effectiveAdminUserId = await getEffectiveAdminSettingsUserId(currentUser.id);
            const currentAdminSettings = await getAdminWebhookSettings(effectiveAdminUserId).catch(() => ({}));
            await setAdminWebhookSettings(effectiveAdminUserId, {
                ...(currentAdminSettings || {}),
                discord_webhook_url: adminDiscordWebhookUrl,
                checkout_error_webhook_url: adminErrorDiscordWebhookUrl,
                brand_label: adminBrandLabel,
                monitor_groups: req.body?.admin_monitor_groups || {}
            });
            await upsertDiscordWebhookRoute({ scope: 'admin', userId: effectiveAdminUserId, webhookType: 'checkout_success', category: 'all', webhookUrl: adminDiscordWebhookUrl, isActive: !!adminDiscordWebhookUrl });
            await upsertDiscordWebhookRoute({ scope: 'admin', userId: effectiveAdminUserId, webhookType: 'checkout_error', category: 'all', webhookUrl: adminErrorDiscordWebhookUrl, isActive: !!adminErrorDiscordWebhookUrl });
            for (const category of ['pokemon','onepiece','sports','othertcg','lowkey']) {
                const cfg = normalizeMonitorGroupConfig(req.body?.admin_monitor_groups?.[category]);
                await upsertDiscordWebhookRoute({ scope: 'admin', userId: effectiveAdminUserId, webhookType: 'monitor', category, webhookUrl: cfg.webhook_url, pingMode: cfg.ping_mode, roleMention: cfg.role_mention, isActive: !!cfg.webhook_url });
            }
        }

        const response = {
            success: true,
            admin_discord_webhook_url: currentUser.role === 'super_admin' ? '' : adminDiscordWebhookUrl,
            admin_error_discord_webhook_url: currentUser.role === 'super_admin' ? '' : adminErrorDiscordWebhookUrl,
            admin_brand_label: currentUser.role === 'super_admin' ? '' : adminBrandLabel
        };

        if (currentUser.role === 'super_admin') {
            const discordWebhookUrl = String(req.body?.discord_webhook_url || '').trim();
            const superAdminPublicCheckoutWebhookUrl = String(req.body?.super_admin_public_checkout_webhook_url || '').trim();
            const checkoutErrorWebhookUrl = String(req.body?.checkout_error_webhook_url || '').trim();
            const currentGlobal = await getAppSetting('webhook_settings', {});
            const monitorDedupeWindowSeconds = Math.max(0, Math.min(600, Number(req.body?.monitor_dedupe_window_seconds ?? currentGlobal.monitor_dedupe_window_seconds ?? 90) || 90));
            const queuePassReservedCount = Math.max(0, Math.min(100, Number(req.body?.queue_pass_reserved_count ?? currentGlobal.queue_pass_reserved_count ?? 2) || 0));
            await setAppSetting('webhook_settings', {
                ...currentGlobal,
                discord_webhook_url: discordWebhookUrl,
                super_admin_public_checkout_webhook_url: superAdminPublicCheckoutWebhookUrl,
                checkout_error_webhook_url: checkoutErrorWebhookUrl,
                monitor_groups: req.body?.monitor_groups || currentGlobal.monitor_groups || {},
                monitor_dedupe_window_seconds: monitorDedupeWindowSeconds,
                queue_pass_reserved_count: queuePassReservedCount
            });
            await upsertDiscordWebhookRoute({ scope: 'super_admin', webhookType: 'checkout_success', category: 'all', webhookUrl: discordWebhookUrl, isActive: !!discordWebhookUrl });
            await upsertDiscordWebhookRoute({ scope: 'super_admin_public', webhookType: 'checkout_success', category: 'all', webhookUrl: superAdminPublicCheckoutWebhookUrl, isActive: !!superAdminPublicCheckoutWebhookUrl });
            await upsertDiscordWebhookRoute({ scope: 'super_admin', webhookType: 'checkout_error', category: 'all', webhookUrl: checkoutErrorWebhookUrl, isActive: !!checkoutErrorWebhookUrl });
            for (const category of ['pokemon','onepiece','sports','othertcg','lowkey']) {
                const cfg = normalizeMonitorGroupConfig(req.body?.monitor_groups?.[category]);
                await upsertDiscordWebhookRoute({ scope: 'super_admin', webhookType: 'monitor', category, webhookUrl: cfg.webhook_url, pingMode: cfg.ping_mode, roleMention: cfg.role_mention, isActive: !!cfg.webhook_url });
            }
            response.discord_webhook_url = discordWebhookUrl;
            response.super_admin_public_checkout_webhook_url = superAdminPublicCheckoutWebhookUrl;
            response.checkout_error_webhook_url = checkoutErrorWebhookUrl;
            response.monitor_groups = req.body?.monitor_groups || {};
            response.monitor_dedupe_window_seconds = monitorDedupeWindowSeconds;
            response.queue_pass_reserved_count = queuePassReservedCount;
        }

        res.json(response);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/admin/webhooks/monitor/create', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can create the shared monitor webhook.' });
        const webhook = await createMonitorWebhook(req, currentUser.id);
        res.json({ success: true, monitor_webhook_url: webhook.url });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/* ================= AUTH ROUTES ================= */

app.get('/auth/discord/start', async (req, res) => {
    try {
        const clientId = process.env.DISCORD_CLIENT_ID;
        if (!clientId) return res.status(500).send('Discord OAuth is not configured. Missing DISCORD_CLIENT_ID.');
        const mode = ['login', 'signup', 'connect'].includes(String(req.query.mode || 'login')) ? String(req.query.mode || 'login') : 'login';
        const inviteCode = String(req.query.invite_code || '').trim();
        let userId = null;
        if (mode === 'connect') {
            const rawToken = String(req.query.token || '').trim();
            if (!rawToken) return res.status(401).send('Missing session token.');
            const decoded = jwt.verify(rawToken, process.env.JWT_SECRET);
            userId = decoded.user_id;
        }
        const state = signDiscordOAuthState({ mode, invite_code: inviteCode, user_id: userId });
        const authUrl = new URL('https://discord.com/oauth2/authorize');
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', getDiscordRedirectUri(req));
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('scope', 'identify email');
        authUrl.searchParams.set('state', state);
        return res.redirect(authUrl.toString());
    } catch (err) {
        return res.status(500).send(err.message || 'Could not start Discord login.');
    }
});

app.get('/auth/discord/callback', async (req, res) => {
    const frontendBase = getFrontendBaseUrl(req);
    try {
        const code = String(req.query.code || '').trim();
        const state = verifyDiscordOAuthState(req.query.state || '');
        if (!code) throw new Error('Discord did not return an authorization code.');
        const discordUser = await fetchDiscordOAuthUser({ code, redirectUri: getDiscordRedirectUri(req) });

        if (state.mode === 'connect') {
            await upsertDiscordIdentityForUser(state.user_id, discordUser);
            await notifyDiscordConnected(state.user_id, discordUser).catch(() => null);
            return res.redirect(`${frontendBase}/dashboard.html?discord_connected=1`);
        }

        let user = null;
        const { data: discordMatches, error: discordMatchError } = await supabase
            .from('users')
            .select('*')
            .eq('discord_user_id', discordUser.discord_user_id)
            .limit(1);
        if (discordMatchError && !String(discordMatchError.message || '').includes('column')) throw new Error(discordMatchError.message);
        if (discordMatches?.length) user = discordMatches[0];

        if (!user && discordUser.discord_email) {
            const { data: emailUser } = await supabase
                .from('users')
                .select('*')
                .ilike('email', discordUser.discord_email)
                .maybeSingle();
            if (emailUser) user = emailUser;
        }

        if (!user && state.mode === 'signup') {
            const inviteCode = String(state.invite_code || '').trim();
            if (!inviteCode) throw new Error('Invite code is required for Discord signup.');
            const { data: invite, error: inviteError } = await supabase
                .from('invite_codes')
                .select('*')
                .eq('code', inviteCode)
                .eq('used', false)
                .eq('canceled', false)
                .single();
            if (inviteError || !invite) throw new Error('Invalid invite code');
            const inviteRole = invite.invite_role || 'user';
            const email = discordUser.discord_email || `${discordUser.discord_user_id}@discord.local`;
            const hash = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10);
            const { data: createdUser, error: createError } = await supabase
                .from('users')
                .insert({
                    email,
                    password_hash: hash,
                    role: inviteRole,
                    revoked: false,
                    owner_admin_id: inviteRole === 'user' ? invite.created_by_admin_id || null : null,
                    discord_user_id: discordUser.discord_user_id,
                    discord_username: discordUser.discord_username || null,
                    discord_display_name: discordUser.discord_display_name || null,
                    discord_avatar: discordUser.discord_avatar || null,
                    discord_email: discordUser.discord_email || null,
                    discord_connected_at: new Date().toISOString()
                })
                .select()
                .single();
            if (createError) throw new Error(createError.message);
            await supabase.from('invite_codes').update({ used: true, used_by: createdUser.id }).eq('id', invite.id);
            await ensureUserCreditBalance(createdUser.id).catch(() => null);
            user = createdUser;
        }

        if (!user) {
            throw new Error('No account is linked to this Discord user yet. Sign up with an invite code or log in by email and connect Discord from Discord Settings.');
        }

        if (user.revoked) throw new Error('This account has been revoked');
        const wasAlreadyConnected = !!normalizeDiscordUserId(user.discord_user_id || '');
        await upsertDiscordIdentityForUser(user.id, discordUser);
        if (!wasAlreadyConnected) await notifyDiscordConnected(user.id, discordUser).catch(() => null);
        const token = createAuthToken(user);
        return res.redirect(`${frontendBase}/dashboard.html?token=${encodeURIComponent(token)}&discord_login=1`);
    } catch (err) {
        return res.redirect(`${frontendBase}/login.html?error=${encodeURIComponent(err.message || 'Discord login failed')}`);
    }
});

app.post('/auth/discord/disconnect', auth, async (req, res) => {
    try {
        await supabase.from('users').update({
            discord_user_id: null,
            discord_username: null,
            discord_display_name: null,
            discord_avatar: null,
            discord_email: null,
            discord_connected_at: null
        }).eq('id', req.user_id);
        const settings = await getUserSettings(req.user_id).catch(() => ({}));
        delete settings.discord_user_id;
        delete settings.discord_username;
        delete settings.discord_display_name;
        delete settings.discord_avatar;
        delete settings.discord_email;
        delete settings.discord_connected_at;
        await setUserSettings(req.user_id, settings);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/auth/signup", async (req, res) => {
    const { email, password, invite_code } = req.body;

    const { data: invite, error: inviteError } = await supabase
        .from("invite_codes")
        .select("*")
        .eq("code", invite_code)
        .eq("used", false)
        .eq("canceled", false)
        .single();

    if (inviteError || !invite) {
        return res.status(400).json({ error: "Invalid invite code" });
    }

    const hash = await bcrypt.hash(password, 10);
    const inviteRole = invite.invite_role || "user";

    const insertPayload = {
        email,
        password_hash: hash,
        role: inviteRole,
        revoked: false,
        owner_admin_id: inviteRole === "user" ? invite.created_by_admin_id || null : null
    };

    const { data: user, error } = await supabase
        .from("users")
        .insert(insertPayload)
        .select()
        .single();

    if (error) {
        return res.status(400).json({ error: error.message });
    }

    await supabase
        .from("invite_codes")
        .update({
            used: true,
            used_by: user.id
        })
        .eq("id", invite.id);

    try {
        await sendEmail({
            to: user.email,
            subject: "Welcome to The Shore Shack TCG",
            text: "Thanks for signing up for The Shore Shack TCG. You can now log in and configure your profiles and product selections.",
            html: "<h2>Welcome to The Shore Shack TCG</h2><p>Thanks for signing up. You can now log in and configure your profiles and product selections.</p>"
        });
    } catch (mailErr) {
        console.error("Welcome email failed:", mailErr.message);
    }

    try {
        await ensureUserCreditBalance(user.id);
    } catch (creditErr) {
        console.error("Credit balance init failed:", creditErr.message);
    }

    res.json({ success: true });
});

app.post("/auth/login", async (req, res) => {
    const { email, password } = req.body;

    const { data: user } = await supabase
        .from("users")
        .select("*")
        .ilike("email", String(email || "").trim())
        .single();

    if (!user) {
        return res.status(401).json({ error: "Wrong password" });
    }

    if (user.revoked) {
        return res.status(403).json({ error: "This account has been revoked" });
    }

    const valid = await bcrypt.compare(password, user.password_hash);

    if (!valid) {
        return res.status(401).json({ error: "Wrong password" });
    }

    const token = createAuthToken(user);

    const creditBalance = await getUserCreditBalance(user.id);

    res.json({
        token,
        user: {
            id: user.id,
            email: user.email,
            role: user.role,
            owner_admin_id: user.owner_admin_id || null,
            revoked: !!user.revoked,
            credits_balance: creditBalance,
            discord_user_id: normalizeDiscordUserId(user.discord_user_id || (await getUserSettings(user.id))?.discord_user_id || ''),
            discord_username: user.discord_username || '',
            discord_display_name: user.discord_display_name || '',
            discord_avatar: user.discord_avatar || ''
        }
    });
});

app.get("/auth/me", auth, async (req, res) => {
    try {
        const user = req.currentUser || await getCurrentUser(req);

        const creditBalance = await getUserCreditBalance(user.id);

        res.json({
            user: {
                id: user.id,
                email: user.email,
                role: user.role,
                owner_admin_id: user.owner_admin_id || null,
                revoked: !!user.revoked,
                credits_balance: creditBalance,
                discord_user_id: normalizeDiscordUserId(user.discord_user_id || (await getUserSettings(user.id))?.discord_user_id || ''),
            discord_username: user.discord_username || '',
            discord_display_name: user.discord_display_name || '',
            discord_avatar: user.discord_avatar || ''
            }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/user/settings", auth, async (req, res) => {
    try {
        const settings = await getUserSettings(req.user_id);
        const user = req.currentUser || await getCurrentUser(req);
        res.json({
            discord_user_id: normalizeDiscordUserId(user.discord_user_id || settings?.discord_user_id || ''),
            discord_username: user.discord_username || settings?.discord_username || '',
            discord_display_name: user.discord_display_name || settings?.discord_display_name || '',
            discord_avatar: user.discord_avatar || settings?.discord_avatar || '',
            discord_connected: !!(user.discord_user_id || settings?.discord_user_id)
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/user/settings", auth, async (req, res) => {
    try {
        const discordUserId = normalizeDiscordUserId(req.body?.discord_user_id || '');
        const existingSettings = await getUserSettings(req.user_id).catch(() => ({}));
        const updated = await setUserSettings(req.user_id, { ...existingSettings, discord_user_id: discordUserId });
        await supabase.from('users').update({ discord_user_id: discordUserId || null }).eq('id', req.user_id);
        if (discordUserId) await notifyDiscordConnected(req.user_id, { discord_user_id: discordUserId }).catch(() => null);
        res.json({
            success: true,
            discord_user_id: normalizeDiscordUserId(updated?.discord_user_id || discordUserId)
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/user/activity", auth, async (req, res) => {
    try {
        const currentUser = req.currentUser || await getCurrentUser(req);
        const [balanceRow, txRows, orderRows] = await Promise.all([
            ensureUserCreditBalance(currentUser.id),
            (async () => {
                const { data, error } = await maybeMany("credit_transactions", (qb) =>
                    qb.select("*").eq("user_id", currentUser.id).order("created_at", { ascending: false }).limit(250)
                );
                if (error) throw new Error(error.message);
                return data || [];
            })(),
            (async () => {
                const { data, error } = await maybeMany("orders", (qb) =>
                    qb.select("*").eq("user_id", currentUser.id).order("created_at", { ascending: false }).limit(250)
                );
                if (error) throw new Error(error.message);
                return data || [];
            })()
        ]);

        const decoratedOrders = await decorateOrderHistoryRows(orderRows);
        const balance = asSignedCredits(balanceRow.balance, 0);
        await reconcileCreditStoreLifecycle(currentUser.id, balance, txRows);
        const creditLimitExempt = isCreditLimitExemptRole(currentUser.role);

        res.json({
            user: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
            balance,
            lifetime_credits_granted: asWholeCredits(balanceRow.lifetime_credits_granted, 0),
            lifetime_credits_spent: asWholeCredits(balanceRow.lifetime_credits_spent, 0),
            needs_removal: shouldAutoPauseStoresForRole(balance, currentUser.role),
            can_reactivate: canRoleActivateStore(balance, currentUser.role),
            is_negative_allowance: balance < 0 && !creditLimitExempt && !shouldAutoPauseStores(balance),
            credits_needed_for_reactivation: creditsNeededForRoleReactivation(balance, currentUser.role),
            credit_limit_exempt: creditLimitExempt,
            transactions: txRows,
            orders: decoratedOrders
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/auth/forgot-password", async (req, res) => {
    try {
        const email = String(req.body?.email || "").trim().toLowerCase();
        if (!email) return res.status(400).json({ error: "Email is required" });

        const { data: user, error } = await supabase
            .from("users")
            .select("id, email")
            .ilike("email", email)
            .maybeSingle();

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        const successMessage = { message: "If this email exists, a reset link has been sent." };
        if (!user) return res.json(successMessage);

        const resetToken = jwt.sign(
            { user_id: user.id, purpose: "password_reset" },
            process.env.JWT_SECRET,
            { expiresIn: "1h" }
        );

        // Keep password-reset tokens distinct from OAuth/login tokens. The frontend still accepts
        // the legacy `token` name so reset emails already sent before this deployment continue to work.
        const resetUrl = buildAppUrl("/reset-password.html?reset_token=" + encodeURIComponent(resetToken));

        try {
            await sendEmail({
                to: user.email,
                subject: "The Shore Shack Password Reset",
                text: "Use this link to reset your password: " + resetUrl,
                html: `<h2>The Shore Shack Password Reset</h2><p>Use the link below to reset your password.</p><p><a href="${resetUrl}">Reset Password</a></p><p>If the button does not work, copy and paste this link into your browser:</p><p>${resetUrl}</p>`
            });
        } catch (mailErr) {
            console.error("Reset email failed:", mailErr.message);
            return res.status(500).json({ error: "Email failed" });
        }

        res.json(successMessage);
    } catch (err) {
        console.error("Forgot password crash:", err.message);
        res.status(500).json({ error: err.message });
    }
});

app.post("/auth/reset-password", async (req, res) => {
    try {
        const { token, newPassword } = req.body;
        if (!token || !newPassword) {
            return res.status(400).json({ error: "Token and new password are required" });
        }

        let decoded;
        try {
            decoded = jwt.verify(token, process.env.JWT_SECRET);
        } catch {
            return res.status(400).json({ error: "Invalid or expired reset token" });
        }

        if (decoded?.purpose !== "password_reset" || !decoded?.user_id) {
            return res.status(400).json({ error: "Invalid reset token" });
        }

        const hash = await bcrypt.hash(newPassword, 10);

        const { error } = await supabase
            .from("users")
            .update({ password_hash: hash })
            .eq("id", decoded.user_id);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


/* ================= CHANGE PASSWORD ================= */

app.post("/change-password", auth, async (req, res) => {
    try {
        const { oldPassword, newPassword } = req.body;
        const user = await ensureUserNotRevoked(req.user_id);

        const valid = await bcrypt.compare(oldPassword, user.password_hash);
        if (!valid) {
            return res.status(400).json({ error: "Wrong password" });
        }

        const hash = await bcrypt.hash(newPassword, 10);

        await supabase
            .from("users")
            .update({ password_hash: hash })
            .eq("id", req.user_id);

        res.json({ success: true });
    } catch (err) {
        const status = err.message === "This account has been revoked" ? 403 : 500;
        res.status(status).json({ error: err.message });
    }
});

/* ================= USER PROFILES ================= */


function normalizeImportedProfilePayload(entry = {}, accountType = "walmart") {
    const shipping = entry.shipping || {};
    const billing = entry.billing || {};
    const payment = entry.payment || {};
    const digitsOnly = (value) => String(value || "").replace(/\D/g, "");
    const valueFrom = (...values) => values.map((value) => String(value || "").trim()).find(Boolean) || "";
    const normalizeYear = (value) => {
        const raw = digitsOnly(value);
        if (!raw) return "";
        if (raw.length === 2) return `20${raw}`;
        return raw.slice(-4);
    };

    // Refract exports use: name, shipping.address1/province/postalCode, payment.num/month/year/cvv.
    // Stellar exports use: profileName, shipping.address/state/zipcode, payment.cardNumber/cardMonth/cardYear/cardCvv.
    const email = valueFrom(entry.email, shipping.email, billing.email).toLowerCase();
    const phone = digitsOnly(valueFrom(entry.phone, entry.phone_num, shipping.phone, billing.phone));
    const card = digitsOnly(valueFrom(payment.num, payment.card_number, payment.cardNumber, entry.cc_number));

    return {
        profile_name: valueFrom(entry.name, entry.profileName, entry.profile_name, email, "Imported Profile"),
        account_type: normalizeProfileAccountType(accountType || entry.account_type || entry.store || 'walmart'),
        first_name: valueFrom(entry.first_name, shipping.firstName, shipping.first_name, entry.billing_first_name, billing.firstName, billing.first_name),
        last_name: valueFrom(entry.last_name, shipping.lastName, shipping.last_name, entry.billing_last_name, billing.lastName, billing.last_name),
        email,
        phone: phone.slice(-10),
        address1: valueFrom(entry.shipping_street, shipping.address1, shipping.address_1, shipping.address, entry.billing_street, billing.address1, billing.address_1, billing.address),
        address2: valueFrom(entry.shipping_street_2, shipping.address2, shipping.address_2, entry.billing_street_2, billing.address2, billing.address_2),
        city: valueFrom(entry.shipping_city, shipping.city, entry.billing_city, billing.city),
        state: valueFrom(entry.shipping_state, shipping.province, shipping.state, entry.billing_state, billing.province, billing.state),
        zip: valueFrom(entry.shipping_zip_code, shipping.postalCode, shipping.zip, shipping.zipcode, entry.billing_zip_code, billing.postalCode, billing.zip, billing.zipcode),
        country: valueFrom(entry.shipping_country, shipping.country, entry.billing_country, billing.country, "US"),
        billing_first_name: valueFrom(entry.billing_first_name, billing.firstName, billing.first_name),
        billing_last_name: valueFrom(entry.billing_last_name, billing.lastName, billing.last_name),
        billing_address1: valueFrom(entry.billing_street, billing.address1, billing.address_1, billing.address),
        billing_address2: valueFrom(entry.billing_street_2, billing.address2, billing.address_2),
        billing_city: valueFrom(entry.billing_city, billing.city),
        billing_state: valueFrom(entry.billing_state, billing.province, billing.state),
        billing_zip: valueFrom(entry.billing_zip_code, billing.postalCode, billing.zip, billing.zipcode),
        billing_country: valueFrom(entry.billing_country, billing.country),
        billing_phone: digitsOnly(valueFrom(entry.billing_phone, billing.phone)).slice(-10),
        card,
        exp_month: valueFrom(entry.cc_exp_month, payment.month, payment.exp_month, payment.cardMonth).padStart(2, '0').slice(-2),
        exp_year: normalizeYear(valueFrom(entry.cc_exp_year, payment.year, payment.exp_year, payment.cardYear)),
        cvv: digitsOnly(valueFrom(entry.cc_cvv, payment.cvv, payment.cardCvv, payment.card_cvv)),
        card_name: valueFrom(entry.card_name, payment.name, payment.cardName, `${valueFrom(entry.billing_first_name, billing.firstName, entry.first_name, shipping.firstName)} ${valueFrom(entry.billing_last_name, billing.lastName, entry.last_name, shipping.lastName)}`),
        account_login_email: email,
        account_login_password: valueFrom(entry.password, entry.account_password, entry.login_password),
        gmail_app_password: valueFrom(entry.gmail_app_password, entry.app_password, entry.imap_password),
        amazon_2fa_secret: valueFrom(entry.amazon_2fa_secret, entry.two_fa_secret, entry.totp_secret),
        imported_profile_id: String(entry.id || "").trim()
    };
}


const PROFILE_ACCOUNT_TYPES = new Set(["general", "walmart", "target", "samsclub", "costco", "amazon", "bandai", "crunchyroll", "pokemoncenter", "raffle"]);

function normalizeProfileAccountType(value = "general") {
    const raw = String(value || "general").trim().toLowerCase();
    const type = raw.replace(/[\s_'’-]+/g, "");

    if (["samsclub", "samclub", "sams", "sam'sclub"].includes(type)) {
        return "samsclub";
    }
    if (["pokemoncenter", "pokemon", "pokecenter", "pc"].includes(type)) {
        return "pokemoncenter";
    }
    if (["costco", "costcowholesale"].includes(type)) {
        return "costco";
    }
    if (["crunchyroll", "crunchy", "cr"].includes(type)) {
        return "crunchyroll";
    }
    if (["bandai", "premiumbandai", "pbandai"].includes(type)) {
        return "bandai";
    }

    return PROFILE_ACCOUNT_TYPES.has(type) ? type : "general";
}


const STORE_RUN_STATUS_SITES = ["target", "walmart", "samsclub", "costco", "amazon", "bandai", "general", "crunchyroll", "pokemoncenter"];
const STORE_RUN_STATUS_LABELS = {
    target: "Target",
    walmart: "Walmart",
    samsclub: "Sam's Club",
    costco: "Costco",
    amazon: "Amazon",
    bandai: "Premium Bandai",
    general: "General",
    crunchyroll: "Crunchyroll",
    pokemoncenter: "Pokémon Center"
};

function normalizeStoreRunSite(value = "") {
    const raw = String(value || "").trim().toLowerCase();
    if (!raw || raw === "all" || raw === "allstores" || raw === "all_stores") return "";
    const site = normalizeProfileAccountType(raw);
    return STORE_RUN_STATUS_SITES.includes(site) ? site : "";
}

async function loadStoreRunStatusForUsers(userIds = []) {
    const cleanIds = [...new Set((userIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
    const map = new Map();
    cleanIds.forEach((id) => {
        map.set(id, Object.fromEntries(STORE_RUN_STATUS_SITES.map((site) => [site, false])));
    });
    if (!cleanIds.length) return map;
    const { data, error } = await fetchAllSupabaseRowsInBatches(cleanIds, (batch) => supabase
        .from("user_store_run_status")
        .select("user_id, site, is_enabled, updated_at")
        .in("user_id", batch)
        .order("user_id", { ascending: true })
        .order("site", { ascending: true }), { batchSize: 75, pageSize: 500 });
    if (error) throw error;
    (data || []).forEach((row) => {
        const id = String(row.user_id || '');
        const site = normalizeStoreRunSite(row.site);
        if (!id || !site) return;
        const current = map.get(id) || Object.fromEntries(STORE_RUN_STATUS_SITES.map((key) => [key, false]));
        current[site] = !!row.is_enabled;
        current[`${site}_updated_at`] = row.updated_at || null;
        map.set(id, current);
    });
    return map;
}

function normalizeAssignedStores(value, fallback = "general") {
    const raw = Array.isArray(value) ? value : String(value || "").split(/[;,\s]+/);
    const stores = raw
        .map((item) => normalizeProfileAccountType(item))
        .filter((store) => store && store !== "raffle");

    if (!stores.length) {
        const fallbackStore = normalizeProfileAccountType(fallback || "general");
        return fallbackStore === "raffle" ? ["general"] : [fallbackStore];
    }

    return [...new Set(stores)];
}

function restrictAssignedStoresForRole(stores = [], role = 'user') {
    const clean = normalizeAssignedStores(stores);
    if (String(role || '').toLowerCase() === 'super_admin') return clean;
    const filtered = clean.filter((store) => store !== 'walmart');
    return filtered.length ? filtered : ['general'];
}

function profileAssignedStores(profile = {}) {
    if (Array.isArray(profile.store_assignments) && profile.store_assignments.length) {
        return profile.store_assignments.map(normalizeProfileAccountType);
    }
    if (Array.isArray(profile.profile_store_assignments) && profile.profile_store_assignments.length) {
        return profile.profile_store_assignments.map((row) => normalizeProfileAccountType(row.store));
    }
    return [normalizeProfileAccountType(profile.account_type || "general")];
}

async function loadProfileStoreAssignments(userId) {
    try {
        const { data, error } = await fetchAllSupabaseRows(() => supabase
            .from("profile_store_assignments")
            .select("profile_id, store")
            .eq("user_id", userId)
            .order("profile_id", { ascending: true })
            .order("store", { ascending: true }), 500);

        if (error) throw error;

        const map = new Map();
        (data || []).forEach((row) => {
            const id = String(row.profile_id || "");
            const store = normalizeProfileAccountType(row.store);
            if (!id || store === "raffle") return;
            if (!map.has(id)) map.set(id, []);
            map.get(id).push(store);
        });
        return map;
    } catch (err) {
        // Migration may not be installed yet. Existing account_type behavior still works.
        return null;
    }
}

function fetchOwnedProfilePages(userId, select = '*,addresses(*),payments(*),accounts(*)') {
    // Keep the newest-first dashboard order, with a stable tie-breaker for bulk imports.
    // Grouping into tabs happens after the fetch, so no retailer can be cut off at page one.
    return fetchAllSupabaseRows(() => supabase
        .from('profiles')
        .select(select)
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: true }), 500);
}

async function replaceProfileStoreAssignments(userId, profileId, stores) {
    const cleanStores = normalizeAssignedStores(stores);
    try {
        await supabase.from("profile_store_assignments").delete().eq("profile_id", profileId);
        const rows = cleanStores.map((store) => ({ user_id: userId, profile_id: profileId, store }));
        const { error } = await supabase.from("profile_store_assignments").insert(rows);
        if (error) throw error;
    } catch (err) {
        // If the migration is not installed, keep the primary account_type fallback working.
    }
}

function normalizeStoredGmailAppPassword(value = "") {
    // Google displays app passwords as "xxxx xxxx xxxx xxxx". Store the IMAP-ready 16-character value.
    return String(value || "").trim().replace(/\s+/g, "");
}

function normalizeStoreCredentialsPayload(payload = {}) {
    const raw = payload.store_credentials && typeof payload.store_credentials === 'object' ? payload.store_credentials : {};
    const stores = normalizeAssignedStores(payload.assigned_stores, payload.account_type);
    const out = {};
    const imapStores = new Set(['target', 'walmart', 'samsclub', 'costco', 'amazon', 'bandai', 'pokemoncenter']);
    const sharedGmailAppPassword = normalizeStoredGmailAppPassword(payload.gmail_app_password)
        || Object.values(raw).map((item) => normalizeStoredGmailAppPassword(item?.gmail_app_password)).find(Boolean)
        || '';

    stores.forEach((store) => {
        const item = raw[store] || {};
        const isImapStore = imapStores.has(store);
        out[store] = {
            store,
            login_email: String(item.login_email || '').trim() || String(payload.account_login_email || payload.email || '').trim(),
            login_password: store === 'pokemoncenter' ? '' : (String(item.login_password || '').trim() || String(payload.account_login_password || '').trim()),
            gmail_app_password: normalizeStoredGmailAppPassword(item.gmail_app_password) || (isImapStore ? sharedGmailAppPassword : normalizeStoredGmailAppPassword(payload.gmail_app_password)),
            amazon_2fa_secret: String(item.amazon_2fa_secret || item.two_fa_secret || '').trim() || String(payload.amazon_2fa_secret || '').trim(),
            use_aycd_inbox: item.use_aycd_inbox === true || String(item.use_aycd_inbox || '').toLowerCase() === 'true'
        };
    });

    return out;
}

async function loadProfileStoreCredentials(profileIds = []) {
    const ids = [...new Set((profileIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
    const map = new Map();
    if (!ids.length) return map;

    // A super-admin can have hundreds of profiles. Sending every UUID in one
    // PostgREST `in(...)` filter can exceed the request URL limit and silently
    // make AYCD flags appear unsaved. Read the rows in bounded chunks instead.
    for (let i = 0; i < ids.length; i += 75) {
        const { data, error } = await supabase
            .from('profile_store_credentials')
            .select('*')
            .in('profile_id', ids.slice(i, i + 75));
        if (error) {
            // Keep legacy installations usable when the credential migration has
            // not been installed, but do not discard rows already loaded.
            if (/does not exist|schema cache|relation/i.test(String(error.message || ''))) return map;
            throw error;
        }

        (data || []).forEach((row) => {
            const profileId = String(row.profile_id || '');
            const store = normalizeProfileAccountType(row.store);
            if (!profileId || !store) return;
            if (!map.has(profileId)) map.set(profileId, {});
            map.get(profileId)[store] = row;
        });
    }
    return map;
}

async function replaceProfileStoreCredentials(profileId, payload = {}) {
    const credentials = normalizeStoreCredentialsPayload(payload);
    const desiredStores = new Set(Object.keys(credentials));

    // Update rows in place instead of deleting everything first. This prevents a
    // transient database/schema error from erasing working credentials and makes
    // the AYCD checkbox durable on normal profile saves.
    const { data: existingRows, error: loadError } = await supabase
        .from('profile_store_credentials')
        .select('*')
        .eq('profile_id', profileId);
    if (loadError) throw new Error(`Could not load profile store credentials: ${loadError.message}`);

    const existingByStore = new Map((existingRows || []).map((row) => [normalizeProfileAccountType(row.store), row]));
    for (const [store, c] of Object.entries(credentials)) {
        const row = {
            profile_id: profileId,
            store,
            login_email: c.login_email || null,
            login_password: c.login_password || null,
            gmail_app_password: c.gmail_app_password || null,
            amazon_2fa_secret: c.amazon_2fa_secret || null,
            use_aycd_inbox: !!c.use_aycd_inbox
        };
        const existing = existingByStore.get(store);
        const result = existing?.id
            ? await supabase.from('profile_store_credentials').update(row).eq('id', existing.id)
            : await supabase.from('profile_store_credentials').insert(row);
        if (result.error) throw new Error(`Could not save ${store} email settings: ${result.error.message}`);
    }

    const obsoleteIds = (existingRows || [])
        .filter((row) => !desiredStores.has(normalizeProfileAccountType(row.store)))
        .map((row) => row.id)
        .filter(Boolean);
    if (obsoleteIds.length) {
        const { error } = await supabase.from('profile_store_credentials').delete().in('id', obsoleteIds);
        if (error) throw new Error(`Could not remove old store credentials: ${error.message}`);
    }
}

function accountForExport(profile = {}, group = '') {
    const cleanGroup = normalizeProfileAccountType(group || profile.account_type || 'general');
    if (profile.store_credentials && profile.store_credentials[cleanGroup]) {
        const credential = profile.store_credentials[cleanGroup];
        if (cleanGroup === 'pokemoncenter' && !String(credential.login_email || '').trim()) {
            return { ...credential, login_email: profile.addresses?.[0]?.email || '' };
        }
        return credential;
    }
    const accounts = Array.isArray(profile.accounts) ? profile.accounts : [];
    const account = accounts.find((acct) => normalizeProfileAccountType(acct.provider || '') === cleanGroup) || accounts[0] || {};
    if (cleanGroup === 'pokemoncenter' && !String(account.login_email || '').trim()) {
        return { ...account, login_email: profile.addresses?.[0]?.email || '' };
    }
    return account;
}

async function enforceProfileAssignmentLimits({ userId, role, stores, excludeProfileId = null }) {
    const cleanStores = normalizeAssignedStores(stores);
    if (role === "super_admin") return;

    const existingProfiles = await getUserProfilesWithRelations(userId);

    for (const store of cleanStores) {
        if (store === "raffle") continue;
        const limit = getProfileLimitForRole(role, store);
        if (!Number.isFinite(limit)) continue;

        const currentCount = existingProfiles.filter((profile) => {
            if (excludeProfileId && String(profile.id) === String(excludeProfileId)) return false;
            return profileAssignedStores(profile).includes(store);
        }).length;

        if (currentCount + 1 > limit) {
            throw new Error(`Profile limit reached for ${store}. Your account can have up to ${limit} ${store} profile${limit === 1 ? "" : "s"}.`);
        }
    }
}

function findDuplicateAcrossAssignedStores(profiles, currentProfileId, stores, profileName, email, phone, cardLast4) {
    const cleanStores = normalizeAssignedStores(stores);
    for (const store of cleanStores) {
        const duplicateError = findDuplicateInSameGroup(
            profiles.map((profile) => ({ ...profile, account_type: profileAssignedStores(profile).includes(store) ? store : profile.account_type })),
            currentProfileId,
            store,
            profileName,
            email,
            phone,
            cardLast4
        );
        if (duplicateError) return `${duplicateError} (${store})`;
    }
    return null;
}

async function fetchProfileExportRows(scopedQuery, group = "") {
    // Raffle is a saved profile type, not a store assignment. Filter before
    // paginating, and keep the caller's user scope and any existing sort.
    const isRaffle = normalizeProfileAccountType(group) === "raffle";
    const query = isRaffle ? scopedQuery.eq("account_type", "raffle") : scopedQuery;
    // Retailer profiles can be assigned through another table, so filtering
    // account_type here would hide profiles shared with another store. Finish
    // reading the scoped results before applying the retailer/active filters.
    const ordered = query.order("id", { ascending: true });
    return fetchAllSupabaseRows(() => ordered, isRaffle ? 1000 : 500);
}

async function attachAndFilterProfilesByStore(profiles, group = "") {
    const allProfiles = Array.isArray(profiles) ? profiles : [];
    const cleanGroup = group ? normalizeProfileAccountType(group) : "";
    const isRaffle = (profile) => normalizeProfileAccountType(profile.account_type) === "raffle";
    if (cleanGroup === "raffle") {
        return allProfiles.filter(isRaffle).map((profile) => ({
            ...profile,
            store_assignments: ["raffle"],
            store_credentials: {}
        }));
    }

    // Raffle Builder's default General credential row does not make the
    // profile eligible for General or other retailer-specific exports.
    const items = cleanGroup ? allProfiles.filter((profile) => !isRaffle(profile)) : allProfiles;
    const users = [...new Set(items.map((profile) => profile.user_id).filter(Boolean))];
    const assignmentMaps = new Map();

    for (const userId of users) {
        assignmentMaps.set(String(userId), await loadProfileStoreAssignments(userId));
    }

    const credentialMap = await loadProfileStoreCredentials(items.map((profile) => profile.id));
    const attached = items.map((profile) => {
        const map = assignmentMaps.get(String(profile.user_id));
        const credentialStores = Object.keys(credentialMap.get(String(profile.id)) || {}).map(normalizeProfileAccountType);
        const accountStores = (Array.isArray(profile.accounts) ? profile.accounts : [])
            .map((account) => normalizeProfileAccountType(account.provider || account.account_type || ''))
            .filter((store) => store && store !== 'raffle');
        const baseStores = map?.get(String(profile.id)) || [normalizeProfileAccountType(profile.account_type || "general")];
        const storeAssignments = [...new Set([...baseStores, ...credentialStores, ...accountStores].filter((store) => store && store !== 'raffle'))];
        return {
            ...profile,
            store_assignments: storeAssignments.length ? storeAssignments : [normalizeProfileAccountType(profile.account_type || "general")],
            store_credentials: credentialMap.get(String(profile.id)) || {}
        };
    });

    if (!cleanGroup) return attached;

    const storeProfiles = attached.filter((profile) => profileAssignedStores(profile).includes(cleanGroup));
    if (cleanGroup !== 'target') return storeProfiles;

    // A paused personal super-admin Target profile remains editable on the dashboard,
    // but it must not also be exported as a personal account while its login is in the
    // shared extra-account pool. Missing migration data defaults safely to enabled.
    const personalState = await loadTargetPersonalAccountStateMap(storeProfiles.map((profile) => profile.id));
    return storeProfiles.filter((profile) => personalState.get(String(profile.id)) !== false);
}

async function loadTargetPersonalAccountStateMap(profileIds = []) {
    const ids = [...new Set((profileIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
    const map = new Map();
    if (!ids.length) return map;
    try {
        for (let index = 0; index < ids.length; index += 75) {
            const result = await supabase
                .from('target_personal_account_status')
                .select('profile_id,is_enabled')
                .in('profile_id', ids.slice(index, index + 75));
            if (result.error) throw result.error;
            (result.data || []).forEach((row) => map.set(String(row.profile_id), row.is_enabled !== false));
        }
    } catch (error) {
        if (!isTargetExtraMigrationError(error)) throw error;
    }
    return map;
}

async function filterProfilesByActiveRunStatus(profiles, group = "", activeOnly = false) {
    const cleanGroup = normalizeStoreRunSite(group || "");
    const items = Array.isArray(profiles) ? profiles : [];
    if (!activeOnly) return items;
    if (!cleanGroup) return [];

    const userIds = [...new Set(items.map((profile) => profile.user_id).filter(Boolean))];
    const statusMap = await loadStoreRunStatusForUsers(userIds);
    return items.filter((profile) => {
        const status = statusMap.get(String(profile.user_id)) || {};
        return !!status[cleanGroup];
    });
}

async function appendAssignedTargetExtraProfiles(profiles, group = '') {
    const items = Array.isArray(profiles) ? profiles : [];
    if (normalizeProfileAccountType(group || '') !== 'target' || !items.length) return items;

    const templateMap = new Map(items.map((profile) => [String(profile.id), profile]));
    const userIds = [...new Set(items.map((profile) => profile.user_id).filter(Boolean).map(String))];
    if (!userIds.length) return items;

    try {
        const assignmentResult = await fetchAllSupabaseRows(() => supabase
            .from('target_extra_account_assignments')
            .select('id, account_id, user_id, template_profile_id, cycle_id, assigned_at, released_at')
            .in('user_id', safeIn(userIds))
            .is('released_at', null)
            .order('assigned_at', { ascending: true }));
        if (assignmentResult.error) {
            if (isTargetExtraMigrationError(assignmentResult.error)) return items;
            throw new Error(assignmentResult.error.message);
        }
        const assignments = assignmentResult.data || [];
        if (!assignments.length) return items;

        const accountIds = [...new Set(assignments.map((row) => row.account_id).filter(Boolean))];
        const accountResult = await fetchAllSupabaseRowsInBatches(accountIds, (batch) => supabase
            .from('target_extra_accounts')
            .select('id, login_email, password_encrypted, status')
            .in('id', batch));
        if (accountResult.error) throw new Error(accountResult.error.message);
        const accountMap = new Map((accountResult.data || []).map((account) => [String(account.id), account]));
        const perUserIndex = new Map();
        const synthetic = [];

        assignments.forEach((assignment) => {
            const template = templateMap.get(String(assignment.template_profile_id));
            const account = accountMap.get(String(assignment.account_id));
            if (!template || !account || account.status !== 'available') return;
            let loginPassword = '';
            try { loginPassword = decrypt(account.password_encrypted); } catch (_) { return; }
            const userKey = String(assignment.user_id);
            const index = perUserIndex.get(userKey) || 0;
            perUserIndex.set(userKey, index + 1);
            synthetic.push(buildSyntheticTargetProfile(template, {
                ...account,
                login_password: loginPassword
            }, assignment, index));
        });
        return [...items, ...synthetic];
    } catch (error) {
        if (isTargetExtraMigrationError(error)) return items;
        throw error;
    }
}

async function appendOpenTargetExtraProfilesForRaffle(profiles, currentUserId) {
    const items = Array.isArray(profiles) ? profiles : [];
    const [accountResult, assignmentResult, templates] = await Promise.all([
        fetchAllSupabaseRows(() => supabase
            .from('target_extra_accounts')
            .select('id, login_email, password_encrypted, status')
            .eq('status', 'available')
            .order('login_email', { ascending: true })),
        fetchAllSupabaseRows(() => supabase
            .from('target_extra_account_assignments')
            .select('account_id')
            .is('released_at', null)),
        loadOwnTargetProfilesForBotSplit(currentUserId)
    ]);

    if (accountResult.error) throw new Error(accountResult.error.message);
    if (assignmentResult.error) throw new Error(assignmentResult.error.message);

    const assignedAccountIds = new Set((assignmentResult.data || []).map((row) => String(row.account_id || '')).filter(Boolean));
    const openAccounts = (accountResult.data || [])
        .filter((account) => !assignedAccountIds.has(String(account.id || '')))
        .map((account) => {
            let loginPassword = '';
            try {
                loginPassword = decrypt(account.password_encrypted);
            } catch (_) {
                throw new Error(`Could not decrypt the saved password for extra Target account ${account.login_email || account.id}.`);
            }
            return { ...account, login_password: loginPassword };
        });

    return buildTargetRaffleProfiles({ profiles: items, openAccounts, templates });
}

function getProfileLimitForRole(role = "user", accountType = "general") {
    // Profiles are intentionally unlimited for every role and store. Retailer-specific
    // address/card/email guidance is presented in the profile editor as a recommendation,
    // not enforced as an account-wide platform limit.
    return Infinity;
}

async function enforceProfileLimit({ userId, role, accountType, excludeProfileId = null, addCount = 1 }) {
    const type = normalizeProfileAccountType(accountType);
    const limit = getProfileLimitForRole(role, type);
    if (!Number.isFinite(limit)) return;

    let query = supabase
        .from("profiles")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId)
        .eq("account_type", type);

    if (excludeProfileId) {
        query = query.neq("id", excludeProfileId);
    }

    const { count, error } = await query;
    if (error) throw new Error(error.message);

    const currentCount = Number(count || 0);
    const requested = Math.max(1, Number(addCount || 1));
    if (currentCount + requested > limit) {
        throw new Error(`Profile limit reached for ${type}. Your account can have up to ${limit} ${type} profile${limit === 1 ? "" : "s"}.`);
    }
}

function parseRaffleEmails(value = "") {
    return String(value || "")
        .split(/[;\n,\s]+/)
        .map((email) => String(email || "").trim().toLowerCase())
        .filter(Boolean)
        .filter((email, index, arr) => arr.indexOf(email) === index);
}

function isValidEmailForRaffle(value = "") {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

const RAFFLE_FIRST_NAMES = [
    "Avery", "Blake", "Cameron", "Drew", "Elliot", "Finley", "Harper", "Jordan",
    "Kennedy", "Logan", "Morgan", "Parker", "Quinn", "Reese", "Riley", "Rowan",
    "Sawyer", "Taylor", "Tatum", "Wesley", "Casey", "Dakota", "Emerson", "Skyler"
];

const RAFFLE_LAST_NAMES = [
    "Adams", "Bennett", "Brooks", "Carter", "Coleman", "Davis", "Edwards", "Foster",
    "Grayson", "Hayes", "Howard", "Jenkins", "Kelly", "Lawson", "Miller", "Morgan",
    "Nelson", "Parker", "Reed", "Sanders", "Thompson", "Walker", "Wilson", "Young"
];

const ZIP_LOCATION_OVERRIDES = {
    "27909": { city: "Elizabeth City", state: "North Carolina" },
    "27916": { city: "Aydlett", state: "North Carolina" },
    "27917": { city: "Barco", state: "North Carolina" },
    "27921": { city: "Camden", state: "North Carolina" },
    "27929": { city: "Currituck", state: "North Carolina" },
    "27939": { city: "Grandy", state: "North Carolina" },
    "27947": { city: "Jarvisburg", state: "North Carolina" },
    "27950": { city: "Knotts Island", state: "North Carolina" },
    "27958": { city: "Moyock", state: "North Carolina" },
    "27966": { city: "Powells Point", state: "North Carolina" },
    "27973": { city: "Shawboro", state: "North Carolina" }
};

function inferStateFromZip(zip = "") {
    const first = String(zip || "").trim()[0] || "";
    const map = {
        "0": "Massachusetts",
        "1": "New York",
        "2": "North Carolina",
        "3": "Georgia",
        "4": "Ohio",
        "5": "Minnesota",
        "6": "Illinois",
        "7": "Texas",
        "8": "Colorado",
        "9": "California"
    };
    return map[first] || "North Carolina";
}

async function resolveZipLocation(zip = "") {
    const cleanZip = String(zip || "").trim().slice(0, 5);
    if (ZIP_LOCATION_OVERRIDES[cleanZip]) return ZIP_LOCATION_OVERRIDES[cleanZip];

    try {
        if (typeof fetch === "function" && /^\d{5}$/.test(cleanZip)) {
            const response = await fetch(`https://api.zippopotam.us/us/${encodeURIComponent(cleanZip)}`, {
                signal: AbortSignal.timeout ? AbortSignal.timeout(2500) : undefined
            });
            if (response.ok) {
                const data = await response.json();
                const place = Array.isArray(data.places) ? data.places[0] : null;
                if (place) {
                    return {
                        city: place["place name"] || "Raffle City",
                        state: place["state"] || inferStateFromZip(cleanZip)
                    };
                }
            }
        }
    } catch (_) { }

    return { city: "Raffle City", state: inferStateFromZip(cleanZip) };
}

function randomRaffleName(index = 0) {
    const i = Math.abs(Number(index || 0));
    return {
        firstName: RAFFLE_FIRST_NAMES[i % RAFFLE_FIRST_NAMES.length],
        lastName: RAFFLE_LAST_NAMES[(i * 7 + 3) % RAFFLE_LAST_NAMES.length]
    };
}

function generateRafflePhone(index = 0) {
    const suffix = String(1000000 + (Number(index || 0) % 8999999)).slice(-7);
    return `555${suffix}`;
}

function generateInvalidPlaceholderCard(index = 0) {
    // Looks like a 16-digit card number, but intentionally fails the Luhn checksum.
    // Do not use for real payments.
    const base = `411111111111${String(Number(index || 0) % 1000).padStart(3, '0')}`;
    const digits = base.slice(0, 15);
    let sum = 0;
    for (let i = 0; i < digits.length; i += 1) {
        let n = Number(digits[digits.length - 1 - i]);
        if (i % 2 === 0) {
            n *= 2;
            if (n > 9) n -= 9;
        }
        sum += n;
    }
    const validCheckDigit = (10 - (sum % 10)) % 10;
    const invalidCheckDigit = (validCheckDigit + 1) % 10;
    return `${digits}${invalidCheckDigit}`;
}

function buildRafflePayload(email, zip, index = 0, zipLocation = {}) {
    const { firstName, lastName } = randomRaffleName(index);

    return {
        profile_name: `Raffle ${index + 1} - ${email}`,
        account_type: "raffle",
        first_name: firstName,
        last_name: lastName,
        email,
        phone: generateRafflePhone(index),
        address1: `${100 + index} ${lastName} Street`,
        city: zipLocation.city || "Raffle City",
        state: zipLocation.state || inferStateFromZip(zip),
        zip: String(zip || "").trim(),
        card: generateInvalidPlaceholderCard(index),
        exp_month: "01",
        exp_year: "2099",
        cvv: "000",
        account_login_email: "",
        account_login_password: "",
        gmail_app_password: "",
        amazon_2fa_secret: ""
    };
}



async function markProfileSyncChanged(userId, stores = [], reason = "profile_changed") {
    const cleanStores = [...new Set((stores || []).map(normalizeProfileAccountType).filter((site) => STORE_RUN_STATUS_SITES.includes(site)))];
    if (!userId || !cleanStores.length) return;
    const changedAt = new Date().toISOString();
    const rows = cleanStores.map((site) => ({ user_id: userId, site, changed_at: changedAt, change_reason: reason }));
    const { error } = await supabase.from("profile_sync_status").upsert(rows, { onConflict: "user_id,site" });
    if (error && !String(error.message || "").toLowerCase().includes("profile_sync_status")) throw error;
}

async function loadProfileSyncStatus(userIds = []) {
    const map = new Map();
    if (!userIds.length) return map;
    try {
        const { data, error } = await supabase
            .from("profile_sync_status")
            .select("user_id,site,changed_at,acknowledged_at,change_reason,acknowledged_profile_count,acknowledged_run_enabled")
            .in("user_id", userIds);
        if (error) throw error;
        (data || []).forEach((row) => {
            const key = `${row.user_id}:${row.site}`;
            map.set(key, {
                changed_at: row.changed_at || null,
                acknowledged_at: row.acknowledged_at || null,
                change_reason: row.change_reason || null,
                acknowledged_profile_count: row.acknowledged_profile_count ?? null,
                acknowledged_run_enabled: row.acknowledged_run_enabled ?? null,
                changed_since_acknowledged: !!row.changed_at && (!row.acknowledged_at || new Date(row.changed_at) > new Date(row.acknowledged_at))
            });
        });
    } catch (_) {
        // SQL migration may not be installed yet. Existing profile functionality should continue working.
    }
    return map;
}

app.get("/profile-sync-status", auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const statusMap = await loadProfileSyncStatus([req.user_id]);
        res.json({ stores: STORE_RUN_STATUS_SITES.map((site) => ({
            site,
            label: STORE_RUN_STATUS_LABELS[site] || site,
            ...(statusMap.get(`${req.user_id}:${site}`) || { changed_at: null, acknowledged_at: null, change_reason: null, changed_since_acknowledged: false })
        })) });
    } catch (err) {
        res.status(500).json({ error: err.message || "Could not load profile update status" });
    }
});

function formatTargetExtraAddress(address = {}) {
    const street = [address.address1, address.address2].map((value) => cleanFieldValue(value || '')).filter(Boolean).join(', ');
    const locality = [address.city, address.state, address.zip].map((value) => cleanFieldValue(value || '')).filter(Boolean).join(', ');
    return [street, locality].filter(Boolean).join(' · ') || 'Address not completed';
}

async function loadTargetExtraDistributionProfiles(userIds = []) {
    const ids = [...new Set((Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean).map(String))];
    const empty = { profiles: [], profilesById: new Map(), profilesByUser: new Map() };
    if (!ids.length) return empty;

    const profileResult = await fetchAllSupabaseRowsInBatches(ids, (batch) => supabase
        .from('profiles')
        .select('id, user_id, profile_name, account_type, addresses(address1, address2, city, state, zip, email)')
        .in('user_id', batch));
    if (profileResult.error) throw profileResult.error;
    const rawProfiles = profileResult.data || [];
    const storesByProfile = new Map(rawProfiles.map((profile) => [
        String(profile.id),
        new Set([normalizeProfileAccountType(profile.account_type || 'general')])
    ]));

    const assignmentResult = await fetchAllSupabaseRowsInBatches(ids, (batch) => supabase
        .from('profile_store_assignments')
        .select('profile_id, user_id, store')
        .in('user_id', batch));
    if (!assignmentResult.error) {
        (assignmentResult.data || []).forEach((row) => {
            const profileId = String(row.profile_id || '');
            if (!storesByProfile.has(profileId)) storesByProfile.set(profileId, new Set());
            storesByProfile.get(profileId).add(normalizeProfileAccountType(row.store || ''));
        });
    }

    const profiles = rawProfiles
        .filter((profile) => storesByProfile.get(String(profile.id))?.has('target'))
        .map((profile) => {
            const address = profile.addresses?.[0] || {};
            const rawAddressKey = targetPhysicalAddressKey(address);
            const addressKey = rawAddressKey.replace(/\|/g, '') ? rawAddressKey : `profile:${profile.id}`;
            return {
                id: profile.id,
                user_id: profile.user_id,
                profile_name: profile.profile_name || 'Target profile',
                email: address.email || '',
                address_key: addressKey,
                address_label: formatTargetExtraAddress(address)
            };
        })
        .sort((left, right) => String(left.id).localeCompare(String(right.id)));
    const profilesById = new Map(profiles.map((profile) => [String(profile.id), profile]));
    const profilesByUser = new Map();
    profiles.forEach((profile) => {
        const userId = String(profile.user_id);
        if (!profilesByUser.has(userId)) profilesByUser.set(userId, []);
        profilesByUser.get(userId).push(profile);
    });
    return { profiles, profilesById, profilesByUser };
}

async function loadTargetExtraUserStatus(userId) {
    const distributionProfiles = await loadTargetExtraDistributionProfiles([userId]);
    const targetProfiles = distributionProfiles.profilesByUser.get(String(userId)) || [];
    const preferenceResult = await supabase
        .from('target_extra_account_preferences')
        .select('user_id, opted_in, template_profile_id, desired_count, updated_at')
        .eq('user_id', userId)
        .maybeSingle();
    if (preferenceResult.error) throw preferenceResult.error;

    const assignmentResult = await supabase
        .from('target_extra_account_assignments')
        .select('id, account_id, template_profile_id, cycle_id, assigned_at')
        .eq('user_id', userId)
        .is('released_at', null)
        .order('assigned_at', { ascending: true });
    if (assignmentResult.error) throw assignmentResult.error;
    const assignments = assignmentResult.data || [];
    const accountIds = [...new Set(assignments.map((row) => row.account_id).filter(Boolean))];
    let accountMap = new Map();
    if (accountIds.length) {
        const accountResult = await supabase
            .from('target_extra_accounts')
            .select('id, login_email, status')
            .in('id', accountIds);
        if (accountResult.error) throw accountResult.error;
        accountMap = new Map((accountResult.data || []).map((row) => [String(row.id), row]));
    }
    const preference = preferenceResult.data || {};
    const visibleAssignments = assignments.map((assignment) => {
        const profile = distributionProfiles.profilesById.get(String(assignment.template_profile_id));
        return {
            id: assignment.id,
            email: accountMap.get(String(assignment.account_id))?.login_email || '',
            status: accountMap.get(String(assignment.account_id))?.status || 'unavailable',
            template_profile_id: assignment.template_profile_id,
            profile_name: profile?.profile_name || 'Target profile',
            address_label: profile?.address_label || 'Saved Target address',
            cycle_id: assignment.cycle_id,
            assigned_at: assignment.assigned_at
        };
    });
    return {
        opted_in: !!preference.opted_in,
        target_profiles: targetProfiles,
        address_count: new Set(targetProfiles.map((profile) => profile.address_key)).size,
        assignments: visibleAssignments,
        assigned_count: visibleAssignments.filter((row) => row.status === 'available').length,
        passwords_shared_with_user: false
    };
}

app.get('/target-extra-accounts/status', auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        res.json(await loadTargetExtraUserStatus(req.user_id));
    } catch (error) {
        const status = isTargetExtraMigrationError(error) ? 503 : 500;
        res.status(status).json({
            error: status === 503
                ? 'Target extra accounts are not ready yet. Install backend/sql/TARGET_EXTRA_ACCOUNTS.sql first.'
                : (error.message || 'Could not load Target extra accounts.')
        });
    }
});

app.put('/target-extra-accounts/preference', auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const optedIn = !!req.body?.opted_in;
        const distributionProfiles = await loadTargetExtraDistributionProfiles([req.user_id]);
        const targetProfiles = distributionProfiles.profilesByUser.get(String(req.user_id)) || [];
        if (optedIn && !targetProfiles.length) {
            return res.status(400).json({ error: 'Create or assign at least one Target profile before opting in.' });
        }

        const now = new Date().toISOString();
        const preferenceResult = await supabase.from('target_extra_account_preferences').upsert({
            user_id: req.user_id,
            opted_in: optedIn,
            template_profile_id: null,
            desired_count: MAX_EXTRA_TARGET_ACCOUNTS,
            updated_at: now
        }, { onConflict: 'user_id' });
        if (preferenceResult.error) throw preferenceResult.error;

        if (!optedIn) {
            const releaseResult = await supabase.from('target_extra_account_assignments').update({
                released_at: now,
                release_reason: 'user_opted_out'
            }).eq('user_id', req.user_id).is('released_at', null);
            if (releaseResult.error) throw releaseResult.error;
        }
        await markProfileSyncChanged(req.user_id, ['target'], optedIn ? 'target_extra_accounts_opted_in' : 'target_extra_accounts_opted_out');
        res.json(await loadTargetExtraUserStatus(req.user_id));
    } catch (error) {
        const status = isTargetExtraMigrationError(error) ? 503 : 500;
        res.status(status).json({
            error: status === 503
                ? 'Target extra accounts are not ready yet. Install backend/sql/TARGET_EXTRA_ACCOUNTS.sql first.'
                : (error.message || 'Could not save Target extra-account preference.')
        });
    }
});

app.patch('/target-personal-accounts/status', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (String(currentUser.role || '').toLowerCase() !== 'super_admin') {
            return res.status(403).json({ error: 'Super admin only' });
        }
        const ids = Array.isArray(req.body?.ids)
            ? [...new Set(req.body.ids.map((id) => String(id || '').trim()).filter(Boolean))]
            : [];
        const isEnabled = req.body?.is_enabled;
        if (!ids.length) return res.status(400).json({ error: 'Select at least one Target account.' });
        if (ids.length > 1000) return res.status(400).json({ error: 'Update at most 1,000 accounts at one time.' });
        if (typeof isEnabled !== 'boolean') return res.status(400).json({ error: 'Choose whether the accounts should be on or paused.' });

        const allProfiles = await getUserProfilesWithRelations(req.user_id);
        const owned = (allProfiles || []).filter((profile) =>
            ids.includes(String(profile.id)) && profileAssignedStores(profile).map(normalizeProfileAccountType).includes('target')
        );
        if (owned.length !== ids.length) {
            return res.status(403).json({ error: 'One or more selected profiles are not your personal Target profiles.' });
        }

        let accountRows = [];
        for (let index = 0; index < ids.length; index += 75) {
            const result = await supabase.from('accounts').select('profile_id,provider,login_email,login_password').in('profile_id', ids.slice(index, index + 75));
            if (result.error) throw result.error;
            accountRows.push(...(result.data || []));
        }
        const legacyByProfile = new Map(accountRows
            .filter((row) => normalizeProfileAccountType(row.provider || '') === 'target')
            .map((row) => [String(row.profile_id), row]));
        const credentials = owned.map((profile) => {
            const storeCredential = profile.store_credentials?.target || {};
            const legacy = legacyByProfile.get(String(profile.id)) || {};
            return {
                profile,
                email: normalizeTargetExtraEmail(storeCredential.login_email || legacy.login_email || ''),
                password: String(storeCredential.login_password || legacy.login_password || '')
            };
        });

        if (!isEnabled) {
            const incomplete = credentials.filter((item) => !item.email || !item.password);
            if (incomplete.length) {
                return res.status(400).json({
                    error: `${incomplete.length} selected Target profile${incomplete.length === 1 ? ' is' : 's are'} missing a Target login email or password. Edit those profiles before pausing them for shared use.`,
                    incomplete_profiles: incomplete.map((item) => ({ id: item.profile.id, profile_name: item.profile.profile_name || 'Unnamed profile' }))
                });
            }
            const duplicateEmails = credentials.filter((item, index, all) => all.findIndex((other) => other.email === item.email) !== index);
            if (duplicateEmails.length) return res.status(400).json({ error: 'Two or more selected profiles use the same Target login email.' });
        }

        const poolResult = await fetchAllSupabaseRows(() => supabase
            .from('target_extra_accounts')
            .select('id,login_email,source_profile_id,status'));
        if (poolResult.error) throw poolResult.error;
        const pool = poolResult.data || [];
        const poolBySource = new Map(pool.filter((row) => row.source_profile_id).map((row) => [String(row.source_profile_id), row]));
        const poolByEmail = new Map(pool.map((row) => [normalizeTargetExtraEmail(row.login_email), row]));

        if (!isEnabled) {
            for (const item of credentials) {
                const emailOwner = poolByEmail.get(item.email);
                if (emailOwner?.source_profile_id && String(emailOwner.source_profile_id) !== String(item.profile.id)) {
                    return res.status(409).json({ error: `${item.email} is already linked to another personal Target profile.` });
                }
            }
        }

        const now = new Date().toISOString();
        const statusRows = ids.map((profileId) => ({
            profile_id: profileId,
            user_id: req.user_id,
            is_enabled: isEnabled,
            updated_by: req.user_id,
            updated_at: now
        }));
        // Pause the personal export before making the same login shareable. For
        // reactivation, remove the shared assignment first and only then turn the
        // personal export back on. This ordering prevents a login from being live
        // in personal and shared exports at the same time if a later write fails.
        if (!isEnabled) {
            const statusResult = await supabase.from('target_personal_account_status').upsert(statusRows, { onConflict: 'profile_id' });
            if (statusResult.error) throw statusResult.error;
        }

        const affectedMemberIds = new Set();
        if (!isEnabled) {
            for (const item of credentials) {
                const existing = poolBySource.get(String(item.profile.id)) || poolByEmail.get(item.email);
                const changes = {
                    login_email: item.email,
                    password_encrypted: encrypt(item.password),
                    status: 'available',
                    source_profile_id: item.profile.id,
                    created_by: req.user_id,
                    updated_at: now
                };
                const result = existing?.id
                    ? await supabase.from('target_extra_accounts').update(changes).eq('id', existing.id)
                    : await supabase.from('target_extra_accounts').insert(changes);
                if (result.error) throw result.error;
            }
        } else {
            const sharedRows = pool.filter((row) => ids.includes(String(row.source_profile_id || '')));
            const sharedIds = sharedRows.map((row) => row.id).filter(Boolean);
            if (sharedIds.length) {
                for (let index = 0; index < sharedIds.length; index += 200) {
                    const chunk = sharedIds.slice(index, index + 200);
                    const assignmentResult = await supabase.from('target_extra_account_assignments').select('user_id').in('account_id', chunk).is('released_at', null);
                    if (assignmentResult.error) throw assignmentResult.error;
                    (assignmentResult.data || []).forEach((row) => affectedMemberIds.add(String(row.user_id)));
                    const releaseResult = await supabase.from('target_extra_account_assignments').update({
                        released_at: now,
                        release_reason: 'source_profile_reactivated'
                    }).in('account_id', chunk).is('released_at', null);
                    if (releaseResult.error) throw releaseResult.error;
                    const disableResult = await supabase.from('target_extra_accounts').update({ status: 'disabled', updated_at: now }).in('id', chunk);
                    if (disableResult.error) throw disableResult.error;
                }
            }
            const statusResult = await supabase.from('target_personal_account_status').upsert(statusRows, { onConflict: 'profile_id' });
            if (statusResult.error) throw statusResult.error;
        }

        await markProfileSyncChanged(req.user_id, ['target'], isEnabled ? 'personal_target_accounts_turned_on' : 'personal_target_accounts_paused_for_sharing');
        await Promise.all([...affectedMemberIds].map((userId) => markProfileSyncChanged(userId, ['target'], 'shared_target_account_returned_to_owner')));
        res.json({
            success: true,
            is_enabled: isEnabled,
            updated_count: ids.length,
            pool_count: isEnabled ? 0 : ids.length,
            released_assignment_users: affectedMemberIds.size,
            next_step: isEnabled ? 'Accounts are active in your personal Target exports.' : 'Accounts are available for the next extra-account assignment round.'
        });
    } catch (error) {
        const status = isTargetExtraMigrationError(error) ? 503 : 500;
        res.status(status).json({
            error: status === 503
                ? 'Install backend/sql/TARGET_SUPER_ADMIN_ACCOUNT_SHARING.sql before pausing personal Target accounts.'
                : (error.message || 'Could not change the selected Target accounts.')
        });
    }
});

async function loadTargetEmailsAlreadyInProfiles() {
    const used = new Set();
    const profilesResult = await fetchAllSupabaseRows(() => supabase
        .from('profiles')
        .select('id, account_type'));
    if (profilesResult.error) throw profilesResult.error;
    const targetProfileIds = new Set((profilesResult.data || [])
        .filter((profile) => normalizeProfileAccountType(profile.account_type || '') === 'target')
        .map((profile) => String(profile.id)));

    const assignmentResult = await fetchAllSupabaseRows(() => supabase
        .from('profile_store_assignments')
        .select('profile_id, store'));
    if (!assignmentResult.error) {
        (assignmentResult.data || []).forEach((row) => {
            if (normalizeProfileAccountType(row.store || '') === 'target') targetProfileIds.add(String(row.profile_id));
        });
    } else if (!isTargetExtraMigrationError(assignmentResult.error)) {
        throw assignmentResult.error;
    }

    const credentialResult = await fetchAllSupabaseRows(() => supabase
        .from('profile_store_credentials')
        .select('profile_id, store, login_email'));
    if (!credentialResult.error) {
        (credentialResult.data || []).forEach((row) => {
            if (normalizeProfileAccountType(row.store || '') === 'target') {
                const email = normalizeTargetExtraEmail(row.login_email);
                if (email) used.add(email);
                targetProfileIds.add(String(row.profile_id));
            }
        });
    } else if (!isTargetExtraMigrationError(credentialResult.error)) {
        throw credentialResult.error;
    }

    const accountResult = await fetchAllSupabaseRows(() => supabase
        .from('accounts')
        .select('profile_id, provider, login_email'));
    if (accountResult.error) throw accountResult.error;
    (accountResult.data || []).forEach((row) => {
        if (normalizeProfileAccountType(row.provider || '') === 'target' || targetProfileIds.has(String(row.profile_id))) {
            const email = normalizeTargetExtraEmail(row.login_email);
            if (email) used.add(email);
        }
    });

    if (targetProfileIds.size) {
        const addressResult = await fetchAllSupabaseRowsInBatches([...targetProfileIds], (batch) => supabase
            .from('addresses')
            .select('profile_id, email')
            .in('profile_id', batch));
        if (addressResult.error) throw addressResult.error;
        (addressResult.data || []).forEach((row) => {
            const email = normalizeTargetExtraEmail(row.email);
            if (email) used.add(email);
        });
    }
    return used;
}

async function loadTargetExtraAdminSnapshot() {
    const [poolResult, preferenceResult, assignmentResult, settingsResult] = await Promise.all([
        fetchAllSupabaseRows(() => supabase.from('target_extra_accounts').select('id, login_email, status, source_profile_id, notes, created_at, updated_at').order('created_at', { ascending: false })),
        fetchAllSupabaseRows(() => supabase.from('target_extra_account_preferences').select('user_id, opted_in, template_profile_id, desired_count, updated_at').order('updated_at', { ascending: false })),
        fetchAllSupabaseRows(() => supabase.from('target_extra_account_assignments').select('id, account_id, user_id, template_profile_id, cycle_id, assigned_at').is('released_at', null).order('assigned_at', { ascending: true })),
        fetchAllSupabaseRows(() => supabase.from('target_extra_account_settings').select('setting_key, max_assignments_per_profile, updated_at').eq('setting_key', 'global').limit(1))
    ]);
    const firstError = poolResult.error || preferenceResult.error || assignmentResult.error || settingsResult.error;
    if (firstError) throw firstError;
    const pool = poolResult.data || [];
    const preferences = preferenceResult.data || [];
    const assignments = assignmentResult.data || [];
    const userIds = [...new Set([...preferences.map((row) => row.user_id), ...assignments.map((row) => row.user_id)].filter(Boolean))];
    let userMap = new Map();
    if (userIds.length) {
        const userResult = await fetchAllSupabaseRowsInBatches(userIds, (batch) => supabase
            .from('users')
            .select('id, email, role, revoked, discord_username, discord_display_name')
            .in('id', batch));
        if (userResult.error) throw userResult.error;
        userMap = new Map((userResult.data || []).map((user) => [String(user.id), user]));
    }
    const distributionProfiles = await loadTargetExtraDistributionProfiles(userIds);
    const assignmentByAccount = new Map(assignments.map((row) => [String(row.account_id), row]));
    const assignmentCounts = new Map();
    assignments.forEach((row) => assignmentCounts.set(String(row.user_id), (assignmentCounts.get(String(row.user_id)) || 0) + 1));
    const displayName = (user) => user?.discord_display_name || user?.discord_username || user?.email || 'Unknown user';
    const maxAssignmentsPerProfile = clampMaxAssignmentsPerProfile(
        settingsResult.data?.[0]?.max_assignments_per_profile ?? DEFAULT_MAX_ASSIGNMENTS_PER_PROFILE
    );
    return {
        settings: {
            max_assignments_per_profile: maxAssignmentsPerProfile,
            maximum_allowed: MAX_EXTRA_TARGET_ACCOUNTS
        },
        counts: {
            total: pool.length,
            available: pool.filter((row) => row.status === 'available').length,
            assigned: assignments.length,
            unassigned: pool.filter((row) => row.status === 'available' && !assignmentByAccount.has(String(row.id))).length,
            opted_in_users: preferences.filter((row) => row.opted_in).length
        },
        accounts: pool.map((account) => {
            const assignment = assignmentByAccount.get(String(account.id));
            const owner = assignment ? userMap.get(String(assignment.user_id)) : null;
            return {
                id: account.id,
                email: account.login_email,
                status: account.status,
                source_profile_id: account.source_profile_id || null,
                source: account.source_profile_id ? 'personal_super_admin_profile' : 'manual_pool_import',
                created_at: account.created_at,
                assigned_user_id: assignment?.user_id || null,
                assigned_user: owner ? displayName(owner) : null,
                assigned_at: assignment?.assigned_at || null
            };
        }),
        users: preferences.map((preference) => {
            const user = userMap.get(String(preference.user_id));
            const profiles = distributionProfiles.profilesByUser.get(String(preference.user_id)) || [];
            const addressKeys = [...new Set(profiles.map((profile) => profile.address_key))];
            const assignedByAddress = new Map(addressKeys.map((key) => [key, {
                address_key: key,
                address_label: profiles.find((profile) => profile.address_key === key)?.address_label || 'Saved Target address',
                assigned_count: 0
            }]));
            assignments.filter((assignment) => String(assignment.user_id) === String(preference.user_id)).forEach((assignment) => {
                const profile = distributionProfiles.profilesById.get(String(assignment.template_profile_id));
                if (!profile) return;
                const current = assignedByAddress.get(profile.address_key) || {
                    address_key: profile.address_key,
                    address_label: profile.address_label,
                    assigned_count: 0
                };
                current.assigned_count += 1;
                assignedByAddress.set(profile.address_key, current);
            });
            return {
                user_id: preference.user_id,
                user_display: displayName(user),
                user_email: user?.email || '',
                revoked: !!user?.revoked,
                opted_in: !!preference.opted_in,
                assigned_count: assignmentCounts.get(String(preference.user_id)) || 0,
                target_profile_count: profiles.length,
                target_address_count: addressKeys.length,
                assigned_by_address: [...assignedByAddress.values()],
                updated_at: preference.updated_at
            };
        })
    };
}

async function loadTargetRaffleCheckoutLinkSnapshot(currentUserId) {
    const [profiles, poolResult, assignmentResult, userResult, linkResult] = await Promise.all([
        loadOwnTargetProfilesForBotSplit(currentUserId),
        fetchAllSupabaseRows(() => supabase
            .from('target_extra_accounts')
            .select('id, login_email, status')
            .eq('status', 'available')
            .order('login_email', { ascending: true })),
        fetchAllSupabaseRows(() => supabase
            .from('target_extra_account_assignments')
            .select('account_id, user_id, assigned_at')
            .is('released_at', null)),
        fetchAllSupabaseRows(() => supabase
            .from('users')
            .select('id, email, role, revoked, discord_username, discord_display_name')
            .order('email', { ascending: true })),
        fetchAllSupabaseRows(() => supabase
            .from('app_settings')
            .select('key, value_json, updated_at')
            .like('key', `${TARGET_RAFFLE_CHECKOUT_LINK_PREFIX}%`)
            .order('updated_at', { ascending: false }))
    ]);
    const firstError = poolResult.error || assignmentResult.error || userResult.error || linkResult.error;
    if (firstError) throw firstError;

    const users = (userResult.data || [])
        .filter((user) => !user.revoked && ['user', 'admin', 'super_admin'].includes(String(user.role || 'user')))
        .map((user) => ({
            id: user.id,
            email: user.email || '',
            role: user.role || 'user',
            display: user.discord_display_name || user.discord_username || user.email || 'Website user'
        }));
    const userMap = new Map(users.map((user) => [String(user.id), user]));
    const assignmentByAccount = new Map((assignmentResult.data || []).map((row) => [String(row.account_id), row]));
    const accountsByEmail = new Map();

    for (const profile of profiles || []) {
        const email = normalizeTargetRaffleEmail(accountForExport(profile, 'target')?.login_email);
        if (!email || accountsByEmail.has(email)) continue;
        accountsByEmail.set(email, {
            email,
            source: 'personal_super_admin_profile',
            label: `${profile.profile_name || 'My Target profile'} — ${email}`,
            current_owner: 'Super admin profile'
        });
    }

    for (const account of poolResult.data || []) {
        const email = normalizeTargetRaffleEmail(account.login_email);
        if (!email || accountsByEmail.has(email)) continue;
        const assignment = assignmentByAccount.get(String(account.id));
        const owner = assignment ? userMap.get(String(assignment.user_id)) : null;
        accountsByEmail.set(email, {
            email,
            source: 'target_extra_account',
            label: `Extra Target account — ${email}`,
            current_owner: owner ? `Currently assigned to ${owner.display}` : 'Open extra account'
        });
    }

    const links = (linkResult.data || []).map((row) => {
        const value = row.value_json && typeof row.value_json === 'object' ? row.value_json : {};
        const user = userMap.get(String(value.user_id || ''));
        return {
            key: row.key,
            account_email: normalizeTargetRaffleEmail(value.target_login_email || String(row.key || '').slice(TARGET_RAFFLE_CHECKOUT_LINK_PREFIX.length)),
            user_id: value.user_id || null,
            user_display: user?.display || user?.email || 'Unknown or revoked user',
            user_email: user?.email || '',
            status: value.status || 'unknown',
            linked_at: value.linked_at || null,
            consumed_at: value.consumed_at || null,
            consumed_order_id: value.consumed_order_id || null,
            consumed_external_order_id: value.consumed_external_order_id || null,
            released_at: value.released_at || null
        };
    });
    const recentLinks = links
        .filter((link) => link.status !== 'active')
        .sort((a, b) => new Date(b.consumed_at || b.released_at || b.linked_at || 0) - new Date(a.consumed_at || a.released_at || a.linked_at || 0))
        .slice(0, 20);

    return {
        accounts: [...accountsByEmail.values()].sort((a, b) => a.email.localeCompare(b.email)),
        users: users.sort((a, b) => String(a.display).localeCompare(String(b.display))),
        active_links: links.filter((link) => link.status === 'active'),
        recent_links: recentLinks
    };
}

app.get('/admin/target-raffle-checkout-links', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only' });
        res.json(await loadTargetRaffleCheckoutLinkSnapshot(currentUser.id));
    } catch (error) {
        res.status(500).json({ error: error.message || 'Could not load Target raffle checkout links.' });
    }
});

app.post('/admin/target-raffle-checkout-links', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only' });
        const accountEmail = normalizeTargetRaffleEmail(req.body?.account_email);
        const userId = String(req.body?.user_id || '').trim();
        if (!accountEmail || !userId) return res.status(400).json({ error: 'Choose a winning Target account and website user.' });

        const snapshot = await loadTargetRaffleCheckoutLinkSnapshot(currentUser.id);
        if (!snapshot.accounts.some((account) => account.email === accountEmail)) {
            return res.status(400).json({ error: 'That Target email is not one of your profiles or an enabled extra account.' });
        }
        const selectedUser = snapshot.users.find((user) => String(user.id) === userId);
        if (!selectedUser) return res.status(400).json({ error: 'That website user is unavailable or revoked.' });

        const link = buildTargetRaffleCheckoutLink({
            accountEmail,
            userId,
            linkedBy: currentUser.id
        });
        await setAppSetting(targetRaffleCheckoutLinkKey(accountEmail), link);
        res.json(await loadTargetRaffleCheckoutLinkSnapshot(currentUser.id));
    } catch (error) {
        res.status(500).json({ error: error.message || 'Could not link the next Target raffle checkout.' });
    }
});

app.post('/admin/target-raffle-checkout-links/release', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only' });
        const accountEmail = normalizeTargetRaffleEmail(req.body?.account_email);
        const key = targetRaffleCheckoutLinkKey(accountEmail);
        if (!key) return res.status(400).json({ error: 'Choose a Target account link to remove.' });
        const current = await getAppSetting(key, null);
        const released = releaseTargetRaffleCheckoutLink(current, { releasedBy: currentUser.id });
        if (!released) return res.status(404).json({ error: 'That raffle checkout link is no longer active.' });
        await setAppSetting(key, released);
        res.json(await loadTargetRaffleCheckoutLinkSnapshot(currentUser.id));
    } catch (error) {
        res.status(500).json({ error: error.message || 'Could not remove the Target raffle checkout link.' });
    }
});

app.get('/admin/target-extra-accounts', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only' });
        res.json(await loadTargetExtraAdminSnapshot());
    } catch (error) {
        const status = isTargetExtraMigrationError(error) ? 503 : 500;
        res.status(status).json({
            error: status === 503
                ? 'Install backend/sql/TARGET_EXTRA_ACCOUNTS.sql before using the Target extra-account pool.'
                : (error.message || 'Could not load Target extra accounts.')
        });
    }
});

app.patch('/admin/target-extra-accounts/settings', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only' });
        const requestedLimit = Number.parseInt(req.body?.max_assignments_per_profile, 10);
        if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > MAX_EXTRA_TARGET_ACCOUNTS) {
            return res.status(400).json({ error: `The per-profile limit must be between 1 and ${MAX_EXTRA_TARGET_ACCOUNTS}.` });
        }
        const updateResult = await supabase.from('target_extra_account_settings').upsert({
            setting_key: 'global',
            max_assignments_per_profile: requestedLimit,
            updated_by: currentUser.id,
            updated_at: new Date().toISOString()
        }, { onConflict: 'setting_key' });
        if (updateResult.error) throw updateResult.error;
        res.json(await loadTargetExtraAdminSnapshot());
    } catch (error) {
        const status = isTargetExtraMigrationError(error) ? 503 : 500;
        res.status(status).json({
            error: status === 503
                ? 'Install backend/sql/TARGET_EXTRA_ACCOUNT_ASSIGNMENT_CAP.sql before saving the assignment limit.'
                : (error.message || 'Could not save the Target assignment limit.')
        });
    }
});

app.post('/admin/target-extra-accounts/import', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only' });
        const parsed = parseExtraTargetAccountLines(req.body?.accounts_text || '');
        if (!parsed.valid.length && !parsed.invalid.length && !parsed.duplicateInput.length) {
            return res.status(400).json({ error: 'Paste at least one Target account as email:password.' });
        }
        if (parsed.valid.length > 5000) return res.status(400).json({ error: 'Import at most 5,000 accounts at one time.' });

        const poolResult = await fetchAllSupabaseRows(() => supabase.from('target_extra_accounts').select('login_email'));
        if (poolResult.error) throw poolResult.error;
        const existingPool = new Set((poolResult.data || []).map((row) => normalizeTargetExtraEmail(row.login_email)).filter(Boolean));
        const existingProfiles = await loadTargetEmailsAlreadyInProfiles();
        const duplicatePool = [];
        const duplicateProfiles = [];
        const accepted = [];
        parsed.valid.forEach((account) => {
            if (existingPool.has(account.email)) duplicatePool.push(account.email);
            else if (existingProfiles.has(account.email)) duplicateProfiles.push(account.email);
            else accepted.push(account);
        });

        if (accepted.length) {
            const rows = accepted.map((account) => ({
                login_email: account.email,
                password_encrypted: encrypt(account.password),
                status: 'available',
                created_by: currentUser.id
            }));
            const insertResult = await supabase.from('target_extra_accounts').insert(rows);
            if (insertResult.error) throw insertResult.error;
        }
        res.json({
            inserted: accepted.length,
            skipped_existing_pool: duplicatePool,
            skipped_existing_target_profiles: duplicateProfiles,
            duplicate_input: parsed.duplicateInput,
            invalid: parsed.invalid,
            passwords_returned: false,
            snapshot: await loadTargetExtraAdminSnapshot()
        });
    } catch (error) {
        const status = isTargetExtraMigrationError(error) ? 503 : 500;
        res.status(status).json({ error: status === 503 ? 'Install backend/sql/TARGET_EXTRA_ACCOUNTS.sql first.' : (error.message || 'Could not import Target accounts.') });
    }
});

app.patch('/admin/target-extra-accounts/:id/status', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only' });
        const status = String(req.body?.status || '').trim().toLowerCase();
        if (!['available', 'disabled'].includes(status)) return res.status(400).json({ error: 'Status must be available or disabled.' });
        const updateResult = await supabase.from('target_extra_accounts').update({ status, updated_at: new Date().toISOString() }).eq('id', req.params.id);
        if (updateResult.error) throw updateResult.error;
        if (status === 'disabled') {
            const currentResult = await supabase.from('target_extra_account_assignments').select('user_id').eq('account_id', req.params.id).is('released_at', null);
            if (currentResult.error) throw currentResult.error;
            const releaseResult = await supabase.from('target_extra_account_assignments').update({
                released_at: new Date().toISOString(),
                release_reason: 'account_disabled'
            }).eq('account_id', req.params.id).is('released_at', null);
            if (releaseResult.error) throw releaseResult.error;
            await Promise.all([...(currentResult.data || [])].map((row) => markProfileSyncChanged(row.user_id, ['target'], 'target_extra_account_disabled')));
        }
        res.json(await loadTargetExtraAdminSnapshot());
    } catch (error) {
        const status = isTargetExtraMigrationError(error) ? 503 : 500;
        res.status(status).json({ error: status === 503 ? 'Install backend/sql/TARGET_EXTRA_ACCOUNTS.sql first.' : (error.message || 'Could not update Target account.') });
    }
});

app.post('/admin/target-extra-accounts/distribute', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only' });
        const mode = req.body?.mode === 'new_cycle' ? 'new_cycle' : 'fill';
        const [preferenceResult, poolResult, assignmentResult, settingsResult] = await Promise.all([
            fetchAllSupabaseRows(() => supabase.from('target_extra_account_preferences').select('user_id, opted_in').eq('opted_in', true)),
            fetchAllSupabaseRows(() => supabase.from('target_extra_accounts').select('id, login_email, status').eq('status', 'available')),
            fetchAllSupabaseRows(() => supabase.from('target_extra_account_assignments').select('id, account_id, user_id, template_profile_id, cycle_id, assigned_at, released_at').is('released_at', null)),
            fetchAllSupabaseRows(() => supabase.from('target_extra_account_settings').select('max_assignments_per_profile').eq('setting_key', 'global').limit(1))
        ]);
        const firstError = preferenceResult.error || poolResult.error || assignmentResult.error || settingsResult.error;
        if (firstError) throw firstError;
        const maxAssignmentsPerProfile = clampMaxAssignmentsPerProfile(
            settingsResult.data?.[0]?.max_assignments_per_profile ?? DEFAULT_MAX_ASSIGNMENTS_PER_PROFILE
        );
        const preferences = preferenceResult.data || [];
        const userIds = [...new Set(preferences.map((row) => row.user_id).filter(Boolean))];
        const userResult = userIds.length
            ? await supabase.from('users').select('id, revoked').in('id', userIds)
            : { data: [], error: null };
        if (userResult.error) throw userResult.error;
        const validUsers = new Set((userResult.data || []).filter((user) => !user.revoked).map((user) => String(user.id)));
        const distributionProfiles = await loadTargetExtraDistributionProfiles([...validUsers]);
        const users = preferences
            .filter((preference) => validUsers.has(String(preference.user_id)))
            .map((preference) => ({
                id: preference.user_id,
                profiles: (distributionProfiles.profilesByUser.get(String(preference.user_id)) || []).map((profile) => ({
                    id: profile.id,
                    address_key: profile.address_key
                }))
            }))
            .filter((user) => user.profiles.length);
        const eligibleUserIds = new Set(users.map((row) => String(row.id)));
        const validProfileIds = new Set(users.flatMap((user) => user.profiles.map((profile) => String(profile.id))));
        const availableAccountIds = new Set((poolResult.data || []).map((row) => String(row.id)));
        const currentAssignments = assignmentResult.data || [];
        const staleAssignments = currentAssignments.filter((assignment) =>
            mode === 'new_cycle' ||
            !eligibleUserIds.has(String(assignment.user_id)) ||
            !availableAccountIds.has(String(assignment.account_id)) ||
            !validProfileIds.has(String(assignment.template_profile_id))
        );
        const preservedAssignments = currentAssignments.filter((assignment) => !staleAssignments.includes(assignment));
        const cycleId = uuidv4();
        const plan = planEvenAssignments({
            users,
            accounts: poolResult.data || [],
            currentAssignments: mode === 'new_cycle' ? [] : preservedAssignments,
            cycleId,
            mode,
            maxAssignmentsPerProfile
        });
        const releases = [...staleAssignments, ...plan.release];
        const releaseIds = [...new Set(releases.map((row) => row.id).filter(Boolean))];
        const now = new Date().toISOString();
        for (let index = 0; index < releaseIds.length; index += 200) {
            const result = await supabase.from('target_extra_account_assignments').update({
                released_at: now,
                release_reason: mode === 'new_cycle' ? 'new_assignment_cycle' : 'distribution_rebalanced'
            }).in('id', releaseIds.slice(index, index + 200)).is('released_at', null);
            if (result.error) throw result.error;
        }
        if (plan.create.length) {
            const insertResult = await supabase.from('target_extra_account_assignments').insert(plan.create.map((row) => ({
                ...row,
                assigned_at: now
            })));
            if (insertResult.error) throw insertResult.error;
        }
        const changedUserIds = [...new Set([...releases.map((row) => row.user_id), ...plan.create.map((row) => row.user_id)].filter(Boolean))];
        await Promise.all(changedUserIds.map((userId) => markProfileSyncChanged(userId, ['target'], 'target_extra_accounts_distributed')));
        res.json({
            mode,
            cycle_id: cycleId,
            assigned: plan.create.length,
            preserved: plan.keep.length,
            released: releaseIds.length,
            unassigned: plan.unassignedAccountIds.length,
            max_assignments_per_profile: maxAssignmentsPerProfile,
            counts_by_user: plan.counts,
            snapshot: await loadTargetExtraAdminSnapshot()
        });
    } catch (error) {
        const status = isTargetExtraMigrationError(error) ? 503 : 500;
        res.status(status).json({ error: status === 503 ? 'Install backend/sql/TARGET_EXTRA_ACCOUNTS.sql first.' : (error.message || 'Could not distribute Target accounts.') });
    }
});

app.post("/admin/profile-sync-status/acknowledge", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const userId = String(req.body?.user_id || "").trim();
        const site = normalizeStoreRunSite(req.body?.site || "");
        if (!userId || !site) return res.status(400).json({ error: "Choose one user and one store." });
        if (currentUser.role !== "super_admin") {
            const { data: owned, error: ownedError } = await supabase.from("users").select("id").eq("id", userId).eq("owner_admin_id", currentUser.id).maybeSingle();
            if (ownedError || !owned) return res.status(403).json({ error: "You cannot update this user." });
        }
        const acknowledgedAt = new Date().toISOString();
        const acknowledgedProfileCount = Number.isFinite(Number(req.body?.profile_count)) ? Number(req.body.profile_count) : null;
        const acknowledgedRunEnabled = typeof req.body?.is_enabled === "boolean" ? req.body.is_enabled : null;
        const payload = {
            user_id: userId,
            site,
            acknowledged_at: acknowledgedAt
        };
        if (acknowledgedProfileCount !== null) payload.acknowledged_profile_count = acknowledgedProfileCount;
        if (acknowledgedRunEnabled !== null) payload.acknowledged_run_enabled = acknowledgedRunEnabled;

        let { error } = await supabase.from("profile_sync_status").upsert(payload, { onConflict: "user_id,site" });
        if (error && /acknowledged_profile_count|acknowledged_run_enabled/i.test(String(error.message || ""))) {
            // Backward-compatible fallback until the new migration is installed.
            ({ error } = await supabase.from("profile_sync_status").upsert({
                user_id: userId,
                site,
                acknowledged_at: acknowledgedAt
            }, { onConflict: "user_id,site" }));
        }
        if (error) return res.status(500).json({ error: `${error.message}. Run backend/sql/PROFILE_CHANGE_SYNC_STATUS.sql in Supabase.` });
        res.json({ success: true, user_id: userId, site, acknowledged_at: acknowledgedAt });
    } catch (err) {
        res.status(500).json({ error: err.message || "Could not mark profiles updated" });
    }
});

app.get("/store-run-status", auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const balance = await getUserCreditBalance(req.user_id);
        await reconcileCreditStoreLifecycle(req.user_id, balance);
        const creditLimitExempt = isCreditLimitExemptRole(req.role);
        const statusMap = await loadStoreRunStatusForUsers([req.user_id]);
        const status = statusMap.get(String(req.user_id)) || Object.fromEntries(STORE_RUN_STATUS_SITES.map((site) => [site, false]));
        res.json({
            stores: STORE_RUN_STATUS_SITES.map((site) => ({
                site,
                label: STORE_RUN_STATUS_LABELS[site] || site,
                is_enabled: !!status[site],
                updated_at: status[`${site}_updated_at`] || null
            })),
            credit_balance: balance,
            auto_pause_threshold: CREDIT_AUTO_PAUSE_THRESHOLD,
            reactivation_minimum_balance: STORE_REACTIVATION_MINIMUM_BALANCE,
            can_enable_stores: canRoleActivateStore(balance, req.role),
            credits_needed_for_reactivation: creditsNeededForRoleReactivation(balance, req.role),
            stores_auto_paused: shouldAutoPauseStoresForRole(balance, req.role),
            automatic_credit_purchase_restore: !creditLimitExempt,
            credit_limit_exempt: creditLimitExempt
        });
    } catch (err) {
        res.status(500).json({ error: err.message || "Could not load store run status" });
    }
});

app.put("/store-run-status", auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const site = normalizeStoreRunSite(req.body?.site);
        if (!site) return res.status(400).json({ error: "Invalid store" });
        const isEnabled = !!req.body?.is_enabled;
        const balance = await getUserCreditBalance(req.user_id);
        if (isEnabled && !canRoleActivateStore(balance, req.role)) {
            const creditsNeeded = creditsNeededForRoleReactivation(balance, req.role);
            return res.status(409).json({
                error: `Your balance must be at least ${STORE_REACTIVATION_MINIMUM_BALANCE} credits before you can reactivate a store. Buy ${creditsNeeded} more credit${creditsNeeded === 1 ? '' : 's'}, then try again.`,
                balance,
                credits_needed_for_reactivation: creditsNeeded
            });
        }
        const now = new Date().toISOString();

        const { data: previousStatus } = await supabase
            .from("user_store_run_status")
            .select("is_enabled")
            .eq("user_id", req.user_id)
            .eq("site", site)
            .maybeSingle();

        const { error } = await supabase
            .from("user_store_run_status")
            .upsert({ user_id: req.user_id, site, is_enabled: isEnabled, updated_at: now }, { onConflict: "user_id,site" });
        if (error) return res.status(500).json({ error: error.message });

        // Any explicit user toggle is a manual decision. Remove this store from
        // the automatic-credit-pause list so a later purchase cannot override it.
        await forgetAutomaticallyPausedStore(supabase, req.user_id, site);

        // Turning a store on means the admin must verify/export the currently assigned profiles,
        // even when no profile record itself changed.
        if (isEnabled && !previousStatus?.is_enabled) {
            await markProfileSyncChanged(req.user_id, [site], "store_enabled");
        }

        res.json({ success: true, site, label: STORE_RUN_STATUS_LABELS[site] || site, is_enabled: isEnabled, updated_at: now });
    } catch (err) {
        res.status(500).json({ error: err.message || "Could not update store run status" });
    }
});

app.get("/admin/store-run-status", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const siteFilter = normalizeStoreRunSite(req.query.site || "");
        const userFilter = String(req.query.user_id || "").trim();

        const buildUsersQuery = () => {
            let query = supabase
                .from("users")
                .select("id, email, role, owner_admin_id, discord_username, discord_display_name, discord_user_id")
                .order("email", { ascending: true })
                .order("id", { ascending: true });
            if (currentUser.role !== "super_admin") query = query.eq("owner_admin_id", currentUser.id);
            if (userFilter) query = query.eq("id", userFilter);
            query = applyRequestedCurrentUserExclusion(query, req, currentUser, userFilter, "id");
            return query;
        };

        const { data: users, error: usersError } = await fetchAllSupabaseRows(buildUsersQuery);
        if (usersError) return res.status(500).json({ error: usersError.message });

        const userIds = (users || []).map((u) => u.id);
        const statusMap = await loadStoreRunStatusForUsers(userIds);
        const profileSyncMap = await loadProfileSyncStatus(userIds);

        let assignmentRows = [];
        const exactEmailsByProfileStore = new Map();
        const fallbackEmailsByProfileId = new Map();
        if (userIds.length) {
            const { data: rawProfiles, error: profilesError } = await fetchAllSupabaseRows(() => supabase
                .from("profiles")
                .select("id, user_id, profile_name, account_type, created_at, addresses(email)")
                .in("user_id", userIds)
                .order("id", { ascending: true }));
            if (profilesError) return res.status(500).json({ error: profilesError.message });

            const profilesById = new Map((rawProfiles || []).map((profile) => [String(profile.id), profile]));
            const storeSetsByProfileId = new Map();
            const addStoreForProfile = (profileId, store) => {
                const id = String(profileId || "");
                const cleanStore = normalizeProfileAccountType(store);
                if (!id || !cleanStore || cleanStore === "raffle" || !STORE_RUN_STATUS_SITES.includes(cleanStore)) return;
                if (!storeSetsByProfileId.has(id)) storeSetsByProfileId.set(id, new Set());
                storeSetsByProfileId.get(id).add(cleanStore);
            };
            const addEmailToSet = (map, key, email) => {
                const cleanEmail = String(email || "").trim().toLowerCase();
                if (!key || !cleanEmail || !/^\S+@\S+\.\S+$/.test(cleanEmail)) return;
                if (!map.has(key)) map.set(key, new Set());
                map.get(key).add(cleanEmail);
            };
            const addStoreEmailForProfile = (profileId, store, email) => {
                const id = String(profileId || "");
                const cleanStore = normalizeProfileAccountType(store);
                if (!id || !cleanStore || !STORE_RUN_STATUS_SITES.includes(cleanStore)) return;
                addEmailToSet(exactEmailsByProfileStore, `${id}:${cleanStore}`, email);
            };

            (rawProfiles || []).forEach((profile) => {
                addStoreForProfile(profile.id, profile.account_type || "general");
                addEmailToSet(fallbackEmailsByProfileId, String(profile.id || ''), profile.addresses?.[0]?.email);
            });

            try {
                const { data: assignmentData, error: assignmentError } = await fetchAllSupabaseRows(() => supabase
                    .from("profile_store_assignments")
                    .select("profile_id, user_id, store")
                    .in("user_id", userIds)
                    .order("profile_id", { ascending: true }));
                if (!assignmentError) {
                    (assignmentData || []).forEach((row) => addStoreForProfile(row.profile_id, row.store));
                }
            } catch (_) {
                // Older deployments may not have profile_store_assignments yet.
            }

            try {
                const { data: credentialData, error: credentialError } = await fetchAllSupabaseRowsInBatches(
                    Array.from(profilesById.keys()),
                    (profileIds) => supabase
                        .from("profile_store_credentials")
                        .select("profile_id, store, login_email")
                        .in("profile_id", profileIds)
                        .order("profile_id", { ascending: true })
                );
                if (!credentialError) {
                    (credentialData || []).forEach((row) => {
                        addStoreForProfile(row.profile_id, row.store);
                        addStoreEmailForProfile(row.profile_id, row.store, row.login_email);
                    });
                }
            } catch (_) {
                // Older deployments may not have profile_store_credentials yet.
            }

            let accountRows = [];
            try {
                const primary = await fetchAllSupabaseRowsInBatches(
                    Array.from(profilesById.keys()),
                    (profileIds) => supabase
                        .from("accounts")
                        .select("profile_id, provider, account_type, login_email")
                        .in("profile_id", profileIds)
                        .order("profile_id", { ascending: true })
                );
                if (!primary.error) accountRows = primary.data || [];
                else {
                    // Some accounts schemas only have provider; account_type is optional.
                    const fallback = await fetchAllSupabaseRowsInBatches(
                        Array.from(profilesById.keys()),
                        (profileIds) => supabase
                            .from("accounts")
                            .select("profile_id, provider, login_email")
                            .in("profile_id", profileIds)
                            .order("profile_id", { ascending: true })
                    );
                    if (!fallback.error) accountRows = fallback.data || [];
                }
            } catch (_) {
                try {
                    const { data: accountData, error: accountError } = await fetchAllSupabaseRowsInBatches(
                        Array.from(profilesById.keys()),
                        (profileIds) => supabase
                            .from("accounts")
                            .select("profile_id, provider, login_email")
                            .in("profile_id", profileIds)
                            .order("profile_id", { ascending: true })
                    );
                    if (!accountError) accountRows = accountData || [];
                } catch (_) {}
            }
            accountRows.forEach((row) => {
                const profileId = String(row.profile_id || "");
                const store = row.provider || row.account_type;
                addStoreForProfile(profileId, store);
                addStoreEmailForProfile(profileId, store, row.login_email);
                addEmailToSet(fallbackEmailsByProfileId, profileId, row.login_email);
            });

            assignmentRows = (rawProfiles || []).map((profile) => {
                const stores = Array.from(storeSetsByProfileId.get(String(profile.id)) || []);
                return {
                    profile_id: profile.id,
                    profile_name: profile.profile_name || "",
                    user_id: profile.user_id,
                    stores: stores.length ? stores : [normalizeProfileAccountType(profile.account_type || "general")],
                    updated_at: profile.created_at || null,
                    created_at: profile.created_at || null
                };
            });
        }

        const profileCounts = new Map();
        const profileUpdated = new Map();
        assignmentRows.forEach((row) => {
            const userId = String(row.user_id || "");
            const current = profileCounts.get(userId) || Object.fromEntries(STORE_RUN_STATUS_SITES.map((site) => [site, 0]));
            const updated = profileUpdated.get(userId) || Object.fromEntries(STORE_RUN_STATUS_SITES.map((site) => [site, null]));
            [...new Set(row.stores || [])].forEach((store) => {
                if (!STORE_RUN_STATUS_SITES.includes(store)) return;
                current[store] = (current[store] || 0) + 1;
                const changedAt = row.updated_at || row.created_at || null;
                if (changedAt && (!updated[store] || new Date(changedAt) > new Date(updated[store]))) updated[store] = changedAt;

            });
            profileCounts.set(userId, current);
            profileUpdated.set(userId, updated);
        });

        const profileAccountsByUserStore = buildProfileAccountsByUserStore(
            assignmentRows,
            exactEmailsByProfileStore,
            fallbackEmailsByProfileId
        );

        const usersOut = (users || []).map((user) => {
            const status = statusMap.get(String(user.id)) || Object.fromEntries(STORE_RUN_STATUS_SITES.map((site) => [site, false]));
            const counts = profileCounts.get(String(user.id)) || Object.fromEntries(STORE_RUN_STATUS_SITES.map((site) => [site, 0]));
            const updated = profileUpdated.get(String(user.id)) || Object.fromEntries(STORE_RUN_STATUS_SITES.map((site) => [site, null]));
            return {
                id: user.id,
                email: user.email,
                role: user.role,
                user_display: formatDiscordDisplayName(user),
                owner_admin_id: user.owner_admin_id,
                stores: STORE_RUN_STATUS_SITES
                    .filter((site) => !siteFilter || site === siteFilter)
                    .map((site) => {
                        const sync = profileSyncMap.get(`${user.id}:${site}`) || {
                            changed_at: null,
                            acknowledged_at: null,
                            change_reason: null,
                            acknowledged_profile_count: null,
                            acknowledged_run_enabled: null,
                            changed_since_acknowledged: false
                        };
                        const currentCount = counts[site] || 0;
                        const currentEnabled = !!status[site];
                        const runChangedAt = status[`${site}_updated_at`] || null;
                        const newestProfileAt = updated[site] || null;
                        const newerThanAcknowledged = (value) => !!value && (!sync.acknowledged_at || new Date(value) > new Date(sync.acknowledged_at));
                        const countChanged = sync.acknowledged_profile_count !== null && Number(sync.acknowledged_profile_count) !== Number(currentCount);
                        const enabledChanged = sync.acknowledged_run_enabled !== null && Boolean(sync.acknowledged_run_enabled) !== currentEnabled;
                        const enabledNeedsInitialSync = currentEnabled && !sync.acknowledged_at;
                        const changedSinceAcknowledged = Boolean(
                            sync.changed_since_acknowledged ||
                            newerThanAcknowledged(newestProfileAt) ||
                            (currentEnabled && newerThanAcknowledged(runChangedAt)) ||
                            countChanged ||
                            enabledChanged ||
                            enabledNeedsInitialSync
                        );
                        return {
                            site,
                            label: STORE_RUN_STATUS_LABELS[site] || site,
                            is_enabled: currentEnabled,
                            updated_at: runChangedAt,
                            profile_count: currentCount,
                            profile_accounts: userFilter ? (profileAccountsByUserStore.get(`${user.id}:${site}`) || []) : [],
                            // profile_sync_status.changed_at is written on every save. Prefer it
                            // over the original profile creation date shown by legacy rows.
                            profile_updated_at: sync.changed_at || newestProfileAt,
                            ...sync,
                            changed_since_acknowledged: changedSinceAcknowledged
                        };
                    })
            };
        });

        const summary = {};
        STORE_RUN_STATUS_SITES.forEach((site) => {
            summary[site] = usersOut.filter((user) => (user.stores || []).some((store) => store.site === site && store.is_enabled)).length;
        });

        res.json({
            current_user: { id: currentUser.id, role: currentUser.role },
            stores: STORE_RUN_STATUS_SITES.map((site) => ({ site, label: STORE_RUN_STATUS_LABELS[site] || site })),
            users: usersOut,
            summary
        });
    } catch (err) {
        res.status(500).json({ error: err.message || "Could not load admin store run status" });
    }
});


function normalizeTargetProfileTrackerText(value = '') {
    return cleanFieldValue(value).toLowerCase().replace(/[^a-z0-9@._+-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function classifyTargetProfileWebhook(payload = {}) {
    const { embed, fields } = buildFieldMapFromEmbeds(payload || {});
    const title = cleanFieldValue(embed?.title || payload?.title || '');
    const description = cleanFieldValue(embed?.description || payload?.description || payload?.message || '');
    const titleLower = title.toLowerCase();
    const descriptionLower = description.toLowerCase();
    const accountEmail = extractEmail(fields.account || fields.email || payload?.account || payload?.email || '');
    const profileName = cleanFieldValue(fields.profile || fields['profile name'] || payload?.profile || payload?.profile_name || '');
    const orderId = cleanFieldValue(fields['order id'] || fields.order || payload?.order_id || payload?.order_number || '');
    const combined = `${titleLower} ${descriptionLower}`;

    let category = '';
    let reason = title || 'Checkout event';
    if (/successful checkout|checkout success|successfully checked out/.test(combined)) {
        category = 'success';
        reason = 'Successful checkout';
    } else if (/reseller/.test(combined)) {
        category = 'reseller';
        reason = title || 'Reseller cancellation';
    } else if (/cancel|declin|error|fail|unable|unsuccessful/.test(combined)) {
        // Target/Shikari cancellations usually provide an Order ID when Target accepted the order
        // before canceling it. Keep reseller as its own higher-priority bucket; every other error
        // that produced an Order ID belongs in the Order ID bucket. Errors without an Order ID are Other.
        category = orderId ? 'order_id' : 'other';
        reason = title || description || 'Other checkout error';
    }

    return { category, reason, accountEmail, profileName, orderId, title, description };
}


function normalizeTargetAddressPart(value = '') {
    return cleanFieldValue(value).toLowerCase().replace(/\s+/g, ' ').trim();
}

function extractTargetProfileNumber(value = '') {
    const text = normalizeTargetProfileTrackerText(value);
    const match = text.match(/(?:^|\b)target\s*(?:profile\s*)?(?:#\s*)?(\d{1,6})(?:\b|$)/i) || text.match(/(?:^|\s)(\d{1,6})(?:\s|$)/);
    return match ? String(Number(match[1])) : '';
}

function targetPhysicalAddressKey(address = {}) {
    const p = targetBaseStreetParts(address);
    return [p.house, p.street_compact, p.city, p.state, p.zip].join('|');
}

function targetPhysicalAddressLabel(address = {}) {
    const p = targetBaseStreetParts(address);
    const street = [p.house, p.street].filter(Boolean).join(' ');
    const locality = [cleanFieldValue(address.city || ''), cleanFieldValue(address.state || ''), cleanFieldValue(address.zip || '')].filter(Boolean).join(', ');
    return [street || cleanFieldValue(address.address1 || ''), locality].filter(Boolean).join(' · ');
}

function profileTargetLastModifiedMs(profile = {}) {
    const address = profile.addresses?.[0] || {};
    return Math.max(
        new Date(address.updated_at || address.created_at || 0).getTime() || 0,
        new Date(profile.updated_at || profile.created_at || 0).getTime() || 0
    );
}

function targetAddressFingerprint(address = {}) {
    const canonical = [
        normalizeTargetAddressPart(address.address1),
        normalizeTargetAddressPart(address.address2),
        normalizeTargetAddressPart(address.city),
        normalizeTargetAddressPart(address.state),
        normalizeTargetAddressPart(address.zip)
    ].join('|');
    return crypto.createHash('sha256').update(canonical).digest('hex');
}

function classifyTargetAddressPattern(address = {}) {
    const line1 = normalizeTargetAddressPart(address.address1);
    const line2 = normalizeTargetAddressPart(address.address2);
    const combined = `${line1} ${line2}`.trim();
    let secondary_type = 'none';
    if (/\b(apt|apartment)\b/.test(combined)) secondary_type = 'apartment';
    else if (/\b(unit)\b/.test(combined)) secondary_type = 'unit';
    else if (/\b(suite|ste)\b/.test(combined)) secondary_type = 'suite';
    else if (/\b(floor|fl)\b/.test(combined)) secondary_type = 'floor';
    else if (/\b(building|bldg)\b/.test(combined)) secondary_type = 'building';
    else if (/\b(room|rm)\b/.test(combined)) secondary_type = 'room';
    else if (line2) secondary_type = 'other_secondary';

    const secondary_location = line2 ? 'line2' : (secondary_type !== 'none' ? 'line1' : 'none');
    const pattern_key = `${secondary_location}:${secondary_type}`;
    const locationLabel = secondary_location === 'line2' ? 'Line 2' : secondary_location === 'line1' ? 'Line 1' : 'No secondary';
    const typeLabel = {
        none: 'address', apartment: 'apartment', unit: 'unit', suite: 'suite', floor: 'floor',
        building: 'building', room: 'room', other_secondary: 'other secondary'
    }[secondary_type] || secondary_type;
    return {
        pattern_key,
        pattern_label: secondary_type === 'none' ? 'Single-line / no secondary address' : `${locationLabel}: ${typeLabel}`,
        secondary_type,
        secondary_location,
        has_line2: !!line2
    };
}

function targetAddressHistoryTableMissing(error) {
    const msg = String(error?.message || error || '');
    return error?.code === '42P01' || /target_profile_address_(versions|events).*does not exist/i.test(msg);
}

async function syncTargetAddressVersion({ userId, profileId, address, effectiveAt = null, forceNewVersion = false }) {
    if (!userId || !profileId || !address) return { version: null, unavailable: false };
    const fingerprint = targetAddressFingerprint(address);
    const pattern = classifyTargetAddressPattern(address);
    const at = effectiveAt || new Date().toISOString();
    const { data: active, error: activeError } = await supabase
        .from('target_profile_address_versions')
        .select('*')
        .eq('user_id', userId)
        .eq('profile_id', profileId)
        .is('valid_to', null)
        .order('valid_from', { ascending: false })
        .limit(1)
        .maybeSingle();
    if (activeError) {
        if (targetAddressHistoryTableMissing(activeError)) return { version: null, unavailable: true };
        throw activeError;
    }
    if (active?.address_fingerprint === fingerprint && !forceNewVersion) {
        // Never rewrite an existing version's start date during a dashboard read. `at` can be the
        // profile's original timestamp when the addresses table has no updated_at trigger, which
        // previously backdated a freshly saved address and prevented standby from activating.
        return { version: active, unavailable: false };
    }
    if (active?.id) {
        const { error: closeError } = await supabase
            .from('target_profile_address_versions')
            .update({ valid_to: at })
            .eq('id', active.id);
        if (closeError && !targetAddressHistoryTableMissing(closeError)) throw closeError;
    }
    const { data: created, error: insertError } = await supabase
        .from('target_profile_address_versions')
        .insert({
            user_id: userId,
            profile_id: profileId,
            address_fingerprint: fingerprint,
            address1: cleanFieldValue(address.address1 || ''),
            address2: cleanFieldValue(address.address2 || ''),
            city: cleanFieldValue(address.city || ''),
            state: cleanFieldValue(address.state || ''),
            zip: cleanFieldValue(address.zip || ''),
            pattern_key: pattern.pattern_key,
            pattern_label: pattern.pattern_label,
            secondary_type: pattern.secondary_type,
            secondary_location: pattern.secondary_location,
            valid_from: at,
            valid_to: null
        })
        .select('*')
        .single();
    if (insertError) {
        if (targetAddressHistoryTableMissing(insertError)) return { version: null, unavailable: true };
        throw insertError;
    }
    return { version: created, unavailable: false };
}

async function recordTargetProfileAddressOutcome({ payload, resolvedUser, webhookLogId, eventAt = null }) {
    if (!resolvedUser?.id || !payload || !webhookLogId) return null;
    const parsed = classifyTargetProfileWebhook(payload);
    if (!parsed.category) return null;
    const site = normalizeProfileAccountType(cleanFieldValue(buildFieldMapFromEmbeds(payload || {})?.fields?.site || payload?.site || ''));
    if (site !== 'target') return null;

    const profiles = await getUserProfilesWithRelations(resolvedUser.id);
    const targetProfiles = (profiles || []).filter((profile) => profileAssignedStores(profile).map(normalizeProfileAccountType).includes('target'));
    const profile = resolveOwnedTargetProfile(buildTargetProfileOwnershipIndex(targetProfiles), parsed, {
        // resolvedUser was established before this function is called. Profile-name recovery is
        // therefore limited to that one user's unique Target profiles and can never jump users.
        allowProfileFallback: true,
        allowProfileFallbackWhenEmailUnmatched: true
    });
    if (!profile) return null;

    const address = profile.addresses?.[0] || {};
    const versionResult = await syncTargetAddressVersion({ userId: resolvedUser.id, profileId: profile.id, address, effectiveAt: eventAt || new Date().toISOString() });
    if (versionResult.unavailable || !versionResult.version?.id) return { unavailable: true };

    const { error } = await supabase.from('target_profile_address_events').upsert({
        webhook_log_id: String(webhookLogId),
        user_id: resolvedUser.id,
        profile_id: profile.id,
        address_version_id: versionResult.version.id,
        event_at: eventAt || new Date().toISOString(),
        category: parsed.category,
        reason: parsed.reason || '',
        order_id: parsed.orderId || '',
        account_email: parsed.accountEmail || extractEmail(address.email || ''),
        profile_name: profile.profile_name || parsed.profileName || ''
    }, { onConflict: 'webhook_log_id' });
    if (error && !targetAddressHistoryTableMissing(error)) throw error;
    return { profile_id: profile.id, category: parsed.category, version_id: versionResult.version.id, unavailable: !!error };
}

function pokemonCenterProfileHealthTableMissing(error) {
    const message = String(error?.message || error || '');
    return error?.code === '42P01' || (
        /pokemon_center_profile_events/i.test(message) && /does not exist|could not find|schema cache|relation/i.test(message)
    );
}

async function recordPokemonCenterProfileOutcome({ payload, resolvedUser, webhookLogId, eventAt = null, profiles = null }) {
    if (!resolvedUser?.id || !payload || !webhookLogId) return null;
    const parsed = classifyPokemonCenterProfileWebhook(payload);
    if (!parsed.category) return null;

    const allProfiles = Array.isArray(profiles) ? profiles : await getUserProfilesWithRelations(resolvedUser.id);
    const pokemonProfiles = (allProfiles || []).filter((profile) =>
        profileAssignedStores(profile).map(normalizeProfileAccountType).includes('pokemoncenter')
    );
    const profileIndex = buildPokemonCenterProfileIndex(pokemonProfiles);
    const profile = Object.hasOwn(resolvedUser, 'pokemon_checkout_profile_id')
        ? profileIndex.byId.get(String(resolvedUser.pokemon_checkout_profile_id || ''))
        : resolveOwnedPokemonCenterProfile(profileIndex, parsed);
    if (!profile) return null;

    const { error } = await supabase.from('pokemon_center_profile_events').upsert({
        webhook_log_id: String(webhookLogId),
        user_id: resolvedUser.id,
        profile_id: profile.id,
        event_at: eventAt || new Date().toISOString(),
        category: parsed.category,
        reason: String(parsed.reason || '').slice(0, 1000),
        order_id: parsed.orderId || '',
        account_email: parsed.accountEmail || '',
        profile_name: profile.profile_name || parsed.profileName || '',
        product: parsed.product || '',
        sku: parsed.sku || ''
    }, { onConflict: 'webhook_log_id' });
    if (error && !pokemonCenterProfileHealthTableMissing(error)) throw error;
    return { profile_id: profile.id, category: parsed.category, unavailable: !!error };
}

async function recordPokemonCenterProfileChanges({ userId, profiles = [], reason = 'profile_updated' }) {
    const rows = (profiles || []).map((profile) => ({
        webhook_log_id: `profile-change:${crypto.randomUUID()}`,
        user_id: userId,
        profile_id: profile.id,
        event_at: new Date().toISOString(),
        category: 'profile_changed',
        reason,
        order_id: '',
        account_email: extractEmail(profile.addresses?.[0]?.email || ''),
        profile_name: profile.profile_name || '',
        product: '',
        sku: ''
    }));
    if (!rows.length) return { inserted: 0, unavailable: false };
    let inserted = 0;
    for (let index = 0; index < rows.length; index += 250) {
        const batch = rows.slice(index, index + 250);
        const { error } = await supabase.from('pokemon_center_profile_events').insert(batch);
        if (error) {
            if (pokemonCenterProfileHealthTableMissing(error)) return { inserted, unavailable: true };
            throw error;
        }
        inserted += batch.length;
    }
    return { inserted, unavailable: false };
}

async function loadHistoricalPokemonCenterProfileEvents({ userId, profiles = [], since }) {
    if (!userId || !profiles.length) return { eventsByProfile: new Map(), matched: 0 };
    const profileIndex = buildPokemonCenterProfileIndex(profiles);
    const eventsByProfile = new Map(profiles.map((profile) => [String(profile.id), []]));
    const seenByProfile = new Map(profiles.map((profile) => [String(profile.id), new Set()]));

    // Historical webhooks do not contain a user_id. Before using one, require the Stellar Profile
    // name to identify exactly one website owner across every Pokémon Center profile. Duplicate
    // names across users are skipped instead of risking another user's checkout being exposed.
    const [allProfilesResult, assignmentResult] = await Promise.all([
        fetchAllSupabaseRows(() => supabase.from('profiles').select('id,user_id,profile_name,account_type')),
        fetchAllSupabaseRows(() => supabase.from('profile_store_assignments').select('profile_id,user_id,store').eq('store', 'pokemoncenter'))
            .catch(() => ({ data: [], error: null }))
    ]);
    if (allProfilesResult.error) throw allProfilesResult.error;
    const assignedPokemonIds = new Set((assignmentResult.data || []).map((row) => String(row.profile_id || '')));
    const ownersByName = new Map();
    for (const row of allProfilesResult.data || []) {
        if (normalizeProfileAccountType(row.account_type || '') !== 'pokemoncenter' && !assignedPokemonIds.has(String(row.id || ''))) continue;
        const name = normalizePokemonCenterIdentity(row.profile_name || '');
        if (!name) continue;
        if (!ownersByName.has(name)) ownersByName.set(name, new Set());
        ownersByName.get(name).add(String(row.user_id || ''));
    }

    const logGroups = await Promise.all([
        getWebhookLogEntries({ limit: 20000, type: 'checkout', site: 'pokemon', from: since }),
        getWebhookLogEntries({ limit: 20000, type: 'checkout', site: 'pokemoncenter', from: since })
    ]);
    const logs = dedupeWebhookRows(logGroups.flat());
    let matched = 0;
    for (const log of logs) {
        const parsed = classifyPokemonCenterProfileWebhook(log.payload || {});
        if (!parsed.category) continue;
        const normalizedName = normalizePokemonCenterIdentity(parsed.profileName || '');
        if (!normalizedName) continue;
        const owners = ownersByName.get(normalizedName) || new Set();
        if (owners.size !== 1 || !owners.has(String(userId))) continue;
        const profile = resolveOwnedPokemonCenterProfile(profileIndex, parsed);
        if (!profile) continue;
        const profileId = String(profile.id);
        const event = {
            id: String(log.id || ''),
            webhook_log_id: String(log.id || ''),
            event_at: log.created_at,
            created_at: log.created_at,
            category: parsed.category,
            reason: parsed.reason || '',
            order_id: parsed.orderId || log.external_order_id || '',
            account_email: parsed.accountEmail || '',
            profile_name: profile.profile_name || parsed.profileName || '',
            product: parsed.product || log.product || '',
            sku: parsed.sku || log.sku || ''
        };
        if (addPokemonCenterEvent(eventsByProfile.get(profileId), event, seenByProfile.get(profileId))) matched += 1;
    }
    return { eventsByProfile, matched };
}

function summarizeTargetProfileEvents(events = []) {
    const summary = { success: 0, reseller: 0, order_id: 0, other: 0, total: 0 };
    const lastByCategory = {};
    for (const event of events) {
        if (!event?.category || !Object.prototype.hasOwnProperty.call(summary, event.category)) continue;
        summary[event.category] += 1;
        summary.total += 1;
        if (!lastByCategory[event.category]) lastByCategory[event.category] = event.created_at;
    }
    const latest = events[0] || null;
    return { ...summary, lastByCategory, latest };
}

function targetAddressPoolSettingKey(userId) {
    return `target_address_pool:${userId}`;
}

function profileAddressPoolSettingKey(userId, store = 'target') {
    const normalizedStore = normalizeProfileAccountType(store || 'target');
    return normalizedStore === 'pokemoncenter'
        ? `pokemoncenter_address_pool:${userId}`
        : targetAddressPoolSettingKey(userId);
}

function supportedAddressToolStore(value = 'target') {
    const store = normalizeProfileAccountType(value || 'target');
    return ['target', 'pokemoncenter'].includes(store) ? store : '';
}

function addressToolStoreLabel(store = 'target') {
    return store === 'pokemoncenter' ? 'Pokémon Center' : 'Target';
}

function buildPhysicalAddressDistribution(profiles = [], savedAddressPool = []) {
    const physicalGroups = [];
    for (const entry of Array.isArray(savedAddressPool) ? savedAddressPool : []) {
        const sampleAddress = {
            address1: cleanFieldValue(entry.address1 || ''), address2: cleanFieldValue(entry.address2 || ''),
            city: cleanFieldValue(entry.city || ''), state: cleanFieldValue(entry.state || ''), zip: cleanFieldValue(entry.zip || '')
        };
        const existingGroup = physicalGroups.find((item) => (item.match_addresses || [item.sample_address])
            .some((candidate) => sameTargetPhysicalAddress(candidate, sampleAddress)));
        if (existingGroup) {
            existingGroup.match_addresses.push(sampleAddress);
            existingGroup.pool_ids.push(entry.id || '');
            continue;
        }
        physicalGroups.push({
            group_key: targetPhysicalAddressKey(entry || {}),
            pool_id: entry.id || '',
            pool_ids: [entry.id || ''],
            is_saved_pool: true,
            label: entry.label || targetPhysicalAddressLabel(entry || {}),
            sample_address: sampleAddress,
            match_addresses: [sampleAddress],
            profile_ids: [], profile_names: [], emails: [], variants: new Map()
        });
    }
    for (const profile of Array.isArray(profiles) ? profiles : []) {
        const address = profile.addresses?.[0] || {};
        const comparableAddress = {
            address1: cleanFieldValue(address.address1 || ''), address2: cleanFieldValue(address.address2 || ''),
            city: cleanFieldValue(address.city || ''), state: cleanFieldValue(address.state || ''), zip: cleanFieldValue(address.zip || '')
        };
        let group = physicalGroups.find((item) => (item.match_addresses || [item.sample_address])
            .some((candidate) => sameTargetPhysicalAddress(candidate, comparableAddress)));
        if (!group) {
            group = {
                group_key: targetPhysicalAddressKey(address),
                pool_id: '', pool_ids: [], is_saved_pool: false,
                label: targetPhysicalAddressLabel(address),
                sample_address: comparableAddress,
                match_addresses: [comparableAddress],
                profile_ids: [], profile_names: [], emails: [], variants: new Map()
            };
            physicalGroups.push(group);
        } else {
            group.match_addresses.push(comparableAddress);
        }
        group.profile_ids.push(profile.id);
        group.profile_names.push(profile.profile_name || '');
        group.emails.push(extractEmail(address.email || ''));
        const variant = [cleanFieldValue(address.address1 || ''), cleanFieldValue(address.address2 || '')].filter(Boolean).join(' | ') || '(blank)';
        group.variants.set(variant, (group.variants.get(variant) || 0) + 1);
    }
    const addressDistribution = addZipScopedIdealCounts(physicalGroups).map((group) => ({
        group_key: group.group_key,
        pool_id: group.pool_id || '',
        is_saved_pool: Boolean(group.is_saved_pool),
        label: group.label,
        sample_address: group.sample_address,
        zip: group.zip || normalizeFiveDigitZip(group.sample_address?.zip || ''),
        zip_profile_count: Number(group.zip_profile_count || 0),
        zip_address_count: Number(group.zip_address_count || 0),
        actual_count: Number(group.actual_count || 0),
        ideal_count: Number(group.ideal_count || 0),
        delta: Number(group.delta || 0),
        profile_ids: group.profile_ids,
        profile_names: group.profile_names,
        variants: [...group.variants.entries()].map(([address, count]) => ({ address, count })).sort((a, b) => b.count - a.count || a.address.localeCompare(b.address))
    }));
    return {
        addressDistribution,
        nextUnderfilledAddress: addressDistribution.filter((row) => row.delta < 0).sort((a, b) => a.delta - b.delta || a.actual_count - b.actual_count)[0] || null
    };
}

app.post('/target-address-pool', auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const store = supportedAddressToolStore(req.body?.store || 'target');
        if (!store) return res.status(400).json({ error: 'Address distribution is available only for Target and Pokémon Center profiles.' });
        const entry = {
            id: crypto.randomUUID(),
            label: cleanFieldValue(req.body?.label || ''),
            address1: cleanFieldValue(req.body?.address1 || ''),
            address2: cleanFieldValue(req.body?.address2 || ''),
            city: cleanFieldValue(req.body?.city || ''),
            state: cleanFieldValue(req.body?.state || ''),
            zip: cleanFieldValue(req.body?.zip || '')
        };
        if (!entry.address1) return res.status(400).json({ error: 'Address line 1 is required.' });
        const key = profileAddressPoolSettingKey(req.user_id, store);
        const current = await getAppSetting(key, []);
        const pool = Array.isArray(current) ? current : [];
        const existing = pool.find((item) => sameTargetPhysicalAddress(item || {}, entry));
        if (existing) return res.json({ ok: true, item: existing, duplicate: true, items: pool });
        pool.push(entry);
        await setAppSetting(key, pool.slice(0, 100));
        res.json({ ok: true, store, item: entry, items: pool });
    } catch (err) { res.status(500).json({ error: err.message || String(err) }); }
});

app.delete('/target-address-pool/:id', auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const store = supportedAddressToolStore(req.query?.store || 'target');
        if (!store) return res.status(400).json({ error: 'Address distribution is available only for Target and Pokémon Center profiles.' });
        const key = profileAddressPoolSettingKey(req.user_id, store);
        const current = await getAppSetting(key, []);
        const currentPool = Array.isArray(current) ? current : [];
        const selected = currentPool.find((item) => String(item?.id || '') === String(req.params.id || ''));
        const pool = currentPool.filter((item) => selected
            ? !sameTargetPhysicalAddress(selected, item || {})
            : String(item?.id || '') !== String(req.params.id || ''));
        await setAppSetting(key, pool);
        res.json({ ok: true, store, items: pool });
    } catch (err) { res.status(500).json({ error: err.message || String(err) }); }
});

function targetAddressBalanceResponse(plan = {}, applied = false) {
    return {
        success: true,
        applied,
        zip: plan.zip,
        eligible_count: plan.eligible_count,
        destination_count: plan.destination_count,
        changed_count: plan.changed_count,
        unchanged_count: plan.unchanged_count,
        distribution: (plan.distribution || []).map((row) => ({
            index: row.index,
            address: row.address,
            profile_count: row.profile_count,
            changed_count: row.changed_count
        }))
    };
}

// Build and apply a shipping-address distribution for exactly one five-digit ZIP at a time.
// The action is always scoped to the signed-in user's own Target profiles. Separate billing fields,
// identity/contact fields, payment data, credentials, and profiles in every other ZIP stay untouched.
app.post('/target-address-balance', auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const store = supportedAddressToolStore(req.body?.store || 'target');
        if (!store) return res.status(400).json({ error: 'Address distribution is available only for Target and Pokémon Center profiles.' });
        const storeLabel = addressToolStoreLabel(store);
        const selectedZip = normalizeFiveDigitZip(req.body?.zip || '');
        if (!selectedZip) return res.status(400).json({ error: 'Choose a valid five-digit ZIP code.' });

        const allProfiles = await getUserProfilesWithRelations(req.user_id);
        const storeProfiles = (allProfiles || []).filter((profile) =>
            profileAssignedStores(profile).map(normalizeProfileAccountType).includes(store)
        );
        const plan = buildZipAddressBalancePlan({
            profiles: storeProfiles,
            addresses: req.body?.addresses,
            zip: selectedZip,
            storeLabel
        });

        const previewOnly = req.body?.preview !== false;
        if (previewOnly) return res.json(targetAddressBalanceResponse(plan, false));
        if (normalizeFiveDigitZip(req.body?.confirm_zip || '') !== selectedZip) {
            return res.status(400).json({ error: `Confirm ZIP ${selectedZip} before applying this address change.` });
        }

        const changedAssignments = plan.assignments.filter((assignment) => assignment.changed);
        const byDestination = new Map();
        for (const assignment of changedAssignments) {
            if (!byDestination.has(assignment.destination_index)) byDestination.set(assignment.destination_index, []);
            byDestination.get(assignment.destination_index).push(String(assignment.profile_id));
        }

        let updatedCount = 0;
        for (const [destinationIndex, profileIds] of byDestination.entries()) {
            const address = plan.destinations[destinationIndex];
            for (let i = 0; i < profileIds.length; i += 75) {
                const { data, error } = await supabase
                    .from('addresses')
                    .update({
                        address1: address.address1,
                        address2: address.address2,
                        city: address.city,
                        state: address.state,
                        zip: address.zip
                    })
                    .in('profile_id', profileIds.slice(i, i + 75))
                    .select('profile_id');
                if (error) throw error;
                updatedCount += (data || []).length;
            }
        }
        if (updatedCount !== changedAssignments.length) {
            throw new Error(`Updated ${updatedCount} of ${changedAssignments.length} planned ${storeLabel} profiles. Run the same ZIP balance again to finish safely.`);
        }

        const changedIds = new Set(changedAssignments.map((assignment) => String(assignment.profile_id)));
        const changedProfiles = storeProfiles.filter((profile) => changedIds.has(String(profile.id)));
        const changedTargetProfiles = changedProfiles.filter((profile) =>
            profileAssignedStores(profile).map(normalizeProfileAccountType).includes('target')
        );
        const changedPokemonProfiles = changedProfiles.filter((profile) =>
            profileAssignedStores(profile).map(normalizeProfileAccountType).includes('pokemoncenter')
        );
        if (changedTargetProfiles.length) {
            const assignmentByProfile = new Map(changedAssignments.map((assignment) => [String(assignment.profile_id), assignment]));
            for (let i = 0; i < changedTargetProfiles.length; i += 10) {
                await Promise.all(changedTargetProfiles.slice(i, i + 10).map((profile) =>
                    syncTargetAddressVersion({
                        userId: req.user_id,
                        profileId: profile.id,
                        address: assignmentByProfile.get(String(profile.id))?.address || profile.addresses?.[0] || {},
                        forceNewVersion: true
                    }).catch((error) => {
                        console.error('Target profile change marker failed after ZIP balance:', error.message || error);
                    })
                ));
            }
        }
        if (changedPokemonProfiles.length) {
            await recordPokemonCenterProfileChanges({
                userId: req.user_id,
                profiles: changedPokemonProfiles,
                reason: 'pokemoncenter_zip_addresses_balanced'
            }).catch((error) => {
                console.error('Pokémon Center profile change marker failed after ZIP balance:', error.message || error);
            });
        }

        // Make the entered addresses the planning pool for this ZIP while preserving every other ZIP.
        const settingKey = profileAddressPoolSettingKey(req.user_id, store);
        const currentPoolRaw = await getAppSetting(settingKey, []).catch(() => []);
        const currentPool = Array.isArray(currentPoolRaw) ? currentPoolRaw : [];
        const selectedZipPool = currentPool.filter((item) => normalizeFiveDigitZip(item?.zip || '') === selectedZip);
        const otherZipPool = currentPool.filter((item) => normalizeFiveDigitZip(item?.zip || '') !== selectedZip);
        const replacementPool = plan.destinations.map((address) => {
            const existing = selectedZipPool.find((item) => normalizedAddressKey(item || {}) === normalizedAddressKey(address));
            return {
                id: existing?.id || crypto.randomUUID(),
                label: existing?.label || '',
                ...address
            };
        });
        await setAppSetting(settingKey, [...otherZipPool, ...replacementPool].slice(0, 100));

        if (updatedCount) {
            const changedStores = [...new Set(changedProfiles.flatMap((profile) => profileAssignedStores(profile).map(normalizeProfileAccountType)).filter(Boolean))];
            await markProfileSyncChanged(req.user_id, changedStores.length ? changedStores : [store], `${store}_zip_addresses_balanced`);
        }
        return res.json({ ...targetAddressBalanceResponse(plan, true), store, updated_count: updatedCount });
    } catch (err) {
        const message = err.message || String(err);
        const status = /choose|enter|unique|destination|no target profiles|no pokémon center profiles|confirm zip/i.test(message) ? 400 : 500;
        res.status(status).json({ error: message });
    }
});

// Target Profile Health is deliberately available to every authenticated role. Each request is
// scoped to req.user_id, so users/admins/super-admins see health only for their own Target profiles.
app.get('/target-profile-health', auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const daysRaw = Number(req.query.days || 30);
        const days = Math.min(180, Math.max(1, Number.isFinite(daysRaw) ? Math.round(daysRaw) : 30));
        const since = new Date(Date.now() - days * 86400000).toISOString();

        const { data: profileRows, error: profileError } = await supabase
            .from('profiles')
            .select('*,addresses(*),accounts(*)')
            .eq('user_id', req.user_id);
        if (profileError) return res.status(500).json({ error: profileError.message });

        const credentialMap = await loadProfileStoreCredentials((profileRows || []).map((profile) => profile.id));
        for (const profile of profileRows || []) {
            profile.store_credentials = credentialMap.get(String(profile.id)) || {};
        }

        const assignments = await loadProfileStoreAssignments(req.user_id);
        const targetProfiles = (profileRows || []).filter((profile) => {
            const stores = assignments?.get(String(profile.id)) || [normalizeProfileAccountType(profile.account_type || 'general')];
            return stores.map(normalizeProfileAccountType).includes('target');
        });

        let addressHistoryAvailable = true;
        for (const profile of targetProfiles) {
            const syncResult = await syncTargetAddressVersion({
                userId: req.user_id,
                profileId: profile.id,
                address: profile.addresses?.[0] || {},
                effectiveAt: (() => {
                    const ms = profileTargetLastModifiedMs(profile);
                    return ms ? new Date(ms).toISOString() : (profile.created_at || new Date().toISOString());
                })()
            }).catch((err) => {
                console.error('Target address history sync failed:', err.message || err);
                return { unavailable: targetAddressHistoryTableMissing(err) };
            });
            if (syncResult?.unavailable) addressHistoryAvailable = false;
        }

        const addressHistoryByProfile = new Map();
        let globalAddressPatterns = [];
        let ownVersions = [];
        let ownAddressEvents = [];
        if (addressHistoryAvailable && targetProfiles.length) {
            const profileIds = targetProfiles.map((profile) => profile.id);
            const { data: versionRows, error: versionsError } = await supabase
                .from('target_profile_address_versions')
                .select('*')
                .eq('user_id', req.user_id)
                .in('profile_id', profileIds)
                .order('valid_from', { ascending: false });
            if (versionsError) {
                if (targetAddressHistoryTableMissing(versionsError)) addressHistoryAvailable = false;
                else throw versionsError;
            }
            ownVersions = versionRows || [];

            const { data: eventRows, error: ownEventsError } = await supabase
                .from('target_profile_address_events')
                .select('id,webhook_log_id,user_id,address_version_id,profile_id,category,event_at,reason,order_id,account_email,profile_name,created_at')
                .eq('user_id', req.user_id)
                .in('profile_id', profileIds)
                .gte('event_at', since)
                .order('event_at', { ascending: false });
            if (ownEventsError) {
                if (targetAddressHistoryTableMissing(ownEventsError)) addressHistoryAvailable = false;
                else throw ownEventsError;
            }
            ownAddressEvents = eventRows || [];
        }

        // Successful checkouts come from the signed-in user's own order rows, never the global
        // webhook log. This preserves older successes even if an earlier dashboard visit moved a
        // guessed address-event row to a different user. Failed/reseller events remain sourced from
        // target_profile_address_events, where user_id and profile_id were stamped during intake.
        const ownedTargetOrders = [];
        for (let offset = 0; offset < 50000; offset += 1000) {
            const { data: orderBatch, error: ownedOrdersError } = await supabase
                .from('orders')
                .select('id,user_id,external_order_id,created_at,site,sku,product_name,source,metadata,raw_payload')
                .eq('user_id', req.user_id)
                .ilike('site', 'target')
                .gte('created_at', since)
                .order('created_at', { ascending: false })
                .range(offset, offset + 999);
            if (ownedOrdersError) throw ownedOrdersError;
            ownedTargetOrders.push(...(orderBatch || []));
            if ((orderBatch || []).length < 1000) break;
        }

        const scopedTargetEvents = buildUserScopedTargetEvents({
            profiles: targetProfiles,
            storedEvents: ownAddressEvents,
            ownedOrders: ownedTargetOrders,
            classifyPayload: classifyTargetProfileWebhook
        });
        const eventsByProfile = scopedTargetEvents.eventsByProfile;
        const acceptedStoredEvents = scopedTargetEvents.acceptedStoredEvents;
        const matchedEvents = scopedTargetEvents.matchedEvents;

        if (addressHistoryAvailable && targetProfiles.length) {
                const eventCountsByVersion = new Map();
                for (const event of acceptedStoredEvents) {
                    const key = String(event.address_version_id || '');
                    if (!key) continue;
                    if (!eventCountsByVersion.has(key)) eventCountsByVersion.set(key, { success: 0, reseller: 0, order_id: 0, other: 0, total: 0, latest_event: null });
                    const bucket = eventCountsByVersion.get(key);
                    if (Object.prototype.hasOwnProperty.call(bucket, event.category)) bucket[event.category] += 1;
                    bucket.total += 1;
                    if (!bucket.latest_event) bucket.latest_event = event;
                }
                for (const version of ownVersions || []) {
                    const key = String(version.profile_id);
                    if (!addressHistoryByProfile.has(key)) addressHistoryByProfile.set(key, []);
                    addressHistoryByProfile.get(key).push({
                        id: version.id,
                        address1: version.address1 || '',
                        address2: version.address2 || '',
                        city: version.city || '',
                        state: version.state || '',
                        zip: version.zip || '',
                        pattern_key: version.pattern_key || '',
                        pattern_label: version.pattern_label || '',
                        valid_from: version.valid_from,
                        valid_to: version.valid_to,
                        created_at: version.created_at || null,
                        is_current: !version.valid_to,
                        counts: eventCountsByVersion.get(String(version.id)) || { success: 0, reseller: 0, order_id: 0, other: 0, total: 0, latest_event: null }
                    });
                }
                for (const versions of addressHistoryByProfile.values()) {
                    for (const version of versions) {
                        version.change_detected_at = targetAddressVersionChangeTime(version, versions).iso;
                    }
                    versions.sort((a, b) => {
                        if (a.is_current !== b.is_current) return a.is_current ? -1 : 1;
                        return new Date(b.change_detected_at || b.valid_from || 0) - new Date(a.change_detected_at || a.valid_from || 0);
                    });
                }

                // Cross-user view is intentionally aggregate-only: never expose another user's exact address,
                // email, profile name, order id, or account data to the browser.
                const { data: allEvents, error: allEventsError } = await supabase
                    .from('target_profile_address_events')
                    .select('address_version_id,category,event_at')
                    .gte('event_at', since)
                    .limit(100000);
                if (allEventsError) {
                    if (targetAddressHistoryTableMissing(allEventsError)) addressHistoryAvailable = false;
                    else throw allEventsError;
                }
                if (addressHistoryAvailable) {
                    const versionIds = [...new Set((allEvents || []).map((event) => event.address_version_id).filter(Boolean))];
                    const versionsById = new Map();
                    for (let i = 0; i < versionIds.length; i += 500) {
                        const batch = versionIds.slice(i, i + 500);
                        const { data: rows, error: batchError } = await supabase
                            .from('target_profile_address_versions')
                            .select('id,pattern_key,pattern_label,secondary_type,secondary_location')
                            .in('id', batch);
                        if (batchError) throw batchError;
                        for (const row of rows || []) versionsById.set(String(row.id), row);
                    }
                    const patternMap = new Map();
                    for (const event of allEvents || []) {
                        const version = versionsById.get(String(event.address_version_id || ''));
                        if (!version?.pattern_key) continue;
                        if (!patternMap.has(version.pattern_key)) patternMap.set(version.pattern_key, {
                            pattern_key: version.pattern_key,
                            pattern_label: version.pattern_label || version.pattern_key,
                            secondary_type: version.secondary_type || '',
                            secondary_location: version.secondary_location || '',
                            attempts: 0, success: 0, reseller: 0, order_id: 0, other: 0
                        });
                        const agg = patternMap.get(version.pattern_key);
                        agg.attempts += 1;
                        if (Object.prototype.hasOwnProperty.call(agg, event.category)) agg[event.category] += 1;
                    }
                    globalAddressPatterns = [...patternMap.values()]
                        .map((row) => ({
                            ...row,
                            success_rate: row.attempts ? Math.round((row.success / row.attempts) * 1000) / 10 : 0,
                            cancellation_rate: row.attempts ? Math.round(((row.reseller + row.order_id + row.other) / row.attempts) * 1000) / 10 : 0
                        }))
                        .sort((a, b) => b.attempts - a.attempts || a.pattern_label.localeCompare(b.pattern_label));
                }
        }

        const profiles = targetProfiles.map((profile) => {
            const events = (eventsByProfile.get(String(profile.id)) || []).sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
            const counts = summarizeTargetProfileEvents(events);
            const latest = counts.latest;
            const profileModifiedMs = profileTargetLastModifiedMs(profile);
            const addressHistory = addressHistoryByProfile.get(String(profile.id)) || [];
            const state = deriveTargetProfileHealthState({
                events,
                addressVersions: addressHistory,
                profileModifiedAt: profileModifiedMs ? new Date(profileModifiedMs).toISOString() : null
            });

            return {
                profile_id: profile.id,
                profile_name: profile.profile_name || '',
                email: extractEmail(profile.addresses?.[0]?.email || ''),
                current_status: state.current_status,
                reseller_needs_attention: state.reseller_needs_attention,
                standby_since: state.standby_since,
                standby_reason: state.standby_reason,
                profile_changed_after_checkout: state.profile_changed_after_checkout,
                address_changed_after_reseller: state.address_changed_after_reseller,
                latest_post_change_event: state.latest_post_change_event,
                profile_last_modified_at: profileModifiedMs ? new Date(profileModifiedMs).toISOString() : null,
                counts: {
                    success: counts.success,
                    reseller: counts.reseller,
                    order_id: counts.order_id,
                    other: counts.other,
                    total: counts.total
                },
                latest_event: latest || null,
                recent_events: events.slice(0, 12),
                last_reseller_event: state.last_reseller_event,
                address_history: addressHistory
            };
        });

        // Group current Target profiles by physical street address. Unit/floor/suite text is ignored for
        // the physical-address grouping, while house number + ZIP remain strict so 190 and 194 never merge.
        // Minor spelling differences in the street name are clustered with a conservative fuzzy match.
        const savedAddressPoolRaw = await getAppSetting(targetAddressPoolSettingKey(req.user_id), []).catch(() => []);
        const savedAddressPool = Array.isArray(savedAddressPoolRaw) ? savedAddressPoolRaw : [];
        const physicalGroups = [];
        for (const entry of savedAddressPool) {
            const sampleAddress = {
                address1: cleanFieldValue(entry.address1 || ''), address2: cleanFieldValue(entry.address2 || ''),
                city: cleanFieldValue(entry.city || ''), state: cleanFieldValue(entry.state || ''), zip: cleanFieldValue(entry.zip || '')
            };
            const existingGroup = physicalGroups.find((item) => (item.match_addresses || [item.sample_address])
                .some((candidate) => sameTargetPhysicalAddress(candidate, sampleAddress)));
            if (existingGroup) {
                existingGroup.match_addresses.push(sampleAddress);
                existingGroup.pool_ids.push(entry.id || '');
                continue;
            }
            physicalGroups.push({
                group_key: targetPhysicalAddressKey(entry || {}),
                pool_id: entry.id || '',
                pool_ids: [entry.id || ''],
                is_saved_pool: true,
                label: entry.label || targetPhysicalAddressLabel(entry || {}),
                sample_address: sampleAddress,
                match_addresses: [sampleAddress],
                profile_ids: [], profile_names: [], emails: [], variants: new Map()
            });
        }
        for (const profile of targetProfiles) {
            const address = profile.addresses?.[0] || {};
            const comparableAddress = {
                address1: cleanFieldValue(address.address1 || ''), address2: cleanFieldValue(address.address2 || ''),
                city: cleanFieldValue(address.city || ''), state: cleanFieldValue(address.state || ''), zip: cleanFieldValue(address.zip || '')
            };
            let group = physicalGroups.find((item) => (item.match_addresses || [item.sample_address])
                .some((candidate) => sameTargetPhysicalAddress(candidate, comparableAddress)));
            if (!group) {
                group = {
                    group_key: targetPhysicalAddressKey(address),
                    pool_id: '',
                    pool_ids: [],
                    is_saved_pool: false,
                    label: targetPhysicalAddressLabel(address),
                    sample_address: comparableAddress,
                    match_addresses: [comparableAddress],
                    profile_ids: [], profile_names: [], emails: [], variants: new Map()
                };
                physicalGroups.push(group);
            } else {
                group.match_addresses.push(comparableAddress);
            }
            group.profile_ids.push(profile.id);
            group.profile_names.push(profile.profile_name || '');
            group.emails.push(extractEmail(address.email || ''));
            const variant = [cleanFieldValue(address.address1 || ''), cleanFieldValue(address.address2 || '')].filter(Boolean).join(' | ') || '(blank)';
            group.variants.set(variant, (group.variants.get(variant) || 0) + 1);
        }
        const addressDistribution = addZipScopedIdealCounts(physicalGroups).map((group) => {
            return {
                group_key: group.group_key,
                pool_id: group.pool_id || '',
                is_saved_pool: Boolean(group.is_saved_pool),
                label: group.label,
                sample_address: group.sample_address,
                zip: group.zip || normalizeFiveDigitZip(group.sample_address?.zip || ''),
                zip_profile_count: Number(group.zip_profile_count || 0),
                zip_address_count: Number(group.zip_address_count || 0),
                actual_count: Number(group.actual_count || 0),
                ideal_count: Number(group.ideal_count || 0),
                delta: Number(group.delta || 0),
                profile_ids: group.profile_ids,
                profile_names: group.profile_names,
                variants: [...group.variants.entries()].map(([address, count]) => ({ address, count })).sort((a,b) => b.count - a.count || a.address.localeCompare(b.address))
            };
        });
        const nextUnderfilledAddress = addressDistribution.filter((row) => row.delta < 0).sort((a,b) => a.delta - b.delta || a.actual_count - b.actual_count)[0] || null;

        const totals = profiles.reduce((acc, profile) => {
            acc.profiles += 1;
            acc[profile.current_status] = (acc[profile.current_status] || 0) + 1;
            for (const key of ['success','reseller','order_id','other']) acc.events[key] += Number(profile.counts?.[key] || 0);
            return acc;
        }, { profiles: 0, success: 0, reseller: 0, standby: 0, order_id: 0, other: 0, no_activity: 0, events: { success: 0, reseller: 0, order_id: 0, other: 0 } });

        res.json({
            days, since, profiles, totals, matched_events: matchedEvents,
            address_history_available: addressHistoryAvailable,
            global_address_patterns: globalAddressPatterns,
            address_distribution: addressDistribution,
            address_pool_count: savedAddressPool.length,
            next_underfilled_address: nextUnderfilledAddress
        });
    } catch (err) {
        res.status(500).json({ error: err.message || String(err) });
    }
});

// Pokémon Center Profile Health mirrors the Target color workflow while keeping its event model
// store-specific: green success, red payment decline, blue after an edit, gray other error, and
// neutral no activity. Every returned row belongs to req.user_id.
app.get('/pokemon-center-profile-health', auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const daysRaw = Number(req.query.days || 30);
        const days = Math.min(180, Math.max(1, Number.isFinite(daysRaw) ? Math.round(daysRaw) : 30));
        const since = new Date(Date.now() - days * 86400000).toISOString();

        const { data: profileRows, error: profileError } = await fetchOwnedProfilePages(req.user_id, '*,addresses(*),accounts(*)');
        if (profileError) throw profileError;

        const assignments = await loadProfileStoreAssignments(req.user_id);
        const pokemonProfiles = (profileRows || []).filter((profile) => {
            profile.store_assignments = assignments?.get(String(profile.id)) || [normalizeProfileAccountType(profile.account_type || 'general')];
            if (normalizeProfileAccountType(profile.account_type) === 'raffle') return false;
            return profile.store_assignments.map(normalizeProfileAccountType).includes('pokemoncenter');
        });
        const profileIds = pokemonProfiles.map((profile) => profile.id);
        const credentialMap = await loadProfileStoreCredentials(profileIds);
        for (const profile of pokemonProfiles) {
            profile.store_credentials = credentialMap.get(String(profile.id)) || {};
        }
        const eventsByProfile = new Map(pokemonProfiles.map((profile) => [String(profile.id), []]));
        const seenByProfile = new Map(pokemonProfiles.map((profile) => [String(profile.id), new Set()]));
        let healthStorageAvailable = true;
        let storedEventCount = 0;

        if (profileIds.length) {
            const { data: storedRows, error: storedError } = await fetchAllSupabaseRowsInBatches(profileIds, (batch) => supabase
                .from('pokemon_center_profile_events')
                .select('id,webhook_log_id,user_id,profile_id,event_at,category,reason,order_id,account_email,profile_name,product,sku,created_at')
                .eq('user_id', req.user_id)
                .in('profile_id', batch)
                .gte('event_at', since)
                .order('event_at', { ascending: false })
                .order('id', { ascending: true }), { batchSize: 75, pageSize: 500 });
            if (storedError) {
                if (pokemonCenterProfileHealthTableMissing(storedError)) healthStorageAvailable = false;
                else throw storedError;
            } else {
                for (const row of storedRows || []) {
                    const profileId = String(row.profile_id || '');
                    if (!eventsByProfile.has(profileId)) continue;
                    if (addPokemonCenterEvent(eventsByProfile.get(profileId), row, seenByProfile.get(profileId))) storedEventCount += 1;
                }
            }
        }

        // Also parse the durable checkout log so events from before this migration appear now.
        // The loader refuses any profile name shared by multiple website owners. When the new
        // table exists, persist the safe matches and run this heavier backfill at most every six
        // hours; normal new webhooks are recorded immediately during intake.
        let historicalMatched = 0;
        const historyBackfillKey = `pokemon_center_profile_health_backfill:${req.user_id}`;
        const historyBackfillState = healthStorageAvailable
            ? await getAppSetting(historyBackfillKey, {}).catch(() => ({}))
            : {};
        const lastBackfillMs = new Date(historyBackfillState?.completed_at || 0).getTime() || 0;
        const historyBackfillDue = !healthStorageAvailable || (Date.now() - lastBackfillMs) >= 6 * 60 * 60 * 1000;
        if (pokemonProfiles.length && historyBackfillDue) {
            try {
                const historical = await loadHistoricalPokemonCenterProfileEvents({
                    userId: req.user_id,
                    profiles: pokemonProfiles,
                    since
                });
                historicalMatched = historical.matched;
                for (const [profileId, rows] of historical.eventsByProfile.entries()) {
                    if (!eventsByProfile.has(profileId)) continue;
                    for (const row of rows || []) addPokemonCenterEvent(eventsByProfile.get(profileId), row, seenByProfile.get(profileId));
                }
                if (healthStorageAvailable) {
                    const historicalRows = [];
                    for (const [profileId, rows] of historical.eventsByProfile.entries()) {
                        for (const row of rows || []) {
                            if (!row.webhook_log_id) continue;
                            historicalRows.push({
                                webhook_log_id: String(row.webhook_log_id),
                                user_id: req.user_id,
                                profile_id: profileId,
                                event_at: row.event_at || row.created_at || new Date().toISOString(),
                                category: row.category,
                                reason: String(row.reason || '').slice(0, 1000),
                                order_id: row.order_id || '',
                                account_email: row.account_email || '',
                                profile_name: row.profile_name || '',
                                product: row.product || '',
                                sku: row.sku || ''
                            });
                        }
                    }
                    for (let index = 0; index < historicalRows.length; index += 250) {
                        const { error: backfillError } = await supabase
                            .from('pokemon_center_profile_events')
                            .upsert(historicalRows.slice(index, index + 250), { onConflict: 'webhook_log_id' });
                        if (backfillError) throw backfillError;
                    }
                    await setAppSetting(historyBackfillKey, {
                        completed_at: new Date().toISOString(),
                        matched_events: historicalMatched,
                        days
                    });
                }
            } catch (historyError) {
                console.warn('Pokémon Center historical health lookup failed:', historyError.message || historyError);
            }
        }

        const profiles = pokemonProfiles.map((profile) => {
            const events = (eventsByProfile.get(String(profile.id)) || [])
                .sort((a, b) => pokemonCenterEventTime(b) - pokemonCenterEventTime(a));
            const counts = summarizePokemonCenterEvents(events);
            const state = derivePokemonCenterProfileHealthState({ events });
            const attempts = events.filter((event) => ['success', 'payment_decline', 'other'].includes(event?.category));
            return {
                profile_id: profile.id,
                profile_name: profile.profile_name || '',
                email: extractEmail(profile.addresses?.[0]?.email || ''),
                current_status: state.current_status,
                standby_since: state.standby_since,
                standby_reason: state.standby_reason,
                counts,
                current_activity_day: state.current_activity_day,
                latest_day_counts: state.latest_day_counts,
                latest_event: state.latest_attempt || null,
                latest_change: state.latest_change || null,
                recent_events: attempts.slice(0, 12)
            };
        });
        const pokemonAddressPoolRaw = await getAppSetting(profileAddressPoolSettingKey(req.user_id, 'pokemoncenter'), []).catch(() => []);
        const pokemonAddressPool = Array.isArray(pokemonAddressPoolRaw) ? pokemonAddressPoolRaw : [];
        const {
            addressDistribution: pokemonAddressDistribution,
            nextUnderfilledAddress: pokemonNextUnderfilledAddress
        } = buildPhysicalAddressDistribution(pokemonProfiles, pokemonAddressPool);
        const totals = profiles.reduce((acc, profile) => {
            acc.profiles += 1;
            acc[profile.current_status] = (acc[profile.current_status] || 0) + 1;
            for (const key of ['success', 'payment_decline', 'other']) acc.events[key] += Number(profile.counts?.[key] || 0);
            return acc;
        }, {
            profiles: 0,
            success: 0,
            payment_decline: 0,
            standby: 0,
            other: 0,
            no_activity: 0,
            events: { success: 0, payment_decline: 0, other: 0 }
        });

        res.json({
            days,
            since,
            profiles,
            totals,
            matched_events: profiles.reduce((sum, profile) => sum + Number(profile.counts?.total || 0), 0),
            stored_event_count: storedEventCount,
            historical_matched: historicalMatched,
            health_storage_available: healthStorageAvailable,
            address_distribution: pokemonAddressDistribution,
            address_pool_count: pokemonAddressPool.length,
            next_underfilled_address: pokemonNextUnderfilledAddress
        });
    } catch (err) {
        res.status(500).json({ error: err.message || String(err) });
    }
});

app.get("/profiles", auth, async (req, res) => {
    try {
        const profileUser = await ensureUserNotRevoked(req.user_id);

        const { data, error } = await fetchOwnedProfilePages(req.user_id);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        const assignments = await loadProfileStoreAssignments(req.user_id);
        const credentials = await loadProfileStoreCredentials((data || []).map((profile) => profile.id));
        const targetPersonalState = String(profileUser.role || '').toLowerCase() === 'super_admin'
            ? await loadTargetPersonalAccountStateMap((data || []).map((profile) => profile.id))
            : new Map();

        (data || []).forEach((profile) => {
            profile.store_assignments = assignments?.get(String(profile.id)) || [normalizeProfileAccountType(profile.account_type || "general")];
            profile.store_credentials = { ...(credentials.get(String(profile.id)) || {}) };
            profile.target_personal_account_enabled = targetPersonalState.get(String(profile.id)) !== false;
            if (profile.store_assignments.map(normalizeProfileAccountType).includes('pokemoncenter') && !profile.store_credentials.pokemoncenter) {
                profile.store_credentials.pokemoncenter = {
                    store: 'pokemoncenter',
                    login_email: String(profile.addresses?.[0]?.email || '').trim(),
                    login_password: '',
                    gmail_app_password: '',
                    amazon_2fa_secret: '',
                    use_aycd_inbox: false
                };
            }
            if (String(profileUser.role || '').toLowerCase() !== 'super_admin') {
                profile.store_assignments = profile.store_assignments.filter((store) => normalizeProfileAccountType(store) !== 'walmart');
                if (!profile.store_assignments.length) profile.store_assignments = ['general'];
                if (profile.store_credentials && typeof profile.store_credentials === 'object') delete profile.store_credentials.walmart;
            }
            if (profile.payments?.length) {
                const payment = profile.payments[0];
                try {
                    payment.card_number = decrypt(payment.card_encrypted);
                    payment.cvv = decrypt(payment.cvv_encrypted);
                } catch {
                    payment.card_number = "";
                    payment.cvv = "";
                }
            }
        });

        res.json(data || []);
    } catch (err) {
        const status = err.message === "This account has been revoked" ? 403 : 500;
        res.status(status).json({ error: err.message });
    }
});

app.post("/profiles/import", auth, async (req, res) => {
    try {
        const importUser = await ensureUserNotRevoked(req.user_id);
        const requestedType = normalizeProfileAccountType(req.body?.account_type || 'general');
        const assignedStores = restrictAssignedStoresForRole(normalizeAssignedStores(req.body?.assigned_stores || [requestedType], requestedType), importUser.role);
        const accountType = assignedStores[0] || 'general';
        const importSource = String(req.body?.import_source || '').trim().toLowerCase();
        const isShikariTargetToPokemonCenter = accountType === 'pokemoncenter' && importSource === 'shikari_target_csv';
        const rawProfiles = Array.isArray(req.body?.profiles) ? req.body.profiles : [];
        if (!rawProfiles.length) {
            return res.status(400).json({ error: "No profiles were provided" });
        }

        const stellarPokemonCenterRows = (() => {
            if (!isShikariTargetToPokemonCenter) return null;
            const seenRows = new Set();
            const normalizedRows = rawProfiles
                .map((entry) => normalizeImportedProfilePayload(entry, 'pokemoncenter'))
                .filter((profile) => {
                    if (!profile.profile_name || !profile.email || !phoneRegex.test(profile.phone || '')) return false;
                    const key = `${profile.profile_name}|${profile.email}`.toLowerCase();
                    if (seenRows.has(key)) return false;
                    seenRows.add(key);
                    return true;
                });
            return buildStellarRowsFromImportedProfiles(normalizedRows);
        })();

        const currentUser = await getCurrentUser(req);
        if (accountType !== "raffle") {
            await enforceProfileLimit({ userId: req.user_id, role: currentUser.role, accountType, addCount: rawProfiles.length });
        }

        const existingProfiles = await getUserProfilesWithRelations(req.user_id);
        const imported = [];
        const skipped = [];
        const errors = [];
        const seen = new Set();

        for (const entry of rawProfiles) {
            const payload = { ...normalizeImportedProfilePayload(entry, accountType), assigned_stores: assignedStores };
            const skipDuplicateProtection = normalizeProfileAccountType(payload.account_type) === 'bandai';
            const dedupeKey = isShikariTargetToPokemonCenter
                ? [payload.account_type, payload.profile_name, payload.email].join('|').toLowerCase()
                : [payload.account_type, payload.profile_name, payload.email, payload.phone, (payload.card || '').slice(-4)].join('|').toLowerCase();
            if (!skipDuplicateProtection && seen.has(dedupeKey)) {
                skipped.push({ profile_name: payload.profile_name, reason: 'Duplicate in upload' });
                continue;
            }
            if (!skipDuplicateProtection) seen.add(dedupeKey);

            if (!payload.profile_name || !payload.email) {
                skipped.push({ profile_name: payload.profile_name || entry?.name || 'Unknown', reason: 'Missing profile name or email' });
                continue;
            }

            if (!phoneRegex.test(payload.phone || "")) {
                skipped.push({ profile_name: payload.profile_name, reason: 'Phone must be 10 digits' });
                continue;
            }

            const duplicateError = isShikariTargetToPokemonCenter
                ? existingProfiles.some((profile) => (
                    normalizeProfileAccountType(profile.account_type) === 'pokemoncenter' &&
                    String(profile.profile_name || '').trim().toLowerCase() === String(payload.profile_name || '').trim().toLowerCase() &&
                    String(profile.addresses?.[0]?.email || '').trim().toLowerCase() === String(payload.email || '').trim().toLowerCase()
                )) ? 'This Shikari profile is already imported for Pokémon Center' : null
                : findDuplicateInSameGroup(
                    existingProfiles,
                    null,
                    payload.account_type,
                    payload.profile_name,
                    payload.email,
                    payload.phone,
                    (payload.card || '').slice(-4)
                );

            if (duplicateError) {
                skipped.push({ profile_name: payload.profile_name, reason: duplicateError });
                continue;
            }

            const { data: createdProfile, error: profileError } = await supabase
                .from("profiles")
                .insert({
                    user_id: req.user_id,
                    profile_name: payload.profile_name,
                    account_type: payload.account_type
                })
                .select()
                .single();

            if (profileError || !createdProfile) {
                errors.push({ profile_name: payload.profile_name, reason: profileError?.message || 'Profile creation failed' });
                continue;
            }

            try {
                await upsertProfileRelations(createdProfile.id, payload);
                await replaceProfileStoreAssignments(req.user_id, createdProfile.id, assignedStores);
                if (assignedStores.map(normalizeProfileAccountType).includes('target')) {
                    await syncTargetAddressVersion({ userId: req.user_id, profileId: createdProfile.id, address: payload }).catch((err) => {
                        console.error('Target address version capture failed after profile import:', err.message || err);
                    });
                }
                imported.push({ id: createdProfile.id, profile_name: payload.profile_name });
                existingProfiles.push({
                    id: createdProfile.id,
                    profile_name: payload.profile_name,
                    account_type: payload.account_type,
                    addresses: [{ email: payload.email, phone: payload.phone }],
                    payments: [{ card_last4: (payload.card || '').slice(-4) }]
                });
            } catch (err) {
                errors.push({ profile_name: payload.profile_name, reason: err.message || 'Could not save profile relations' });
            }
        }

        if (imported.length) await markProfileSyncChanged(req.user_id, assignedStores, "profiles_imported");

        res.json({
            success: true,
            imported_count: imported.length,
            skipped_count: skipped.length,
            error_count: errors.length,
            imported,
            skipped,
            errors,
            ...(stellarPokemonCenterRows ? { stellar_profiles: stellarPokemonCenterRows } : {})
        });
    } catch (err) {
        const status = err.message === "This account has been revoked" ? 403 : 500;
        res.status(status).json({ error: err.message || 'Profile import failed' });
    }
});


app.post("/profiles/raffle-builder", auth, async (req, res) => {
    try {
        const currentUser = await ensureUserNotRevoked(req.user_id);
        const emails = parseRaffleEmails(req.body?.emails || "");
        const zip = String(req.body?.zip || "").trim();

        if (!emails.length) {
            return res.status(400).json({ error: "Add at least one raffle email." });
        }

        if (!/^\d{5}(-\d{4})?$/.test(zip)) {
            return res.status(400).json({ error: "ZIP code must be 5 digits or ZIP+4." });
        }

        const invalidEmails = emails.filter((email) => !isValidEmailForRaffle(email));
        if (invalidEmails.length) {
            return res.status(400).json({ error: `Invalid email(s): ${invalidEmails.slice(0, 5).join(", ")}${invalidEmails.length > 5 ? "..." : ""}` });
        }

        const existingProfiles = await getUserProfilesWithRelations(req.user_id);
        const existingRaffleCount = (existingProfiles || []).filter((p) => normalizeProfileAccountType(p.account_type) === "raffle").length;
        const zipLocation = await resolveZipLocation(zip);
        const created = [];
        const skipped = [];
        const errors = [];

        for (let i = 0; i < emails.length; i += 1) {
            const email = emails[i];
            const payload = buildRafflePayload(email, zip, existingRaffleCount + i, zipLocation);
            const duplicateError = findDuplicateInSameGroup(
                existingProfiles,
                null,
                payload.account_type,
                payload.profile_name,
                payload.email,
                payload.phone,
                (payload.card || "").slice(-4)
            );

            if (duplicateError) {
                skipped.push({ email, reason: duplicateError });
                continue;
            }

            const { data: createdProfile, error: profileError } = await supabase
                .from("profiles")
                .insert({
                    user_id: req.user_id,
                    profile_name: payload.profile_name,
                    account_type: "raffle"
                })
                .select()
                .single();

            if (profileError || !createdProfile) {
                errors.push({ email, reason: profileError?.message || "Profile creation failed" });
                continue;
            }

            try {
                await upsertProfileRelations(createdProfile.id, payload);
                created.push({ id: createdProfile.id, profile_name: payload.profile_name, email });
                existingProfiles.push({
                    id: createdProfile.id,
                    profile_name: payload.profile_name,
                    account_type: "raffle",
                    addresses: [{ email: payload.email, phone: payload.phone }],
                    payments: [{ card_last4: "" }]
                });
            } catch (err) {
                errors.push({ email, reason: err.message || "Could not save raffle profile" });
            }
        }

        if (created.length) await markProfileSyncChanged(req.user_id, ["raffle"], "raffle_profiles_created");

        res.json({
            success: true,
            created_count: created.length,
            skipped_count: skipped.length,
            error_count: errors.length,
            created,
            skipped,
            errors,
            note: "Raffle profiles use invalid placeholder card-style numbers that are not usable for real payments. Add real authorized payment details manually if a flow requires payment."
        });
    } catch (err) {
        const status = err.message === "This account has been revoked" ? 403 : 500;
        res.status(status).json({ error: err.message || "Raffle profile creation failed" });
    }
});


function profilesFromOwnedProfilesForAddressRandomizer(profiles = [], store = 'target') {
    const normalizedStore = normalizeProfileAccountType(store);
    return (Array.isArray(profiles) ? profiles : []).filter((profile) =>
        profileAssignedStores(profile).map(normalizeProfileAccountType).includes(normalizedStore)
    );
}

function addressRandomizerSelectedAddresses(selectedProfiles = []) {
    const addresses = (Array.isArray(selectedProfiles) ? selectedProfiles : [])
        .map((profile) => profile.addresses?.[0] || {});
    if (!addresses.length || addresses.some((address) => !address.address1)) {
        throw new Error('Every selected profile must have a shipping address before randomizing.');
    }
    return addresses;
}

app.post("/profiles/target-address-randomizer/preview", auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const store = normalizeProfileAccountType(req.body?.store || 'target');
        const randomizerStores = new Set(['target', 'pokemoncenter']);
        if (!randomizerStores.has(store)) return res.status(400).json({ error: 'USPS address randomization is available only for Target and Pokémon Center profiles.' });
        const storeLabel = store === 'pokemoncenter' ? 'Pokémon Center' : 'Target';
        const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map((id) => String(id || '').trim()).filter(Boolean))] : [];
        if (!ids.length) return res.status(400).json({ error: `Select at least one ${storeLabel} profile.` });

        const allProfiles = await getUserProfilesWithRelations(req.user_id);
        const storeProfiles = profilesFromOwnedProfilesForAddressRandomizer(allProfiles, store);
        const selected = storeProfiles.filter((profile) => ids.includes(String(profile.id)));
        if (selected.length !== ids.length) return res.status(400).json({ error: `One or more selected profiles are not available in your ${storeLabel} group.` });
        const selectedIds = selected.map((profile) => String(profile.id));
        const sourceAddresses = addressRandomizerSelectedAddresses(selected);
        const plan = buildGroupedUspsRandomizationPlan({ profileIds: selectedIds, sourceAddresses });
        res.json({
            success: true,
            store,
            source_group_count: plan.groups.length,
            groups: plan.groups,
            source: plan.groups[0]?.source || null,
            assignments: plan.assignments
        });
    } catch (err) {
        const message = err.message || 'Could not preview randomized addresses.';
        const status = /select|physical-address group|shipping address|available|determine/i.test(message) ? 400 : 500;
        res.status(status).json({ error: message });
    }
});

app.patch("/profiles/bulk", auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map((id) => String(id || '').trim()).filter(Boolean))] : [];
        const store = normalizeProfileAccountType(req.body?.store || '');
        const allowedStores = new Set(['target', 'walmart', 'samsclub', 'costco', 'amazon', 'bandai', 'crunchyroll', 'pokemoncenter', 'general']);
        const bulkUser = await ensureUserNotRevoked(req.user_id);
        if (store === 'walmart' && String(bulkUser.role || '').toLowerCase() !== 'super_admin') return res.status(403).json({ error: 'Walmart profiles are available only to the super admin.' });
        if (!ids.length) return res.status(400).json({ error: 'No profile ids were provided' });
        if (!allowedStores.has(store) || store === 'all') return res.status(400).json({ error: 'Choose a specific store group before bulk editing.' });
        const requestedTargetRandomization = req.body?.target_address_randomization;
        const addressRandomizerStores = new Set(['target', 'pokemoncenter']);
        const hasTargetAddressRandomization = addressRandomizerStores.has(store)
            && requestedTargetRandomization && typeof requestedTargetRandomization === 'object'
            && Array.isArray(requestedTargetRandomization.assignments);
        if (requestedTargetRandomization && !addressRandomizerStores.has(store)) return res.status(400).json({ error: 'USPS address randomization is available only for Target and Pokémon Center profiles.' });

        const hasProfileName = Object.prototype.hasOwnProperty.call(req.body || {}, 'profile_name') && String(req.body.profile_name || '').trim().length > 0;
        const requestedProfileName = hasProfileName ? String(req.body.profile_name).trim() : '';
        const hasLoginEmail = Object.prototype.hasOwnProperty.call(req.body || {}, 'login_email') && String(req.body.login_email || '').trim().length > 0;
        const hasLoginPassword = store !== 'pokemoncenter' && Object.prototype.hasOwnProperty.call(req.body || {}, 'login_password') && String(req.body.login_password || '').length > 0;
        const hasGmailPassword = Object.prototype.hasOwnProperty.call(req.body || {}, 'gmail_app_password') && String(req.body.gmail_app_password || '').replace(/\s+/g, '').length > 0;
        const hasAmazon2faSecret = Object.prototype.hasOwnProperty.call(req.body || {}, 'amazon_2fa_secret') && String(req.body.amazon_2fa_secret || '').trim().length > 0;
        const hasAycd = typeof req.body?.use_aycd_inbox === 'boolean';
        const hasState = Object.prototype.hasOwnProperty.call(req.body || {}, 'state') && String(req.body.state || '').trim().length > 0;
        const requestedState = hasState ? normalizeBulkProfileState(req.body.state) : '';
        if (hasState && !requestedState) return res.status(400).json({ error: 'Choose a valid state.' });
        const requestedAddressFields = ['first_name', 'last_name', 'email', 'phone', 'address1', 'address2', 'city', 'zip'];
        const addressChanges = {};
        requestedAddressFields.forEach((field) => {
            if (Object.prototype.hasOwnProperty.call(req.body || {}, field)) addressChanges[field] = String(req.body[field] ?? '').trim();
        });
        if (hasState) addressChanges.state = requestedState;
        const requiredAddressFields = ['first_name', 'last_name', 'email', 'phone', 'address1', 'city', 'zip'];
        const blankRequiredAddress = requiredAddressFields.find((field) => Object.prototype.hasOwnProperty.call(addressChanges, field) && !addressChanges[field]);
        if (blankRequiredAddress) return res.status(400).json({ error: `${blankRequiredAddress.replace(/_/g, ' ')} cannot be blank.` });
        if (Object.prototype.hasOwnProperty.call(addressChanges, 'phone') && !phoneRegex.test(addressChanges.phone)) {
            return res.status(400).json({ error: 'Phone must be xxxxxxxxxx.' });
        }
        if (Object.prototype.hasOwnProperty.call(addressChanges, 'email') && !isValidEmailForRaffle(addressChanges.email)) {
            return res.status(400).json({ error: 'Enter a valid shipping email.' });
        }
        const randomizedLocationFields = ['address1', 'address2', 'city', 'state', 'zip'];
        if (hasTargetAddressRandomization && randomizedLocationFields.some((field) => Object.prototype.hasOwnProperty.call(addressChanges, field))) {
            return res.status(400).json({ error: 'Use either the USPS randomizer or manual street/city/state/ZIP changes, not both at the same time.' });
        }
        const hasSharedAddressChanges = Object.keys(addressChanges).length > 0;
        const hasAddressChanges = hasSharedAddressChanges || hasTargetAddressRandomization;

        const paymentChanges = {};
        const hasCard = Object.prototype.hasOwnProperty.call(req.body || {}, 'card') && String(req.body.card || '').trim().length > 0;
        const hasCvv = Object.prototype.hasOwnProperty.call(req.body || {}, 'cvv') && String(req.body.cvv || '').trim().length > 0;
        const hasExpMonth = Object.prototype.hasOwnProperty.call(req.body || {}, 'exp_month') && String(req.body.exp_month || '').trim().length > 0;
        const hasExpYear = Object.prototype.hasOwnProperty.call(req.body || {}, 'exp_year') && String(req.body.exp_year || '').trim().length > 0;
        if (hasCard) {
            const cardNumber = String(req.body.card).replace(/[\s-]+/g, '');
            if (!/^\d{12,19}$/.test(cardNumber)) return res.status(400).json({ error: 'Card number must contain 12 to 19 digits.' });
            paymentChanges.card_encrypted = encrypt(cardNumber);
            paymentChanges.card_last4 = cardNumber.slice(-4);
        }
        if (hasCvv) {
            const cvv = String(req.body.cvv).trim();
            if (!/^\d{3,4}$/.test(cvv)) return res.status(400).json({ error: 'CVV must contain 3 or 4 digits.' });
            paymentChanges.cvv_encrypted = encrypt(cvv);
        }
        if (hasExpMonth) {
            const month = String(req.body.exp_month).trim().padStart(2, '0');
            if (!/^(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'Expiration month must be 01 through 12.' });
            paymentChanges.exp_month = month;
        }
        if (hasExpYear) {
            const year = String(req.body.exp_year).trim();
            if (!/^\d{2,4}$/.test(year)) return res.status(400).json({ error: 'Expiration year must be 2 or 4 digits.' });
            paymentChanges.exp_year = year;
        }
        const hasPaymentChanges = Object.keys(paymentChanges).length > 0;
        if (!hasProfileName && !hasLoginEmail && !hasLoginPassword && !hasGmailPassword && !hasAmazon2faSecret && !hasAycd && !hasAddressChanges && !hasPaymentChanges) {
            return res.status(400).json({ error: 'No profile changes were provided' });
        }

        const allProfiles = await getUserProfilesWithRelations(req.user_id);
        const owned = (allProfiles || []).filter((profile) => ids.includes(String(profile.id)) && profileAssignedStores(profile).includes(store));
        if (!owned.length) return res.status(404).json({ error: 'No matching profiles found in this store group' });
        const ownedIds = owned.map((profile) => String(profile.id));
        let targetRandomizedAddressByProfile = new Map();
        let targetRandomizationSource = null;
        if (hasTargetAddressRandomization) {
            if (ownedIds.length !== ids.length) return res.status(400).json({ error: `One or more selected profiles are not available in your ${store === 'pokemoncenter' ? 'Pokémon Center' : 'Target'} group.` });
            const sourceAddresses = addressRandomizerSelectedAddresses(owned);
            const validated = validateGroupedUspsRandomizationPlan({
                profileIds: ownedIds,
                sourceAddresses,
                assignments: requestedTargetRandomization.assignments
            });
            targetRandomizationSource = validated.groups.map((group) => group.source);
            targetRandomizedAddressByProfile = new Map(validated.assignments.map((assignment) => [String(assignment.profile_id), assignment]));
        }
        if (hasLoginEmail && ownedIds.length > 1) {
            return res.status(400).json({ error: 'Select one profile at a time when changing the retailer login email so multiple accounts do not receive the same login.' });
        }

        let profileNameUpdatedCount = 0;
        if (hasProfileName) {
            // Bulk renaming intentionally permits matching names. This tool is used to label a
            // selected run as one group, so the normal single-profile duplicate-name check does
            // not apply here.
            for (let i = 0; i < ownedIds.length; i += 75) {
                const { data, error } = await supabase
                    .from('profiles')
                    .update({ profile_name: requestedProfileName })
                    .eq('user_id', req.user_id)
                    .in('id', ownedIds.slice(i, i + 75))
                    .select('id');
                if (error) throw error;
                profileNameUpdatedCount += (data || []).length;
            }
            if (profileNameUpdatedCount !== ownedIds.length) {
                throw new Error(`Profile name was updated for ${profileNameUpdatedCount} of ${ownedIds.length} selected profiles.`);
            }
        }

        const hasCredentialChanges = hasLoginEmail || hasLoginPassword || hasGmailPassword || hasAmazon2faSecret || hasAycd;
        const updatedCredentialByProfile = new Map();
        if (hasCredentialChanges) {
            let existingRows = [];
            try {
                // Supabase/PostgREST can reject very large `in(...)` filters because the generated
                // request URL becomes too long. Load credentials in bounded chunks so hundreds of
                // selected profiles can be edited together safely.
                for (let i = 0; i < ownedIds.length; i += 75) {
                    const idChunk = ownedIds.slice(i, i + 75);
                    const { data, error } = await supabase
                        .from('profile_store_credentials')
                        .select('*')
                        .in('profile_id', idChunk)
                        .eq('store', store);
                    if (error) throw error;
                    existingRows.push(...(data || []));
                }
            } catch (error) {
                return res.status(500).json({ error: `Could not load store credentials: ${error.message}` });
            }
            const byProfile = new Map(existingRows.map((row) => [String(row.profile_id), row]));
            const rows = owned.map((profile) => {
                const current = byProfile.get(String(profile.id)) || {};
                const fallbackAccount = (profile.accounts || []).find((account) => normalizeProfileAccountType(account.provider || account.account_type || '') === store) || profile.accounts?.[0] || {};
                return {
                    ...(current.id ? { id: current.id } : {}),
                    profile_id: profile.id,
                    store,
                    login_email: hasLoginEmail ? String(req.body.login_email).trim() : (current.login_email || fallbackAccount.login_email || fallbackAccount.username || fallbackAccount.email || profile.addresses?.[0]?.email || null),
                    login_password: hasLoginPassword ? String(req.body.login_password) : (current.login_password || fallbackAccount.login_password || fallbackAccount.password || null),
                    gmail_app_password: hasGmailPassword ? normalizeStoredGmailAppPassword(req.body.gmail_app_password) : (current.gmail_app_password || null),
                    amazon_2fa_secret: hasAmazon2faSecret ? String(req.body.amazon_2fa_secret).trim() : (current.amazon_2fa_secret || fallbackAccount.two_fa_secret || null),
                    use_aycd_inbox: hasAycd ? !!req.body.use_aycd_inbox : !!current.use_aycd_inbox
                };
            });
            rows.forEach((row) => updatedCredentialByProfile.set(String(row.profile_id), row));

            // Process bounded concurrent writes. Sequentially updating 500-700 profiles can exceed
            // Render's request timeout even though every individual update is valid.
            for (let i = 0; i < rows.length; i += 20) {
                const chunk = rows.slice(i, i + 20);
                const results = await Promise.all(chunk.map(async (row) => {
                    if (row.id) {
                        const { id, ...changes } = row;
                        return supabase.from('profile_store_credentials').update(changes).eq('id', id);
                    }
                    return supabase.from('profile_store_credentials').insert(row);
                }));
                const failed = results.find((result) => result?.error);
                if (failed?.error) throw failed.error;
            }

            if (hasLoginEmail || hasLoginPassword || hasGmailPassword || hasAmazon2faSecret) {
                const accountRows = [];
                for (let i = 0; i < ownedIds.length; i += 75) {
                    const { data, error } = await supabase
                        .from('accounts')
                        .select('id,profile_id,provider')
                        .in('profile_id', ownedIds.slice(i, i + 75));
                    if (error) throw error;
                    accountRows.push(...(data || []));
                }
                const matchingAccounts = accountRows.filter((account) => normalizeProfileAccountType(account.provider || '') === store);
                for (let i = 0; i < matchingAccounts.length; i += 25) {
                    const accountChanges = {};
                    if (hasLoginEmail) accountChanges.login_email = String(req.body.login_email).trim();
                    if (hasLoginPassword) accountChanges.login_password = String(req.body.login_password);
                    if (hasGmailPassword) accountChanges.gmail_app_password = normalizeStoredGmailAppPassword(req.body.gmail_app_password);
                    if (hasAmazon2faSecret) accountChanges.amazon_2fa_secret = String(req.body.amazon_2fa_secret).trim();
                    const results = await Promise.all(matchingAccounts.slice(i, i + 25).map((account) =>
                        supabase.from('accounts').update(accountChanges).eq('id', account.id)
                    ));
                    const failed = results.find((result) => result?.error);
                    if (failed?.error) throw failed.error;
                }
            }
        }

        let addressUpdatedCount = 0;
        if (hasAddressChanges) {
            if (hasTargetAddressRandomization) {
                // Each profile receives its own approved USPS secondary designator. Keep contact
                // changes shared, but write the randomized street/location one profile at a time.
                for (let i = 0; i < ownedIds.length; i += 20) {
                    const results = await Promise.all(ownedIds.slice(i, i + 20).map(async (profileId) => {
                        const randomized = targetRandomizedAddressByProfile.get(String(profileId));
                        if (!randomized) return { error: new Error(`Missing randomized address for profile ${profileId}.`) };
                        const { profile_id, ...randomizedLocation } = randomized;
                        return supabase.from('addresses')
                            .update({ ...addressChanges, ...randomizedLocation })
                            .eq('profile_id', profileId)
                            .select('profile_id');
                    }));
                    const failed = results.find((result) => result?.error);
                    if (failed?.error) throw failed.error;
                    addressUpdatedCount += results.reduce((sum, result) => sum + Number(result?.data?.length || 0), 0);
                }
            } else {
                for (let i = 0; i < ownedIds.length; i += 75) {
                    const { data, error } = await supabase
                        .from('addresses')
                        .update(addressChanges)
                        .in('profile_id', ownedIds.slice(i, i + 75))
                        .select('profile_id');
                    if (error) throw error;
                    addressUpdatedCount += (data || []).length;
                }
            }
            if (addressUpdatedCount !== ownedIds.length) {
                throw new Error(`Shipping details were updated for ${addressUpdatedCount} of ${ownedIds.length} selected profiles. One or more profiles are missing a shipping address.`);
            }
        }

        let paymentUpdatedCount = 0;
        if (hasPaymentChanges) {
            for (let i = 0; i < ownedIds.length; i += 75) {
                const { data, error } = await supabase
                    .from('payments')
                    .update(paymentChanges)
                    .in('profile_id', ownedIds.slice(i, i + 75))
                    .select('profile_id');
                if (error) throw error;
                paymentUpdatedCount += (data || []).length;
            }
            if (paymentUpdatedCount !== ownedIds.length) {
                throw new Error(`Payment details were updated for ${paymentUpdatedCount} of ${ownedIds.length} selected profiles. One or more profiles are missing a payment record.`);
            }
        }

        // If a paused personal Target account is already in the shared pool, keep
        // its pool login synchronized with bulk credential edits. Shipping/payment
        // remain cloned from the receiving user's template profile and are never shared.
        if (store === 'target' && (hasLoginEmail || hasLoginPassword)) {
            const personalState = await loadTargetPersonalAccountStateMap(ownedIds);
            const pausedIds = ownedIds.filter((id) => personalState.get(String(id)) === false);
            if (pausedIds.length) {
                const poolResult = await fetchAllSupabaseRowsInBatches(pausedIds, (batch) => supabase
                    .from('target_extra_accounts')
                    .select('id,source_profile_id')
                    .in('source_profile_id', batch));
                if (poolResult.error) throw poolResult.error;
                for (const poolRow of (poolResult.data || [])) {
                    const credential = updatedCredentialByProfile.get(String(poolRow.source_profile_id));
                    if (!credential?.login_email || !credential?.login_password) continue;
                    const result = await supabase.from('target_extra_accounts').update({
                        login_email: normalizeTargetExtraEmail(credential.login_email),
                        password_encrypted: encrypt(credential.login_password),
                        updated_at: new Date().toISOString()
                    }).eq('id', poolRow.id);
                    if (result.error) throw result.error;
                }
            }
        }

        // A Target profile that was actually edited must return to blue standby regardless of
        // whether its previous checkout was successful, reseller, order ID, or another error.
        // State and profile name are shared across stores, while credential-only edits affect
        // Target only when the selected bulk-edit store is Target.
        const changedTargetProfiles = (hasAddressChanges || hasPaymentChanges || hasProfileName || store === 'target')
            ? owned.filter((profile) => profileAssignedStores(profile).map(normalizeProfileAccountType).includes('target'))
            : [];
        for (let i = 0; i < changedTargetProfiles.length; i += 10) {
            await Promise.all(changedTargetProfiles.slice(i, i + 10).map((profile) => {
                const randomized = targetRandomizedAddressByProfile.get(String(profile.id)) || {};
                const { profile_id: _randomizedProfileId, ...randomizedLocation } = randomized;
                const address = { ...(profile.addresses?.[0] || {}), ...addressChanges, ...randomizedLocation };
                return syncTargetAddressVersion({
                    userId: req.user_id,
                    profileId: profile.id,
                    address,
                    forceNewVersion: true
                }).catch((error) => {
                    console.error('Target profile change marker failed after bulk update:', error.message || error);
                });
            }));
        }

        const changedPokemonProfiles = (hasAddressChanges || hasPaymentChanges || hasProfileName || store === 'pokemoncenter')
            ? owned.filter((profile) => profileAssignedStores(profile).map(normalizeProfileAccountType).includes('pokemoncenter'))
            : [];
        if (changedPokemonProfiles.length) {
            await recordPokemonCenterProfileChanges({
                userId: req.user_id,
                profiles: changedPokemonProfiles,
                reason: 'profiles_bulk_updated'
            }).catch((error) => {
                console.error('Pokémon Center profile change marker failed after bulk update:', error.message || error);
            });
        }

        const changedStores = (hasAddressChanges || hasPaymentChanges || hasProfileName)
            ? [...new Set(owned.flatMap((profile) => profileAssignedStores(profile).map(normalizeProfileAccountType)).filter(Boolean))]
            : [store];
        await markProfileSyncChanged(req.user_id, changedStores, 'profiles_bulk_updated');
        res.json({
            success: true,
            updated_count: ownedIds.length,
            profile_name_updated_count: profileNameUpdatedCount,
            profile_name: hasProfileName ? requestedProfileName : null,
            address_updated_count: addressUpdatedCount,
            payment_updated_count: paymentUpdatedCount,
            state: hasState ? requestedState : null,
            target_address_randomization_source: targetRandomizationSource,
            changed_fields: [
                ...(hasProfileName ? ['profile_name'] : []),
                ...Object.keys(addressChanges),
                ...(hasTargetAddressRandomization ? ['target_address_randomization'] : []),
                ...(hasCard ? ['card'] : []),
                ...(hasCvv ? ['cvv'] : []),
                ...(hasExpMonth ? ['exp_month'] : []),
                ...(hasExpYear ? ['exp_year'] : []),
                ...(hasLoginEmail ? ['login_email'] : []),
                ...(hasLoginPassword ? ['login_password'] : []),
                ...(hasGmailPassword ? ['gmail_app_password'] : []),
                ...(hasAmazon2faSecret ? ['amazon_2fa_secret'] : []),
                ...(hasAycd ? ['use_aycd_inbox'] : [])
            ],
            store
        });
    } catch (err) {
        const message = err.message || 'Bulk profile update failed';
        const status = message === 'This account has been revoked' ? 403
            : /randomized|randomization|source address|source location|selected profiles|USPS designator|preview/i.test(message) ? 400
                : 500;
        res.status(status).json({ error: message });
    }
});

app.delete("/profiles/bulk", auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((id) => String(id || '').trim()).filter(Boolean) : [];
        if (!ids.length) {
            return res.status(400).json({ error: 'No profile ids were provided' });
        }

        const allOwnedProfiles = await getUserProfilesWithRelations(req.user_id);
        const bulkDeletingProfiles = (allOwnedProfiles || []).filter((profile) => ids.includes(String(profile.id)));
        const bulkDeletedStores = [...new Set(bulkDeletingProfiles.flatMap((profile) => profileAssignedStores(profile)))];
        const { data: ownedProfiles, error: ownedError } = await supabase
            .from('profiles')
            .select('id')
            .eq('user_id', req.user_id)
            .in('id', ids);
        if (ownedError) {
            return res.status(500).json({ error: ownedError.message });
        }
        const ownedIds = (ownedProfiles || []).map((row) => row.id);
        if (!ownedIds.length) {
            return res.status(404).json({ error: 'No matching profiles found' });
        }

        await supabase.from('profile_store_assignments').delete().in('profile_id', ownedIds);
        await supabase.from('accounts').delete().in('profile_id', ownedIds);
        await supabase.from('payments').delete().in('profile_id', ownedIds);
        await supabase.from('addresses').delete().in('profile_id', ownedIds);
        const { error } = await supabase.from('profiles').delete().eq('user_id', req.user_id).in('id', ownedIds);
        if (error) {
            return res.status(500).json({ error: error.message });
        }
        await markProfileSyncChanged(req.user_id, bulkDeletedStores, "profiles_bulk_deleted");
        res.json({ success: true, deleted_count: ownedIds.length });
    } catch (err) {
        const status = err.message === "This account has been revoked" ? 403 : 500;
        res.status(status).json({ error: err.message });
    }
});

app.post("/profiles", auth, async (req, res) => {
    try {
        const currentUser = await ensureUserNotRevoked(req.user_id);
        const assignedStores = restrictAssignedStoresForRole(normalizeAssignedStores(req.body?.assigned_stores, req.body?.account_type), currentUser.role);
        const data = { ...req.body, account_type: assignedStores[0] || normalizeProfileAccountType(req.body?.account_type), assigned_stores: assignedStores };
        const cardLast4 = (data.card || "").slice(-4);

        await enforceProfileAssignmentLimits({ userId: req.user_id, role: currentUser.role, stores: assignedStores });

        if (!phoneRegex.test(data.phone || "")) {
            return res.status(400).json({ error: "Phone must be xxxxxxxxxx" });
        }

        const existingProfiles = await getUserProfilesWithRelations(req.user_id);
        const duplicateError = findDuplicateAcrossAssignedStores(
            existingProfiles,
            null,
            assignedStores,
            data.profile_name,
            data.email,
            data.phone,
            cardLast4
        );

        if (duplicateError) {
            return res.status(400).json({ error: duplicateError });
        }

        const { data: createdProfile, error: profileError } = await supabase
            .from("profiles")
            .insert({
                user_id: req.user_id,
                profile_name: data.profile_name,
                account_type: data.account_type
            })
            .select()
            .single();

        if (profileError || !createdProfile) {
            return res.status(500).json({ error: profileError?.message || "Profile creation failed" });
        }

        await upsertProfileRelations(createdProfile.id, data);
        await replaceProfileStoreAssignments(req.user_id, createdProfile.id, assignedStores);
        if (assignedStores.map(normalizeProfileAccountType).includes('target')) {
            await syncTargetAddressVersion({ userId: req.user_id, profileId: createdProfile.id, address: data }).catch((err) => {
                console.error('Target address version capture failed after profile create:', err.message || err);
            });
        }
        await markProfileSyncChanged(req.user_id, assignedStores, "profile_created");

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message || "Profile creation failed" });
    }
});

app.put("/profiles/:id", auth, async (req, res) => {
    try {
        const id = req.params.id;
        const currentUser = await ensureUserNotRevoked(req.user_id);
        const assignedStores = restrictAssignedStoresForRole(normalizeAssignedStores(req.body?.assigned_stores, req.body?.account_type), currentUser.role);
        const data = { ...req.body, account_type: assignedStores[0] || normalizeProfileAccountType(req.body?.account_type), assigned_stores: assignedStores };
        const cardLast4 = (data.card || "").slice(-4);

        await enforceProfileAssignmentLimits({ userId: req.user_id, role: currentUser.role, stores: assignedStores, excludeProfileId: id });

        if (!phoneRegex.test(data.phone || "")) {
            return res.status(400).json({ error: "Phone must be xxxxxxxxxx" });
        }

        const existingProfiles = await getUserProfilesWithRelations(req.user_id);
        const currentProfile = existingProfiles.find((profile) => String(profile.id) === String(id));
        const previousStores = profileAssignedStores(currentProfile || {});
        const previousAddress = currentProfile?.addresses?.[0] || {};
        const previousPayment = currentProfile?.payments?.[0] || {};
        const duplicateFieldsChanged =
            String(currentProfile?.profile_name || "") !== String(data.profile_name || "") ||
            String(previousAddress.email || "").toLowerCase() !== String(data.email || "").toLowerCase() ||
            String(previousAddress.phone || "") !== String(data.phone || "") ||
            String(previousPayment.card_last4 || "") !== String(cardLast4 || "");

        // When editing an existing profile to add another store assignment, do not re-block the
        // store assignment that the profile already has. Older data can contain duplicate phone/card
        // values inside the existing store, and that should not prevent adding Target/Sam's Club/etc.
        // If the user actually changes shared identity/payment fields, validate every assigned store.
        const storesToDuplicateCheck = duplicateFieldsChanged
            ? assignedStores
            : assignedStores.filter((store) => !previousStores.includes(store));

        const duplicateError = storesToDuplicateCheck.length ? findDuplicateAcrossAssignedStores(
            existingProfiles,
            id,
            storesToDuplicateCheck,
            data.profile_name,
            data.email,
            data.phone,
            cardLast4
        ) : null;

        if (duplicateError) {
            return res.status(400).json({ error: duplicateError });
        }

        const { error: profileError } = await supabase
            .from("profiles")
            .update({
                profile_name: data.profile_name,
                account_type: data.account_type
            })
            .eq("id", id)
            .eq("user_id", req.user_id);

        if (profileError) {
            return res.status(500).json({ error: profileError.message });
        }

        await upsertProfileRelations(id, data);
        await replaceProfileStoreAssignments(req.user_id, id, assignedStores);
        if ([...new Set([...previousStores, ...assignedStores])].map(normalizeProfileAccountType).includes('target')) {
            await syncTargetAddressVersion({ userId: req.user_id, profileId: id, address: data, forceNewVersion: true }).catch((err) => {
                console.error('Target profile change marker failed after profile update:', err.message || err);
            });
        }
        if ([...new Set([...previousStores, ...assignedStores])].map(normalizeProfileAccountType).includes('pokemoncenter')) {
            await recordPokemonCenterProfileChanges({
                userId: req.user_id,
                profiles: [{ ...(currentProfile || {}), id, profile_name: data.profile_name || currentProfile?.profile_name || '' }],
                reason: 'profile_updated'
            }).catch((err) => {
                console.error('Pokémon Center profile change marker failed after profile update:', err.message || err);
            });
        }
        await markProfileSyncChanged(req.user_id, [...new Set([...previousStores, ...assignedStores])], "profile_updated");

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message || "Profile update failed" });
    }
});

app.delete("/profiles/:id", auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);

        const id = req.params.id;
        const ownedProfiles = await getUserProfilesWithRelations(req.user_id);
        const deletingProfile = (ownedProfiles || []).find((profile) => String(profile.id) === String(id));
        const deletedStores = profileAssignedStores(deletingProfile || {});

        await supabase.from("profile_store_assignments").delete().eq("profile_id", id);
        await supabase.from("accounts").delete().eq("profile_id", id);
        await supabase.from("payments").delete().eq("profile_id", id);
        await supabase.from("addresses").delete().eq("profile_id", id);

        const { error } = await supabase
            .from("profiles")
            .delete()
            .eq("id", id)
            .eq("user_id", req.user_id);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        await markProfileSyncChanged(req.user_id, deletedStores, "profile_deleted");
        res.json({ success: true });
    } catch (err) {
        const status = err.message === "This account has been revoked" ? 403 : 500;
        res.status(status).json({ error: err.message });
    }
});

/* ================= ADMIN USERS ================= */

app.get("/admin/users", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);

        const loadAll = req.query.all === "1";
        const page = Math.max(parseInt(req.query.page || "1", 10), 1);
        const limit = loadAll ? 1000 : Math.min(Math.max(parseInt(req.query.limit || "10", 10), 1), 10);
        const from = (page - 1) * limit;
        const to = from + limit - 1;

        const ownerAdminId = req.query.owner_admin_id || "";
        const roleFilter = req.query.role || "";
        const createdAfter = req.query.created_after || "";
        const createdBefore = req.query.created_before || "";

        let usersQuery = supabase
            .from("users")
            .select("*", { count: "exact" })
            .order("created_at", { ascending: false });

        if (!loadAll) {
            usersQuery = usersQuery.range(from, to);
        }

        if (currentUser.role !== "super_admin") {
            usersQuery = usersQuery.eq("owner_admin_id", currentUser.id);
        } else {
            if (ownerAdminId) {
                usersQuery = usersQuery.eq("owner_admin_id", ownerAdminId);
            }
            if (roleFilter) {
                usersQuery = usersQuery.eq("role", roleFilter);
            }
            if (createdAfter) {
                usersQuery = usersQuery.gte("created_at", createdAfter);
            }
            if (createdBefore) {
                usersQuery = usersQuery.lte("created_at", createdBefore);
            }
        }

        const { data: users, error, count } = await usersQuery;

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        const ownerIds = [...new Set((users || []).map((u) => u.owner_admin_id).filter(Boolean))];
        let ownerMap = {};

        if (ownerIds.length) {
            const { data: owners } = await supabase
                .from("users")
                .select("id, email, discord_username, discord_display_name")
                .in("id", ownerIds);

            ownerMap = Object.fromEntries((owners || []).map((o) => [o.id, formatDiscordDisplayName(o)]));
        }

        const userIds = (users || []).map((u) => u.id);
        let profileCountMap = {};

        if (userIds.length) {
            const { data: profiles } = await supabase
                .from("profiles")
                .select("id, user_id")
                .in("user_id", userIds);

            for (const p of profiles || []) {
                profileCountMap[p.user_id] = (profileCountMap[p.user_id] || 0) + 1;
            }
        }

        const runStatusMap = await loadStoreRunStatusForUsers(userIds).catch(() => new Map());

        const settingsDiscordMap = {};
        for (const u of users || []) {
            if (!u.discord_user_id || !u.discord_username || !u.discord_display_name) {
                settingsDiscordMap[u.id] = await getUserDiscordIdentity(u).catch(() => ({}));
            }
        }

        const output = (users || []).map((u) => {
            const identity = settingsDiscordMap[u.id] || {};
            const merged = {
                ...u,
                discord_user_id: normalizeDiscordUserId(u.discord_user_id || identity.discord_user_id || ''),
                discord_username: u.discord_username || identity.discord_username || '',
                discord_display_name: u.discord_display_name || identity.discord_display_name || '',
                discord_avatar: u.discord_avatar || identity.discord_avatar || '',
                discord_email: u.discord_email || identity.discord_email || '',
                discord_connected_at: u.discord_connected_at || identity.discord_connected_at || null,
                profile_count: profileCountMap[u.id] || 0,
                owner_admin_email: u.owner_admin_id ? ownerMap[u.owner_admin_id] || "" : "",
                owner_admin_display: u.owner_admin_id ? ownerMap[u.owner_admin_id] || "" : "",
                store_run_status: runStatusMap.get(String(u.id)) || {},
            };
            merged.user_display = formatDiscordDisplayName(merged);
            return merged;
        });

        res.json({
            items: output,
            page: loadAll ? 1 : page,
            limit,
            total: count || output.length || 0,
            total_pages: loadAll ? 1 : Math.ceil((count || 0) / limit)
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/admin/admin-owners", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);

        if (currentUser.role !== "super_admin") {
            return res.json([{ id: currentUser.id, email: currentUser.email }]);
        }

        const { data, error } = await supabase
            .from("users")
            .select("id, email, discord_username, discord_display_name")
            .in("role", ["admin", "super_admin"])
            .order("email", { ascending: true });

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        res.json(data || []);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch("/admin/users/:id/revoke", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const targetId = req.params.id;
        const targetUser = await getUserById(targetId);

        if (!targetUser) {
            return res.status(404).json({ error: "User not found" });
        }

        if (targetUser.role === "super_admin") {
            return res.status(400).json({ error: "Super admin account cannot be revoked" });
        }

        if (currentUser.role !== "super_admin") {
            const allowed = await canManageTarget(currentUser, targetUser);
            if (!allowed) {
                return res.status(403).json({ error: "You can only manage users in your own admin tree" });
            }
            if (targetUser.role === "admin") {
                return res.status(403).json({ error: "Only super admin can revoke admins" });
            }
        }

        const { error } = await supabase
            .from("users")
            .update({ revoked: true })
            .eq("id", targetId);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch("/admin/users/:id/restore", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const targetId = req.params.id;
        const targetUser = await getUserById(targetId);

        if (!targetUser) {
            return res.status(404).json({ error: "User not found" });
        }

        if (targetUser.role === "super_admin") {
            return res.status(400).json({ error: "Super admin account cannot be restored here" });
        }

        if (currentUser.role !== "super_admin") {
            const allowed = await canManageTarget(currentUser, targetUser);
            if (!allowed) {
                return res.status(403).json({ error: "You can only manage users in your own admin tree" });
            }
            if (targetUser.role === "admin") {
                return res.status(403).json({ error: "Only super admin can restore admins" });
            }
        }

        const { error } = await supabase
            .from("users")
            .update({ revoked: false })
            .eq("id", targetId);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


app.get('/admin/organizations', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can manage admin organizations.' });
        const { data: orgs, error } = await supabase.from('admin_organizations').select('*').order('name');
        if (error) throw error;
        const { data: members } = await supabase.from('admin_organization_members').select('organization_id,user_id,member_role,users(id,email,role)');
        res.json((orgs || []).map(org => ({ ...org, members: (members || []).filter(m => m.organization_id === org.id).map(m => ({ ...m.users, member_role: m.member_role })) })));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/admin/organizations/merge', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Only super admin can merge admin accounts.' });
        const name = String(req.body?.name || '').trim();
        const ownerUserId = String(req.body?.owner_user_id || '').trim();
        const webhookOwnerUserId = String(req.body?.webhook_owner_user_id || '').trim();
        const memberUserIds = [...new Set([ownerUserId, webhookOwnerUserId, ...(Array.isArray(req.body?.member_user_ids) ? req.body.member_user_ids : [])].filter(Boolean))];
        if (!name || !ownerUserId || !webhookOwnerUserId || memberUserIds.length < 2) return res.status(400).json({ error: 'Organization name, owner, webhook source, and at least two members are required.' });
        const { data: users, error: usersError } = await supabase.from('users').select('id,email,role').in('id', memberUserIds);
        if (usersError) throw usersError;
        if ((users || []).length !== memberUserIds.length || (users || []).some(u => u.role !== 'admin')) return res.status(400).json({ error: 'Every organization member must be an existing admin account.' });
        const { data: existingMemberships } = await supabase.from('admin_organization_members').select('organization_id,user_id').in('user_id', memberUserIds);
        const existingOrgIds = [...new Set((existingMemberships || []).map(x => x.organization_id))];
        let org;
        if (existingOrgIds.length) {
            const { data, error } = await supabase.from('admin_organizations').update({ name, owner_user_id: ownerUserId, webhook_owner_user_id: webhookOwnerUserId, updated_at: new Date().toISOString() }).eq('id', existingOrgIds[0]).select('*').single();
            if (error) throw error; org = data;
            if (existingOrgIds.length > 1) await supabase.from('admin_organizations').delete().in('id', existingOrgIds.slice(1));
        } else {
            const { data, error } = await supabase.from('admin_organizations').insert({ name, owner_user_id: ownerUserId, webhook_owner_user_id: webhookOwnerUserId }).select('*').single();
            if (error) throw error; org = data;
        }
        await supabase.from('admin_organization_members').delete().in('user_id', memberUserIds);
        const rows = memberUserIds.map(id => ({ organization_id: org.id, user_id: id, member_role: id === ownerUserId ? 'owner' : 'admin' }));
        const { error: memberError } = await supabase.from('admin_organization_members').insert(rows);
        if (memberError) throw memberError;
        // Preserve Lord Fumbler (or selected source) webhook settings exactly where they are.
        // The organization points at that account as its shared webhook owner; no URLs are overwritten or deleted.
        res.json({ success: true, organization: org, webhook_source_preserved: webhookOwnerUserId });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.patch("/admin/users/:id/promote", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);

        if (currentUser.role !== "super_admin") {
            return res.status(403).json({ error: "Only super admin can promote users to admin" });
        }

        const targetId = req.params.id;
        const targetUser = await getUserById(targetId);

        if (!targetUser) {
            return res.status(404).json({ error: "User not found" });
        }

        if (targetUser.role !== "user") {
            return res.status(400).json({ error: "Only user accounts can be promoted" });
        }

        // Preserve owner_admin_id when promoting a user who was invited by an admin.
        // This lets the promoted account open its own admin panel while its personal checkout
        // webhooks still route under the original owner admin.
        const { error } = await supabase
            .from("users")
            .update({
                role: "admin",
                revoked: false
            })
            .eq("id", targetId);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch("/admin/users/:id/demote", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);

        if (currentUser.role !== "super_admin") {
            return res.status(403).json({ error: "Only super admin can demote admins" });
        }

        const targetId = req.params.id;
        const targetUser = await getUserById(targetId);

        if (!targetUser) {
            return res.status(404).json({ error: "User not found" });
        }

        if (targetUser.role !== "admin") {
            return res.status(400).json({ error: "Only admin accounts can be demoted" });
        }

        if (targetUser.email === SUPER_ADMIN_EMAIL) {
            return res.status(400).json({ error: "Super admin cannot be demoted" });
        }

        const fallbackOwnerId = targetUser.owner_admin_id || currentUser.id;

        const { error: reassignError } = await supabase
            .from("users")
            .update({ owner_admin_id: fallbackOwnerId })
            .eq("owner_admin_id", targetUser.id);

        if (reassignError) {
            return res.status(500).json({ error: reassignError.message });
        }

        const { error: demoteError } = await supabase
            .from("users")
            .update({
                role: "user",
                owner_admin_id: fallbackOwnerId,
                revoked: false
            })
            .eq("id", targetUser.id);

        if (demoteError) {
            return res.status(500).json({ error: demoteError.message });
        }

        res.json({
            success: true,
            message: "Admin demoted and owned users moved to the correct parent admin"
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete("/admin/users/:id", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const targetId = req.params.id;
        const targetUser = await getUserById(targetId);

        if (!targetUser) {
            return res.status(404).json({ error: "User not found" });
        }

        if (targetUser.role === "super_admin") {
            return res.status(400).json({ error: "Super admin account cannot be deleted" });
        }

        if (currentUser.role !== "super_admin") {
            const allowed = await canManageTarget(currentUser, targetUser);
            if (!allowed) {
                return res.status(403).json({ error: "You can only delete users in your own admin tree" });
            }
            if (targetUser.role === "admin") {
                return res.status(403).json({ error: "Only super admin can delete admins" });
            }
        }

        if (currentUser.role === "super_admin" && targetUser.role === "admin") {
            await supabase
                .from("users")
                .update({ owner_admin_id: currentUser.id })
                .eq("owner_admin_id", targetUser.id);
        }

        const { data: profiles, error: profilesError } = await supabase
            .from("profiles")
            .select("id")
            .eq("user_id", targetId);

        if (profilesError) {
            return res.status(500).json({ error: profilesError.message });
        }

        const profileIds = (profiles || []).map((profile) => profile.id);

        if (profileIds.length) {
            await supabase.from("accounts").delete().in("profile_id", profileIds);
            await supabase.from("payments").delete().in("profile_id", profileIds);
            await supabase.from("addresses").delete().in("profile_id", profileIds);
            await supabase.from("profiles").delete().in("id", profileIds);
        }

        await supabase.from("invite_codes").delete().eq("used_by", targetId);

        const { error: deleteError } = await supabase
            .from("users")
            .delete()
            .eq("id", targetId);

        if (deleteError) {
            return res.status(500).json({ error: deleteError.message });
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/* ================= ADMIN INVITES ================= */

app.post("/admin/create-invite", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);

        const requestedRole = req.body?.invite_role || "user";
        const quantityRaw = Number(req.body?.quantity || 1);
        const quantity = Number.isInteger(quantityRaw) ? quantityRaw : 1;
        const requestedOwnerAdminId = String(req.body?.owner_admin_id || "").trim();

        if (!["user", "admin"].includes(requestedRole)) {
            return res.status(400).json({ error: "Invalid invite role" });
        }

        if (quantity < 1 || quantity > 10) {
            return res.status(400).json({ error: "Quantity must be between 1 and 10" });
        }

        let createdByAdminId = currentUser.id;
        let ownerAdminEmail = "";

        if (requestedRole === "admin") {
            if (currentUser.role !== "super_admin") {
                return res.status(403).json({ error: "Only super admin can create admin invites" });
            }

            if (quantity !== 1) {
                return res.status(400).json({ error: "Admin invites can only be created one at a time" });
            }
        }

        if (requestedRole === "user" && requestedOwnerAdminId) {
            if (currentUser.role !== "super_admin") {
                return res.status(403).json({ error: "Only super admin can create user invites for another admin group" });
            }

            const { data: ownerAdmin, error: ownerError } = await supabase
                .from("users")
                .select("id,email,role,revoked")
                .eq("id", requestedOwnerAdminId)
                .single();

            if (ownerError || !ownerAdmin) {
                return res.status(400).json({ error: "Selected admin owner was not found" });
            }

            if (ownerAdmin.role !== "admin") {
                return res.status(400).json({ error: "Selected owner must be an admin account" });
            }

            if (ownerAdmin.revoked) {
                return res.status(400).json({ error: "Selected admin owner is revoked" });
            }

            createdByAdminId = ownerAdmin.id;
            ownerAdminEmail = ownerAdmin.email || "";
        }

        const inviteRows = Array.from({ length: quantity }, () => ({
            code: uuidv4().slice(0, 8),
            used: false,
            canceled: false,
            created_by_admin_id: createdByAdminId,
            invite_role: requestedRole
        }));

        const { data, error } = await supabase
            .from("invite_codes")
            .insert(inviteRows)
            .select();

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        res.json({
            success: true,
            invite_role: requestedRole,
            quantity,
            owner_admin_id: createdByAdminId,
            owner_admin_email: ownerAdminEmail,
            codes: (data || []).map((row) => row.code)
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/admin/invites", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);

        const loadAll = req.query.all === "1";
        const page = Math.max(parseInt(req.query.page || "1", 10), 1);
        const limit = loadAll ? 1000 : Math.min(Math.max(parseInt(req.query.limit || "10", 10), 1), 10);
        const from = (page - 1) * limit;
        const to = from + limit - 1;

        let inviteQuery = supabase
            .from("invite_codes")
            .select("*", { count: "exact" })
            .order("created_at", { ascending: false });

        if (!loadAll) {
            inviteQuery = inviteQuery.range(from, to);
        }

        if (currentUser.role !== "super_admin") {
            inviteQuery = inviteQuery.eq("created_by_admin_id", currentUser.id);
        }

        const { data: invites, error, count } = await inviteQuery;

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        const usedByIds = [...new Set((invites || []).map((i) => i.used_by).filter(Boolean))];
        const createdByIds = [...new Set((invites || []).map((i) => i.created_by_admin_id).filter(Boolean))];
        const allLookupIds = [...new Set([...usedByIds, ...createdByIds])];

        let emailMap = {};
        if (allLookupIds.length) {
            const { data: users } = await supabase
                .from("users")
                .select("id, email")
                .in("id", allLookupIds);

            emailMap = Object.fromEntries((users || []).map((u) => [u.id, u.email]));
        }

        const output = (invites || []).map((invite) => ({
            ...invite,
            used_by_email: invite.used_by ? emailMap[invite.used_by] || "" : "",
            created_by_admin_email: invite.created_by_admin_id ? emailMap[invite.created_by_admin_id] || "" : ""
        }));

        res.json({
            items: output,
            page: loadAll ? 1 : page,
            limit,
            total: count || output.length || 0,
            total_pages: loadAll ? 1 : Math.ceil((count || 0) / limit)
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch("/admin/invites/:id/cancel", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);

        let lookup = supabase
            .from("invite_codes")
            .select("*")
            .eq("id", req.params.id);

        if (currentUser.role !== "super_admin") {
            lookup = lookup.eq("created_by_admin_id", currentUser.id);
        }

        const { data: invite, error: inviteError } = await lookup.single();

        if (inviteError || !invite) {
            return res.status(404).json({ error: "Invite not found" });
        }

        const { error } = await supabase
            .from("invite_codes")
            .update({ canceled: true })
            .eq("id", req.params.id);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete("/admin/invites/:id", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);

        let lookup = supabase
            .from("invite_codes")
            .select("*")
            .eq("id", req.params.id);

        if (currentUser.role !== "super_admin") {
            lookup = lookup.eq("created_by_admin_id", currentUser.id);
        }

        const { data: invite, error: inviteError } = await lookup.single();

        if (inviteError || !invite) {
            return res.status(404).json({ error: "Invite not found" });
        }

        const { error } = await supabase
            .from("invite_codes")
            .delete()
            .eq("id", req.params.id);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/* ================= EXPORT ================= */

function applyRequestedCurrentUserExclusion(query, req, currentUser, selectedUserId = "", column = "user_id") {
    return applyExcludeCurrentUserFilter(query, {
        currentUserRole: currentUser?.role,
        currentUserId: currentUser?.id,
        selectedUserId,
        excludeCurrentUser: String(req.query.exclude_current_user || "") === "1",
        column
    });
}

function validateTargetRaffleExportRequest(req, res, currentUser, { group = '', userId = '', splitBot = '' } = {}) {
    const validation = validateTargetRaffleExport({
        requested: String(req.query.raffle_export || '') === '1',
        currentUserRole: currentUser?.role,
        group: normalizeProfileAccountType(group || ''),
        userId,
        excludeCurrentUser: String(req.query.exclude_current_user || '') === '1',
        splitBot
    });
    if (!validation.ok) {
        res.status(validation.status || 400).json({ error: validation.error || 'Invalid Raffle Export request.' });
        return null;
    }
    return validation.requested;
}

app.get("/admin/export/accounts", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);

        let query = supabase
            .from("users")
            .select("id, email, role")
            .order("email", { ascending: true });

        if (currentUser.role !== "super_admin") {
            const ownedIds = await getScopeUserIdsForAdmin(currentUser);
            query = query.in("id", safeIn(ownedIds));
        }

        const { data, error } = await query;

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        let items = (data || []).filter(
            (u) => u.role === "user" || u.role === "admin" || u.role === "super_admin"
        );

        if (
            currentUser.role === "super_admin" &&
            !items.some((u) => u.id === currentUser.id)
        ) {
            items.unshift({
                id: currentUser.id,
                email: currentUser.email,
                role: currentUser.role
            });
        }

        const deduped = [];
        const seen = new Set();

        items.forEach((u) => {
            if (!u || !u.id || seen.has(u.id)) return;
            seen.add(u.id);
            deduped.push(u);
        });

        res.json(deduped);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/admin/export/count", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const { user_id, group } = req.query;
        const activeOnly = String(req.query.active_only || "") === "1";
        const raffleExport = validateTargetRaffleExportRequest(req, res, currentUser, { group, userId: user_id });
        if (raffleExport === null) return;

        let query = supabase
            .from("profiles")
            .select("id, user_id, account_type");

        if (currentUser.role === "super_admin") {
            if (user_id) {
                query = query.eq("user_id", user_id);
            }
        } else {
            const ownedUserIds = await getScopeUserIdsForAdmin(currentUser);

            if (user_id && !ownedUserIds.includes(user_id)) {
                return res.status(403).json({ error: "Cannot export that account" });
            }

            query = query.in("user_id", safeIn(ownedUserIds));

            if (user_id) {
                query = query.eq("user_id", user_id);
            }

        }

        query = applyRequestedCurrentUserExclusion(query, req, currentUser, user_id);

        const { data, error } = await fetchProfileExportRows(query, group);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        let filtered = await attachAndFilterProfilesByStore(data || [], group || "");
        filtered = await filterProfilesByActiveRunStatus(filtered, group || "", activeOnly);
        if (currentUser.role === 'super_admin') {
            filtered = await appendAssignedTargetExtraProfiles(filtered, group || '');
            if (raffleExport) filtered = await appendOpenTargetExtraProfilesForRaffle(filtered, currentUser.id);
        }
        res.json({ count: filtered.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/admin/export/profiles-json", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const { user_id, group } = req.query;
        const filename = (req.query.filename || "profiles").replace(/[^a-zA-Z0-9-_]/g, "");
        const activeOnly = String(req.query.active_only || "") === "1";
        const splitBotRequested = String(req.query.target_bot_split || '').trim();
        const splitBot = normalizeSplitBot(splitBotRequested);
        const raffleExport = validateTargetRaffleExportRequest(req, res, currentUser, { group, userId: user_id, splitBot });
        if (raffleExport === null) return;
        if (splitBotRequested && splitBot !== 'refract') return res.status(400).json({ error: 'This export accepts only the Refract Target split.' });
        if (splitBot && currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only.' });
        if (splitBot && normalizeProfileAccountType(group || '') !== 'target') return res.status(400).json({ error: 'Bot split exports are Target-only.' });
        if (splitBot && user_id && String(user_id) !== String(currentUser.id)) return res.status(403).json({ error: 'Bot split exports include only your own super-admin profiles.' });

        let query = supabase
            .from("profiles")
            .select(`
                *,
                addresses(*),
                payments(*),
                accounts(*)
            `)
            .order("created_at", { ascending: false });

        if (splitBot) {
            query = query.eq("user_id", currentUser.id);
        } else if (currentUser.role === "super_admin") {
            if (user_id) query = query.eq("user_id", user_id);
        } else {
            const ownedUserIds = await getScopeUserIdsForAdmin(currentUser);

            if (user_id && !ownedUserIds.includes(user_id)) {
                return res.status(403).json({ error: "Cannot export that account" });
            }

            query = query.in("user_id", safeIn(ownedUserIds));

            if (user_id) query = query.eq("user_id", user_id);
        }

        query = applyRequestedCurrentUserExclusion(query, req, currentUser, user_id);

        const { data: profiles, error } = await fetchProfileExportRows(query, group);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        let exportProfiles = await attachAndFilterProfilesByStore(profiles || [], group || "");
        exportProfiles = await filterProfilesByActiveRunStatus(exportProfiles, group || "", activeOnly);
        if (splitBot) exportProfiles = await filterProfilesForOwnTargetBotSplit(currentUser.id, exportProfiles, splitBot);
        else if (currentUser.role === 'super_admin') {
            exportProfiles = await appendAssignedTargetExtraProfiles(exportProfiles, group || '');
            if (raffleExport) exportProfiles = await appendOpenTargetExtraProfilesForRaffle(exportProfiles, currentUser.id);
        }

        const rows = exportProfiles.map((profile) => {
            const address = profile.addresses?.[0] || {};
            const payment = profile.payments?.[0] || {};

            let cardNumber = "";
            let cardCvv = "";

            try {
                cardNumber = payment.card_encrypted ? decrypt(payment.card_encrypted) : "";
            } catch { }

            try {
                cardCvv = payment.cvv_encrypted ? decrypt(payment.cvv_encrypted) : "";
            } catch { }

            const billingSameAsShipping =
                !address.billing_first_name &&
                !address.billing_last_name &&
                !address.billing_address1 &&
                !address.billing_city &&
                !address.billing_state &&
                !address.billing_zip &&
                !address.billing_phone;

            return {
                id: profile.id,
                createdAt: profile.created_at ? new Date(profile.created_at).getTime() : Date.now(),
                updatedAt: profile.updated_at ? new Date(profile.updated_at).getTime() : Date.now(),
                name: profile.profile_name || "",
                email: address.email || "",
                oneTimeUse: false,
                shipping: {
                    firstName: address.first_name || "",
                    lastName: address.last_name || "",
                    address1: address.address1 || "",
                    address2: address.address2 || "",
                    city: address.city || "",
                    province: address.state || "",
                    postalCode: address.zip || "",
                    country: address.country || "United States",
                    phone: address.phone || ""
                },
                billing: {
                    sameAsShipping: billingSameAsShipping,
                    firstName: address.billing_first_name || "",
                    lastName: address.billing_last_name || "",
                    address1: address.billing_address1 || "",
                    address2: address.billing_address2 || "",
                    city: address.billing_city || "",
                    province: address.billing_state || null,
                    postalCode: address.billing_zip || "",
                    country: address.billing_country || null,
                    phone: address.billing_phone || ""
                },
                payment: {
                    name: payment.card_name || `${address.first_name || ""} ${address.last_name || ""}`.trim(),
                    num: cardNumber,
                    year: payment.exp_year || "",
                    month: payment.exp_month || "",
                    cvv: cardCvv
                }
            };
        });

        res.setHeader("Content-Type", "application/json");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}.json"`);
        res.send(JSON.stringify(rows, null, 2));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

function twoDigitYear(value) {
    const text = String(value || "").trim();
    if (!text) return "";
    return text.length === 4 ? text.slice(-2) : text.padStart(2, "0");
}

function twoDigitMonth(value) {
    const text = String(value || "").trim();
    if (!text) return "";
    return text.padStart(2, "0");
}

function countryForStellar(value) {
    const text = String(value || "").trim();
    if (!text) return "US";
    if (/^(united states|usa|us|u\.s\.|u\.s\.a\.)$/i.test(text)) return "US";
    return text;
}

function stateForStellar(value) {
    const text = String(value || "").trim();
    if (!text) return "";
    const normalized = text.toLowerCase().replace(/[^a-z]/g, "");
    const states = {
        alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA",
        colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA",
        hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA",
        kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
        massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS",
        missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", newhampshire: "NH",
        newjersey: "NJ", newmexico: "NM", newyork: "NY", northcarolina: "NC",
        northdakota: "ND", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA",
        rhodeisland: "RI", southcarolina: "SC", southdakota: "SD", tennessee: "TN",
        texas: "TX", utah: "UT", vermont: "VT", virginia: "VA", washington: "WA",
        westvirginia: "WV", wisconsin: "WI", wyoming: "WY", districtofcolumbia: "DC",
        dc: "DC", puertorico: "PR"
    };
    if (/^[A-Za-z]{2}$/.test(text)) return text.toUpperCase();
    return states[normalized] || text;
}

function cardTypeForNumber(cardNumber) {
    const digits = String(cardNumber || "").replace(/\D/g, "");
    if (/^4/.test(digits)) return "Visa";
    if (/^(5[1-5]|2[2-7])/.test(digits)) return "MasterCard";
    if (/^3[47]/.test(digits)) return "Amex";
    if (/^6/.test(digits)) return "Discover";
    return "";
}

function buildStellarProfileRows(profiles = []) {
    return (Array.isArray(profiles) ? profiles : []).map((profile) => {
        const address = profile.addresses?.[0] || {};
        const payment = profile.payments?.[0] || {};

        let cardNumber = "";
        let cardCvv = "";

        try {
            cardNumber = payment.card_encrypted ? decrypt(payment.card_encrypted) : "";
        } catch { }

        try {
            cardCvv = payment.cvv_encrypted ? decrypt(payment.cvv_encrypted) : "";
        } catch { }

        const billingSameAsShipping = !(
            address.billing_first_name ||
            address.billing_last_name ||
            address.billing_address1 ||
            address.billing_address2 ||
            address.billing_city ||
            address.billing_state ||
            address.billing_zip ||
            address.billing_country ||
            address.billing_phone
        );

        const ship = {
            firstName: address.first_name || "",
            lastName: address.last_name || "",
            country: countryForStellar(address.country),
            address: address.address1 || "",
            address2: address.address2 || "",
            state: stateForStellar(address.state),
            city: address.city || "",
            zipcode: address.zip || ""
        };

        const bill = billingSameAsShipping ? { ...ship } : {
            firstName: address.billing_first_name || "",
            lastName: address.billing_last_name || "",
            country: countryForStellar(address.billing_country || address.country),
            address: address.billing_address1 || "",
            address2: address.billing_address2 || "",
            state: stateForStellar(address.billing_state),
            city: address.billing_city || "",
            zipcode: address.billing_zip || ""
        };

        return {
            profileName: profile.profile_name || "",
            email: address.email || "",
            phone: address.phone || "",
            shipping: ship,
            billingAsShipping: billingSameAsShipping,
            oneCheckoutPerProfile: false,
            billing: bill,
            payment: {
                cardName: payment.card_name || `${address.first_name || ""} ${address.last_name || ""}`.trim(),
                cardType: cardTypeForNumber(cardNumber),
                cardNumber,
                cardMonth: twoDigitMonth(payment.exp_month),
                cardYear: twoDigitYear(payment.exp_year),
                cardCvv
            }
        };
    });
}

function fourDigitYear(value) {
    const text = String(value || "").trim();
    if (!text) return "";
    return text.length === 2 ? `20${text}` : text;
}

function shikariMonth(value) {
    const text = String(value || "").trim();
    if (!text) return "";
    const parsed = parseInt(text, 10);
    return Number.isFinite(parsed) ? String(parsed) : text;
}

function csvCell(value) {
    const text = String(value ?? "");
    if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
    return text;
}

function csvLine(values) {
    return values.map(csvCell).join(",");
}

function targetBotSplitSettingKey(userId) {
    return `target_bot_split:${userId}`;
}

async function loadOwnTargetProfilesForBotSplit(userId) {
    const { data: profiles, error } = await supabase
        .from('profiles')
        .select(`
            *,
            addresses(*),
            payments(*),
            accounts(*)
        `)
        .eq('user_id', userId)
        .order('created_at', { ascending: false });
    if (error) throw new Error(error.message);
    const targetProfiles = await attachAndFilterProfilesByStore(profiles || [], 'target');
    return targetProfiles.filter((profile) => String(profile.user_id || '') === String(userId));
}

function buildTargetBotSplitRows(profiles = []) {
    const rowsByProfileId = new Map();
    const { addressDistribution } = buildPhysicalAddressDistribution(profiles, []);
    for (const group of addressDistribution || []) {
        for (const profileId of group.profile_ids || []) {
            rowsByProfileId.set(String(profileId), {
                address_key: group.group_key || `profile:${profileId}`,
                address_label: group.label || 'Address unavailable'
            });
        }
    }
    return (Array.isArray(profiles) ? profiles : []).map((profile) => {
        const id = String(profile.id || '');
        const grouped = rowsByProfileId.get(id);
        const address = profile.addresses?.[0] || {};
        return {
            id,
            profile_name: profile.profile_name || '',
            address_key: grouped?.address_key || targetPhysicalAddressKey(address) || `profile:${id}`,
            address_label: grouped?.address_label || targetPhysicalAddressLabel(address) || 'Address unavailable'
        };
    }).filter((row) => row.id);
}

function summarizeTargetBotSplit(split = {}, rows = []) {
    const assignments = split.assignments && typeof split.assignments === 'object' ? split.assignments : {};
    const activeBots = normalizeActiveSplitBots(split.active_bots, DEFAULT_ACTIVE_TARGET_SPLIT_BOTS);
    const counts = Object.fromEntries(TARGET_BOT_SPLIT_BOTS.map((bot) => [bot, 0]));
    const addresses = new Map();
    for (const row of rows) {
        const bot = normalizeSplitBot(assignments[row.id]);
        if (!bot) continue;
        counts[bot] += 1;
        if (!addresses.has(row.address_key)) {
            addresses.set(row.address_key, {
                address_key: row.address_key,
                address_label: row.address_label,
                total: 0,
                counts: Object.fromEntries(TARGET_BOT_SPLIT_BOTS.map((name) => [name, 0]))
            });
        }
        const address = addresses.get(row.address_key);
        address.total += 1;
        address.counts[bot] += 1;
    }
    return {
        version: 1,
        revision: Math.max(0, Number.parseInt(split.revision, 10) || 0),
        active_bots: activeBots,
        updated_at: split.updated_at || null,
        assignments,
        total_profiles: rows.length,
        counts,
        address_breakdown: [...addresses.values()].sort((a, b) => b.total - a.total || a.address_label.localeCompare(b.address_label))
    };
}

async function ensureOwnTargetBotSplit(userId, { forceRebalance = false, activeBots = null } = {}) {
    const profiles = await loadOwnTargetProfilesForBotSplit(userId);
    const rows = buildTargetBotSplitRows(profiles);
    const saved = await getAppSetting(targetBotSplitSettingKey(userId), {});
    const requestedActiveBots = activeBots == null
        ? normalizeActiveSplitBots(saved?.active_bots, DEFAULT_ACTIVE_TARGET_SPLIT_BOTS)
        : normalizeActiveSplitBots(activeBots, []);
    if (!requestedActiveBots.length) throw new Error('Select at least one bot for this week.');
    const needsRefresh = forceRebalance || !isSplitCurrent(saved, rows, requestedActiveBots);
    let split = saved;
    if (needsRefresh) {
        const priorRevision = Math.max(0, Number.parseInt(saved?.revision, 10) || 0);
        const revision = forceRebalance ? priorRevision + 1 : priorRevision;
        split = {
            ...buildBalancedTargetBotSplit(rows, { revision, activeBots: requestedActiveBots }),
            updated_at: new Date().toISOString()
        };
        await setAppSetting(targetBotSplitSettingKey(userId), split);
    }
    return {
        profiles,
        rows,
        split: summarizeTargetBotSplit(split, rows),
        auto_updated: needsRefresh && !forceRebalance,
        rebalanced: forceRebalance
    };
}

function targetBotSplitStatusPayload(result) {
    const { assignments, ...status } = result.split;
    return {
        ...status,
        bots: TARGET_BOT_SPLIT_BOTS,
        scope: 'signed_in_super_admin_target_profiles_only',
        auto_updated: Boolean(result.auto_updated),
        rebalanced: Boolean(result.rebalanced)
    };
}

async function filterProfilesForOwnTargetBotSplit(userId, profiles = [], bot = '') {
    const normalizedBot = normalizeSplitBot(bot);
    if (!normalizedBot) throw new Error('Choose Refract, Valor, Shikari, or Polar for the Target split export.');
    const result = await ensureOwnTargetBotSplit(userId);
    if (!result.split.active_bots.includes(normalizedBot)) {
        throw new Error(`${normalizedBot} is not active in this week's Target bot split.`);
    }
    return (Array.isArray(profiles) ? profiles : []).filter((profile) =>
        result.split.assignments[String(profile.id || '')] === normalizedBot
    );
}

app.get('/admin/target-bot-split', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') {
            return res.status(403).json({ error: 'Only the signed-in super admin can split their own Target profiles.' });
        }
        const result = await ensureOwnTargetBotSplit(currentUser.id);
        res.json(targetBotSplitStatusPayload(result));
    } catch (err) {
        res.status(500).json({ error: err.message || 'Could not load the Target bot split.' });
    }
});

app.post('/admin/target-bot-split/rebalance', auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        if (currentUser.role !== 'super_admin') {
            return res.status(403).json({ error: 'Only the signed-in super admin can rebalance their own Target profiles.' });
        }
        if (!Array.isArray(req.body?.active_bots)) {
            return res.status(400).json({ error: 'Choose at least one active bot.' });
        }
        const activeBots = normalizeActiveSplitBots(req.body.active_bots, []);
        if (!activeBots.length) return res.status(400).json({ error: 'Choose at least one active bot.' });
        const result = await ensureOwnTargetBotSplit(currentUser.id, { forceRebalance: true, activeBots });
        res.json(targetBotSplitStatusPayload(result));
    } catch (err) {
        res.status(500).json({ error: err.message || 'Could not rebalance the Target bot split.' });
    }
});



function countryForPolar(value) {
    const text = String(value || "").trim();
    if (!text || /^(united states|usa|us|u\.s\.|u\.s\.a\.)$/i.test(text)) return "United States";
    return text;
}

function stateForPolar(value) {
    const text = String(value || "").trim();
    if (!text) return "";
    const byCode = {
        AL:"Alabama", AK:"Alaska", AZ:"Arizona", AR:"Arkansas", CA:"California", CO:"Colorado", CT:"Connecticut", DE:"Delaware",
        FL:"Florida", GA:"Georgia", HI:"Hawaii", ID:"Idaho", IL:"Illinois", IN:"Indiana", IA:"Iowa", KS:"Kansas", KY:"Kentucky",
        LA:"Louisiana", ME:"Maine", MD:"Maryland", MA:"Massachusetts", MI:"Michigan", MN:"Minnesota", MS:"Mississippi", MO:"Missouri",
        MT:"Montana", NE:"Nebraska", NV:"Nevada", NH:"New Hampshire", NJ:"New Jersey", NM:"New Mexico", NY:"New York",
        NC:"North Carolina", ND:"North Dakota", OH:"Ohio", OK:"Oklahoma", OR:"Oregon", PA:"Pennsylvania", RI:"Rhode Island",
        SC:"South Carolina", SD:"South Dakota", TN:"Tennessee", TX:"Texas", UT:"Utah", VT:"Vermont", VA:"Virginia", WA:"Washington",
        WV:"West Virginia", WI:"Wisconsin", WY:"Wyoming", DC:"District of Columbia", PR:"Puerto Rico"
    };
    const code = text.toUpperCase();
    return byCode[code] || text;
}

function polarProfileGroupLabel(group) {
    const key = String(group || "").trim().toLowerCase();
    const labels = {
        general: "general",
        walmart: "walmart",
        target: "target",
        samsclub: "sam's club",
        costco: "costco",
        crunchyroll: "crunchyroll",
        pokemoncenter: "pokemon center",
        amazon: "amazon",
        bandai: "premium bandai",
        raffle: "raffle"
    };
    return labels[key] || (key || "all groups");
}

app.get("/admin/export/profiles-polar-json", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const { user_id, group } = req.query;
        const filename = (req.query.filename || "polar-profiles").replace(/[^a-zA-Z0-9-_]/g, "");
        const activeOnly = String(req.query.active_only || "") === "1";
        const splitBotRequested = String(req.query.target_bot_split || '').trim();
        const splitBot = normalizeSplitBot(splitBotRequested);
        const raffleExport = validateTargetRaffleExportRequest(req, res, currentUser, { group, userId: user_id, splitBot });
        if (raffleExport === null) return;
        if (splitBotRequested && splitBot !== 'polar') return res.status(400).json({ error: 'This export accepts only the Polar Target split.' });
        if (splitBot && currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only.' });
        if (splitBot && normalizeProfileAccountType(group || '') !== 'target') return res.status(400).json({ error: 'Bot split exports are Target-only.' });
        if (splitBot && user_id && String(user_id) !== String(currentUser.id)) return res.status(403).json({ error: 'Bot split exports include only your own super-admin profiles.' });

        let query = supabase
            .from("profiles")
            .select(`
                *,
                addresses(*),
                payments(*),
                accounts(*)
            `)
            .order("created_at", { ascending: false });

        if (splitBot) {
            query = query.eq("user_id", currentUser.id);
        } else if (currentUser.role === "super_admin") {
            if (user_id) query = query.eq("user_id", user_id);
        } else {
            const ownedUserIds = await getScopeUserIdsForAdmin(currentUser);
            if (user_id && !ownedUserIds.includes(user_id)) {
                return res.status(403).json({ error: "Cannot export that account" });
            }
            query = query.in("user_id", safeIn(ownedUserIds));
            if (user_id) query = query.eq("user_id", user_id);
        }

        query = applyRequestedCurrentUserExclusion(query, req, currentUser, user_id);

        const { data: profiles, error } = await fetchProfileExportRows(query, group);
        if (error) return res.status(500).json({ error: error.message });

        let exportProfiles = await attachAndFilterProfilesByStore(profiles || [], group || "");
        exportProfiles = await filterProfilesByActiveRunStatus(exportProfiles, group || "", activeOnly);
        if (splitBot) exportProfiles = await filterProfilesForOwnTargetBotSplit(currentUser.id, exportProfiles, splitBot);
        else if (currentUser.role === 'super_admin') {
            exportProfiles = await appendAssignedTargetExtraProfiles(exportProfiles, group || '');
            if (raffleExport) exportProfiles = await appendOpenTargetExtraProfilesForRaffle(exportProfiles, currentUser.id);
        }

        const rows = exportProfiles.map((profile) => {
            const address = profile.addresses?.[0] || {};
            const payment = profile.payments?.[0] || {};
            let cardNumber = "";
            let cardCvv = "";
            try { cardNumber = payment.card_encrypted ? decrypt(payment.card_encrypted) : ""; } catch { }
            try { cardCvv = payment.cvv_encrypted ? decrypt(payment.cvv_encrypted) : ""; } catch { }

            const shippingName = `${address.first_name || ""} ${address.last_name || ""}`.trim();
            const billingHasSeparate = Boolean(
                address.billing_first_name || address.billing_last_name || address.billing_address1 || address.billing_address2 ||
                address.billing_city || address.billing_state || address.billing_zip || address.billing_phone || address.billing_country
            );
            const billingName = billingHasSeparate
                ? `${address.billing_first_name || ""} ${address.billing_last_name || ""}`.trim()
                : shippingName;

            const shippingAddress = {
                name: shippingName,
                email: address.email || "",
                phone: address.phone || "",
                line1: address.address1 || "",
                line2: address.address2 || "",
                line3: "",
                postCode: address.zip || "",
                city: address.city || "",
                country: countryForPolar(address.country),
                state: stateForPolar(address.state)
            };
            const billingAddress = billingHasSeparate ? {
                name: billingName,
                email: address.email || "",
                phone: address.billing_phone || address.phone || "",
                line1: address.billing_address1 || "",
                line2: address.billing_address2 || "",
                line3: "",
                postCode: address.billing_zip || "",
                city: address.billing_city || "",
                country: countryForPolar(address.billing_country || address.country),
                state: stateForPolar(address.billing_state || address.state)
            } : { ...shippingAddress };

            return {
                name: profile.profile_name || "",
                notes: "",
                billingAddress,
                shippingAddress,
                paymentDetails: {
                    nameOnCard: payment.card_name || shippingName,
                    cardType: "",
                    cardNumber,
                    cardExpMonth: twoDigitMonth(payment.exp_month),
                    cardExpYear: fourDigitYear(payment.exp_year),
                    cardCvv
                },
                sameBillingAndShippingAddress: !billingHasSeparate,
                onlyCheckoutOnce: false,
                matchNameOnCardAndAddress: false
            };
        });

        const payload = {
            polarExport: {
                version: 1,
                kind: "profiles",
                format: "aycd",
                profileGroup: polarProfileGroupLabel(group),
                exportedAt: new Date().toISOString(),
                profiles: rows
            }
        };

        res.setHeader("Content-Type", "application/json");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}.json"`);
        res.send(JSON.stringify(payload, null, 2));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/admin/export/profiles-valor-json", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const { user_id, group } = req.query;
        const filename = (req.query.filename || "valor-profiles").replace(/[^a-zA-Z0-9-_]/g, "");
        const activeOnly = String(req.query.active_only || "") === "1";
        const splitBotRequested = String(req.query.target_bot_split || '').trim();
        const splitBot = normalizeSplitBot(splitBotRequested);
        const raffleExport = validateTargetRaffleExportRequest(req, res, currentUser, { group, userId: user_id, splitBot });
        if (raffleExport === null) return;
        if (splitBotRequested && splitBot !== 'valor') return res.status(400).json({ error: 'This export accepts only the Valor Target split.' });
        if (splitBot && currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only.' });
        if (splitBot && normalizeProfileAccountType(group || '') !== 'target') return res.status(400).json({ error: 'Bot split exports are Target-only.' });
        if (splitBot && user_id && String(user_id) !== String(currentUser.id)) return res.status(403).json({ error: 'Bot split exports include only your own super-admin profiles.' });

        let query = supabase
            .from("profiles")
            .select(`
                *,
                addresses(*),
                payments(*),
                accounts(*)
            `)
            .order("created_at", { ascending: false });

        if (splitBot) {
            query = query.eq("user_id", currentUser.id);
        } else if (currentUser.role === "super_admin") {
            if (user_id) query = query.eq("user_id", user_id);
        } else {
            const ownedUserIds = await getScopeUserIdsForAdmin(currentUser);
            if (user_id && !ownedUserIds.includes(user_id)) {
                return res.status(403).json({ error: "Cannot export that account" });
            }
            query = query.in("user_id", safeIn(ownedUserIds));
            if (user_id) query = query.eq("user_id", user_id);
        }

        query = applyRequestedCurrentUserExclusion(query, req, currentUser, user_id);

        const { data: profiles, error } = await fetchProfileExportRows(query, group);
        if (error) return res.status(500).json({ error: error.message });

        let exportProfiles = await attachAndFilterProfilesByStore(profiles || [], group || "");
        exportProfiles = await filterProfilesByActiveRunStatus(exportProfiles, group || "", activeOnly);
        if (splitBot) exportProfiles = await filterProfilesForOwnTargetBotSplit(currentUser.id, exportProfiles, splitBot);
        else if (currentUser.role === 'super_admin') {
            exportProfiles = await appendAssignedTargetExtraProfiles(exportProfiles, group || '');
            if (raffleExport) exportProfiles = await appendOpenTargetExtraProfilesForRaffle(exportProfiles, currentUser.id);
        }

        const payload = buildValorProfileExport(exportProfiles, { decrypt });
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}.json"`);
        res.send(JSON.stringify(payload, null, 2));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/profiles/export/stellar-pokemon-center", auth, async (req, res) => {
    try {
        await ensureUserNotRevoked(req.user_id);
        const filename = (req.query.filename || "stellar-pokemon-center-profiles").replace(/[^a-zA-Z0-9-_]/g, "");
        const { data: profiles, error } = await fetchOwnedProfilePages(req.user_id);

        if (error) return res.status(500).json({ error: error.message });

        const exportProfiles = await attachAndFilterProfilesByStore(profiles || [], "pokemoncenter");
        if (!exportProfiles.length) {
            return res.status(404).json({ error: "No Pokémon Center profiles were found. Import a Shikari Target profile CSV first." });
        }

        const rows = buildStellarProfileRows(exportProfiles);
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}.json"`);
        res.send(JSON.stringify(rows, null, 2));
    } catch (err) {
        const status = err.message === "This account has been revoked" ? 403 : 500;
        res.status(status).json({ error: err.message });
    }
});

app.get("/admin/export/profiles-stellar-json", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const { user_id, group } = req.query;
        const filename = (req.query.filename || "stellar-profiles").replace(/[^a-zA-Z0-9-_]/g, "");
        const activeOnly = String(req.query.active_only || "") === "1";
        const raffleExport = validateTargetRaffleExportRequest(req, res, currentUser, { group, userId: user_id });
        if (raffleExport === null) return;

        let query = supabase
            .from("profiles")
            .select(`
                *,
                addresses(*),
                payments(*),
                accounts(*)
            `)
            .order("created_at", { ascending: false });

        if (currentUser.role === "super_admin") {
            if (user_id) query = query.eq("user_id", user_id);
        } else {
            const ownedUserIds = await getScopeUserIdsForAdmin(currentUser);

            if (user_id && !ownedUserIds.includes(user_id)) {
                return res.status(403).json({ error: "Cannot export that account" });
            }

            query = query.in("user_id", safeIn(ownedUserIds));

            if (user_id) query = query.eq("user_id", user_id);
        }

        query = applyRequestedCurrentUserExclusion(query, req, currentUser, user_id);

        const { data: profiles, error } = await fetchProfileExportRows(query, group);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        let exportProfiles = await attachAndFilterProfilesByStore(profiles || [], group || "");
        exportProfiles = await filterProfilesByActiveRunStatus(exportProfiles, group || "", activeOnly);
        if (currentUser.role === 'super_admin') {
            exportProfiles = await appendAssignedTargetExtraProfiles(exportProfiles, group || '');
            if (raffleExport) exportProfiles = await appendOpenTargetExtraProfilesForRaffle(exportProfiles, currentUser.id);
        }

        if (activeOnly && normalizeStoreRunSite(group) === "pokemoncenter" && !exportProfiles.length) {
            return res.status(404).json({ error: "No active Pokémon Center profiles match this selection. Check the selected user and Pokémon Center run status." });
        }
        const rows = buildStellarProfileRows(exportProfiles);

        res.setHeader("Content-Type", "application/json");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}.json"`);
        res.send(JSON.stringify(rows, null, 2));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});



app.get("/admin/export/profiles-shikari-csv", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const { user_id, group } = req.query;
        const filename = (req.query.filename || "shikari-profiles").replace(/[^a-zA-Z0-9-_]/g, "");
        const activeOnly = String(req.query.active_only || "") === "1";
        const splitBotRequested = String(req.query.target_bot_split || '').trim();
        const splitBot = normalizeSplitBot(splitBotRequested);
        const raffleExport = validateTargetRaffleExportRequest(req, res, currentUser, { group, userId: user_id, splitBot });
        if (raffleExport === null) return;
        if (splitBotRequested && splitBot !== 'shikari') return res.status(400).json({ error: 'This export accepts only the Shikari Target split.' });
        if (splitBot && currentUser.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only.' });
        if (splitBot && normalizeProfileAccountType(group || '') !== 'target') return res.status(400).json({ error: 'Bot split exports are Target-only.' });
        if (splitBot && user_id && String(user_id) !== String(currentUser.id)) return res.status(403).json({ error: 'Bot split exports include only your own super-admin profiles.' });

        let query = supabase
            .from("profiles")
            .select(`
                *,
                addresses(*),
                payments(*),
                accounts(*)
            `)
            .order("created_at", { ascending: false });

        if (splitBot) {
            query = query.eq("user_id", currentUser.id);
        } else if (currentUser.role === "super_admin") {
            if (user_id) query = query.eq("user_id", user_id);
        } else {
            const ownedUserIds = await getScopeUserIdsForAdmin(currentUser);

            if (user_id && !ownedUserIds.includes(user_id)) {
                return res.status(403).json({ error: "Cannot export that account" });
            }

            query = query.in("user_id", safeIn(ownedUserIds));

            if (user_id) query = query.eq("user_id", user_id);
        }

        query = applyRequestedCurrentUserExclusion(query, req, currentUser, user_id);

        const { data: profiles, error } = await fetchProfileExportRows(query, group);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        let exportProfiles = await attachAndFilterProfilesByStore(profiles || [], group || "");
        exportProfiles = await filterProfilesByActiveRunStatus(exportProfiles, group || "", activeOnly);
        if (splitBot) exportProfiles = await filterProfilesForOwnTargetBotSplit(currentUser.id, exportProfiles, splitBot);
        else if (currentUser.role === 'super_admin') {
            exportProfiles = await appendAssignedTargetExtraProfiles(exportProfiles, group || '');
            if (raffleExport) exportProfiles = await appendOpenTargetExtraProfilesForRaffle(exportProfiles, currentUser.id);
        }

        const headers = [
            "profile_name", "first_name", "last_name", "email", "phone_num",
            "cc_number", "cc_exp_month", "cc_exp_year", "cc_cvv",
            "shipping_street", "shipping_street_2", "shipping_city", "shipping_state", "shipping_zip_code", "shipping_country",
            "billing_first_name", "billing_last_name", "billing_street", "billing_street_2", "billing_city", "billing_state", "billing_zip_code", "billing_country"
        ];

        const rows = exportProfiles.map((profile) => {
            const address = profile.addresses?.[0] || {};
            const payment = profile.payments?.[0] || {};

            let cardNumber = "";
            let cardCvv = "";

            try {
                cardNumber = payment.card_encrypted ? decrypt(payment.card_encrypted) : "";
            } catch { }

            try {
                cardCvv = payment.cvv_encrypted ? decrypt(payment.cvv_encrypted) : "";
            } catch { }

            const billingSameAsShipping =
                !address.billing_first_name &&
                !address.billing_last_name &&
                !address.billing_address1 &&
                !address.billing_city &&
                !address.billing_state &&
                !address.billing_zip &&
                !address.billing_phone;

            return [
                profile.profile_name || "",
                address.first_name || "",
                address.last_name || "",
                address.email || "",
                address.phone || "",
                cardNumber,
                shikariMonth(payment.exp_month),
                fourDigitYear(payment.exp_year),
                cardCvv,
                address.address1 || "",
                address.address2 || "",
                address.city || "",
                stateForStellar(address.state),
                address.zip || "",
                countryForStellar(address.country),
                billingSameAsShipping ? (address.first_name || "") : (address.billing_first_name || ""),
                billingSameAsShipping ? (address.last_name || "") : (address.billing_last_name || ""),
                billingSameAsShipping ? (address.address1 || "") : (address.billing_address1 || ""),
                billingSameAsShipping ? (address.address2 || "") : (address.billing_address2 || ""),
                billingSameAsShipping ? (address.city || "") : (address.billing_city || ""),
                billingSameAsShipping ? stateForStellar(address.state) : stateForStellar(address.billing_state),
                billingSameAsShipping ? (address.zip || "") : (address.billing_zip || ""),
                billingSameAsShipping ? countryForStellar(address.country) : countryForStellar(address.billing_country || address.country)
            ];
        });

        const csv = [headers, ...rows].map(csvLine).join("\r\n") + "\r\n";
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}.csv"`);
        res.send(csv);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/admin/export/accounts-txt", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const { user_id, group } = req.query;
        const filename = (req.query.filename || "shikari-accounts").replace(/[^a-zA-Z0-9-_]/g, "");
        const activeOnly = String(req.query.active_only || "") === "1";
        const raffleExport = validateTargetRaffleExportRequest(req, res, currentUser, { group, userId: user_id });
        if (raffleExport === null) return;

        let query = supabase
            .from("profiles")
            .select(`
                id,
                user_id,
                account_type,
                created_at,
                addresses(email),
                accounts(*)
            `)
            .order("created_at", { ascending: false });

        if (currentUser.role === "super_admin") {
            if (user_id) query = query.eq("user_id", user_id);
        } else {
            const ownedUserIds = await getScopeUserIdsForAdmin(currentUser);

            if (user_id && !ownedUserIds.includes(user_id)) {
                return res.status(403).json({ error: "Cannot export that account" });
            }

            query = query.in("user_id", safeIn(ownedUserIds));

            if (user_id) query = query.eq("user_id", user_id);
        }

        query = applyRequestedCurrentUserExclusion(query, req, currentUser, user_id);

        const { data: profiles, error } = await fetchProfileExportRows(query, group);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        let exportProfiles = await attachAndFilterProfilesByStore(profiles || [], group || "");
        exportProfiles = await filterProfilesByActiveRunStatus(exportProfiles, group || "", activeOnly);
        if (currentUser.role === 'super_admin') {
            exportProfiles = await appendAssignedTargetExtraProfiles(exportProfiles, group || '');
            if (raffleExport) exportProfiles = await appendOpenTargetExtraProfilesForRaffle(exportProfiles, currentUser.id);
        }

        const rows = exportProfiles.map((profile) => {
            const account = accountForExport(profile, group || profile.account_type);
            return {
                username: account.login_email,
                password: account.login_password
            };
        });

        const output = buildShikariAccountsCsv(rows);

        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}.csv"`);
        res.send(output);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});


app.get("/admin/export/stellar-amazon-accounts-txt", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const { user_id } = req.query;
        const filename = (req.query.filename || "stellar-amazon-accounts").replace(/[^a-zA-Z0-9-_]/g, "");
        const activeOnly = String(req.query.active_only || "") === "1";

        let query = supabase
            .from("profiles")
            .select(`
                id,
                user_id,
                account_type,
                created_at,
                addresses(email),
                payments(cvv_encrypted),
                accounts(*)
            `)
            .order("created_at", { ascending: false });

        if (currentUser.role === "super_admin") {
            if (user_id) query = query.eq("user_id", user_id);
        } else {
            const ownedUserIds = await getScopeUserIdsForAdmin(currentUser);

            if (user_id && !ownedUserIds.includes(user_id)) {
                return res.status(403).json({ error: "Cannot export that account" });
            }

            query = query.in("user_id", safeIn(ownedUserIds));
            if (user_id) query = query.eq("user_id", user_id);
        }

        query = applyRequestedCurrentUserExclusion(query, req, currentUser, user_id);

        const { data: profiles, error } = await query;
        if (error) return res.status(500).json({ error: error.message });

        let exportProfiles = await attachAndFilterProfilesByStore(profiles || [], "amazon");
        exportProfiles = await filterProfilesByActiveRunStatus(exportProfiles, "amazon", activeOnly);

        const rows = exportProfiles.map((profile) => {
            const account = accountForExport(profile, "amazon");
            const payment = profile.payments?.[0] || {};
            let cardCvv = "";
            try {
                cardCvv = payment.cvv_encrypted ? decrypt(payment.cvv_encrypted) : "";
            } catch { }

            return {
                email: account.login_email || profile.addresses?.[0]?.email || "",
                password: account.login_password || "",
                region: "US",
                authenticatorKey: account.amazon_2fa_secret || account.two_fa_secret || "",
                accountType: "personal",
                cvv: cardCvv,
                loginIp: "",
                loginMethod: "request"
            };
        });

        const output = buildStellarAmazonAccountsText(rows);
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}.txt"`);
        res.send(output);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});



app.get("/admin/export/gmail-imap-txt", auth, admin, async (req, res) => {
    try {
        const currentUser = await getCurrentUser(req);
        const { user_id, group } = req.query;
        const filename = (req.query.filename || "shikari-imap").replace(/[^a-zA-Z0-9-_]/g, "");
        const activeOnly = String(req.query.active_only || "") === "1";

        let query = supabase
            .from("profiles")
            .select(`
                id,
                user_id,
                account_type,
                created_at,
                addresses(email),
                accounts(*)
            `)
            .order("created_at", { ascending: false });

        if (currentUser.role === "super_admin") {
            if (user_id) query = query.eq("user_id", user_id);
        } else {
            const ownedUserIds = await getScopeUserIdsForAdmin(currentUser);

            if (user_id && !ownedUserIds.includes(user_id)) {
                return res.status(403).json({ error: "Cannot export that account" });
            }

            query = query.in("user_id", safeIn(ownedUserIds));

            if (user_id) query = query.eq("user_id", user_id);
        }

        query = applyRequestedCurrentUserExclusion(query, req, currentUser, user_id);

        const { data: profiles, error } = await fetchProfileExportRows(query, group);

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        let exportProfiles = await attachAndFilterProfilesByStore(profiles || [], group || "");
        exportProfiles = await filterProfilesByActiveRunStatus(exportProfiles, group || "", activeOnly);

        const rows = exportProfiles.map((profile) => {
            const account = accountForExport(profile, group || profile.account_type);
            return {
                username: account.login_email,
                password: account.gmail_app_password || account.amazon_2fa_secret
            };
        });

        const output = buildShikariImapCsv(rows);

        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}.csv"`);
        res.send(output);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});



/* ================= SUPER ADMIN BOOTSTRAP ================= */

async function ensureSuperAdmin() {
    const password = process.env.SUPER_ADMIN_PASSWORD;

    const { data: user } = await supabase
        .from("users")
        .select("*")
        .eq("email", SUPER_ADMIN_EMAIL)
        .maybeSingle();

    if (!user) {
        if (!password) {
            throw new Error("SUPER_ADMIN_PASSWORD is required to create the initial super admin");
        }

        const hash = await bcrypt.hash(password, 10);

        const { error } = await supabase
            .from("users")
            .insert({
                email: SUPER_ADMIN_EMAIL,
                password_hash: hash,
                role: "super_admin",
                revoked: false,
                owner_admin_id: null
            });

        if (error) {
            throw new Error(error.message);
        }

        console.log("Super admin account created");
        return;
    }

    const { error } = await supabase
        .from("users")
        .update({
            role: "super_admin",
            revoked: false,
            owner_admin_id: null
        })
        .eq("email", SUPER_ADMIN_EMAIL);

    if (error) {
        throw new Error(error.message);
    }

    console.log("Super admin account ensured");
}


registerProductCatalogRoutes({
    app,
    supabase,
    auth,
    admin,
    getCurrentUser,
    ensureUserNotRevoked
});

shopRoutes = registerShopRoutes({
    app,
    supabase,
    stripe,
    auth,
    admin,
    getCurrentUser,
    buildAppUrl,
    sendEmail,
    SUPER_ADMIN_EMAIL,
    validateDiscountCode
});

ensureFailsafeQueueDir();
setInterval(() => {
    replayWebhookFailoverQueue().catch((err) => console.error('Failover queue replay interval failed:', err));
}, FAILSAFE_REPLAY_INTERVAL_MS);
setTimeout(() => {
    replayWebhookFailoverQueue().catch((err) => console.error('Initial failover queue replay failed:', err));
}, 15000);
setTimeout(() => {
    repairInterruptedCreditStoreRestorations().catch((err) => console.error('Initial credit-store restoration repair failed:', err));
}, 25000);
const creditRestoreRepairInterval = setInterval(() => {
    repairInterruptedCreditStoreRestorations().catch((err) => console.error('Credit-store restoration repair interval failed:', err));
}, 5 * 60 * 1000);
creditRestoreRepairInterval.unref?.();
startAnnouncementCatalogScheduler();

registerSuccessNetwork({
    app,
    supabase,
    auth,
    admin,
    getCurrentUser,
    SUPER_ADMIN_EMAIL
});

registerAstralMappings({ app, supabase, auth });

registerOrderTracker({
    app, supabase, auth, admin, adjustUserCredits,
    recoverDiscordCheckout: async (entry = {}, mappedAstralUserId = null) => {
        if (String(entry.store || '').toLowerCase() !== 'amazon') {
            throw new Error('Only Amazon successful-checkout messages can use the missed-checkout recovery path.');
        }
        const checkoutAt = new Date(entry.checkout_at || 0);
        if (!Number.isFinite(checkoutAt.getTime())) throw new Error('The Discord checkout timestamp is missing or invalid.');
        if (entry.activity_only) {
            if (!mappedAstralUserId || entry.channel_name?.toLowerCase() !== 'superadmincheckouts') {
                throw new Error('Astral order has no trusted product-group mapping.');
            }
            const user = await ensureUserNotRevoked(mappedAstralUserId);
            const already = await supabase.from('orders').select('id,user_id').eq('metadata->>astral_activity_id',entry.activity_id).maybeSingle();
            if (already.error) throw already.error;
            if (already.data) return { duplicate:true, order_id:already.data.id, user_id:already.data.user_id };
            const orderRef = entry.retailer_order_number || `ASTRAL-${entry.activity_id}`;
            const recoveryPayload = {
                source:'astral_discord_recovery', site:'amazon', external_order_id:orderRef,
                order_number:entry.retailer_order_number || undefined, timestamp:checkoutAt.toISOString(),
                sku:entry.sku, product_name:entry.product_name, quantity:entry.quantity, price:entry.purchase_price,
                product_url:`https://www.amazon.com/dp/${entry.sku}`,
                email:entry.account_mask && !entry.account_mask.includes('*') ? entry.account_mask : undefined,
                metadata:{
                    discord_recovery:true, discord_recovery_source_key:entry.source_key,
                    discord_message_id:entry.message_id, discord_channel_id:entry.channel_id,
                    astral_activity_id:entry.activity_id, astral_product_group:entry.activity_group,
                    astral_account_mask:entry.account_mask || null, astral_retailer_order_number:entry.retailer_order_number || null,
                    astral_checkout_total:entry.checkout_total ?? (Number(entry.purchase_price) * entry.quantity || null)
                }
            };
            const saved = await recordSuccessfulCheckout(recoveryPayload, { matchedUser:user, createdAt:checkoutAt.toISOString() });
            if (!saved.duplicate && saved.order?.id) notifyCheckoutForOrderTracker(user.id, saved.order.id);
            return { duplicate:Boolean(saved.duplicate), order_id:saved.order?.id || null, user_id:user.id, pending_email_verification:true };
        }
        if (!entry.checkout_account_email) throw new Error('The Discord checkout embed does not include the Amazon account email needed for safe ownership matching.');

        const recoveryPayload = {
            source:'stellar',
            username:entry.author_name || 'Stellar AIO',
            timestamp:checkoutAt.toISOString(),
            assignment_event_at:checkoutAt.toISOString(),
            external_order_id:entry.order_number,
            recovery_source:'history_checker_discord_channel',
            discord_recovery_source_key:entry.source_key,
            discord_message_url:entry.message_url || null,
            metadata:{
                discord_recovery:true,
                recovery_bot:'history checker',
                discord_recovery_source_key:entry.source_key,
                discord_message_id:entry.message_id,
                discord_channel_id:entry.channel_id,
                discord_guild_id:entry.guild_id,
                original_checkout_at:checkoutAt.toISOString()
            },
            embeds:[entry.embed]
        };
        const normalized = await enrichCheckoutProductFromStoredCatalog(normalizeIncomingOrderPayload(recoveryPayload));
        if (String(normalized.site || '').toLowerCase() !== 'amazon') throw new Error('The recovered Discord embed did not parse as an Amazon checkout.');

        const matchedUser = await findUserForWebhook(recoveryPayload);
        if (!matchedUser?.id) throw new Error(`Could not match Amazon account ${entry.checkout_account_email} to a website user.`);

        const result = await recordSuccessfulCheckout(recoveryPayload, { createdAt:checkoutAt.toISOString() });
        let order = result?.order || null;
        if (order?.id) {
            const recoveryMetadata = {
                ...(order.metadata || {}),
                discord_recovery:true,
                recovery_bot:'history checker',
                discord_recovery_source_key:entry.source_key,
                discord_message_id:entry.message_id,
                discord_channel_id:entry.channel_id,
                discord_channel_name:entry.channel_name || null,
                discord_guild_id:entry.guild_id,
                discord_guild_name:entry.guild_name || null,
                discord_message_url:entry.message_url || null,
                original_checkout_at:checkoutAt.toISOString(),
                recovered_at:new Date().toISOString()
            };
            const recoveryPatch = { metadata:recoveryMetadata };
            if (!result?.duplicate) {
                recoveryPatch.source = 'discord_checkout_recovery';
                recoveryPatch.created_at = checkoutAt.toISOString();
            }
            const updated = await supabase.from('orders').update(recoveryPatch).eq('id', order.id).select('*').single();
            if (updated.error) console.error('[HISTORY CHECKER AMAZON RECOVERY] Could not attach Discord audit metadata:', updated.error.message || updated.error);
            else if (updated.data) order = updated.data;
        }

        const pending = order?.status === 'pending_email_verification' || order?.metadata?.email_verification_required === true;
        const recoveryLog = await appendWebhookLogEntry({
            type:'checkout',
            source:'discord_checkout_recovery',
            bot:'history checker',
            status:result?.duplicate ? 'duplicate_skipped' : (pending ? 'pending_email_verification' : 'processed'),
            site:'amazon',
            product_type:'recovered_checkout',
            product:normalized.product_name || entry.product_name || '',
            sku:normalized.sku || entry.sku || '',
            external_order_id:order?.external_order_id || entry.order_number || null,
            error:result?.duplicate
                ? 'Skipped duplicate recovered Discord checkout.'
                : 'Recovered by the existing history checker bot. Waiting for one-to-one Amazon email confirmation before credits are charged or a public success is sent.',
            payload:recoveryPayload,
            parsed_items:(entry.items || []).map(item => ({
                title:item.product_name || '',
                price:item.price,
                quantity:item.quantity || 1,
                sku:item.sku || normalized.sku || '',
                site:'amazon'
            })),
            fingerprint:`discord-recovery:${entry.source_key}`
        }).catch(error => {
            console.error('[HISTORY CHECKER AMAZON RECOVERY] Webhook Event Log write failed:', error.message || error);
            return null;
        });
        if (order?.id && recoveryLog?.id) {
            const logMetadata = { ...(order.metadata || {}), discord_recovery_webhook_log_id:recoveryLog.id };
            const logged = await supabase.from('orders').update({ metadata:logMetadata }).eq('id', order.id).select('*').single();
            if (logged.error) console.error('[HISTORY CHECKER AMAZON RECOVERY] Could not link recovery event log:', logged.error.message || logged.error);
            else if (logged.data) order = logged.data;
        }

        if (pending) notifyCheckoutForOrderTracker(matchedUser.id, order?.id);
        return {
            duplicate:Boolean(result?.duplicate),
            order_id:order?.id || null,
            user_id:matchedUser.id,
            pending_email_verification:pending,
            mailbox_scan_queued:false
        };
    },
    confirmPendingAmazonCheckout: async ({ serviceOrder, amazonOrderNumber, messageId, eventAt, emailTotal, emailQuantity }) => {
        let metadata = { ...(serviceOrder.metadata || {}) };
        if (metadata.email_verified_at || Number(serviceOrder.credits_charged || 0) > 0) return { already_verified: true, order: serviceOrder };
        const originalStatus = String(serviceOrder.status || 'pending_email_verification').toLowerCase();
        const finalLifecycleStatus = ['canceled','refunded'].includes(originalStatus) ? originalStatus : 'confirmed';
        if (metadata.astral_activity_id) {
            await ensureUserNotRevoked(serviceOrder.user_id);
            const sku = String(serviceOrder.sku || '').toUpperCase();
            if (!/^[A-Z0-9]{10}$/.test(sku)) return { match_blocked:true, reason:'missing_asin' };
            const catalog = await supabase.from('catalog_products').select('id,sku,credit_cost')
                .eq('site','amazon').ilike('sku',sku).limit(2);
            if (catalog.error) throw catalog.error;
            if (catalog.data?.length !== 1 || catalog.data[0].credit_cost == null) {
                return { match_blocked:true, reason:'missing_exact_asin_credit_rule' };
            }
            const credits = asWholeCredits(catalog.data[0].credit_cost, 0);
            const verified = await supabase.rpc('confirm_astral_amazon_checkout', {
                p_order_id:serviceOrder.id, p_owner_id:serviceOrder.user_id, p_retailer_ref:amazonOrderNumber,
                p_message_id:messageId, p_event_at:eventAt, p_credits:credits,
                p_email_total:emailTotal, p_email_quantity:emailQuantity, p_catalog_product_id:catalog.data[0].id
            });
            if (verified.error) throw verified.error;
            if (!verified.data?.order) return { match_blocked:true, reason:verified.data?.reason || 'verification_conflict' };
            if (!verified.data.changed) return { already_verified:true, order:verified.data.order };
            const updatedOrder = verified.data.order;
            const user = await getUserById(serviceOrder.user_id);
            if (Number(updatedOrder.credits_charged || 0) > 0 && shouldAutoPauseStores(Number(verified.data.balance_after))) {
                await pauseActiveStoresForCreditLimit(serviceOrder.user_id, Number(verified.data.balance_after)).catch(error =>
                    console.error('[ASTRAL VERIFIED CHECKOUT] Credit-limit store pause failed:', error.message || error));
            }
            if (['confirmed','shipped','delivered'].includes(updatedOrder.status)) {
                await sendCheckoutDiscordNotificationsForPayload(serviceOrder.raw_payload || {}, user, {
                    status:'processed', order:{ ...updatedOrder, status:'confirmed' }, credits_charged:credits, routingMode:'public_and_admin_only'
                }).catch(error => console.error('[ASTRAL VERIFIED CHECKOUT] Discord delivery failed:', error.message || error));
            }
            return { order:updatedOrder, credits_charged:Number(updatedOrder.credits_charged || 0) };
        }

        // Enforce one email -> one webhook even if two IMAP/AYCD scans overlap.
        const existingOrders = await supabase.from('orders').select('id,metadata').eq('user_id', serviceOrder.user_id).limit(1000);
        if (existingOrders.error) throw existingOrders.error;
        const reused = (existingOrders.data || []).find(row => row.id !== serviceOrder.id && String(row.metadata?.matched_email_message_id || '') === String(messageId || ''));
        if (reused) return { already_verified: true, email_already_used: true, order: serviceOrder };

        const reservationMetadata = {
            ...metadata,
            confirmation_status: 'confirming_email',
            matched_email_message_id: messageId,
            amazon_order_number: amazonOrderNumber,
            email_total: emailTotal,
            email_quantity: emailQuantity,
            email_confirmation_reserved_at: new Date().toISOString()
        };
        const reservation = await supabase.from('orders')
            .update({ status: 'confirming_email', metadata: reservationMetadata })
            .eq('id', serviceOrder.id)
            .eq('status', originalStatus)
            .select().maybeSingle();
        if (reservation.error) throw reservation.error;
        if (!reservation.data) return { already_verified: true, reservation_failed: true, order: serviceOrder };

        metadata = reservationMetadata;
        try {
            // Amazon's webhook is only provisional. Re-read the website catalog after a real
            // confirmation email has been matched so a stale webhook value (for example 10
            // credits) cannot override the exact Amazon SKU's current rule (for example 4
            // credits). Quantity is intentionally not multiplied: catalog credit_cost is the
            // charge for this checkout.
            const verifiedCreditRule = await resolveVerifiedAmazonCreditCharge(serviceOrder);
            const credits = verifiedCreditRule.credits;
            let balanceAfter = await getUserCreditBalance(serviceOrder.user_id);
            if (credits > 0) {
                balanceAfter = await adjustUserCredits({
                    userId: serviceOrder.user_id, delta: -credits, reason: 'amazon_email_verified_checkout',
                    note: `Credits charged after Amazon email verification ${amazonOrderNumber}`,
                    metadata: {
                        source_order_id: serviceOrder.id,
                        amazon_order_number: amazonOrderNumber,
                        matched_email_message_id: messageId,
                        credit_rule_source: verifiedCreditRule.source,
                        provisional_credits: verifiedCreditRule.provisional_credits,
                        current_catalog_credits: verifiedCreditRule.current_catalog_credits,
                        matched_product_id: verifiedCreditRule.matched_product_id,
                        matched_product_sku: verifiedCreditRule.matched_product_sku
                    },
                    orderId: serviceOrder.id
                });
            }
            const updatedMetadata = { ...metadata, confirmation_status: 'confirmed', email_verification_required: false,
                email_verified_at: eventAt, matched_email_message_id: messageId, amazon_order_number: amazonOrderNumber,
                email_total: emailTotal, email_quantity: emailQuantity, pending_credits_to_charge: 0,
                provisional_credits_before_email_verification: verifiedCreditRule.provisional_credits,
                verified_catalog_credits: verifiedCreditRule.current_catalog_credits,
                verified_credit_rule_source: verifiedCreditRule.source,
                verified_catalog_product_id: verifiedCreditRule.matched_product_id,
                verified_catalog_sku: verifiedCreditRule.matched_product_sku,
                verified_catalog_product_name: verifiedCreditRule.matched_product_name,
                amazon_webhook_reference: serviceOrder.external_order_id || null,
                amazon_webhook_quantity: metadata.quantity || null,
                ...(finalLifecycleStatus !== 'confirmed' ? { confirmed_before_final_status:true, final_lifecycle_status:finalLifecycleStatus } : {}) };
            const updatedResult = await supabase.from('orders').update({ status: finalLifecycleStatus, external_order_id: amazonOrderNumber, credits_charged: credits, metadata: updatedMetadata }).eq('id', serviceOrder.id).eq('status', 'confirming_email').select().single();
            if (updatedResult.error) throw updatedResult.error;
            const updatedOrder = updatedResult.data;
            const userResult = await supabase.from('users').select('*').eq('id', serviceOrder.user_id).maybeSingle();
            const discordResults = await sendCheckoutDiscordNotificationsForPayload(serviceOrder.raw_payload || {}, userResult.data || null, {
                status: 'processed', order: { ...updatedOrder, status:'confirmed' }, credits_charged: credits, routingMode: 'public_and_admin_only'
            }).catch(err => [{ success: false, error: err.message || String(err) }]);
            if (updatedOrder.metadata?.source_webhook_log_id) {
                await updateWebhookLogEntry(updatedOrder.metadata.source_webhook_log_id, {
                    status:'processed',
                    external_order_id:updatedOrder.metadata.amazon_webhook_reference || amazonOrderNumber,
                    error:`Amazon checkout verified by IMAP as ${amazonOrderNumber}. Charged ${credits} catalog credit${credits === 1 ? '' : 's'}.`,
                    discord_targets:Array.isArray(discordResults) ? discordResults : []
                }).catch(() => null);
            }
            if (updatedOrder.metadata?.discord_recovery_webhook_log_id) {
                await updateWebhookLogEntry(updatedOrder.metadata.discord_recovery_webhook_log_id, {
                    status:'processed',
                    external_order_id:amazonOrderNumber,
                    error:`History checker recovery verified by Amazon confirmation email. Charged ${credits} catalog credit${credits === 1 ? '' : 's'} once and sent the public checkout.`,
                    discord_targets:Array.isArray(discordResults) ? discordResults : []
                }).catch(() => null);
            }
            if (finalLifecycleStatus !== 'confirmed' && credits > 0) {
                balanceAfter = await adjustUserCredits({
                    userId: serviceOrder.user_id, delta: credits, reason: 'amazon_late_confirmation_canceled_refund',
                    note: `Credits refunded because Amazon order ${amazonOrderNumber} had already reached ${finalLifecycleStatus}`,
                    metadata: { source_order_id:serviceOrder.id, amazon_order_number:amazonOrderNumber, matched_email_message_id:messageId },
                    orderId: serviceOrder.id
                });
                await supabase.from('tracked_orders').update({
                    credits_refunded:true, credits_refunded_at:new Date().toISOString(), updated_at:new Date().toISOString()
                }).eq('source_order_id', serviceOrder.id);
            }
            return { order: updatedOrder, credits_charged: credits, balance_after: balanceAfter, discord_results: discordResults };
        } catch (err) {
            // Release the reservation so a later scan can retry. If credit debit
            // succeeded but finalization failed, the ledger/order-idempotency
            // protections prevent a second debit for the same order.
            await supabase.from('orders').update({ status: originalStatus, metadata: { ...metadata, confirmation_status: 'pending_email_verification', matched_email_message_id: null, email_confirmation_error: err.message || String(err) } }).eq('id', serviceOrder.id).eq('status', 'confirming_email');
            throw err;
        }
    }
});
registerMarketValueEngine({ app, supabase, auth, admin });
registerMasterProductCatalog({ app, supabase, auth, admin });

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`[webhooks] raffle handler: ${RAFFLE_WEBHOOK_HANDLER_VERSION}`);
});
