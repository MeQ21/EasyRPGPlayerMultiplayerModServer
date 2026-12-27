# hisui-gaming-server
`WebSocket game server with compact protocol that can broadcast and store player and game states.`

This repository now also serves the [EasyRPGPlayerMultiplayerModFrontend](https://github.com/hujle/EasyRPGPlayerMultiplayerModFrontend) as an integrated web application.

## URL routing

When running, the server exposes:

| URL | Description |
|---|---|
| `/` | Game selection page (player counts, game cards) |
| `/<game>/` | Dedicated player page for that game; mobile browsers receive the touch-first page automatically |
| `/account` | Your own account info page (total playtime, private guest UUID) |
| `/account/<id>` | Public profile of another player by 64-bit account id |
| `/friends` | Your friend list, requests, player search, and muted list |
| `/friends/<id>` | Public friend list for a player |
| `/api/players` | JSON API for total/game player counts |
| `/api/users/<id>` | JSON API for a user's public profile (username) by 64-bit account id |
| `/api/users/search?q=<name>` | Search public display names (2-32 characters; up to 25 matches) |
| `/api/users/<id>/friends` | Public accepted-friends list for an account |
| `/ws` | WebSocket endpoint for multiplayer clients |
| `/easyrpg-player.html` | Standalone EasyRPG Player page |
| `/src/*`, `/styles/*`, `/games/*`, `*.wasm`, etc. | Frontend static assets |

Game routes are discovered automatically from the `frontend/games/` directory. Adding a new game folder makes its route available immediately (no backend code changes required).

Game-page selection uses the browser's user-agent string and `Sec-CH-UA-Mobile` client hint. The mobile page still supports `/<game>/` paths directly, and can also be opened explicitly at `/mobile-game.html?game=<game>`.

Place shared character sprites as `.png` or `.xyz` files in `frontend/CustomCharSets/`. The server adds them to every game's `/games/<game>/index.json` response and serves them under `/games/<game>/CharSet/` without changing game files.

## User lookup API

Resolve a user's display name from their 64-bit account id (the value returned by
`EasyRPGMultiplayer.getAccountId()` in the frontend).

```
GET /api/users/<id>
```

`<id>` is the account id as a decimal string (the same value the client received
at login/guest creation). The endpoint is public and only exposes non-sensitive
fields.

**Success `200`**

```json
{
  "id": "122202960792278850",
  "username": "SomePlayer",
  "accountType": "registered",
  "playtimeTotal": 3600,
  "playtimeByGame": {
    "sample-game": 3600
  }
}
```

- `username` is the account's display name. For guests this is the persistent
  `guest_name` (may be `null` until the guest picks a name) and is **not** required
  to be unique. For registered accounts it is the unique login name.
- `accountType` is `"registered"` or `"guest"`.

**Not found `404`**

```json
{ "error": "User not found" }
```

Example:

```bash
curl https://example.com/api/users/122202960792278850
```

Public profiles also include `playtimeTotal` and `playtimeByGame`, with the
per-game playtime keyed by game id.

Search public display names without authentication:

```
GET /api/users/search?q=<name>
```

The trimmed query must be 2-32 characters. Results contain at most 25 users in
`{ "users": [...] }`. Accepted friend lists are also public:

```
GET /api/users/<id>/friends
```

