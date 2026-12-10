import type { PoolClient } from "pg";
import pool from "../../../config/database";
import {
  enqueueChatConversationRead,
  enqueueChatConversationUpsert,
  enqueueChatMessageCreated,
} from "../../../shared/realtime/realtime-outbox.service";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { findAssetIdsByStorageKeys } from "../../operational-media/repository/operational-media.repository";
import { normalizeStoredImagePath } from "../../../utils/imageStorage";

import type { ChatConversation, ChatDirectConversation, ChatGroupConversation, ChatMessage, ChatPhoto, ChatUser } from "../types/chat.types";

type DbQueryer = Pick<PoolClient, "query">;
const CHAT_TRANSACTION_NOOP = Symbol("CHAT_TRANSACTION_NOOP");

async function enqueueGroupConversationUpserts(params: {
  tx: DbQueryer;
  conversationId: string;
  groupName: string | null;
  userIds: readonly number[];
  mutationKey: string;
}): Promise<void> {
  const userIds = [...new Set(params.userIds)].sort((left, right) => left - right);
  for (const userId of userIds) {
    await enqueueChatConversationUpsert(
      params.tx,
      userId,
      {
        conversation_id: params.conversationId,
        type: "group",
        group_name: params.groupName,
      },
      {
        deduplicationKey: `chat:conversation:${params.conversationId}:${params.mutationKey}:recipient:${userId}`,
      }
    );
  }
}

type ChatUserRow = {
  id: number;
  username: string;
  name: string | null;
  surname: string | null;
  email: string | null;
  role: string | null;
  status: string | null;
  profile_picture?: string | null;
};

function mapUser(row: ChatUserRow, assets: Map<string, string>): ChatUser {
  const assetId = assets.get(normalizeStoredImagePath(row.profile_picture) ?? "") ?? null;
  return {
    id: row.id,
    username: row.username,
    name: row.name,
    surname: row.surname,
    email: row.email,
    role: row.role,
    status: row.status,
    profile_picture: null,
    profile_picture_asset: assetId ? { asset_id: assetId, status: "AVAILABLE" } : null,
  };
}

export async function repoGetChatUserById(userId: number): Promise<ChatUser | null> {
  const res = await pool.query<ChatUserRow>(
    `
      SELECT
        id::int AS id,
        username,
        name,
        surname,
        email,
        role,
        status,
        profile_picture
      FROM public.users
      WHERE id = $1::int
      LIMIT 1
    `,
    [userId]
  );
  const row = res.rows[0] ?? null;
  const assets = await findAssetIdsByStorageKeys([row?.profile_picture]);
  return row ? mapUser(row, assets) : null;
}

export async function repoListChatUsersByIds(userIds: number[]): Promise<ChatUser[]> {
  const seen = new Set<number>();
  const ids = userIds
    .map((n) => (Number.isFinite(n) ? Math.trunc(n) : 0))
    .filter((n) => n > 0)
    .filter((n) => {
      if (seen.has(n)) return false;
      seen.add(n);
      return true;
    });

  if (!ids.length) return [];

  const res = await pool.query<ChatUserRow>(
    `
      SELECT
        u.id::int AS id,
        u.username,
        u.name,
        u.surname,
        u.email,
        u.role,
        u.status,
        u.profile_picture
      FROM public.users u
      WHERE u.id = ANY($1::int[])
        AND COALESCE(NULLIF(lower(trim(u.status)), ''), 'active') NOT IN ('inactive', 'blocked', 'suspended')
      ORDER BY u.id ASC
    `,
    [ids]
  );

  const assets = await findAssetIdsByStorageKeys(res.rows.map((row) => row.profile_picture));
  return res.rows.map((row) => mapUser(row, assets));
}

