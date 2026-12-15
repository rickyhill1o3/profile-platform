'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { findPokemonCheckoutOwner, pokemonCheckoutOrderNumber } = require('../pokemon-center-webhook');
const { classifyPokemonCenterProfileWebhook } = require('../pokemon-center-profile-health');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const slice = (first, last) => source.slice(source.indexOf(first), source.indexOf(last, source.indexOf(first) + first.length));
const helpers = vm.runInNewContext(
    slice('function normalizeFieldLabel', 'function isTargetExtraMigrationError') +
    slice('function classifyCheckoutWebhookType', 'async function sendCheckoutDiscordNotifications(order') +
    '\n({ normalizeIncomingOrderPayload, classifyCheckoutWebhookType, isRecoverablePokemonCheckout })',
    { crypto, pokemonCheckoutOrderNumber, classifyPokemonCenterProfileWebhook,
        decodeHtmlEntities: (s) => s, extractAmazonAsin: () => '', readShikariTargetRaffleEntry: () => null,
        isTargetMinimumBypassManualReview: () => false, extractEmbedFields: (raw) => ({ embed: raw.embeds[0] }) }
);
const normalize = helpers.normalizeIncomingOrderPayload;

const pkcNumber = 'P1234567890';
const oldNumber = 'P1234567891';
const sku = '10-10739-112';
const product = `[Trainer Box](https://www.pokemoncenter.com/product/${sku})`;
const exampleEmail = 'retailer_inbox@example.test';

function payload(bot, extras = {}) {
    const formats = {
        Valor: ['Checked Out! :tada:', { Product: product, Quantity: '2', 'Order Number': `||${pkcNumber}||` }],
        Polar: ['Successful Checkout :tada:', { Product: `- 2x ${product} - Default\n`, 'Order Number': `[${pkcNumber}](https://www.pokemoncenter.com/orders/${pkcNumber}?postalCode=00000)` }],
        Stellar: ['**Successful Checkout!**', { Product: 'Trainer Box', Quantity: '2', 'Order ID': pkcNumber, 'Order Link': `||https://www.pokemoncenter.com/orders/${pkcNumber}?postalCode=00000||` }]
    };
    const [title, botFields] = formats[bot];
    const fields = { Site: 'Pokemon Center US', Profile: '||Target||', Email: `||${exampleEmail}||`, ...botFields, ...extras };
    return { username: bot, embeds: [{ title, fields: Object.entries(fields).map(([name, value]) => ({ name, value })) }] };
}

function dbMock(seed) {
    return {
        from(table) {
            let rows = (seed[table] || []).slice();
            const query = {
                select() { return query; }, order() { return query; },
                eq(key, value) { rows = rows.filter((row) => row[key] === value); return query; },
                in(key, values) { rows = rows.filter((row) => values.includes(row[key])); return query; },
                ilike(key, pattern) {
                    const exact = pattern.replace(/\\([\\%_])/g, '$1').toLowerCase();
                    rows = rows.filter((row) => String(row[key] || '').toLowerCase() === exact);
                    return query;
                },
                range(from, through) { return Promise.resolve({ data: rows.slice(from, through + 1), error: null }); }
            };
            return query;
        }
    };
}

const seed = {
    profiles: [
        { id: 'borrowed', user_id: 'member', profile_name: 'Target', account_type: 'target' },
        { id: 'unrelated', user_id: 'someone-else', profile_name: 'Target', account_type: 'pokemoncenter' },
        { id: 'target-only', user_id: 'someone-else', profile_name: 'Exact but wrong store', account_type: 'target' },
        { id: 'stellar-profile', user_id: 'stellar-member', profile_name: 'Queue profile two', account_type: 'pokemoncenter' },
        { id: 'polar-profile', user_id: 'polar-member', profile_name: 'Polar profile', account_type: 'pokemoncenter' }
    ],
    addresses: [
        { profile_id: 'borrowed', email: exampleEmail.toUpperCase() },
        { profile_id: 'target-only', email: exampleEmail },
        { profile_id: 'stellar-profile', email: 'second_inbox@example.test' }
    ],
    profile_store_assignments: [{ profile_id: 'borrowed', store: 'pokemoncenter' }],
    profile_store_credentials: [
        { profile_id: 'polar-profile', store: 'pokemoncenter', login_email: 'polar@example.test' },
        { profile_id: 'unrelated', store: 'target', login_email: 'target@example.test' }
    ]
};
function lookup(bot, extras = {}, rows = seed) {
    const n = normalize(payload(bot, extras));
    return findPokemonCheckoutOwner(dbMock(rows), { source: n.source, email: n.account_email, profileName: n.profile_name });
}

test('Valor, Polar and Stellar normalize their checkout reference, email, quantity and source', () => {
    for (const bot of ['Valor', 'Polar', 'Stellar']) {
        const raw = payload(bot);
        const n = normalize(raw);
        assert.equal(n.site, 'pokemon');
        assert.equal(n.source, bot.toLowerCase());
        assert.equal(n.external_order_id, pkcNumber);
        assert.equal(n.account_email, exampleEmail);
        assert.equal(n.quantity, 2);
        if (bot !== 'Stellar') assert.equal(n.sku, sku);
        assert.equal(helpers.isRecoverablePokemonCheckout(raw), true);
    }
});

test('Valor links by the assigned PKC guest email despite repeat Target names and a duplicate non-PKC email', async () => {
    assert.deepEqual(await lookup('Valor'), {
        userId: 'member', profileId: 'borrowed', reason: 'checkout_email', profileEmail: exampleEmail
    });
});

