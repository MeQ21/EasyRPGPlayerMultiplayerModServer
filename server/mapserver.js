const MData = require("../multplayerdata/mdata");
const config = require('../conf/conf');
const LogHelper = require("../loghelper");
const { NpcSyncModule } = require("./modules/npc-sync");
const { ChatRateLimiter } = require("./chat-rate-limit");
const { ChatRelay } = require("./chat-relay");
const { parsePersonalChatMessage, decodeChatPayload } = require("./chat-message");
const {
	extractReplySnippet,
	parseIncomingReplyPrefix,
	buildAuthoritativeReplyWireMessage,
	encodeChatPayload,
} = require("./chat-reply");
const { getAccountPfp, saveGlobalChatMessage, getGlobalChatMessageById } = require("./database");

// Slot of the chat messages (DataPacketSlot::chatmsg in the game). The payload is the
// nametag (32 bytes) and then the message (up to 512 bytes, UTF-8, ends with a 0 byte).
const CHAT_MESSAGE_SLOT = 11;
const CHAT_NAMETAG_BYTES = 32;

/** Number of characters (not bytes) of the message inside a chat message payload. */
function extractChatMessageText(payload) {
	if (!Buffer.isBuffer(payload) || payload.length < CHAT_NAMETAG_BYTES) {
		return '';
	}
	const message = payload.subarray(CHAT_NAMETAG_BYTES);
	const end = message.indexOf(0);
	return message.toString('utf8', 0, end < 0 ? message.length : end);
}

function chatMessageCharacters(payload) {
	return Array.from(extractChatMessageText(payload)).length;
}
// One limiter for the whole server, so changing maps or games doesn't refill the tokens
const chatRateLimiter = new ChatRateLimiter(config.rules.chatRateLimit);
// One relay connection for the whole server, so global chat from every game
// reaches the same Discord channel
const chatRelay = new ChatRelay(
	config.server.chatRelayHost,
	config.server.chatRelayPort,
	config.server.publicUrl
);

const MAX_DATA_BATCH_BYTES = 1024 * 1024;
const MAX_DATA_BATCH_RECORDS = 0xffff;
const {
	VARIABLE_SYNC_SLOT,
	SWITCH_SYNC_SLOT,
	EVENT_PAGE_SYNC_SLOT,
	SYNC_RULES_UPDATE_SLOT,
	MAX_SYNC_ID,
} = require("../client/mdata-encoding");
class MapServer {
	clients;
	gameserver;
	mdata;
	clientCount;
	id;
	eventPageSyncState;
	constructor(id, gameserver) {
		this.clients = {};
		this.gameserver = gameserver;
		this.mdata = new MData();
		this.clientCount = 0;
		this.id = id;
		this.eventPageSyncState = new Map();
		this.npcSync = config.rules.npcSync?.enabled ? new NpcSyncModule(this) : null;
	}

	processPacket(client, data) {
		if(client.isBanned) return;
		const packets = this.parsePacketBatch(data);
		if (!packets) return;

		for (const packet of packets) {
			this.processDataPacket(client, packet);
		}
	}

