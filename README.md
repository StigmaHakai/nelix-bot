# Bot Nelix

Bot Discord en JavaScript avec modération, règlement avec bouton, tickets, messages d’arrivée/départ, et annonces YouTube/Twitch.  
Contrôle via une interface desktop Electron (même style que ton autre bot).

## Installation

```bash
npm install
```

Crée un fichier `.env` à partir de `.env.example` et mets ton token Discord.

## Lancer

```bash
npm run gui
```

ou

```bash
npm start
```

## Commandes Discord

- `!config show`
- `!config set <clé> <valeur>`
- `!config unset <clé>`
- `!config reload`
- `!panel`
- `!rules post`
- `!ticket panel`
- `!link youtube <channel_id> <salon_id>`
- `!link twitch <login> <salon_id>`
- `!youtube list`
- `!youtube add <channel_id> <salon_id>`
- `!youtube remove <channel_id>`
- `!twitch list`
- `!twitch add <login> <salon_id>`
- `!twitch remove <login>`
- `!clear 1-100`
- `!timeout @user 10m raison`
- `!untimeout @user`
- `!kick @user raison`
- `!ban @user raison`
- `!warn @user raison`

## Config principale

Le fichier `config.json` contient les IDs de salons, rôles, et les messages.

Clés utiles :

- `memberRoleId` (rôle Membre)
- `rulesChannelId`
- `rulesPresetId` (preset choisi dans `rules.json`)
- `welcome.channelId`
- `goodbye.channelId`
- `tickets.categoryId`
- `tickets.supportRoleIds`
- `tickets.panelChannelId`
- `youtube.channels[]` (`channelId`, `announceChannelId`, `message`)
- `twitch.channels[]` (`channelLogin`, `announceChannelId`, `message`)

Pour les tickets :

- `tickets.supportRoleIds` accepte plusieurs IDs de rôles
- à l'ouverture d'un ticket, le bot mentionne tous les rôles support configurés

## Notes YouTube / Twitch

- YouTube : RSS officiel (pas besoin d’API key). Utilise l’ID de chaîne.
- Twitch : nécessite `TWITCH_CLIENT_ID` et `TWITCH_CLIENT_SECRET` dans `.env`.
- `rules.json` peut contenir plusieurs presets (menu déroulant dans `!panel`).
- Quand tu postes le règlement avec `!rules post` ou via `!panel`, le bot t'envoie un MP pour modifier le titre, la description, les règles et le footer.