It returns the account's display name and friends in `{ "user": ..., "friends":
[...] }`. Reading or changing friend requests, the signed-in user's friend
list, and muted players continues to require authentication.

## Accounts and guests

Guest accounts are first-class, persistent accounts. They are created
automatically on the first visit (no user action required) and only need a
display name. Unlike registered accounts they have no password and their name
does not have to be unique.

| Method & path | Description |
|---|---|
| `POST /api/auth/guest` | Create (or return the current) guest account. Returns `accountId`, `guestUuid`, `authToken`. |
| `POST /api/auth/guest/name` | Set the current guest's display name. Body: `{ "username": "Name" }`. Persists server-side. |
| `POST /api/auth/guest/load` | Switch to an existing guest by UUID. Body: `{ "guestUuid": "..." }`. |
| `POST /api/auth/register` | Create a registered account. Body: `{ "username", "password", "guestUuid?" }`. If `guestUuid` is supplied that guest is converted; otherwise a brand-new account is created. |
| `POST /api/auth/login` | Log in with `{ "username", "password" }`. |
| `POST /api/auth/logout` | Clear the current session. |
| `GET /api/auth/me` | Current account profile (includes `score`, `playtimeTotal`, `playtimeByGame`). |
| `GET /api/users/<id>` | Public profile (includes score and per-game visited-location/exploration statistics). |
| `POST /api/account/playtime` | Add playtime. Body: `{ "gameId": "...", "seconds": 120 }`. Accumulates the total and the per-game breakdown. |
| `GET /api/quests/daily?game=<game-id>` | Today's destinations and the signed-in account's daily quest progress for that game. |
| `POST /api/auth/guest/recover` | Legacy: refresh/load a guest by UUID (kept for older clients). |

Playtime is stored per account (total plus a per-game breakdown). Because it is
keyed by account id, it is preserved automatically when a guest is converted
into a registered account. The total and per-game breakdown are exposed on
public profiles.

Scores are shown as **Nekoin** by default. Change `server.scoreDisplayName` in
`conf/conf.json` or `conf/conf.local.json` to customize the display name. Daily
exploration advances through shared map destinations without stopping after
three; the first three destinations each award one point, for a daily cap of
three exploration points.
The daily-location reward is the largest group the player was in at once and
is credited after the UTC day ends.

Daily quest destinations use only maps with a non-empty name in each game's
`maps.json`. To exclude extra maps from a game's quests, add
`games/<game-id>/daily-quest-exclusions.json` with an `excludeMapIds` array:

```json
{
  "excludeMapIds": [1, 25, 300]
}
```
Restart the server after changing this file.

The guest UUID is **private**: it is only returned by `/api/auth/me` (your own
session) and is never included in the public `/api/users/<id>` profile.

The guest UUID is shown in the UI (with a copy button) so it can be pasted into
**Register** (to convert that guest) or **Load Guest Account** (to switch to it).

## Rate limits and connection caps

Configured under `rules` in `conf/default.json` (override in `conf/conf.json` or
`conf/conf.local.json`). A `"max"` of `0` disables that limit. Rejected HTTP
requests get `429` with a `Retry-After` header.

- `rules.rateLimit.login` — failed logins only, per IP (`ip`, default 20/min)
  and per username (`account`, default 10/15 min). A successful login clears
  the username counter.
- `rules.rateLimit.register` — registration attempts per IP (default 10/hour).
- `rules.rateLimit.guest` — new guest accounts per IP (default 30/hour;
  already signed-in requests create nothing and are not counted).
- `rules.rateLimit.websocket` — connection attempts per IP (default 30/min);
  excess handshakes are refused with `429`.
- `rules.rateLimit.playtime` — `POST /api/account/playtime` accepts at most
  `maxSecondsPerRequest` (default 300) per report and at most `max` reports
  per `windowSeconds` (default 10/min) per account; larger or more frequent
  reports are rejected (`400`/`429`).
- `rules.connection.maxPerAccount` (default 1) and `rules.connection.maxPerIp`
  (default 0, disabled) — concurrent WebSocket connections per game. When a new
  connection would exceed either cap within the same game, the oldest
  connection in that group is dropped (closed with code `4001`, "Replaced by a
  newer connection"). Note: if enabling `maxPerIp` behind a reverse proxy,
  also set `server.trustProxy` so clients do not share the proxy's IP.

## Discord relay

Global chat messages (the ones players send with the `[G]` / `!` global scope)
can be mirrored to a Discord channel. Since Discord may be unreachable from
the game server, the backend does **not** call Discord directly: it sends each
message over plain TCP to a relay server, which forwards it to the webhook.

1. On a server that can reach Discord, run the standalone relay
   (`scripts/discord_relay.py`, Python 3.9+, standard library only):

   ```sh
   python3 scripts/discord_relay.py --webhook-url https://discord.com/api/webhooks/... --host 0.0.0.0 --port 25000
   ```

   (the webhook URL can also be given via the `DISCORD_WEBHOOK_URL`
   environment variable). Restrict access to the relay port with a firewall —
   anyone who can reach it can post to your webhook.
2. In `conf/conf.json` or `conf/conf.local.json`, point the backend at it:

   ```json
   {
     "server": {
       "chatRelayHost": "relay.example.net",
       "chatRelayPort": 25000
     }
   }
   ```

An empty `chatRelayHost` (the default) disables the feature. Every game shares
the same relay; each message is sent as a JSON frame carrying the message
text, the sender's name and the relay settings, and posted by the relay as a
regular text message that looks like it comes from the player:

- The webhook username is the player's name plus the game they play, e.g.
  `Alice (Yume)`.
- The player's profile picture is used as the message avatar. To make this
  work, set `server.publicUrl` in the backend config to the public base URL
  of your site (for example `https://play.example.com`); the relay then sends
  the absolute profile picture URL (`/api/users/<id>/pfp`) as the webhook
  `avatar_url`, which Discord fetches. When `publicUrl` is empty (the
  default), messages are posted without avatars.
- Mentions in player messages are never parsed (no pings, no notifications)
  and links posted by players never generate embed previews.

Delivery is best-effort: messages are queued and written one at a time over a
reconnecting connection, the relay retries Discord rate limits (HTTP 429)
using the reported delay, and failures are only logged — gameplay is never
affected. Local (map-scoped) chat is never sent to the relay.

## Personal chat messages