	processDataPacket(client, packet) {
		if(client.isBanned) return;
		// Packets for every game are for the server's own messages only, never from players
		if(packet.flags.broadcastForServer || packet.flags.saveForServer) {
			LogHelper.warn(`Client ${client.connectionId} sent data for every game, only the server can`);
			return;
		}
		if(packet.slot > config.rules.mdata.maxSlot)
		{
			LogHelper.warn(`Client ${client.connectionId} send data with slot id to lange, max allowed is ${config.rules.mdata.maxSlot} received is ${packet.slot}`);	
			return;
		}
		if(packet.data.length > config.rules.mdata.maxSlotDataSize) 
		{
			LogHelper.warn(`Client ${client.connectionId} sent data too large, max allowed is ${config.rules.mdata.maxSlotDataSize} received is ${packet.data.length}`);
			return;
		}
		if (packet.slot === VARIABLE_SYNC_SLOT || packet.slot === SWITCH_SYNC_SLOT) {
			if (!packet.flags.broadcastForGame || !this.gameserver.handleVariableSwitchSync(packet.slot, packet.data)) {
				LogHelper.warn(`Rejected invalid variable/switch sync packet from client ${client.connectionId}`);
			}
			return;
		}
		if (packet.slot === EVENT_PAGE_SYNC_SLOT) {
			if (!packet.flags.broadcastForMap || !this.handleEventPageSync(client, packet.data)) {
				LogHelper.warn(`Rejected invalid event page sync packet from client ${client.connectionId}`);
			}
			return;
		}
		if (packet.slot === SYNC_RULES_UPDATE_SLOT) {
			LogHelper.warn(`Rejected client sync-rules update from ${client.connectionId}`);
			return;
		}
		let outgoingPacketData = packet.data;
		if(packet.slot == CHAT_MESSAGE_SLOT) {
			const sender = client.accountId ? `account:${client.accountId}` : `ip:${client.ip}`;
			const result = chatRateLimiter.tryConsume(sender, chatMessageCharacters(packet.data));
			if(!result.allowed) {
				client.sendSystemMessage(`You are sending messages too fast, wait ${Math.ceil(result.retryAfterMs / 1000)}s before trying again.`);
				return;
			}
			const rawChatText = extractChatMessageText(packet.data);
			if (this.gameserver.partyManager.handleChatCommand(client, rawChatText)) {
				return;
			}
			const personalMessage = parsePersonalChatMessage(packet.data);
			if (personalMessage) {
				if (!personalMessage.message.trim()) {
					client.sendSystemMessage('Personal messages cannot be empty.');
					return;
				}
				const recipient = Object.values(this.gameserver.clients).find((candidate) =>
					personalMessage.recipientId.startsWith('conn-')
						? String(candidate.connectionId) === personalMessage.recipientId.slice(5)
						: candidate.accountId && String(candidate.accountId) === personalMessage.recipientId
				);
				if (!recipient) {
					client.sendSystemMessage('That player is no longer online.');
					return;
				}
				recipient.sendMDataPackets(MData.make(
					client,
					packet.slot,
					personalMessage.payload,
					MData.scope.personal
				));
				return;
			}
			// Global chat messages (sent with the broadcastForGame flag) are also
			// mirrored to the configured chat relay, which forwards them to Discord.
			// The sender's profile picture (registered accounts only) is looked up
			// so the relay can use it as the avatar of the Discord message.
			if(packet.flags.broadcastForGame) {
				const pfp = client.accountId ? getAccountPfp(client.accountId) : null;
				const { nametag, message } = decodeChatPayload(packet.data);
				let cleanMessage = message;
				let replyTo = null;
				const parsedReply = parseIncomingReplyPrefix(message);
				if (parsedReply) {
					cleanMessage = parsedReply.body;
					if (!cleanMessage.trim()) {
						return;
					}
					if (parsedReply.replyToId != null && config.rules.mdata.allowedBroadcastScope.game) {
						const targetRow = getGlobalChatMessageById(client.game.name, parsedReply.replyToId);
						if (targetRow) {
							replyTo = {
								id: targetRow.id,
								author: targetRow.author,
								snippet: extractReplySnippet(targetRow.message),
							};
						}
					}
					const wireMessage = replyTo
						? buildAuthoritativeReplyWireMessage(replyTo, cleanMessage)
						: cleanMessage;
					outgoingPacketData = encodeChatPayload(packet.data, wireMessage);
				}

				chatRelay.sendGlobalChatMessage(client.game.name, client.username, outgoingPacketData, {
					avatarUrl: pfp ? pfp.pfpUrl : null,
					replyTo,
					message: cleanMessage,
				});
				if (config.rules.mdata.allowedBroadcastScope.game) {
					if (cleanMessage) {
						try {
							saveGlobalChatMessage({
								gameId: client.game.name,
								accountId: client.accountId ? String(client.accountId) : null,
								author: nametag || client.username || 'Unknown',
								mapId: this.id ?? null,
								message: cleanMessage,
								replyToId: replyTo?.id ?? null,
								createdAt: Date.now()
							});
						} catch (error) {
							LogHelper.warn(`Failed to persist global chat message: ${error.message}`);
						}
					}
				}
			}
		}
		if(this.gameserver.partyManager.isPartySlot(packet.slot)) {
			this.gameserver.partyManager.handlePacket(client, packet.slot, packet.data);
			return;
		}
		if(this.npcSync?.isSlotHandledByThisModule(packet.slot)) {
			this.npcSync.processPacket(client, packet.slot, packet.data);
			return;
		}

		if(packet.flags.broadcastForMap && config.rules.mdata.allowedBroadcastScope.map)
			this.broadcastMData(MData.make(client, packet.slot, packet.data, MData.scope.map));

		if(packet.flags.broadcastForGame && config.rules.mdata.allowedBroadcastScope.game)
			this.gameserver.broadcastMData(MData.make(client, packet.slot, outgoingPacketData, MData.scope.game));

		if(packet.flags.saveForPlayer && config.rules.mdata.allowedStoreScope.player) {
			client.mdata.set(client, packet.slot, packet.data);
		}
		if(packet.flags.saveForMap && config.rules.mdata.allowedStoreScope.map) {
			this.mdata.set(client, packet.slot, packet.data);
		}
		if(packet.flags.saveForGame && config.rules.mdata.allowedStoreScope.game) {
			this.gameserver.mdata.set(client, packet.slot, packet.data);
		}
	}

	broadcastMData(mdataSlots, excludedClient = null) {
		for(let c in this.clients) {
			if (this.clients[c] !== excludedClient) {
				this.clients[c].sendMDataPackets(mdataSlots);
			}
		}
	}

