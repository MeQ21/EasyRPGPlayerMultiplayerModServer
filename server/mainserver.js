const WebSocket = require('ws');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const MClient = require("../client/mclient");
const LogHelper = require("../loghelper");
const MData = require('../multplayerdata/mdata');
const GameServer = require('./gameserver');
const conf = require('../conf/conf');
const authRoutes = require('./auth-routes');
const createFriendsRouter = require('./friends-routes');
const createMuteRouter = require('./mute-routes');
const {
	validateSession,
	isAccountBanned,
	isIpBanned,
	getAccountData,
	getUsernameById,
	recordVisitedLocation,
	getDailyQuestProgress,
	recordDailyExplorationVisit,
	recordDailyLocationPeak,
	settleDailyQuestRewards,
	saveCapture,
	getCaptures,
	deleteCapture,
	recordPlayerCountSample,
	prunePlayerCountHistory,
	getPlayerCountHistory,
	getGlobalChatMessages,
	getGameSyncRules,
	setGameSyncRules,
} = require('./database');
const { optionalAuth, requireAuth } = require('./auth-routes');
const createBanRouter = require('./ban-routes');
const requireModerator = createBanRouter.requireModerator;
const { normalizeSyncRules } = require('./sync-rules');
const { loadEmojis } = require("./emojis-load.js");
const {
	getCustomCharsets,
} = require('./custom-charsets');
const selectGamePage = require('./game-page');
const { createPlayerAssetsRouter } = require('./player-assets');
const { createFrameCaptureRouter } = require('./frame-captures');
const { createPfpRouter } = require('./pfp-routes');
const { ConnectionRegistry } = require('./connection-registry');
const { createRateLimiter, clientIpFromRequest, DEFAULT_RATE_LIMITS } = require('./rate-limit');
const { getPlayerLocation } = require('./player-location');
const {
	getUtcDay,
	createDailyTargets,
	getEligibleMapIds,
	getNextExplorationLocation,
} = require('./daily-quests');

const MAX_AUTH_TOKEN_BYTES = 4096;