export async function repoListChatUsers(params: { me_user_id: number; q?: string; limit?: number }): Promise<ChatUser[]> {
  const q = typeof params.q === "string" ? params.q.trim() : "";
  const limit = Math.max(1, Math.min(200, Math.trunc(params.limit ?? 50)));

  const res = await pool.query<ChatUserRow>(
    `
      SELECT
        u.id::int AS id,
        u.username,
        u.name,
        u.surname,
        u.email,
        u.role,
        u.status,
        u.profile_picture
      FROM public.users u
      WHERE u.id <> $1::int
        AND COALESCE(NULLIF(lower(trim(u.status)), ''), 'active') NOT IN ('inactive', 'blocked', 'suspended')
        AND (
          $2::text = ''
          OR lower(u.username) LIKE ('%' || lower($2::text) || '%')
          OR lower(COALESCE(u.email, '')) LIKE ('%' || lower($2::text) || '%')
          OR lower(COALESCE(u.name, '')) LIKE ('%' || lower($2::text) || '%')
          OR lower(COALESCE(u.surname, '')) LIKE ('%' || lower($2::text) || '%')
        )
      ORDER BY u.username ASC, u.id ASC
      LIMIT $3::int
    `,
    [params.me_user_id, q, limit]
  );

  const assets = await findAssetIdsByStorageKeys(res.rows.map((row) => row.profile_picture));
  return res.rows.map((row) => mapUser(row, assets));
}

type ConversationRow = {
  conversation_id: string;
  type: "direct" | "group";
  group_name: string | null;
  created_by: number | null;
  participant_count: number;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
  last_read_at: string | null;
  archived_at?: string | null;
  other_user_id: number | null;
  other_username: string | null;
  other_name: string | null;
  other_surname: string | null;
  other_email: string | null;
  other_role: string | null;
  other_status: string | null;
  other_profile_picture?: string | null;
  last_message_id: string | null;
  last_message_has_photo: boolean;
  last_message_sender_user_id: number | null;
  last_message_type: string | null;
  last_message_content: string | null;
  last_message_created_at: string | null;
  unread_count: number;
};

function mapConversation(row: ConversationRow, assets: Map<string, string>): ChatConversation {
  const lastMessage: ChatMessage | null = row.last_message_id
    ? {
        id: row.last_message_id,
        ...(row.last_message_has_photo ? { has_photo: true as const } : {}),
        conversation_id: row.conversation_id,
        sender_user_id: row.last_message_sender_user_id ?? 0,
        sender: null,
        message_type: (row.last_message_type ?? "text") === "text" ? "text" : "text",
        content: row.last_message_content ?? "",
        created_at: row.last_message_created_at ?? "",
      }
    : null;

  const base = {
    id: row.conversation_id,
    type: row.type,
    last_message: lastMessage,
    unread_count: Number.isFinite(row.unread_count) ? row.unread_count : 0,
    last_read_at: row.last_read_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_message_at: row.last_message_at,
  };

  if (row.type === "group") {
    const conv: ChatGroupConversation = {
      ...base,
      type: "group",
      group: {
        name: (row.group_name ?? "").trim() || "Groupe",
        participant_count: Number.isFinite(row.participant_count) ? row.participant_count : 0,
        created_by: row.created_by,
      },
    };
    return conv;
  }

  if (typeof row.other_user_id !== "number" || !row.other_username) {
    throw new Error("Invalid direct conversation row: missing other user");
  }

  const conv: ChatDirectConversation = {
    ...base,
    type: "direct",
    other_user: {
      id: row.other_user_id,
      username: row.other_username,
      name: row.other_name,
      surname: row.other_surname,
      email: row.other_email,
      role: row.other_role,
      status: row.other_status,
      profile_picture: null,
      profile_picture_asset: (() => {
        const assetId = assets.get(normalizeStoredImagePath(row.other_profile_picture) ?? "") ?? null;
        return assetId ? { asset_id: assetId, status: "AVAILABLE" as const } : null;
      })(),
    },
  };
  return conv;
}

