'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const GameServer = require('../server/gameserver');
const {
	PARTY_SYNC_SLOT,
	PARTY_ITEM_USE_SLOT,
	BATTLE_START_SLOT,
	BATTLE_ACTION_SLOT,
	BATTLE_LEAVE_SLOT,
	BATTLE_ATB_SLOT,
	BATTLE_LEAVE_REASON,
} = require('../server/modules/party');

function createMockClient(gameServer, { connectionId, accountId, username, mapId = 1 }) {
	const systemMessages = [];
	const mdataPackets = [];
	const client = {
		connectionId,
		accountId,
		accountType: accountId ? 'registered' : 'anonymous',
		username,
		map: { id: mapId, disconnectClient() {} },
		game: gameServer,
		mdata: { getFull: () => [] },
		systemMessages,
		mdataPackets,
		sendSystemMessage(msg) {
			systemMessages.push(msg);
		},
		sendMDataPackets(packets) {
			const list = Array.isArray(packets) ? packets : [packets];
			for (const p of list) {
				if (p) mdataPackets.push(p);
			}
		},
	};
	gameServer.clients[connectionId] = client;
	gameServer.clientsCount++;
	return client;
}

function lastPartySync(client) {
	const packets = client.mdataPackets.filter((p) => p.slot === PARTY_SYNC_SLOT);
	if (packets.length === 0) return null;
	const buf = packets[packets.length - 1].blob;
	const leaderId = buf.readBigUInt64LE(0);
	const count = buf.readUInt8(8);
	const members = [];
	for (let i = 0; i < count; i++) {
		members.push(buf.readBigUInt64LE(9 + i * 8));
	}
	const inviteOffset = 9 + count * 8;
	const inviteCount = buf.readUInt8(inviteOffset);
	const invites = [];
	for (let i = 0; i < inviteCount; i++) {
		invites.push(buf.readBigUInt64LE(inviteOffset + 1 + i * 8));
	}
	return { leaderId, members, invites };
}

test('party invite, accept, list, promote, remove, and auto-disband', () => {
	const gs = new GameServer('testgame', {});
	const alice = createMockClient(gs, { connectionId: 1, accountId: 101, username: 'Alice' });
	const bob = createMockClient(gs, { connectionId: 2, accountId: 102, username: 'Bob' });
	const charlie = createMockClient(gs, { connectionId: 3, accountId: 103, username: 'Charlie' });

	// Raw username is rejected (user ID only)
	gs.partyManager.handleChatCommand(alice, '[party]invite Bob');
	assert.match(alice.systemMessages.at(-1), /No player with user ID/i);

	// Alice invites Bob by ID
	assert.equal(gs.partyManager.handleChatCommand(alice, '[party]invite 102'), true);
	assert.match(alice.systemMessages.at(-1), /invitation sent to Bob/i);
	assert.match(bob.systemMessages.at(-1), /Alice invited you/i);
	assert.deepEqual(lastPartySync(alice), { leaderId: 101n, members: [101n], invites: [] });
	assert.deepEqual(lastPartySync(bob), { leaderId: 0n, members: [], invites: [101n] });

	// Bob accepts Alice's invite
	gs.partyManager.handleChatCommand(bob, '[party]accept 101');
	assert.deepEqual(lastPartySync(alice), { leaderId: 101n, members: [101n, 102n], invites: [] });
	assert.deepEqual(lastPartySync(bob), { leaderId: 101n, members: [101n, 102n], invites: [] });

	// Any party member (non-leader Bob) can invite Charlie
	gs.partyManager.handleChatCommand(bob, '[party]invite 103');
	assert.match(bob.systemMessages.at(-1), /invitation sent to Charlie/i);
	gs.partyManager.handleChatCommand(charlie, '[party]accept 102');
	assert.deepEqual(lastPartySync(charlie), { leaderId: 101n, members: [101n, 102n, 103n], invites: [] });

	// List shows leader
	gs.partyManager.handleChatCommand(bob, '[party]list');
	assert.equal(
		bob.systemMessages.at(-1),
		'Party members (3): Alice (Leader), Bob, Charlie'
	);

	// Promote Bob
	gs.partyManager.handleChatCommand(alice, '[party]promote 102');
	assert.deepEqual(lastPartySync(alice), { leaderId: 102n, members: [101n, 102n, 103n], invites: [] });

	// New leader Bob removes Charlie
	gs.partyManager.handleChatCommand(bob, '[party]remove 103');
	assert.deepEqual(lastPartySync(charlie), { leaderId: 0n, members: [], invites: [] });
	assert.deepEqual(lastPartySync(bob), { leaderId: 102n, members: [101n, 102n], invites: [] });

	// Bob removes Alice -> only 1 left -> auto-disbands
	gs.partyManager.handleChatCommand(bob, '[party]remove 101');
	assert.deepEqual(lastPartySync(alice), { leaderId: 0n, members: [], invites: [] });
	assert.deepEqual(lastPartySync(bob), { leaderId: 0n, members: [], invites: [] });
	assert.equal(gs.partyManager.getPartyForClient(bob), null);
});

