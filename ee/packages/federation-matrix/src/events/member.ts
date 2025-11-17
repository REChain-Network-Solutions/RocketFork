import { Room, api } from '@rocket.chat/core-services';
import type { Emitter } from '@rocket.chat/emitter';
import type { HomeserverEventSignatures, UserID, RoomID } from '@rocket.chat/federation-sdk';
import { federationSDK } from '@rocket.chat/federation-sdk';
import { Logger } from '@rocket.chat/logger';
import { Rooms, Subscriptions, Users } from '@rocket.chat/models';

import { createOrUpdateFederatedUser, getUsernameServername } from '../FederationMatrix';
import { getOrCreateFederatedRoom, getOrCreateFederatedUser } from './helpers';

const logger = new Logger('federation-matrix:member');

type MembershipEvent = HomeserverEventSignatures['homeserver.matrix.membership'];

async function membershipJoinAction(data: HomeserverEventSignatures['homeserver.matrix.membership']) {
	const room = await Rooms.findOne({ 'federation.mrid': data.room_id });
	if (!room) {
		logger.warn(`No bridged room found for room_id: ${data.room_id}`);
		return;
	}

	const [username, serverName, isLocal] = getUsernameServername(data.sender, federationSDK.getConfig('serverName'));

	// for local users we must to remove the @ and the server domain
	const localUser = isLocal && (await Users.findOneByUsername(username));

	if (localUser) {
		const subscription = await Subscriptions.findOneByRoomIdAndUserId(room._id, localUser._id);
		if (subscription) {
			return;
		}
		await Room.addUserToRoom(room._id, localUser);
		return;
	}

	if (!serverName) {
		throw new Error('Invalid sender format, missing server name');
	}

	const insertedId = await createOrUpdateFederatedUser({
		username: data.event.state_key,
		origin: serverName,
		name: data.content.displayname || (data.state_key as `@${string}:${string}`),
	});

	const user = await Users.findOneById(insertedId);

	if (!user) {
		console.warn(`User with ID ${insertedId} not found after insertion`);
		return;
	}
	await Room.addUserToRoom(room._id, user);
}

async function handleInvite(event: MembershipEvent): Promise<void> {
	// eslint-disable-next-line @typescript-eslint/naming-convention
	const { room_id, sender, state_key, event_id, content, stripped_state } = event;

	const inviterUser = await getOrCreateFederatedUser(sender as UserID);
	if (!inviterUser) {
		logger.error(`Failed to get or create inviter user: ${sender}`);
		return;
	}

	const inviteeUser = await getOrCreateFederatedUser(state_key as UserID);
	if (!inviteeUser) {
		logger.error(`Failed to get or create invitee user: ${state_key}`);
		return;
	}

	const roomType = content.membership === 'invite' && content?.is_direct ? 'd' : 'c';

	const createState = stripped_state?.find((state) => state.type === 'm.room.create');
	const roomOriginDomain = createState?.sender?.split(':')?.pop();

	const roomNameState = stripped_state?.find((state) => state.type === 'm.room.name');
	const matrixRoomName = roomNameState?.content?.name;

	// if is a DM, use the sender username as the room name
	// otherwise, use the matrix room name and the room origin domain
	let roomName: string;
	if (content?.is_direct) {
		roomName = sender;
	} else if (matrixRoomName && roomOriginDomain) {
		roomName = `${matrixRoomName}:${roomOriginDomain}`;
	} else {
		roomName = `${room_id}:${roomOriginDomain}`;
	}

	// TODO: Consider refactoring to create federated rooms using the Matrix roomId as the Rocket.Chat room name and set the display (visual) name as the fName property.
	const roomFName = roomName;

	const room = await getOrCreateFederatedRoom(
		room_id as RoomID,
		roomFName,
		roomType,
		inviterUser._id as UserID,
		inviterUser.username as UserID,
	);
	if (!room) {
		logger.error(`Room not found or could not be created: ${room_id}`);
		return;
	}

	await Room.addUserToRoom(room._id, inviteeUser, inviterUser, {
		invited: true,
		federation: { inviteEventId: event_id, inviterUsername: inviterUser.username },
	});

	logger.info(`Successfully processed invite event ${event_id}`);
}

async function handleJoin(event: MembershipEvent): Promise<void> {
	// eslint-disable-next-line @typescript-eslint/naming-convention
	const { room_id, state_key, event_id } = event;

	const joiningUser = await getOrCreateFederatedUser(state_key as UserID);
	if (!joiningUser) {
		logger.error(`Failed to get or create joining user: ${state_key}`);
		return;
	}

	const room = await Rooms.findOne({ 'federation.mrid': room_id });
	if (!room) {
		logger.warn(`Join event for unknown room: ${room_id} - user may be joining before room creation event received`);
		return membershipJoinAction(event);
	}

	const subscription = await Subscriptions.findOne({
		'rid': room._id,
		'u._id': joiningUser._id,
	});

	if (!subscription) {
		logger.info(`User ${state_key} joining room ${room_id} directly (no prior invite)`);
		return membershipJoinAction(event);
	}

	logger.info(`User ${state_key} accepting invite to room ${room_id}`);

	await Subscriptions.updateOne(
		{ _id: subscription._id },
		{
			$unset: {
				'invited': 1,
				'federation.inviteEventId': 1,
				'federation.inviterUsername': 1,
			},
			$set: {
				open: true,
				alert: false,
				_updatedAt: new Date(),
			},
		},
	);

	logger.info(`Successfully processed join event ${event_id}`);
}

async function handleLeave(event: MembershipEvent): Promise<void> {
	// eslint-disable-next-line @typescript-eslint/naming-convention
	const { room_id, state_key } = event;

	const leavingUser = await getOrCreateFederatedUser(state_key as UserID);
	if (!leavingUser) {
		logger.error(`Failed to get or create leaving user: ${state_key}`);
		return;
	}

	const room = await Rooms.findOne({ 'federation.mrid': room_id });
	if (!room) {
		logger.warn(`Leave event for unknown room: ${room_id}`);
		return;
	}

	const subscription = await Subscriptions.findOne({
		'rid': room._id,
		'u._id': leavingUser._id,
	});
	if (!subscription) {
		logger.warn(`Leave event for user without subscription: ${state_key} in room ${room_id}`);
		return;
	}

	const wasInvited = subscription.invited === true;
	if (wasInvited && room.t === 'd') {
		const dmSubscriptions = await Subscriptions.findByRoomId(room._id).toArray();
		await Subscriptions.deleteMany({ rid: room._id });

		for (const sub of dmSubscriptions) {
			void api.broadcast('watch.subscriptions', { clientAction: 'removed', subscription: sub });
		}

		await Rooms.deleteOne({ _id: room._id });
	} else {
		const deletedSubscription = await Subscriptions.removeByRoomIdAndUserId(room._id, leavingUser._id);
		if (deletedSubscription) {
			void api.broadcast('watch.subscriptions', { clientAction: 'removed', subscription: deletedSubscription });
		}

		if (!wasInvited && room.t !== 'd') {
			await Rooms.incUsersCountById(room._id, -1);
		}
	}
}

export function member(emitter: Emitter<HomeserverEventSignatures>) {
	emitter.on('homeserver.matrix.membership', async (data) => {
		try {
			switch (data.content.membership) {
				case 'invite':
					await handleInvite(data);
					break;

				case 'join':
					await handleJoin(data);
					break;

				case 'leave':
					await handleLeave(data);
					break;

				default:
					logger.warn(`Unknown membership type: ${data.content.membership}`);
			}
		} catch (error) {
			logger.error('Failed to process Matrix membership event:', error);
		}
	});
}