class MainServer {
	gameservers;
	#clients;
	#connections;
	#wsRateLimiter;
	#host;
	#httpServer;
	#keepAliveTimer;
	mdata;
	#frontendPath;
	#frameBufferUploadDir;
	#pfpUploadDir;
	#gameNames;
	#locationsByGame;
	#questLocationsByGame;
	#excludedQuestMapIds;
	#app;
	#emojisDir;
	#emojisIndex;
	#dailyQuestTimer;
	#dailyTargets;
	#dailyTargetsDay;
	constructor (hostArgs) {
		this.#clients = {};
		this.gameservers = new Map();
		this.mdata = new MData();
		this.#frontendPath = this.#resolveFrontendPath(hostArgs);
		this.#frameBufferUploadDir = path.resolve(hostArgs.frameBufferUploadDir);
		this.#pfpUploadDir = hostArgs.pfpUploadDir
			? path.resolve(hostArgs.pfpUploadDir)
			: path.resolve(__dirname, '../../pfp_uploads');
		this.#emojisDir = path.resolve(hostArgs.emojisDir);
		this.#gameNames = new Set();
		this.#locationsByGame = new Map();
		this.#questLocationsByGame = new Map();
		this.#excludedQuestMapIds = new Map();
		this.#refreshGameList();
		this.#settleDailyQuestRewards();
		this.#recordPlayerCountSample();
		prunePlayerCountHistory();
		let historyPruneTicks = 0;
		this.#dailyQuestTimer = setInterval(() => {
			this.#refreshDailyQuestPresence();
			this.#settleDailyQuestRewards();
			this.#recordPlayerCountSample();
			historyPruneTicks += 1;
			if (historyPruneTicks >= 60) {
				historyPruneTicks = 0;
				prunePlayerCountHistory();
			}
		}, 60_000);
		this.#dailyQuestTimer.unref?.();
		this.#app = this.#buildExpressApp(hostArgs);

		// How many connections one address may open per window, and how many may
		// be live at once per account / per address (older ones are dropped).
		this.#wsRateLimiter = createRateLimiter(
			conf.rules?.rateLimit?.websocket,
			DEFAULT_RATE_LIMITS.websocket
		);
		this.#connections = new ConnectionRegistry({
			maxPerAccount: conf.rules?.connection?.maxPerAccount,
			maxPerIp: conf.rules?.connection?.maxPerIp,
			onEvict: (evicted, reason) => this.#dropClient(evicted, reason),
		});
		const verifyClient = (info, callback) => {
			const ip = clientIpFromRequest(info.req, hostArgs.trustProxy);
			const result = this.#wsRateLimiter.tryAcquire(ip);
			if (!result.allowed) {
				LogHelper.warn(`Rejected WebSocket connection from ${ip}: too many connections`);
				return callback(false, 429, 'Too Many Requests');
			}
			callback(true);
		};

		if(hostArgs.https)
		{
			const cert = fs.readFileSync(hostArgs.https.certpath);
			const key = fs.readFileSync(hostArgs.https.keypath);
			const httpsServer = https.createServer({cert, key}, this.#app).listen(hostArgs.port);
			this.#httpServer = httpsServer;
			this.#host = new WebSocket.Server({server: httpsServer, verifyClient});
		}
		else
		{
			const httpServer = http.createServer(this.#app).listen(hostArgs.port);
			this.#httpServer = httpServer;
			this.#host = new WebSocket.Server({server: httpServer, verifyClient});
		}

		this.#emojisIndex = loadEmojis(this.#emojisDir);

		this.#host.on('connection', (client, request)=>this.onConnect(client, request));
		this.#startKeepAlive(conf.rules?.connection?.keepAliveSeconds);
		LogHelper.log(`Running server at port ${hostArgs.port}`)
		LogHelper.log(`Serving frontend from ${this.#frontendPath}`)
	}

	#resolveFrontendPath(hostArgs) {
		if (hostArgs.frontendPath) {
			return path.resolve(hostArgs.frontendPath);
		}
		return path.resolve(__dirname, '../../frontend');
	}

	#refreshGameList() {
		const gamesDir = path.join(this.#frontendPath, 'games');
		const names = new Set();
		const locations = new Map();
		const questLocations = new Map();
		const excludedQuestMapIds = new Map();
		try {
			if (fs.existsSync(gamesDir)) {
				for (const entry of fs.readdirSync(gamesDir, { withFileTypes: true })) {
					if (entry.isDirectory() || entry.isSymbolicLink()) {
						names.add(entry.name);
						const gameLocations = new Set();
						const gamePath = path.join(gamesDir, entry.name);
						for (const filename of fs.readdirSync(gamePath)) {
							const match = /^map(\d+)\.lmu$/i.exec(filename);
							if (!match) continue;
							const mapId = Number(match[1]);
							if (Number.isInteger(mapId) && mapId > 0 && mapId <= 65535) {
								gameLocations.add(mapId);
							}
						}
						locations.set(entry.name, gameLocations);

						let mapMetadata = {};
						const mapsFile = path.join(gamePath, 'maps.json');
						try {
							mapMetadata = JSON.parse(fs.readFileSync(mapsFile, 'utf8'));
							if (!mapMetadata || typeof mapMetadata !== 'object' || Array.isArray(mapMetadata)) {
								throw new Error('Expected a JSON object');
							}
						} catch (error) {
							LogHelper.warn(`Could not load map names for daily quests in ${entry.name}: ${error.message}`);
						}

						let excludedMapIds = [];
						const exclusionsFile = path.join(gamePath, 'daily-quest-exclusions.json');
						try {
							if (fs.existsSync(exclusionsFile)) {
								const exclusions = JSON.parse(fs.readFileSync(exclusionsFile, 'utf8'));
								if (!exclusions || typeof exclusions !== 'object' || Array.isArray(exclusions) ||
									!Array.isArray(exclusions.excludeMapIds)) {
									throw new Error('Expected an object with an excludeMapIds array');
								}
								excludedMapIds = exclusions.excludeMapIds.filter((mapId) =>
									Number.isInteger(mapId) && mapId > 0 && mapId <= 65535
								);
								if (excludedMapIds.length !== exclusions.excludeMapIds.length) {
									LogHelper.warn(`Ignoring invalid map IDs in ${exclusionsFile}`);
								}
							}
						} catch (error) {
							LogHelper.warn(`Could not load quest exclusions for ${entry.name}: ${error.message}`);
						}
						questLocations.set(entry.name, new Set(
							getEligibleMapIds([...gameLocations], mapMetadata)
						));
						excludedQuestMapIds.set(entry.name, new Set(excludedMapIds));
					}
				}
			}
		} catch (e) {
			LogHelper.warn(`Could not read games directory: ${e.message}`);
		}
		this.#gameNames = names;
		this.#locationsByGame = locations;
		this.#questLocationsByGame = questLocations;
		this.#excludedQuestMapIds = excludedQuestMapIds;
		this.#dailyTargets = new Map();
		this.#dailyTargetsDay = null;
	}

	#isValidGame(name) {
		if (!name) return false;
		// Re-scan on cache miss so newly added games are picked up dynamically.
		if (!this.#gameNames.has(name)) {
			this.#refreshGameList();
		}
		return this.#gameNames.has(name);
	}

	getTotalPlayers() {
		let count = 0;
		for(const gs of this.gameservers.values()) {
			count += gs.clientsCount;
		}
		return count;
	}

	#recordPlayerCountSample() {
		recordPlayerCountSample(this.getTotalPlayers());
	}

	getGamePlayerCounts() {
		const counts = new Map();
		for(const [name, gs] of this.gameservers) {
			counts.set(name, gs.clientsCount);
		}
		return Object.fromEntries(counts);
	}

	#getDailyTargets(gameId, day = getUtcDay()) {
		if (this.#dailyTargetsDay !== day) {
			this.#dailyTargets = new Map();
			this.#dailyTargetsDay = day;
		}
		if (!this.#dailyTargets.has(gameId)) {
			const locations = [...(this.#questLocationsByGame.get(gameId) ?? [])]
				.map((mapId) => ({ gameId, mapId }));
			const excludedMapIds = [...(this.#excludedQuestMapIds.get(gameId) ?? [])];
			this.#dailyTargets.set(
				gameId,
				createDailyTargets(day, locations, gameId, excludedMapIds)
			);
		}
		return this.#dailyTargets.get(gameId);
	}

	#getMapStats(account) {
		const stats = [];
		for (const [gameId, mapIds] of this.#locationsByGame) {
			if (!account.visitedLocationsByGame[gameId] && !account.playtimeByGame[gameId]) continue;
			const totalLocations = mapIds.size;
			const visitedLocations = Math.min(
				totalLocations,
				Number(account.visitedLocationsByGame[gameId]) || 0
			);
			stats.push({
				gameId,
				visitedLocations,
				totalLocations,
				explorationPercent: totalLocations
					? Math.round((visitedLocations / totalLocations) * 1000) / 10
					: 0,
			});
		}
		return stats.sort((left, right) => left.gameId.localeCompare(right.gameId));
	}

	handleMapJoin(client, mapServer) {
		if (!client.isBanned) {
			client.game?.partyManager?.handleMapJoin(client);
		}
		if (!client.accountId || client.isBanned) return;
		const gameId = mapServer.gameserver.name;
		const mapId = mapServer.id;
		if (this.#locationsByGame.get(gameId)?.has(mapId)) {
			recordVisitedLocation(client.accountId, gameId, mapId);
		}

		const day = getUtcDay();
		const targets = this.#getDailyTargets(gameId, day);
		const progress = getDailyQuestProgress(client.accountId, day, gameId);
		const target = getNextExplorationLocation(targets.exploration, progress.explorationCount);
		if (target?.mapId === mapId) {
			recordDailyExplorationVisit(client.accountId, day, gameId, progress.explorationCount);
		}
	}

	handleMapOccupancyChange(mapServer) {
		const day = getUtcDay();
		const gameId = mapServer.gameserver.name;
		const location = this.#getDailyTargets(gameId, day).location;
		if (!location || location.mapId !== mapServer.id) {
			return;
		}
		const present = Object.values(mapServer.clients).filter((client) => !client.isBanned);
		const playerCount = new Set(present.map((client) =>
			client.accountId ? `account:${client.accountId}` : `connection:${client.connectionId}`
		)).size;
		for (const client of present) {
			if (client.accountId) recordDailyLocationPeak(client.accountId, day, gameId, playerCount);
		}
	}

	#refreshDailyQuestPresence() {
		for (const gameServer of this.gameservers.values()) {
			for (const mapServer of gameServer.mapservers) {
				if (mapServer) this.handleMapOccupancyChange(mapServer);
			}
		}
	}

	#getDailyQuestState(accountId, gameId) {
		const day = getUtcDay();
		const targets = this.#getDailyTargets(gameId, day);
		if (accountId) this.#refreshDailyQuestPresence();
		const progress = accountId
			? getDailyQuestProgress(accountId, day, gameId)
			: { explorationCount: 0, locationPeak: 0, locationPaid: false };
		const user = accountId ? getAccountData(accountId) : null;
		return {
			day,
			gameId,
			seed: targets.seed,
			scoreName: conf.server?.scoreDisplayName || 'Nekoin',
			score: user?.score ?? null,
			exploration: {
				visitedCount: progress.explorationCount,
				nextLocation: getNextExplorationLocation(
					targets.exploration,
					progress.explorationCount
				),
			},
			dailyLocation: {
				location: targets.location,
				maxPlayers: progress.locationPeak,
				reward: progress.locationPaid ? null : progress.locationPeak,
				paid: progress.locationPaid,
			},
		};
	}

	#settleDailyQuestRewards() {
		settleDailyQuestRewards(getUtcDay());
	}

	getOnlineAccountIds() {
		const ids = new Set();
		for(const gs of this.gameservers.values()) {
			const clients = gs.clients;
			for(let cid in clients) {
				const accountId = clients[cid].accountId;
				if(accountId) ids.add(String(accountId));
			}
		}
		return ids;
	}

	getOnlineGameByAccountId(accountId) {
		return this.findClientByAccountId(accountId)?.game?.name ?? null;
	}

	// Every game the account is in right now: one person can have several games open at once
	getOnlineGamesByAccountId(accountId) {
		const id = String(accountId);
		const games = [];
		for (const [name, gs] of this.gameservers) {
			for (const cid in gs.clients) {
				const client = gs.clients[cid];
				if (client.accountId && String(client.accountId) === id) {
					games.push(client.game?.name ?? name);
					break;
				}
			}
		}
		return games;
	}

	getFriendLocation(requesterAccountId, friendAccountId, gameName) {
		// Both players are looked up in this game only. Either of them may have other games
		// open at the same time, and a lookup over all games could find them in one of those.
		const gs = this.gameservers.get(gameName);
		if (!gs) {
			return null;
		}
		const requesterId = String(requesterAccountId);
		const friendId = String(friendAccountId);
		let requesterFound = false;
		let location = null;
		for (const cid in gs.clients) {
			const client = gs.clients[cid];
			const accountId = client.accountId ? String(client.accountId) : null;
			if (accountId === requesterId) {
				requesterFound = true;
			} else if (accountId === friendId && !location) {
				location = getPlayerLocation(client);
			}
		}
		return requesterFound ? location : null;
	}

	findClientByConnectionId(connectionId) {
		for (const gs of this.gameservers.values()) {
			const client = gs.clients[connectionId];
			if (client) return client;
		}
		return null;
	}

	findClientByUsername(username, gameName = null) {
		const servers = gameName && this.gameservers.has(gameName)
			? [this.gameservers.get(gameName)]
			: [...this.gameservers.values()];
		for (const gs of servers) {
			for (const cid in gs.clients) {
				const client = gs.clients[cid];
				if (client.username === username) return client;
			}
		}
		return null;
	}

	findClientByAccountId(accountId) {
		const id = String(accountId);
		for (const gs of this.gameservers.values()) {
			const clients = gs.clients;
			for (const cid in clients) {
				if (clients[cid].accountId && String(clients[cid].accountId) === id) return clients[cid];
			}
		}
		return null;
	}

	setAccountBanned(accountId, banned) {
		const id = String(accountId);
		for (const gs of this.gameservers.values()) {
			const clients = gs.clients;
			for (const cid in clients) {
				if (clients[cid].accountId && String(clients[cid].accountId) === id) {
					clients[cid].setBanned(Boolean(banned) || isIpBanned(clients[cid].ip));
				}
			}
		}
	}

	setIpBanned(ip, banned) {
		for (const gs of this.gameservers.values()) {
			const clients = gs.clients;
			for (const cid in clients) {
				if (clients[cid].ip === ip) {
					clients[cid].setBanned(Boolean(banned) || (clients[cid].accountId ? isAccountBanned(clients[cid].accountId) : false));
				}
			}
		}
	}

	#buildExpressApp(hostArgs) {
		const app = express();
		// Behind a reverse proxy, the limits on uploads need the address of the player and not of the
		// proxy: set trustProxy to the number of proxies in front of the server (or true)
		if (hostArgs.trustProxy) {
			app.set('trust proxy', hostArgs.trustProxy);
		}
		app.use(cookieParser());
		app.use(express.json());
		app.get('/api/users/:id', (req, res) => {
			const account = getUsernameById(req.params.id);
			if (!account) return res.status(404).json({ error: 'User not found' });
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.json({
				...account,
				scoreName: conf.server?.scoreDisplayName || 'Nekoin',
				mapStatsByGame: this.#getMapStats(account),
			});
		});
		app.get('/api/quests/daily', optionalAuth, (req, res) => {
			const gameId = req.query.game;
			if (typeof gameId !== 'string' || !this.#isValidGame(gameId)) {
				return res.status(400).json({ error: 'Valid game ID required' });
			}
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.json(this.#getDailyQuestState(req.auth?.accountId, gameId));
		});
		app.use('/api', authRoutes);
		app.use('/api', createPfpRouter({
			uploadDir: this.#pfpUploadDir,
			maxBytes: hostArgs.pfpMaxBytes,
			maxDimension: hostArgs.pfpMaxDimension,
			uploadsPerMinute: hostArgs.pfpUploadsPerMinute,
			logger: LogHelper,
		}));
		app.use('/api', createFriendsRouter(this));
		app.use('/api', createMuteRouter());
		app.use('/api', createBanRouter(this));

		app.get('/api/sync-rules', (req, res) => {
			const gameId = req.query.game;
			if (typeof gameId !== 'string' || !this.#isValidGame(gameId)) {
				return res.status(400).json({ error: 'Valid game ID required' });
			}
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.set('Pragma', 'no-cache');
			res.set('Expires', '0');
			res.json(getGameSyncRules(gameId) ?? { rules: null, updatedAt: 0 });
		});
		app.post('/api/sync-rules', requireAuth, requireModerator, (req, res) => {
			const gameId = req.query.game;
			if (typeof gameId !== 'string' || !this.#isValidGame(gameId)) {
				return res.status(400).json({ error: 'Valid game ID required' });
			}
			if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
				return res.status(400).json({ error: 'Sync rules object required' });
			}
			if (Buffer.byteLength(JSON.stringify(req.body), 'utf8') > 96 * 1024) {
				return res.status(413).json({ error: 'Sync rules configuration is too large' });
			}

			let rules;
			try {
				rules = normalizeSyncRules(req.body.rules, gameId);
			} catch (error) {
				return res.status(400).json({ error: error.message });
			}
			const saved = setGameSyncRules(
				gameId,
				rules,
				req.auth.accountId ?? req.auth.username ?? 'unknown'
			);
			this.gameservers.get(gameId)?.broadcastSyncRulesUpdate(saved.updatedAt);
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.json(saved);
		});

		app.get('/api/players', (req, res) => {
			const game = req.query.game;
			let response = {
				total: this.getTotalPlayers()
			};
			if(game) {
				const gs = this.gameservers.get(game);
				response.game = game;
				response.count = gs ? gs.clientsCount : 0;
			} else {
				response.games = this.getGamePlayerCounts();
			}
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.set('Pragma', 'no-cache');
			res.set('Expires', '0');
			res.json(response);
		});

		app.get('/api/players/history', (req, res) => {
			const period = typeof req.query.period === 'string' ? req.query.period : '24h';
			const history = getPlayerCountHistory(period);
			if (!history) {
				return res.status(400).json({ error: 'Invalid period. Expected 2h, 24h, or 1w.' });
			}
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.set('Pragma', 'no-cache');
			res.set('Expires', '0');
			res.json(history);
		});

		// Frame captures (screenshots): upload and download, see frame-captures.js
		app.use(createFrameCaptureRouter({
			uploadDir: this.#frameBufferUploadDir,
			isValidGame: (name) => this.#isValidGame(name),
			authMiddleware: optionalAuth,
			logger: LogHelper,
			saveCapture: (accountId, gameId, captureId) => saveCapture(accountId, gameId, captureId),
			limits: {
				uploadsPerMinute: hostArgs.frameBufferUploadsPerMinute,
				bytesPerHour: hostArgs.frameBufferBytesPerHour,
				maxTotalBytes: hostArgs.frameBufferMaxTotalBytes,
			},
		}));

		// Saved capture references for the current account within a game.
		app.get('/api/captures', optionalAuth, (req, res) => {
			const gameId = req.query.game;
			if (typeof gameId !== 'string' || !this.#isValidGame(gameId)) {
				return res.status(400).json({ error: 'Game ID required' });
			}
			if (!req.auth?.accountId) {
				res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
				return res.json({ game: gameId, captures: [] });
			}

			const captures = getCaptures(req.auth.accountId, gameId);
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.set('Pragma', 'no-cache');
			res.set('Expires', '0');
			res.json({ game: gameId, captures });
		});

		app.post('/api/captures/:captureId', optionalAuth, (req, res) => {
			const gameId = req.query.game;
			if (typeof gameId !== 'string' || !this.#isValidGame(gameId)) {
				return res.status(400).json({ error: 'Game ID required' });
			}
			if (!req.auth?.accountId) {
				return res.status(401).json({ error: 'Authentication required' });
			}

			const captureId = req.params.captureId;
			if (!/^[A-Za-z0-9]{14}$/.test(captureId)) {
				return res.status(400).json({ error: 'Invalid capture ID' });
			}

			const baseUploadDir = this.#frameBufferUploadDir;
			const filepath = path.join(baseUploadDir, gameId, `${captureId}.bin`);
			if (path.relative(baseUploadDir, filepath).startsWith('..') || !fs.existsSync(filepath)) {
				return res.status(404).json({ error: 'Capture not found' });
			}

			let capture;
			try {
				capture = saveCapture(req.auth.accountId, gameId, captureId);
			} catch (saveError) {
				LogHelper.warn(`Failed to save capture reference: ${saveError.message}`);
				res.status(500).json({ error: 'Failed to save capture reference', message: saveError.message });
				return;
			}
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.json({ success: true, capture });
		});

		app.delete('/api/captures/:captureId', optionalAuth, (req, res) => {
			const gameId = req.query.game;
			if (typeof gameId !== 'string' || !this.#isValidGame(gameId)) {
				return res.status(400).json({ error: 'Game ID required' });
			}
			if (!req.auth?.accountId) {
				return res.status(401).json({ error: 'Authentication required' });
			}

			const captureId = req.params.captureId;
			if (!/^[A-Za-z0-9]{14}$/.test(captureId)) {
				return res.status(400).json({ error: 'Invalid capture ID' });
			}

			const removed = deleteCapture(req.auth.accountId, captureId, gameId);
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.json({ success: removed });
		});

		app.get('/api/emoji/index', (req, res) => {
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.set('Pragma', 'no-cache');
			res.set('Expires', '0');
			res.json(this.#emojisIndex);
		});

		app.get('/api/chat/history', (req, res) => {
			const gameId = req.query.game;
			if (!gameId || typeof gameId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(gameId)) {
				return res.status(400).json({ error: 'Invalid or missing game parameter' });
			}
			const before = req.query.before !== undefined ? Number(req.query.before) : null;
			if (before !== null && (!Number.isInteger(before) || before <= 0)) {
				return res.status(400).json({ error: 'Invalid before parameter' });
			}
			const aroundId = req.query.aroundId !== undefined ? Number(req.query.aroundId) : null;
			if (aroundId !== null && (!Number.isInteger(aroundId) || aroundId <= 0)) {
				return res.status(400).json({ error: 'Invalid aroundId parameter' });
			}
			if (before !== null && aroundId !== null) {
				return res.status(400).json({ error: 'before and aroundId cannot be combined' });
			}
			const limit = req.query.limit !== undefined ? Number(req.query.limit) : 50;
			const result = getGlobalChatMessages(gameId, {
				beforeId: before,
				aroundId,
				limit: Number.isFinite(limit) ? limit : 50,
			});
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.set('Pragma', 'no-cache');
			res.set('Expires', '0');
			res.json({
				game: gameId,
				messages: result.messages,
				hasMore: result.hasMore,
			});
		});

		app.get('/api/players/list', (req, res) => {
			const game = req.query.game;
			const scope = req.query.scope === 'map' ? 'map' : 'game';
			const mapId = req.query.mapId !== undefined ? Number(req.query.mapId) : null;
			let players = [];
			if(game) {
				const gs = this.gameservers.get(game);
				if(gs) {
					if(scope === 'map') {
						// Map scope without a valid map id has no players.
						if(mapId !== null && Number.isFinite(mapId)) {
							players = gs.getMapPlayerList(mapId);
						}
					} else {
						players = gs.getPlayerList();
					}
				}
			}
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.set('Pragma', 'no-cache');
			res.set('Expires', '0');
			res.json({ scope, game: game || null, mapId: scope === 'map' ? mapId : null, players });
		});

		app.get('/api/party/state', optionalAuth, (req, res) => {
			const game = req.query.game;
			const gs = game ? this.gameservers.get(game) : null;
			const state = gs && req.auth?.accountId
				? gs.partyManager.getClientStateByAccountId(req.auth.accountId)
				: { selfId: null, isInParty: false, isLeader: false, members: [], invites: [] };
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.set('Pragma', 'no-cache');
			res.set('Expires', '0');
			res.json(state);
		});

		app.get('/api/friends', (req, res) => {
			res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.set('Pragma', 'no-cache');
			res.set('Expires', '0');
			res.json({ friends: [] });
		});

		app.get('/games/:gameId/index.json', (req, res, next) => {
			const gameId = req.params.gameId;
			if (!this.#isValidGame(gameId)) return next();

			const indexPath = path.join(this.#frontendPath, 'games', gameId, 'index.json');
			fs.readFile(indexPath, 'utf8', (readError, contents) => {
				if (readError) {
					if (readError.code === 'ENOENT') return next();
					LogHelper.warn(`Could not read game index for ${gameId}: ${readError.message}`);
					return res.status(500).type('text/plain').send('Could not read game index');
				}

				let gameIndex;
				try {
					gameIndex = JSON.parse(contents);
				} catch (parseError) {
					LogHelper.warn(`Could not parse game index for ${gameId}: ${parseError.message}`);
					return res.status(500).type('text/plain').send('Could not parse game index');
				}

				try {
					const customCharsets = getCustomCharsets(
						path.join(this.#frontendPath, 'CustomCharSets')
					);
					Object.assign(gameIndex.cache.charset, customCharsets);
				} catch (error) {
					LogHelper.warn(`Could not add custom charsets to game ${gameId}: ${error.message}`);
					return res.status(500).type('text/plain').send('Could not process game index');
				}

				res.json(gameIndex);
			});
		});

		app.get('/api/customcharsets', (req, res) => {
			try {
				const charsets = getCustomCharsets(
					path.join(this.#frontendPath, 'CustomCharSets')
				);
				res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
				res.set('Pragma', 'no-cache');
				res.set('Expires', '0');
				res.json(charsets);
			} catch (error) {
				LogHelper.warn(`Could not list custom charsets: ${error.message}`);
				res.status(500).type('text/plain').send('Could not list custom charsets');
			}
		});

		app.get('/games/:gameId/CharSet/:filename', (req, res, next) => {
			const gameId = req.params.gameId;
			if (!this.#isValidGame(gameId)) return next();

			const filename = req.params.filename;
			if (path.basename(filename) !== filename || filename.includes('\\')) return next();
			const gameCharsetPath = path.join(this.#frontendPath, 'games', gameId, 'CharSet', filename);
			try {
				if (fs.statSync(gameCharsetPath).isFile()) return next();
			} catch (error) {
				if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
					LogHelper.warn(`Could not check game charset ${gameId}/${filename}: ${error.message}`);
					return res.status(500).type('text/plain').send('Could not read game charset');
				}
			}

			// With a root, only the part below it is checked for dot folders and "..".
			res.sendFile(`CustomCharSets/${req.params.filename}`, { root: this.#frontendPath });
		});

		// Account info page: /account (own) and /account/<id> (public profile)
		app.get(['/account', '/account/'], (req, res) => {
			res.sendFile('account.html', { root: this.#frontendPath });
		});
		app.get('/account/:id', (req, res) => {
			res.sendFile('account.html', { root: this.#frontendPath });
		});
		app.get(['/friends', '/friends/'], (req, res) => {
			res.sendFile('friends.html', { root: this.#frontendPath });
		});
		app.get('/friends/:id', (req, res) => {
			res.sendFile('friends.html', { root: this.#frontendPath });
		});

		// Dedicated game page: /<game>/ or /<game>
		app.get(/^\/([^/]+)\/?$/, (req, res, next) => {
			const gameName = decodeURIComponent(req.params[0]);
			// Let express.static handle real files (e.g. /easyrpg-player.html).
			if (path.extname(gameName)) {
				return next();
			}
			if (this.#isValidGame(gameName)) {
				res.vary('User-Agent');
				res.vary('Sec-CH-UA-Mobile');
				const page = selectGamePage(
					req.get('user-agent'),
					req.get('sec-ch-ua-mobile')
				);
				return res.sendFile(page, { root: this.#frontendPath });
			}
			res.status(404).type('text/plain').send('Game not found');
		});

		// Versioned EasyRPG player assets (must run before express.static).
		app.use(createPlayerAssetsRouter(this.#frontendPath));

		// Static files: express.static handles index.html at / and everything else.
		app.use(express.static(this.#frontendPath));

		return app;
	}

	// A hidden browser tab pauses the game, so it sends nothing. If nobody else on
	// the map moves either, the connection has no traffic, and proxies in front of
	// the server (Cloudflare closes WebSockets after 100 seconds without traffic)
	// drop it. A ping every few seconds keeps it alive: browsers answer pings on
	// their own, even for background tabs.
	#startKeepAlive(seconds) {
		if (!(seconds > 0)) return;
		this.#keepAliveTimer = setInterval(() => {
			for (const client of Object.values(this.#clients)) {
				const ws = client.ws;
				if (ws && ws.readyState === WebSocket.OPEN) {
					try { ws.ping(); } catch (_) { /* closing */ }
				}
			}
		}, seconds * 1000);
		this.#keepAliveTimer.unref?.();
	}

	getGameServer(name) {
		let gs = this.gameservers.get(name);
		if(!gs) {
			gs = new GameServer(name, this);
			this.gameservers.set(name, gs);
		}
		return gs;
	}

	onConnect(client, request) {
		let mclient = new MClient(client, request, this);
		this.#clients[mclient.connectionId] = mclient;
		client.on('close', ()=>this.onClose(mclient));
		// Drops the oldest connection of this account / address when the
		// configured concurrent-connection caps would be exceeded.
		this.#connections.register(mclient);
		if(conf.echo) mclient.echoId();
		mclient.sendMDataPackets(this.mdata.getFull());
		client.onmessage = (req)=>this.onMessage(mclient, req);
	}

	#dropClient(oldClient, reason) {
		const limit = reason === 'account' ? 'account connection limit' : 'IP connection limit';
		LogHelper.warn(`Dropping connection ${oldClient.connectionId} (${limit} reached by a newer connection)`);
		const ws = oldClient.ws;
		if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
			try {
				ws.close(4001, 'Replaced by a newer connection');
			} catch (error) {
				LogHelper.warn(`Failed to drop connection ${oldClient.connectionId}: ${error.message}`);
			}
		}
	}

	onMessage(client, req) {
		let data = req.data;
		if(typeof data === "string") return;
		if (!Buffer.isBuffer(data) || data.length === 0) {
			LogHelper.warn(`Client ${client.connectionId} sent an empty or invalid packet`);
			return;
		}
		let type = data.readUint8(0);
		switch(type) {
			case 0:
			    // Map join/change packets must also be accepted from banned
			    // clients: a banned client stays joined to its map (invisibly
			    // to the other players) so it keeps receiving their packets.
			    this.onMapPacket(client, data)
			break;

			case 1:
			    if(client.isBanned) return;
			    if(client.map)
			        client.map.processPacket(client, data.slice(1));
			break;
			case 2:
				this.#onAuthUpdatePacket(client, data);
			break;
			default:
			    
			break;
		}
	}

	#onAuthUpdatePacket(client, data) {
		const tokenBytes = data.subarray(1);
		if (tokenBytes.length > MAX_AUTH_TOKEN_BYTES) {
			LogHelper.warn(`Rejected oversized auth update from client ${client.connectionId}`);
			return;
		}

		const token = tokenBytes.toString('utf8');
		const session = token ? validateSession(token) : null;
		if (token && !session) {
			LogHelper.warn(`Invalid auth update from client ${client.connectionId}`);
		}

		const nextAccountId = session?.accountId ?? null;
		const accountChanged = nextAccountId !== client.accountId;
		if (accountChanged) {
			this.#connections.unregister(client);
		}

		client.updateAuthSession(session);

		if (accountChanged) {
			this.#connections.register(client);
		}

		LogHelper.log(
			`Updated WebSocket identity: connectionId=${client.connectionId}, accountId=${client.accountId || 'anonymous'}`
		);
	}

	onMapPacket(client, data) {
		if(data.length == 3) {
			let mapId = data.readUInt16LE(1);
			if(!client.map || (client.map.id != mapId))
			    client.map = client.game.getMap(mapId);
			else
			    LogHelper.warn("Client tries to join the same map that it is already in");
		}
		else
			LogHelper.warn("Invalid map change packet");
	}

	onClose(client) {
		this.#connections.unregister(client);
		delete this.#clients[client.connectionId];
		client.game.disconnectClient(client);
		if(!client.game.clientsCount) this.gameservers.delete(client.game.name);
		LogHelper.log(`Client ${client.connectionId} closed connection.`);
	}

	broadcastMData(mdataSlots) {
		for(let c in this.#clients) {
			this.#clients[c].sendMDataPackets(mdataSlots);
		}
	}

	close(callback = () => {}) {
		clearInterval(this.#keepAliveTimer);
		clearInterval(this.#dailyQuestTimer);
		for (const client of Object.values(this.#clients)) {
			try { client.ws.terminate(); } catch (_) { /* already gone */ }
		}
		this.#host.close(() => {
			this.#httpServer.closeAllConnections?.();
			this.#httpServer.close(() => callback());
		});
	}
}

module.exports = MainServer;