test('accepting a new invite leaves current party and leader leave picks random new leader', () => {
	const gs = new GameServer('testgame', {});
	const alice = createMockClient(gs, { connectionId: 1, accountId: 101, username: 'Alice' });
	const bob = createMockClient(gs, { connectionId: 2, accountId: 102, username: 'Bob' });
	const charlie = createMockClient(gs, { connectionId: 3, accountId: 103, username: 'Charlie' });
	const dave = createMockClient(gs, { connectionId: 4, accountId: 104, username: 'Dave' });

	gs.partyManager.handleChatCommand(alice, '[party]invite 102');
	gs.partyManager.handleChatCommand(bob, '[party]accept 101');
	gs.partyManager.handleChatCommand(alice, '[party]invite 103');
	gs.partyManager.handleChatCommand(charlie, '[party]accept 101');

	// Leader Alice leaves -> Bob or Charlie becomes leader
	gs.partyManager.handleChatCommand(alice, '[party]leave');
	const partyAfterLeave = gs.partyManager.getPartyForClient(bob);
	assert.ok(partyAfterLeave);
	assert.equal(partyAfterLeave.members.length, 2);
	assert.ok(
		partyAfterLeave.leader.connectionId === bob.connectionId ||
		partyAfterLeave.leader.connectionId === charlie.connectionId
	);

	// Dave invites Charlie; Charlie accepts -> leaves Bob's party -> Bob's party auto-disbands
	gs.partyManager.handleChatCommand(dave, '[party]invite 103');
	gs.partyManager.handleChatCommand(charlie, '[party]accept 104');
	assert.equal(gs.partyManager.getPartyForClient(bob), null);
	assert.deepEqual(lastPartySync(bob), { leaderId: 0n, members: [], invites: [] });
	assert.deepEqual(lastPartySync(charlie), { leaderId: 104n, members: [104n, 103n], invites: [] });

	// Leader Dave disbands
	gs.partyManager.handleChatCommand(dave, '[party]disband');
	assert.equal(gs.partyManager.getPartyForClient(dave), null);
	assert.equal(gs.partyManager.getPartyForClient(charlie), null);
});