The client sends a private message as an ordinary chat packet (slot 11), with
the message body prefixed by `[pm<player-id>]`. For example,
`[pm123456]Hello`. The server removes the prefix and sends the chat packet only
to that player, using the existing `personal` data scope. A target must be
connected to the same game. Personal messages are not relayed to Discord.

## Frontend dependency

The frontend is maintained in a separate repository and is **not included as a Git submodule**. You must clone both the backend and frontend repositories.

### Production / fresh installation

Clone both repositories into the same parent directory:

```bash
mkdir EasyRPGMultiplayer
cd EasyRPGMultiplayer

git clone https://github.com/MeQ21/EasyRPGPlayerMultiplayerModServer.git
git clone https://github.com/MeQ21/EasyRPGPlayerMultiplayerModFrontend.git
```

Your directory structure should look like this:

```text
EasyRPGMultiplayer/
├── EasyRPGPlayerMultiplayerModServer/
└── EasyRPGPlayerMultiplayerModFrontend/
```

Navigate to the backend directory and install its dependencies:

```bash
cd EasyRPGPlayerMultiplayerModServer
npm install
```

Copy the example configuration:

```bash
cp conf/conf.example.json conf/conf.local.json
```

Make sure `conf/conf.local.json` contains the correct path to your frontend checkout:

```json
{
  "server": {
    "frontendPath": "../EasyRPGPlayerMultiplayerModFrontend"
  }
}
```

You can now start the server:

```bash
node main.js
```

### Local development

Since the frontend and backend are independent repositories, you can work on either one without affecting the other.

To update the backend:

```bash
cd EasyRPGPlayerMultiplayerModServer
git pull
npm install
```

To update the frontend:

```bash
cd EasyRPGPlayerMultiplayerModFrontend
git pull
```

After updating the frontend, restart the backend server if necessary.

### Using a custom frontend location

By default, the server expects the frontend to be located at:

```text
../EasyRPGPlayerMultiplayerModFrontend
```

relative to the backend directory.

If your frontend is located elsewhere, change `frontendPath` in `conf/conf.local.json` to its absolute path:

```json
{
  "server": {
    "frontendPath": "/path/to/EasyRPGPlayerMultiplayerModFrontend"
  }
}
```

## Game data

Game folders live in the frontend repository under `frontend/games/`. After adding or removing games, regenerate the list:

```bash
cd frontend
node build-games-json.js
```

## Protocol
### Server-to-Client
All server-to-client packets start with a single byte that specifies its type
The types are

| Value | Description |
|---|---|
| 0 | Player connected |
| 1 | Player joined current map |
| 2 | Player disconnected or left current map |
| 3 | Player data batch |
| 4 | Id of your player |

Player connected/joined/disconnected/"my id" packets
|Type|Byte offset|Description|
|---|---|---|
|UInt8|0|Packet type|
|UInt64 LE|1|Player account id|
|UInt32 LE|9|Recipient map number for connect/in-map/disconnect packets|

Connect/in-map/disconnect packets are 13 bytes total. ID packets contain the
type and a UInt64 LE player id (9 bytes total).

Player data batch structure
|Type|Byte offset|Description|
|---|---|---|
|UInt8|0|Packet type|
|UInt8|1|Broadcast scope|
|UInt64 LE|2|Data owner's account id|
|UInt32 LE|10|Recipient map number|
|UInt16 LE|14|Record count (nonzero)|
|Repeated|16|Records: UInt16 LE data slot, UInt16 LE payload length, payload bytes|

Scope values are `0` response, `1` personal, `2` map, `3` game, `4` server,
and `5` direct. Personal chat packets are delivered only to their target.

The scope, owner, and recipient map apply to every record in the batch. The
server batches contiguous records with matching metadata and sends them after
the current message-processing turn. A server batch is limited to 65,535
records and 1 MiB.

### Client-to-Server packets
All client-to-server packets start with a single byte that specify its type
The types are

| Value | Description |
|---|---|
| 0 | Switch to another map |
| 1 | Broadcast/Store data |

Connect to another map
|Type|Byte offset|Description|
|---|---|---|
|UInt8|0|Packet type|
|UInt16|1|Map number|

Broadcast/Store data

|Field|Encoding|Description|
|---|---|---|
|Packet type|UInt8|Value 1|
|Group|Repeated until end of message|UInt8 flags, UInt16 LE data slot, UInt8 record count (nonzero), then that many records|
|Record|Repeated per group|UInt16 LE payload length followed by that many payload bytes|

The client queues data for four game frames by default (`batchingFrames = 4`),
then sends the queued groups in one WebSocket message. Records are grouped by
contiguous matching flags and slot without reordering. Payload lengths are
limited to 65,535 bytes; groups contain at most 255 records. A batch is limited
to 65,535 total records and 1 MiB. Oversized messages are split at record
boundaries; control packets remain separate and may flush pending data to
preserve order.

## Dependencies

```bash
npm install
```

This installs `express` (for static file serving and routing) and `ws` (WebSocket server).

## How to run
`node main`
