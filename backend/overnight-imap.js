const { MailParser } = require('mailparser');

const NIGHTLY_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const NIGHTLY_MESSAGE_PAUSE_MS = 150;
const NIGHTLY_MAX_BODY_CHARACTERS = 750_000;

async function* fetchNightlyMessages(client, uids, { shouldContinue, pause } = {}) {
  for (const uid of uids) {
    if (shouldContinue?.() === false) return;
    const message = await client.fetchOne(String(uid), {
      uid:true, size:true, source:{ start:0, maxLength:NIGHTLY_MAX_MESSAGE_BYTES + 1 }
    }, { uid:true });
    if (shouldContinue?.() === false) return;
    if (!message) continue; // UID disappeared after SEARCH, e.g. another client expunged it.
    if (Number(message.uid) !== uid || !Buffer.isBuffer(message.source)) {
      throw new Error(`UID ${uid} did not return its email source; the mailbox checkpoint was kept.`);
    }
    if (Number(message.size) > NIGHTLY_MAX_MESSAGE_BYTES || message.source.length > NIGHTLY_MAX_MESSAGE_BYTES) {
      throw new Error(`UID ${uid} exceeds the 8 MiB automatic email limit; it was not marked scanned. Review this mailbox manually.`);
    }
    yield message;
    if (shouldContinue?.() === false) return;
    await pause?.();
  }
}

// Keep the MIME body and headers used by Order Tracker; drain attachments instead of building
// attachment buffers or expanding inline images into large base64 strings.
function parseNightlyMessage(source) {
  return new Promise((resolve, reject) => {
    const parser = new MailParser({ skipHtmlToText:true, skipTextToHtml:true, skipImageLinks:true });
    const message = { _attachmentCount:0 };
    parser.once('error', reject);
    parser.on('headers', headers => {
      for (const key of ['subject','date','from','to','cc','message-id']) {
        message[key === 'message-id' ? 'messageId' : key] = headers.get(key);
      }
    });
    parser.on('data', part => {
      if (part.type === 'attachment') {
        message._attachmentCount++;
        part.content.once('error', error => parser.destroy(error));
        part.content.once('end', () => part.release());
        part.content.resume();
      } else if (part.type === 'text') {
        if ((part.text?.length || 0) > NIGHTLY_MAX_BODY_CHARACTERS ||
            (part.html?.length || 0) > NIGHTLY_MAX_BODY_CHARACTERS) {
          parser.destroy(new Error('Email body exceeds the automatic parser limit; review this mailbox manually.'));
          return;
        }
        message.text = part.text;
        message.html = part.html;
      }
    });
    parser.once('end', () => resolve(message));
    parser.end(source);
  });
}

module.exports = { fetchNightlyMessages, parseNightlyMessage, NIGHTLY_MESSAGE_PAUSE_MS, NIGHTLY_MAX_MESSAGE_BYTES };
