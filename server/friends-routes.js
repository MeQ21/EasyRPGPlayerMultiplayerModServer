const express = require('express');
const {
    getFriendships,
    createFriendRequest,
    respondFriendRequest,
    removeFriendship,
    getUsernameById,
    areFriends
} = require('./database');
const { requireAuth } = require('./auth-routes');

/**
 * Build the friends router.
 *
 * @param {import('./mainserver')} mainserver - Used to resolve which accounts
 *   are currently online (connected to any game server).
 */
function createFriendsRouter(mainserver) {
    const router = express.Router();

    function onlineAccountIds() {
        return mainserver.getOnlineAccountIds();
    }

    function toPublicEntry(accountId, onlineSet, includeGame = false) {
        const id = String(accountId);
        const profile = getUsernameById(id);
        const entry = {
            id,
            name: profile?.username ?? null,
            accountType: profile?.accountType ?? null,
            online: onlineSet.has(id)
        };
        if (includeGame && entry.online) {
            // A friend can be playing several games at once; gameId is the first of them
            entry.gameIds = mainserver.getOnlineGamesByAccountId(id);
            entry.gameId = entry.gameIds[0] ?? null;
        }
        return entry;
    }

    function sortOnlineFirst(entries) {
        return entries.sort((a, b) => {
            if (a.online !== b.online) return a.online ? -1 : 1;
            return String(a.name ?? '').localeCompare(String(b.name ?? ''));
        });
    }

    router.get('/friends', requireAuth, (req, res) => {
        const onlineSet = onlineAccountIds();
        const lists = getFriendships(req.auth.accountId);
        res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        res.json({
            friends: sortOnlineFirst(lists.accepted.map((id) => toPublicEntry(id, onlineSet, true))),
            outgoing: sortOnlineFirst(lists.outgoing.map((id) => toPublicEntry(id, onlineSet))),
            incoming: sortOnlineFirst(lists.incoming.map((id) => toPublicEntry(id, onlineSet)))
        });
    });

    router.get('/friends/:id/location', requireAuth, (req, res) => {
        const friendId = String(req.params.id);
        const gameId = req.query.game;
        if (!/^\d+$/.test(friendId) || typeof gameId !== 'string' || !gameId) {
            return res.status(400).json({ error: 'Invalid friend location request' });
        }
        if (!areFriends(req.auth.accountId, friendId)) {
            return res.status(404).json({ error: 'Friend location is unavailable' });
        }
        const location = mainserver.getFriendLocation(req.auth.accountId, friendId, gameId);
        if (!location) {
            return res.status(404).json({ error: 'Friend location is unavailable' });
        }
        res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        res.json(location);
    });

    router.get('/users/:id/friends', (req, res) => {
        const owner = getUsernameById(req.params.id);
        if (!owner) {
            return res.status(404).json({ error: 'User not found' });
        }
        const onlineSet = onlineAccountIds();
        const friends = getFriendships(owner.id).accepted
            .map((id) => toPublicEntry(id, onlineSet));
        res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.json({ user: { id: owner.id, username: owner.username }, friends: sortOnlineFirst(friends) });
    });

    router.post('/friends/request', requireAuth, (req, res) => {
        const { accountId } = req.body || {};
        if (!accountId) {
            return res.status(400).json({ error: 'accountId required' });
        }
        try {
            createFriendRequest(req.auth.accountId, accountId);
            res.json({ success: true });
        } catch (error) {
            const status = error.message === 'Account not found' ? 404 : 409;
            res.status(status).json({ error: error.message });
        }
    });

    router.post('/friends/respond', requireAuth, (req, res) => {
        const { accountId, accept } = req.body || {};
        if (!accountId) {
            return res.status(400).json({ error: 'accountId required' });
        }
        try {
            respondFriendRequest(req.auth.accountId, accountId, !!accept);
            res.json({ success: true });
        } catch (error) {
            const status = error.message === 'Request not found' ? 404 : 400;
            res.status(status).json({ error: error.message });
        }
    });

    router.post('/friends/remove', requireAuth, (req, res) => {
        const { accountId } = req.body || {};
        if (!accountId) {
            return res.status(400).json({ error: 'accountId required' });
        }
        try {
            removeFriendship(req.auth.accountId, accountId);
            res.json({ success: true });
        } catch (error) {
            res.status(400).json({ error: error.message });
        }
    });

    return router;
}

module.exports = createFriendsRouter;