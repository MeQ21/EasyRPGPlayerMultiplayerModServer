const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const databasePath = path.join(os.tmpdir(), `easyrpg-friend-location-${process.pid}.db`);
process.env.AUTH_DB_PATH = databasePath;

const MapServer = require('../server/mapserver');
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

test('friend-location packets are stored by the server and never broadcast', () => {
	const map = new MapServer(42, { clients: {}, mainserver: {} });
	let broadcasts = 0;
	map.broadcastMData = () => broadcasts++;
	const client = {
		accountId: '123',
		connectionId: 5,
		isBanned: false,
		map: { id: 42 },
		friendLocation: null,
	};
	const packet = {
		slot: 1000,
		data: Buffer.from([12, 0, 34, 0]),
		flags: { broadcastForMap: true, broadcastForGame: true, broadcastForServer: true },
	};

	map.processDataPacket(client, packet);

	assert.deepEqual(client.friendLocation, { mapId: 42, x: 12, y: 34 });
	assert.equal(broadcasts, 0);
});

test('friend-location packets from anonymous clients or with invalid coordinates are discarded', () => {
	const map = new MapServer(42, { clients: {}, mainserver: {} });
	let broadcasts = 0;
	map.broadcastMData = () => broadcasts++;
	const anonymous = {
		accountId: null,
		connectionId: 5,
		isBanned: false,
		map: { id: 42 },
		friendLocation: null,
	};
	const invalid = {
		accountId: '123',
		connectionId: 6,
		isBanned: false,
		map: { id: 42 },
		friendLocation: null,
	};

	map.processDataPacket(anonymous, { slot: 1000, data: Buffer.from([1, 0, 2, 0]), flags: { broadcastForMap: true } });
	map.processDataPacket(invalid, { slot: 1000, data: Buffer.from([0, 2, 0, 0]), flags: { broadcastForMap: true } });

	assert.equal(anonymous.friendLocation, null);
	assert.equal(invalid.friendLocation, null);
	assert.equal(broadcasts, 0);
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