	parsePacketBatch(data) {
		const flagsMap = {
			broadcastForMap: 0,//1
			broadcastForGame: 1,//2
			broadcastForServer: 2,//4
			saveForPlayer: 3,//8
			saveForMap: 4,//16
			saveForGame: 5,//32
			saveForServer: 6//64
		}

		if (!Buffer.isBuffer(data) || data.length === 0 || data.length >= MAX_DATA_BATCH_BYTES) {
			LogHelper.warn("Rejected empty, invalid, or oversized client data batch");
			return null;
		}

		const packets = [];
		let offset = 0;
		while (offset < data.length) {
			if (data.length - offset < 4) {
				LogHelper.warn("Rejected truncated client data batch group header");
				return null;
			}

			const flagsByte = data.readUInt8(offset);
			const slot = data.readUInt16LE(offset + 1);
			const count = data.readUInt8(offset + 3);
			offset += 4;
			if (count === 0) {
				LogHelper.warn("Rejected empty client data batch group");
				return null;
			}

			const flags = {};
			for (const flag in flagsMap) {
				flags[flag] = flagsByte & (1 << flagsMap[flag]);
			}

			for (let i = 0; i < count; i++) {
				if (data.length - offset < 2) {
					LogHelper.warn("Rejected truncated client data batch payload length");
					return null;
				}
				const payloadLength = data.readUInt16LE(offset);
				offset += 2;
				if (payloadLength > data.length - offset) {
					LogHelper.warn("Rejected truncated client data batch payload");
					return null;
				}
				if (packets.length >= MAX_DATA_BATCH_RECORDS) {
					LogHelper.warn("Rejected client data batch with too many records");
					return null;
				}
				packets.push({
					flags,
					slot,
					data: data.subarray(offset, offset + payloadLength)
				});
				offset += payloadLength;
			}
		}
		return packets;
	}

	connectClient(client) {
		const joiningIsBanned = client.isBanned;
		for(let c in this.clients) {
			const other = this.clients[c];
			if(other.isBanned) continue;
			client.sendInMapPacket(other);
		}
		this.clients[client.connectionId] = client;
		for(let c in this.clients) {
			const other = this.clients[c];
			if(other == client) continue;
			if(!joiningIsBanned) {
				other.sendConnectPacket(client);
				other.sendMDataPackets(client.mdata.getFull());
			}
			client.sendMDataPackets(other.mdata.getFull());
			client.sendMDataPackets(this.mdata.getFull());
		}
		const syncState = [...this.eventPageSyncState.values()];
		if (syncState.length > 0) client.sendMDataPackets(syncState);
		this.clientCount++;
		this.npcSync?.clientJoined(client);
		this.gameserver.mainserver.handleMapJoin?.(client, this);
		this.gameserver.mainserver.handleMapOccupancyChange?.(this);
	}

	disconnectClient(client) {
		delete this.clients[client.connectionId];
		for(let c in this.clients) {
			this.clients[c].sendDisconnectPacket(client);
		}
		this.clientCount--;
		this.npcSync?.clientLeft(client);
		this.gameserver.mainserver.handleMapOccupancyChange?.(this);
		if(this.clientCount === 0) {
			this.eventPageSyncState.clear();
			this.gameserver.removeEmptyMap(this);
		}
	}

	handleEventPageSync(client, data) {
		if (!Buffer.isBuffer(data) || data.length !== 4) {
			return false;
		}
		const eventId = data.readUInt16LE(0);
		if (eventId < 1 || eventId > MAX_SYNC_ID) {
			return false;
		}
		const stored = Buffer.from(data);
		const state = MData.make(null, EVENT_PAGE_SYNC_SLOT, stored, MData.scope.map);
		this.eventPageSyncState.set(eventId, state);
		this.broadcastMData(state, client);
		return true;
	}

	clientIdentityChanging(client) {
		for (let c in this.clients) {
			const other = this.clients[c];
			if (other !== client) {
				other.sendDisconnectPacket(client);
			}
		}
	}

	clientIdentityChanged(client) {
		for (let c in this.clients) {
			const other = this.clients[c];
			if (other === client) continue;
			other.sendConnectPacket(client);
			other.sendMDataPackets(client.mdata.getFull());
		}
	}

	// A client banned while already in the map stays in `clients` so it keeps
	// receiving packets from the other players; only its visibility to them
	// is removed (disconnect announcement + NPC state), mirroring a client
	// that connected while already banned.
	clientBanned(client) {
		for(let c in this.clients) {
			const other = this.clients[c];
			if(other == client) continue;
			other.sendDisconnectPacket(client);
		}
		this.npcSync?.clientLeft(client);
	}

	// Reverse of clientBanned: announce the client to the other players
	// again and restore its NPC sync membership. The client itself needs no
	// catch-up packets: it received everyone else's packets while banned.
	clientUnbanned(client) {
		for(let c in this.clients) {
			const other = this.clients[c];
			if(other == client) continue;
			other.sendConnectPacket(client);
			other.sendMDataPackets(client.mdata.getFull());
		}
		this.npcSync?.clientJoined(client);
	}
}

module.exports = MapServer;