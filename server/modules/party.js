'use strict';

const MData = require('../../multplayerdata/mdata');
const LogHelper = require('../../loghelper');

const PARTY_SYNC_SLOT = 42;
const PARTY_ITEM_USE_SLOT = 43;
const BATTLE_START_SLOT = 44;
const BATTLE_ACTION_SLOT = 45;
const BATTLE_LEAVE_SLOT = 46;
const BATTLE_ATB_SLOT = 47;

const MAX_PENDING_INVITES_PER_TARGET = 16;
const BATTLE_START_HEADER_BYTES = 4 + 8 + 4 + 4 + 1 + 1 + 1 + 1 + 64 + 1; // 89 bytes
const BATTLE_ACTION_BYTES = 34;
const BATTLE_LEAVE_BYTES = 21;
const BATTLE_ATB_HEADER_BYTES = 6; // battleId(4) + enemyCount(1) + allyCount(1)

const BATTLE_LEAVE_REASON = {
	finished: 0,
	disconnected: 1,
	hostChanged: 2,
	battleEnded: 3,
};

function getClientPlayerId(client) {
	return client.accountId ? String(client.accountId) : `conn-${client.connectionId}`;
}

function getClientWireId(client) {
	return client.accountId ? BigInt(client.accountId) : BigInt(client.connectionId);
}

function getClientDisplayName(client) {
	return client.username || getClientPlayerId(client);
}

function participantCountForLog(participants) {
	return Math.min(participants.length, 255);
}

function parsePartyCommandText(text) {
	if (typeof text !== 'string') return null;
	const match = /^\[party\]([\s\S]*)$/.exec(text);
	if (!match) return null;
	const body = match[1].trim();
	if (!body) {
		return { subcommand: '', args: [] };
	}
	const parts = body.split(/\s+/);
	return {
		subcommand: parts[0].toLowerCase(),
		args: parts.slice(1),
	};
}

class PartyManager {
	#gameserver;
	#parties = new Map(); // partyId -> { id, leader, members: MClient[] }
	#clientParty = new Map(); // connectionId -> partyId
	#invites = new Map(); // targetConnectionId -> Map<inviterConnectionId, { partyId, inviter, inviterName }>
	#battles = new Map(); // battleId -> { id, host, participants: MClient[], mapId }
	#clientBattle = new Map(); // connectionId -> battleId
	#nextPartyId = 1;
	#nextBattleId = 1;

	constructor(gameserver) {
		this.#gameserver = gameserver;
	}

	getPartyForClient(client) {
		if (!client) return null;
		const partyId = this.#clientParty.get(client.connectionId);
		if (!partyId) return null;
		return this.#parties.get(partyId) || null;
	}

	getBattleForClient(client) {
		if (!client) return null;
		const battleId = this.#clientBattle.get(client.connectionId);
		if (!battleId) return null;
		return this.#battles.get(battleId) || null;
	}

	isPartySlot(slot) {
		return (
			slot === PARTY_SYNC_SLOT ||
			slot === PARTY_ITEM_USE_SLOT ||
			slot === BATTLE_START_SLOT ||
			slot === BATTLE_ACTION_SLOT ||
			slot === BATTLE_LEAVE_SLOT ||
			slot === BATTLE_ATB_SLOT
		);
	}

	handleChatCommand(client, rawText) {
		const parsed = parsePartyCommandText(rawText);
		if (!parsed) return false;

		const { subcommand, args } = parsed;
		switch (subcommand) {
			case 'invite':
				this.#handleInvite(client, args);
				break;
			case 'remove':
				this.#handleRemove(client, args);
				break;
			case 'promote':
				this.#handlePromote(client, args);
				break;
			case 'accept':
				this.#handleAccept(client, args);
				break;
			case 'disband':
				this.#handleDisband(client, args);
				break;
			case 'leave':
				this.#handleLeave(client, args);
				break;
			case 'list':
				this.#handleList(client, args);
				break;
			default:
				client.sendSystemMessage(
					'Usage: /party <invite|remove|promote|accept> <player> or /party <disband|leave|list>'
				);
				break;
		}
		return true;
	}