test('multiplayer battle joins same-map party members and handles host disconnect', () => {
	const gs = new GameServer('testgame', {});
	const alice = createMockClient(gs, { connectionId: 1, accountId: 101, username: 'Alice', mapId: 5 });
	const bob = createMockClient(gs, { connectionId: 2, accountId: 102, username: 'Bob', mapId: 5 });
	const charlie = createMockClient(gs, { connectionId: 3, accountId: 103, username: 'Charlie', mapId: 9 });

	gs.partyManager.handleChatCommand(alice, '[party]invite 102');
	gs.partyManager.handleChatCommand(bob, '[party]accept 101');
	gs.partyManager.handleChatCommand(alice, '[party]invite 103');
	gs.partyManager.handleChatCommand(charlie, '[party]accept 101');

	// Alice starts a battle on map 5
	const startBuf = Buffer.alloc(89);
	startBuf.writeInt32LE(12, 12); // troopId = 12
	gs.partyManager.handlePacket(alice, BATTLE_START_SLOT, startBuf);

	// Alice and Bob get BATTLE_START_SLOT; Charlie (on map 9) does not
	const aliceStart = alice.mdataPackets.find((p) => p.slot === BATTLE_START_SLOT);
	const bobStart = bob.mdataPackets.find((p) => p.slot === BATTLE_START_SLOT);
	const charlieStart = charlie.mdataPackets.find((p) => p.slot === BATTLE_START_SLOT);
	assert.ok(aliceStart);
	assert.ok(bobStart);
	assert.equal(charlieStart, undefined);

	const battleId = aliceStart.blob.readUInt32LE(0);
	assert.ok(battleId > 0);
	assert.equal(aliceStart.blob.readBigUInt64LE(4), 101n); // hostId = Alice
	assert.equal(aliceStart.blob.readUInt8(88), 2); // 2 participants

	// Enemy AI action from non-host Bob is rejected; from host Alice is relayed
	const enemyAction = Buffer.alloc(34);
	enemyAction.writeUInt32LE(battleId, 0);
	enemyAction.writeUInt8(1, 13); // isEnemy = 1
	gs.partyManager.handlePacket(bob, BATTLE_ACTION_SLOT, enemyAction);
	assert.equal(alice.mdataPackets.some((p) => p.slot === BATTLE_ACTION_SLOT), false);

	gs.partyManager.handlePacket(alice, BATTLE_ACTION_SLOT, enemyAction);
	assert.equal(bob.mdataPackets.some((p) => p.slot === BATTLE_ACTION_SLOT), true);

	// Host Alice disconnects mid-battle -> Bob receives BATTLE_LEAVE with newHostId = 102n
	gs.disconnectClient(alice);
	const leavePacket = bob.mdataPackets.find((p) => p.slot === BATTLE_LEAVE_SLOT);
	assert.ok(leavePacket);
	assert.equal(leavePacket.blob.readUInt32LE(0), battleId);
	assert.equal(leavePacket.blob.readBigUInt64LE(4), 101n); // leftPlayerId
	assert.equal(leavePacket.blob.readBigUInt64LE(12), 102n); // newHostId
	assert.equal(leavePacket.blob.readUInt8(20), BATTLE_LEAVE_REASON.disconnected);

	// Charlie moves to map 5 -> auto-joins ongoing battle
	charlie.map = { id: 5, disconnectClient() {} };
	gs.partyManager.handleMapJoin(charlie);
	const charlieLateJoin = charlie.mdataPackets.find((p) => p.slot === BATTLE_START_SLOT);
	assert.ok(charlieLateJoin);
	assert.equal(charlieLateJoin.blob.readUInt32LE(0), battleId);
	assert.equal(charlieLateJoin.blob.readUInt8(88), 2); // Bob + Charlie
});

test('partyManager.getClientStateByAccountId returns members and pending invites', () => {
	const gs = new GameServer('testgame', {});
	const alice = createMockClient(gs, { connectionId: 1, accountId: 101, username: 'Alice' });
	const bob = createMockClient(gs, { connectionId: 2, accountId: 102, username: 'Bob' });

	gs.partyManager.handleChatCommand(alice, '[party]invite 102');

	const aliceState = gs.partyManager.getClientStateByAccountId(101);
	assert.equal(aliceState.isInParty, true);
	assert.equal(aliceState.isLeader, true);
	assert.equal(aliceState.members.length, 1);
	assert.equal(aliceState.invites.length, 0);

	const bobState = gs.partyManager.getClientStateByAccountId(102);
	assert.equal(bobState.isInParty, false);
	assert.equal(bobState.invites.length, 1);
	assert.equal(bobState.invites[0].id, '101');
	assert.equal(bobState.invites[0].name, 'Alice');
});

