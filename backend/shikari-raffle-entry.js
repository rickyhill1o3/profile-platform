const normalizedText = value => String(value || '').replace(/\*\*|\|\|/g, '').trim().toLowerCase();
const RAFFLE_WEBHOOK_HANDLER_VERSION = 'shikari-raffle-v3';
const ENTRY_TITLES = new Set(['joined drawing', 'entered future drawing']);

function readShikariTargetRaffleEntry(payload = {}) {
  const embed = Array.isArray(payload?.embeds) ? payload.embeds[0] : null;
  const entryTitle = normalizedText(embed?.title);
  if (!ENTRY_TITLES.has(entryTitle)) return null;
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
  const imageUrl = raffleImageUrl(embed.thumbnail?.url || embed.image?.url);
  return { sku, account, drawing, profile, eventTime, imageUrl, futureDrawing:entryTitle === 'entered future drawing' };
}

function raffleProductName(value) {
  const name = String(value || '').replace(/\*\*|\|\|/g, '').trim();
  const normalized = name.toLowerCase();
  if (!name || /^(?:tcin|sku)\s*[:#-]*\s*\d|^\d+$|^https?:\/\//i.test(name)) return '';
  if (ENTRY_TITLES.has(normalized) || ['raffle entered', 'target drawing', 'successful checkout', 'n/a', 'na'].includes(normalized)) return '';
  return name.slice(0, 500);
}

function raffleImageUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.protocol === 'https:' && !url.username && !url.password && url.href.length <= 2000) return url.href;
  } catch (_) {}
  return '';
}

// Share the exact Target SKU lookup between the homepage and the Discord entry embed.
// Keep name and photo independent so a catalog row containing only an image still helps.
async function lookupShikariRaffleProducts(supabase, skus = []) {
  const ids = [...new Set(skus.map(value => String(value || '').trim()).filter(value => /^\d{7,12}$/.test(value)))];
  const products = new Map();
  if (!ids.length) return products;
  const sources = [
    { table:'catalog_products', sku:'sku', site:'site', title:'product_name' },
    { table:'master_product_catalog', sku:'sku', site:'site', title:'product_name' },
    { table:'storefront_products', sku:'primary_sku', site:'primary_site', title:'title' }
  ];
  for (const source of sources) {
    const missing = ids.filter(sku => !products.get(sku)?.name || !products.get(sku)?.imageUrl);
    if (!missing.length) break;
    try {
      const { data } = await supabase.from(source.table)
        .select(`${source.sku},${source.title},image_url`).eq(source.site, 'target').in(source.sku, missing);
      for (const row of data || []) {
        const sku = String(row[source.sku] || '').trim();
        if (!missing.includes(sku)) continue;
        const current = products.get(sku);
        const name = current?.name || raffleProductName(row[source.title]);
        const imageUrl = current?.imageUrl || raffleImageUrl(row.image_url);
        if (name || imageUrl) products.set(sku, { name, imageUrl });
      }
    } catch (_) {}
  }
  return products;
}

function buildRaffleEntryDiscordMessage(entry, { productName, productImageUrl, discordHandle, username = 'The Shore Shack', includeSensitive = false } = {}) {
  const discordId = String(discordHandle || '').match(/^(?:<@!?)?(\d{17,20})>?$/)?.[1];
  const who = discordId ? ` <@${discordId}>` : '';
  const account = entry.account || '';
  const [local, domain] = account.split('@');
  const displayedAccount = includeSensitive ? account : (domain ? `${local.slice(0, 2)}***@${domain}` : '');
  const imageUrl = raffleImageUrl(productImageUrl) || raffleImageUrl(entry.imageUrl);
  return {
    username,
    content:`Thank you${who} for entering the raffle with The Shore Shack!`,
    allowed_mentions:{ parse:[], users:discordId ? [discordId] : [] },
    embeds:[{
      title:'Raffle Entered • Target',
      description:raffleProductName(productName) || (entry.sku ? `Target item ${entry.sku} (name not in catalog)` : 'Target drawing'),
      ...(imageUrl ? { thumbnail:{ url:imageUrl } } : {}),
      fields:[
        ...(displayedAccount ? [{ name:'Entered account', value:`||${displayedAccount}||`, inline:true }] : []),
        ...(entry.sku ? [{ name:'TCIN', value:entry.sku, inline:true }] : []),
        ...(entry.drawing || entry.futureDrawing ? [{ name:'Drawing', value:entry.drawing || 'Future drawing', inline:true }] : []),
        { name:'Credits charged', value:'0', inline:true },
        ...(entry.sku ? [{ name:'Product Link', value:`https://www.target.com/p/-/A-${entry.sku}`, inline:false }] : [])
      ],
      footer:{ text:'Entry only • no purchase or win confirmed' }
    }]
  };
}

module.exports = { RAFFLE_WEBHOOK_HANDLER_VERSION, readShikariTargetRaffleEntry, lookupShikariRaffleProducts, raffleProductName, buildRaffleEntryDiscordMessage };
