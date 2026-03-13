require("dotenv").config();
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { XMLParser } = require("fast-xml-parser");
const {
  Client,
  GatewayIntentBits,
  Partials,
  PermissionsBitField,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ChannelType,
  ChannelSelectMenuBuilder,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActivityType
} = require("discord.js");

const token = process.env.DISCORD_TOKEN;
const twitchClientId = process.env.TWITCH_CLIENT_ID || "";
const twitchClientSecret = process.env.TWITCH_CLIENT_SECRET || "";

const projectDir = __dirname;
const configPath = path.join(projectDir, "config.json");
const rulesPath = path.join(projectDir, "rules.json");
const statePath = path.join(projectDir, "state.json");
const ticketsPath = path.join(projectDir, "tickets.json");
const controlPrefix = "__BOT_CONTROL__";
const localEventsMax = 120;

const defaultConfig = {
  guildId: "",
  prefix: "!",
  logChannelId: "",
  memberRoleId: "",
  rulesChannelId: "",
  rulesMessageId: "",
  rulesPresetId: "",
  welcome: {
    enabled: true,
    channelId: "",
    message: "Bienvenue {user} sur {server} ! Nous sommes maintenant {memberCount} membres."
  },
  goodbye: {
    enabled: true,
    channelId: "",
    message: "{user} a quitté {server}."
  },
  tickets: {
    enabled: true,
    categoryId: "",
    supportRoleIds: [],
    logChannelId: "",
    panelChannelId: "",
    panelMessageId: "",
    title: "Support",
    description: "Clique sur le bouton pour ouvrir un ticket."
  },
  youtube: {
    enabled: false,
    channels: [],
    message: "Nouvelle vidéo : {title} {url}"
  },
  twitch: {
    enabled: false,
    channels: [],
    message: "{name} est en live : {url}"
  },
  polling: {
    youtubeMinutes: 5,
    twitchMinutes: 2
  }
};

const defaultRules = {
  defaultId: "default",
  presets: [
    {
      id: "default",
      title: "Règlement",
      description: "Merci de lire et d'accepter le règlement.",
      lines: [
        "Respecte les autres membres.",
        "Pas de spam, ni de pub non autorisée.",
        "Utilise les salons appropriés.",
        "Pas de contenu illégal ou offensant."
      ],
      footer: "Clique sur le bouton pour obtenir le rôle membre."
    }
  ]
};

const defaultState = {
  youtubeLastVideoByChannel: {},
  twitchLiveByLogin: {},
  twitchLastStreamIdByLogin: {},
  twitchLastStartedAtByLogin: {}
};

const defaultTickets = {
  tickets: []
};

let configStore = loadConfigStore();
let rules = loadRules();
let stateStore = loadStateStore();
let ticketsStore = loadTickets();
let youtubeInterval = null;
let twitchInterval = null;
let twitchTokenCache = null;
const youtubePollTracker = new Map();
const twitchPollTracker = new Map();
const panelSelectionState = new Map();
const rulesEditorSessions = new Map();

const localEvents = [];

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.Channel, Partials.GuildMember]
});

function ensureFile(pathname, payload) {
  if (!fs.existsSync(pathname)) {
    fs.writeFileSync(pathname, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }
}

function loadConfigStore() {
  ensureFile(configPath, { default: defaultConfig, guilds: {} });
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);

    if (parsed && typeof parsed === "object" && parsed.guilds) {
      const defaultCfg = parsed.default
        ? normalizeConfig(deepMerge(structuredClone(defaultConfig), parsed.default))
        : structuredClone(defaultConfig);
      const guilds = parsed.guilds || {};
      for (const [guildId, cfg] of Object.entries(guilds)) {
        guilds[guildId] = normalizeConfig(deepMerge(structuredClone(defaultConfig), cfg));
      }
      return {
        default: defaultCfg,
        guilds
      };
    }

    // Migration: old single-config format
    const legacy = normalizeConfig(deepMerge(structuredClone(defaultConfig), parsed || {}));
    return {
      default: legacy,
      guilds: {}
    };
  } catch (error) {
    console.error(`Failed to load config.json: ${error.message}`);
    return { default: structuredClone(defaultConfig), guilds: {} };
  }
}

function saveConfigStore() {
  fs.writeFileSync(configPath, `${JSON.stringify(configStore, null, 2)}\n`, "utf8");
}

function normalizeConfig(cfg) {
  if (!cfg.tickets || typeof cfg.tickets !== "object") {
    cfg.tickets = structuredClone(defaultConfig.tickets);
  }

  cfg.tickets.supportRoleIds = getSupportRoleIds(cfg);
  delete cfg.tickets.supportRoleId;

  if (!cfg.youtube || typeof cfg.youtube !== "object") {
    cfg.youtube = structuredClone(defaultConfig.youtube);
  }

  if (!Array.isArray(cfg.youtube.channels)) {
    cfg.youtube.channels = [];
  }

  if (cfg.youtube.channelId) {
    cfg.youtube.channels.push({
      channelId: cfg.youtube.channelId,
      announceChannelId: cfg.youtube.announceChannelId || "",
      message: cfg.youtube.message || defaultConfig.youtube.message
    });
  }
  delete cfg.youtube.channelId;
  delete cfg.youtube.announceChannelId;

  if (!cfg.twitch || typeof cfg.twitch !== "object") {
    cfg.twitch = structuredClone(defaultConfig.twitch);
  }

  if (!Array.isArray(cfg.twitch.channels)) {
    cfg.twitch.channels = [];
  }

  if (cfg.twitch.channelLogin) {
    cfg.twitch.channels.push({
      channelLogin: cfg.twitch.channelLogin,
      announceChannelId: cfg.twitch.announceChannelId || "",
      message: cfg.twitch.message || defaultConfig.twitch.message
    });
  }
  delete cfg.twitch.channelLogin;
  delete cfg.twitch.announceChannelId;

  return cfg;
}

function getGuildConfig(guildId) {
  if (!guildId) return configStore.default || structuredClone(defaultConfig);
  if (!configStore.guilds[guildId]) {
    const base = configStore.default
      ? deepMerge(structuredClone(defaultConfig), configStore.default)
      : structuredClone(defaultConfig);
    configStore.guilds[guildId] = base;
  }
  return configStore.guilds[guildId];
}

function getEffectiveConfig(guildId) {
  if (!guildId) return configStore.default || structuredClone(defaultConfig);
  return configStore.guilds[guildId] || configStore.default || structuredClone(defaultConfig);
}

function saveConfig(nextConfig, guildId) {
  if (guildId) {
    configStore.guilds[guildId] = nextConfig;
  } else {
    configStore.default = nextConfig;
  }
  saveConfigStore();
}

function loadRules() {
  ensureFile(rulesPath, defaultRules);
  try {
    const raw = fs.readFileSync(rulesPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return structuredClone(defaultRules);

    if (Array.isArray(parsed.presets)) {
      if (!parsed.defaultId && parsed.presets[0]?.id) {
        parsed.defaultId = parsed.presets[0].id;
      }
      return parsed;
    }

    // Migration: old single rules format
    return {
      defaultId: "default",
      presets: [
        {
          id: "default",
          title: parsed.title || defaultRules.presets[0].title,
          description: parsed.description || defaultRules.presets[0].description,
          lines: Array.isArray(parsed.lines) ? parsed.lines : defaultRules.presets[0].lines,
          footer: parsed.footer || defaultRules.presets[0].footer
        }
      ]
    };
  } catch (error) {
    console.error(`Failed to load rules.json: ${error.message}`);
    return structuredClone(defaultRules);
  }
}

function saveRules(nextRules) {
  rules = nextRules;
  fs.writeFileSync(rulesPath, `${JSON.stringify(rules, null, 2)}\n`, "utf8");
}

function getRulesPreset(config) {
  const presets = Array.isArray(rules?.presets) ? rules.presets : [];
  if (!presets.length) return defaultRules.presets[0];
  const targetId = config.rulesPresetId || rules.defaultId || presets[0].id;
  return presets.find((preset) => preset.id === targetId) || presets[0];
}

function getRulesPresetById(presetId) {
  const presets = Array.isArray(rules?.presets) ? rules.presets : [];
  if (!presets.length) return defaultRules.presets[0];
  if (!presetId) return presets[0];
  return presets.find((preset) => preset.id === presetId) || null;
}

function truncateText(value, maxLength = 180) {
  const text = String(value || "");
  if (!text) return "non défini";
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(1, maxLength - 3))}...`;
}

function formatRulesLinesPreview(lines, maxLines = 8, maxLength = 900) {
  const items = Array.isArray(lines) ? lines.filter(Boolean) : [];
  if (!items.length) return "Aucune règle définie.";

  const preview = items
    .slice(0, maxLines)
    .map((line, index) => `${index + 1}. ${line}`)
    .join("\n");

  return truncateText(preview, maxLength);
}

function buildRulesMessagePayloadFromPreset(preset) {
  const resolvedPreset = preset || defaultRules.presets[0];
  const embed = new EmbedBuilder()
    .setTitle(resolvedPreset.title || "Règlement")
    .setColor(0x2f3136);

  if (Array.isArray(resolvedPreset.lines) && resolvedPreset.lines.length) {
    embed.addFields(
      resolvedPreset.lines.slice(0, 25).map((line, index) => ({
        name: `Règle ${index + 1}`,
        value: line
      }))
    );
  }

  if (resolvedPreset.description) {
    embed.addFields({
      name: "\u200b",
      value: resolvedPreset.description
    });
  }

  if (resolvedPreset.footer) {
    embed.setFooter({ text: resolvedPreset.footer });
  }

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("rules_accept")
      .setLabel("J'accepte")
      .setStyle(ButtonStyle.Success)
  );

  return {
    embeds: [embed],
    components: [row]
  };
}

function createRulesEditorSession(userId, guildId, presetId) {
  const sessionId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const session = {
    sessionId,
    userId,
    guildId,
    presetId,
    dmChannelId: "",
    dmMessageId: "",
    createdAt: new Date().toISOString()
  };

  rulesEditorSessions.set(sessionId, session);
  return session;
}

function parseRulesEditorSessionId(customId, prefix) {
  if (!customId || !customId.startsWith(prefix)) return null;
  const sessionId = customId.slice(prefix.length).trim();
  return sessionId || null;
}

function buildRulesEditorDmEmbed(session) {
  const guild = client.guilds.cache.get(session.guildId);
  const config = getEffectiveConfig(session.guildId);
  const preset = getRulesPresetById(session.presetId) || getRulesPreset(config);

  return new EmbedBuilder()
    .setTitle("Éditeur du règlement")
    .setColor(0x5865f2)
    .setDescription("Modifie le règlement depuis ce MP. Les changements mettent aussi à jour le message déjà posté.")
    .addFields(
      { name: "Serveur", value: guild?.name || session.guildId || "Inconnu", inline: true },
      { name: "Preset", value: preset?.title || preset?.id || "Inconnu", inline: true },
      {
        name: "Salon du règlement",
        value: config.rulesChannelId ? `<#${config.rulesChannelId}>` : "non défini",
        inline: true
      },
      { name: "Titre", value: truncateText(preset?.title || "", 250) },
      { name: "Description", value: truncateText(preset?.description || "", 400) },
      { name: "Règles", value: formatRulesLinesPreview(preset?.lines, 8, 900) },
      { name: "Footer", value: truncateText(preset?.footer || "", 250) }
    )
    .setFooter({ text: "1 règle par ligne dans l'éditeur des règles." });
}

function buildRulesEditorDmComponents(sessionId) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`dm_rules_title|${sessionId}`).setLabel("Titre").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`dm_rules_description|${sessionId}`)
        .setLabel("Description")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`dm_rules_lines|${sessionId}`).setLabel("Règles").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`dm_rules_footer|${sessionId}`).setLabel("Footer").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`dm_rules_refresh|${sessionId}`).setLabel("Actualiser").setStyle(ButtonStyle.Success)
    )
  ];
}

async function refreshRulesEditorDmSession(session) {
  if (!session?.dmChannelId || !session?.dmMessageId) return false;

  const channel =
    client.channels.cache.get(session.dmChannelId) ||
    (await client.channels.fetch(session.dmChannelId).catch(() => null));

  if (!channel || !channel.isTextBased()) return false;

  const message = await channel.messages.fetch(session.dmMessageId).catch(() => null);
  if (!message) return false;

  await message.edit({
    embeds: [buildRulesEditorDmEmbed(session)],
    components: buildRulesEditorDmComponents(session.sessionId)
  });

  return true;
}

async function sendRulesEditorDm(user, guildId, presetId) {
  const session = createRulesEditorSession(user.id, guildId, presetId);
  const dmChannel = await user.createDM().catch(() => null);
  if (!dmChannel) {
    rulesEditorSessions.delete(session.sessionId);
    return { ok: false, error: "Impossible d'ouvrir les MP." };
  }

  const message = await safeSend(dmChannel, {
    embeds: [buildRulesEditorDmEmbed(session)],
    components: buildRulesEditorDmComponents(session.sessionId)
  });

  if (!message) {
    rulesEditorSessions.delete(session.sessionId);
    return { ok: false, error: "Impossible d'envoyer le MP d'édition." };
  }

  session.dmChannelId = dmChannel.id;
  session.dmMessageId = message.id;

  logRuntime("rules", "Rules editor DM sent", {
    guildId,
    user: getUserLabel(user),
    presetId,
    dmMessageId: message.id
  });

  pushLocalEvent({
    action: "rules_editor_dm_sent",
    guildId,
    userId: user.id,
    channelId: dmChannel.id,
    messageId: message.id,
    source: "dm"
  });

  return { ok: true, messageId: message.id, sessionId: session.sessionId };
}

function updateRulesPreset(presetId, mutatePreset) {
  const nextRules = structuredClone(rules);
  if (!Array.isArray(nextRules.presets)) nextRules.presets = [];
  const preset = nextRules.presets.find((entry) => entry.id === presetId);
  if (!preset) return null;

  mutatePreset(preset);
  saveRules(nextRules);
  return preset;
}