test('non-party and non-host exploit packets are rejected', () => {
	const gs = new GameServer('testgame', {});
	const alice = createMockClient(gs, { connectionId: 1, accountId: 101, username: 'Alice', mapId: 5 });
	const bob = createMockClient(gs, { connectionId: 2, accountId: 102, username: 'Bob', mapId: 5 });
	const eve = createMockClient(gs, { connectionId: 3, accountId: 103, username: 'Eve', mapId: 5 });

	// Eve is NOT in Alice/Bob's party
	gs.partyManager.handleChatCommand(alice, '[party]invite 102');
	gs.partyManager.handleChatCommand(bob, '[party]accept 101');

	// Eve cannot spoof PARTY_SYNC_SLOT
	assert.equal(gs.partyManager.isPartySlot(PARTY_SYNC_SLOT), true);
	gs.partyManager.handlePacket(eve, PARTY_SYNC_SLOT, Buffer.alloc(18));

	// Eve cannot send PARTY_ITEM_USE_SLOT to Alice
	const itemUse = Buffer.alloc(14);
	itemUse.writeBigUInt64LE(101n, 0);
	itemUse.writeInt32LE(1, 9);
	gs.partyManager.handlePacket(eve, PARTY_ITEM_USE_SLOT, itemUse);
	assert.equal(alice.mdataPackets.some((p) => p.slot === PARTY_ITEM_USE_SLOT), false);

	// Alice & Bob start a battle
	const startBuf = Buffer.alloc(89);
	startBuf.writeInt32LE(12, 12);
	gs.partyManager.handlePacket(alice, BATTLE_START_SLOT, startBuf);
	const aliceStart = alice.mdataPackets.find((p) => p.slot === BATTLE_START_SLOT);
	const battleId = aliceStart.blob.readUInt32LE(0);

	// Eve cannot inject BATTLE_ACTION_SLOT or BATTLE_ATB_SLOT into Alice/Bob's battle
	const spoofAction = Buffer.alloc(34);
	spoofAction.writeUInt32LE(battleId, 0);
	spoofAction.writeBigUInt64LE(101n, 4);
	gs.partyManager.handlePacket(eve, BATTLE_ACTION_SLOT, spoofAction);
	assert.equal(bob.mdataPackets.some((p) => p.slot === BATTLE_ACTION_SLOT), false);

	// Bob (in party, non-host) cannot forge Alice's actorOwnerId or send BATTLE_ATB_SLOT
	const forgedAction = Buffer.alloc(34);
	forgedAction.writeUInt32LE(battleId, 0);
	forgedAction.writeBigUInt64LE(101n, 4); // Bob pretending to be Alice
	gs.partyManager.handlePacket(bob, BATTLE_ACTION_SLOT, forgedAction);
	assert.equal(alice.mdataPackets.some((p) => p.slot === BATTLE_ACTION_SLOT), false);

	const atbBuf = Buffer.alloc(6 + 8);
	atbBuf.writeUInt32LE(battleId, 0);
	atbBuf.writeUInt8(1, 4);
	atbBuf.writeUInt8(1, 5);
	gs.partyManager.handlePacket(bob, BATTLE_ATB_SLOT, atbBuf);
	assert.equal(alice.mdataPackets.some((p) => p.slot === BATTLE_ATB_SLOT), false);

	// Host Alice's ATB sync reaches Bob
	gs.partyManager.handlePacket(alice, BATTLE_ATB_SLOT, atbBuf);
	assert.equal(bob.mdataPackets.some((p) => p.slot === BATTLE_ATB_SLOT), true);
});
