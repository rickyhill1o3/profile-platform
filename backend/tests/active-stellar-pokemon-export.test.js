'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { createClient } = require('@supabase/supabase-js');
const { fetchAllSupabaseRows, fetchAllSupabaseRowsInBatches } = require('../supabase-pagination');
const { applyExcludeCurrentUserFilter } = require('../admin-export-audience');
const { validateTargetRaffleExport } = require('../target-raffle-export');

const source = fs.readFileSync(process.env.TEST_SERVER_SOURCE || path.join(__dirname, '..', 'server.js'), 'utf8');
function section(start, end) {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, start);
    return source.slice(from, to);
}

function profile(id, owner, type, createdAt) {
    return {
        id, user_id: owner, account_type: type, created_at: createdAt,
        profile_name: id, addresses: [{ email: `${id}@example.test` }]
    };
}

const newer = Array.from({ length: 1005 }, (_, i) => profile(`new-${String(i).padStart(4, '0')}`, 'owner', 'general', '2026-12-13T00:00:00Z'));
const pkc = Array.from({ length: 85 }, (_, i) => profile(`pkc-${String(i).padStart(2, '0')}`, 'owner', i % 2 ? 'pokemoncenter' : 'general', '2026-11-25T00:00:00Z'));
const profiles = [...newer, ...pkc, profile('other-active', 'other', 'pokemoncenter'), profile('paused-profile', 'paused', 'pokemoncenter')];
const statuses = [
    { user_id: 'owner', site: 'pokemoncenter', is_enabled: true },
    { user_id: 'other', site: 'pokemoncenter', is_enabled: true },
    { user_id: 'paused', site: 'pokemoncenter', is_enabled: false }
];
const all = { id: 'owner', role: 'super_admin' };

function harness() {
    const requests = [];
    const client = createClient('https://active-test.example', 'test-key', { global: { async fetch(input) {
        const { pathname, searchParams } = new URL(input);
        const offset = Number(searchParams.get('offset') || 0);
        const limit = Number(searchParams.get('limit') || 1000);
        const order = searchParams.get('order');
        const table = pathname.split('/').at(-1);
        requests.push({ table, offset, order, userFilters: searchParams.getAll('user_id') });
        const rows = (table === 'profiles' ? profiles : statuses).filter(row => searchParams.getAll('user_id').every(filter => {
            if (filter.startsWith('eq.')) return row.user_id === filter.slice(3);
            if (filter.startsWith('neq.')) return row.user_id !== filter.slice(4);
            if (filter.startsWith('in.(')) return filter.slice(4, -1).split(',').includes(row.user_id);
            assert.fail(filter);
        }));
        return new Response(JSON.stringify(rows.slice(offset, offset + Math.min(limit, 1000))));
    } } });

    let stellar;
    const context = vm.createContext({
        app: { get: (route, ...args) => { if (route === '/admin/export/profiles-stellar-json') stellar = args.at(-1); } },
        auth: () => {}, admin: () => {},
        supabase: client, fetchAllSupabaseRows, fetchAllSupabaseRowsInBatches, applyExcludeCurrentUserFilter,
        getCurrentUser: async req => req.currentUser, getScopeUserIdsForAdmin: async () => ['other'],
        loadProfileStoreAssignments: async owner => owner === 'owner' ? new Map(pkc.filter(p => p.account_type === 'general').map(p => [p.id, ['general', 'pokemoncenter']])) : new Map(),
        loadProfileStoreCredentials: async () => new Map(),
        appendAssignedTargetExtraProfiles: async profiles => profiles,
        validateTargetRaffleExport,
        safeIn: ids => ids
    });
    vm.runInContext([
        section('const PROFILE_ACCOUNT_TYPES', 'function normalizeAssignedStores'),
        section('function profileAssignedStores', 'async function loadProfileStoreAssignments'),
        section('async function fetchProfileExportRows', 'async function appendAssignedTargetExtraProfiles'),
        section('function applyRequestedCurrentUserExclusion', 'app.get("/admin/export/accounts"'),
        section('function twoDigitYear', 'function fourDigitYear'),
        section('app.get("/admin/export/profiles-stellar-json"', 'app.get("/admin/export/profiles-shikari-csv"')
    ].join('\n'), context);

    async function request(query, currentUser = all) {
        const result = { statusCode:200, headers:{} };
        const response = {
            status(code) { result.statusCode = code; return response; },
            json(body) { result.body = body; },
            send(body) { result.body = JSON.parse(body); },
            setHeader(key,value) { result.headers[key] = value; }
        };
        await stellar({ query:{ group:'pokemoncenter', active_only:'1', ...query }, currentUser }, response);
        return result;
    }
    return { requests, request };
}

test('active Stellar export finds all 85 Pokémon Center profiles beyond the first 1,000 scoped rows', async () => {
    const { request, requests } = harness();
    const result = await request({ user_id:'owner' });
    assert.equal(result.statusCode,200,result.body?.error);
    assert.deepEqual(result.body.map(row => row.profileName),pkc.map(row => row.id));
    assert.equal(result.body[0].email,'pkc-00@example.test');
    assert.match(result.headers['Content-Disposition'],/attachment; filename="stellar-profiles.json"/);
    const reads = requests.filter(r => r.table === 'profiles');
    assert.deepEqual(reads.map(r => r.offset),[0,500,1000]);
    assert.ok(reads.every(r => r.order === 'created_at.desc,id.asc' && r.userFilters.includes('eq.owner')));
});

test('user scope and active-only checks still apply; no Pokémon Center matches returns an error', async () => {
    const { request, requests } = harness();
    const paused = await request({ user_id:'paused' });
    assert.equal(paused.statusCode,404,paused.body?.error);
    assert.match(paused.body.error,/No active Pokémon Center profiles/);
    assert.equal(paused.headers['Content-Disposition'],undefined);
    const excluded = await request({ exclude_current_user:'1' });
    assert.deepEqual(excluded.body.map(row=>row.profileName),['other-active']);
    requests.length = 0;
    const scoped = { id:'admin',role:'admin' };
    assert.equal((await request({ user_id:'owner' },scoped)).statusCode,403);
    assert.equal(requests.length,0);
    assert.deepEqual((await request({},scoped)).body.map(row=>row.profileName),['other-active']);
});
