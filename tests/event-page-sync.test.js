const assert = require('node:assert/strict');
const test = require('node:test');
const MapServer = require('../server/mapserver');
const { EVENT_PAGE_SYNC_SLOT } = require('../client/mdata-encoding');
const MData = require('../multplayerdata/mdata');

function createMapServer() {
	const game = {
		mainserver: {
			handleMapJoin() {},
			handleMapOccupancyChange() {},
		},
		removeEmptyMap() {},
	};
	const map = new MapServer(7, game);
	map.npcSync = null;
	return map;
}

function createClient(connectionId) {
	return {
		connectionId,
		isBanned: false,
		mdata: { getFull: () => [] },
		received: [],
		sendInMapPacket() {},
		sendConnectPacket() {},
		sendMDataPackets(packets) {
			this.received.push(...(Array.isArray(packets) ? packets : [packets]));
		},
	};
}

test('map server validates, caches, broadcasts, and replays event page sync state', () => {
	const map = createMapServer();
	const sender = createClient('sender');
	const receiver = createClient('receiver');
	map.connectClient(sender);
	map.connectClient(receiver);
	const state = Buffer.from([4, 0, 3, 0]);

	map.processDataPacket(sender, {
		flags: { broadcastForMap: true },
		slot: EVENT_PAGE_SYNC_SLOT,
		data: state,
	});

	assert.equal(map.eventPageSyncState.size, 1);
	const cached = map.eventPageSyncState.get(4);
	assert.equal(cached.scope, MData.scope.map);
	assert.equal(cached.owner, null);
	assert.deepEqual(cached.blob, state);
	assert.equal(sender.received.length, 0);
	assert.equal(receiver.received.length, 1);
	assert.equal(receiver.received[0].slot, EVENT_PAGE_SYNC_SLOT);

	const newcomer = createClient('newcomer');
	map.connectClient(newcomer);
	assert.equal(newcomer.received.length, 1);
	assert.equal(newcomer.received[0].slot, EVENT_PAGE_SYNC_SLOT);
	assert.deepEqual(newcomer.received[0].blob, state);

	map.processDataPacket(sender, {
		flags: { broadcastForMap: false },
		slot: EVENT_PAGE_SYNC_SLOT,
		data: Buffer.from([5, 0, 2, 0]),
	});
	map.processDataPacket(sender, {
		flags: { broadcastForMap: true },
		slot: EVENT_PAGE_SYNC_SLOT,
		data: Buffer.from([0, 0, 2, 0]),
	});
	map.processDataPacket(sender, {
		flags: { broadcastForMap: true },
		slot: EVENT_PAGE_SYNC_SLOT,
		data: Buffer.from([5, 0, 2]),
	});
	assert.equal(map.eventPageSyncState.size, 1);
});

test('map server clears event page state when its final player leaves', () => {
	const map = createMapServer();
	const client = {
		connectionId: 'last-player',
		isBanned: false,
		...createClient('last-player'),
	};
	map.connectClient(client);
	map.eventPageSyncState.set(1, {});

	map.disconnectClient(client);
	assert.equal(map.eventPageSyncState.size, 0);
});
