// The sprite tools a player saves in their account, per game: favorite custom frame sets and
// sprite overrides. They come from the web page as JSON. The page can send anything, so every
// field is checked here before it is stored, and only the known fields are kept.
// The limits are the ones the page keeps to (frame-sets.js, sprite-overrides.js there).

const KINDS = ['frame-sets', 'sprite-overrides'];

const MAX_ID_LENGTH = 40;
// A sheet name travels in a sprite packet that holds 63 characters
const MAX_SHEET_NAME = 63;
// Names can be in any script: a name of 63 characters is at most this many bytes
const MAX_SHEET_NAME_BYTES = 4 * MAX_SHEET_NAME;

const MAX_FRAME_SETS = 64;
const MAX_FRAMES = 16;
const MAX_SET_NAME = 40;
// A sheet is 12 frames wide and 8 tall
const FRAME_COLUMNS = 12;
const FRAME_ROWS = 8;
// A multi-directional frame set: 4 directions x 3 walk steps
const DIRECTIONAL_FRAMES = 12;

const MAX_OVERRIDES = 100;
// Packs group overrides so they can be turned on and off together. They are kept in the
// same list as the overrides, marked type "pack"; an override names its pack in "pack".
const MAX_OVERRIDE_PACKS = 20;
const MAX_PACK_NAME = 40;

const MAX_DOCUMENT_BYTES = 64 * 1024;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function isText(value, maxLength, { allowEmpty = false } = {}) {
    return typeof value === 'string' &&
        (allowEmpty || value.length > 0) &&
        value.length <= maxLength &&
        !CONTROL_CHARACTERS.test(value);
}

function isSheetName(value) {
    return isText(value, MAX_SHEET_NAME) && Buffer.byteLength(value, 'utf8') <= MAX_SHEET_NAME_BYTES;
}

function isInteger(value, min, max) {
    return Number.isInteger(value) && value >= min && value <= max;
}

function isGameId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value);
}

/** Every item has its own id; two items with one id make no sense. */
function hasUniqueIds(items) {
    return new Set(items.map((item) => item.id)).size === items.length;
}

function cleanFrameSet(set) {
    if (!set || typeof set !== 'object') return null;
    if (!isText(set.id, MAX_ID_LENGTH) || !isSheetName(set.sheet)) return null;
    if (!isText(set.name ?? '', MAX_SET_NAME, { allowEmpty: true })) return null;
    if (!Array.isArray(set.frames) || set.frames.length === 0 || set.frames.length > MAX_FRAMES) return null;
    const frames = [];
    for (const frame of set.frames) {
        if (!frame || !isInteger(frame.col, 0, FRAME_COLUMNS - 1) || !isInteger(frame.row, 0, FRAME_ROWS - 1)) {
            return null;
        }
        frames.push({ col: frame.col, row: frame.row });
    }
    if (set.directional !== undefined && typeof set.directional !== 'boolean') return null;
    if (set.directional && frames.length !== DIRECTIONAL_FRAMES) return null;
    const clean = { id: set.id, name: set.name ?? '', sheet: set.sheet, frames };
    if (set.directional) clean.directional = true;
    return clean;
}

// An override can show a frame set (custom frames) in place of a sprite: its frames, and the
// name the set had, are kept in the override
function cleanFrames(frames) {
    if (!Array.isArray(frames) || frames.length === 0 || frames.length > MAX_FRAMES) return null;
    const clean = [];
    for (const frame of frames) {
        if (!frame || !isInteger(frame.col, 0, FRAME_COLUMNS - 1) || !isInteger(frame.row, 0, FRAME_ROWS - 1)) {
            return null;
        }
        clean.push({ col: frame.col, row: frame.row });
    }
    return clean;
}

function cleanOverridePack(pack) {
    if (!isText(pack.id, MAX_ID_LENGTH) || !isText(pack.name, MAX_PACK_NAME)) return null;
    return { id: pack.id, type: 'pack', name: pack.name, enabled: pack.enabled !== false };
}

function cleanOverride(rule) {
    if (!rule || typeof rule !== 'object') return null;
    if (rule.type === 'pack') return cleanOverridePack(rule);
    if (!isText(rule.id, MAX_ID_LENGTH)) return null;
    if (!isSheetName(rule.fromSheet) || !isSheetName(rule.toSheet)) return null;
    // -1: every sprite of the sheet (from), the same number as the replaced sprite (to)
    if (!isInteger(rule.fromIndex, -1, 7) || !isInteger(rule.toIndex, -1, 7)) return null;
    if (rule.pack !== undefined && !isText(rule.pack, MAX_ID_LENGTH)) return null;
    const frames = rule.toFrames === undefined ? undefined : cleanFrames(rule.toFrames);
    if (frames === null) return null;
    if (rule.toName !== undefined && !isText(rule.toName, MAX_SET_NAME, { allowEmpty: true })) return null;
    if (rule.toDirectional !== undefined && typeof rule.toDirectional !== 'boolean') return null;
    if (rule.toDirectional && frames?.length !== DIRECTIONAL_FRAMES) return null;
    const clean = {
        id: rule.id,
        enabled: rule.enabled !== false,
        fromSheet: rule.fromSheet,
        fromIndex: rule.fromIndex,
        toSheet: rule.toSheet,
        toIndex: rule.toIndex
    };
    if (frames) {
        clean.toFrames = frames;
        clean.toName = rule.toName ?? '';
        if (rule.toDirectional) clean.toDirectional = true;
    }
    if (rule.pack !== undefined) clean.pack = rule.pack;
    return clean;
}

