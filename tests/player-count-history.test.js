const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const databasePath = path.join(os.tmpdir(), `easyrpg-player-history-${process.pid}.db`);
process.env.AUTH_DB_PATH = databasePath;

const {
	db,
	recordPlayerCountSample,
	prunePlayerCountHistory,
	getPlayerCountHistory,
} = require('../server/database');

test.after(() => {
	db.close();
	for (const suffix of ['', '-shm', '-wal']) {
		fs.rmSync(`${databasePath}${suffix}`, { force: true });
	}
});

test('2h returns no average, 24h averages by time of day, and 1w averages by day and time of week', () => {
	const minute = 60 * 1000;
	const day = 24 * 60 * minute;
	const week = 7 * day;
	const twoHours = 2 * 60 * minute;
	const baseTime = Math.floor(1_700_000_000_000 / twoHours) * twoHours + 40 * minute;

	// Today at baseTime: 16 players; 30m earlier: 4 players
	recordPlayerCountSample(4, baseTime - 30 * minute);
	recordPlayerCountSample(16, baseTime);

	// Two days ago at the exact same time of day: 8 players (outside 24h window)
	recordPlayerCountSample(8, baseTime - 2 * day);

	// Two weeks ago at the exact same day & time of week: 6 players (outside 1w window)
	recordPlayerCountSample(6, baseTime - 2 * week);

	// 2h should have no average
	const history2h = getPlayerCountHistory('2h', baseTime);
	assert.equal(history2h.period, '2h');
	assert.equal(history2h.average, null);
	assert.deepEqual(
		history2h.points.map((p) => p.count),
		[4, 16]
	);
	assert.equal(history2h.points[0].avg, undefined);

	// 24h should average across days for the same 15m time-of-day slot:
	// At baseTime's slot: (16 + 8 + 6) / 3 = 10
	// At baseTime - 30m's slot: only 4
	const history24h = getPlayerCountHistory('24h', baseTime);
	assert.equal(history24h.period, '24h');
	assert.equal(history24h.points.length, 2);
	assert.equal(history24h.points[0].count, 4);
	assert.equal(history24h.points[0].avg, 4);
	assert.equal(history24h.points[1].count, 16);
	assert.equal(history24h.points[1].avg, 10);
	assert.equal(history24h.average, 7);

	// 1w should average across weeks for the same day-of-week & 2h slot:
	// Today's 2h bucket has 4 and 16 (bucket avg = 10).
	// One week ago at that same day & 2h slot had 6.
	// Across the two weeks in that slot: (4 + 16 + 6) / 3 = 8.67
	// Yesterday's 8 is on a different day of the week, so it does NOT affect today's 1w slot!
	const history1w = getPlayerCountHistory('1w', baseTime);
	assert.equal(history1w.period, '1w');
	assert.equal(history1w.points.length, 2);
	assert.equal(history1w.points[0].count, 8);
	assert.equal(history1w.points[0].avg, 8);
	assert.equal(history1w.points[1].count, 10);
	assert.equal(history1w.points[1].avg, 8.67);
});

test('getPlayerCountHistory rejects invalid periods and prunePlayerCountHistory removes old samples', () => {
	assert.equal(getPlayerCountHistory('invalid'), null);

	const baseTime = 1_700_000_000_000;
	const day = 24 * 60 * 60 * 1000;
	recordPlayerCountSample(5, baseTime - 35 * day);

	const pruned = prunePlayerCountHistory(30 * day, baseTime);
	assert.ok(pruned >= 1);
});
