const TIME_ZONE = 'America/New_York';
const SETTING_KEY = 'order_tracker_overnight_email_v1';
const ARCHIVE_END_HOUR = 5;
const formatter = new Intl.DateTimeFormat('en-US', {
  timeZone:TIME_ZONE, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', hourCycle:'h23'
});

function emailWindow(now, endHour = 6) {
  const parts = Object.fromEntries(formatter.formatToParts(now).map(part => [part.type, part.value]));
  return { night:`${parts.year}-${parts.month}-${parts.day}`, open:Number(parts.hour) < endHour };
}

function nightMemory() {
  const { rss, heapUsed } = process.memoryUsage();
  return `rssMB=${Math.round(rss / 1048576)} heapMB=${Math.round(heapUsed / 1048576)}`;
}

function buildOvernightEmailTick({ load, save, stages, now = Date.now, log = console }) {
  let running = false;
  let completedNight = null;
  return async function tick() {
    const { night, open } = emailWindow(now());
    if (!open || running || completedNight === night) return;
    const shouldContinue = () => {
      const current = emailWindow(now());
      return current.open && current.night === night;
    };
    running = true;
    try {
      const saved = await load();
      const resume = saved?.night === night;
      const priorAttempts = new Set(saved?.attempted || []);
      const state = {
        night,
        stages:resume ? [...(saved.stages || [])] : [],
        attempted:resume ? [...(saved.attempted || [])] : [],
        defer:resume ? [...(saved.defer || [])] : [
          ...(saved?.defer || []).filter(key => !priorAttempts.has(key)), ...priorAttempts
        ]
      };
      const attempted = new Set(state.attempted);
      for (const [name, run] of Object.entries(stages)) {
        if (!shouldContinue()) return;
        if (state.stages.includes(name)) continue;
        const persist = () => save({ ...state, attempted:[...attempted] });
        const limitedArchive = name === 'archive_mailboxes';
        const stageCanContinue = () => shouldContinue() &&
          (!limitedArchive || emailWindow(now(), ARCHIVE_END_HOUR).open);
        if (!stageCanContinue()) {
          state.stages.push(name);
          await persist();
          log.info(`[ORDER TRACKER NIGHTLY] ${night} ${name} deferred at 5 a.m. Eastern; using the remaining window to link saved mail.`);
          continue;
        }
        log.info(`[ORDER TRACKER NIGHTLY] ${night} ${name} starting; ${attempted.size} mailbox(es) already attempted. ${nightMemory()}`);
        let dirty = 0;
        let result;
        try {
          result = await run({
            shouldContinue:stageCanContinue,
            resumeCompletedKeys:[...attempted],
            deferMailboxKeys:state.defer,
            onCheckpoint:async ({ checkpointKey }) => {
              if (attempted.has(checkpointKey)) return;
              attempted.add(checkpointKey);
              if (++dirty >= 10) {
                await persist();
                dirty = 0;
              }
            }
          });
        } finally {
          if (dirty) await persist();
        }
        const paused = result?.skipped || result?.interrupted_for_schedule || result?.interrupted_for_amazon_priority;
        const deferredForLinking = limitedArchive && !emailWindow(now(), ARCHIVE_END_HOUR).open;
        if (!paused || deferredForLinking) state.stages.push(name);
        if (['mailboxes','archive_mailboxes'].includes(name) && !paused) {
          attempted.clear();
          state.defer = [];
        }
        await persist();
        const counts = Object.entries(result || {}).filter(([, value]) => typeof value === 'number')
          .map(([key, value]) => `${key}=${value}`).join(' ');
        log.info(`[ORDER TRACKER NIGHTLY] ${night} ${name} ${deferredForLinking ? 'deferred_for_linking' : paused ? 'paused' : 'finished'} ${result?.reason || ''} ${counts} ${nightMemory()}`);
        if (paused && !deferredForLinking) return;
      }
      completedNight = night;
    } catch (error) {
      log.error('[ORDER TRACKER NIGHTLY] Failed; will retry within the overnight window:', error.message || error);
    } finally {
      running = false;
    }
  };
}

function createOvernightEmailTick(supabase, stages) {
  return buildOvernightEmailTick({
    stages,
    async load() {
      const result = await supabase.from('app_settings').select('value_json').eq('key', SETTING_KEY).maybeSingle();
      if (result.error) throw result.error;
      return result.data?.value_json;
    },
    async save(state) {
      const result = await supabase.from('app_settings').upsert({
        key:SETTING_KEY, value_json:state, updated_at:new Date().toISOString()
      }, { onConflict:'key' });
      if (result.error) throw result.error;
    }
  });
}

module.exports = { TIME_ZONE, emailWindow, buildOvernightEmailTick, createOvernightEmailTick, nightMemory };
