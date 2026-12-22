const WebSocket = require('ws');
const MData = require('../multplayerdata/mdata');
const BufferBuilder = require('../bufferbuilder');
const config = require('../conf/conf');
const LogHelper = require('../loghelper');
const { validateSession, isAccountBanned, isIpBanned } = require('../server/database');
const { clientIpFromRequest } = require('../server/rate-limit');

const MAX_DATA_BATCH_BYTES = 1024 * 1024;
const MAX_DATA_PAYLOAD_LENGTH = 0xffff;

let lastConnectionId = 1;

const PacketType = {
	connect: 0,
	inmap: 1,
	disconnect: 2,
	mdata: 3,
	id: 4
}

class MClient {
	#wsConnection;
	#connectionId;
	#accountId;
	#accountType;
	#username;
	#guestUuid;
	#game;
	#map;
	#server;
	#pendingMData = [];
	#mdataFlushScheduled = false;
	mdata;
	#ip;
	#banned = false;

	constructor(wsConnection, request, server) {
		this.#wsConnection = wsConnection;
		this.#server = server;
		this.#connectionId = lastConnectionId++;

		this.#ip = clientIpFromRequest(request, config.server.trustProxy);
		this.#banned = isIpBanned(this.#ip);
		
		const url = new URL(request.url, "http://localhost");
		const gameServerName = url.searchParams.get("game");
		
		const cookieHeader = request.headers.cookie || '';
		const tokenMatch = cookieHeader.match(/auth_token=([^;]+)/);
		const token = tokenMatch ? tokenMatch[1] : null;
		
		let session = null;
		if (token) {
			session = validateSession(token);
		}
		
		if (session) {
			this.#accountId = session.accountId;
			this.#accountType = session.accountType;
			this.#username = session.username;
			this.#guestUuid = session.guestUuid;
			this.#banned = this.#banned || isAccountBanned(this.#accountId);
			LogHelper.log(`Authenticated client connected: accountId=${this.#accountId}, type=${this.#accountType}, game="${gameServerName}"${this.#banned ? ', banned' : ''}`);
		} else {
			this.#accountId = null;
			this.#accountType = 'anonymous';
			this.#username = `Guest${this.#connectionId}`;
			this.#guestUuid = null;
			LogHelper.log(`Anonymous client connected: connectionId=${this.#connectionId}, game="${gameServerName}"`);
		}
		
		this.#game = server.getGameServer(gameServerName);
		this.#game.connectClient(this);
		this.mdata = new MData();
		this.friendLocation = null;
	}