async function repoListConversationsForUser(q: DbQueryer, params: { user_id: number; conversation_id?: string | null }) {
  const convFilter = typeof params.conversation_id === "string" && params.conversation_id.trim() ? params.conversation_id.trim() : null;

  const res = await q.query<ConversationRow>(
    `
      SELECT
        c.id::text AS conversation_id,
        c.type::text AS type,
        c.group_name,
        c.created_by::int AS created_by,
        c.created_at::text AS created_at,
        c.updated_at::text AS updated_at,
        c.last_message_at::text AS last_message_at,
        p.last_read_at::text AS last_read_at,
        p.archived_at::text AS archived_at,

        (
          SELECT COUNT(*)::int
          FROM public.chat_conversation_participants pp
          WHERE pp.conversation_id = c.id
        ) AS participant_count,

        ou.id::int AS other_user_id,
        ou.username AS other_username,
        ou.name AS other_name,
        ou.surname AS other_surname,
        ou.email AS other_email,
        ou.role AS other_role,
        ou.status AS other_status,
        ou.profile_picture AS other_profile_picture,

        lm.id::text AS last_message_id,
        EXISTS (SELECT 1 FROM public.chat_message_photos ph WHERE ph.message_id = lm.id) AS last_message_has_photo,
        lm.sender_user_id::int AS last_message_sender_user_id,
        lm.message_type AS last_message_type,
        lm.content AS last_message_content,
        lm.created_at::text AS last_message_created_at,

        (
          SELECT COUNT(*)::int
          FROM public.chat_messages m
          WHERE m.conversation_id = c.id
            AND m.deleted_at IS NULL
            AND m.sender_user_id <> $1::int
            AND m.created_at > COALESCE(p.last_read_at, 'epoch'::timestamptz)
        ) AS unread_count
      FROM public.chat_conversations c
      JOIN public.chat_conversation_participants p
        ON p.conversation_id = c.id
       AND p.user_id = $1::int
      LEFT JOIN LATERAL (
        SELECT
          u.id,
          u.username,
          u.name,
          u.surname,
          u.email,
          u.role,
          u.status,
          u.profile_picture
        FROM public.chat_conversation_participants op
        JOIN public.users u ON u.id = op.user_id
        WHERE op.conversation_id = c.id
          AND op.user_id <> $1::int
          AND c.type = 'direct'
        ORDER BY u.id ASC
        LIMIT 1
      ) ou ON true
      LEFT JOIN LATERAL (
        SELECT
          m.id,
          m.sender_user_id,
          m.message_type,
          m.content,
          m.created_at
        FROM public.chat_messages m
        WHERE m.conversation_id = c.id
          AND m.deleted_at IS NULL
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 1
      ) lm ON true
      WHERE c.type IN ('direct', 'group')
        AND (
          p.archived_at IS NULL
          OR COALESCE(c.last_message_at, c.updated_at, c.created_at) > p.archived_at
        )
        AND ($2::uuid IS NULL OR c.id = $2::uuid)
      ORDER BY COALESCE(c.last_message_at, c.updated_at, c.created_at) DESC, c.id DESC
      LIMIT 200
    `,
    [params.user_id, convFilter]
  );

  const assets = await findAssetIdsByStorageKeys(res.rows.map((row) => row.other_profile_picture));
  return res.rows.map((row) => mapConversation(row, assets));
}

export async function repoListChatConversations(params: { user_id: number }): Promise<ChatConversation[]> {
  return repoListConversationsForUser(pool, { user_id: params.user_id });
}

export async function repoGetChatConversation(params: { user_id: number; conversation_id: string }): Promise<ChatConversation | null> {
  const items = await repoListConversationsForUser(pool, { user_id: params.user_id, conversation_id: params.conversation_id });
  return items[0] ?? null;
}

export async function repoArchiveChatConversation(params: {
  user_id: number;
  conversation_id: string;
}): Promise<{ archived_at: string } | null> {
  const res = await pool.query<{ archived_at: string }>(
    `
      UPDATE public.chat_conversation_participants
      SET
        archived_at = now(),
        last_read_at = now()
      WHERE conversation_id = $1::uuid
        AND user_id = $2::int
      RETURNING archived_at::text AS archived_at
    `,
    [params.conversation_id, params.user_id]
  );

  const row = res.rows[0] ?? null;
  return row ? { archived_at: row.archived_at } : null;
}