	handlePacket(client, slot, data) {
		switch (slot) {
			case PARTY_SYNC_SLOT:
				// Server-authoritative only: drop any client-sent party sync packets.
				return;
			case PARTY_ITEM_USE_SLOT:
				this.#handlePartyItemUse(client, data);
				break;
			case BATTLE_START_SLOT:
				this.#handleBattleStart(client, data);
				break;
			case BATTLE_ACTION_SLOT:
				this.#handleBattleAction(client, data);
				break;
			case BATTLE_LEAVE_SLOT:
				this.#handleBattleLeavePacket(client, data);
				break;
			case BATTLE_ATB_SLOT:
				this.#handleBattleAtb(client, data);
				break;
			default:
				break;
		}
	}

	handleDisconnect(client) {
		if (!client) return;

		// Remove any pending invites for this client or sent by this client
		this.#invites.delete(client.connectionId);
		for (const [targetId, inviterMap] of this.#invites.entries()) {
			inviterMap.delete(client.connectionId);
			if (inviterMap.size === 0) {
				this.#invites.delete(targetId);
			}
		}

		// Handle mid-battle disconnection
		this.#removeClientFromBattle(client, BATTLE_LEAVE_REASON.disconnected);

		// Handle party leave on disconnect
		const party = this.getPartyForClient(client);
		if (party) {
			this.#removeMemberFromParty(party, client, {
				notifyRemoved: false,
				leaveVerb: 'disconnected',
			});
		}
	}

	#resolveGamePlayer(target) {
		if (!target) return { error: 'Please specify a player user ID.' };
		const clients = Object.values(this.#gameserver.clients);
		const byId = clients.find((c) => getClientPlayerId(c) === target);
		if (!byId) {
			return { error: `No player with user ID "${target}" is currently in this game.` };
		}
		return { client: byId };
	}

	#resolvePartyMember(party, target) {
		if (!target) return { error: 'Please specify a party member user ID.' };
		const byId = party.members.find((c) => getClientPlayerId(c) === target);
		if (!byId) {
			return { error: `Player "${target}" is not in your party.` };
		}
		return { client: byId };
	}

	#handleInvite(client, args) {
		if (args.length !== 1 || !args[0].trim()) {
			client.sendSystemMessage('Usage: /party invite <player>');
			return;
		}
		const resolved = this.#resolveGamePlayer(args[0].trim());
		if (resolved.error) {
			client.sendSystemMessage(resolved.error);
			return;
		}
		const target = resolved.client;
		if (target.connectionId === client.connectionId) {
			client.sendSystemMessage('You cannot invite yourself to a party.');
			return;
		}

		let party = this.getPartyForClient(client);
		if (party) {
			if (party.members.some((m) => m.connectionId === target.connectionId)) {
				client.sendSystemMessage(`${getClientDisplayName(target)} is already in your party.`);
				return;
			}
		} else {
			const partyId = this.#nextPartyId++;
			party = {
				id: partyId,
				leader: client,
				members: [client],
			};
			this.#parties.set(partyId, party);
			this.#clientParty.set(client.connectionId, partyId);
			this.#sendPartySync(client, party);
		}

		let targetInvites = this.#invites.get(target.connectionId);
		if (!targetInvites) {
			targetInvites = new Map();
			this.#invites.set(target.connectionId, targetInvites);
		}
		if (!targetInvites.has(client.connectionId) && targetInvites.size >= MAX_PENDING_INVITES_PER_TARGET) {
			client.sendSystemMessage(`${getClientDisplayName(target)} has too many pending party invitations.`);
			return;
		}
		const inviterName = getClientDisplayName(client);
		const inviterId = getClientPlayerId(client);
		targetInvites.set(client.connectionId, {
			partyId: party.id,
			inviter: client,
			inviterName,
		});

		client.sendSystemMessage(`Party invitation sent to ${getClientDisplayName(target)}.`);
		target.sendSystemMessage(
			`${inviterName} invited you to join their party. Type /party accept ${inviterId} to join.`
		);
		this.#sendPartySync(target, this.getPartyForClient(target));
	}

	#handleAccept(client, args) {
		if (args.length !== 1 || !args[0].trim()) {
			client.sendSystemMessage('Usage: /party accept <player>');
			return;
		}
		const targetArg = args[0].trim();
		const targetInvites = this.#invites.get(client.connectionId);
		if (!targetInvites || targetInvites.size === 0) {
			client.sendSystemMessage(`You have no pending party invitation from "${targetArg}".`);
			return;
		}

		const entries = Array.from(targetInvites.values());
		const byId = entries.find((inv) => getClientPlayerId(inv.inviter) === targetArg);
		if (!byId) {
			client.sendSystemMessage(`You have no pending party invitation from "${targetArg}".`);
			return;
		}

		const invite = byId;
		targetInvites.delete(invite.inviter.connectionId);
		if (targetInvites.size === 0) {
			this.#invites.delete(client.connectionId);
		}

		const newParty = this.#parties.get(invite.partyId);
		if (!newParty || !newParty.members.some((m) => m.connectionId === invite.inviter.connectionId)) {
			client.sendSystemMessage('That party invitation is no longer valid.');
			return;
		}

		const currentParty = this.getPartyForClient(client);
		if (currentParty) {
			if (currentParty.id === newParty.id) {
				client.sendSystemMessage('You are already in that party.');
				return;
			}
			this.#removeMemberFromParty(currentParty, client, {
				notifyRemoved: true,
				removedMessage: 'You left your previous party.',
				leaveVerb: 'left',
			});
		}

		newParty.members.push(client);
		this.#clientParty.set(client.connectionId, newParty.id);

		const joinerName = getClientDisplayName(client);
		for (const member of newParty.members) {
			member.sendSystemMessage(`${joinerName} joined the party.`);
			this.#sendPartySync(member, newParty);
		}
	}

	#handleRemove(client, args) {
		if (args.length !== 1 || !args[0].trim()) {
			client.sendSystemMessage('Usage: /party remove <player>');
			return;
		}
		const party = this.getPartyForClient(client);
		if (!party) {
			client.sendSystemMessage('You are not in a party.');
			return;
		}
		if (party.leader.connectionId !== client.connectionId) {
			client.sendSystemMessage('Only the party leader can remove players.');
			return;
		}

		const resolved = this.#resolvePartyMember(party, args[0].trim());
		if (resolved.error) {
			client.sendSystemMessage(resolved.error);
			return;
		}
		const target = resolved.client;
		if (target.connectionId === client.connectionId) {
			client.sendSystemMessage('You cannot remove yourself. Use /party leave or /party disband.');
			return;
		}

		this.#removeMemberFromParty(party, target, {
			notifyRemoved: true,
			removedMessage: 'You were removed from the party.',
			leaveVerb: 'was removed from',
		});
	}

	#handlePromote(client, args) {
		if (args.length !== 1 || !args[0].trim()) {
			client.sendSystemMessage('Usage: /party promote <player>');
			return;
		}
		const party = this.getPartyForClient(client);
		if (!party) {
			client.sendSystemMessage('You are not in a party.');
			return;
		}
		if (party.leader.connectionId !== client.connectionId) {
			client.sendSystemMessage('Only the party leader can promote another player.');
			return;
		}

		const resolved = this.#resolvePartyMember(party, args[0].trim());
		if (resolved.error) {
			client.sendSystemMessage(resolved.error);
			return;
		}
		const target = resolved.client;
		if (target.connectionId === client.connectionId) {
			client.sendSystemMessage('You are already the party leader.');
			return;
		}

		party.leader = target;
		const leaderName = getClientDisplayName(target);
		for (const member of party.members) {
			member.sendSystemMessage(`${leaderName} is now the party leader.`);
			this.#sendPartySync(member, party);
		}
	}

	#handleDisband(client, args) {
		if (args.length > 0) {
			client.sendSystemMessage('Usage: /party disband');
			return;
		}
		const party = this.getPartyForClient(client);
		if (!party) {
			client.sendSystemMessage('You are not in a party.');
			return;
		}
		if (party.leader.connectionId !== client.connectionId) {
			client.sendSystemMessage('Only the party leader can disband the party.');
			return;
		}

		this.#disbandParty(party, 'The party has been disbanded.');
	}

	#handleLeave(client, args) {
		if (args.length > 0) {
			client.sendSystemMessage('Usage: /party leave');
			return;
		}
		const party = this.getPartyForClient(client);
		if (!party) {
			client.sendSystemMessage('You are not in a party.');
			return;
		}

		this.#removeMemberFromParty(party, client, {
			notifyRemoved: true,
			removedMessage: 'You left the party.',
			leaveVerb: 'left',
		});
	}

	#handleList(client, args) {
		if (args.length > 0) {
			client.sendSystemMessage('Usage: /party list');
			return;
		}
		const party = this.getPartyForClient(client);
		if (!party) {
			client.sendSystemMessage('You are not in a party.');
			return;
		}

		const labels = party.members.map((member) => {
			const name = getClientDisplayName(member);
			return member.connectionId === party.leader.connectionId ? `${name} (Leader)` : name;
		});
		client.sendSystemMessage(`Party members (${party.members.length}): ${labels.join(', ')}`);
	}

	#removeMemberFromParty(party, member, { notifyRemoved = true, removedMessage = '', leaveVerb = 'left' } = {}) {
		const index = party.members.findIndex((m) => m.connectionId === member.connectionId);
		if (index < 0) return;

		party.members.splice(index, 1);
		this.#clientParty.delete(member.connectionId);

		if (notifyRemoved) {
			if (removedMessage) {
				member.sendSystemMessage(removedMessage);
			}
			this.#sendPartySync(member, null);
		}

		const memberName = getClientDisplayName(member);
		if (party.members.length <= 1) {
			const remaining = party.members[0];
			if (remaining) {
				if (leaveVerb === 'was removed from') {
					remaining.sendSystemMessage(`${memberName} was removed from the party.`);
				} else if (leaveVerb === 'disconnected') {
					remaining.sendSystemMessage(`${memberName} disconnected.`);
				} else {
					remaining.sendSystemMessage(`${memberName} left the party.`);
				}
			}
			this.#disbandParty(party, 'The party was disbanded because only one player remains.');
			return;
		}

		let leaderNotice = '';
		if (party.leader.connectionId === member.connectionId) {
			const randomIndex = Math.floor(Math.random() * party.members.length);
			party.leader = party.members[randomIndex];
			leaderNotice = ` ${getClientDisplayName(party.leader)} is now the party leader.`;
		}

		const actionText =
			leaveVerb === 'was removed from'
				? `${memberName} was removed from the party.`
				: leaveVerb === 'disconnected'
					? `${memberName} disconnected.`
					: `${memberName} left the party.`;

		for (const remaining of party.members) {
			remaining.sendSystemMessage(`${actionText}${leaderNotice}`);
			this.#sendPartySync(remaining, party);
		}
	}

	#disbandParty(party, reasonMessage) {
		const members = [...party.members];
		party.members = [];
		this.#parties.delete(party.id);

		// Invalidate any pending invites pointing to this party
		for (const [targetId, inviterMap] of this.#invites.entries()) {
			for (const [inviterId, invite] of inviterMap.entries()) {
				if (invite.partyId === party.id) {
					inviterMap.delete(inviterId);
				}
			}
			if (inviterMap.size === 0) {
				this.#invites.delete(targetId);
			}
		}

		for (const member of members) {
			this.#clientParty.delete(member.connectionId);
			if (reasonMessage) {
				member.sendSystemMessage(reasonMessage);
			}
			this.#sendPartySync(member, null);
		}
	}

	#sendPartySync(recipient, party) {
		const memberCount = party ? Math.min(party.members.length, 255) : 0;
		const targetInvites = this.#invites.get(recipient.connectionId);
		const inviteList = targetInvites ? Array.from(targetInvites.values()) : [];
		const inviteCount = Math.min(inviteList.length, 255);
		const buffer = Buffer.alloc(10 + memberCount * 8 + inviteCount * 8);
		buffer.writeBigUInt64LE(party ? getClientWireId(party.leader) : BigInt(0), 0);
		buffer.writeUInt8(memberCount, 8);
		for (let i = 0; i < memberCount; i++) {
			buffer.writeBigUInt64LE(getClientWireId(party.members[i]), 9 + i * 8);
		}
		const inviteOffset = 9 + memberCount * 8;
		buffer.writeUInt8(inviteCount, inviteOffset);
		for (let i = 0; i < inviteCount; i++) {
			buffer.writeBigUInt64LE(getClientWireId(inviteList[i].inviter), inviteOffset + 1 + i * 8);
		}
		recipient.sendMDataPackets(
			MData.make({ accountId: 0 }, PARTY_SYNC_SLOT, buffer, MData.scope.personal)
		);
	}

	#handlePartyItemUse(client, data) {
		if (!Buffer.isBuffer(data) || data.length !== 14) {
			return;
		}
		const party = this.getPartyForClient(client);
		if (!party) return;

		const targetWireId = data.readBigUInt64LE(0);
		const actorIndex = data.readUInt8(8);
		const itemId = data.readInt32LE(9);
		if (actorIndex >= 8 || itemId <= 0) {
			return;
		}

		const target = party.members.find((m) => getClientWireId(m) === targetWireId);
		if (!target || target.connectionId === client.connectionId) return;

		target.sendMDataPackets(
			MData.make(client, PARTY_ITEM_USE_SLOT, Buffer.from(data), MData.scope.personal)
		);
	}

	#handleBattleStart(client, data) {
		if (!Buffer.isBuffer(data) || data.length < BATTLE_START_HEADER_BYTES) {
			return;
		}
		const party = this.getPartyForClient(client);
		if (!party || !client.map) return;

		// Ignore if already in a battle
		if (this.getBattleForClient(client)) return;

		const troopId = data.readInt32LE(12);
		const terrainId = data.readInt32LE(16);
		const formation = data.readUInt8(20);
		const condition = data.readUInt8(21);
		if (troopId <= 0 || terrainId < 0 || formation > 2 || condition > 4) {
			return;
		}

		const mapId = client.map.id;
		const participants = party.members.filter(
			(m) => m.map && m.map.id === mapId && !this.getBattleForClient(m)
		);
		if (participants.length < 2) {
			return;
		}

		const battleId = this.#nextBattleId++;
		const troopData = Buffer.alloc(BATTLE_START_HEADER_BYTES);
		data.copy(troopData, 0, 0, BATTLE_START_HEADER_BYTES);
		troopData[87] = 0; // Ensure background string is null-terminated
		const battle = {
			id: battleId,
			host: client,
			participants: [...participants],
			mapId,
			troopData,
		};
		this.#battles.set(battleId, battle);
		for (const p of participants) {
			this.#clientBattle.set(p.connectionId, battleId);
		}

		this.#broadcastBattleStart(battle, client);
		LogHelper.log(`Started multiplayer battle ${battleId} on map ${mapId} with ${participantCountForLog(participants)} participants`);
	}

	handleMapJoin(client) {
		if (!client || !client.map) return;
		const party = this.getPartyForClient(client);
		if (!party || this.getBattleForClient(client)) return;

		const mapId = client.map.id;
		const ongoingBattle = party.members
			.map((m) => this.getBattleForClient(m))
			.find((b) => b && b.mapId === mapId);
		if (!ongoingBattle) return;

		ongoingBattle.participants.push(client);
		this.#clientBattle.set(client.connectionId, ongoingBattle.id);
		this.#broadcastBattleStart(ongoingBattle, ongoingBattle.host);
		LogHelper.log(`Player ${getClientDisplayName(client)} joined ongoing battle ${ongoingBattle.id} on map ${mapId}`);
	}

	getClientStateByAccountId(accountId) {
		const empty = {
			selfId: null,
			isInParty: false,
			isLeader: false,
			members: [],
			invites: [],
		};
		if (!accountId) return empty;
		const targetId = String(accountId);
		const client = Object.values(this.#gameserver.clients).find(
			(c) => c.accountId && String(c.accountId) === targetId
		);
		if (!client) return empty;

		const party = this.getPartyForClient(client);
		const members = party
			? party.members.map((m) => ({
				id: getClientPlayerId(m),
				name: m.username || null,
				accountType: m.accountType || 'anonymous',
			}))
			: [];
		const targetInvites = this.#invites.get(client.connectionId);
		const invites = targetInvites
			? Array.from(targetInvites.values()).map((inv) => ({
				id: getClientPlayerId(inv.inviter),
				name: inv.inviter.username || null,
				accountType: inv.inviter.accountType || 'anonymous',
			}))
			: [];

		return {
			selfId: getClientPlayerId(client),
			isInParty: Boolean(party),
			isLeader: Boolean(party && party.leader.connectionId === client.connectionId),
			members,
			invites,
		};
	}

	#broadcastBattleStart(battle, sender) {
		const participantCount = Math.min(battle.participants.length, 255);
		const out = Buffer.alloc(BATTLE_START_HEADER_BYTES + participantCount * 8);
		battle.troopData.copy(out, 0, 0, BATTLE_START_HEADER_BYTES);
		out.writeUInt32LE(battle.id, 0);
		out.writeBigUInt64LE(getClientWireId(battle.host), 4);
		out.writeUInt8(participantCount, BATTLE_START_HEADER_BYTES - 1);
		for (let i = 0; i < participantCount; i++) {
			out.writeBigUInt64LE(getClientWireId(battle.participants[i]), BATTLE_START_HEADER_BYTES + i * 8);
		}

		for (const p of battle.participants) {
			p.sendMDataPackets(
				MData.make(sender, BATTLE_START_SLOT, Buffer.from(out), MData.scope.personal)
			);
		}
	}

	#handleBattleAction(client, data) {
		if (!Buffer.isBuffer(data) || data.length !== BATTLE_ACTION_BYTES) {
			return;
		}
		const battle = this.getBattleForClient(client);
		if (!battle) return;

		const battleId = data.readUInt32LE(0);
		if (battleId !== battle.id) return;

		const isEnemy = data.readUInt8(13) !== 0;
		if (isEnemy) {
			if (battle.host.connectionId !== client.connectionId) {
				return;
			}
		} else {
			const actorOwnerId = data.readBigUInt64LE(4);
			if (actorOwnerId !== getClientWireId(client)) {
				return;
			}
		}

		for (const p of battle.participants) {
			if (p.connectionId === client.connectionId) continue;
			p.sendMDataPackets(
				MData.make(client, BATTLE_ACTION_SLOT, Buffer.from(data), MData.scope.personal)
			);
		}
	}

	#handleBattleAtb(client, data) {
		if (!Buffer.isBuffer(data) || data.length < BATTLE_ATB_HEADER_BYTES) {
			return;
		}
		const battle = this.getBattleForClient(client);
		if (!battle || battle.host.connectionId !== client.connectionId) {
			return;
		}
		const battleId = data.readUInt32LE(0);
		if (battleId !== battle.id) {
			return;
		}
		const enemyCount = data.readUInt8(4);
		const allyCount = data.readUInt8(5);
		const expectedLength = BATTLE_ATB_HEADER_BYTES + (enemyCount + allyCount) * 4;
		if (data.length !== expectedLength) {
			return;
		}
		for (const p of battle.participants) {
			if (p.connectionId === client.connectionId) continue;
			p.sendMDataPackets(
				MData.make(client, BATTLE_ATB_SLOT, Buffer.from(data), MData.scope.personal)
			);
		}
	}

	#handleBattleLeavePacket(client, data) {
		if (!Buffer.isBuffer(data) || data.length !== BATTLE_LEAVE_BYTES) {
			return;
		}
		const battle = this.getBattleForClient(client);
		if (!battle) return;
		const battleId = data.readUInt32LE(0);
		if (battleId !== battle.id) return;

		const reason = data.readUInt8(20);
		if (reason === BATTLE_LEAVE_REASON.battleEnded) {
			this.#endBattle(battle);
			return;
		}
		this.#removeClientFromBattle(client, BATTLE_LEAVE_REASON.finished);
	}

	#removeClientFromBattle(client, reason) {
		const battle = this.getBattleForClient(client);
		if (!battle) return;

		this.#clientBattle.delete(client.connectionId);
		const idx = battle.participants.findIndex((p) => p.connectionId === client.connectionId);
		if (idx >= 0) {
			battle.participants.splice(idx, 1);
		}

		if (battle.participants.length === 0) {
			this.#battles.delete(battle.id);
			return;
		}

		let newHostId = BigInt(0);
		if (battle.host.connectionId === client.connectionId) {
			battle.host = battle.participants[0];
			newHostId = getClientWireId(battle.host);
		}

		const out = Buffer.alloc(BATTLE_LEAVE_BYTES);
		out.writeUInt32LE(battle.id, 0);
		out.writeBigUInt64LE(getClientWireId(client), 4);
		out.writeBigUInt64LE(newHostId, 12);
		out.writeUInt8(reason, 20);

		for (const p of battle.participants) {
			p.sendMDataPackets(
				MData.make({ accountId: 0 }, BATTLE_LEAVE_SLOT, out, MData.scope.personal)
			);
		}
	}

	#endBattle(battle) {
		for (const p of battle.participants) {
			this.#clientBattle.delete(p.connectionId);
		}
		battle.participants = [];
		this.#battles.delete(battle.id);
	}
}

module.exports = {
	PartyManager,
	PARTY_SYNC_SLOT,
	PARTY_ITEM_USE_SLOT,
	BATTLE_START_SLOT,
	BATTLE_ACTION_SLOT,
	BATTLE_LEAVE_SLOT,
	BATTLE_ATB_SLOT,
	BATTLE_LEAVE_REASON,
	getClientPlayerId,
	getClientWireId,
	parsePartyCommandText,
};
