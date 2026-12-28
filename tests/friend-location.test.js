const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const databasePath = path.join(os.tmpdir(), `easyrpg-friend-location-${process.pid}.db`);
process.env.AUTH_DB_PATH = databasePath;

const { readPosition, getPlayerLocation } = require('../server/player-location');
const createFriendsRouter = require('../server/friends-routes');
const { areFriends, db } = require('../server/database');

function createAccount(id) {
	db.prepare(`
		INSERT INTO accounts (id, account_type, created_at, last_activity_at)
		VALUES (?, 'guest', ?, ?)
	`).run(id, Date.now(), Date.now());
}

test.after(() => {
	db.close();
	for (const suffix of ['', '-shm', '-wal']) {
		fs.rmSync(`${databasePath}${suffix}`, { force: true });
	}
});

// Position update payload as the game packs it (OPositionPacket): x 9 bits, y 9 bits, cover,
// facing, transparency
function positionPayload(x, y, covered = 0, facing = 2, transparency = 0) {
	const part0 = x | ((y & 0x7f) << 9);
	const part1 = (y >> 7) | (covered << 2) | (facing << 3) | (transparency << 5);
	return Buffer.from([part0 & 0xff, part0 >> 8, part1]);
}

// A connected player as the server keeps it: its map and its saved data packets
function connectedClient(accountId, game, mapId, position) {
	const saved = [];
	if (position) saved[0] = { slot: 0, blob: positionPayload(position.x, position.y) };
	return { accountId, game, map: { id: mapId }, mdata: { getFull: () => saved } };
}

test('the location is read from the last position update the server keeps', () => {
	assert.deepEqual(readPosition(positionPayload(300, 450, 1, 3, 7)), { x: 300, y: 450 });
	assert.deepEqual(readPosition(positionPayload(0, 0)), { x: 0, y: 0 });
	assert.deepEqual(readPosition(positionPayload(511, 511)), { x: 511, y: 511 });
	assert.equal(readPosition(Buffer.from([1, 2])), null);
	assert.deepEqual(getPlayerLocation(connectedClient('1', null, 42, { x: 12, y: 34 })), { mapId: 42, x: 12, y: 34 });
	// No position yet, or not on a map
	assert.equal(getPlayerLocation(connectedClient('1', null, 42, null)), null);
	assert.equal(getPlayerLocation({ ...connectedClient('1', null, 42, { x: 1, y: 1 }), map: null }), null);
});

test('friend location lookup is available only to accepted friends', () => {
	createAccount('101');
	createAccount('202');
	createAccount('303');
	db.prepare(`
		INSERT INTO friendships (requester_id, addressee_id, status, created_at, updated_at)
		VALUES ('101', '202', 'accepted', ?, ?)
	`).run(Date.now(), Date.now());
	db.prepare(`
		INSERT INTO friendships (requester_id, addressee_id, status, created_at, updated_at)
		VALUES ('101', '303', 'pending', ?, ?)
	`).run(Date.now(), Date.now());

	assert.equal(areFriends('101', '202'), true);
	assert.equal(areFriends('202', '101'), true);
	assert.equal(areFriends('101', '303'), false);

	let lookupCount = 0;
	const router = createFriendsRouter({
		getFriendLocation: () => {
			lookupCount++;
			return { mapId: 7, x: 8, y: 9 };
		},
	});
	const route = router.stack.find((layer) => layer.route?.path === '/friends/:id/location').route;
	const endpoint = route.stack.at(-1).handle;
	function request(accountId) {
		return { auth: { accountId }, params: { id: '202' }, query: { game: 'game-a' } };
	}
	function response() {
		return {
			statusCode: 200,
			status(code) {
				this.statusCode = code;
				return this;
			},
			set() {
				return this;
			},
			json(data) {
				this.body = data;
				return this;
			},
		};
	}

	const friendResponse = response();
	endpoint(request('101'), friendResponse);
	assert.deepEqual(friendResponse.body, { mapId: 7, x: 8, y: 9 });

	const nonFriendResponse = response();
	nonFriendResponse.status = function (code) {
		this.statusCode = code;
		return this;
	};
	endpoint({ ...request('303'), params: { id: '101' } }, nonFriendResponse);
	assert.equal(nonFriendResponse.statusCode, 404);
	assert.equal(lookupCount, 1);
});

test('friend location works while either player also has other games open', () => {
	const MainServer = require('../server/mainserver');
	const server = Object.create(MainServer.prototype);
	const gameA = { name: 'game-a' };
	const gameB = { name: 'game-b' };
	// 101 plays game-b and game-a; 202 plays game-b and game-a; 303 plays only game-b.
	// game-b comes first, so a lookup over all games finds everyone there first.
	server.gameservers = new Map([
		['game-b', { clients: {
			1: connectedClient('101', gameB, 1, { x: 1, y: 1 }),
			2: connectedClient('202', gameB, 2, { x: 2, y: 2 }),
			3: connectedClient('303', gameB, 3, { x: 3, y: 3 }),
		} }],
		['game-a', { clients: {
			4: connectedClient('101', gameA, 5, null),
			5: connectedClient('202', gameA, 7, { x: 8, y: 9 }),
			6: connectedClient(null, gameA, 7, null),
		} }],
	]);

	assert.deepEqual(server.getFriendLocation('101', '202', 'game-a'), { mapId: 7, x: 8, y: 9 });
	assert.deepEqual(server.getFriendLocation('101', '202', 'game-b'), { mapId: 2, x: 2, y: 2 });
	// The friend is not in that game, the requester is not in that game, or no such game
	assert.equal(server.getFriendLocation('101', '303', 'game-a'), null);
	assert.equal(server.getFriendLocation('303', '202', 'game-a'), null);
	assert.equal(server.getFriendLocation('101', '202', 'game-c'), null);
	// The friends list gets every game a friend is in
	assert.deepEqual(server.getOnlineGamesByAccountId('202'), ['game-b', 'game-a']);
	assert.deepEqual(server.getOnlineGamesByAccountId('303'), ['game-b']);
	assert.deepEqual(server.getOnlineGamesByAccountId('404'), []);
});