export async function repoListChatConversationParticipants(params: {
  user_id: number;
  conversation_id: string;
}): Promise<ChatUser[] | null> {
  const res = await pool.query<ChatUserRow>(
    `
      SELECT
        u.id::int AS id,
        u.username,
        u.name,
        u.surname,
        u.email,
        u.role,
        u.status,
        u.profile_picture
      FROM public.chat_conversation_participants p
      JOIN public.chat_conversation_participants me
        ON me.conversation_id = p.conversation_id
       AND me.user_id = $2::int
      JOIN public.users u
        ON u.id = p.user_id
      WHERE p.conversation_id = $1::uuid
        AND COALESCE(NULLIF(lower(trim(u.status)), ''), 'active') NOT IN ('inactive', 'blocked', 'suspended')
      ORDER BY u.username ASC, u.id ASC
    `,
    [params.conversation_id, params.user_id]
  );

  if (!res.rows.length) return null;
  const assets = await findAssetIdsByStorageKeys(res.rows.map((row) => row.profile_picture));
  return res.rows.map((row) => mapUser(row, assets));
}

export async function repoListChatConversationParticipantUserIds(params: {
  conversation_id: string;
}): Promise<number[]> {
  const res = await pool.query<{ user_id: number }>(
    `
      SELECT user_id::int AS user_id
      FROM public.chat_conversation_participants
      WHERE conversation_id = $1::uuid
      ORDER BY user_id ASC
    `,
    [params.conversation_id]
  );
  return res.rows.map((r) => r.user_id);
}

export async function repoUpdateGroupConversationName(params: {
  conversation_id: string;
  name: string;
}): Promise<boolean> {
  const client = await pool.connect();
  try {
    return await withRealtimeOutboxTransaction(client, async (tx) => {
    const res = await tx.query<{ updated_at: string }>(
      `
        UPDATE public.chat_conversations
        SET
          group_name = $2::text,
          updated_at = clock_timestamp()
        WHERE id = $1::uuid
          AND type = 'group'
        RETURNING updated_at::text AS updated_at
      `,
      [params.conversation_id, params.name]
    );
    const updatedAt = res.rows[0]?.updated_at;
    if (!updatedAt) throw CHAT_TRANSACTION_NOOP;
    const participants = await tx.query<{ user_id: number }>(
      `SELECT user_id::int AS user_id
         FROM public.chat_conversation_participants
        WHERE conversation_id = $1::uuid
        ORDER BY user_id`,
      [params.conversation_id]
    );
    await enqueueGroupConversationUpserts({
      tx,
      conversationId: params.conversation_id,
      groupName: params.name,
      userIds: participants.rows.map((row) => row.user_id),
      mutationKey: `renamed:${updatedAt}`,
    });
    return true;
    });
  } catch (error) {
    if (error === CHAT_TRANSACTION_NOOP) return false;
    throw error;
  }
}

export async function repoAddGroupConversationMembers(params: {
  conversation_id: string;
  user_ids: number[];
}): Promise<void> {
  const client = await pool.connect();
  await withRealtimeOutboxTransaction(client, async (tx) => {
    const group = await tx.query<{ group_name: string | null }>(
      `SELECT group_name
         FROM public.chat_conversations
        WHERE id = $1::uuid AND type = 'group'
        FOR UPDATE`,
      [params.conversation_id]
    );
    const inserted = await tx.query<{ user_id: number; joined_at: string }>(
      `
        INSERT INTO public.chat_conversation_participants (conversation_id, user_id, joined_at)
        SELECT $1::uuid, u::int, clock_timestamp()
        FROM unnest($2::int[]) AS u
        ON CONFLICT (conversation_id, user_id) DO NOTHING
        RETURNING user_id::int AS user_id, joined_at::text AS joined_at
      `,
      [params.conversation_id, params.user_ids]
    );
    if (inserted.rows.length > 0) {
      const participants = await tx.query<{ user_id: number }>(
        `SELECT user_id::int AS user_id
           FROM public.chat_conversation_participants
          WHERE conversation_id = $1::uuid
          ORDER BY user_id`,
        [params.conversation_id]
      );
      const added = inserted.rows
        .map((row) => `${row.user_id}:${row.joined_at}`)
        .sort((left, right) => left.localeCompare(right));
      await enqueueGroupConversationUpserts({
        tx,
        conversationId: params.conversation_id,
        groupName: group.rows[0]?.group_name ?? null,
        userIds: participants.rows.map((row) => row.user_id),
        mutationKey: `members-added:${added.join(",")}`,
      });
    }
  });
}

