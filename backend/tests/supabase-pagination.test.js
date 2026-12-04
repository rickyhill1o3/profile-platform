const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const {
    fetchAllSupabaseRows,
    fetchAllSupabaseRowsInBatches
} = require('../supabase-pagination');

function pagedQuery(rows, calls, batch = null) {
    return {
        async range(from, to) {
            calls.push({ from, to, batch });
            return { data: rows.slice(from, to + 1), error: null };
        }
    };
}

async function checkDashboardProfilePagination(serverSource) {
    const userId = 'signed-in-user';
    const profiles = Array.from({ length: 1085 }, (_, index) => ({
        id: `profile-${String(index).padStart(4, '0')}`,
        user_id: userId,
        created_at: index < 1000 ? '2026-12-01' : '2026-11-15',
        account_type: index < 608 ? 'raffle' : index < 800 ? 'walmart' : 'target',
    }));
    // These Pokémon Center profiles are linked via store assignments, not account_type.
    const assignments = profiles.flatMap(({ id, account_type }, index) => [
        { user_id: userId, profile_id: id, store: account_type === 'raffle' ? 'general' : account_type },
        ...(index >= 1000 ? [{ user_id: userId, profile_id: id, store: 'pokemoncenter' }] : []),
    ]);
    const rows = {
        profiles: [...profiles, { ...profiles[0], id: 'other-user-profile', user_id: 'other-user' }].reverse(),
        profile_store_assignments: [...assignments, { user_id: 'other-user', profile_id: profiles[600].id, store: 'pokemoncenter' }].reverse(),
    };
    const reads = [];
    let failSecondProfilePage = false;
    const supabase = {
        from(table) {
            const filters = [];
            const order = [];
            return {
                select() { return this; },
                eq(key, value) { filters.push([key, value]); return this; },
                order(key, { ascending }) { order.push([key, ascending]); return this; },
                async range(from, to) {
                    reads.push({ table, from, to, filters, order });
                    if (table === 'profiles' && from > 0 && failSecondProfilePage) {
                        return { data: null, error: { message: 'Profile page failed' } };
                    }
                    const data = rows[table].filter((row) => filters.every(([key, value]) => row[key] === value))
                        .sort((a, b) => order.reduce((diff, [key, ascending]) =>
                            diff || String(a[key]).localeCompare(String(b[key])) * (ascending ? 1 : -1), 0));
                    return { data: structuredClone(data.slice(from, Math.min(to + 1, from + 1000))), error: null };
                },
            };
        },
    };
    const auth = () => {};
    const routes = new Map();
    let role = 'super_admin';
    const context = {
        app: { get(route, guard, handler) { assert.strictEqual(guard, auth); routes.set(route, handler); } },
        auth, supabase, fetchAllSupabaseRows,
        ensureUserNotRevoked: async (id) => { assert.equal(id, userId); return { role }; },
        loadProfileStoreCredentials: async () => new Map(),
        loadTargetPersonalAccountStateMap: async () => new Map(),
    };
    const dashboardRoute = serverSource.slice(serverSource.indexOf('app.get("/profiles",'),
        serverSource.indexOf('app.post("/profiles/import",'));
    vm.runInNewContext([
        serverSource.slice(serverSource.indexOf('const PROFILE_ACCOUNT_TYPES = '), serverSource.indexOf('const STORE_RUN_STATUS_SITES = ')),
        serverSource.slice(serverSource.indexOf('async function loadProfileStoreAssignments('), serverSource.indexOf('async function replaceProfileStoreAssignments(')),
        dashboardRoute,
    ].join('\n'), context);

    async function loadDashboard() {
        const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
        await routes.get('/profiles')({ user_id: userId, query: { user_id: 'other-user' } }, response);
        return response;
    }
    const dashboard = await loadDashboard();
    assert.equal(dashboard.statusCode, 200);
    assert.equal(dashboard.body.length, 1085);
    assert.equal(new Set(dashboard.body.map((profile) => profile.id)).size, 1085);
    assert.ok(dashboard.body.every((profile) => profile.user_id === userId));
    assert.deepStrictEqual(dashboard.body.map((profile) => profile.id), profiles.map((profile) => profile.id));
    assert.ok(reads.every(({ filters }) => filters.some(([key, value]) => key === 'user_id' && value === userId)));
    for (const table of Object.keys(rows)) {
        assert.deepStrictEqual(reads.filter((read) => read.table === table).map(({ from, to }) => [from, to]), [
            [0, 499], [500, 999], [1000, 1499],
        ]);
    }

    const frontend = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'script.js'), 'utf8');
    const groups = vm.runInNewContext([
        frontend.slice(frontend.indexOf('function profileAssignedStores('), frontend.indexOf('function profileInGroup(')),
        frontend.slice(frontend.indexOf('const groups = { all: []'), frontend.indexOf('let targetProfileHealth = targetProfileHealthCache')),
        'groups;',
    ].join('\n'), { profiles: dashboard.body });
    assert.equal(groups.pokemoncenter.length, 85);
    assert.equal(groups.walmart.length, 192);
    assert.equal(groups.target.length, 285);
    assert.equal(groups.raffle.length, 608);
    assert.equal(groups.general.length, 0);

    role = 'user';
    const regular = await loadDashboard();
    assert.equal(regular.statusCode, 200);
    assert.ok(regular.body.every((profile) => !profile.store_assignments.includes('walmart')));
    assert.equal(regular.body.filter((profile) => profile.store_assignments.includes('pokemoncenter')).length, 85);

    failSecondProfilePage = true;
    const failed = await loadDashboard();
    assert.equal(failed.statusCode, 500);
    assert.equal(failed.body.error, 'Profile page failed');
}

