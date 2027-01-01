'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kohaku-sync-rules-'));
process.env.AUTH_DB_PATH = path.join(tempDirectory, 'auth.db');
const { db, getGameSyncRules, setGameSyncRules } = require('../server/database');
const GameServer = require('../server/gameserver');
const { SYNC_RULES_UPDATE_SLOT } = require('../client/mdata-encoding');
const { normalizeSyncRules } = require('../server/sync-rules');
const { after } = test;

after(() => {
	db.close();
	fs.rmSync(tempDirectory, { recursive: true, force: true });
});

function rules(overrides = {}) {
	return {
		version: 1,
		gameId: 'sync-test',
		syncEnabled: true,
		variables: [],
		switches: [],
		mutedVariables: [],
		mutedSwitches: [],
		eventLogging: [],
		eventPageSync: [],
		eventMovementBlacklist: [],
		...overrides,
	};
}

test('server sync rules normalize map scoped movement blacklist entries', () => {
	const normalized = normalizeSyncRules(rules({
		eventMovementBlacklist: [
			{ mapId: 22, eventIds: [11, 3, 11] },
			{ mapId: 4, eventIds: [8] },
			{ mapId: 7, eventIds: [] },
		],
	}), 'sync-test');

	assert.deepEqual(normalized.eventMovementBlacklist, [
		{ mapId: 4, eventIds: [8] },
		{ mapId: 22, eventIds: [3, 11] },
	]);
});

test('older exported rules default to an empty movement blacklist', () => {
	const olderRules = rules();
	delete olderRules.eventMovementBlacklist;
	assert.deepEqual(
		normalizeSyncRules(olderRules, 'sync-test').eventMovementBlacklist,
		[]
	);
});

test('server normalizes event page allowlists and drops legacy unbounded entries', () => {
	const normalized = normalizeSyncRules(rules({
		eventPageSync: [
			{ mapId: 22, events: [{ eventId: 11, pageIds: [5, 0, 5] }] },
			{ mapId: 4, events: [{ eventId: 3, pageIds: [2] }] },
		],
	}), 'sync-test');

	assert.deepEqual(normalized.eventPageSync, [
		{ mapId: 4, events: [{ eventId: 3, pageIds: [2] }] },
		{ mapId: 22, events: [{ eventId: 11, pageIds: [0, 5] }] },
	]);
	assert.deepEqual(
		normalizeSyncRules(rules({
			eventPageSync: [{ mapId: 22, eventIds: [11] }],
		}), 'sync-test').eventPageSync,
		[]
	);
	assert.throws(
		() => normalizeSyncRules(rules({
			eventPageSync: [{ mapId: 22, events: [{ eventId: 11, pageIds: [65536] }] }],
		}), 'sync-test'),
		/invalid page ID/
	);
});

test('server rejects movement event IDs outside the wire range and cross-game uploads', () => {
	assert.throws(
		() => normalizeSyncRules(rules({
			eventMovementBlacklist: [{ mapId: 22, eventIds: [65536] }],
		}), 'sync-test'),
		/invalid event ID/
	);
	assert.throws(
		() => normalizeSyncRules(rules(), 'another-game'),
		/gameId does not match/
	);
});

test('per-game sync rules persist and game servers broadcast live update markers', () => {
	const config = normalizeSyncRules(rules({
		variables: [7],
		eventMovementBlacklist: [{ mapId: 22, eventIds: [8] }],
	}), 'sync-test');
	const first = setGameSyncRules('sync-test', config, 'moderator-id');
	const second = setGameSyncRules('sync-test', { ...config, variables: [9] }, 'moderator-id');
	assert.ok(second.updatedAt > first.updatedAt);
	assert.deepEqual(getGameSyncRules('sync-test'), {
		rules: { ...config, variables: [9] },
		updatedAt: second.updatedAt,
	});

	const game = new GameServer('sync-test', {});
	let packet = null;
	game.clients.receiver = { sendMDataPackets: (record) => { packet = record; } };
	game.broadcastSyncRulesUpdate(second.updatedAt);
	assert.equal(packet.slot, SYNC_RULES_UPDATE_SLOT);
	assert.equal(packet.scope, 3);
	assert.equal(packet.owner, null);
	assert.deepEqual(JSON.parse(packet.blob.toString('utf8')), {
		updatedAt: second.updatedAt,
	});
});