export async function repoRemoveGroupConversationMember(params: {
  conversation_id: string;
  user_id: number;
}): Promise<boolean> {
  const client = await pool.connect();
  try {
    return await withRealtimeOutboxTransaction(client, async (tx) => {
    const group = await tx.query<{ group_name: string | null }>(
      `SELECT group_name
         FROM public.chat_conversations
        WHERE id = $1::uuid AND type = 'group'
        FOR UPDATE`,
      [params.conversation_id]
    );
    const removed = await tx.query<{ joined_at: string }>(
      `
        DELETE FROM public.chat_conversation_participants
        WHERE conversation_id = $1::uuid
          AND user_id = $2::int
        RETURNING joined_at::text AS joined_at
      `,
      [params.conversation_id, params.user_id]
    );
    const joinedAt = removed.rows[0]?.joined_at;
    if (!joinedAt) throw CHAT_TRANSACTION_NOOP;
    const participants = await tx.query<{ user_id: number }>(
      `SELECT user_id::int AS user_id
         FROM public.chat_conversation_participants
        WHERE conversation_id = $1::uuid
        ORDER BY user_id`,
      [params.conversation_id]
    );
    await enqueueGroupConversationUpserts({
      tx,
      conversationId: params.conversation_id,
      groupName: group.rows[0]?.group_name ?? null,
      userIds: [...participants.rows.map((row) => row.user_id), params.user_id],
      mutationKey: `member-removed:${params.user_id}:${joinedAt}`,
    });
    return true;
    });
  } catch (error) {
    if (error === CHAT_TRANSACTION_NOOP) return false;
    throw error;
  }
}

export async function repoDeleteGroupConversation(params: {
  conversation_id: string;
}): Promise<boolean> {
  const client = await pool.connect();
  try {
    return await withRealtimeOutboxTransaction(client, async (tx) => {
    const group = await tx.query<{ group_name: string | null }>(
      `SELECT group_name
         FROM public.chat_conversations
        WHERE id = $1::uuid AND type = 'group'
        FOR UPDATE`,
      [params.conversation_id]
    );
    if (!group.rows[0]) throw CHAT_TRANSACTION_NOOP;
    const participants = await tx.query<{ user_id: number }>(
      `SELECT user_id::int AS user_id
         FROM public.chat_conversation_participants
        WHERE conversation_id = $1::uuid
        ORDER BY user_id`,
      [params.conversation_id]
    );
    const removed = await tx.query<{ ok: number }>(
      `
        DELETE FROM public.chat_conversations
        WHERE id = $1::uuid
          AND type = 'group'
        RETURNING 1 AS ok
      `,
      [params.conversation_id]
    );
    if (!removed.rows[0]?.ok) throw new Error("CHAT_GROUP_DELETE_LOST");
    await enqueueGroupConversationUpserts({
      tx,
      conversationId: params.conversation_id,
      groupName: group.rows[0].group_name,
      userIds: participants.rows.map((row) => row.user_id),
      mutationKey: "deleted",
    });
    return true;
    });
  } catch (error) {
    if (error === CHAT_TRANSACTION_NOOP) return false;
    throw error;
  }
}

