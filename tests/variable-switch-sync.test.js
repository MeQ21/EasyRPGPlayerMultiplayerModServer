const assert = require('node:assert/strict');
const test = require('node:test');
const GameServer = require('../server/gameserver');
const { VARIABLE_SYNC_SLOT, SWITCH_SYNC_SLOT } = require('../client/mdata-encoding');
const MData = require('../multplayerdata/mdata');

test('game server stores latest valid sync state and replays it to joining clients', () => {
	const game = new GameServer('test-game', {});
	const broadcast = [];
	game.broadcastMData = (state) => broadcast.push(state);
	game.announcePlayer = () => {};

	assert.equal(game.handleVariableSwitchSync(VARIABLE_SYNC_SLOT, Buffer.from([12, 0, 0x78, 0x56, 0x34, 0x12])), true);
	assert.equal(game.handleVariableSwitchSync(SWITCH_SYNC_SLOT, Buffer.from([9, 0, 1])), true);
	assert.equal(game.variableSyncState.get(12).scope, MData.scope.game);
	const cachedSlots = game.getVariableSwitchSyncState().map((entry) => entry.slot);
	assert.deepEqual(cachedSlots, [
		VARIABLE_SYNC_SLOT,
		SWITCH_SYNC_SLOT,
	]);
	assert.equal(broadcast.length, 2);

	const sent = [];
	const newcomer = {
		connectionId: 'newcomer',
		accountId: 123n,
		sendPlayerIds() {},
		sendMDataPackets: (packets) => sent.push(packets),
	};
	assert.equal(game.connectClient(newcomer), true);
	assert.deepEqual(sent[1].map((entry) => entry.slot), cachedSlots);

	assert.equal(game.handleVariableSwitchSync(VARIABLE_SYNC_SLOT, Buffer.from([0, 0, 0, 0, 0, 0])), false);
	assert.equal(game.handleVariableSwitchSync(SWITCH_SYNC_SLOT, Buffer.from([9, 0, 2])), false);
	assert.equal(game.handleVariableSwitchSync(VARIABLE_SYNC_SLOT, Buffer.alloc(5)), false);
});

test('game server clears sync state when its final player disconnects', () => {
	const game = new GameServer('test-game', {});
	const client = { connectionId: 'last-player', playerId: 1 };
	game.clients[client.connectionId] = client;
	game.clientsCount = 1;
	game.partyManager = { handleDisconnect() {} };
	game.variableSyncState.set(1, {});
	game.switchSyncState.set(1, {});

	game.disconnectClient(client);
	assert.equal(game.variableSyncState.size, 0);
	assert.equal(game.switchSyncState.size, 0);
});
