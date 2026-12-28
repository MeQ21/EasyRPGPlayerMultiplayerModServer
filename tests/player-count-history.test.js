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

test('getPlayerCountHistory returns bucketed points, rolling avg, and overall average', () => {
	const minute = 60 * 1000;
	const twoHours = 2 * 60 * minute;
	const baseTime = Math.floor(1_700_000_000_000 / twoHours) * twoHours + 40 * minute;

	recordPlayerCountSample(4, baseTime - 30 * minute);
	recordPlayerCountSample(8, baseTime - 20 * minute);
	recordPlayerCountSample(12, baseTime - 10 * minute);
	recordPlayerCountSample(16, baseTime);

	const history2h = getPlayerCountHistory('2h', baseTime);
	assert.equal(history2h.period, '2h');
	assert.equal(history2h.points.length, 4);
	assert.equal(history2h.average, 10);
	assert.deepEqual(
		history2h.points.map((p) => p.count),
		[4, 8, 12, 16]
	);
	assert.deepEqual(
		history2h.points.map((p) => p.avg),
		[4, 6, 8, 12]
	);

	// 24h uses 15m buckets; samples in the same 15m bucket are averaged
	const history24h = getPlayerCountHistory('24h', baseTime);
	assert.equal(history24h.period, '24h');
	assert.ok(history24h.points.length >= 2 && history24h.points.length <= 4);

	// 1w uses 2h buckets; all 4 samples fall within the same 2h bucket
	const history1w = getPlayerCountHistory('1w', baseTime);
	assert.equal(history1w.period, '1w');
	assert.equal(history1w.points.length, 1);
	assert.equal(history1w.points[0].count, 10);
	assert.equal(history1w.average, 10);
});

test('getPlayerCountHistory rejects invalid periods and prunePlayerCountHistory removes old samples', () => {
	assert.equal(getPlayerCountHistory('invalid'), null);

	const baseTime = 1_700_000_000_000;
	const day = 24 * 60 * 60 * 1000;
	recordPlayerCountSample(5, baseTime - 10 * day);

	const pruned = prunePlayerCountHistory(8 * day, baseTime);
	assert.ok(pruned >= 1);
});
