'use strict';

const SYNC_RULES_VERSION = 1;
const MAX_SYNC_ID = 10000;
const MAX_CONFIG_ID = 2147483647;
const MAX_MOVEMENT_EVENT_ID = 65535;
const MAX_EVENT_PAGE_ID = 65535;

function normalizeIds(value, field) {
	if (!Array.isArray(value)) {
		throw new Error(`${field} must be an array`);
	}
	const ids = new Set();
	for (const id of value) {
		if (!Number.isSafeInteger(id) || id < 1 || id > MAX_SYNC_ID) {
			throw new Error(`${field} contains an invalid ID`);
		}
		ids.add(id);
	}
	return [...ids].sort((a, b) => a - b);
}

function normalizeMuted(value, field) {
	if (!Array.isArray(value)) {
		throw new Error(`${field} must be an array`);
	}
	const entries = new Map();
	for (const entry of value) {
		if (!entry || typeof entry !== 'object' ||
			!Number.isSafeInteger(entry.id) || entry.id < 1 || entry.id > MAX_SYNC_ID ||
			typeof entry.description !== 'string' || entry.description.length > 512) {
			throw new Error(`${field} contains an invalid entry`);
		}
		entries.set(entry.id, { id: entry.id, description: entry.description });
	}
	return [...entries.values()].sort((a, b) => a.id - b.id);
}

function normalizeEventMapIds(value, field, maxEventId) {
	if (value === undefined) {
		return [];
	}
	if (!Array.isArray(value)) {
		throw new Error(`${field} must be an array`);
	}
	const maps = new Map();
	for (const entry of value) {
		if (!entry || typeof entry !== 'object' ||
			!Number.isSafeInteger(entry.mapId) || entry.mapId < 1 || entry.mapId > MAX_CONFIG_ID ||
			!Array.isArray(entry.eventIds)) {
			throw new Error(`${field} contains an invalid map entry`);
		}
		const ids = maps.get(entry.mapId) ?? new Set();
		for (const id of entry.eventIds) {
			if (!Number.isSafeInteger(id) || id < 1 || id > maxEventId) {
				throw new Error(`${field} contains an invalid event ID`);
			}
			ids.add(id);
		}
		maps.set(entry.mapId, ids);
	}
	return [...maps]
		.filter(([, ids]) => ids.size > 0)
		.sort(([a], [b]) => a - b)
		.map(([mapId, ids]) => ({ mapId, eventIds: [...ids].sort((a, b) => a - b) }));
}

function normalizeEventPageSync(value, field) {
	if (value === undefined) {
		return [];
	}
	if (!Array.isArray(value)) {
		throw new Error(`${field} must be an array`);
	}
	const maps = new Map();
	for (const entry of value) {
		if (!entry || typeof entry !== 'object' ||
			!Number.isSafeInteger(entry.mapId) || entry.mapId < 1 || entry.mapId > MAX_CONFIG_ID) {
			throw new Error(`${field} contains an invalid map entry`);
		}
		if (entry.events === undefined && Array.isArray(entry.eventIds)) {
			for (const eventId of entry.eventIds) {
				if (!Number.isSafeInteger(eventId) || eventId < 1 || eventId > MAX_SYNC_ID) {
					throw new Error(`${field} contains an invalid event ID`);
				}
			}
			continue;
		}
		if (!Array.isArray(entry.events)) {
			throw new Error(`${field} contains an invalid map entry`);
		}

		const events = maps.get(entry.mapId) ?? new Map();
		for (const event of entry.events) {
			if (!event || !Number.isSafeInteger(event.eventId) ||
				event.eventId < 1 || event.eventId > MAX_SYNC_ID ||
				!Array.isArray(event.pageIds)) {
				throw new Error(`${field} contains an invalid event entry`);
			}
			const pageIds = events.get(event.eventId) ?? new Set();
			for (const pageId of event.pageIds) {
				if (!Number.isSafeInteger(pageId) || pageId < 0 || pageId > MAX_EVENT_PAGE_ID) {
					throw new Error(`${field} contains an invalid page ID`);
				}
				pageIds.add(pageId);
			}
			if (pageIds.size > 0) {
				events.set(event.eventId, pageIds);
			}
		}
		if (events.size > 0) {
			maps.set(entry.mapId, events);
		}
	}
	return [...maps]
		.sort(([a], [b]) => a - b)
		.map(([mapId, events]) => ({
			mapId,
			events: [...events]
				.sort(([a], [b]) => a - b)
				.map(([eventId, pageIds]) => ({
					eventId,
					pageIds: [...pageIds].sort((a, b) => a - b),
				})),
		}));
}

function normalizeSyncRules(value, gameId) {
	if (!value || typeof value !== 'object' || Array.isArray(value) ||
		value.version !== SYNC_RULES_VERSION) {
		throw new Error(`Unsupported sync rules file (expected version ${SYNC_RULES_VERSION})`);
	}
	if (value.gameId !== undefined && value.gameId !== gameId) {
		throw new Error('Sync rules gameId does not match the requested game');
	}
	if (typeof value.syncEnabled !== 'boolean') {
		throw new Error('syncEnabled must be a boolean');
	}
	return {
		version: SYNC_RULES_VERSION,
		gameId,
		syncEnabled: value.syncEnabled,
		variables: normalizeIds(value.variables, 'variables'),
		switches: normalizeIds(value.switches, 'switches'),
		mutedVariables: normalizeMuted(value.mutedVariables, 'mutedVariables'),
		mutedSwitches: normalizeMuted(value.mutedSwitches, 'mutedSwitches'),
		eventLogging: normalizeEventMapIds(value.eventLogging, 'eventLogging', MAX_CONFIG_ID),
		eventPageSync: normalizeEventPageSync(value.eventPageSync, 'eventPageSync'),
		eventMovementBlacklist: normalizeEventMapIds(
			value.eventMovementBlacklist,
			'eventMovementBlacklist',
			MAX_MOVEMENT_EVENT_ID
		),
	};
}

module.exports = {
	MAX_MOVEMENT_EVENT_ID,
	MAX_SYNC_ID,
	normalizeSyncRules,
};
