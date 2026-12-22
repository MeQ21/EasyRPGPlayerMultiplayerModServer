const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const databasePath = path.join(os.tmpdir(), `easyrpg-daily-quests-${process.pid}.db`);
process.env.AUTH_DB_PATH = databasePath;

const legacyDb = new Database(databasePath);
legacyDb.exec(`
	CREATE TABLE accounts (
		id TEXT PRIMARY KEY,
		account_type TEXT NOT NULL,
		username TEXT UNIQUE,
		password_hash TEXT,
		guest_uuid TEXT UNIQUE,
		guest_name TEXT,
		created_at INTEGER NOT NULL,
		last_activity_at INTEGER NOT NULL,
		expires_at INTEGER,
		role INTEGER NOT NULL DEFAULT 0,
		pfp_file TEXT,
		pfp_updated_at INTEGER
	);
	INSERT INTO accounts (id, account_type, created_at, last_activity_at)
	VALUES ('9001', 'guest', 0, 0);
	CREATE TABLE daily_quest_progress (
		account_id TEXT NOT NULL,
		day TEXT NOT NULL,
		exploration_count INTEGER NOT NULL DEFAULT 0,
		location_peak INTEGER NOT NULL DEFAULT 0,
		location_paid INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (account_id, day)
	);
	INSERT INTO daily_quest_progress (account_id, day, exploration_count)
	VALUES ('9001', '2026-12-21', 3);
`);
legacyDb.close();

const {
	db,
	getAccountData,
	getDailyQuestProgress,
	getVisitedLocationsByGame,
	recordDailyExplorationVisit,
	recordDailyLocationPeak,
	recordVisitedLocation,
	settleDailyQuestRewards,
} = require('../server/database');
const {
	createDailyTargets,
	getEligibleMapIds,
	getNextExplorationLocation,
} = require('../server/daily-quests');

const accountId = '9001';
const day = '2026-12-22';
const gameId = 'sample-game';

test.after(() => {
	db.close();
	for (const suffix of ['', '-shm', '-wal']) {
		fs.rmSync(`${databasePath}${suffix}`, { force: true });
	}
});

test('daily targets are shared for a day and rotate on the next day', () => {
	const locations = Array.from({ length: 8 }, (_, index) => ({
		gameId,
		mapId: index + 1,
	}));
	const first = createDailyTargets(day, locations, gameId);
	const sameDay = createDailyTargets(day, [...locations].reverse(), gameId);
	const nextDay = createDailyTargets('2026-12-23', locations, gameId);
	const otherGame = createDailyTargets(day, locations, 'other-game');

	assert.deepEqual(first, sameDay);
	assert.notDeepEqual(first.exploration, nextDay.exploration);
	assert.notEqual(first.seed, otherGame.seed);
	assert.equal(new Set(first.exploration.map((location) => location.mapId)).size, locations.length);
	assert.deepEqual(
		getNextExplorationLocation(first.exploration, first.exploration.length),
		first.exploration[0]
	);
});

test('daily targets reroll an excluded location and omit excluded maps from exploration', () => {
	const locations = Array.from({ length: 8 }, (_, index) => ({
		gameId,
		mapId: index + 1,
	}));
	const initial = createDailyTargets(day, locations, gameId);
	const excludedMapId = initial.location.mapId;
	const rerolled = createDailyTargets(day, locations, gameId, [excludedMapId]);

	assert.notEqual(rerolled.location.mapId, excludedMapId);
	assert.ok(rerolled.exploration.every((location) => location.mapId !== excludedMapId));
	assert.deepEqual(
		rerolled,
		createDailyTargets(day, locations, gameId, [excludedMapId])
	);
});

test('daily quest targets exclude unnamed maps', () => {
	assert.deepEqual(
		getEligibleMapIds(
			[1, 2, 3, 4],
			{
				1: { name: 'Named map' },
				2: { name: '' },
				3: { name: '   ' },
				4: { name: 'Excluded map' },
			}
		),
		[1, 4]
	);
});

test('existing exploration progress migrates to the reward cap', () => {
	assert.deepEqual(getDailyQuestProgress(accountId, '2026-12-21', '__legacy__'), {
		explorationCount: 3,
		explorationRewardCount: 3,
		locationPeak: 0,
		locationPaid: false
	});
});

test('exploration pays once per sequential target and location reward settles once', () => {
	assert.equal(recordDailyExplorationVisit(accountId, day, gameId, 0), true);
	assert.equal(recordDailyExplorationVisit(accountId, day, gameId, 0), false);
	assert.equal(recordDailyExplorationVisit(accountId, day, gameId, 2), false);
	assert.equal(recordDailyExplorationVisit(accountId, day, gameId, 1), true);
	assert.equal(recordDailyExplorationVisit(accountId, day, gameId, 2), true);
	assert.equal(recordDailyExplorationVisit(accountId, day, gameId, 3), true);
	assert.equal(recordDailyExplorationVisit(accountId, day, gameId, 4), true);
	assert.deepEqual(getDailyQuestProgress(accountId, day, gameId), {
		explorationCount: 5,
		explorationRewardCount: 3,
		locationPeak: 0,
		locationPaid: false
	});
	assert.equal(recordDailyExplorationVisit(accountId, day, 'other-game', 0), true);
	assert.deepEqual(getDailyQuestProgress(accountId, day, 'other-game'), {
		explorationCount: 1,
		explorationRewardCount: 1,
		locationPeak: 0,
		locationPaid: false
	});
	recordDailyLocationPeak(accountId, day, gameId, 5);
	recordDailyLocationPeak(accountId, day, gameId, 3);
	recordDailyLocationPeak(accountId, day, 'other-game', 2);

	assert.equal(getDailyQuestProgress(accountId, day, gameId).locationPeak, 5);
	assert.equal(getDailyQuestProgress(accountId, day, 'other-game').locationPeak, 2);
	assert.equal(settleDailyQuestRewards('2026-12-23'), 2);
	assert.equal(settleDailyQuestRewards('2026-12-24'), 0);
	assert.equal(getDailyQuestProgress(accountId, day, gameId).locationPaid, true);
	assert.equal(getDailyQuestProgress(accountId, day, 'other-game').locationPaid, true);
	assert.equal(getAccountData(accountId).score, 11);
});

test('visited locations are counted once per game and map', () => {
	assert.equal(recordVisitedLocation(accountId, 'sample-game', 12), true);
	assert.equal(recordVisitedLocation(accountId, 'sample-game', 12), false);
	assert.equal(recordVisitedLocation(accountId, 'sample-game', 13), true);
	assert.deepEqual(getVisitedLocationsByGame(accountId), { 'sample-game': 2 });
});