async function updatePostedRulesMessageForGuild(guildId) {
  const config = getEffectiveConfig(guildId);
  if (!config.rulesChannelId || !config.rulesMessageId) {
    return { ok: false, error: "Règlement non posté." };
  }

  const channel =
    client.channels.cache.get(config.rulesChannelId) ||
    (await client.channels.fetch(config.rulesChannelId).catch(() => null));

  if (!channel || !channel.isTextBased()) {
    return { ok: false, error: "Salon du règlement introuvable." };
  }

  const message = await channel.messages.fetch(config.rulesMessageId).catch(() => null);
  if (!message) {
    return { ok: false, error: "Message du règlement introuvable." };
  }

  await message.edit(buildRulesMessagePayloadFromPreset(getRulesPreset(config)));
  return { ok: true };
}

async function refreshPostedRulesMessagesForPreset(presetId) {
  let updated = 0;
  let failed = 0;

  for (const guild of client.guilds.cache.values()) {
    const config = getEffectiveConfig(guild.id);
    const guildPreset = getRulesPreset(config);
    if ((guildPreset?.id || "") !== presetId) continue;

    const result = await updatePostedRulesMessageForGuild(guild.id).catch((error) => ({
      ok: false,
      error: error.message
    }));

    if (result.ok) {
      updated += 1;
    } else {
      failed += 1;
      logRuntime("rules", "Failed to refresh posted rules message", {
        guildId: guild.id,
        presetId,
        error: result.error || "unknown error"
      });
    }
  }

  return { updated, failed };
}

function loadStateStore() {
  ensureFile(statePath, { guilds: {} });
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.guilds) {
      return { guilds: parsed.guilds || {} };
    }
    // Migration: old single-state format
    if (parsed && typeof parsed === "object") {
      const targetGuildId = configStore?.default?.guildId || "default";
      const migrated = { ...structuredClone(defaultState) };
      if (parsed.youtubeLastVideoId) {
        migrated.youtubeLastVideoByChannel = { default: parsed.youtubeLastVideoId };
      }
      if (parsed.twitchLastStreamId || parsed.twitchLive || parsed.twitchLastStartedAt) {
        migrated.twitchLiveByLogin = { default: Boolean(parsed.twitchLive) };
        migrated.twitchLastStreamIdByLogin = {
          default: parsed.twitchLastStreamId || ""
        };
        migrated.twitchLastStartedAtByLogin = {
          default: parsed.twitchLastStartedAt || ""
        };
      }
      return { guilds: { [targetGuildId]: migrated } };
    }
    return { guilds: {} };
  } catch (error) {
    console.error(`Failed to load state.json: ${error.message}`);
    return { guilds: {} };
  }
}

function saveStateStore() {
  fs.writeFileSync(statePath, `${JSON.stringify(stateStore, null, 2)}\n`, "utf8");
}

function getGuildState(guildId) {
  if (!guildId) return structuredClone(defaultState);
  if (!stateStore.guilds[guildId]) {
    stateStore.guilds[guildId] = structuredClone(defaultState);
  }
  const state = stateStore.guilds[guildId];
  if (!state.youtubeLastVideoByChannel || typeof state.youtubeLastVideoByChannel !== "object") {
    state.youtubeLastVideoByChannel = {};
  }
  if (!state.twitchLiveByLogin || typeof state.twitchLiveByLogin !== "object") {
    state.twitchLiveByLogin = {};
  }
  if (!state.twitchLastStreamIdByLogin || typeof state.twitchLastStreamIdByLogin !== "object") {
    state.twitchLastStreamIdByLogin = {};
  }
  if (!state.twitchLastStartedAtByLogin || typeof state.twitchLastStartedAtByLogin !== "object") {
    state.twitchLastStartedAtByLogin = {};
  }
  return state;
}

function loadTickets() {
  ensureFile(ticketsPath, defaultTickets);
  try {
    const raw = fs.readFileSync(ticketsPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return structuredClone(defaultTickets);
    if (!Array.isArray(parsed.tickets)) parsed.tickets = [];
    return parsed;
  } catch (error) {
    console.error(`Failed to load tickets.json: ${error.message}`);
    return structuredClone(defaultTickets);
  }
}

function saveTickets(nextTickets) {
  ticketsStore = nextTickets;
  fs.writeFileSync(ticketsPath, `${JSON.stringify(ticketsStore, null, 2)}\n`, "utf8");
}

function deepMerge(target, source) {
  if (!source || typeof source !== "object") return target;
  for (const [key, value] of Object.entries(source)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      if (!target[key] || typeof target[key] !== "object") {
        target[key] = {};
      }
      deepMerge(target[key], value);
    } else {
      // Arrays must be deep-cloned, not assigned by reference.
      // Without this, all guilds initialized from the default config
      // share the exact same array objects in memory (e.g. youtube.channels,
      // tickets.supportRoleIds). A push/splice on one guild's array would
      // silently mutate every other guild's config as well.
      target[key] = Array.isArray(value) ? structuredClone(value) : value;
    }
  }
  return target;
}

function structuredClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function normalizeLogValue(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "string") return JSON.stringify(value);

  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatLogDetails(details) {
  if (!details || typeof details !== "object") return "";

  return Object.entries(details)
    .map(([key, value]) => {
      const normalized = normalizeLogValue(value);
      return normalized === null ? null : `${key}=${normalized}`;
    })
    .filter(Boolean)
    .join(" | ");
}

function logRuntime(scope, message, details = null) {
  const suffix = formatLogDetails(details);
  console.log(`[${scope}] ${message}${suffix ? ` | ${suffix}` : ""}`);
}

function getUserLabel(user) {
  return user?.tag || user?.username || user?.id || "unknown";
}

function getInteractionKind(interaction) {
  if (interaction.isButton()) return "button";
  if (interaction.isStringSelectMenu()) return "string_select";
  if (interaction.isChannelSelectMenu()) return "channel_select";
  if (interaction.isRoleSelectMenu()) return "role_select";
  if (interaction.isModalSubmit()) return "modal";
  return String(interaction.type || "unknown");
}

function getSupportRoleIds(config) {
  const entries = [];

  if (Array.isArray(config?.tickets?.supportRoleIds)) {
    entries.push(...config.tickets.supportRoleIds);
  }

  if (config?.tickets?.supportRoleId) {
    entries.push(config.tickets.supportRoleId);
  }

  return [...new Set(entries.map((id) => String(id || "").trim()).filter(Boolean))];
}

function formatRoleMentions(roleIds) {
  if (!Array.isArray(roleIds) || !roleIds.length) return "non défini";

  const mentions = roleIds.slice(0, 10).map((id) => `<@&${id}>`);
  if (roleIds.length > 10) {
    mentions.push(`+${roleIds.length - 10} autre(s)`);
  }

  return mentions.join(", ");
}

function getEventGuildId(event) {
  if (event?.guildId) return event.guildId;
  if (!event?.channelId) return null;

  const channel = client.channels.cache.get(event.channelId);
  return channel?.guildId || null;
}

function logLocalEvent(event) {
  logRuntime("event", event.action || "event", {
    guildId: getEventGuildId(event),
    channelId: event.channelId,
    messageId: event.messageId,
    userId: event.userId,
    targetId: event.targetId,
    moderatorId: event.moderatorId,
    count: event.count,
    videoId: event.videoId,
    streamId: event.streamId,
    source: event.source,
    reason: event.reason
  });
}

function logDiscordCommand(message, command) {
  logRuntime("command", "Discord command received", {
    guildId: message.guild?.id,
    channelId: message.channel?.id,
    user: getUserLabel(message.author),
    command,
    raw: message.content
  });
}

function logInteraction(interaction) {
  const details = {
    type: getInteractionKind(interaction),
    customId: interaction.customId || "",
    guildId: interaction.guild?.id,
    channelId: interaction.channelId,
    user: getUserLabel(interaction.user)
  };

  if (
    interaction.isStringSelectMenu() ||
    interaction.isChannelSelectMenu() ||
    interaction.isRoleSelectMenu()
  ) {
    details.values = interaction.values;
  }

  logRuntime("interaction", "Interaction received", details);
}

function pushLocalEvent(event) {
  const entry = {
    timestamp: new Date().toISOString(),
    ...event
  };

  localEvents.unshift(entry);
  if (localEvents.length > localEventsMax) {
    localEvents.length = localEventsMax;
  }

  logLocalEvent(entry);
}

function getGuildForConfig(guildId) {
  if (guildId) {
    return client.guilds.cache.get(guildId) || null;
  }

  const defaultCfg = configStore.default || defaultConfig;
  if (defaultCfg.guildId) {
    return client.guilds.cache.get(defaultCfg.guildId) || null;
  }

  return client.guilds.cache.first() || null;
}

function hasPermission(member, perms) {
  if (!member) return false;
  return member.permissions.has(perms);
}

function sendControlMessage(payload) {
  process.stdout.write(`${controlPrefix}${JSON.stringify(payload)}\n`);
}

function getStatus() {
  const config = configStore.default || defaultConfig;
  return {
    ready: client.isReady(),
    botTag: client.user?.tag || null,
    guildCount: client.guilds.cache.size,
    guildId: config.guildId || null,
    prefix: config.prefix || "!",
    ticketsConfigured: Boolean(config.tickets?.categoryId),
    rulesConfigured: Boolean(config.memberRoleId),
    welcomeEnabled: Boolean(config.welcome?.enabled),
    youtubeEnabled: Boolean(config.youtube?.enabled),
    twitchEnabled: Boolean(config.twitch?.enabled)
  };
}

function reloadConfigAndRules() {
  configStore = loadConfigStore();
  rules = loadRules();
  stateStore = loadStateStore();
  ticketsStore = loadTickets();
  setupPollingLoops();
}

function formatTemplate(template, vars) {
  return String(template || "").replace(/\{(\w+)\}/g, (_, key) => {
    if (vars[key] === undefined || vars[key] === null) return "";
    return String(vars[key]);
  });
}

function parseDurationToMs(rawInput) {
  if (!rawInput) return null;
  const input = String(rawInput).trim().toLowerCase().replace(/\s+/g, "");
  if (!input) return null;

  if (/^\d+$/.test(input)) {
    return Number(input) * 60 * 1000;
  }

  const match = input.match(
    /^(\d+)(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/
  );
  if (!match) return null;

  const amount = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(amount) || amount <= 0) return null;

  if (["s", "sec", "secs", "second", "seconds"].includes(unit)) return amount * 1000;
  if (["m", "min", "mins", "minute", "minutes"].includes(unit)) return amount * 60 * 1000;
  if (["h", "hr", "hrs", "hour", "hours"].includes(unit)) return amount * 60 * 60 * 1000;
  if (["d", "day", "days"].includes(unit)) return amount * 24 * 60 * 60 * 1000;
  return null;
}

function formatDuration(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) return `${totalHours}h`;
  const totalDays = Math.floor(totalHours / 24);
  return `${totalDays}d`;
}

const panelSections = [
  { id: "general", label: "Général" },
  { id: "welcome", label: "Arrivée" },
  { id: "goodbye", label: "Départ" },
  { id: "rules", label: "Règlement" },
  { id: "tickets", label: "Tickets" },
  { id: "tickets_panel", label: "Tickets - Salon" },
  { id: "youtube", label: "YouTube" },
  { id: "twitch", label: "Twitch" }
];