export async function repoGetOrCreateDirectConversation(params: { user_id: number; other_user_id: number }): Promise<string> {
  const low = Math.min(params.user_id, params.other_user_id);
  const high = Math.max(params.user_id, params.other_user_id);

  const client = await pool.connect();
  return withRealtimeOutboxTransaction(client, async (tx) => {
    const convRes = await tx.query<{ id: string }>(
      `
        INSERT INTO public.chat_conversations (
          type,
          direct_user_low_id,
          direct_user_high_id,
          created_at,
          updated_at
        )
        VALUES ('direct', $1::int, $2::int, now(), now())
        ON CONFLICT (type, direct_user_low_id, direct_user_high_id) DO UPDATE
          SET updated_at = public.chat_conversations.updated_at
        RETURNING id::text AS id
      `,
      [low, high]
    );

    const conversationId = convRes.rows[0]?.id;
    if (!conversationId) throw new Error("Failed to create conversation");

    await tx.query(
      `
        INSERT INTO public.chat_conversation_participants (conversation_id, user_id, joined_at)
        VALUES
          ($1::uuid, $2::int, now()),
          ($1::uuid, $3::int, now())
        ON CONFLICT (conversation_id, user_id) DO NOTHING
      `,
      [conversationId, params.user_id, params.other_user_id]
    );

    return conversationId;
  });
}

export async function repoCreateGroupConversation(params: {
  created_by: number;
  group_name: string;
  participant_user_ids: number[];
}): Promise<{ conversation_id: string; participant_user_ids: number[] }> {
  const client = await pool.connect();
  return withRealtimeOutboxTransaction(client, async (tx) => {
    const convRes = await tx.query<{ id: string }>(
      `
        INSERT INTO public.chat_conversations (
          type,
          group_name,
          created_by,
          created_at,
          updated_at
        )
        VALUES ('group', $1::text, $2::int, now(), now())
        RETURNING id::text AS id
      `,
      [params.group_name, params.created_by]
    );

    const conversationId = convRes.rows[0]?.id;
    if (!conversationId) throw new Error("Failed to create group conversation");

    await tx.query(
      `
        INSERT INTO public.chat_conversation_participants (conversation_id, user_id, joined_at)
        SELECT $1::uuid, u::int, now()
        FROM unnest($2::int[]) AS u
        ON CONFLICT (conversation_id, user_id) DO NOTHING
      `,
      [conversationId, params.participant_user_ids]
    );

    await enqueueGroupConversationUpserts({
      tx,
      conversationId,
      groupName: params.group_name,
      userIds: params.participant_user_ids,
      mutationKey: "created",
    });
    return { conversation_id: conversationId, participant_user_ids: params.participant_user_ids };
  });
}

type ChatMessageRow = {
  has_photo?: boolean;
  id: string;
  conversation_id: string;
  sender_user_id: number;
  message_type: "text";
  content: string;
  created_at: string;
};

type ChatMessageListRow = ChatMessageRow & {
  sender_username: string;
  sender_name: string | null;
  sender_surname: string | null;
};

function mapMessage(
  row: ChatMessageRow,
  sender: { id: number; username: string; name: string | null; surname: string | null } | null
): ChatMessage {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    sender_user_id: row.sender_user_id,
    sender,
    message_type: "text",
    content: row.content,
    ...(row.has_photo ? { has_photo: true as const } : {}),
    created_at: row.created_at,
  };
}