	get map() { return this.#map; }
	set map(map) { 
		if(this.#map) {
			this.#map.disconnectClient(this);
		}
		this.friendLocation = null;
		this.#map = map; 
		map.connectClient(this);
	}

	get game() { return this.#game; }

	get server() { return this.#server; }

	get connectionId() { return this.#connectionId; }

	get accountId() { return this.#accountId; }

	get accountType() { return this.#accountType; }

	get username() { return this.#username; }

	get guestUuid() { return this.#guestUuid; }

	get ws() { return this.#wsConnection; }

	get ip() { return this.#ip; }

	get isBanned() { return this.#banned; }

	setBanned(banned) {
		const next = Boolean(banned);
		if (next === this.#banned) return;
		this.#banned = next;
		if (!this.#map) return;
		// Keep the client joined to its map while banned so it keeps
		// receiving packets from the other players; the map only hides
		// it from them (and shows it again on unban).
		if (next) {
			this.#map.clientBanned(this);
		} else {
			this.#map.clientUnbanned(this);
		}
		this.#server.handleMapOccupancyChange?.(this.#map);
	}

	// Room the receiver is in, written at the end of connect/inmap/disconnect
	// packets and data packets. The packets can reach a client after it already
	// moved to another room: the client compares this with its current room and
	// ignores the ones meant for the room it left.
	get #mapId() {
		return this.#map ? this.#map.id : 0;
	}

	sendConnectPacket(client) {
		this.#flushMDataPackets();
		let buffer = new BufferBuilder();
		buffer.addUint8Array([PacketType.connect]);
		const accountId = client.accountId ? BigInt(client.accountId) : BigInt(0);
		buffer.addUint64Array([accountId]);
		buffer.addUint32Array([this.#mapId]);
		this.ws.send(buffer.get());
		LogHelper.log(`Outgoing connect: client ${this.connectionId}, accountId=${accountId}, data: ${buffer.get().toString("hex")}`)
	}

	sendInMapPacket(client) {
		this.#flushMDataPackets();
		let buffer = new BufferBuilder();
		buffer.addUint8Array([PacketType.inmap]);
		const accountId = client.accountId ? BigInt(client.accountId) : BigInt(0);
		buffer.addUint64Array([accountId]);
		buffer.addUint32Array([this.#mapId]);
		this.ws.send(buffer.get());
		LogHelper.log(`Outgoing in map: client ${this.connectionId}, accountId=${accountId}, data: ${buffer.get().toString("hex")}`)
	}

	sendMDataPacket(mdataSlot, forceEcho = false) {
		if((mdataSlot.owner.connectionId == this.#connectionId) && !config.echo && !forceEcho) return;
		if (!Buffer.isBuffer(mdataSlot.blob)) {
			LogHelper.warn(`Rejected outgoing data slot ${mdataSlot.slot} with a non-buffer payload`);
			return;
		}
		if (mdataSlot.blob.length > config.rules.mdata.maxSlotDataSize) {
			LogHelper.warn(`Rejected outgoing data slot ${mdataSlot.slot}: payload exceeds ${config.rules.mdata.maxSlotDataSize} bytes`);
			return;
		}
		if (mdataSlot.blob.length > MAX_DATA_PAYLOAD_LENGTH) {
			LogHelper.warn(`Rejected outgoing data slot ${mdataSlot.slot}: payload exceeds the 16-bit wire limit`);
			return;
		}
		this.#pendingMData.push({
			scope: mdataSlot.scope,
			ownerAccountId: mdataSlot.owner.accountId ? BigInt(mdataSlot.owner.accountId) : BigInt(0),
			mapId: this.#mapId,
			slot: mdataSlot.slot,
			blob: mdataSlot.blob
		});
		this.#scheduleMDataFlush();
	}

	#scheduleMDataFlush() {
		if (this.#mdataFlushScheduled) return;
		this.#mdataFlushScheduled = true;
		setImmediate(() => {
			this.#mdataFlushScheduled = false;
			this.#flushMDataPackets();
		});
	}

	#flushMDataPackets() {
		if (this.#pendingMData.length === 0) return;
		if (this.#wsConnection.readyState !== WebSocket.OPEN) {
			LogHelper.warn(`Discarding ${this.#pendingMData.length} queued data packets for a closed WebSocket`);
			this.#pendingMData = [];
			return;
		}

		const pending = this.#pendingMData;
		this.#pendingMData = [];
		let packetIndex = 0;
		while (packetIndex < pending.length) {
			const first = pending[packetIndex];
			const headerSize = 16;
			let groupEnd = packetIndex;
			let batchSize = headerSize;
			while (
				groupEnd < pending.length &&
				groupEnd - packetIndex < 0xffff
			) {
				const record = pending[groupEnd];
				if (
					record.scope !== first.scope ||
					record.ownerAccountId !== first.ownerAccountId ||
					record.mapId !== first.mapId
				) {
					break;
				}
				const recordSize = 4 + record.blob.length;
				if (batchSize + recordSize > MAX_DATA_BATCH_BYTES) break;
				batchSize += recordSize;
				groupEnd++;
			}

			if (groupEnd === packetIndex) {
				LogHelper.warn("Unable to encode outgoing data batch within the message size limit");
				packetIndex++;
				continue;
			}

			const count = groupEnd - packetIndex;
			const buffer = Buffer.alloc(batchSize);
			buffer.writeUInt8(PacketType.mdata, 0);
			buffer.writeUInt8(first.scope, 1);
			buffer.writeBigUInt64LE(first.ownerAccountId, 2);
			buffer.writeUInt32LE(first.mapId, 10);
			buffer.writeUInt16LE(count, 14);

			let offset = headerSize;
			for (let i = packetIndex; i < groupEnd; i++) {
				const record = pending[i];
				buffer.writeUInt16LE(record.slot, offset);
				buffer.writeUInt16LE(record.blob.length, offset + 2);
				record.blob.copy(buffer, offset + 4);
				offset += 4 + record.blob.length;
			}
			this.#wsConnection.send(buffer);
			packetIndex = groupEnd;
		}
	}
	
	echoId() 
	{
		this.#flushMDataPackets();
		let buffer = new BufferBuilder();
		buffer.addUint8Array([PacketType.id]);
		const accountId = this.accountId ? BigInt(this.accountId) : BigInt(this.connectionId);
		buffer.addUint64Array([accountId]);
		this.ws.send(buffer.get());
	}

	sendMDataPackets(mdataSlots) {
		if(Array.isArray(mdataSlots)) {
			for(let m of mdataSlots) {
				if(m)
					this.sendMDataPacket(m);
			}
		} else {
			this.sendMDataPacket(mdataSlots);
		}
	}

	sendDisconnectPacket(client) {
		this.#flushMDataPackets();
		let buffer = new BufferBuilder();
		buffer.addUint8Array([PacketType.disconnect]);
		const accountId = client.accountId ? BigInt(client.accountId) : BigInt(0);
		buffer.addUint64Array([accountId]);
		buffer.addUint32Array([this.#mapId]);
		this.ws.send(buffer.get());
		LogHelper.log(`Outgoing disconnect: client ${this.connectionId}, accountId=${accountId}, data: ${buffer.get().toString("hex")}`)
	}

	sendSystemMessage(messageString) 
	{
		const CHAT_MESSAGE_SLOT = 11;
		const authorStr = "[info]";
		const message = messageString;
		const chatMessageData = Buffer.alloc(512+32);
		chatMessageData.fill(0);
		const encoder = new TextEncoder();
		chatMessageData.set(encoder.encode(authorStr).slice(0, 32), 0);
		chatMessageData.set(encoder.encode(message).slice(0, 512), 32);
		this.sendMDataPackets(MData.make({accountId: 0}, CHAT_MESSAGE_SLOT, chatMessageData, MData.scope.responce));		
	}

	updateAuthSession(session) {
		const accountId = session?.accountId ?? null;
		const accountType = session?.accountType ?? 'anonymous';
		const username = session ? (session.username ?? null) : `Guest${this.#connectionId}`;
		const guestUuid = session?.guestUuid ?? null;
		const identityChanged = accountId !== this.#accountId
			|| accountType !== this.#accountType
			|| username !== this.#username
			|| guestUuid !== this.#guestUuid;
		const banned = isIpBanned(this.#ip) || (accountId ? isAccountBanned(accountId) : false);

		if (!identityChanged) {
			this.setBanned(banned);
			return false;
		}

		const map = this.#map;
		if (map && !this.#banned) {
			map.clientIdentityChanging(this);
		}

		this.#accountId = accountId;
		this.#accountType = accountType;
		this.#username = username;
		this.#guestUuid = guestUuid;
		this.#banned = banned;

		if (map && !this.#banned) {
			map.clientIdentityChanged(this);
		}
		return true;
	}
}

module.exports = MClient;