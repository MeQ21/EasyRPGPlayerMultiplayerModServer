const MData = require("../multplayerdata/mdata");
const MapServer = require("./mapserver");
const { PartyManager } = require("./modules/party");

class GameServer {
	mainserver;
	mapservers;
	clients;
	clientsCount;
	name;
	mdata;
	partyManager;
	constructor(name, server) {
		this.clients = {};
		this.clientsCount = 0;
		this.name = name;
		this.mainserver = server;
		this.mdata = new MData();
		this.mapservers = [];
		this.partyManager = new PartyManager(this);
	}

	connectClient(client) {
		this.clients[client.connectionId] = client;
		this.clientsCount++;
		client.sendMDataPackets(this.mdata.getFull());
	}

	disconnectClient(client) {
		// A dropped connection can report its close more than once (eviction
		// plus the socket finally closing); only the first one counts.
		if (!this.clients[client.connectionId]) return;
		this.partyManager.handleDisconnect(client);
		delete this.clients[client.connectionId];
		if(client.map) {
			client.map.disconnectClient(client);
		}
		this.clientsCount--;
	}

	broadcastMData(mdataSlots) {
		for(let c in this.clients) {
			this.clients[c].sendMDataPackets(mdataSlots);
		}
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