export async function repoListChatMessages(params: {
  user_id: number;
  conversation_id: string;
  before?: string | null;
  limit?: number;
}): Promise<{ items: ChatMessage[]; has_more: boolean; next_before: string | null } | null> {
  const before = typeof params.before === "string" && params.before.trim() ? params.before.trim() : null;
  const limit = Math.max(1, Math.min(100, Math.trunc(params.limit ?? 50)));
  const pageSize = limit + 1;

  const res = await pool.query<ChatMessageListRow>(
    `
      SELECT
        m.id::text AS id,
        m.conversation_id::text AS conversation_id,
        m.sender_user_id::int AS sender_user_id,
        u.username AS sender_username,
        u.name AS sender_name,
        u.surname AS sender_surname,
        m.message_type::text AS message_type,
        EXISTS (SELECT 1 FROM public.chat_message_photos ph WHERE ph.message_id = m.id) AS has_photo,
        m.content,
        m.created_at::text AS created_at
      FROM public.chat_messages m
      JOIN public.users u ON u.id = m.sender_user_id
      JOIN public.chat_conversation_participants p
        ON p.conversation_id = m.conversation_id
       AND p.user_id = $2::int
      WHERE m.conversation_id = $1::uuid
        AND m.deleted_at IS NULL
        AND ($3::timestamptz IS NULL OR m.created_at < $3::timestamptz)
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT $4::int
    `,
    [params.conversation_id, params.user_id, before, pageSize]
  );

  // If the user is not a participant, the JOIN returns 0 rows even if messages exist.
  // Confirm membership to decide between "empty conversation" and "not found".
  if (!(await repoIsChatParticipant(params))) return null;

  const rows = res.rows;
  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  const items = sliced
    .map((row) =>
      mapMessage(row, {
        id: row.sender_user_id,
        username: row.sender_username,
        name: row.sender_name,
        surname: row.sender_surname,
      })
    )
    .reverse();
  const nextBefore = items.length ? items[0]!.created_at : null;

  return {
    items,
    has_more: hasMore,
    next_before: nextBefore,
  };
}

export async function repoIsChatParticipant(params: { conversation_id: string; user_id: number }): Promise<boolean> {
  const membership = await pool.query<{ ok: number }>(
    `SELECT 1 AS ok FROM public.chat_conversation_participants
     WHERE conversation_id = $1::uuid AND user_id = $2::int LIMIT 1`,
    [params.conversation_id, params.user_id]
  );
  return membership.rows[0]?.ok === 1;
}

export async function repoGetChatPhoto(params: {
  conversation_id: string;
  message_id: string;
  user_id: number;
}): Promise<ChatPhoto | null> {
  const result = await pool.query<ChatPhoto>(
    `SELECT ph.mime_type, ph.content
     FROM public.chat_messages m
     JOIN public.chat_conversation_participants p ON p.conversation_id = m.conversation_id
     JOIN public.chat_message_photos ph ON ph.message_id = m.id
     WHERE m.conversation_id = $1::uuid AND m.id = $2::uuid
       AND p.user_id = $3::int AND m.deleted_at IS NULL`,
    [params.conversation_id, params.message_id, params.user_id]
  );
  return result.rows[0] ?? null;
}

export async function repoSendChatMessage(params: {
  photo?: ChatPhoto;
  conversation_id: string;
  sender_user_id: number;
  content: string;
}): Promise<
  | {
      message: ChatMessage;
      participant_user_ids: number[];
      sender: ChatUser;
    }
  | null
