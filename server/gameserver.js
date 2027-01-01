const MData = require("../multplayerdata/mdata");
const MapServer = require("./mapserver");
const { PartyManager } = require("./modules/party");
const {
	MAX_PLAYER_ID,
	SYSTEM_PLAYER_ID,
	VARIABLE_SYNC_SLOT,
	SWITCH_SYNC_SLOT,
	SYNC_RULES_UPDATE_SLOT,
	MAX_SYNC_ID,
} = require("../client/mdata-encoding");

class GameServer {
	mainserver;
	mapservers;
	clients;
	clientsCount;
	name;
	mdata;
	partyManager;
	variableSyncState;
	switchSyncState;
	// Short player ids (1 to 0xffff) of the connected clients: packets name players by these
	// instead of their 8 byte account ids. 0 is the server itself (system messages).
	#playerIds = new Map();
	constructor(name, server) {
		this.clients = {};
		this.clientsCount = 0;
		this.name = name;
		this.mainserver = server;
		this.mdata = new MData();
		this.variableSyncState = new Map();
		this.switchSyncState = new Map();
		this.mapservers = [];
		this.partyManager = new PartyManager(this);
	}

	connectClient(client) {
		const playerId = this.#freePlayerId();
		if (playerId === null) return false;
		this.clients[client.connectionId] = client;
		this.clientsCount++;
		this.#playerIds.set(playerId, client);
		client.playerId = playerId;
		// The newcomer learns everyone's id, the others learn the newcomer's, before any data
		client.sendPlayerIds([...this.#playerIds.values()]);
		this.announcePlayer(client);
		client.sendMDataPackets(this.mdata.getFull());
		const syncState = this.getVariableSwitchSyncState();
		if (syncState.length > 0) client.sendMDataPackets(syncState);
		return true;
	}

	// Lowest free id: an id can be given again right after its player leaves, because every
	// receiver gets the new owner's id before any of the new owner's data
	#freePlayerId() {
		for (let id = 1; id <= MAX_PLAYER_ID; id++) {
			if (!this.#playerIds.has(id)) return id;
		}
		return null;
	}

	/** Tells the other clients of this game which account the client's id belongs to. */
	announcePlayer(client) {
		for (const other of this.#playerIds.values()) {
			if (other !== client) other.sendPlayerIds([client]);
		}
	}

	/** Short id to name the owner of data sent to clients of this game, null if it has none. */
	playerIdOf(owner) {
		// Data the server makes itself has no client as owner
		if (!owner || owner.connectionId === undefined) return SYSTEM_PLAYER_ID;
		return this.clients[owner.connectionId] === owner ? owner.playerId : null;
	}

	disconnectClient(client) {
		// A dropped connection can report its close more than once (eviction
		// plus the socket finally closing); only the first one counts.
		if (!this.clients[client.connectionId]) return;
		this.partyManager.handleDisconnect(client);
		delete this.clients[client.connectionId];
		if (this.#playerIds.get(client.playerId) === client) this.#playerIds.delete(client.playerId);
		if(client.map) {
			client.map.disconnectClient(client);
		}
		this.clientsCount--;
		if (this.clientsCount === 0) {
			this.variableSyncState.clear();
			this.switchSyncState.clear();
		}
	}

	broadcastMData(mdataSlots) {
		for(let c in this.clients) {
			this.clients[c].sendMDataPackets(mdataSlots);
		}
	}

	handleVariableSwitchSync(slot, data) {
		if (!Buffer.isBuffer(data) || (slot !== VARIABLE_SYNC_SLOT && slot !== SWITCH_SYNC_SLOT)) {
			return false;
		}
		const expectedLength = slot === VARIABLE_SYNC_SLOT ? 6 : 3;
		if (data.length !== expectedLength) {
			return false;
		}
		const id = data.readUInt16LE(0);
		if (id < 1 || id > MAX_SYNC_ID || (slot === SWITCH_SYNC_SLOT && data[2] > 1)) {
			return false;
		}
		const stored = Buffer.from(data);
		const state = MData.make(null, slot, stored, MData.scope.game);
		(slot === VARIABLE_SYNC_SLOT ? this.variableSyncState : this.switchSyncState).set(id, state);
		this.broadcastMData(state);
		return true;
	}

	getVariableSwitchSyncState() {
		return [...this.variableSyncState.values(), ...this.switchSyncState.values()];
	}

	broadcastSyncRulesUpdate(updatedAt) {
		const update = MData.make(
			null,
			SYNC_RULES_UPDATE_SLOT,
			Buffer.from(JSON.stringify({ updatedAt }), "utf8"),
			MData.scope.game
		);
		this.broadcastMData(update);
	}

	getMap(id) {
		if(!this.mapservers[id])
			this.mapservers[id] = new MapServer(id, this); 
		return this.mapservers[id];
	}

	getPlayerList() {
		const players = [];
		for(let id in this.clients) {
			const client = this.clients[id];
			players.push({
				id: client.accountId ? String(client.accountId) : `conn-${client.connectionId}`,
				name: client.username || null,
				accountType: client.accountType || 'anonymous'
			});
		}
		return players;
	}

	getMapPlayerList(mapId) {
		const map = this.mapservers[mapId];
		if(!map) return [];
		const players = [];
		for(let id in map.clients) {
			const client = map.clients[id];
			players.push({
				id: client.accountId ? String(client.accountId) : `conn-${client.connectionId}`,
				name: client.username || null,
				accountType: client.accountType || 'anonymous'
			});
		}
		return players;
	}

	removeEmptyMap(mapServer) {
		if (mapServer.clientCount === 0 && this.mapservers[mapServer.id] === mapServer) {
			delete this.mapservers[mapServer.id];
		}
	}
}

module.exports = GameServer;