test('Polar uses the PKC store credential before the profile name, and ignores non-PKC credentials', async () => {
    assert.equal((await lookup('Polar', { Email: 'polar@example.test', Profile: 'Queue profile two' })).userId, 'polar-member');
    assert.equal(await lookup('Polar', { Email: 'target@example.test', Profile: 'Queue profile two' }), null);
});

test('Stellar keeps the distinctive profile owner and uses its inbox instead of the reused first checkout email', async () => {
    const match = await lookup('Stellar', { Profile: 'Queue profile two' });
    assert.equal(match.userId, 'stellar-member');
    assert.equal(match.profileEmail, 'second_inbox@example.test');
    assert.equal((await lookup('Stellar')).userId, 'member');
});

test('unknown or ambiguous Valor email cannot be redirected by a profile name', async () => {
    assert.equal(await lookup('Valor', { Email: 'missing@example.test', Profile: 'Queue profile two' }), null);
    const ambiguousSeed = { ...seed, addresses: [...seed.addresses, { profile_id: 'stellar-profile', email: exampleEmail }] };
    assert.equal(await lookup('Valor', { Profile: 'Queue profile two' }, ambiguousSeed), null);
});

test('recovery rejects a decline, missing retailer order number, unassigned email, and conflicting IDs', () => {
    const decline = payload('Valor');
    decline.embeds[0].title = 'Card Declined! :warning:';
    assert.equal(helpers.classifyCheckoutWebhookType({ raw_payload: decline }), 'error');
    assert.equal(helpers.isRecoverablePokemonCheckout(decline), false);
    assert.equal(helpers.isRecoverablePokemonCheckout(payload('Valor', { 'Order Number': 'none' })), false);
    assert.equal(helpers.isRecoverablePokemonCheckout(payload('Valor', { Email: 'none' })), false);
    const conflict = payload('Stellar', { 'Order Link': `https://www.pokemoncenter.com/orders/${oldNumber}` });
    assert.equal(normalize(conflict).pokemon_order_number_conflict, true);
    assert.equal(helpers.isRecoverablePokemonCheckout(conflict), false);
});

test('super-admin recovery uses the log time, creates one order, and never reassigns an existing order', async () => {
    let handler;
    let role = 'super_admin';
    let recoveries = 0;
    let rows = [];
    const enqueued = [];
    const logged = { id: 'webhook', type: 'checkout', status: 'unmatched_user', payload: payload('Valor'), created_at: '2026-12-15T01:45:00.000Z' };
    vm.runInNewContext(slice("app.post('/admin/webhooks/logs/:id/recheck-account-user'", "app.post('/admin/webhooks/logs/:id/recheck-credits'"), {
        app: { post(_path, _auth, _admin, fn) { handler = fn; } }, auth: null, admin: null, console,
        getCurrentUser: async () => ({ role }),
        getWebhookLogEntries: async ({ id }) => id === logged.id ? [logged] : [],
        getUserById: async () => assert.fail('recovery must not reassign an existing order'),
        readShikariTargetRaffleEntry: () => null, formatDiscordDisplayName: () => 'Member',
        ...helpers,
        findUserForWebhook: async () => ({ id: 'member', email: 'member@example.test' }),
        supabase: { from: () => {
            const query = { select: () => query, eq: () => query, order: () => query, limit: async () => ({ data: rows }) };
            return query;
        } },
        recordSuccessfulCheckout: async (_raw, options) => {
            assert.equal(options.createdAt, logged.created_at);
            assert.equal(options.webhookLogId, logged.id);
            if (rows.length) return { duplicate: true, order: rows[0] };
            recoveries++;
            rows = [{ id:'saved', user_id:options.matchedUser.id }];
            return { order: rows[0], credits_charged: 7 };
        },
        notifyCheckoutForOrderTracker: (id, orderId) => enqueued.push([id, orderId]),
        updateWebhookLogEntry: async (_, fields) => Object.assign(logged, fields)
    });
    const recover = async () => {
        const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { return { code: this.code, body }; } };
        return handler({ params: { id: logged.id }, body: { recover_unmatched: true } }, res);
    };
    role = 'admin';
    assert.equal((await recover()).code, 403);
    role = 'super_admin';
    assert.equal((await recover()).body.charged_credits, 7);
    assert.equal((await recover()).body.charged_credits, 0);
    rows[0].user_id = 'different';
    assert.equal((await recover()).code, 409);
    assert.equal(recoveries, 1);
    assert.deepEqual(enqueued, [['member', 'saved'], ['member', 'saved']]);
});

// Optional validation of the user's exact attachment. This never writes it, makes
// requests, or prints an order number, email, or credential on failure.
test('original attachment normalizes real samples', { skip: !process.env.PKC_WEBHOOK_SAMPLE_FILE }, () => {
    const content = fs.readFileSync(process.env.PKC_WEBHOOK_SAMPLE_FILE, 'utf8');
    const chunks = content.match(/^\{[\s\S]*?^\}/gm) || [];
    const counts = { valor: 0, polar: 0, stellar: 0, declined: 0 };
    for (const chunk of chunks) {
        const raw = JSON.parse(chunk);
        if (!raw.embeds?.[0]) continue;
        const data = normalize(raw);
        if (classifyPokemonCenterProfileWebhook(raw).category === 'payment_decline') {
            counts.declined++;
            assert.equal(helpers.isRecoverablePokemonCheckout(raw), false);
        } else if (['valor', 'polar', 'stellar'].includes(data.source)) {
            counts[data.source]++;
            assert.equal(helpers.isRecoverablePokemonCheckout(raw), true, 'expected a completed PKC sample');
            assert.equal(data.quantity > 0, true);
        }
    }
    assert.deepEqual(counts, { valor: 3, polar: 3, stellar: 4, declined: 2 });
});
