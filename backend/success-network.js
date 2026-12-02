const { Client, GatewayIntentBits, Partials, ChannelType, EmbedBuilder, PermissionsBitField } = require('discord.js');
const jwt = require('jsonwebtoken');
const { mergeManageableGuilds, removeManageableGuild, fallbackDiscordUserId } = require('./success-network-ownership');
const { loadAstralCheckoutActivity, isAstralActivity, removeDuplicateAstralActivity } = require('./astral-checkout-activity');
const { readShikariTargetRaffleEntry } = require('./shikari-raffle-entry');

function cleanText(v, n = 2000) { return String(v || '').replace(/\u0000/g, '').slice(0, n); }
function isSuper(user, superEmail) { return user?.role === 'super_admin' || String(user?.email || '').toLowerCase() === String(superEmail || '').toLowerCase(); }
function hasManageGuild(permissionValue) {
  try {
    const p = BigInt(String(permissionValue || '0'));
    return (p & 8n) === 8n || (p & 32n) === 32n;
  } catch (_) { return false; }
}

module.exports = function registerSuccessNetwork({ app, supabase, auth, admin, getCurrentUser, SUPER_ADMIN_EMAIL }) {
  const token = String(process.env.DISCORD_BOT_TOKEN || '').trim();
  const clientId = String(process.env.DISCORD_BOT_CLIENT_ID || process.env.DISCORD_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.DISCORD_CLIENT_SECRET || '').trim();
  const jwtSecret = String(process.env.JWT_SECRET || '').trim();
  let client = null;
  let ready = false;
  const communityBucket = String(process.env.COMMUNITY_SUCCESS_BUCKET || 'community-success').trim();
  const publicPostLimit = Math.max(1, Math.min(50, Number(process.env.COMMUNITY_SUCCESS_PUBLIC_LIMIT || 12)));
  const retainedImageLimit = Math.max(publicPostLimit, Math.min(200, Number(process.env.COMMUNITY_SUCCESS_RETAINED_IMAGE_LIMIT || 24)));
  const imageMigrationSettingKey = 'community_success_storage_migration_v2';
  let imageReconcilePromise = null;

  function isImageAttachment(a = {}) {
    return String(a.content_type || a.contentType || '').toLowerCase().startsWith('image/');
  }
  function safeStoragePart(value, fallback = 'file') {
    const cleaned = String(value || '').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    return (cleaned || fallback).slice(0, 120);
  }
  function extensionForAttachment(attachment = {}) {
    const name = String(attachment.name || '').split('?')[0];
    const match = name.match(/\.([a-zA-Z0-9]{2,8})$/);
    if (match) return match[1].toLowerCase();
    const mime = String(attachment.content_type || attachment.contentType || '').toLowerCase();
    return ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif' })[mime] || 'jpg';
  }
  function storagePathFor(post, attachment) {
    return [safeStoragePart(post.guild_id, 'guild'), safeStoragePart(post.discord_message_id || post.id, 'message'), `${safeStoragePart(attachment.id, 'attachment')}.${extensionForAttachment(attachment)}`].join('/');
  }
  function attachmentSourceUrl(attachment = {}) {
    return String(attachment.original_url || attachment.discord_url || attachment.url || attachment.proxy_url || '').trim();
  }
  async function uploadAttachment(post, attachment) {
    if (!isImageAttachment(attachment)) return attachment;
    if (attachment.storage_path && attachment.storage_url) return attachment;
    const sourceUrl = attachmentSourceUrl(attachment);
    if (!sourceUrl) return attachment;
    const response = await fetch(sourceUrl, { headers: { 'User-Agent': 'The Shore Shack Success Network/1.0' } });
    if (!response.ok) throw new Error(`Image download failed (${response.status})`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length) throw new Error('Image download returned an empty file');
    const storagePath = storagePathFor(post, attachment);
    const contentType = String(attachment.content_type || response.headers.get('content-type') || 'image/jpeg').split(';')[0];
    const { error } = await supabase.storage.from(communityBucket).upload(storagePath, bytes, { contentType, cacheControl: '31536000', upsert: true });
    if (error) throw error;
    const { data } = supabase.storage.from(communityBucket).getPublicUrl(storagePath);
    const publicUrl = data?.publicUrl || '';
    if (!publicUrl) throw new Error('Supabase did not return a public image URL');
    return {
      ...attachment,
      original_url: attachment.original_url || attachment.url || null,
      discord_url: attachment.discord_url || attachment.url || null,
      storage_path: storagePath,
      storage_url: publicUrl,
      url: publicUrl
    };
  }
  async function fetchFreshDiscordAttachments(post) {
    try {
      await ensureClient();
      if (!client || !ready || !post.guild_id || !post.source_channel_id || !post.discord_message_id) return null;
      const guild = await client.guilds.fetch(String(post.guild_id));
      const channel = await guild.channels.fetch(String(post.source_channel_id));
      if (!channel?.isTextBased()) return null;
      const message = await channel.messages.fetch(String(post.discord_message_id));
      return [...message.attachments.values()].map(a => ({
        id: a.id, name: a.name, url: a.url, proxy_url: a.proxyURL, content_type: a.contentType, size: a.size,
        width: a.width || null, height: a.height || null
      }));
    } catch (err) {
      console.warn('[success-network] could not refresh Discord attachments', post?.id, err.message);
      return null;
    }
  }
  async function ensurePostImagesStored(post, maxImages = Number.POSITIVE_INFINITY) {
    let attachments = Array.isArray(post?.attachments) ? post.attachments : [];
    if (!attachments.some(isImageAttachment)) {
      const fresh = await fetchFreshDiscordAttachments(post);
      if (fresh?.length) attachments = fresh;
    }

    async function uploadList(list) {
      const uploaded = [];
      let changed = false;
      let failedImage = false;
      let storedImages = 0;
      for (const attachment of list) {
        if (!isImageAttachment(attachment)) { uploaded.push(attachment); continue; }
        if (storedImages >= maxImages) { uploaded.push(attachment); continue; }
        try {
          const stored = await uploadAttachment(post, attachment);
          uploaded.push(stored);
          if (stored.storage_path) storedImages += 1;
          if (stored.storage_path && stored.url !== attachment.url) changed = true;
          if (!stored.storage_path) failedImage = true;
        } catch (err) {
          console.warn('[success-network] image upload failed', post?.id, attachment?.id, err.message);
          uploaded.push(attachment);
          failedImage = true;
        }
      }
      return { uploaded, changed, failedImage, storedImages };
    }

    let result = await uploadList(attachments);
    if (result.failedImage && result.storedImages < maxImages) {
      const fresh = await fetchFreshDiscordAttachments(post);
      if (fresh?.length) result = await uploadList(fresh);
    }
    if (result.changed) {
      const { error } = await supabase.from('discord_success_posts').update({ attachments: result.uploaded }).eq('id', post.id);
      if (error) throw error;
    }
    return { post: { ...post, attachments: result.uploaded }, storedImages: result.storedImages };
  }

  async function deleteStoredAttachments(attachments = []) {
    const paths = [...new Set(attachments.map(a => a?.storage_path).filter(Boolean))];
    if (!paths.length) return;
    for (let i = 0; i < paths.length; i += 100) {
      const { error } = await supabase.storage.from(communityBucket).remove(paths.slice(i, i + 100));
      if (error) console.warn('[success-network] storage cleanup failed', error.message);
    }
  }
  function eligiblePublicPosts(rows = []) {
    return rows.filter(post => post.public_approved === true && ['forwarded', 'already_in_master'].includes(String(post.forwarding_status || '')));
  }
  async function loadCommunityPostHistory() {
    const { data: rows, error } = await supabase.from('discord_success_posts')
      .select('id,discord_message_id,guild_id,source_channel_id,attachments,posted_at,public_approved,forwarding_status')
      .order('posted_at', { ascending: false })
      .limit(5000);
    if (error) throw error;
    return rows || [];
  }
  async function reconcileCommunityImages() {
    if (imageReconcilePromise) return imageReconcilePromise;
    imageReconcilePromise = (async () => {
      const rows = await loadCommunityPostHistory();
      const eligible = eligiblePublicPosts(rows);
      const retainedIds = new Set();
      let retainedImages = 0;

      // Migrate and retain the newest images first. The website still renders only
      // publicPostLimit posts, but Storage keeps up to retainedImageLimit images so
      // recent posts can be reordered or restored without relying on Discord URLs.
      for (const post of eligible) {
        if (retainedImages >= retainedImageLimit) break;
        const remaining = retainedImageLimit - retainedImages;
        const result = await ensurePostImagesStored(post, remaining);
        let retainedAttachments = Array.isArray(result.post.attachments) ? result.post.attachments : [];
        const storedImages = retainedAttachments.filter(a => a?.storage_path && isImageAttachment(a));
        if (storedImages.length > remaining) {
          const keepPaths = new Set(storedImages.slice(0, remaining).map(a => a.storage_path));
          const overflow = storedImages.slice(remaining);
          await deleteStoredAttachments(overflow);
          retainedAttachments = retainedAttachments.map(a => {
            if (!a?.storage_path || keepPaths.has(a.storage_path)) return a;
            const { storage_path, storage_url, ...rest } = a;
            return { ...rest, url: rest.original_url || rest.discord_url || rest.url || null };
          });
          const { error } = await supabase.from('discord_success_posts').update({ attachments: retainedAttachments }).eq('id', post.id);
          if (error) throw error;
        }
        const storedCount = retainedAttachments.filter(a => a?.storage_path && isImageAttachment(a)).length;
        if (storedCount > 0) {
          retainedIds.add(String(post.id));
          retainedImages += storedCount;
        }
      }

      // Delete Storage objects for every post that is outside the retained image set.
      // Database and Discord history remain intact.
      for (const post of rows) {
        if (retainedIds.has(String(post.id))) continue;
        const attachments = Array.isArray(post.attachments) ? post.attachments : [];
        if (!attachments.some(a => a?.storage_path)) continue;
        await deleteStoredAttachments(attachments);
        const cleaned = attachments.map(a => {
          const { storage_path, storage_url, ...rest } = a || {};
          return { ...rest, url: rest.original_url || rest.discord_url || rest.url || null };
        });
        const { error } = await supabase.from('discord_success_posts').update({ attachments: cleaned }).eq('id', post.id);
        if (error) throw error;
      }
      return { retained_images: retainedImages, retained_posts: retainedIds.size, public_posts: Math.min(publicPostLimit, eligible.length) };
    })().catch(err => {
      console.error('[success-network] image reconciliation failed', err);
      throw err;
    }).finally(() => { imageReconcilePromise = null; });
    return imageReconcilePromise;
  }
  async function runOneTimeCommunityImageMigration({ force = false } = {}) {
    if (!force) {
      try {
        const { data } = await supabase.from('app_settings').select('value_json').eq('key', imageMigrationSettingKey).maybeSingle();
        if (data?.value_json?.completed === true) return { skipped: true, ...data.value_json };
      } catch (_) {}
    }
    const result = await reconcileCommunityImages();
    const summary = { completed: true, completed_at: new Date().toISOString(), retained_image_limit: retainedImageLimit, public_post_limit: publicPostLimit, ...result };
    try {
      await supabase.from('app_settings').upsert({ key: imageMigrationSettingKey, value_json: summary, updated_at: new Date().toISOString() }, { onConflict: 'key' });
    } catch (err) {
      console.warn('[success-network] migration marker could not be saved', err.message);
    }
    return summary;
  }


  function frontendBase(req) {
    return String(process.env.FRONTEND_BASE_URL || process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  }
  function oauthRedirect(req) {
    return String(process.env.DISCORD_SUCCESS_REDIRECT_URI || `${req.protocol}://${req.get('host')}/auth/discord-success/callback`);
  }

  async function ensureClient() {
    if (!token || client) return client;
    client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
      partials: [Partials.Channel, Partials.Message]
    });
    client.once('ready', () => { ready = true; console.log(`[success-network] Discord bot ready as ${client.user.tag}`); });
    client.on('error', err => console.error('[success-network] client error', err));
    client.on('messageCreate', handleMessage);
    await client.login(token);
    return client;
  }

  async function getConnection(userId) {
    const { data } = await supabase.from('discord_success_connections').select('*').eq('admin_user_id', userId).maybeSingle();
    return data || null;
  }
  async function saveGuildConnection(userId, guild, existingConnection = null, connectionLabel = 'Discord server connected') {
    const existing = existingConnection || await getConnection(userId);
    const row = {
      admin_user_id: userId,
      // The current installation flow uses Discord's bot authorization callback,
      // which identifies the selected guild but does not return the installing
      // person's Discord user ID. Older schemas require this column to be NOT
      // NULL, so use a stable, unique website-admin identity until a real Discord
      // user ID is available. Ownership remains keyed by admin_user_id.
      discord_user_id: existing?.discord_user_id || fallbackDiscordUserId(userId),
      discord_username: existing?.discord_username || connectionLabel,
      manageable_guilds: mergeManageableGuilds(existing?.manageable_guilds, {
        id: String(guild.id),
        name: cleanText(guild.name, 200),
        icon: guild.icon || null
      }),
      connected_at: existing?.connected_at || new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    const { data, error } = await supabase.from('discord_success_connections').upsert(row, { onConflict: 'admin_user_id' }).select('*').single();
    if (error) throw error;
    if (!data || String(data.admin_user_id) !== String(userId) || !allowedGuildIds(data).has(String(guild.id))) {
      throw new Error('Discord server ownership could not be saved to the website admin account. Please reconnect Discord.');
    }
    return data;
  }
  async function removeGuildConnection(userId, guildId) {
    if (!userId) return;
    const connection = await getConnection(userId);
    if (!connection) return;
    const manageableGuilds = removeManageableGuild(connection.manageable_guilds, guildId);
    const { error } = await supabase.from('discord_success_connections').update({
      manageable_guilds: manageableGuilds,
      updated_at: new Date().toISOString()
    }).eq('admin_user_id', userId);
    if (error) throw error;
  }
  async function removeGuildFromOtherConnections(targetAdminId, guildId) {
    const { data: connections, error } = await supabase.from('discord_success_connections')
      .select('admin_user_id,manageable_guilds');
    if (error) throw error;
    for (const connection of connections || []) {
      if (String(connection.admin_user_id) === String(targetAdminId)) continue;
      if (!allowedGuildIds(connection).has(String(guildId))) continue;
      await removeGuildConnection(connection.admin_user_id, guildId);
    }
  }
  async function transferSavedSourceOwnership(guildId, targetAdminId) {
    const { data: source, error } = await supabase.from('discord_success_channels')
      .select('*')
      .eq('guild_id', String(guildId))
      .maybeSingle();
    if (error) throw error;
    if (!source || String(source.admin_user_id || '') === String(targetAdminId)) return source || null;

    const previousOwnerId = source.admin_user_id || null;
    const { data: transferred, error: transferError } = await supabase.from('discord_success_channels').update({
      admin_user_id: targetAdminId,
      updated_at: new Date().toISOString()
    }).eq('id', source.id).select('*').single();
    if (transferError) throw transferError;

    const { error: postsError } = await supabase.from('discord_success_posts').update({
      source_admin_user_id: targetAdminId
    }).eq('guild_id', String(source.guild_id)).eq('source_channel_id', String(source.source_channel_id));
    if (postsError) throw postsError;

    if (previousOwnerId && String(previousOwnerId) !== String(targetAdminId)) {
      await removeGuildConnection(previousOwnerId, source.guild_id);
    }
    return transferred;
  }
  function allowedGuildIds(connection) {
    return new Set((Array.isArray(connection?.manageable_guilds) ? connection.manageable_guilds : []).map(g => String(g.id)));
  }
  async function requireAllowedGuild(user, guildId) {
    if (isSuper(user, SUPER_ADMIN_EMAIL)) return true;
    const connection = await getConnection(user.id);
    if (!connection || !allowedGuildIds(connection).has(String(guildId))) throw new Error('Reconnect Discord and choose a server you manage.');
    return true;
  }

  async function getMasterDestination() {
    const { data } = await supabase.from('discord_success_master_settings').select('*').eq('id', 'master').maybeSingle();
    return data || null;
  }


  function botChannelPermissionProblem(channel, guild) {
    try {
      const me = guild?.members?.me;
      if (!me || !channel?.permissionsFor) return null;
      const permissions = channel.permissionsFor(me);
      const missing = [];
      if (!permissions?.has(PermissionsBitField.Flags.ViewChannel)) missing.push('View Channel');
      if (!permissions?.has(PermissionsBitField.Flags.ReadMessageHistory)) missing.push('Read Message History');
      if (!permissions?.has(PermissionsBitField.Flags.SendMessages)) missing.push('Send Messages');
      if (!permissions?.has(PermissionsBitField.Flags.EmbedLinks)) missing.push('Embed Links');
      if (!permissions?.has(PermissionsBitField.Flags.AttachFiles)) missing.push('Attach Files');
      if (!permissions?.has(PermissionsBitField.Flags.ManageMessages)) missing.push('Manage Messages');
      return missing.length ? `Give the Success Bot these permissions in #${channel.name}: ${missing.join(', ')}.` : null;
    } catch (_) { return null; }
  }

  async function sendConnectionTest({ source, requestedBy }) {
    await ensureClient();
    if (!client || !ready) throw new Error('Discord bot is not connected. Check DISCORD_BOT_TOKEN and the Render logs.');
    const sourceGuild = await client.guilds.fetch(source.guild_id);
    const sourceChannel = await sourceGuild.channels.fetch(source.source_channel_id);
    if (!sourceChannel?.isTextBased()) throw new Error('The selected success channel is no longer available.');
    const sourcePermissionProblem = botChannelPermissionProblem(sourceChannel, sourceGuild);
    if (sourcePermissionProblem) throw new Error(sourcePermissionProblem);

    const sourceEmbed = new EmbedBuilder()
      .setColor(0x2ecc71)
      .setTitle('Success channel connected successfully')
      .setDescription('The Shore Shack Success Bot can read this channel, save success posts to the website, and include approved posts on the public success wall.')
      .addFields({ name: 'Connected channel', value: `#${source.source_channel_name}`, inline: true })
      .setTimestamp();
    await sourceChannel.send({ embeds: [sourceEmbed] });

    const master = await getMasterDestination();
    let masterNotified = false;
    const sameDestination = master && String(master.guild_id) === String(source.guild_id) && String(master.channel_id) === String(source.source_channel_id);
    if (master?.guild_id && master?.channel_id && !sameDestination) {
      const masterGuild = await client.guilds.fetch(master.guild_id);
      const masterChannel = await masterGuild.channels.fetch(master.channel_id);
      if (masterChannel?.isTextBased()) {
        const masterPermissionProblem = botChannelPermissionProblem(masterChannel, masterGuild);
        if (masterPermissionProblem) throw new Error(`Master destination problem: ${masterPermissionProblem}`);
        const masterEmbed = new EmbedBuilder()
          .setColor(0x5865f2)
          .setTitle('Admin success channel connected')
          .setDescription(`${source.guild_name} has connected #${source.source_channel_name} to The Shore Shack Success Network.`)
          .addFields({ name: 'Connected by', value: cleanText(requestedBy?.email || requestedBy?.name || 'Admin', 250), inline: true })
          .setTimestamp();
        await masterChannel.send({ embeds: [masterEmbed] });
        masterNotified = true;
      }
    }
    return { ok: true, same_destination: !!sameDestination, master_notified: masterNotified };
  }

  async function handleMessage(message) {
    try {
      if (!message.guild || message.author?.bot || message.webhookId) return;
      const { data: source } = await supabase.from('discord_success_channels')
        .select('*').eq('guild_id', message.guild.id).eq('source_channel_id', message.channel.id).eq('is_active', true).maybeSingle();
      if (!source) return;

      const attachments = [...message.attachments.values()].map(a => ({
        id: a.id, name: a.name, url: a.url, proxy_url: a.proxyURL, content_type: a.contentType, size: a.size,
        width: a.width || null, height: a.height || null
      }));
      const stickers = [...message.stickers.values()].map(s => ({ id: s.id, name: s.name, url: s.url || null }));
      const jumpUrl = `https://discord.com/channels/${message.guild.id}/${message.channel.id}/${message.id}`;
      const row = {
        discord_message_id: message.id,
        guild_id: message.guild.id,
        guild_name: cleanText(message.guild.name, 200),
        source_channel_id: message.channel.id,
        source_channel_name: cleanText(message.channel.name, 200),
        source_admin_user_id: source.admin_user_id || null,
        public_approved: source.allow_public_homepage === true,
        author_discord_id: message.author.id,
        author_name: cleanText(message.member?.displayName || message.author.globalName || message.author.username, 200),
        author_avatar_url: message.author.displayAvatarURL({ size: 256 }),
        message_text: cleanText(message.content, 4000),
        attachments,
        stickers,
        source_message_url: jumpUrl,
        forwarding_status: 'received',
        posted_at: message.createdAt.toISOString()
      };
      const { data: inserted, error } = await supabase.from('discord_success_posts').upsert(row, { onConflict: 'discord_message_id' }).select('*').single();
      if (error) throw error;

      const master = await getMasterDestination();
      if (!master?.guild_id || !master?.channel_id) {
        await supabase.from('discord_success_posts').update({ forwarding_status: 'waiting_for_master' }).eq('id', inserted.id);
        return;
      }

      // The Super Admin can use the same channel as both the source and master hub.
      // In that case the original human post is already in the master destination, so
      // saving it to the database is sufficient and a duplicate Discord post is avoided.
      if (String(master.guild_id) === String(message.guild.id) && String(master.channel_id) === String(message.channel.id)) {
        await supabase.from('discord_success_posts').update({
          forwarding_status: 'already_in_master', forwarded_message_id: message.id,
          forwarded_at: new Date().toISOString(), forwarding_error: null
        }).eq('id', inserted.id);
        setImmediate(() => reconcileCommunityImages());
        return;
      }

      const guild = await client.guilds.fetch(master.guild_id);
      const channel = await guild.channels.fetch(master.channel_id);
      if (!channel?.isTextBased()) throw new Error('Master success destination is not a text channel');
      const masterPermissionProblem = botChannelPermissionProblem(channel, guild);
      if (masterPermissionProblem) throw new Error(masterPermissionProblem);

      const publicAttachments = attachments;
      const embed = new EmbedBuilder()
        .setColor(0x2ecc71)
        .setAuthor({ name: row.author_name || 'Discord member', iconURL: row.author_avatar_url || undefined })
        .setTitle(`Success from ${row.guild_name}`)
        .setDescription(row.message_text || (publicAttachments.length ? 'Shared a success attachment.' : 'Shared a success.'))
        .addFields(
          { name: 'Source', value: `${row.guild_name} • #${row.source_channel_name}`, inline: true },
          { name: 'Posted by', value: row.author_name || 'Unknown', inline: true },
          { name: 'Original', value: `[Open message](${jumpUrl})`, inline: true }
        )
        .setTimestamp(message.createdAt);
      const firstImage = publicAttachments.find(a => String(a.content_type || '').startsWith('image/'));
      if (firstImage) embed.setImage(firstImage.url);
      const extraLinks = publicAttachments.filter(a => !firstImage || a.id !== firstImage.id).slice(0, 8).map(a => `[${a.name || 'Attachment'}](${a.url})`);
      if (extraLinks.length) embed.addFields({ name: 'More attachments', value: extraLinks.join('\n').slice(0, 1024) });

      const forwarded = await channel.send({ embeds: [embed] });
      await supabase.from('discord_success_posts').update({
        forwarding_status: 'forwarded', forwarded_message_id: forwarded.id, forwarded_at: new Date().toISOString(), forwarding_error: null
      }).eq('id', inserted.id);
      setImmediate(() => reconcileCommunityImages());
    } catch (err) {
      console.error('[success-network] forward failed', err);
      if (message?.id) await supabase.from('discord_success_posts').update({ forwarding_status: 'failed', forwarding_error: cleanText(err.message, 1000) }).eq('discord_message_id', message.id).catch(() => {});
    }
  }

  app.get('/admin/success-network/connect-url', auth, admin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!clientId || !jwtSecret) return res.status(500).json({ error: 'Discord bot installation is not fully configured.' });
      const state = jwt.sign({ purpose: 'discord_success_install', user_id: user.id }, jwtSecret, { expiresIn: '15m' });
      const url = new URL('https://discord.com/oauth2/authorize');
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('redirect_uri', oauthRedirect(req));
      // Bot-only install flow. No user OAuth token exchange is required, so admins
      // cannot receive an invalid_client error from a mismatched client secret.
      url.searchParams.set('scope', 'bot applications.commands');
      // View Channel + Send Messages + Manage Messages + Embed Links +
      // Attach Files + Read Message History.
      url.searchParams.set('permissions', '125952');
      url.searchParams.set('state', state);
      url.searchParams.set('disable_guild_select', 'false');
      res.json({ url: url.toString() });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get('/auth/discord-success/callback', async (req, res) => {
    const base = frontendBase(req);
    try {
      if (req.query.error) throw new Error(cleanText(req.query.error_description || req.query.error, 300));
      const decoded = jwt.verify(String(req.query.state || ''), jwtSecret);
      if (decoded?.purpose !== 'discord_success_install' || !decoded.user_id) throw new Error('Invalid or expired Discord connection request.');
      const guildId = String(req.query.guild_id || '').trim();
      if (!guildId) throw new Error('Discord did not return the server that was selected. Please click Connect Discord and choose a server again.');

      await ensureClient();
      if (!client || !ready) throw new Error('The Discord bot is starting. Wait a few seconds and reconnect.');

      let guild = null;
      // Discord may redirect a fraction of a second before the gateway receives the
      // guild-create event. Retry briefly so the website reliably records the install.
      for (let attempt = 0; attempt < 6 && !guild; attempt += 1) {
        guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
        if (!guild) await new Promise(resolve => setTimeout(resolve, 1000));
      }
      if (!guild) throw new Error('The bot was not found in the selected Discord server. Confirm the installation and try again.');

      // The signed state identifies the exact website admin who clicked the
      // connect button. Save the guild to that admin and reclaim any older
      // source row for the same guild so Super Admin visibility never becomes
      // ownership of another admin's Discord server.
      await saveGuildConnection(decoded.user_id, guild);
      await removeGuildFromOtherConnections(decoded.user_id, guild.id);
      await transferSavedSourceOwnership(guild.id, decoded.user_id);
      return res.redirect(`${base}/success-network.html?discord_success_connected=1&guild_id=${encodeURIComponent(guild.id)}`);
    } catch (err) {
      return res.redirect(`${base}/success-network.html?discord_success_error=${encodeURIComponent(err.message || 'Discord connection failed')}`);
    }
  });

  app.get('/admin/success-network/status', auth, admin, async (req, res) => {
    const user = await getCurrentUser(req);
    const superAdmin = isSuper(user, SUPER_ADMIN_EMAIL);
    let sourceQuery = supabase.from('discord_success_channels').select('*').order('created_at', { ascending: false });
    if (!superAdmin) sourceQuery = sourceQuery.eq('admin_user_id', user.id);
    const [{ data: sources = [] }, { data: master }, { count }, storedConnection] = await Promise.all([
      sourceQuery,
      supabase.from('discord_success_master_settings').select('*').eq('id', 'master').maybeSingle(),
      supabase.from('discord_success_posts').select('*', { count: 'exact', head: true }),
      getConnection(user.id)
    ]);

    // Older/direct bot installations may already be fully working even when an OAuth
    // connection row was never stored. Derive a safe display connection from the
    // admin's active source channel (or, for the Super Admin, from the bot guild cache)
    // so the UI reflects the real working state instead of incorrectly saying
    // "Discord not connected."
    let connection = storedConnection;
    if (!connection && sources.length) {
      const guildMap = new Map();
      for (const source of sources) {
        if (source?.guild_id) guildMap.set(String(source.guild_id), {
          id: String(source.guild_id),
          name: cleanText(source.guild_name || 'Connected Discord server', 200),
          icon: null
        });
      }
      connection = {
        admin_user_id: user.id,
        discord_username: 'Discord server connected',
        manageable_guilds: [...guildMap.values()],
        derived_from_success_channel: true
      };
    }
    if (!connection && superAdmin && client && ready && client.guilds?.cache?.size) {
      connection = {
        admin_user_id: user.id,
        discord_username: 'Discord bot connected',
        manageable_guilds: [...client.guilds.cache.values()].map(g => ({ id: String(g.id), name: cleanText(g.name, 200), icon: g.icon || null })),
        derived_from_bot_installation: true
      };
    }

    res.json({ bot_ready: ready, configured: !!token, oauth_configured: !!clientId, client_id: clientId, is_super_admin: superAdmin, current_user_id: user.id, connection, sources, master, total_posts: count || 0 });
  });

  app.get('/admin/success-network/assignable-admins', auth, admin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!isSuper(user, SUPER_ADMIN_EMAIL)) return res.status(403).json({ error: 'Super admin only' });
      const { data: admins, error } = await supabase.from('users')
        .select('id,email,role,revoked')
        .eq('role', 'admin')
        .order('email');
      if (error) throw error;

      let groupByUser = new Map();
      try {
        const { data: memberships } = await supabase.from('admin_organization_members')
          .select('user_id,member_role,admin_organizations(id,name,owner_user_id)');
        groupByUser = new Map((memberships || []).map(row => [String(row.user_id), {
          group_id: row.admin_organizations?.id || null,
          group_name: cleanText(row.admin_organizations?.name || '', 200),
          group_owner: row.member_role === 'owner' || String(row.admin_organizations?.owner_user_id || '') === String(row.user_id)
        }]));
      } catch (_) {}

      res.json((admins || []).filter(row => row.revoked !== true).map(row => ({
        id: row.id,
        email: row.email,
        role: row.role,
        ...(groupByUser.get(String(row.id)) || { group_id: null, group_name: '', group_owner: false })
      })));
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post('/admin/success-network/assign-owner', auth, admin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!isSuper(user, SUPER_ADMIN_EMAIL)) return res.status(403).json({ error: 'Super admin only' });
      const sourceId = cleanText(req.body?.source_id, 80);
      const targetAdminId = cleanText(req.body?.admin_user_id, 80);
      if (!sourceId || !targetAdminId) return res.status(400).json({ error: 'Choose a Discord server and an admin.' });

      const [{ data: source, error: sourceError }, { data: targetAdmin, error: adminError }] = await Promise.all([
        supabase.from('discord_success_channels').select('*').eq('id', sourceId).maybeSingle(),
        supabase.from('users').select('id,email,role,revoked').eq('id', targetAdminId).maybeSingle()
      ]);
      if (sourceError) throw sourceError;
      if (adminError) throw adminError;
      if (!source) return res.status(404).json({ error: 'Discord success server was not found.' });
      if (!targetAdmin || targetAdmin.role !== 'admin' || targetAdmin.revoked === true) {
        return res.status(400).json({ error: 'Choose an active admin account.' });
      }

      await ensureClient();
      if (!client || !ready) return res.status(503).json({ error: 'Discord bot is not connected.' });
      const guild = await client.guilds.fetch(String(source.guild_id));
      const channel = await guild.channels.fetch(String(source.source_channel_id));
      if (!channel?.isTextBased()) return res.status(400).json({ error: 'The saved success channel is no longer available.' });
      const permissionProblem = botChannelPermissionProblem(channel, guild);
      if (permissionProblem) return res.status(400).json({ error: permissionProblem });

      const previousOwnerId = source.admin_user_id || null;
      await saveGuildConnection(targetAdmin.id, guild, null, 'Discord server assigned by Super Admin');
      await removeGuildFromOtherConnections(targetAdmin.id, guild.id);
      const { error: deactivateError } = await supabase.from('discord_success_channels').update({
        is_active: false,
        updated_at: new Date().toISOString()
      }).eq('admin_user_id', targetAdmin.id).neq('id', source.id);
      if (deactivateError) throw deactivateError;

      const { data: assignedSource, error: updateError } = await supabase.from('discord_success_channels').update({
        admin_user_id: targetAdmin.id,
        guild_name: cleanText(guild.name, 200),
        source_channel_name: cleanText(channel.name, 200),
        is_active: true,
        updated_at: new Date().toISOString()
      }).eq('id', source.id).select('*').single();
      if (updateError) throw updateError;

      const { error: postsError } = await supabase.from('discord_success_posts').update({
        source_admin_user_id: targetAdmin.id
      }).eq('guild_id', String(source.guild_id)).eq('source_channel_id', String(source.source_channel_id));
      if (postsError) throw postsError;

      if (previousOwnerId && String(previousOwnerId) !== String(targetAdmin.id)) {
        await removeGuildConnection(previousOwnerId, source.guild_id);
      }

      res.json({
        success: true,
        source: assignedSource,
        assigned_admin: { id: targetAdmin.id, email: targetAdmin.email },
        previous_owner_id: previousOwnerId
      });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get('/admin/success-network/guilds', auth, admin, async (req, res) => {
    const user = await getCurrentUser(req); await ensureClient();
    if (!client || !ready) return res.status(503).json({ error: 'Discord bot is not connected' });
    if (isSuper(user, SUPER_ADMIN_EMAIL)) {
      const out = [...client.guilds.cache.values()].map(g => ({ id: g.id, name: g.name, icon: g.iconURL({ size: 128 }) }));
      return res.json(out.sort((a, b) => a.name.localeCompare(b.name)));
    }
    const connection = await getConnection(user.id);
    if (!connection) return res.json([]);
    const allowed = allowedGuildIds(connection);
    const out = [...client.guilds.cache.values()].filter(g => allowed.has(g.id)).map(g => ({ id: g.id, name: g.name, icon: g.iconURL({ size: 128 }) }));
    res.json(out.sort((a, b) => a.name.localeCompare(b.name)));
  });

  app.get('/admin/success-network/guilds/:guildId/channels', auth, admin, async (req, res) => {
    try {
      const user = await getCurrentUser(req); await ensureClient();
      await requireAllowedGuild(user, req.params.guildId);
      const guild = await client.guilds.fetch(req.params.guildId);
      const channels = await guild.channels.fetch();
      const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
      const visibleChannels = [...channels.values()].filter(c => {
        if (!c || (c.type !== ChannelType.GuildText && c.type !== ChannelType.GuildAnnouncement)) return false;
        if (!me || !c.permissionsFor) return false;
        return c.permissionsFor(me)?.has(PermissionsBitField.Flags.ViewChannel) === true;
      });
      res.json(visibleChannels.map(c => ({
        id: c.id,
        name: c.name,
        type: c.type,
        can_manage_messages: c.permissionsFor(me)?.has(PermissionsBitField.Flags.ManageMessages) === true
      })).sort((a, b) => a.name.localeCompare(b.name)));
    } catch (err) { res.status(403).json({ error: err.message }); }
  });

  app.post('/admin/success-network/source', auth, admin, async (req, res) => {
    try {
      const user = await getCurrentUser(req); await ensureClient();
      const guildId = cleanText(req.body.guild_id, 30), channelId = cleanText(req.body.channel_id, 30);
      await requireAllowedGuild(user, guildId);
      const guild = await client.guilds.fetch(guildId); const channel = await guild.channels.fetch(channelId);
      if (!channel?.isTextBased()) return res.status(400).json({ error: 'Choose a text channel' });
      const permissionProblem = botChannelPermissionProblem(channel, guild);
      if (permissionProblem) return res.status(400).json({ error: permissionProblem });
      await supabase.from('discord_success_channels').update({ is_active: false, updated_at: new Date().toISOString() }).eq('admin_user_id', user.id);
      const row = { admin_user_id: user.id, guild_id: guild.id, guild_name: guild.name, source_channel_id: channel.id, source_channel_name: channel.name, allow_public_homepage: req.body.allow_public_homepage === true, is_active: true, updated_at: new Date().toISOString() };
      const { data, error } = await supabase.from('discord_success_channels').upsert(row, { onConflict: 'guild_id' }).select('*').single();
      if (error) return res.status(500).json({ error: error.message }); res.json(data);
    } catch (err) { res.status(403).json({ error: err.message }); }
  });

  app.post('/admin/success-network/test', auth, admin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      let q = supabase.from('discord_success_channels').select('*').eq('is_active', true);
      if (req.body?.source_id) q = q.eq('id', cleanText(req.body.source_id, 80));
      else q = q.eq('admin_user_id', user.id);
      if (!isSuper(user, SUPER_ADMIN_EMAIL)) q = q.eq('admin_user_id', user.id);
      const { data: source, error } = await q.maybeSingle();
      if (error) throw error;
      if (!source) return res.status(400).json({ error: 'Save a success channel before sending a test.' });
      const result = await sendConnectionTest({ source, requestedBy: user });
      res.json(result);
    } catch (err) { res.status(400).json({ error: err.message }); }
  });

  app.post('/admin/success-network/public-setting', auth, admin, async (req, res) => {
    const user = await getCurrentUser(req);
    const { data, error } = await supabase.from('discord_success_channels').update({ allow_public_homepage: req.body.allow_public_homepage === true, updated_at: new Date().toISOString() }).eq('admin_user_id', user.id).eq('is_active', true).select('*').maybeSingle();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data || {});
  });

  app.post('/admin/success-network/disconnect', auth, admin, async (req, res) => {
    const user = await getCurrentUser(req);
    await Promise.all([
      supabase.from('discord_success_connections').delete().eq('admin_user_id', user.id),
      supabase.from('discord_success_channels').update({ is_active: false, updated_at: new Date().toISOString() }).eq('admin_user_id', user.id)
    ]);
    res.json({ ok: true });
  });

  app.post('/admin/success-network/master', auth, admin, async (req, res) => {
    const user = await getCurrentUser(req); if (!isSuper(user, SUPER_ADMIN_EMAIL)) return res.status(403).json({ error: 'Super admin only' });
    await ensureClient(); const guild = await client.guilds.fetch(String(req.body.guild_id)); const channel = await guild.channels.fetch(String(req.body.channel_id));
    if (!channel?.isTextBased()) return res.status(400).json({ error: 'Choose a text channel' });
    const row = { id: 'master', guild_id: guild.id, guild_name: guild.name, channel_id: channel.id, channel_name: channel.name, updated_at: new Date().toISOString() };
    const { data, error } = await supabase.from('discord_success_master_settings').upsert(row).select('*').single();
    if (error) return res.status(500).json({ error: error.message }); res.json(data);
  });

  app.get('/admin/success-network/posts', auth, admin, async (req, res) => {
    const user = await getCurrentUser(req); let q = supabase.from('discord_success_posts').select('*').order('posted_at', { ascending: false }).limit(Math.min(Number(req.query.limit) || 100, 500));
    if (!isSuper(user, SUPER_ADMIN_EMAIL)) q = q.eq('source_admin_user_id', user.id);
    const { data, error } = await q; if (error) return res.status(500).json({ error: error.message }); res.json(data || []);
  });


  app.delete('/admin/success-network/posts/:postId', auth, admin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      let q = supabase.from('discord_success_posts').select('*').eq('id', cleanText(req.params.postId, 120));
      if (!isSuper(user, SUPER_ADMIN_EMAIL)) q = q.eq('source_admin_user_id', user.id);
      const { data: post, error: readError } = await q.maybeSingle();
      if (readError) throw readError;
      if (!post) return res.status(404).json({ error: 'Success post not found or you do not have permission to delete it.' });

      const warnings = [];
      await ensureClient().catch(err => warnings.push(`Discord connection unavailable: ${err.message}`));

      // Remove the original source message when the bot has permission. This is best-effort:
      // the website/database deletion still succeeds even when Discord permissions prevent it.
      if (client && ready && post.guild_id && post.source_channel_id && post.discord_message_id) {
        try {
          const guild = await client.guilds.fetch(String(post.guild_id));
          const channel = await guild.channels.fetch(String(post.source_channel_id));
          if (channel?.isTextBased()) {
            const sourceMessage = await channel.messages.fetch(String(post.discord_message_id));
            if (sourceMessage) await sourceMessage.delete();
          }
        } catch (err) {
          warnings.push(`Original Discord message was not removed: ${cleanText(err.message, 300)}`);
        }
      }

      // Remove the copied master-hub message when one was created. If source and master were
      // the same channel, forwarded_message_id points to the original and has already been handled.
      if (client && ready && post.forwarded_message_id && post.forwarding_status === 'forwarded') {
        try {
          const master = await getMasterDestination();
          if (master?.guild_id && master?.channel_id) {
            const guild = await client.guilds.fetch(String(master.guild_id));
            const channel = await guild.channels.fetch(String(master.channel_id));
            if (channel?.isTextBased()) {
              const forwardedMessage = await channel.messages.fetch(String(post.forwarded_message_id));
              if (forwardedMessage) await forwardedMessage.delete();
            }
          }
        } catch (err) {
          warnings.push(`Forwarded master Discord message was not removed: ${cleanText(err.message, 300)}`);
        }
      }

      await deleteStoredAttachments(Array.isArray(post.attachments) ? post.attachments : []);
      const { error: deleteError } = await supabase.from('discord_success_posts').delete().eq('id', post.id);
      if (deleteError) throw deleteError;
      res.json({ ok: true, warnings });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/admin/success-network/migrate-images', auth, admin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!isSuper(user, SUPER_ADMIN_EMAIL)) return res.status(403).json({ error: 'Super admin only' });
      const result = await runOneTimeCommunityImageMigration({ force: req.body?.force === true });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/public/success-feed', async (req, res) => {
    await reconcileCommunityImages();
    const { data, error } = await supabase.from('discord_success_posts').select('id,guild_name,author_name,author_avatar_url,message_text,attachments,posted_at').in('forwarding_status', ['forwarded', 'already_in_master']).eq('public_approved', true).order('posted_at', { ascending: false }).limit(publicPostLimit);
    if (error) return res.json([]);
    const rows = (data || []).map(post => ({
      ...post,
      attachments: (Array.isArray(post.attachments) ? post.attachments : []).map(a => ({ ...a, url: a.storage_url || a.url || a.original_url || a.discord_url || null }))
    }));
    res.set('Cache-Control', 'public, max-age=30'); res.json(rows);
  });

  app.get('/public/checkout-success-feed', async (req, res) => {
    // Read a wide history window. Busy releases can generate hundreds of checkout and
    // decline events, so a small newest-row limit can accidentally hide valid products.
    const { data, error } = await supabase.from('webhook_events')
      .select('id,site,product,product_name,sku,parsed_items,payload,created_at,status,type,webhook_type,error,error_message,external_order_id')
      .order('created_at', { ascending: false }).limit(10000);
    if (error) return res.json([]);

    const normalize = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const getField = (fields, names) => {
      const wanted = names.map(normalize);
      const match = (fields || []).find(field => wanted.includes(normalize(field?.name)));
      return cleanText(match?.value || '', 2000).replace(/^\|\||\|\|$/g, '').trim();
    };
    const productFromRow = (row, item, payload, embed, fields) => {
      const fieldProduct = getField(fields, ['Product', 'Product (1)', 'Item', 'Item (1)', 'Product Name', 'Title']);
      const candidates = [
        row.product, row.product_name, item.title, item.product_name,
        payload.product_name, payload?.product?.name, fieldProduct,
        embed.description
      ];
      for (const candidate of candidates) {
        const text = cleanText(candidate, 500).trim();
        if (!text) continue;
        if (/^https?:\/\//i.test(text)) continue;
        if (/successful checkout|checkout success/i.test(text) && text.length < 80) continue;
        return text;
      }
      return 'Successful checkout';
    };
    const skuFromRow = (row, item, payload, fields) => cleanText(
      row.sku || item.sku || item.tcin || item.asin || payload.sku || payload.product_sku
      || getField(fields, ['SKU', 'TCIN', 'ASIN', 'Product ID', 'Offer ID']), 160
    ).replace(/^\|\||\|\|$/g, '').trim();

    const publicSuccessOnly = (row = {}) => {
      const status = String(row.status || '').trim().toLowerCase();
      const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
      if (status === 'duplicate_skipped') return false;
      if (readShikariTargetRaffleEntry(payload)) return true;
      if (row.type === 'raffle_entry' || row.webhook_type === 'raffle_entry' || ['received', 'processing'].includes(status)) return false;
      const embeds = Array.isArray(payload.embeds) ? payload.embeds : [];
      const embed = embeds[0] || payload.embed || {};
      const fields = Array.isArray(embed.fields) ? embed.fields : [];
      const fieldText = fields.map(field => `${field?.name || ''} ${field?.value || ''}`).join(' ');
      const haystack = [
        row.type, row.webhook_type, row.status, row.error, row.error_message,
        embed.title, embed.description, embed?.author?.name, fieldText,
        payload.title, payload.status, payload.message, payload.error
      ].map(value => String(value || '')).join(' ').toLowerCase();

      const typeText = `${row.type || ''} ${row.webhook_type || ''}`.toLowerCase();
      if (!typeText.includes('checkout')) return false;
      const errorPattern = /payment declined|declined|decision manager|failed|failure|error|out of stock|\boos\b|cancelled|canceled|rejected|insufficient|login required|relogin|required action|captcha|account locked|account disabled|verification required|minimum bypass failed/;
      if (errorPattern.test(haystack)) return false;

      // Stellar and similar bots commonly use "Successful Checkout!" in the embed title.
      return /successful checkout|checkout success|successfully checked out|order confirmed|confirmed order|status success|status confirmed/.test(haystack)
        || ['success', 'successful', 'confirmed', 'completed', 'processed'].includes(status);
    };

    const astral = await loadAstralCheckoutActivity(supabase, { limit:1000 }).catch(error => {
      console.warn('[public checkout feed]', error.message);
      return [];
    });
    const seenEntries = new Set();
    const normalizedRows = removeDuplicateAstralActivity([...(data || []).filter(publicSuccessOnly), ...astral]).flatMap(r => {
      const item = Array.isArray(r.parsed_items) ? (r.parsed_items[0] || {}) : {};
      const payload = r.payload && typeof r.payload === 'object' ? r.payload : {};
      const raffle = readShikariTargetRaffleEntry(payload);
      if (raffle?.account && raffle.sku && (raffle.drawing || raffle.eventTime)) {
        const entryKey = JSON.stringify([raffle.sku, raffle.account, raffle.drawing || raffle.eventTime]);
        if (seenEntries.has(entryKey)) return [];
        seenEntries.add(entryKey);
      }
      const firstEmbed = Array.isArray(payload.embeds) ? (payload.embeds[0] || {}) : (payload.embed || {});
      const fields = Array.isArray(firstEmbed.fields) ? firstEmbed.fields : [];
      const payloadProduct = payload.product && typeof payload.product === 'object' ? payload.product : {};
      const image = item.image || item.image_url || item.thumbnail || item.thumbnail_url
        || payload.image_url || payload.image || payload.thumbnail_url
        || payloadProduct.image_url || payloadProduct.image
        || firstEmbed?.thumbnail?.url || firstEmbed?.image?.url || '';
      return {
        id: r.id,
        site: cleanText(r.site || item.site || payload.site || payload.source || getField(fields, ['Site', 'Store']) || 'store', 80),
        product: productFromRow(r, item, payload, firstEmbed, fields),
        sku: raffle?.sku || skuFromRow(r, item, payload, fields),
        activity_type:raffle ? 'raffle_entry' : 'checkout',
        created_at: r.created_at,
        image: cleanText(image, 2000),
        bot_reported_checkout_count: isAstralActivity(r) ? 1 : 0
      };
    });

    // Hidden homepage products are maintained by super admin without deleting the
    // underlying webhook event or order history.
    let hiddenKeys = [];
    try {
      const { data: hiddenSetting } = await supabase.from('app_settings').select('value_json').eq('key', 'homepage_hidden_checkout_products').maybeSingle();
      hiddenKeys = Array.isArray(hiddenSetting?.value_json) ? hiddenSetting.value_json : [];
    } catch (_) {}
    const hiddenSet = new Set(hiddenKeys.map(entry => String(entry?.key || entry || '')));

    // Product name is the primary identity so the same item merges across dates,
    // stores, bot versions, and changing/missing SKUs. SKU is only a fallback.
    const canonicalName = value => normalize(value)
      // `normalize()` removes accented characters, so Pokémon can become `pok mon`.
      // Standardize common retailer/bot naming variants before grouping.
      .replace(/\bpok\s+mon\b/g, 'pokemon')
      .replace(/\bpokemon\s+(trading\s+card\s+games?|tcg)\b/g, 'pokemon')
      .replace(/\btrading\s+card\s+games?\b/g, '')
      .replace(/\bevolutions\b/g, 'evolution')
      .replace(/\belite\s+trainer\s+boxes\b/g, 'elite trainer box')
      .replace(/\bbooster\s+bundles\b/g, 'booster bundle')
      .replace(/\bcollections\b/g, 'collection')
      .replace(/\b(target|walmart|pokemon center|amazon|sams club)\b/g, '')
      .replace(/\s+/g, ' ').trim();
    const grouped = new Map();
    for (const row of normalizedRows) {
      const nameKey = canonicalName(row.product);
      const skuKey = normalize(row.sku);
      const isRaffle = row.activity_type === 'raffle_entry';
      const groupKey = isRaffle ? `raffle:target:${skuKey || nameKey}`
        : nameKey && nameKey !== 'successful checkout' ? `product:${nameKey}` : `sku:${skuKey}`;
      if (!groupKey || groupKey === 'sku:') continue;
      if (hiddenSet.has(groupKey)) continue;
      const existing = grouped.get(groupKey);
      if (!existing) {
        grouped.set(groupKey, { ...row, homepage_group_key: groupKey, checkout_count:isRaffle ? 0 : 1, raffle_entry_count:isRaffle ? 1 : 0, first_checkout_at: row.created_at, latest_checkout_at: row.created_at });
        continue;
      }
      if (isRaffle) existing.raffle_entry_count += 1;
      else existing.checkout_count += 1;
      existing.bot_reported_checkout_count += row.bot_reported_checkout_count;
      existing.first_checkout_at = new Date(row.created_at) < new Date(existing.first_checkout_at) ? row.created_at : existing.first_checkout_at;
      if (new Date(row.created_at) > new Date(existing.latest_checkout_at)) {
        existing.latest_checkout_at = row.created_at;
        existing.id = row.id;
        existing.site = row.site || existing.site;
        existing.product = row.product || existing.product;
        existing.image = row.image || existing.image;
        existing.sku = row.sku || existing.sku;
      } else {
        if (!existing.image && row.image) existing.image = row.image;
        if (!existing.sku && row.sku) existing.sku = row.sku;
      }
    }

    const rows = [...grouped.values()]
      .sort((a, b) => new Date(b.latest_checkout_at || b.created_at) - new Date(a.latest_checkout_at || a.created_at))
      .slice(0, 24)
      .map(row => ({ ...row, created_at: row.latest_checkout_at || row.created_at }));

    const raffleRows = rows.filter(row => row.activity_type === 'raffle_entry');
    const raffleSkus = [...new Set(raffleRows.map(row => row.sku).filter(Boolean))];
    if (raffleSkus.length) {
      const catalog = new Map();
      for (const table of ['catalog_products', 'master_product_catalog']) {
        try {
          const { data: products } = await supabase.from(table).select('sku,product_name,image_url').eq('site','target').in('sku',raffleSkus);
          for (const product of products || []) {
            const sku = String(product.sku || '').trim();
            const current = catalog.get(sku);
            if (!current && product.product_name && !/^(?:TCIN|SKU)\s*:/i.test(product.product_name)) catalog.set(sku, product);
            else if (current && !current.image_url && product.image_url) current.image_url = product.image_url;
          }
        } catch (_) {}
      }
      for (const row of raffleRows) {
        const product = catalog.get(row.sku);
        if (product) {
          row.product = product.product_name;
          if (!row.image) row.image = product.image_url || '';
        } else if (/^(?:tcin|sku)\s*:/i.test(row.product) || row.product === 'Successful checkout') {
          row.product = row.sku ? `Target drawing • ${row.sku}` : 'Target drawing';
        }
      }
    }

    const missing = rows.filter(r => !r.image);
    if (missing.length) {
      const skus = [...new Set(missing.map(r => String(r.sku).trim()).filter(Boolean))].slice(0, 100);
      const names = [...new Set(missing.map(r => String(r.product).trim()).filter(Boolean))].slice(0, 100);
      const imageMap = new Map();
      const nameMap = new Map();
      const key = (site, sku) => `${String(site || '').toLowerCase().replace(/[^a-z0-9]/g, '')}:${String(sku || '').toLowerCase().trim()}`;
      const nameKey = (site, name) => `${String(site || '').toLowerCase().replace(/[^a-z0-9]/g, '')}:${String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
      const remember = (site, sku, name, image) => {
        const url = String(image || '').trim(); if (!url) return;
        if (sku) { imageMap.set(key(site, sku), url); imageMap.set(key('', sku), url); }
        if (name) { nameMap.set(nameKey(site, name), url); nameMap.set(nameKey('', name), url); }
      };
      if (skus.length) try { const { data: catalogRows } = await supabase.from('catalog_products').select('site,sku,product_name,image_url').in('sku', skus); for (const product of catalogRows || []) remember(product.site, product.sku, product.product_name, product.image_url); } catch (_) {}
      if (names.length) try { const { data: catalogByName } = await supabase.from('catalog_products').select('site,sku,product_name,image_url').in('product_name', names); for (const product of catalogByName || []) remember(product.site, product.sku, product.product_name, product.image_url); } catch (_) {}
      if (skus.length) try { const { data: storeRows } = await supabase.from('storefront_products').select('primary_site,primary_sku,title,image_url').in('primary_sku', skus); for (const product of storeRows || []) remember(product.primary_site, product.primary_sku, product.title, product.image_url); } catch (_) {}
      if (names.length) try { const { data: storeByName } = await supabase.from('storefront_products').select('primary_site,primary_sku,title,image_url').in('title', names); for (const product of storeByName || []) remember(product.primary_site, product.primary_sku, product.title, product.image_url); } catch (_) {}
      for (const row of missing) row.image = imageMap.get(key(row.site, row.sku)) || imageMap.get(key('', row.sku)) || nameMap.get(nameKey(row.site, row.product)) || nameMap.get(nameKey('', row.product)) || '';
    }

    res.set('Cache-Control', 'public, max-age=30');
    res.json(rows);
  });

  if (token) setTimeout(() => ensureClient().then(() => runOneTimeCommunityImageMigration()).then(() => reconcileCommunityImages()).catch(err => console.error('[success-network] startup failed', err)), 3000);
};
