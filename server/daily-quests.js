const crypto = require('crypto');

const DAILY_EXPLORATION_REWARD_LIMIT = 3;

function getUtcDay(timestamp = Date.now()) {
	return new Date(timestamp).toISOString().slice(0, 10);
}

function createSeededRandom(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6D2B79F5) | 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

function shuffleLocations(locations, seed) {
	const result = locations
		.map(({ gameId, mapId }) => ({ gameId, mapId }))
		.sort((left, right) => left.gameId.localeCompare(right.gameId) || left.mapId - right.mapId);
	const seedValue = crypto.createHash('sha256').update(seed).digest().readUInt32LE(0);
	const random = createSeededRandom(seedValue);
	for (let index = result.length - 1; index > 0; index--) {
		const target = Math.floor(random() * (index + 1));
		[result[index], result[target]] = [result[target], result[index]];
	}
	return result;
}

function createDailyTargets(day, locations, gameId = '', excludedMapIds = []) {
	const seed = crypto.createHash('sha256')
		.update(`daily-quests:${day}:${gameId}`)
		.digest('hex')
		.slice(0, 16);
	const excluded = new Set(excludedMapIds);
	const availableLocations = locations.filter(({ mapId }) => !excluded.has(mapId));
	const exploration = shuffleLocations(availableLocations, seed);
	const location = shuffleLocations(availableLocations, `${seed}:location`)[0] ?? null;
	return { seed, exploration, location };
}

function getEligibleMapIds(mapIds, mapMetadata) {
	return mapIds.filter((mapId) =>
		typeof mapMetadata?.[mapId]?.name === 'string' &&
		mapMetadata[mapId].name.trim().length > 0
	);
}

function getNextExplorationLocation(exploration, completedCount) {
	if (!Array.isArray(exploration) || !exploration.length ||
		!Number.isSafeInteger(completedCount) || completedCount < 0) {
		return null;
	}
	return exploration[completedCount % exploration.length];
}

module.exports = {
	DAILY_EXPLORATION_REWARD_LIMIT,
	getUtcDay,
	createDailyTargets,
	getEligibleMapIds,
	getNextExplorationLocation,
};