(async () => {
    const rows = Array.from({ length: 2505 }, (_, index) => ({ id: index + 1 }));
    const pageCalls = [];
    const allRows = await fetchAllSupabaseRows(() => pagedQuery(rows, pageCalls), 1000);

    assert.ifError(allRows.error);
    assert.strictEqual(allRows.data.length, 2505, 'pagination must return rows beyond the Supabase 1,000-row limit');
    assert.deepStrictEqual(pageCalls.map(({ from, to }) => [from, to]), [
        [0, 999],
        [1000, 1999],
        [2000, 2999]
    ], 'pagination must request consecutive, non-overlapping ranges');

    const values = Array.from({ length: 450 }, (_, index) => `profile-${index + 1}`);
    const batchCalls = [];
    const batchedRows = await fetchAllSupabaseRowsInBatches(
        [...values, values[0]],
        (batch) => pagedQuery(batch.map((profileId) => ({ profile_id: profileId })), batchCalls, batch),
        { batchSize: 200, pageSize: 100 }
    );

    assert.ifError(batchedRows.error);
    assert.strictEqual(batchedRows.data.length, 450, 'batched reads must return every unique profile exactly once');
    assert.deepStrictEqual(
        new Set(batchedRows.data.map((row) => row.profile_id)),
        new Set(values),
        'batched reads must preserve the complete set of requested profile ids'
    );
    assert.deepStrictEqual(
        [...new Set(batchCalls.map((call) => call.batch[0]))],
        ['profile-1', 'profile-201', 'profile-401'],
        'large profile-id lists must be split into safe query batches'
    );

    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    await checkDashboardProfilePagination(serverSource);
    assert.match(
        serverSource,
        /fetchAllSupabaseRows\(\(\) => supabase\s*\.from\("profiles"\)[\s\S]*?\.in\("user_id", userIds\)/,
        'the all-user store status route must page through every profile row'
    );
    assert.match(
        serverSource,
        /fetchAllSupabaseRowsInBatches\([\s\S]*?\.from\("profile_store_credentials"\)/,
        'the all-user store status route must safely batch profile credential reads'
    );
    assert.match(
        serverSource,
        /fetchAllSupabaseRowsInBatches\([\s\S]*?\.from\("accounts"\)/,
        'the all-user store status route must safely batch account reads'
    );

    console.log('Supabase pagination tests passed');
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
