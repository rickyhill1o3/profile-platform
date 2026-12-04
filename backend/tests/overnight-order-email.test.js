const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { emailWindow, buildOvernightEmailTick } = require('../overnight-order-email');

const silent = { info() {}, error() {} };

test('midnight to 6 a.m. follows Eastern local time even through daylight saving changes', () => {
  assert.deepEqual(emailWindow(Date.parse('2026-12-01T04:59:59Z')), { night:'2026-11-30', open:false });
  assert.deepEqual(emailWindow(Date.parse('2026-12-01T05:00:00Z')), { night:'2026-12-01', open:true });
  assert.equal(emailWindow(Date.parse('2026-12-01T11:00:00Z')).open, false);
  assert.equal(emailWindow(Date.parse('2026-07-01T04:00:00Z')).open, true);
  assert.equal(emailWindow(Date.parse('2026-07-01T10:00:00Z')).open, false);
  assert.equal(emailWindow(Date.parse('2026-11-01T05:30:00Z')).open, true);
  assert.equal(emailWindow(Date.parse('2026-11-01T06:30:00Z')).open, true);
});

test('the nightly stages do not run during the day or rerun after a same-night restart', async () => {
  let clock = Date.parse('2026-12-01T14:00:00Z');
  let saved;
  let reads = 0;
  const ran = [];
  const config = {
    now:() => clock, log:silent,
    load:async () => { reads++; return structuredClone(saved); },
    save:async state => { saved = structuredClone(state); },
    stages:{ mailboxes:async () => { ran.push('mailboxes'); }, amazon:async () => { ran.push('amazon'); } }
  };
  const tick = buildOvernightEmailTick(config);
  await tick();
  assert.equal(reads, 0);
  clock = Date.parse('2026-12-02T05:02:00Z');
  await Promise.all([tick(),tick(),tick()]);
  await tick();
  await buildOvernightEmailTick(config)();
  assert.deepEqual(ran, ['mailboxes','amazon']);
  assert.deepEqual(saved.stages, ['mailboxes','amazon']);
  clock = Date.parse('2026-12-03T05:02:00Z');
  await tick();
  assert.deepEqual(ran, ['mailboxes','amazon','mailboxes','amazon']);
});

test('resume checked mailboxes on restart and prioritize untouched mailboxes after cutoff', async () => {
  let clock = Date.parse('2026-12-02T05:05:00Z');
  let saved;
  let run = 0;
  const config = {
    now:() => clock, log:silent,
    load:async () => structuredClone(saved),
    save:async state => { saved = structuredClone(state); },
    stages:{
      mailboxes:async options => {
        run++;
        if (run === 1) {
          assert.deepEqual(options.resumeCompletedKeys, []);
          await options.onCheckpoint({ checkpointKey:'mailbox-a' });
          return { skipped:true, reason:'worker_busy' };
        }
        if (run === 2) {
          assert.deepEqual(options.resumeCompletedKeys, ['mailbox-a']);
          await options.onCheckpoint({ checkpointKey:'mailbox-b' });
          clock = Date.parse('2026-12-02T11:00:00Z');
          assert.equal(options.shouldContinue(), false);
          return { interrupted_for_schedule:true };
        }
        assert.deepEqual(options.resumeCompletedKeys, []);
        assert.deepEqual(options.deferMailboxKeys, ['mailbox-a','mailbox-b']);
        return { accounts:3 };
      },
      history:async () => { assert.equal(run, 3); }
    }
  };
  const tick = buildOvernightEmailTick(config);
  await tick();
  await buildOvernightEmailTick(config)();
  await tick();
  assert.equal(run, 2);
  clock = Date.parse('2026-12-03T05:00:00Z');
  await tick();
  assert.deepEqual(saved.stages, ['mailboxes','history']);
  assert.deepEqual(saved.attempted, []);
});

const tracker = fs.readFileSync(path.join(__dirname,'..','order-tracker.js'),'utf8');

test('the archive-link stage waits for mailbox backlog to drain across restarts', async () => {
  let saved;
  let attempt = 0;
  const ran = [];
  const config = {
    now:() => Date.parse('2026-12-04T05:30:00Z'), log:silent,
    load:async () => structuredClone(saved),
    save:async state => { saved = structuredClone(state); },
    stages:{
      archive_mailboxes:async ({ onCheckpoint, resumeCompletedKeys }) => {
        ran.push('archive');
        if (++attempt === 1) {
          await onCheckpoint({ checkpointKey:'done' });
          return { skipped:true, reason:'mailbox_backlog_remaining' };
        }
        assert.deepEqual(resumeCompletedKeys, ['done']);
        return { archived:2 };
      },
      link_archive:async () => { ran.push('link'); }
    }
  };
  await buildOvernightEmailTick(config)();
  assert.deepEqual(ran,['archive']);
  await buildOvernightEmailTick(config)();
  assert.deepEqual(ran,['archive','archive','link']);
  assert.deepEqual(saved.attempted,[]);
});

const scannerSource = tracker.slice(tracker.indexOf('async function scanImportedAccount('), tracker.indexOf('const POKEMON_CENTER_LIVE_DISCOVERY_SUBJECTS'));

