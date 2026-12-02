const normalizedText = value => String(value || '').replace(/\*\*|\|\|/g, '').trim().toLowerCase();

function readShikariTargetRaffleEntry(payload = {}) {
  const embed = Array.isArray(payload?.embeds) ? payload.embeds[0] : null;
  if (normalizedText(embed?.title) !== 'joined drawing') return null;
  const fields = new Map((Array.isArray(embed.fields) ? embed.fields : [])
    .map(field => [normalizedText(field?.name), String(field?.value || '')]));
  if (normalizedText(fields.get('site')) !== 'target') return null;
  if (normalizedText(embed.author?.name) !== 'shikari' && normalizedText(embed.footer?.text) !== '@shikaritech') return null;
  const description = String(embed.description || '');
  const sku = description.match(/\bTCIN:\s*(\d{7,12})\b/i)?.[1]
    || description.match(/target\.com\/[^\s)]+?\/A-(\d{7,12})\b/i)?.[1]
    || String(fields.get('sku') || '').match(/^\s*(\d{7,12})\s*$/)?.[1] || '';
  const account = (fields.get('account') || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0]?.toLowerCase() || '';
  const drawing = description.match(/\bDrawing on ([^\r\n]{1,150})/i)?.[1]?.trim() || '';
  const profile = normalizedText(fields.get('profile'));
  const eventTime = String(embed.timestamp || '').trim();
  return { sku, account, drawing, profile, eventTime };
}

function buildRaffleEntryDiscordMessage(entry, { productName, discordHandle, username = 'The Shore Shack', includeSensitive = false } = {}) {
  const discordId = String(discordHandle || '').match(/^(?:<@!?)?(\d{17,20})>?$/)?.[1];
  const who = discordId ? ` <@${discordId}>` : '';
  const account = entry.account || '';
  const [local, domain] = account.split('@');
  const displayedAccount = includeSensitive ? account : (domain ? `${local.slice(0, 2)}***@${domain}` : '');
  return {
    username,
    content:`Thank you${who} for entering the raffle with The Shore Shack!`,
    allowed_mentions:{ parse:[], users:discordId ? [discordId] : [] },
    embeds:[{
      title:'Raffle Entered • Target',
      description:productName || (entry.sku ? `Target item ${entry.sku} (name not in catalog)` : 'Target drawing'),
      fields:[
        ...(displayedAccount ? [{ name:'Entered account', value:`||${displayedAccount}||`, inline:true }] : []),
        ...(entry.sku ? [{ name:'TCIN', value:entry.sku, inline:true }] : []),
        ...(entry.drawing ? [{ name:'Drawing', value:entry.drawing, inline:true }] : []),
        { name:'Credits charged', value:'0', inline:true },
        ...(entry.sku ? [{ name:'Product Link', value:`https://www.target.com/p/-/A-${entry.sku}`, inline:false }] : [])
      ],
      footer:{ text:'Entry only • no purchase or win confirmed' }
    }]
  };
}

module.exports = { readShikariTargetRaffleEntry, buildRaffleEntryDiscordMessage };