function decodeHtmlEntities(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function getPanelState(messageId) {
  if (!messageId) {
    return { youtubeIndex: 0, twitchIndex: 0 };
  }

  if (!panelSelectionState.has(messageId)) {
    panelSelectionState.set(messageId, { youtubeIndex: 0, twitchIndex: 0 });
  }

  return panelSelectionState.get(messageId);
}

function getSelectedIndex(config, panelState, platform) {
  const entries = Array.isArray(config?.[platform]?.channels) ? config[platform].channels : [];
  const key = platform === "youtube" ? "youtubeIndex" : "twitchIndex";
  const maxIndex = Math.max(0, entries.length - 1);
  const current = Number(panelState?.[key] || 0);
  const next = Math.min(Math.max(current, 0), maxIndex);

  if (panelState) {
    panelState[key] = next;
  }

  return next;
}

function getSelectedEntry(config, panelState, platform) {
  const entries = Array.isArray(config?.[platform]?.channels) ? config[platform].channels : [];
  if (!entries.length) return null;
  return entries[getSelectedIndex(config, panelState, platform)] || null;
}

function getYoutubeEntryName(entry, index) {
  if (entry?.channelName && entry.channelName.trim()) return entry.channelName.trim();
  if (entry?.channelId && entry.channelId.trim()) return entry.channelId.trim();
  return `Chaîne ${index + 1}`;
}

function getTwitchEntryName(entry, index) {
  if (entry?.displayName && entry.displayName.trim()) return entry.displayName.trim();
  if (entry?.channelLogin && entry.channelLogin.trim()) return entry.channelLogin.trim();
  return `Chaîne ${index + 1}`;
}

function buildChannelListValue(entries, formatter) {
  if (!entries.length) return "Aucune chaîne configurée.";

  return entries
    .slice(0, 10)
    .map((entry, index) => `${index + 1}. ${formatter(entry, index)}`)
    .join("\n");
}

async function refreshPanelMessage(interaction, section, config, panelState) {
  if (!interaction.message || !panelState) return;

  await interaction.message.edit({
    embeds: [buildPanelEmbed(section, config, panelState)],
    components: buildPanelComponents(section, config, panelState)
  });
}

function parseIndexedCustomId(customId, prefix) {
  if (!customId || !customId.startsWith(prefix)) return null;
  const value = Number(customId.slice(prefix.length));
  if (!Number.isInteger(value) || value < 0) return null;
  return value;
}

function panelSectionFromCustomId(customId) {
  if (!customId) return "general";
  if (customId.includes("welcome")) return "welcome";
  if (customId.includes("goodbye")) return "goodbye";
  if (customId.includes("rules")) return "rules";
  if (customId.includes("tickets")) return "tickets";
  if (customId.includes("youtube")) return "youtube";
  if (customId.includes("twitch")) return "twitch";
  return "general";
}

function buildPanelEmbed(section, config, panelState) {
  const embed = new EmbedBuilder()
    .setTitle("Bot Nelix - Configuration")
    .setColor(0x5865f2)
    .setFooter({ text: "Utilise les menus pour configurer." });

  if (section === "general") {
    embed.setDescription("Configuration générale du bot.");
    embed.addFields(
      { name: "Prefix", value: `\`${config.prefix || "!"}\``, inline: true },
      { name: "Salon logs", value: config.logChannelId ? `<#${config.logChannelId}>` : "non défini", inline: true }
    );
    return embed;
  }

  if (section === "welcome") {
    embed.setDescription("Messages d'arrivée.");
    embed.addFields(
      { name: "Activé", value: config.welcome?.enabled ? "oui" : "non", inline: true },
      { name: "Salon", value: config.welcome?.channelId ? `<#${config.welcome.channelId}>` : "non défini", inline: true },
      { name: "Message", value: (config.welcome?.message || "").slice(0, 180) || "non défini" }
    );
    return embed;
  }

  if (section === "goodbye") {
    embed.setDescription("Messages de départ.");
    embed.addFields(
      { name: "Activé", value: config.goodbye?.enabled ? "oui" : "non", inline: true },
      { name: "Salon", value: config.goodbye?.channelId ? `<#${config.goodbye.channelId}>` : "non défini", inline: true },
      { name: "Message", value: (config.goodbye?.message || "").slice(0, 180) || "non défini" }
    );
    return embed;
  }

  if (section === "rules") {
    const preset = getRulesPreset(config);
    embed.setDescription("Règlement + rôle membre.");
    embed.addFields(
      { name: "Rôle membre", value: config.memberRoleId ? `<@&${config.memberRoleId}>` : "non défini", inline: true },
      { name: "Salon règlement", value: config.rulesChannelId ? `<#${config.rulesChannelId}>` : "non défini", inline: true },
      { name: "Règlement", value: preset?.title || preset?.id || "non défini", inline: true }
    );
    return embed;
  }

  if (section === "tickets") {
    const supportRoleIds = getSupportRoleIds(config);
    embed.setDescription("Système de tickets.");
    embed.addFields(
      { name: "Activé", value: config.tickets?.enabled ? "oui" : "non", inline: true },
      { name: "Catégorie", value: config.tickets?.categoryId ? `<#${config.tickets.categoryId}>` : "non défini", inline: true },
      { name: "Rôles support", value: formatRoleMentions(supportRoleIds), inline: true },
      { name: "Salon panneau", value: config.tickets?.panelChannelId ? `<#${config.tickets.panelChannelId}>` : "non défini", inline: true }
    );
    return embed;
  }

  if (section === "tickets_panel") {
    embed.setDescription("Salon du panneau tickets.");
    embed.addFields(
      { name: "Salon panneau", value: config.tickets?.panelChannelId ? `<#${config.tickets.panelChannelId}>` : "non défini" }
    );
    return embed;
  }

  if (section === "youtube") {
    const entries = Array.isArray(config.youtube?.channels) ? config.youtube.channels : [];
    const selected = getSelectedEntry(config, panelState, "youtube");
    const selectedIndex = getSelectedIndex(config, panelState, "youtube");
    embed.setDescription("Annonces YouTube.");
    embed.addFields(
      { name: "Activé", value: config.youtube?.enabled ? "oui" : "non", inline: true },
      { name: "Chaînes", value: String(entries.length), inline: true },
      { name: "Sélection", value: selected ? getYoutubeEntryName(selected, selectedIndex) : "non défini", inline: true },
      { name: "Channel ID", value: selected?.channelId || "non défini", inline: true },
      {
        name: "Salon annonces",
        value: selected?.announceChannelId ? `<#${selected.announceChannelId}>` : "non défini",
        inline: true
      },
      { name: "Message", value: (selected?.message || config.youtube?.message || "").slice(0, 180) || "non défini" },
      { name: "Liste", value: buildChannelListValue(entries, getYoutubeEntryName) }
    );
    return embed;
  }

  const entries = Array.isArray(config.twitch?.channels) ? config.twitch.channels : [];
  const selected = getSelectedEntry(config, panelState, "twitch");
  const selectedIndex = getSelectedIndex(config, panelState, "twitch");
  embed.setDescription("Annonces Twitch.");
  embed.addFields(
    { name: "Activé", value: config.twitch?.enabled ? "oui" : "non", inline: true },
    { name: "Chaînes", value: String(entries.length), inline: true },
    { name: "Sélection", value: selected ? getTwitchEntryName(selected, selectedIndex) : "non défini", inline: true },
    { name: "Login", value: selected?.channelLogin || "non défini", inline: true },
    {
      name: "Salon annonces",
      value: selected?.announceChannelId ? `<#${selected.announceChannelId}>` : "non défini",
      inline: true
    },
    { name: "Message", value: (selected?.message || config.twitch?.message || "").slice(0, 180) || "non défini" },
    { name: "Liste", value: buildChannelListValue(entries, getTwitchEntryName) }
  );
  return embed;
}

function buildPanelComponents(section, config, panelState) {
  const sectionMenu = new StringSelectMenuBuilder()
    .setCustomId("panel_section")
    .setPlaceholder("Choisir une section")
    .addOptions(panelSections.map((item) => ({ label: item.label, value: item.id })));

  const rows = [new ActionRowBuilder().addComponents(sectionMenu)];

  if (section === "general") {
    const logChannel = new ChannelSelectMenuBuilder()
      .setCustomId("panel_log_channel")
      .setPlaceholder("Salon logs")
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

    const buttons = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("panel_set_prefix").setLabel("Changer le prefix").setStyle(ButtonStyle.Secondary)
    );

    rows.push(new ActionRowBuilder().addComponents(logChannel));
    rows.push(buttons);
    return rows;
  }

  if (section === "welcome") {
    const enabled = new StringSelectMenuBuilder()
      .setCustomId("panel_welcome_enabled")
      .setPlaceholder("Activer/Désactiver")
      .addOptions(
        { label: "Activé", value: "on" },
        { label: "Désactivé", value: "off" }
      );

    const channel = new ChannelSelectMenuBuilder()
      .setCustomId("panel_welcome_channel")
      .setPlaceholder("Salon arrivée")
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

    const buttons = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId("panel_set_welcome_message")
        .setLabel("Modifier message")
        .setStyle(ButtonStyle.Secondary)
    );

    rows.push(new ActionRowBuilder().addComponents(enabled));
    rows.push(new ActionRowBuilder().addComponents(channel));
    rows.push(buttons);
    return rows;
  }

  if (section === "goodbye") {
    const enabled = new StringSelectMenuBuilder()
      .setCustomId("panel_goodbye_enabled")
      .setPlaceholder("Activer/Désactiver")
      .addOptions(
        { label: "Activé", value: "on" },
        { label: "Désactivé", value: "off" }
      );

    const channel = new ChannelSelectMenuBuilder()
      .setCustomId("panel_goodbye_channel")
      .setPlaceholder("Salon départ")
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

    const buttons = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId("panel_set_goodbye_message")
        .setLabel("Modifier message")
        .setStyle(ButtonStyle.Secondary)
    );

    rows.push(new ActionRowBuilder().addComponents(enabled));
    rows.push(new ActionRowBuilder().addComponents(channel));
    rows.push(buttons);
    return rows;
  }

  if (section === "rules") {
    const presets = Array.isArray(rules?.presets) ? rules.presets : [];
    if (presets.length) {
      const presetMenu = new StringSelectMenuBuilder()
        .setCustomId("panel_rules_preset")
        .setPlaceholder("Choisir un règlement")
        .addOptions(
          presets.slice(0, 25).map((preset) => ({
            label: preset.title || preset.id || "Règlement",
            value: preset.id || "default"
          }))
        );
      rows.push(new ActionRowBuilder().addComponents(presetMenu));
    }

    const role = new RoleSelectMenuBuilder()
      .setCustomId("panel_member_role")
      .setPlaceholder("Rôle membre");

    const channel = new ChannelSelectMenuBuilder()
      .setCustomId("panel_rules_channel")
      .setPlaceholder("Salon règlement")
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

    const buttons = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("panel_post_rules").setLabel("Poster le règlement").setStyle(ButtonStyle.Success)
    );

    rows.push(new ActionRowBuilder().addComponents(role));
    rows.push(new ActionRowBuilder().addComponents(channel));
    rows.push(buttons);
    return rows;
  }

  if (section === "tickets") {
    const enabled = new StringSelectMenuBuilder()
      .setCustomId("panel_tickets_enabled")
      .setPlaceholder("Activer/Désactiver")
      .addOptions(
        { label: "Activé", value: "on" },
        { label: "Désactivé", value: "off" }
      );

    const category = new ChannelSelectMenuBuilder()
      .setCustomId("panel_tickets_category")
      .setPlaceholder("Catégorie tickets")
      .addChannelTypes(ChannelType.GuildCategory);

    const supportRole = new RoleSelectMenuBuilder()
      .setCustomId("panel_tickets_support_role")
      .setPlaceholder("Rôles support")
      .setMinValues(1)
      .setMaxValues(25);

    const buttons = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("panel_tickets_title").setLabel("Titre").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("panel_tickets_description").setLabel("Description").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("panel_post_ticket_panel").setLabel("Poster panneau").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId("panel_tickets_clear_support_roles").setLabel("Vider rôles").setStyle(ButtonStyle.Danger)
    );

    rows.push(new ActionRowBuilder().addComponents(enabled));
    rows.push(new ActionRowBuilder().addComponents(category));
    rows.push(new ActionRowBuilder().addComponents(supportRole));
    rows.push(buttons);
    return rows;
  }

  if (section === "tickets_panel") {
    const panelChannel = new ChannelSelectMenuBuilder()
      .setCustomId("panel_tickets_panel_channel")
      .setPlaceholder("Salon panneau tickets")
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

    rows.push(new ActionRowBuilder().addComponents(panelChannel));
    return rows;
  }

  if (section === "youtube") {
    const entries = Array.isArray(config.youtube?.channels) ? config.youtube.channels : [];
    const selectedIndex = getSelectedIndex(config, panelState, "youtube");
    const hasSelected = entries.length > 0;
    const enabled = new StringSelectMenuBuilder()
      .setCustomId("panel_youtube_enabled")
      .setPlaceholder("Activer/Désactiver")
      .addOptions(
        { label: "Activé", value: "on" },
        { label: "Désactivé", value: "off" }
      );

    const channel = new ChannelSelectMenuBuilder()
      .setCustomId("panel_youtube_announce_channel")
      .setPlaceholder("Salon annonces YouTube")
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

    if (!hasSelected) {
      channel.setDisabled(true);
    }

    if (entries.length) {
      const entryMenu = new StringSelectMenuBuilder()
        .setCustomId("panel_youtube_entry")
        .setPlaceholder("Choisir une chaîne YouTube")
        .addOptions(
          entries.slice(0, 25).map((entry, index) => ({
            label: getYoutubeEntryName(entry, index).slice(0, 100),
            value: String(index),
            default: index === selectedIndex
          }))
        );
      rows.push(new ActionRowBuilder().addComponents(enabled));
      rows.push(new ActionRowBuilder().addComponents(entryMenu));
      rows.push(new ActionRowBuilder().addComponents(channel));
    } else {
      rows.push(new ActionRowBuilder().addComponents(enabled));
      rows.push(new ActionRowBuilder().addComponents(channel));
    }

    const buttons = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("panel_youtube_add").setLabel("Ajouter").setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId("panel_youtube_channel")
        .setLabel("Modifier chaîne")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!hasSelected),
      new ButtonBuilder()
        .setCustomId("panel_youtube_message")
        .setLabel("Message")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!hasSelected),
      new ButtonBuilder()
        .setCustomId("panel_youtube_remove")
        .setLabel("Supprimer")
        .setStyle(ButtonStyle.Danger)
        .setDisabled(!hasSelected)
    );

    rows.push(buttons);
    return rows;
  }

  const entries = Array.isArray(config.twitch?.channels) ? config.twitch.channels : [];
  const selectedIndex = getSelectedIndex(config, panelState, "twitch");
  const hasSelected = entries.length > 0;
  const enabled = new StringSelectMenuBuilder()
    .setCustomId("panel_twitch_enabled")
    .setPlaceholder("Activer/Désactiver")
    .addOptions(
      { label: "Activé", value: "on" },
      { label: "Désactivé", value: "off" }
    );

  const channel = new ChannelSelectMenuBuilder()
    .setCustomId("panel_twitch_announce_channel")
    .setPlaceholder("Salon annonces Twitch")
    .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

  if (!hasSelected) {
    channel.setDisabled(true);
  }

  if (entries.length) {
    const entryMenu = new StringSelectMenuBuilder()
      .setCustomId("panel_twitch_entry")
      .setPlaceholder("Choisir une chaîne Twitch")
      .addOptions(
        entries.slice(0, 25).map((entry, index) => ({
          label: getTwitchEntryName(entry, index).slice(0, 100),
          value: String(index),
          default: index === selectedIndex
        }))
      );
    rows.push(new ActionRowBuilder().addComponents(enabled));
    rows.push(new ActionRowBuilder().addComponents(entryMenu));
    rows.push(new ActionRowBuilder().addComponents(channel));
  } else {
    rows.push(new ActionRowBuilder().addComponents(enabled));
    rows.push(new ActionRowBuilder().addComponents(channel));
  }

  const buttons = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("panel_twitch_add").setLabel("Ajouter").setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId("panel_twitch_login")
      .setLabel("Modifier chaîne")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!hasSelected),
    new ButtonBuilder()
      .setCustomId("panel_twitch_message")
      .setLabel("Message")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!hasSelected),
    new ButtonBuilder()
      .setCustomId("panel_twitch_remove")
      .setLabel("Supprimer")
      .setStyle(ButtonStyle.Danger)
      .setDisabled(!hasSelected)
  );

  rows.push(buttons);
  return rows;
}

async function safeSend(channel, payload) {
  if (!channel || !channel.isTextBased()) return null;
  try {
    return await channel.send(payload);
  } catch (error) {
    console.error(`Failed to send message: ${error.message}`);
    return null;
  }
}

async function sendLogEmbed(config, title, fields, color = 0x5865f2) {
  if (!config.logChannelId) return;
  const channel = client.channels.cache.get(config.logChannelId);
  if (!channel || !channel.isTextBased()) return;

  const embed = new EmbedBuilder().setTitle(title).setColor(color).setTimestamp();
  if (Array.isArray(fields)) {
    embed.addFields(fields);
  }

  await safeSend(channel, { embeds: [embed] });
}