function fakeMailbox(imported, { failUid, closed = () => true, searchUids = [10,11,12] } = {}) {
  const writes = [];
  const downloaded = [];
  const linked = [];
  let connects = 0;
  const initial = { last_seen_uid:10, folder_state:{ inbox:{ last_seen_uid:10 } } };
  const account = { email:'test@example.com', user_id:'owner', provider:{ name:'outlook' }, ...(imported ? { imported_account_id:'acct' } : {}) };
  const supabase = { from(table) { return {
    select() { return this; }, eq() { return this; }, async maybeSingle() { return { data:initial }; },
    update(patch) { writes.push({ table, patch }); return this; }
  }; } };
  const context = {
    Date, setTimeout, clearTimeout, console:{ log() {}, error() {} },
    INITIAL_SCAN_START:'2026-01-01', INITIAL_LOOKBACK_DAYS:365, MAX_MESSAGES_PER_SCAN:75, MIN_RESCAN_INTERVAL_MS:0,
    IMAP_ACCOUNT_SCAN_DEADLINE_MS:120000, microsoftBackoffRemainingMs:() => 0,
    imapAuthForAccount:async () => ({}), lower:value => String(value || '').toLowerCase(),
    createGuardedImapFlow:() => ({
      async connect() { connects++; }, async list() { return [{ path:'INBOX' }]; },
      async getMailboxLock() { return { release() {} }; }, async search() { return searchUids; },
      async *fetch(range) { for (const uid of range.split(',').map(Number)) yield { uid, source:{} }; }, close() {}
    }),
    disposeImapClient:async () => {}, describeImapError:error => error.message, recordMicrosoftRateLimit:async () => {},
    imapUidSet:uids => uids.join(','), parseMailboxMessage:async raw => raw, markAmazonGhostCandidates:async () => {},
    upsertScanState:async (_, __, patch) => { writes.push({ table:'imap_scan_accounts', patch }); },
    archiveEmailMetadata:async (_, __, ___, uid, options) => {
      assert.equal(options.archiveOnly,true);
      downloaded.push(uid);
      if (uid === failUid) throw new Error('temporary archive error');
      return { id:'mail' };
    },
    saveParsedMessage:async (_, __, ___, uid) => {
      linked.push(uid);
      downloaded.push(uid);
      if (uid === failUid) throw new Error('temporary archive error');
      return { saved:true, email_id:'mail' };
    }
  };
  const scan = vm.runInNewContext(`${scannerSource}; scanAccount`, context);
  return {
    writes, downloaded, linked, get connects() { return connects; },
    scan:options => scan(supabase,account,null,null,null,{ shouldContinue:closed, ...options })
  };
}

for (const imported of [false,true]) {
  const label = imported ? 'imported' : 'direct';
  test(`${label} overnight download writes the archive but never links or charges`, async () => {
    const mailbox = fakeMailbox(imported);
    const result = await mailbox.scan({ archiveOnly:true });
    assert.equal(result.archived, 2);
    assert.equal(result.saved, 0);
    assert.deepEqual(mailbox.linked, []);
    assert.deepEqual(mailbox.downloaded, [11,12]);
  });
  test(`${label} IMAP ignores already-seen UIDs and holds the checkpoint on a failed write`, async () => {
    const mailbox = fakeMailbox(imported, { failUid:11 });
    await assert.rejects(mailbox.scan({}), /UID 11 was not processed/);
    assert.deepEqual(mailbox.downloaded, [11]);
    assert.equal(mailbox.writes.some(({ patch }) => patch.last_seen_uid > 10 || patch.folder_state?.inbox?.last_seen_uid > 10), false);
    const retry = fakeMailbox(imported);
    const result = await retry.scan({});
    assert.equal(result.saved, 2);
    assert.deepEqual(retry.downloaded, [11,12]);
    assert.equal(retry.writes.some(({ patch }) => patch.last_seen_uid === 12 || patch.folder_state?.inbox?.last_seen_uid === 12), true);
  });

  test(`${label} IMAP time-window replay cannot move the regular checkpoint`, async () => {
    const mailbox = fakeMailbox(imported, { searchUids:[9,100] });
    await mailbox.scan({ replaySinceAt:'2026-11-30T00:00:00Z' });
    assert.deepEqual(mailbox.downloaded, [9,100]);
    assert.equal(mailbox.writes.some(({ patch }) => patch.last_seen_uid != null || patch.folder_state != null), false);
  });

  test(`${label} IMAP does not connect outside the window and pauses in the middle of a batch`, async () => {
    const daytime = fakeMailbox(imported, { closed:() => false });
    assert.equal((await daytime.scan({})).interrupted_for_schedule,true);
    assert.equal(daytime.connects, 0);
    const mailbox = fakeMailbox(imported);
    assert.equal((await mailbox.scan({ shouldContinue:() => !mailbox.downloaded.length })).interrupted_for_schedule, true);
    assert.deepEqual(mailbox.downloaded, [11]);
    assert.equal(mailbox.writes.some(({ patch }) => patch.last_seen_uid > 10 || patch.folder_state?.inbox?.last_seen_uid > 10), false);
  });
}
