'use strict';

const { fetchAllSupabaseRows, fetchAllSupabaseRowsInBatches } = require('./supabase-pagination');
const { isPokemonCenterSite } = require('./pokemon-center-profile-health');

const clean = (value) => String(value || '').trim().toLowerCase();
const exactIlike = (value) => String(value).replace(/[\\%_]/g, '\\$&');
const isDistinctiveName = (value) => {
    const name = clean(value).replace(/[^a-z0-9]+/g, ' ').trim();
    return !!name && !/^(?:target|walmart|amazon|best buy|costco|sam s club|default|profile|guest|pokemon(?: center(?: us)?)?|pkc|pc)(?: (?:profile|checkout|us|\d+))*$/.test(name);
};

function pokemonCheckoutOrderNumber(...fields) {
    const ids = new Set(fields.flatMap((value) =>
        (String(value || '').match(/\bP\d{8,12}\b/gi) || []).map((id) => id.toUpperCase())
    ));
    return { id: ids.size === 1 ? [...ids][0] : '', conflict: ids.size > 1 };
}

function pickPokemonCheckoutOwner({ source, email, profileName, profiles, emailProfileIds }) {
    const named = isDistinctiveName(profileName)
        ? profiles.filter((row) => clean(row.profile_name) === clean(profileName))
        : [];
    const emailed = profiles.filter((row) => emailProfileIds.has(String(row.id)));
    const unique = (rows, reason) => {
        const owners = new Set(rows.map((row) => String(row.user_id || '')).filter(Boolean));
        return owners.size === 1
            ? { userId: [...owners][0], profileId: rows.length === 1 ? rows[0].id : null, reason }
            : null;
    };

    // Stellar sometimes repeats the first queue item's email across later checkouts.
    if (source === 'stellar') {
        const byName = unique(named, 'stellar_profile_name');
        if (byName) return byName;
    }
    if (email) {
        const overlap = named.filter((row) => emailProfileIds.has(String(row.id)));
        return unique(emailed, 'checkout_email')
            ? (unique(overlap, 'checkout_email') || unique(emailed, 'checkout_email'))
            : null;
    }
    return unique(named, 'profile_name_without_email');
}

async function findPokemonCheckoutOwner(supabase, { source, email, profileName }) {
    email = clean(email);
    profileName = clean(profileName);
    const selectProfiles = 'id,user_id,profile_name,account_type';
    const empty = () => Promise.resolve({ data: [], error: null });
    const optional = (result) => {
        if (!result.error) return result.data || [];
        const { code, message } = result.error;
        if (code === '42P01' || code === 'PGRST205' || /relation .* does not exist|could not find the table/i.test(message || '')) return [];
        throw result.error;
    };
    const required = (result) => {
        if (result.error) throw result.error;
        return result.data || [];
    };
    const exactEmailRows = (table, cols, key, tie) => email
        ? fetchAllSupabaseRows(() => supabase.from(table).select(cols)
            .ilike(key, exactIlike(email)).order('profile_id').order(tie))
        : empty();
    const [nameResult, addressResult, credentialResult, accountResult] = await Promise.all([
        isDistinctiveName(profileName)
            ? fetchAllSupabaseRows(() => supabase.from('profiles').select(selectProfiles)
                .ilike('profile_name', exactIlike(profileName)).order('id'))
            : empty(),
        exactEmailRows('addresses', 'profile_id,email', 'email', 'id'),
        exactEmailRows('profile_store_credentials', 'profile_id,store,login_email', 'login_email', 'store'),
        exactEmailRows('accounts', 'profile_id,provider,login_email', 'login_email', 'id')
    ]);
    const named = required(nameResult).filter((row) => clean(row.profile_name) === profileName);
    const addresses = required(addressResult).filter((row) => clean(row.email) === email);
    const credentials = optional(credentialResult).filter((row) =>
        isPokemonCenterSite(row.store) && clean(row.login_email) === email);
    const accounts = optional(accountResult).filter((row) =>
        isPokemonCenterSite(row.provider) && clean(row.login_email) === email);
    const emailProfileIds = new Set([...addresses, ...credentials, ...accounts].map((row) => String(row.profile_id)));
    const byId = new Map(named.map((row) => [String(row.id), row]));
    const [profileResult, assignmentResult] = await Promise.all([
        fetchAllSupabaseRowsInBatches([...emailProfileIds].filter((id) => !byId.has(id)),
            (ids) => supabase.from('profiles').select(selectProfiles).in('id', ids).order('id')),
        fetchAllSupabaseRowsInBatches([...byId.keys(), ...emailProfileIds], (ids) => supabase
            .from('profile_store_assignments').select('profile_id,store')
            .in('profile_id', ids).eq('store', 'pokemoncenter').order('profile_id'))
    ]);
    for (const row of required(profileResult)) byId.set(String(row.id), row);
    const assigned = new Set([...optional(assignmentResult), ...credentials, ...accounts]
        .map((row) => String(row.profile_id)));
    const profiles = [...byId.values()].filter((row) =>
        row.user_id && (isPokemonCenterSite(row.account_type) || assigned.has(String(row.id))));
    const match = pickPokemonCheckoutOwner({ source, email, profileName, profiles, emailProfileIds });
    if (!match?.profileId) return match;
    if (emailProfileIds.has(String(match.profileId))) return { ...match, profileEmail: email };
    if (match.reason !== 'stellar_profile_name') return match;
    // When Stellar's Profile overrides the reported email, prefer the owned
    // profile's checkout mailbox for tracker matching, but keep the raw email in the order.
    const mailboxes = required(await fetchAllSupabaseRows(() => supabase.from('addresses')
        .select('email').eq('profile_id', match.profileId).order('id')));
    const emails = [...new Set(mailboxes.map((row) => clean(row.email)).filter((value) => value.includes('@')))];
    return { ...match, profileEmail: emails.length === 1 ? emails[0] : '' };
}

module.exports = { findPokemonCheckoutOwner, pickPokemonCheckoutOwner, pokemonCheckoutOrderNumber };