function findTicketByUser(userId) {
  return ticketsStore.tickets.find((ticket) => ticket.userId === userId && ticket.active);
}

function findTicketByChannel(channelId) {
  return ticketsStore.tickets.find((ticket) => ticket.channelId === channelId && ticket.active);
}

async function createTicketChannel(guild, user, config, guildId) {
  const existing = findTicketByUser(user.id);
  if (existing) {
    const channel = guild.channels.cache.get(existing.channelId);
    return { ok: false, error: "Ticket déjà ouvert.", channel };
  }

  const supportRoleIds = getSupportRoleIds(config);
  const overwrites = [
    {
      id: guild.roles.everyone.id,
      deny: [PermissionsBitField.Flags.ViewChannel]
    },
    {
      id: user.id,
      allow: [
        PermissionsBitField.Flags.ViewChannel,
        PermissionsBitField.Flags.SendMessages,
        PermissionsBitField.Flags.ReadMessageHistory,
        PermissionsBitField.Flags.AttachFiles
      ]
    }
  ];

  for (const supportRoleId of supportRoleIds) {
    overwrites.push({
      id: supportRoleId,
      allow: [
        PermissionsBitField.Flags.ViewChannel,
        PermissionsBitField.Flags.SendMessages,
        PermissionsBitField.Flags.ReadMessageHistory,
        PermissionsBitField.Flags.ManageMessages
      ]
    });
  }

  overwrites.push({
    id: client.user.id,
    allow: [
      PermissionsBitField.Flags.ViewChannel,
      PermissionsBitField.Flags.SendMessages,
      PermissionsBitField.Flags.ManageChannels,
      PermissionsBitField.Flags.ManageMessages
    ]
  });

  const channelName = `ticket-${user.username}`.toLowerCase().replace(/[^a-z0-9-]/g, "-");

  const channel = await guild.channels.create({
    name: channelName.slice(0, 90),
    type: 0,
    parent: config.tickets?.categoryId || null,
    permissionOverwrites: overwrites
  });

  const ticketEntry = {
    id: `ticket_${guild.id}_${user.id}_${Date.now()}`,
    guildId: guild.id,
    userId: user.id,
    channelId: channel.id,
    createdAt: new Date().toISOString(),
    active: true
  };

  ticketsStore.tickets.push(ticketEntry);
  saveTickets(ticketsStore);

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("ticket_close")
      .setLabel("Fermer le ticket")
      .setStyle(ButtonStyle.Danger)
  );

  const contentLines = [];
  if (supportRoleIds.length) {
    contentLines.push(supportRoleIds.map((roleId) => `<@&${roleId}>`).join(" "));
  }
  contentLines.push(`Bonjour ${user}, un membre du staff va te répondre bientôt.`);

  const payload = {
    content: contentLines.join("\n"),
    components: [row]
  };

  if (supportRoleIds.length) {
    payload.allowedMentions = {
      roles: supportRoleIds,
      users: [user.id]
    };
  }

  await safeSend(channel, payload);

  pushLocalEvent({
    action: "ticket_created",
    guildId: guild.id,
    userId: user.id,
    channelId: channel.id
  });

  await sendLogEmbed(config, "Ticket ouvert", [
    { name: "Utilisateur", value: `<@${user.id}>`, inline: true },
    { name: "Salon", value: `<#${channel.id}>`, inline: true },
    { name: "Support", value: formatRoleMentions(supportRoleIds) }
  ]);

  return { ok: true, channel };
}

async function closeTicketChannel(channel, closedBy, config) {
  const ticket = findTicketByChannel(channel.id);
  if (!ticket) {
    return { ok: false, error: "Ticket introuvable." };
  }

  ticket.active = false;
  ticket.closedAt = new Date().toISOString();
  ticket.closedBy = closedBy?.id || "";
  saveTickets(ticketsStore);

  pushLocalEvent({ action: "ticket_closed", guildId: channel.guild.id, userId: ticket.userId, channelId: channel.id });

  await sendLogEmbed(
    config,
    "Ticket fermé",
    [
      { name: "Utilisateur", value: `<@${ticket.userId}>`, inline: true },
      { name: "Fermé par", value: closedBy ? `<@${closedBy.id}>` : "Inconnu", inline: true }
    ],
    0xf04747
  );

  await safeSend(channel, { content: "Ce ticket sera supprimé dans 5 secondes." });
  setTimeout(() => {
    channel.delete().catch(() => {});
  }, 5000);

  return { ok: true };
}

async function postRulesMessage(targetChannel, config, guildId) {
  if (!targetChannel || !targetChannel.isTextBased()) {
    return { ok: false, error: "Salon invalide." };
  }

  const preset = getRulesPreset(config);
  const message = await safeSend(targetChannel, buildRulesMessagePayloadFromPreset(preset));
  if (!message) return { ok: false, error: "Impossible d'envoyer le message." };

  config.rulesChannelId = targetChannel.id;
  config.rulesMessageId = message.id;
  saveConfig(config, guildId);

  pushLocalEvent({ action: "rules_posted", guildId, channelId: targetChannel.id, messageId: message.id });
  return { ok: true, messageId: message.id };
}

async function postTicketPanel(targetChannel, config, guildId) {
  if (!targetChannel || !targetChannel.isTextBased()) {
    return { ok: false, error: "Salon invalide." };
  }

  const embed = new EmbedBuilder()
    .setTitle(config.tickets?.title || "Tickets")
    .setDescription(config.tickets?.description || "Clique sur le bouton pour ouvrir un ticket.")
    .setColor(0x00b0f4);

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("ticket_open")
      .setLabel("Ouvrir un ticket")
      .setStyle(ButtonStyle.Primary)
  );

  const message = await safeSend(targetChannel, { embeds: [embed], components: [row] });
  if (!message) return { ok: false, error: "Impossible d'envoyer le panneau ticket." };

  config.tickets.panelChannelId = targetChannel.id;
  config.tickets.panelMessageId = message.id;
  saveConfig(config, guildId);

  pushLocalEvent({ action: "ticket_panel_posted", channelId: targetChannel.id, messageId: message.id });
  return { ok: true, messageId: message.id };
}

async function handleConfigCommand(message, args, config, guildId) {
  if (!hasPermission(message.member, PermissionsBitField.Flags.ManageGuild)) {
    await message.reply("Tu n'as pas la permission pour configurer le bot.");
    return;
  }

  const action = (args.shift() || "").toLowerCase();

  if (!action || action === "show") {
    const supportRoles = getSupportRoleIds(config);
    logRuntime("config", "Configuration displayed", {
      guildId,
      user: getUserLabel(message.author)
    });
    await message.reply(
      `Configuration actuelle:\n` +
        `\`prefix\`: ${config.prefix}\n` +
        `\`guildId\`: ${config.guildId || "auto"}\n` +
        `\`memberRoleId\`: ${config.memberRoleId || "non défini"}\n` +
        `\`rulesChannelId\`: ${config.rulesChannelId || "non défini"}\n` +
        `\`tickets.categoryId\`: ${config.tickets?.categoryId || "non défini"}\n` +
        `\`tickets.supportRoleIds\`: ${supportRoles.length ? supportRoles.join(", ") : "non défini"}\n` +
        `\`welcome.channelId\`: ${config.welcome?.channelId || "non défini"}\n` +
        `\`goodbye.channelId\`: ${config.goodbye?.channelId || "non défini"}\n` +
        `\`youtube.channels\`: ${(config.youtube?.channels || []).length}\n` +
        `\`twitch.channels\`: ${(config.twitch?.channels || []).length}`
    );
    return;
  }

  if (action === "reload") {
    reloadConfigAndRules();
    logRuntime("config", "Configuration reloaded", {
      guildId,
      user: getUserLabel(message.author)
    });
    await message.reply("Configuration rechargée depuis les fichiers JSON.");
    return;
  }

  if (action === "set") {
    const key = args.shift();
    const value = args.join(" ").trim();
    if (!key) {
      await message.reply("Usage: !config set <clé> <valeur>");
      return;
    }

    if (!value) {
      await message.reply("La valeur est vide.");
      return;
    }

    if (!setConfigValue(config, key, value)) {
      return;
    }

    saveConfig(config, guildId);
    setupPollingLoops();
    logRuntime("config", "Configuration updated", {
      guildId,
      user: getUserLabel(message.author),
      key,
      value
    });
    await message.reply(`Configuration mise à jour: ${key} = ${value}`);
    return;
  }

  if (action === "unset") {
    const key = args.shift();
    if (!key) {
      await message.reply("Usage: !config unset <clé>");
      return;
    }

    if (!setConfigValue(config, key, "")) {
      return;
    }

    saveConfig(config, guildId);
    setupPollingLoops();
    logRuntime("config", "Configuration cleared", {
      guildId,
      user: getUserLabel(message.author),
      key
    });
    await message.reply(`Configuration supprimée: ${key}`);
    return;
  }

  await message.reply("Commande config inconnue. Utilise: show, set, unset, reload.");
}

function setConfigValue(config, key, value) {
  const allowedKeys = [
    "guildId",
    "prefix",
    "logChannelId",
    "memberRoleId",
    "rulesChannelId",
    "rulesMessageId",
    "welcome.enabled",
    "welcome.channelId",
    "welcome.message",
    "goodbye.enabled",
    "goodbye.channelId",
    "goodbye.message",
    "tickets.enabled",
    "tickets.categoryId",
    "tickets.supportRoleIds",
    "tickets.supportRoleId",
    "tickets.logChannelId",
    "tickets.panelChannelId",
    "tickets.panelMessageId",
    "tickets.title",
    "tickets.description",
    "youtube.enabled",
    "youtube.message",
    "twitch.enabled",
    "twitch.message",
    "polling.youtubeMinutes",
    "polling.twitchMinutes"
  ];

  if (!allowedKeys.includes(key)) return false;

  const normalizedValue = value === "true" ? true : value === "false" ? false : value;
  const parts = key.split(".");
  let cursor = config;
  const finalKey = parts[parts.length - 1];

  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!cursor[parts[i]] || typeof cursor[parts[i]] !== "object") {
      cursor[parts[i]] = {};
    }
    cursor = cursor[parts[i]];
  }

  if (key === "tickets.supportRoleIds") {
    let ids = [];
    const raw = String(value || "").trim();

    if (raw.startsWith("[") && raw.endsWith("]")) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          ids = parsed.map((entry) => String(entry || "").trim()).filter(Boolean);
        }
      } catch {
        ids = [];
      }
    }

    if (!ids.length) {
      ids = raw.split(/[,\s]+/).map((entry) => entry.trim()).filter(Boolean);
    }

    cursor.supportRoleIds = [...new Set(ids)];
    delete cursor.supportRoleId;
    return true;
  }

  if (key === "tickets.supportRoleId") {
    cursor.supportRoleIds = normalizedValue ? [String(normalizedValue).trim()] : [];
    delete cursor.supportRoleId;
    return true;
  }

  cursor[finalKey] = normalizedValue;
  return true;
}

async function handleModerationCommand(message, command, args, config) {
  if (!message.guild || !message.member) return;

  if (command === "clear") {
    if (!hasPermission(message.member, PermissionsBitField.Flags.ManageMessages)) {
      await message.reply("Tu n'as pas la permission de supprimer des messages.");
      return;
    }

    const count = Number(args[0]);
    if (!Number.isInteger(count) || count <= 0 || count > 100) {
      await message.reply("Usage: !clear <1-100>");
      return;
    }

    const deleted = await message.channel.bulkDelete(count, true).catch(() => null);
    await message.reply(`Supprimé ${deleted?.size || 0} message(s).`).then((msg) => {
      setTimeout(() => msg.delete().catch(() => {}), 4000);
    });

    pushLocalEvent({ action: "clear", count, moderatorId: message.author.id, channelId: message.channel.id });
    await sendLogEmbed(
      config,
      "Messages supprimés",
      [
        { name: "Modérateur", value: `<@${message.author.id}>`, inline: true },
        { name: "Salon", value: `<#${message.channel.id}>`, inline: true },
        { name: "Nombre", value: String(count), inline: true }
      ],
      0xfaa61a
    );
    return;
  }

  if (["kick", "ban", "timeout", "untimeout", "warn"].includes(command)) {
    const target = message.mentions.members.first();
    if (!target) {
      await message.reply(`Usage: !${command} @user [durée] [raison]`);
      return;
    }

    if (target.id === message.author.id) {
      await message.reply("Tu ne peux pas te cibler toi-même.");
      return;
    }

    if (command === "kick") {
      if (!hasPermission(message.member, PermissionsBitField.Flags.KickMembers)) {
        await message.reply("Permission insuffisante pour kick.");
        return;
      }
      const reason = args.slice(1).join(" ").trim() || "Aucune raison.";
      await target.kick(reason).catch((error) => {
        message.reply(`Kick échoué: ${error.message}`);
      });
      await message.reply(`✅ ${target.user.tag} kick.`);
      pushLocalEvent({ action: "kick", targetId: target.id, moderatorId: message.author.id, reason });
      await sendLogEmbed(
        config,
        "Kick",
        [
          { name: "Utilisateur", value: `<@${target.id}>`, inline: true },
          { name: "Modérateur", value: `<@${message.author.id}>`, inline: true },
          { name: "Raison", value: reason }
        ],
        0xed4245
      );
      return;
    }

    if (command === "ban") {
      if (!hasPermission(message.member, PermissionsBitField.Flags.BanMembers)) {
        await message.reply("Permission insuffisante pour ban.");
        return;
      }
      const reason = args.slice(1).join(" ").trim() || "Aucune raison.";
      await target.ban({ reason }).catch((error) => {
        message.reply(`Ban échoué: ${error.message}`);
      });
      await message.reply(`✅ ${target.user.tag} ban.`);
      pushLocalEvent({ action: "ban", targetId: target.id, moderatorId: message.author.id, reason });
      await sendLogEmbed(
        config,
        "Ban",
        [
          { name: "Utilisateur", value: `<@${target.id}>`, inline: true },
          { name: "Modérateur", value: `<@${message.author.id}>`, inline: true },
          { name: "Raison", value: reason }
        ],
        0xed4245
      );
      return;
    }

    if (command === "warn") {
      if (!hasPermission(message.member, PermissionsBitField.Flags.ManageMessages)) {
        await message.reply("Permission insuffisante pour warn.");
        return;
      }
      const reason = args.slice(1).join(" ").trim() || "Aucune raison.";
      await message.reply(`⚠️ ${target} ${reason}`);
      pushLocalEvent({ action: "warn", targetId: target.id, moderatorId: message.author.id, reason });
      await sendLogEmbed(
        config,
        "Avertissement",
        [
          { name: "Utilisateur", value: `<@${target.id}>`, inline: true },
          { name: "Modérateur", value: `<@${message.author.id}>`, inline: true },
          { name: "Raison", value: reason }
        ],
        0xfaa61a
      );
      return;
    }

    if (command === "timeout") {
      if (!hasPermission(message.member, PermissionsBitField.Flags.ModerateMembers)) {
        await message.reply("Permission insuffisante pour timeout.");
        return;
      }

      const durationInput = args[1];
      const durationMs = parseDurationToMs(durationInput);
      if (!durationMs || durationMs < 5 * 1000) {
        await message.reply("Durée invalide. Exemple: 10m, 2h, 1d.");
        return;
      }

      const reason = args.slice(2).join(" ").trim() || "Aucune raison.";
      await target.timeout(durationMs, reason).catch((error) => {
        message.reply(`Timeout échoué: ${error.message}`);
      });
      await message.reply(`✅ ${target.user.tag} timeout ${formatDuration(durationMs)}.`);
      pushLocalEvent({ action: "timeout", targetId: target.id, moderatorId: message.author.id, reason });
      await sendLogEmbed(
        config,
        "Timeout",
        [
          { name: "Utilisateur", value: `<@${target.id}>`, inline: true },
          { name: "Modérateur", value: `<@${message.author.id}>`, inline: true },
          { name: "Durée", value: formatDuration(durationMs), inline: true },
          { name: "Raison", value: reason }
        ],
        0xfaa61a
      );
      return;
    }

    if (command === "untimeout") {
      if (!hasPermission(message.member, PermissionsBitField.Flags.ModerateMembers)) {
        await message.reply("Permission insuffisante pour untimeout.");
        return;
      }
      await target.timeout(null).catch((error) => {
        message.reply(`Un-timeout échoué: ${error.message}`);
      });
      await message.reply(`✅ ${target.user.tag} n'est plus en timeout.`);
      pushLocalEvent({ action: "untimeout", targetId: target.id, moderatorId: message.author.id });
      await sendLogEmbed(
        config,
        "Fin de timeout",
        [
          { name: "Utilisateur", value: `<@${target.id}>`, inline: true },
          { name: "Modérateur", value: `<@${message.author.id}>`, inline: true }
        ],
        0x57f287
      );
      return;
    }
  }
}