> {
  const client = await pool.connect();
  try {
    return await withRealtimeOutboxTransaction(client, async (tx) => {
    const memberRes = await tx.query<{ ok: number }>(
      `
        SELECT 1 AS ok
        FROM public.chat_conversation_participants
        WHERE conversation_id = $1::uuid
          AND user_id = $2::int
        LIMIT 1
        FOR KEY SHARE
      `,
      [params.conversation_id, params.sender_user_id]
    );

    if (!memberRes.rows[0]?.ok) throw CHAT_TRANSACTION_NOOP;

    const msgRes = await tx.query<ChatMessageRow>(
      `
        INSERT INTO public.chat_messages (
          conversation_id,
          sender_user_id,
          message_type,
          content,
          created_at,
          updated_at
        )
        VALUES ($1::uuid, $2::int, 'text', $3::text, now(), now())
        RETURNING
          id::text AS id,
          conversation_id::text AS conversation_id,
          sender_user_id::int AS sender_user_id,
          message_type::text AS message_type,
          content,
          created_at::text AS created_at
      `,
      [params.conversation_id, params.sender_user_id, params.content]
    );

    const msgRow = msgRes.rows[0];
    if (!msgRow) throw new Error("Failed to insert message");
    if (params.photo) {
      await tx.query(
        `INSERT INTO public.chat_message_photos (message_id, mime_type, content) VALUES ($1::uuid, $2::text, $3::bytea)`,
        [msgRow.id, params.photo.mime_type, params.photo.content]
      );
      msgRow.has_photo = true;
    }

    await tx.query(
      `
        UPDATE public.chat_conversations
        SET
          last_message_at = $2::timestamptz,
          updated_at = now()
        WHERE id = $1::uuid
      `,
      [params.conversation_id, msgRow.created_at]
    );

    const partsRes = await tx.query<{ user_id: number }>(
      `
        SELECT user_id::int AS user_id
        FROM public.chat_conversation_participants
        WHERE conversation_id = $1::uuid
        ORDER BY user_id ASC
      `,
      [params.conversation_id]
    );

    const senderRes = await tx.query<ChatUserRow>(
      `
        SELECT
          id::int AS id,
          username,
          name,
          surname,
          email,
          role,
          status,
          profile_picture
        FROM public.users
        WHERE id = $1::int
        LIMIT 1
      `,
      [params.sender_user_id]
    );

    const senderRow = senderRes.rows[0];
    if (!senderRow) throw new Error("Sender not found");

    const assets = await findAssetIdsByStorageKeys([senderRow.profile_picture]);
    const sender = mapUser(senderRow, assets);
    const message = mapMessage(msgRow, {
      id: sender.id,
      username: sender.username,
      name: sender.name,
      surname: sender.surname,
    });
    const { sender: _embeddedSender, ...realtimeMessage } = message;
    const participantUserIds = partsRes.rows.map((row) => row.user_id);
    for (const userId of participantUserIds) {
      await enqueueChatMessageCreated(
        tx,
        userId,
        {
          conversation_id: message.conversation_id,
          message: realtimeMessage,
          sender: {
            id: sender.id,
            username: sender.username,
            name: sender.name,
            surname: sender.surname,
          },
        },
        { deduplicationKey: `chat:message:${message.id}:recipient:${userId}` }
      );
    }

    return {
      message,
      participant_user_ids: participantUserIds,
      sender,
    };
    });
  } catch (err) {
    if (err === CHAT_TRANSACTION_NOOP) return null;
    throw err;
  }
}

export async function repoMarkConversationRead(params: {
  user_id: number;
  conversation_id: string;
}): Promise<{ read_at: string } | null> {
  const client = await pool.connect();
  try {
    return await withRealtimeOutboxTransaction(client, async (tx) => {
    const res = await tx.query<{ read_at: string }>(
      `
        UPDATE public.chat_conversation_participants
        SET last_read_at = clock_timestamp()
        WHERE conversation_id = $1::uuid
          AND user_id = $2::int
        RETURNING last_read_at::text AS read_at
      `,
      [params.conversation_id, params.user_id]
    );

    const row = res.rows[0] ?? null;
    if (!row) throw CHAT_TRANSACTION_NOOP;
    await enqueueChatConversationRead(
      tx,
      params.user_id,
      { conversation_id: params.conversation_id, read_at: row.read_at },
      {
        deduplicationKey: `chat:read:${params.conversation_id}:user:${params.user_id}:at:${row.read_at}`,
      }
    );
    return { read_at: row.read_at };
    });
  } catch (error) {
    if (error === CHAT_TRANSACTION_NOOP) return null;
    throw error;
  }
}

export async function repoGetUnreadCount(params: { user_id: number }): Promise<number> {
  const res = await pool.query<{ total_unread: number }>(
    `
      SELECT COUNT(*)::int AS total_unread
      FROM public.chat_messages m
      JOIN public.chat_conversation_participants p
        ON p.conversation_id = m.conversation_id
      WHERE p.user_id = $1::int
        AND m.deleted_at IS NULL
        AND m.sender_user_id <> $1::int
        AND m.created_at > COALESCE(p.last_read_at, 'epoch'::timestamptz)
    `,
    [params.user_id]
  );

  return res.rows[0]?.total_unread ?? 0;
}