// Up to 100 overrides and 20 packs; an override's pack must be in the list
function checkOverrides(items) {
    const packs = items.filter((item) => item.type === 'pack');
    if (packs.length > MAX_OVERRIDE_PACKS) return `At most ${MAX_OVERRIDE_PACKS} packs`;
    if (items.length - packs.length > MAX_OVERRIDES) return `At most ${MAX_OVERRIDES} overrides`;
    const packIds = new Set(packs.map((pack) => pack.id));
    if (items.some((item) => item.type !== 'pack' && item.pack !== undefined && !packIds.has(item.pack))) {
        return 'An override names a pack that is not there';
    }
    return null;
}

const CLEANERS = {
    'frame-sets': { clean: cleanFrameSet, max: MAX_FRAME_SETS },
    'sprite-overrides': { clean: cleanOverride, max: MAX_OVERRIDES + MAX_OVERRIDE_PACKS, check: checkOverrides }
};

/**
 * Checks the items of one kind of sprite tool.
 *
 * @param {string} kind - One of KINDS
 * @param {unknown} items - What the page sent
 * @returns {{ok: true, items: object[]} | {ok: false, error: string}}
 */
function validateSpriteData(kind, items) {
    const rules = CLEANERS[kind];
    if (!rules) return { ok: false, error: 'Unknown kind' };
    if (!Array.isArray(items)) return { ok: false, error: 'items must be a list' };
    if (items.length > rules.max) return { ok: false, error: `At most ${rules.max} items` };

    const cleaned = [];
    for (const item of items) {
        const clean = rules.clean(item);
        if (!clean) return { ok: false, error: 'An item is not valid' };
        cleaned.push(clean);
    }
    if (!hasUniqueIds(cleaned)) return { ok: false, error: 'Item ids must be unique' };
    const problem = rules.check?.(cleaned);
    if (problem) return { ok: false, error: problem };
    if (Buffer.byteLength(JSON.stringify(cleaned), 'utf8') > MAX_DOCUMENT_BYTES) {
        return { ok: false, error: 'Too much data' };
    }
    return { ok: true, items: cleaned };
}

// ---------- sent to the chat ----------
// A player can send one of their sprite tools to the chat, so the others can add it to their own.
// What is kept is the item without the fields that only mean something in its owner's list
// (its id, whether it is on, its pack).

const SHARE_KINDS = ['sprite', 'frame-set', 'override', 'pack'];

function shareOverride(rule) {
    const clean = cleanOverride({ ...(rule && typeof rule === 'object' ? rule : {}), id: 'x', type: undefined, pack: undefined });
    if (!clean) return null;
    const shared = { fromSheet: clean.fromSheet, fromIndex: clean.fromIndex, toSheet: clean.toSheet, toIndex: clean.toIndex };
    if (clean.toFrames) {
        shared.toFrames = clean.toFrames;
        shared.toName = clean.toName;
        if (clean.toDirectional) shared.toDirectional = true;
    }
    return shared;
}

const SHARE_CLEANERS = {
    // A favorite sprite: one sprite of a sheet
    sprite: (item) => (isSheetName(item.sheet) && isInteger(item.index, 0, 7)
        ? { sheet: item.sheet, index: item.index }
        : null),
    'frame-set': (item) => {
        const clean = cleanFrameSet({ ...item, id: 'x' });
        return clean && { name: clean.name, sheet: clean.sheet, frames: clean.frames, ...(clean.directional ? { directional: true } : {}) };
    },
    override: shareOverride,
    // A pack with its overrides
    pack: (item) => {
        if (!isText(item.name, MAX_PACK_NAME) || !Array.isArray(item.rules)) return null;
        if (item.rules.length === 0 || item.rules.length > MAX_OVERRIDES) return null;
        const rules = [];
        for (const rule of item.rules) {
            const clean = shareOverride(rule);
            if (!clean) return null;
            // In a pack an override can be off (its own switch), and stays off for whoever adds it
            if (rule.enabled === false) clean.enabled = false;
            rules.push(clean);
        }
        return { name: item.name, rules };
    }
};

/**
 * Checks a sprite tool sent to the chat.
 *
 * @param {string} kind - One of SHARE_KINDS
 * @param {unknown} item - What the page sent
 * @returns {{ok: true, item: object} | {ok: false, error: string}}
 */
function validateSpriteShare(kind, item) {
    const clean = SHARE_CLEANERS[kind];
    if (!clean) return { ok: false, error: 'Unknown kind' };
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { ok: false, error: 'item must be an object' };
    const cleaned = clean(item);
    if (!cleaned) return { ok: false, error: 'The item is not valid' };
    if (Buffer.byteLength(JSON.stringify(cleaned), 'utf8') > MAX_DOCUMENT_BYTES) {
        return { ok: false, error: 'Too much data' };
    }
    return { ok: true, item: cleaned };
}

module.exports = { KINDS, SHARE_KINDS, isGameId, validateSpriteData, validateSpriteShare, MAX_DOCUMENT_BYTES };