async function handleRulesCommand(message, args, config, guildId) {
  if (!hasPermission(message.member, PermissionsBitField.Flags.ManageGuild)) {
    await message.reply("Tu n'as pas la permission pour envoyer le règlement.");
    return;
  }

  const action = (args.shift() || "post").toLowerCase();

  if (action !== "post") {
    await message.reply("Usage: !rules post");
    return;
  }

  const channel = config.rulesChannelId
    ? message.guild.channels.cache.get(config.rulesChannelId)
    : message.channel;

  const result = await postRulesMessage(channel, config, guildId);
  if (!result.ok) {
    await message.reply(`Erreur: ${result.error}`);
    return;
  }

  const preset = getRulesPreset(config);
  const dmResult = await sendRulesEditorDm(message.author, guildId, preset.id);
  if (!dmResult.ok) {
    await message.reply("✅ Règlement envoyé. Impossible de t'envoyer le MP d'édition.");
    return;
  }

  await message.reply("✅ Règlement envoyé. Regarde tes MP pour le modifier.");
}

async function handleTicketCommand(message, args, config, guildId) {
  if (!hasPermission(message.member, PermissionsBitField.Flags.ManageGuild)) {
    await message.reply("Tu n'as pas la permission pour configurer les tickets.");
    return;
  }

  const action = (args.shift() || "panel").toLowerCase();
  if (action !== "panel") {
    await message.reply("Usage: !ticket panel");
    return;
  }

  const channel = config.tickets?.panelChannelId
    ? message.guild.channels.cache.get(config.tickets.panelChannelId)
    : message.channel;

  const result = await postTicketPanel(channel, config, guildId);
  if (!result.ok) {
    await message.reply(`Erreur: ${result.error}`);
    return;
  }

  await message.reply("✅ Panneau ticket envoyé.");
}

async function handlePanelCommand(message) {
  if (!hasPermission(message.member, PermissionsBitField.Flags.ManageGuild)) {
    await message.reply("Tu n'as pas la permission pour ouvrir le panneau.");
    return;
  }

  const section = "general";
  const config = getGuildConfig(message.guild.id);
  const sent = await message.channel.send({
    embeds: [buildPanelEmbed(section, config, { youtubeIndex: 0, twitchIndex: 0 })],
    components: buildPanelComponents(section, config, { youtubeIndex: 0, twitchIndex: 0 })
  });
  panelSelectionState.set(sent.id, { youtubeIndex: 0, twitchIndex: 0 });
  logRuntime("panel", "Configuration panel posted", {
    guildId: message.guild.id,
    channelId: message.channel.id,
    messageId: sent.id,
    user: getUserLabel(message.author)
  });
  await message.reply("✅ Panneau envoyé.");
}

async function handleLinkCommand(message, args, config, guildId) {
  if (!hasPermission(message.member, PermissionsBitField.Flags.ManageGuild)) {
    await message.reply("Tu n'as pas la permission pour lier YouTube/Twitch.");
    return;
  }

  const platform = (args.shift() || "").toLowerCase();
  if (!platform || !["youtube", "twitch"].includes(platform)) {
    await message.reply("Usage: !link youtube <channel_id> <salon_id> | !link twitch <login> <salon_id>");
    return;
  }

  const idOrLogin = args.shift();
  const channelId = args.shift();

  if (!idOrLogin || !channelId) {
    await message.reply("Usage: !link youtube <channel_id> <salon_id> | !link twitch <login> <salon_id>");
    return;
  }

  if (platform === "youtube") {
    const resolved = await resolveYouTubeChannelInfo(idOrLogin);
    if (!resolved) {
      await message.reply("❌ Channel ID YouTube invalide. Utilise l'ID UC... ou un lien/handle valide.");
      return;
    }
    config.youtube.enabled = true;
    if (!Array.isArray(config.youtube.channels)) config.youtube.channels = [];
    const existing = config.youtube.channels.find((entry) => entry.channelId === resolved.channelId);
    if (existing) {
      existing.announceChannelId = channelId;
      existing.channelName = resolved.channelName || existing.channelName || "";
    } else {
      config.youtube.channels.push({
        channelId: resolved.channelId,
        announceChannelId: channelId,
        message: config.youtube.message || defaultConfig.youtube.message,
        channelName: resolved.channelName || ""
      });
    }
    saveConfig(config, guildId);
    setupPollingLoops();
    logRuntime("youtube", "Channel linked", {
      guildId,
      user: getUserLabel(message.author),
      channelId: resolved.channelId,
      announceChannelId: channelId,
      channelName: resolved.channelName || ""
    });
    await message.reply("✅ YouTube lié.");
    return;
  }

  config.twitch.enabled = true;
  if (!Array.isArray(config.twitch.channels)) config.twitch.channels = [];
  const existing = config.twitch.channels.find(
    (entry) => entry.channelLogin?.toLowerCase() === idOrLogin.toLowerCase()
  );
  if (existing) {
    existing.announceChannelId = channelId;
  } else {
    config.twitch.channels.push({
      channelLogin: idOrLogin,
      announceChannelId: channelId,
      message: config.twitch.message || defaultConfig.twitch.message
    });
  }
  saveConfig(config, guildId);
  setupPollingLoops();
  logRuntime("twitch", "Channel linked", {
    guildId,
    user: getUserLabel(message.author),
    login: idOrLogin,
    announceChannelId: channelId
  });
  await message.reply("✅ Twitch lié.");
}

async function handleYoutubeCommand(message, args, config, guildId) {
  if (!hasPermission(message.member, PermissionsBitField.Flags.ManageGuild)) {
    await message.reply("Tu n'as pas la permission.");
    return;
  }

  const action = (args.shift() || "").toLowerCase();
  if (!action || action === "list") {
    const list = (config.youtube.channels || []).map((entry) => `- ${entry.channelId} -> <#${entry.announceChannelId}>`);
    await message.reply(list.length ? `Chaînes YouTube:\n${list.join("\n")}` : "Aucune chaîne configurée.");
    return;
  }

  if (action === "add") {
    const channelId = args.shift();
    const announceId = args.shift();
    if (!channelId || !announceId) {
      await message.reply("Usage: !youtube add <channel_id> <salon_id>");
      return;
    }
    const resolved = await resolveYouTubeChannelInfo(channelId);
    if (!resolved) {
      await message.reply("❌ Channel ID YouTube invalide. Utilise l'ID UC... ou un lien/handle valide.");
      return;
    }
    config.youtube.enabled = true;
    if (!Array.isArray(config.youtube.channels)) config.youtube.channels = [];
    const existing = config.youtube.channels.find((entry) => entry.channelId === resolved.channelId);
    if (existing) {
      existing.announceChannelId = announceId;
      existing.channelName = resolved.channelName || existing.channelName || "";
    } else {
      config.youtube.channels.push({
        channelId: resolved.channelId,
        announceChannelId: announceId,
        message: config.youtube.message || defaultConfig.youtube.message,
        channelName: resolved.channelName || ""
      });
    }
    saveConfig(config, guildId);
    setupPollingLoops();
    logRuntime("youtube", "Channel added", {
      guildId,
      user: getUserLabel(message.author),
      channelId: resolved.channelId,
      announceChannelId: announceId,
      channelName: resolved.channelName || ""
    });
    await message.reply("✅ Chaîne YouTube ajoutée.");
    return;
  }

  if (action === "remove") {
    const channelId = args.shift();
    if (!channelId) {
      await message.reply("Usage: !youtube remove <channel_id>");
      return;
    }
    config.youtube.channels = (config.youtube.channels || []).filter((entry) => entry.channelId !== channelId);
    saveConfig(config, guildId);
    logRuntime("youtube", "Channel removed", {
      guildId,
      user: getUserLabel(message.author),
      channelId
    });
    await message.reply("✅ Chaîne YouTube supprimée.");
    return;
  }

  await message.reply("Commande inconnue. Utilise: list, add, remove.");
}

async function handleTwitchCommand(message, args, config, guildId) {
  if (!hasPermission(message.member, PermissionsBitField.Flags.ManageGuild)) {
    await message.reply("Tu n'as pas la permission.");
    return;
  }

  const action = (args.shift() || "").toLowerCase();
  if (!action || action === "list") {
    const list = (config.twitch.channels || []).map(
      (entry) => `- ${entry.channelLogin} -> <#${entry.announceChannelId}>`
    );
    await message.reply(list.length ? `Chaînes Twitch:\n${list.join("\n")}` : "Aucune chaîne configurée.");
    return;
  }

  if (action === "add") {
    const login = args.shift();
    const announceId = args.shift();
    if (!login || !announceId) {
      await message.reply("Usage: !twitch add <login> <salon_id>");
      return;
    }
    config.twitch.enabled = true;
    if (!Array.isArray(config.twitch.channels)) config.twitch.channels = [];
    const existing = config.twitch.channels.find((entry) => entry.channelLogin?.toLowerCase() === login.toLowerCase());
    if (existing) {
      existing.announceChannelId = announceId;
      existing.displayName = existing.displayName || login;
    } else {
      config.twitch.channels.push({
        channelLogin: login,
        announceChannelId: announceId,
        message: config.twitch.message || defaultConfig.twitch.message,
        displayName: login
      });
    }
    saveConfig(config, guildId);
    setupPollingLoops();
    logRuntime("twitch", "Channel added", {
      guildId,
      user: getUserLabel(message.author),
      login,
      announceChannelId: announceId
    });
    await message.reply("✅ Chaîne Twitch ajoutée.");
    return;
  }

  if (action === "remove") {
    const login = args.shift();
    if (!login) {
      await message.reply("Usage: !twitch remove <login>");
      return;
    }
    config.twitch.channels = (config.twitch.channels || []).filter(
      (entry) => entry.channelLogin?.toLowerCase() !== login.toLowerCase()
    );
    saveConfig(config, guildId);
    logRuntime("twitch", "Channel removed", {
      guildId,
      user: getUserLabel(message.author),
      login
    });
    await message.reply("✅ Chaîne Twitch supprimée.");
    return;
  }

  await message.reply("Commande inconnue. Utilise: list, add, remove.");
}

async function handleRulesEditorDmComponent(interaction) {
  if (!interaction.isButton()) return false;

  const actionMap = [
    ["dm_rules_title|", "title"],
    ["dm_rules_description|", "description"],
    ["dm_rules_lines|", "lines"],
    ["dm_rules_footer|", "footer"],
    ["dm_rules_refresh|", "refresh"]
  ];

  const matched = actionMap.find(([prefix]) => interaction.customId.startsWith(prefix));
  if (!matched) return false;

  logInteraction(interaction);

  const [prefix, action] = matched;
  const sessionId = parseRulesEditorSessionId(interaction.customId, prefix);
  const session = sessionId ? rulesEditorSessions.get(sessionId) : null;

  if (!session) {
    await interaction.reply({ content: "Cette session d'édition a expiré ou n'existe plus." });
    return true;
  }

  if (session.userId !== interaction.user.id) {
    await interaction.reply({ content: "Cette session d'édition ne t'appartient pas." });
    return true;
  }

  const preset = getRulesPresetById(session.presetId);
  if (!preset) {
    await interaction.reply({ content: "Le preset du règlement est introuvable." });
    return true;
  }

  if (action === "refresh") {
    await interaction.deferUpdate();
    const sync = await refreshPostedRulesMessagesForPreset(session.presetId);
    await refreshRulesEditorDmSession(session);
    await interaction.followUp({
      content: `✅ Règlement actualisé. Messages mis à jour: ${sync.updated}. Échecs: ${sync.failed}.`
    });
    return true;
  }

  const modal = new ModalBuilder()
    .setCustomId(`dm_rules_modal_${action}|${session.sessionId}`)
    .setTitle("Modifier le règlement");

  if (action === "title") {
    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("rules_title")
          .setLabel("Titre")
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setValue(preset.title || "Règlement")
      )
    );
  }

  if (action === "description") {
    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("rules_description")
          .setLabel("Description")
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(false)
          .setValue(preset.description || "")
      )
    );
  }

  if (action === "lines") {
    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("rules_lines")
          .setLabel("Une règle par ligne")
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(true)
          .setValue(Array.isArray(preset.lines) ? preset.lines.join("\n") : "")
      )
    );
  }

  if (action === "footer") {
    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("rules_footer")
          .setLabel("Footer")
          .setStyle(TextInputStyle.Short)
          .setRequired(false)
          .setValue(preset.footer || "")
      )
    );
  }

  await interaction.showModal(modal);
  return true;
}

async function handleRulesEditorDmModal(interaction) {
  if (!interaction.isModalSubmit()) return false;

  const actionMap = [
    ["dm_rules_modal_title|", "title"],
    ["dm_rules_modal_description|", "description"],
    ["dm_rules_modal_lines|", "lines"],
    ["dm_rules_modal_footer|", "footer"]
  ];

  const matched = actionMap.find(([prefix]) => interaction.customId.startsWith(prefix));
  if (!matched) return false;

  logInteraction(interaction);

  const [prefix, action] = matched;
  const sessionId = parseRulesEditorSessionId(interaction.customId, prefix);
  const session = sessionId ? rulesEditorSessions.get(sessionId) : null;

  if (!session) {
    await interaction.reply({ content: "Cette session d'édition a expiré ou n'existe plus." });
    return true;
  }

  if (session.userId !== interaction.user.id) {
    await interaction.reply({ content: "Cette session d'édition ne t'appartient pas." });
    return true;
  }

  await interaction.deferReply();

  const updatedPreset = updateRulesPreset(session.presetId, (preset) => {
    if (action === "title") {
      preset.title = interaction.fields.getTextInputValue("rules_title").trim() || "Règlement";
      return;
    }

    if (action === "description") {
      preset.description = interaction.fields.getTextInputValue("rules_description").trim();
      return;
    }

    if (action === "lines") {
      const lines = interaction.fields
        .getTextInputValue("rules_lines")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

      preset.lines = lines.length ? lines : ["Règlement à compléter."];
      return;
    }

    if (action === "footer") {
      preset.footer = interaction.fields.getTextInputValue("rules_footer").trim();
    }
  });

  if (!updatedPreset) {
    await interaction.editReply("Le preset du règlement est introuvable.");
    return true;
  }

  const sync = await refreshPostedRulesMessagesForPreset(session.presetId);
  await refreshRulesEditorDmSession(session);

  logRuntime("rules", "Rules preset updated via DM", {
    guildId: session.guildId,
    user: getUserLabel(interaction.user),
    presetId: session.presetId,
    field: action,
    updatedMessages: sync.updated,
    failedMessages: sync.failed
  });

  pushLocalEvent({
    action: "rules_updated",
    guildId: session.guildId,
    userId: interaction.user.id,
    source: `dm:${action}`
  });

  await interaction.editReply(
    `✅ Règlement mis à jour. Messages mis à jour: ${sync.updated}. Échecs: ${sync.failed}.`
  );
  return true;
}

client.once("clientReady", () => {
  logRuntime("startup", "Discord client ready", {
    bot: client.user.tag,
    guildCount: client.guilds.cache.size
  });


  client.user.setActivity("👁️ Communauté NelixMC", { type: ActivityType.Watching });

  setupPollingLoops();
});

client.on("error", (error) => {
  console.error(`Discord client error: ${error.message}`);
});

process.on("unhandledRejection", (error) => {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  console.error(`Unhandled rejection: ${message}`);
});

client.on("guildMemberAdd", async (member) => {
  const guildId = member.guild.id;
  const config = getEffectiveConfig(guildId);
  if (!config.welcome?.enabled || !config.welcome.channelId) return;

  const channel = member.guild.channels.cache.get(config.welcome.channelId);
  const message = formatTemplate(config.welcome.message, {
    user: `<@${member.id}>`,
    server: member.guild.name,
    memberCount: member.guild.memberCount
  });

  await safeSend(channel, { content: message });
  pushLocalEvent({ action: "welcome", userId: member.id, channelId: config.welcome.channelId });
});

client.on("guildMemberRemove", async (member) => {
  const guildId = member.guild.id;
  const config = getEffectiveConfig(guildId);
  if (!config.goodbye?.enabled || !config.goodbye.channelId) return;

  const channel = member.guild.channels.cache.get(config.goodbye.channelId);
  const message = formatTemplate(config.goodbye.message, {
    user: member.user.tag,
    server: member.guild.name,
    memberCount: member.guild.memberCount
  });

  await safeSend(channel, { content: message });
  pushLocalEvent({ action: "goodbye", userId: member.id, channelId: config.goodbye.channelId });
});

client.on("messageCreate", async (message) => {
  if (!message.guild || !message.content || message.author.bot) return;
  const guildId = message.guild.id;
  const config = getGuildConfig(guildId);

  const prefix = config.prefix || "!";
  if (!message.content.startsWith(prefix)) return;

  const raw = message.content.slice(prefix.length).trim();
  if (!raw) return;

  const parts = raw.split(/\s+/);
  const command = parts.shift().toLowerCase();
  logDiscordCommand(message, command);

  if (command === "config") {
    await handleConfigCommand(message, parts, config, guildId);
    return;
  }

  if (command === "rules") {
    await handleRulesCommand(message, parts, config, guildId);
    return;
  }

  if (command === "ticket" || command === "tickets") {
    await handleTicketCommand(message, parts, config, guildId);
    return;
  }

  if (command === "link") {
    await handleLinkCommand(message, parts, config, guildId);
    return;
  }

  if (command === "youtube") {
    await handleYoutubeCommand(message, parts, config, guildId);
    return;
  }

  if (command === "twitch") {
    await handleTwitchCommand(message, parts, config, guildId);
    return;
  }

  if (command === "panel") {
    await handlePanelCommand(message);
    return;
  }

  if (["clear", "kick", "ban", "timeout", "untimeout", "warn"].includes(command)) {
    await handleModerationCommand(message, command, parts, config);
  }
});

client.on("interactionCreate", async (interaction) => {
  if (!interaction.guild) {
    const handled = await handleRulesEditorDmComponent(interaction);
    if (handled) return;
    return;
  }
  if (
    interaction.isButton() ||
    interaction.isStringSelectMenu() ||
    interaction.isChannelSelectMenu() ||
    interaction.isRoleSelectMenu()
  ) {
    logInteraction(interaction);
  }
  const guildId = interaction.guild.id;
  const config = getGuildConfig(guildId);
  const panelState = interaction.message ? getPanelState(interaction.message.id) : { youtubeIndex: 0, twitchIndex: 0 };

  if (interaction.isStringSelectMenu()) {
    if (interaction.customId === "panel_section") {
      const section = interaction.values[0] || "general";
      await interaction.update({
        embeds: [buildPanelEmbed(section, config, panelState)],
        components: buildPanelComponents(section, config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_welcome_enabled") {
      config.welcome.enabled = interaction.values[0] === "on";
      saveConfig(config, guildId);
      setupPollingLoops();
      await interaction.update({
        embeds: [buildPanelEmbed("welcome", config, panelState)],
        components: buildPanelComponents("welcome", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_goodbye_enabled") {
      config.goodbye.enabled = interaction.values[0] === "on";
      saveConfig(config, guildId);
      setupPollingLoops();
      await interaction.update({
        embeds: [buildPanelEmbed("goodbye", config, panelState)],
        components: buildPanelComponents("goodbye", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_tickets_enabled") {
      config.tickets.enabled = interaction.values[0] === "on";
      saveConfig(config, guildId);
      setupPollingLoops();
      await interaction.update({
        embeds: [buildPanelEmbed("tickets", config, panelState)],
        components: buildPanelComponents("tickets", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_youtube_enabled") {
      config.youtube.enabled = interaction.values[0] === "on";
      saveConfig(config, guildId);
      setupPollingLoops();
      await interaction.update({
        embeds: [buildPanelEmbed("youtube", config, panelState)],
        components: buildPanelComponents("youtube", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_twitch_enabled") {
      config.twitch.enabled = interaction.values[0] === "on";
      saveConfig(config, guildId);
      setupPollingLoops();
      await interaction.update({
        embeds: [buildPanelEmbed("twitch", config, panelState)],
        components: buildPanelComponents("twitch", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_rules_preset") {
      const selected = interaction.values[0];
      if (selected) {
        config.rulesPresetId = selected;
        saveConfig(config, guildId);
      }
      await interaction.update({
        embeds: [buildPanelEmbed("rules", config, panelState)],
        components: buildPanelComponents("rules", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_youtube_entry") {
      panelState.youtubeIndex = Number(interaction.values[0] || 0);
      await interaction.update({
        embeds: [buildPanelEmbed("youtube", config, panelState)],
        components: buildPanelComponents("youtube", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_twitch_entry") {
      panelState.twitchIndex = Number(interaction.values[0] || 0);
      await interaction.update({
        embeds: [buildPanelEmbed("twitch", config, panelState)],
        components: buildPanelComponents("twitch", config, panelState)
      });
      return;
    }
  }

  if (interaction.isChannelSelectMenu()) {
    const selected = interaction.values[0];
    if (!selected) return;

    if (interaction.customId === "panel_log_channel") {
      config.logChannelId = selected;
      saveConfig(config, guildId);
      await interaction.update({
        embeds: [buildPanelEmbed("general", config, panelState)],
        components: buildPanelComponents("general", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_welcome_channel") {
      config.welcome.channelId = selected;
      saveConfig(config, guildId);
      await interaction.update({
        embeds: [buildPanelEmbed("welcome", config, panelState)],
        components: buildPanelComponents("welcome", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_goodbye_channel") {
      config.goodbye.channelId = selected;
      saveConfig(config, guildId);
      await interaction.update({
        embeds: [buildPanelEmbed("goodbye", config, panelState)],
        components: buildPanelComponents("goodbye", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_rules_channel") {
      config.rulesChannelId = selected;
      saveConfig(config, guildId);
      await interaction.update({
        embeds: [buildPanelEmbed("rules", config, panelState)],
        components: buildPanelComponents("rules", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_tickets_category") {
      config.tickets.categoryId = selected;
      saveConfig(config, guildId);
      await interaction.update({
        embeds: [buildPanelEmbed("tickets", config, panelState)],
        components: buildPanelComponents("tickets", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_tickets_panel_channel") {
      config.tickets.panelChannelId = selected;
      saveConfig(config, guildId);
      await interaction.update({
        embeds: [buildPanelEmbed("tickets_panel", config, panelState)],
        components: buildPanelComponents("tickets_panel", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_youtube_announce_channel") {
      if (!Array.isArray(config.youtube.channels)) config.youtube.channels = [];
      const selectedIndex = getSelectedIndex(config, panelState, "youtube");
      if (!config.youtube.channels[selectedIndex]) {
        config.youtube.channels[selectedIndex] = {
          channelId: "",
          announceChannelId: "",
          message: config.youtube.message || defaultConfig.youtube.message,
          channelName: ""
        };
      }
      config.youtube.channels[selectedIndex].announceChannelId = selected;
      saveConfig(config, guildId);
      await interaction.update({
        embeds: [buildPanelEmbed("youtube", config, panelState)],
        components: buildPanelComponents("youtube", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_twitch_announce_channel") {
      if (!Array.isArray(config.twitch.channels)) config.twitch.channels = [];
      const selectedIndex = getSelectedIndex(config, panelState, "twitch");
      if (!config.twitch.channels[selectedIndex]) {
        config.twitch.channels[selectedIndex] = {
          channelLogin: "",
          announceChannelId: "",
          message: config.twitch.message || defaultConfig.twitch.message,
          displayName: ""
        };
      }
      config.twitch.channels[selectedIndex].announceChannelId = selected;
      saveConfig(config, guildId);
      await interaction.update({
        embeds: [buildPanelEmbed("twitch", config, panelState)],
        components: buildPanelComponents("twitch", config, panelState)
      });
      return;
    }
  }

  if (interaction.isRoleSelectMenu()) {
    const selectedValues = interaction.values;
    if (!selectedValues.length) return;

    if (interaction.customId === "panel_member_role") {
      config.memberRoleId = selectedValues[0];
      saveConfig(config, guildId);
      await interaction.update({
        embeds: [buildPanelEmbed("rules", config, panelState)],
        components: buildPanelComponents("rules", config, panelState)
      });
      return;
    }

    if (interaction.customId === "panel_tickets_support_role") {
      config.tickets.supportRoleIds = [...new Set(selectedValues)];
      delete config.tickets.supportRoleId;
      saveConfig(config, guildId);
      await interaction.update({
        embeds: [buildPanelEmbed("tickets", config, panelState)],
        components: buildPanelComponents("tickets", config, panelState)
      });
      return;
    }
  }

  if (!interaction.isButton()) return;

  if (interaction.customId === "panel_youtube_add") {
    const modal = new ModalBuilder().setCustomId("panel_modal_youtube_add").setTitle("Ajouter une chaîne YouTube");
    const input = new TextInputBuilder()
      .setCustomId("youtube_channel_id")
      .setLabel("Lien, handle ou Channel ID")
      .setStyle(TextInputStyle.Short)
      .setRequired(true);
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  if (interaction.customId === "panel_youtube_remove") {
    const entries = Array.isArray(config.youtube?.channels) ? config.youtube.channels : [];
    if (!entries.length) {
      await interaction.reply({ content: "Aucune chaîne YouTube à supprimer.", flags: MessageFlags.Ephemeral });
      return;
    }

    const selectedIndex = getSelectedIndex(config, panelState, "youtube");
    entries.splice(selectedIndex, 1);
    panelState.youtubeIndex = Math.max(0, selectedIndex - 1);
    saveConfig(config, guildId);
    await interaction.update({
      embeds: [buildPanelEmbed("youtube", config, panelState)],
      components: buildPanelComponents("youtube", config, panelState)
    });
    return;
  }

  if (interaction.customId === "panel_twitch_add") {
    const modal = new ModalBuilder().setCustomId("panel_modal_twitch_add").setTitle("Ajouter une chaîne Twitch");
    const input = new TextInputBuilder()
      .setCustomId("twitch_login")
      .setLabel("Login Twitch")
      .setStyle(TextInputStyle.Short)
      .setRequired(true);
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  if (interaction.customId === "panel_twitch_remove") {
    const entries = Array.isArray(config.twitch?.channels) ? config.twitch.channels : [];
    if (!entries.length) {
      await interaction.reply({ content: "Aucune chaîne Twitch à supprimer.", flags: MessageFlags.Ephemeral });
      return;
    }

    const selectedIndex = getSelectedIndex(config, panelState, "twitch");
    entries.splice(selectedIndex, 1);
    panelState.twitchIndex = Math.max(0, selectedIndex - 1);
    saveConfig(config, guildId);
    await interaction.update({
      embeds: [buildPanelEmbed("twitch", config, panelState)],
      components: buildPanelComponents("twitch", config, panelState)
    });
    return;
  }

  if (interaction.customId === "panel_post_rules") {
    const channel = config.rulesChannelId
      ? interaction.guild.channels.cache.get(config.rulesChannelId)
      : interaction.channel;
    const result = await postRulesMessage(channel, config, guildId);
    if (!result.ok) {
      await interaction.reply({ content: result.error || "Impossible d'envoyer.", flags: MessageFlags.Ephemeral });
      return;
    }
    const preset = getRulesPreset(config);
    const dmResult = await sendRulesEditorDm(interaction.user, guildId, preset.id);
    const content = dmResult.ok
      ? "✅ Règlement envoyé. Regarde tes MP pour le modifier."
      : "✅ Règlement envoyé. Impossible de t'envoyer le MP d'édition.";
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    return;
  }

  if (interaction.customId === "panel_post_ticket_panel") {
    const channel = config.tickets?.panelChannelId
      ? interaction.guild.channels.cache.get(config.tickets.panelChannelId)
      : interaction.channel;
    const result = await postTicketPanel(channel, config, guildId);
    if (!result.ok) {
      await interaction.reply({ content: result.error || "Impossible d'envoyer.", flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.reply({ content: "✅ Panneau ticket envoyé.", flags: MessageFlags.Ephemeral });
    return;
  }

  if (interaction.customId === "panel_tickets_clear_support_roles") {
    config.tickets.supportRoleIds = [];
    delete config.tickets.supportRoleId;
    saveConfig(config, guildId);
    await interaction.update({
      embeds: [buildPanelEmbed("tickets", config, panelState)],
      components: buildPanelComponents("tickets", config, panelState)
    });
    return;
  }

  if (interaction.customId === "panel_set_prefix") {
    const modal = new ModalBuilder().setCustomId("panel_modal_prefix").setTitle("Changer le prefix");
    const input = new TextInputBuilder()
      .setCustomId("prefix_value")
      .setLabel("Nouveau prefix")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setValue(config.prefix || "!");
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  if (interaction.customId === "panel_set_welcome_message") {
    const modal = new ModalBuilder().setCustomId("panel_modal_welcome_message").setTitle("Message d'arrivée");
    const input = new TextInputBuilder()
      .setCustomId("welcome_message")
      .setLabel("Message")
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true)
      .setValue(config.welcome?.message || "");
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  if (interaction.customId === "panel_set_goodbye_message") {
    const modal = new ModalBuilder().setCustomId("panel_modal_goodbye_message").setTitle("Message de départ");
    const input = new TextInputBuilder()
      .setCustomId("goodbye_message")
      .setLabel("Message")
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true)
      .setValue(config.goodbye?.message || "");
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  if (interaction.customId === "panel_tickets_title") {
    const modal = new ModalBuilder().setCustomId("panel_modal_tickets_title").setTitle("Titre du panneau tickets");
    const input = new TextInputBuilder()
      .setCustomId("tickets_title")
      .setLabel("Titre")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setValue(config.tickets?.title || "Support");
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  if (interaction.customId === "panel_tickets_description") {
    const modal = new ModalBuilder()
      .setCustomId("panel_modal_tickets_description")
      .setTitle("Description du panneau tickets");
    const input = new TextInputBuilder()
      .setCustomId("tickets_description")
      .setLabel("Description")
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true)
      .setValue(config.tickets?.description || "");
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  if (interaction.customId === "panel_youtube_channel") {
    const selectedEntry = getSelectedEntry(config, panelState, "youtube");
    const selectedIndex = getSelectedIndex(config, panelState, "youtube");
    const modal = new ModalBuilder()
      .setCustomId(`panel_modal_youtube_channel_${selectedIndex}`)
      .setTitle("Modifier une chaîne YouTube");
    const input = new TextInputBuilder()
      .setCustomId("youtube_channel_id")
      .setLabel("Lien, handle ou ID")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setValue(selectedEntry?.channelId || "");
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  if (interaction.customId === "panel_youtube_message") {
    const selectedEntry = getSelectedEntry(config, panelState, "youtube");
    const selectedIndex = getSelectedIndex(config, panelState, "youtube");
    const modal = new ModalBuilder()
      .setCustomId(`panel_modal_youtube_message_${selectedIndex}`)
      .setTitle("Message YouTube");
    const input = new TextInputBuilder()
      .setCustomId("youtube_message")
      .setLabel("Message")
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true)
      .setValue(selectedEntry?.message || config.youtube?.message || "");
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  if (interaction.customId === "panel_twitch_login") {
    const selectedEntry = getSelectedEntry(config, panelState, "twitch");
    const selectedIndex = getSelectedIndex(config, panelState, "twitch");
    const modal = new ModalBuilder()
      .setCustomId(`panel_modal_twitch_login_${selectedIndex}`)
      .setTitle("Modifier une chaîne Twitch");
    const input = new TextInputBuilder()
      .setCustomId("twitch_login")
      .setLabel("Login")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setValue(selectedEntry?.channelLogin || "");
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  if (interaction.customId === "panel_twitch_message") {
    const selectedEntry = getSelectedEntry(config, panelState, "twitch");
    const selectedIndex = getSelectedIndex(config, panelState, "twitch");
    const modal = new ModalBuilder()
      .setCustomId(`panel_modal_twitch_message_${selectedIndex}`)
      .setTitle("Message Twitch");
    const input = new TextInputBuilder()
      .setCustomId("twitch_message")
      .setLabel("Message")
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true)
      .setValue(selectedEntry?.message || config.twitch?.message || "");
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  if (interaction.customId === "rules_accept") {
    if (!config.memberRoleId) {
      await interaction.reply({ content: "Rôle membre non configuré.", flags: MessageFlags.Ephemeral });
      return;
    }

    const role = interaction.guild.roles.cache.get(config.memberRoleId);
    if (!role) {
      await interaction.reply({ content: "Rôle membre introuvable.", flags: MessageFlags.Ephemeral });
      return;
    }

    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member) {
      await interaction.reply({ content: "Impossible de trouver le membre.", flags: MessageFlags.Ephemeral });
      return;
    }

    if (member.roles.cache.has(role.id)) {
      await interaction.reply({ content: "Tu as déjà le rôle Membre.", flags: MessageFlags.Ephemeral });
      return;
    }

    await member.roles.add(role).catch((error) => {
      console.error(`Failed to add role: ${error.message}`);
    });

    await interaction.reply({ content: "✅ Rôle Membre ajouté.", flags: MessageFlags.Ephemeral });
    pushLocalEvent({ action: "rules_accept", guildId, userId: member.id });
    return;
  }

  if (interaction.customId === "ticket_open") {
    if (!config.tickets?.enabled) {
      await interaction.reply({ content: "Le système de tickets est désactivé.", flags: MessageFlags.Ephemeral });
      return;
    }

    const result = await createTicketChannel(interaction.guild, interaction.user, config, guildId);
    if (!result.ok) {
      await interaction.reply({
        content: result.error || "Impossible d'ouvrir le ticket.",
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    await interaction.reply({ content: `Ticket ouvert: ${result.channel}`, flags: MessageFlags.Ephemeral });
    return;
  }

  if (interaction.customId === "ticket_close") {
    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member) return;

    const isSupport = getSupportRoleIds(config).some((roleId) => member.roles.cache.has(roleId));

    if (!isSupport && !hasPermission(member, PermissionsBitField.Flags.ManageGuild)) {
      await interaction.reply({
        content: "Tu n'as pas la permission de fermer ce ticket.",
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const result = await closeTicketChannel(interaction.channel, interaction.user, config);
    if (!result.ok) {
      await interaction.reply({ content: result.error || "Impossible de fermer.", flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.reply({ content: "Ticket fermé.", flags: MessageFlags.Ephemeral });
  }
});

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isModalSubmit()) return;
  if (!interaction.guild) {
    const handled = await handleRulesEditorDmModal(interaction);
    if (handled) return;
    return;
  }
  logInteraction(interaction);
  const guildId = interaction.guild.id;
  const config = getGuildConfig(guildId);
  const panelState = interaction.message ? getPanelState(interaction.message.id) : null;

  if (interaction.customId === "panel_modal_prefix") {
    const value = interaction.fields.getTextInputValue("prefix_value").trim() || "!";
    config.prefix = value;
    saveConfig(config, guildId);
    await interaction.reply({ content: "✅ Prefix mis à jour.", flags: MessageFlags.Ephemeral });
    return;
  }

  if (interaction.customId === "panel_modal_welcome_message") {
    config.welcome.message = interaction.fields.getTextInputValue("welcome_message").trim();
    saveConfig(config, guildId);
    await interaction.reply({ content: "✅ Message d'arrivée mis à jour.", flags: MessageFlags.Ephemeral });
    return;
  }

  if (interaction.customId === "panel_modal_goodbye_message") {
    config.goodbye.message = interaction.fields.getTextInputValue("goodbye_message").trim();
    saveConfig(config, guildId);
    await interaction.reply({ content: "✅ Message de départ mis à jour.", flags: MessageFlags.Ephemeral });
    return;
  }

  if (interaction.customId === "panel_modal_tickets_title") {
    config.tickets.title = interaction.fields.getTextInputValue("tickets_title").trim() || "Support";
    saveConfig(config, guildId);
    await interaction.reply({ content: "✅ Titre mis à jour.", flags: MessageFlags.Ephemeral });
    return;
  }

  if (interaction.customId === "panel_modal_tickets_description") {
    config.tickets.description = interaction.fields.getTextInputValue("tickets_description").trim();
    saveConfig(config, guildId);
    await interaction.reply({ content: "✅ Description mise à jour.", flags: MessageFlags.Ephemeral });
    return;
  }

  if (interaction.customId === "panel_modal_youtube_add") {
    const raw = interaction.fields.getTextInputValue("youtube_channel_id").trim();
    const resolved = await resolveYouTubeChannelInfo(raw);
    if (!resolved) {
      await interaction.reply({
        content: "❌ Channel ID YouTube invalide. Utilise l'ID UC... ou un lien/handle valide.",
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    if (!Array.isArray(config.youtube.channels)) config.youtube.channels = [];
    const existing = config.youtube.channels.find((entry) => entry.channelId === resolved.channelId);
    if (!existing) {
      config.youtube.channels.push({
        channelId: resolved.channelId,
        announceChannelId: "",
        message: config.youtube.message || defaultConfig.youtube.message,
        channelName: resolved.channelName || ""
      });
      saveConfig(config, guildId);
      setupPollingLoops();
      if (panelState) {
        panelState.youtubeIndex = Math.max(0, config.youtube.channels.length - 1);
      }
    }

    await refreshPanelMessage(interaction, "youtube", config, panelState);
    await interaction.reply({ content: "✅ Chaîne YouTube ajoutée.", flags: MessageFlags.Ephemeral });
    return;
  }

  const youtubeChannelIndex = parseIndexedCustomId(interaction.customId, "panel_modal_youtube_channel_");
  if (youtubeChannelIndex !== null) {
    const raw = interaction.fields.getTextInputValue("youtube_channel_id").trim();
    const resolved = await resolveYouTubeChannelInfo(raw);
    if (!resolved) {
      await interaction.reply({
        content: "❌ Channel ID YouTube invalide. Utilise l'ID UC... ou un lien/handle valide.",
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    if (!Array.isArray(config.youtube.channels)) config.youtube.channels = [];
    if (!config.youtube.channels[youtubeChannelIndex]) {
      await interaction.reply({ content: "Chaîne YouTube introuvable.", flags: MessageFlags.Ephemeral });
      return;
    }

    config.youtube.channels[youtubeChannelIndex].channelId = resolved.channelId;
    config.youtube.channels[youtubeChannelIndex].channelName =
      resolved.channelName || config.youtube.channels[youtubeChannelIndex].channelName || "";
    saveConfig(config, guildId);
    setupPollingLoops();
    await refreshPanelMessage(interaction, "youtube", config, panelState);
    await interaction.reply({ content: "✅ Chaîne YouTube mise à jour.", flags: MessageFlags.Ephemeral });
    return;
  }

  const youtubeMessageIndex = parseIndexedCustomId(interaction.customId, "panel_modal_youtube_message_");
  if (youtubeMessageIndex !== null) {
    if (!Array.isArray(config.youtube.channels)) config.youtube.channels = [];
    if (!config.youtube.channels[youtubeMessageIndex]) {
      await interaction.reply({ content: "Chaîne YouTube introuvable.", flags: MessageFlags.Ephemeral });
      return;
    }

    config.youtube.channels[youtubeMessageIndex].message = interaction.fields.getTextInputValue("youtube_message").trim();
    saveConfig(config, guildId);
    await refreshPanelMessage(interaction, "youtube", config, panelState);
    await interaction.reply({ content: "✅ Message YouTube mis à jour.", flags: MessageFlags.Ephemeral });
    return;
  }

  if (interaction.customId === "panel_modal_twitch_add") {
    const login = interaction.fields.getTextInputValue("twitch_login").trim();
    if (!Array.isArray(config.twitch.channels)) config.twitch.channels = [];
    const existing = config.twitch.channels.find((entry) => entry.channelLogin?.toLowerCase() === login.toLowerCase());
    if (!existing) {
      config.twitch.channels.push({
        channelLogin: login,
        announceChannelId: "",
        message: config.twitch.message || defaultConfig.twitch.message,
        displayName: login
      });
      saveConfig(config, guildId);
      setupPollingLoops();
      if (panelState) {
        panelState.twitchIndex = Math.max(0, config.twitch.channels.length - 1);
      }
    }

    await refreshPanelMessage(interaction, "twitch", config, panelState);
    await interaction.reply({ content: "✅ Chaîne Twitch ajoutée.", flags: MessageFlags.Ephemeral });
    return;
  }

  const twitchLoginIndex = parseIndexedCustomId(interaction.customId, "panel_modal_twitch_login_");
  if (twitchLoginIndex !== null) {
    const login = interaction.fields.getTextInputValue("twitch_login").trim();
    if (!Array.isArray(config.twitch.channels)) config.twitch.channels = [];
    if (!config.twitch.channels[twitchLoginIndex]) {
      await interaction.reply({ content: "Chaîne Twitch introuvable.", flags: MessageFlags.Ephemeral });
      return;
    }

    config.twitch.channels[twitchLoginIndex].channelLogin = login;
    config.twitch.channels[twitchLoginIndex].displayName = login;
    saveConfig(config, guildId);
    setupPollingLoops();
    await refreshPanelMessage(interaction, "twitch", config, panelState);
    await interaction.reply({ content: "✅ Chaîne Twitch mise à jour.", flags: MessageFlags.Ephemeral });
    return;
  }

  const twitchMessageIndex = parseIndexedCustomId(interaction.customId, "panel_modal_twitch_message_");
  if (twitchMessageIndex !== null) {
    if (!Array.isArray(config.twitch.channels)) config.twitch.channels = [];
    if (!config.twitch.channels[twitchMessageIndex]) {
      await interaction.reply({ content: "Chaîne Twitch introuvable.", flags: MessageFlags.Ephemeral });
      return;
    }

    config.twitch.channels[twitchMessageIndex].message = interaction.fields.getTextInputValue("twitch_message").trim();
    saveConfig(config, guildId);
    await refreshPanelMessage(interaction, "twitch", config, panelState);
    await interaction.reply({ content: "✅ Message Twitch mis à jour.", flags: MessageFlags.Ephemeral });
  }
});

function setupCliControlChannel() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
    terminal: false
  });

  rl.on("line", async (line) => {
    const command = String(line || "").trim().toLowerCase();
    if (!command) return;
    if (!["status", "events"].includes(command)) {
      logRuntime("control", "Control command received", { command });
    }
    const defaultGuild = getGuildForConfig();
    const guildId = defaultGuild?.id || null;
    const config = getEffectiveConfig(guildId);

    if (command === "status") {
      sendControlMessage({ type: "command_result", command, ok: true, status: getStatus() });
      return;
    }

    if (command === "reload") {
      reloadConfigAndRules();
      sendControlMessage({ type: "command_result", command, ok: true });
      return;
    }

    if (command === "config") {
      sendControlMessage({ type: "command_result", command, ok: true, config });
      return;
    }

    if (command === "rules") {
      sendControlMessage({ type: "command_result", command, ok: true, rules });
      return;
    }

    if (command === "events") {
      sendControlMessage({ type: "command_result", command, ok: true, events: localEvents });
      return;
    }

    if (command === "post_rules") {
      if (!defaultGuild) {
        sendControlMessage({ type: "command_result", command, ok: false, error: "Guild introuvable." });
        return;
      }
      const channel = config.rulesChannelId
        ? defaultGuild.channels.cache.get(config.rulesChannelId)
        : defaultGuild.systemChannel;
      const result = await postRulesMessage(channel, config, guildId);
      sendControlMessage({ type: "command_result", command, ok: result.ok, error: result.error });
      return;
    }

    if (command === "post_ticket_panel") {
      if (!defaultGuild) {
        sendControlMessage({ type: "command_result", command, ok: false, error: "Guild introuvable." });
        return;
      }
      const channel = config.tickets?.panelChannelId
        ? defaultGuild.channels.cache.get(config.tickets.panelChannelId)
        : defaultGuild.systemChannel;
      const result = await postTicketPanel(channel, config, guildId);
      sendControlMessage({ type: "command_result", command, ok: result.ok, error: result.error });
      return;
    }

    if (["shutdown", "stop", "exit"].includes(command)) {
      sendControlMessage({ type: "command_result", command, ok: true });
      setTimeout(() => process.exit(0), 50);
      return;
    }

    sendControlMessage({ type: "command_result", command, ok: false, error: "Commande inconnue." });
  });
}

async function getFetch() {
  if (typeof fetch !== "undefined") return fetch;
  const mod = await import("node-fetch");
  return mod.default;
}

function isYouTubeChannelId(value) {
  return typeof value === "string" && value.startsWith("UC") && value.length >= 20;
}

function extractChannelIdFromUrl(url) {
  if (!url) return null;
  const match = String(url).match(/youtube\.com\/channel\/(UC[\w-]+)/i);
  return match ? match[1] : null;
}

async function resolveYouTubeChannelInfo(rawInput) {
  const input = String(rawInput || "").trim();
  if (!input) return null;

  if (isYouTubeChannelId(input)) {
    return {
      channelId: input,
      channelName: ""
    };
  }

  const direct = extractChannelIdFromUrl(input);
  if (direct) {
    return {
      channelId: direct,
      channelName: ""
    };
  }

  let url = input;
  if (input.startsWith("@")) {
    url = `https://www.youtube.com/${input}`;
  } else if (!/^https?:\/\//i.test(input)) {
    url = `https://www.youtube.com/@${input}`;
  }

  const fetchFn = await getFetch();
  const response = await fetchFn(url);
  if (!response.ok) {
    return null;
  }
  const html = await response.text();
  const idMatch =
    html.match(/"channelId":"(UC[\w-]+)"/) ||
    html.match(/"browseId":"(UC[\w-]+)"/);
  if (!idMatch) return null;

  const titleMatch =
    html.match(/<meta property="og:title" content="([^"]+)"/i) ||
    html.match(/"channelMetadataRenderer":\{"title":"([^"]+)"/);

  return {
    channelId: idMatch[1],
    channelName: decodeHtmlEntities(titleMatch ? titleMatch[1] : "")
  };
}

async function resolveYouTubeChannelId(rawInput) {
  const info = await resolveYouTubeChannelInfo(rawInput);
  return info?.channelId || null;
}

async function pollYouTube(guildId, config) {
  if (!config.youtube?.enabled) return;
  const fetchFn = await getFetch();
  const state = getGuildState(guildId);
  const entries = Array.isArray(config.youtube.channels) ? config.youtube.channels : [];
  if (!entries.length) return;

  for (const entryConfig of entries) {
    if (!entryConfig?.channelId || !entryConfig?.announceChannelId) continue;
    let channelId = entryConfig.channelId;
    if (!isYouTubeChannelId(channelId)) {
      const resolved = await resolveYouTubeChannelId(channelId);
      if (!resolved) {
        console.error(`YouTube poll failed (${entryConfig.channelId}): invalid channel id/handle`);
        continue;
      }
      channelId = resolved;
      entryConfig.channelId = resolved;
      saveConfig(config, guildId);
    }

    const url = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
    try {
      const response = await fetchFn(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const xml = await response.text();
      const parser = new XMLParser({ ignoreAttributes: false });
      const feed = parser.parse(xml);

      const feedEntries = feed?.feed?.entry;
      if (!feedEntries) continue;
      const entry = Array.isArray(feedEntries) ? feedEntries[0] : feedEntries;
      const authorName = decodeHtmlEntities(feed?.feed?.author?.name || feed?.feed?.title || "");
      const videoId = entry["yt:videoId"] || entry["yt:videoid"];
      const title = entry.title || "Nouvelle vidéo";
      const link = entry.link?.["@_href"] || `https://www.youtube.com/watch?v=${videoId}`;

      if (!videoId) continue;
      if (authorName && authorName !== entryConfig.channelName) {
        entryConfig.channelName = authorName;
        saveConfig(config, guildId);
      }

      const last = state.youtubeLastVideoByChannel[channelId];
      if (!last) {
        state.youtubeLastVideoByChannel[channelId] = videoId;
        saveStateStore();
        continue;
      }

      if (last === videoId) continue;

      state.youtubeLastVideoByChannel[channelId] = videoId;
      saveStateStore();

      const channel = client.channels.cache.get(entryConfig.announceChannelId);
      const message = formatTemplate(entryConfig.message || config.youtube.message, {
        title,
        url: link
      });

      await safeSend(channel, { content: message });
      pushLocalEvent({ action: "youtube_announce", videoId, channelId: entryConfig.announceChannelId });
    } catch (error) {
      console.error(`YouTube poll failed (${entryConfig.channelId}): ${error.message}`);
    }
  }
}

async function getTwitchToken() {
  if (!twitchClientId || !twitchClientSecret) return null;
  const now = Date.now();
  if (twitchTokenCache && twitchTokenCache.expiresAt > now + 60 * 1000) {
    return twitchTokenCache.token;
  }

  const fetchFn = await getFetch();
  const response = await fetchFn("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: twitchClientId,
      client_secret: twitchClientSecret,
      grant_type: "client_credentials"
    })
  });

  if (!response.ok) {
    console.error(`Twitch token failed: HTTP ${response.status}`);
    return null;
  }

  const payload = await response.json();
  const expiresIn = Number(payload.expires_in || 0);
  twitchTokenCache = {
    token: payload.access_token,
    expiresAt: now + expiresIn * 1000
  };

  return twitchTokenCache.token;
}

async function pollTwitch(guildId, config) {
  if (!config.twitch?.enabled) return;
  if (!twitchClientId || !twitchClientSecret) return;
  const state = getGuildState(guildId);
  const entries = Array.isArray(config.twitch.channels) ? config.twitch.channels : [];
  if (!entries.length) return;

  const tokenValue = await getTwitchToken();
  if (!tokenValue) return;

  const fetchFn = await getFetch();
  for (const entryConfig of entries) {
    if (!entryConfig?.channelLogin || !entryConfig?.announceChannelId) continue;
    const login = entryConfig.channelLogin;
    const key = login.toLowerCase();
    const url = `https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(login)}`;
    const response = await fetchFn(url, {
      headers: {
        "Client-ID": twitchClientId,
        Authorization: `Bearer ${tokenValue}`
      }
    });

    if (!response.ok) {
      console.error(`Twitch poll failed (${login}): HTTP ${response.status}`);
      continue;
    }

    const data = await response.json();
    const stream = Array.isArray(data.data) ? data.data[0] : null;

    if (stream) {
      const wasLive = Boolean(state.twitchLiveByLogin[key]);
      const lastId = state.twitchLastStreamIdByLogin[key] || "";
      if (!wasLive || lastId !== stream.id) {
        state.twitchLiveByLogin[key] = true;
        state.twitchLastStreamIdByLogin[key] = stream.id;
        state.twitchLastStartedAtByLogin[key] = stream.started_at || "";
        saveStateStore();
        if (stream.user_name && stream.user_name !== entryConfig.displayName) {
          entryConfig.displayName = stream.user_name;
          saveConfig(config, guildId);
        }

        const channel = client.channels.cache.get(entryConfig.announceChannelId);
        const urlLive = `https://twitch.tv/${login}`;
        const message = formatTemplate(entryConfig.message || config.twitch.message, {
          name: stream.user_name || login,
          url: urlLive
        });

        await safeSend(channel, { content: message });
        pushLocalEvent({ action: "twitch_live", streamId: stream.id, channelId: entryConfig.announceChannelId });
      }
      continue;
    }

    if (state.twitchLiveByLogin[key]) {
      state.twitchLiveByLogin[key] = false;
      saveStateStore();
    }
  }
}

function setupPollingLoops() {
  if (youtubeInterval) {
    clearInterval(youtubeInterval);
    youtubeInterval = null;
  }
  if (twitchInterval) {
    clearInterval(twitchInterval);
    twitchInterval = null;
  }

  youtubePollTracker.clear();
  twitchPollTracker.clear();

  youtubeInterval = setInterval(async () => {
    const now = Date.now();
    for (const guild of client.guilds.cache.values()) {
      const cfg = getEffectiveConfig(guild.id);
      const minutes = Number(cfg.polling?.youtubeMinutes || 5);
      const intervalMs = Math.max(1, minutes) * 60 * 1000;
      const last = youtubePollTracker.get(guild.id) || 0;
      if (now - last < intervalMs) continue;
      youtubePollTracker.set(guild.id, now);
      await pollYouTube(guild.id, cfg);
    }
  }, 60 * 1000);

  twitchInterval = setInterval(async () => {
    const now = Date.now();
    for (const guild of client.guilds.cache.values()) {
      const cfg = getEffectiveConfig(guild.id);
      const minutes = Number(cfg.polling?.twitchMinutes || 2);
      const intervalMs = Math.max(1, minutes) * 60 * 1000;
      const last = twitchPollTracker.get(guild.id) || 0;
      if (now - last < intervalMs) continue;
      twitchPollTracker.set(guild.id, now);
      await pollTwitch(guild.id, cfg);
    }
  }, 60 * 1000);

  // run once immediately
  setTimeout(() => {
    if (client.isReady()) {
      youtubePollTracker.clear();
      twitchPollTracker.clear();
    }
  }, 1000);
}

async function startBot() {
  if (!token) {
    throw new Error("DISCORD_TOKEN missing in .env");
  }

  await client.login(token);
  setupCliControlChannel();
  sendControlMessage({ type: "ready", ok: true, status: getStatus() });
}

if (require.main === module) {
  startBot().catch((error) => {
    console.error(`Bot startup failed: ${error.message}`);
    process.exit(1);
  });
}

module.exports = {
  startBot,
  getStatus,
  reloadConfigAndRules
};
