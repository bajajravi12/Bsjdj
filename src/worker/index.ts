// Cloudflare Worker Handler for AARVI E2EE Messenger
import webPush from 'web-push';
import { FirebaseRealtimeDatabase } from './firebase';

export interface Env {
  DB?: any;
  JWT_SECRET: string;
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  FIREBASE_DATABASE_URL?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  ASSETS?: {
    fetch: (request: Request) => Promise<Response>;
  };
}

const DEFAULT_VAPID_PUBLIC_KEY = 'BI_i_mvWL_HWGZ4dk-hodyqyi7bi5hR4hVIaHQDb3ZbEyE2oE2PVeAYy61D1F23EpOwGi-mzJk8sBbptgdB3dJQ';
const DEFAULT_VAPID_PRIVATE_KEY = 'olBy0P3ldKvbfSnJFZPz9EbXmVBxIWZ-fLFQO1o4_u4';
const DEFAULT_VAPID_SUBJECT = 'mailto:admin@aarvi.app';

function getFirebaseDatabase(env: Env): FirebaseRealtimeDatabase {
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON secret is not configured');
  }
  return new FirebaseRealtimeDatabase(
    env.FIREBASE_DATABASE_URL || 'https://aarvi-live-default-rtdb.firebaseio.com',
    env.FIREBASE_SERVICE_ACCOUNT_JSON
  );
}


// D1 indexes keep incremental sync from scanning the entire messages table
// once per chat on every poll. This cache is per Worker isolate; IF NOT EXISTS
// makes initialization safe when several isolates start at once.
let d1SyncIndexesReady = false;
let d1SyncIndexesPromise: Promise<void> | null = null;

async function ensureD1SyncIndexes(db: any): Promise<void> {
  if (d1SyncIndexesReady) return;
  if (!d1SyncIndexesPromise) {
    d1SyncIndexesPromise = (async () => {
      await db.batch([
        db.prepare('CREATE INDEX IF NOT EXISTS idx_messages_chat_updated_at ON messages (chat_id, updated_at)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_messages_chat_updated_id ON messages (chat_id, updated_at, id)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_messages_chat_iso_date ON messages (chat_id, iso_date)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_messages_chat_sender_status ON messages (chat_id, sender_id, status)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_messages_chat_status_sender ON messages (chat_id, status, sender_id)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_chat_members_user_id_chat_id ON chat_members (user_id, chat_id)')
      ]);
      d1SyncIndexesReady = true;
    })().catch((error) => {
      d1SyncIndexesPromise = null;
      console.error('[D1] Failed to ensure sync indexes:', error);
    });
  }
  await d1SyncIndexesPromise;
}

export interface ServerUser {
  id: string;
  name: string;
  username: string;
  bio?: string;
  avatar: string;
  publicKey: string;
  pinHash?: string;
  status: 'online' | 'offline' | 'away';
  lastSeen: string;
  isVerified?: boolean;
}

export interface ServerReaction {
  emoji: string;
  count: number;
  users: string[];
}

export interface ServerMessage {
  id: string;
  clientMsgId?: string;
  chatId: string;
  senderId: string;
  senderName: string;
  text: string;
  timestamp: string;
  isoDate: string;
  status: 'sending' | 'sent' | 'delivered' | 'read';
  isSecret?: boolean;
  selfDestructSeconds?: number;
  mediaUrl?: string;
  mediaType?: 'image' | 'voice' | 'file' | 'location';
  replyToId?: string;
  replyToText?: string;
  reactions?: ServerReaction[];
  isEncrypted: boolean;
  isEdited?: boolean;
}

export interface ServerChat {
  id: string;
  name: string;
  avatar: string;
  isGroup: boolean;
  isSecret: boolean;
  encryptionFingerprint: string;
  selfDestructTimer: number;
  memberIds: string[];
  lastMessage?: ServerMessage;
  createdAt: string;
  pinnedMessageId?: string | null;
}

// In-Memory Fallback & Cache Database
const usersDb: Record<string, ServerUser> = {};
const chatsDb: Record<string, ServerChat> = {};
const messagesDb: Record<string, ServerMessage[]> = {};

const AVATAR_COLORS = [
  '#059669', '#2563eb', '#7c3aed', '#db2777', '#d97706',
  '#0891b2', '#0d9488', '#4f46e5', '#ea580c', '#65a30d'
];


function parseReactionsJson(value: any): ServerReaction[] {
  if (!value) return [];
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.warn('[D1] Invalid reactions_json; preserving message without reactions');
    return [];
  }
}

function getInitials(name: string): string {
  if (!name || !name.trim()) return 'U';
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0][0].toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function getAvatarColor(key: string): string {
  if (!key) return AVATAR_COLORS[0];
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = key.charCodeAt(i) + ((hash << 5) - hash);
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

function generateInitialsAvatarSvg(name: string, keyForColor?: string): string {
  const initials = getInitials(name);
  const color = getAvatarColor(keyForColor || name);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="100%" height="100%" rx="64" fill="${color}"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" font-family="sans-serif" font-weight="700" font-size="52" fill="#ffffff">${initials}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

// Active Realtime SSE Streams
let activeStreams: Array<{
  writer: WritableStreamDefaultWriter<Uint8Array>;
  encoder: TextEncoder;
  userId?: string;
}> = [];

async function broadcastEvent(type: string, data: any, targetUserIds?: string[]) {
  const jsonString = JSON.stringify({ type, data, timestamp: new Date().toISOString() });
  const payload = `data: ${jsonString}\n\n`;
  const encoder = new TextEncoder();
  const encoded = encoder.encode(payload);

  const remaining: typeof activeStreams = [];
  const disconnectedUserIds = new Set<string>();

  for (const client of activeStreams) {
    if (targetUserIds && client.userId && !targetUserIds.includes(client.userId)) {
      remaining.push(client);
      continue;
    }
    try {
      await client.writer.write(encoded);
      remaining.push(client);
    } catch {
      if (client.userId) {
        disconnectedUserIds.add(client.userId);
      }
    }
  }
  activeStreams = remaining;

  // For disconnected users, if they have no remaining active streams, update presence
  for (const uid of disconnectedUserIds) {
    const stillConnected = activeStreams.some((c) => c.userId === uid);
    if (!stillConnected) {
      const nowIso = new Date().toISOString();
      if (usersDb[uid]) {
        usersDb[uid].status = 'offline';
        usersDb[uid].lastSeen = nowIso;
      }
    }
  }
}

let tablesInitialized = false;

async function ensureTables(db: any) {
  if (!db || tablesInitialized) return;
  try {
    await db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        username TEXT UNIQUE NOT NULL,
        avatar TEXT,
        phone TEXT,
        bio TEXT,
        public_key TEXT,
        pin_hash TEXT,
        status TEXT DEFAULT 'offline',
        last_seen TEXT,
        last_active_timestamp INTEGER,
        is_verified INTEGER DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );`),
      db.prepare(`CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        avatar TEXT,
        is_group INTEGER DEFAULT 0,
        is_secret INTEGER DEFAULT 0,
        encryption_fingerprint TEXT NOT NULL,
        self_destruct_timer INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );`),
      db.prepare(`CREATE TABLE IF NOT EXISTS chat_members (
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        PRIMARY KEY (chat_id, user_id)
      );`),
      db.prepare(`CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        client_msg_id TEXT,
        chat_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        text TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        iso_date TEXT NOT NULL,
        status TEXT DEFAULT 'sent',
        media_url TEXT,
        media_type TEXT,
        reply_to_id TEXT,
        reply_to_text TEXT,
        reactions_json TEXT,
        is_encrypted INTEGER DEFAULT 1,
        is_edited INTEGER DEFAULT 0,
        updated_at TEXT
      );`),
      db.prepare(`CREATE TABLE IF NOT EXISTS push_subscriptions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, endpoint)
      );`),
      db.prepare(`CREATE TABLE IF NOT EXISTS typing_status (
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, user_id)
      );`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_typing_chat_expires ON typing_status(chat_id, expires_at);`),
      // --- Indexes added to fix D1 free-tier read-limit exhaustion ---
      // Without these, every "WHERE chat_id = ?" query did a full table scan.
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_messages_chat_id_iso ON messages(chat_id, iso_date);`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_messages_chat_status ON messages(chat_id, status);`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_chat_members_user ON chat_members(user_id);`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_chat_members_chat ON chat_members(chat_id);`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_users_username_nocase ON users(username COLLATE NOCASE);`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_users_name_nocase ON users(name COLLATE NOCASE);`)
    ]);

    // Existing D1 databases are not altered by CREATE TABLE IF NOT EXISTS.
    // Add updated_at to older installations before any message write uses it.
    try {
      const columns: any = await db.prepare(`PRAGMA table_info(messages)`).all();
      const hasUpdatedAt = (columns?.results || []).some(
        (column: any) => column.name === 'updated_at'
      );

      if (!hasUpdatedAt) {
        await db.prepare(
          `ALTER TABLE messages ADD COLUMN updated_at TEXT`
        ).run();
      }

      await db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_messages_chat_updated
         ON messages(chat_id, updated_at)`
      ).run();

      // Claim this migration in D1 so it runs once across Worker isolates,
      // rather than rescanning the entire messages table on every cold start.
      await db.prepare(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
          name TEXT PRIMARY KEY,
          applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`
      ).run();

      const migrationName = 'messages_updated_at_backfill_v1';
      const claim: any = await db.prepare(
        `INSERT OR IGNORE INTO schema_migrations (name) VALUES (?)`
      ).bind(migrationName).run();

      if (Number(claim?.meta?.changes || 0) > 0) {
        try {
          // One-time legacy backfill. Never run this on normal requests/cold starts.
          await db.prepare(
            `UPDATE messages
             SET updated_at = COALESCE(updated_at, iso_date)
             WHERE updated_at IS NULL`
          ).run();
        } catch (backfillError) {
          // Allow a later request to retry if the one-time backfill fails.
          await db.prepare(
            `DELETE FROM schema_migrations WHERE name = ?`
          ).bind(migrationName).run();
          throw backfillError;
        }
      }
    } catch (migrationError) {
      console.error('Messages updated_at migration failed:', migrationError);
      throw migrationError;
    }
    tablesInitialized = true;
  } catch (err) {
    console.error('Failed to initialize D1 tables:', err);
  }
}

// In-Memory Push Subscriptions Cache
const pushSubscriptionsDb: Record<string, Array<{ id: string; userId: string; endpoint: string; p256dh: string; auth: string; createdAt: string }>> = {};

async function saveWorkerPushSubscription(db: any, userId: string, endpoint: string, p256dh: string, auth: string) {
  if (!pushSubscriptionsDb[userId]) {
    pushSubscriptionsDb[userId] = [];
  }
  const existing = pushSubscriptionsDb[userId].find((s) => s.endpoint === endpoint);
  if (!existing) {
    pushSubscriptionsDb[userId].push({
      id: `sub-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      userId,
      endpoint,
      p256dh,
      auth,
      createdAt: new Date().toISOString(),
    });
  }

  if (db) {
    try {
      const id = `sub-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      await db.prepare(`
        INSERT OR REPLACE INTO push_subscriptions (id, user_id, endpoint, p256dh, auth)
        VALUES (?, ?, ?, ?, ?)
      `).bind(id, userId, endpoint, p256dh, auth).run();
    } catch (e) {
      console.error('Failed to save push subscription in D1:', e);
    }
  }
}

async function getWorkerPushSubscriptionsForUser(db: any, userId: string): Promise<Array<{ endpoint: string; p256dh: string; auth: string }>> {
  const result: Array<{ endpoint: string; p256dh: string; auth: string }> = [];

  if (pushSubscriptionsDb[userId]) {
    for (const s of pushSubscriptionsDb[userId]) {
      result.push({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth });
    }
  }

  if (db) {
    try {
      const rows: any = await db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?').bind(userId).all();
      if (rows && rows.results) {
        for (const r of rows.results) {
          if (!result.some((s) => s.endpoint === r.endpoint)) {
            result.push({ endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth });
          }
        }
      }
    } catch (e) {
      console.error('Failed to query push subscriptions from D1:', e);
    }
  }

  return result;
}

async function sendWorkerWebPushToRecipients(env: Env, chatId: string, senderId: string, message: ServerMessage) {
  const chat = env.DB ? await getD1ChatById(env.DB, chatId) : chatsDb[chatId];
  if (!chat) return;

  const recipientIds = chat.memberIds.filter((id) => id !== senderId);
  const senderUser = env.DB ? await getFullUser(env.DB, senderId) : usersDb[senderId];
  const senderName = senderUser ? senderUser.name : message.senderName || 'AARVI User';

  const vapidPublic = env.VAPID_PUBLIC_KEY || DEFAULT_VAPID_PUBLIC_KEY;
  const vapidPrivate = env.VAPID_PRIVATE_KEY || DEFAULT_VAPID_PRIVATE_KEY;
  const vapidSubject = env.VAPID_SUBJECT || DEFAULT_VAPID_SUBJECT;

  const payload = JSON.stringify({
    title: `AARVI: ${senderName}`,
    body: message.text || (message.mediaType ? `[${message.mediaType.toUpperCase()}]` : 'Sent a message'),
    chatId: message.chatId,
    messageId: message.id,
    icon: senderUser?.avatar || '/icon.png',
    tag: `aarvi-msg-${message.id}`,
  });

  for (const rId of recipientIds) {
    const subs = await getWorkerPushSubscriptionsForUser(env.DB, rId);
    for (const sub of subs) {
      try {
        await webPush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: {
              p256dh: sub.p256dh,
              auth: sub.auth,
            },
          },
          payload,
          {
            vapidDetails: {
              subject: vapidSubject,
              publicKey: vapidPublic,
              privateKey: vapidPrivate,
            },
          }
        );
      } catch (err: any) {
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          if (env.DB) {
            env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(sub.endpoint).run().catch(() => {});
          }
          if (pushSubscriptionsDb[rId]) {
            pushSubscriptionsDb[rId] = pushSubscriptionsDb[rId].filter((s) => s.endpoint !== sub.endpoint);
          }
        } else {
          console.warn('[Worker Push] Send push error:', err?.message || err);
        }
      }
    }
  }
}

// Native Web Crypto JWT Helpers
async function signJWT(payload: any, secret: string): Promise<string> {
  const header = { alg: 'HS256', typ: 'JWT' };
  const encHeader = btoa(JSON.stringify(header)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const encPayload = btoa(JSON.stringify(payload)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const tokenData = `${encHeader}.${encPayload}`;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(tokenData));
  const encSig = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${tokenData}.${encSig}`;
}

async function verifyJWT(token: string, secret: string): Promise<any | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [encHeader, encPayload, encSig] = parts;
    const tokenData = `${encHeader}.${encPayload}`;

    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );

    let b64Sig = encSig.replace(/-/g, '+').replace(/_/g, '/');
    while (b64Sig.length % 4 !== 0) b64Sig += '=';
    const sigBytes = Uint8Array.from(atob(b64Sig), (c) => c.charCodeAt(0));

    const isValid = await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(tokenData));
    if (!isValid) return null;

    let b64Payload = encPayload.replace(/-/g, '+').replace(/_/g, '/');
    while (b64Payload.length % 4 !== 0) b64Payload += '=';
    const payloadJson = atob(b64Payload);
    return JSON.parse(payloadJson);
  } catch {
    return null;
  }
}

// JSON & CORS Response Helper
function jsonResponse(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  });
}

// D1 Sync Helpers
async function getD1UserByUsername(
  db: any,
  username: string,
  throwOnError = false
): Promise<ServerUser | null> {
  if (!db) return null;
  try {
    const row: any = await db.prepare('SELECT * FROM users WHERE LOWER(username) = ?').bind(username.toLowerCase()).first();
    if (!row) return null;
    const user: ServerUser = {
      id: row.id,
      name: row.name,
      username: row.username,
      avatar: row.avatar || generateInitialsAvatarSvg(row.name, row.username),
      bio: row.bio || '',
      publicKey: row.public_key || '',
      pinHash: row.pin_hash || '',
      isVerified: Boolean(row.is_verified),
      status: (row.status as any) || 'offline',
      lastSeen: row.last_seen || '',
    };
    usersDb[user.id] = user;
    return user;
  } catch (error) {
    // During D1 quota exhaustion, a failed lookup is NOT proof that the
    // account does not exist. Auth routes can opt into propagating this error.
    if (throwOnError) throw error;
    return null;
  }
}

async function getD1UserById(db: any, id: string, throwOnError = false): Promise<ServerUser | null> {
  if (!db) return null;
  try {
    const row: any = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
    if (!row) return null;
    const user: ServerUser = {
      id: row.id,
      name: row.name,
      username: row.username,
      avatar: row.avatar || generateInitialsAvatarSvg(row.name, row.username),
      bio: row.bio || '',
      publicKey: row.public_key || '',
      pinHash: row.pin_hash || '',
      isVerified: Boolean(row.is_verified),
      status: (row.status as any) || 'offline',
      lastSeen: row.last_seen || '',
    };
    usersDb[user.id] = user;
    return user;
  } catch (error) {
    if (throwOnError) throw error;
    return null;
  }
}

async function getFullUser(db: any, id: string, throwOnError = false): Promise<ServerUser | null> {
  if (usersDb[id] && usersDb[id].name && usersDb[id].username) {
    return usersDb[id];
  }
  if (db) {
    const d1User = await getD1UserById(db, id, throwOnError);
    if (d1User) return d1User;
  }
  return null;
}

async function getD1ChatById(db: any, chatId: string): Promise<ServerChat | null> {
  if (!db) return null;
  try {
    const cRow: any = await db.prepare('SELECT * FROM chats WHERE id = ?').bind(chatId).first();
    if (!cRow) return null;

    const members: any = await db.prepare(
      'SELECT user_id FROM chat_members WHERE chat_id = ?'
    ).bind(chatId).all();
    const memberIds = (members?.results || []).map((m: any) => m.user_id);

    const lastMsgRow: any = await db.prepare(
      'SELECT * FROM messages WHERE chat_id = ? ORDER BY iso_date DESC LIMIT 1'
    ).bind(chatId).first();

    let lastMsg: ServerMessage | undefined = undefined;
    if (lastMsgRow) {
      lastMsg = {
        id: lastMsgRow.id,
        clientMsgId: lastMsgRow.client_msg_id,
        chatId: lastMsgRow.chat_id,
        senderId: lastMsgRow.sender_id,
        senderName: lastMsgRow.sender_name,
        text: lastMsgRow.text,
        timestamp: lastMsgRow.timestamp,
        isoDate: lastMsgRow.iso_date,
        status: lastMsgRow.status || 'sent',
        mediaUrl: lastMsgRow.media_url,
        mediaType: lastMsgRow.media_type,
        replyToId: lastMsgRow.reply_to_id,
        replyToText: lastMsgRow.reply_to_text,
        reactions: parseReactionsJson(lastMsgRow.reactions_json),
        isEncrypted: Boolean(lastMsgRow.is_encrypted),
        isEdited: Boolean(lastMsgRow.is_edited),
      };
    }

    const chatObj: ServerChat = {
      id: cRow.id,
      name: cRow.name,
      avatar: cRow.avatar || '',
      isGroup: Boolean(cRow.is_group),
      isSecret: Boolean(cRow.is_secret),
      encryptionFingerprint: cRow.encryption_fingerprint || 'KEY-AARVI-PROT',
      selfDestructTimer: cRow.self_destruct_timer || 0,
      memberIds,
      lastMessage: lastMsg,
      createdAt: cRow.created_at || new Date().toISOString(),
    };
    chatsDb[chatId] = chatObj;
    return chatObj;
  } catch (err) {
    console.error('getD1ChatById error:', err);
    return null;
  }
}

async function findExistingD1Chat(db: any, user1Id: string, user2Id: string, isSecret = false): Promise<ServerChat | null> {
  if (!db) return null;
  try {
    const row: any = await db.prepare(`
      SELECT c.id FROM chats c
      JOIN chat_members cm1 ON c.id = cm1.chat_id
      JOIN chat_members cm2 ON c.id = cm2.chat_id
      WHERE cm1.user_id = ? AND cm2.user_id = ?
        AND c.is_group = 0 AND c.is_secret = ?
      LIMIT 1
    `).bind(user1Id, user2Id, isSecret ? 1 : 0).first();

    if (row && row.id) {
      return await getD1ChatById(db, row.id);
    }
  } catch (e) {
    console.error('findExistingD1Chat error:', e);
  }
  return null;
}

async function getD1ChatsForUser(db: any, userId: string): Promise<any[]> {
  if (!db) return [];
  try {
    const memberRows: any = await db.prepare(
      'SELECT chat_id FROM chat_members WHERE user_id = ?'
    ).bind(userId).all();

    if (!memberRows || !memberRows.results || memberRows.results.length === 0) {
      return [];
    }

    const responseChats: any[] = [];
    for (const r of memberRows.results) {
      const cId = r.chat_id;
      const chat = await getD1ChatById(db, cId);
      if (!chat) continue;

      const rawMembers = await Promise.all(chat.memberIds.map((mId) => getFullUser(db, mId)));
      const members = rawMembers.filter((m): m is ServerUser => m !== null);

      let displayName = chat.name;
      let displayAvatar = chat.avatar;

      if (!chat.isGroup && !chat.isSecret) {
        const otherUser = members.find((m) => m.id !== userId);
        // If a direct-chat participant was deleted from users, don't show the
        // orphaned conversation under a misleading/fallback name.
        if (!otherUser) continue;
        displayName = otherUser.name;
        displayAvatar = otherUser.avatar || generateInitialsAvatarSvg(otherUser.name, otherUser.username);
      } else if (chat.isSecret) {
        const otherUser = members.find((m) => m.id !== userId);
        if (otherUser) {
          displayName = `🔒 Secret Vault (${otherUser.name})`;
          displayAvatar = otherUser.avatar;
        }
      }

      let unreadCount = 0;
      try {
        const unreadRow: any = await db.prepare(
          `SELECT COUNT(*) as cnt FROM messages WHERE chat_id = ? AND sender_id != ? AND status IN ('sent', 'delivered', 'sending')`
        ).bind(cId, userId).first();
        if (unreadRow) unreadCount = Number(unreadRow.cnt || 0);
      } catch {}

      responseChats.push({
        ...chat,
        name: displayName,
        avatar: displayAvatar,
        members,
        unreadCount,
        pinned: false,
      });
    }

    return responseChats;
  } catch (err) {
    console.error('getD1ChatsForUser error:', err);
    return [];
  }
}

async function getD1MessagesForChat(db: any, chatId: string): Promise<ServerMessage[]> {
  if (!db) return [];
  try {
    // Restore only the latest 100 messages per chat. Loading 500 for every
    // chat on each login multiplies D1 rows read as chat history grows.
    const rows: any = await db.prepare(
      'SELECT * FROM messages WHERE chat_id = ? ORDER BY iso_date DESC LIMIT 100'
    ).bind(chatId).all();

    if (!rows || !rows.results) return [];

    const msgs = rows.results.map((m: any) => ({
      id: m.id,
      clientMsgId: m.client_msg_id,
      chatId: m.chat_id,
      senderId: m.sender_id,
      senderName: m.sender_name,
      text: m.text,
      timestamp: m.timestamp,
      isoDate: m.iso_date,
      status: m.status || 'sent',
      mediaUrl: m.media_url,
      mediaType: m.media_type,
      replyToId: m.reply_to_id,
      replyToText: m.reply_to_text,
      reactions: parseReactionsJson(m.reactions_json),
      isEncrypted: Boolean(m.is_encrypted),
      isEdited: Boolean(m.is_edited),
    }));
    // D1 returned newest-first; the UI expects chronological order.
    msgs.reverse();
    messagesDb[chatId] = msgs;
    return msgs;
  } catch (err) {
    console.error('getD1MessagesForChat error:', err);
    return [];
  }
}

// Incremental fetch used by /api/sync — only pulls messages newer than
// `since` instead of re-reading up to 500 rows per chat on every call.
async function getD1NewMessagesForUser(
  db: any,
  userId: string,
  since: string,
  until: string
): Promise<Record<string, ServerMessage[]>> {
  const grouped: Record<string, ServerMessage[]> = {};
  const sinceMs = Date.parse(since);
  const overlapSince = Number.isFinite(sinceMs)
    ? new Date(sinceMs - 2000).toISOString()
    : since;

  let cursorUpdatedAt = overlapSince;
  let cursorId = '';
  const pageSize = 500;

  // One indexed query for all of this user's chats, instead of one D1
  // query per chat on every background sync tick.
  while (true) {
    const page: any = await db.prepare(
      `SELECT * FROM messages
       WHERE chat_id IN (
         SELECT chat_id FROM chat_members WHERE user_id = ?
       )
         AND updated_at <= ?
         AND (
           updated_at > ?
           OR (updated_at = ? AND id > ?)
         )
       ORDER BY updated_at ASC, id ASC
       LIMIT ?`
    ).bind(
      userId, until, cursorUpdatedAt, cursorUpdatedAt, cursorId, pageSize
    ).all();

    const rows = page?.results || [];
    if (rows.length === 0) break;

    for (const m of rows) {
      const msg: ServerMessage = {
        id: m.id,
        clientMsgId: m.client_msg_id,
        chatId: m.chat_id,
        senderId: m.sender_id,
        senderName: m.sender_name,
        text: m.text,
        timestamp: m.timestamp,
        isoDate: m.iso_date,
        status: m.status || 'sent',
        mediaUrl: m.media_url,
        mediaType: m.media_type,
        replyToId: m.reply_to_id,
        replyToText: m.reply_to_text,
        reactions: parseReactionsJson(m.reactions_json),
        isEncrypted: Boolean(m.is_encrypted),
        isEdited: Boolean(m.is_edited),
      };
      (grouped[m.chat_id] ||= []).push(msg);
    }

    const last = rows[rows.length - 1];
    cursorUpdatedAt = last.updated_at;
    cursorId = last.id;
    if (rows.length < pageSize) break;
  }

  return grouped;
}

async function getD1NewMessagesForChat(
  db: any,
  chatId: string,
  since?: string,
  until?: string
): Promise<ServerMessage[]> {
  if (!db) return [];

  try {
    // A small overlap protects against timestamp precision/race boundaries.
    // The client merges by message ID, so repeated rows are harmless.
    const sinceMs = since ? Date.parse(since) : NaN;
    const overlapSince = Number.isFinite(sinceMs)
      ? new Date(sinceMs - 2000).toISOString()
      : undefined;

    // Initial snapshot must be the newest 100 messages, not the oldest 100.
    if (!overlapSince) {
      return await getD1MessagesForChat(db, chatId);
    }

    const allRows: any[] = [];
    let cursorUpdatedAt = overlapSince;
    let cursorId = '';
    const pageSize = 500;

    // Keyset pagination: never silently drop rows beyond the former 500 cap.
    while (true) {
      const page: any = await db.prepare(
        `SELECT * FROM messages
         WHERE chat_id = ?
           AND updated_at <= ?
           AND (
             updated_at > ?
             OR (updated_at = ? AND id > ?)
           )
         ORDER BY updated_at ASC, id ASC
         LIMIT ?`
      ).bind(
        chatId, until || new Date().toISOString(),
        cursorUpdatedAt, cursorUpdatedAt, cursorId, pageSize
      ).all();

      const rows = page?.results || [];
      if (rows.length === 0) break;
      allRows.push(...rows);

      const last = rows[rows.length - 1];
      cursorUpdatedAt = last.updated_at;
      cursorId = last.id;
      if (rows.length < pageSize) break;
    }

    return allRows.map((m: any) => ({
      id: m.id,
      clientMsgId: m.client_msg_id,
      chatId: m.chat_id,
      senderId: m.sender_id,
      senderName: m.sender_name,
      text: m.text,
      timestamp: m.timestamp,
      isoDate: m.iso_date,
      status: m.status || 'sent',
      mediaUrl: m.media_url,
      mediaType: m.media_type,
      replyToId: m.reply_to_id,
      replyToText: m.reply_to_text,
      reactions: parseReactionsJson(m.reactions_json),
      isEncrypted: Boolean(m.is_encrypted),
      isEdited: Boolean(m.is_edited),
    }));
  } catch (err) {
    console.error('getD1NewMessagesForChat error:', err);
    return [];
  }
}

async function saveD1User(db: any, user: ServerUser) {
  if (!db) return;
  await db.prepare(
    `INSERT INTO users (id, name, username, avatar, bio, public_key, pin_hash, status, last_seen, is_verified)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
     ON CONFLICT(id) DO UPDATE SET
     name = excluded.name,
     avatar = excluded.avatar,
     bio = excluded.bio,
     pin_hash = excluded.pin_hash,
     status = excluded.status,
     last_seen = excluded.last_seen`
  ).bind(
    user.id,
    user.name,
    user.username,
    user.avatar || '',
    user.bio || '',
    user.publicKey || '',
    user.pinHash || '',
    user.status || 'offline',
    user.lastSeen || new Date().toISOString()
  ).run();
}

async function saveD1Chat(db: any, chat: ServerChat) {
  if (!db) return;
  await db.prepare(
    `INSERT INTO chats (id, name, avatar, is_group, is_secret, encryption_fingerprint, self_destruct_timer)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name`
  ).bind(
    chat.id,
    chat.name,
    chat.avatar || '',
    chat.isGroup ? 1 : 0,
    chat.isSecret ? 1 : 0,
    chat.encryptionFingerprint || '',
    chat.selfDestructTimer || 0
  ).run();

  for (const memberId of chat.memberIds || []) {
    await db.prepare(
      `INSERT INTO chat_members (chat_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING`
    ).bind(chat.id, memberId).run();
  }
}

async function saveD1Message(db: any, msg: ServerMessage, updatedAt?: string) {
  if (!db) return;

  const effectiveUpdatedAt =
    updatedAt ||
    msg.isoDate ||
    msg.timestamp ||
    new Date().toISOString();

  const values = [
    msg.id,
    msg.clientMsgId || null,
    msg.chatId,
    msg.senderId,
    msg.senderName,
    msg.text,
    msg.timestamp,
    msg.isoDate,
    msg.status || 'sent',
    msg.mediaUrl || null,
    msg.mediaType || null,
    msg.replyToId || null,
    msg.replyToText || null,
    msg.reactions ? JSON.stringify(msg.reactions) : null,
    msg.isEncrypted ? 1 : 0,
    msg.isEdited ? 1 : 0,
    effectiveUpdatedAt,
  ];

  try {
    await db.prepare(
      `INSERT INTO messages
       (id, client_msg_id, chat_id, sender_id, sender_name, text, timestamp,
        iso_date, status, media_url, media_type, reply_to_id, reply_to_text,
        reactions_json, is_encrypted, is_edited, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         text = excluded.text,
         reactions_json = excluded.reactions_json,
         is_edited = excluded.is_edited,
         status = excluded.status,
         updated_at = excluded.updated_at`
    ).bind(...values).run();
  } catch (firstError) {
    // Recover automatically if a request reaches an older D1 schema before
    // the startup migration has completed on that Worker isolate.
    try {
      await db.prepare(
        `ALTER TABLE messages ADD COLUMN updated_at TEXT`
      ).run();
    } catch {}

    try {
      await db.prepare(
        `INSERT INTO messages
         (id, client_msg_id, chat_id, sender_id, sender_name, text, timestamp,
          iso_date, status, media_url, media_type, reply_to_id, reply_to_text,
          reactions_json, is_encrypted, is_edited, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           text = excluded.text,
           reactions_json = excluded.reactions_json,
           is_edited = excluded.is_edited,
           status = excluded.status,
           updated_at = excluded.updated_at`
      ).bind(...values).run();
    } catch (secondError) {
      console.error('saveD1Message failed after schema recovery:', secondError);
      // Do not turn a successfully received message into a client-side
      // "sending" state solely because the sync metadata write failed.
      // Re-throw only when the actual message row could not be persisted.
      throw firstError;
    }
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const jwtSecret = env.JWT_SECRET || 'aarvi-secure-e2ee-jwt-secret-key-2026';

    // CORS Preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        },
      });
    }

    // Initialize D1 database schema if needed
    if (env.DB) {
      await ensureTables(env.DB);
    }

    // Helper: Authenticate JWT Token
    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');
    let reqToken = '';
    if (authHeader && authHeader.startsWith('Bearer ')) {
      reqToken = authHeader.substring(7).trim();
    } else {
      const urlObj = new URL(request.url);
      reqToken = urlObj.searchParams.get('token') || '';
    }

    let decodedUser: any = null;
    if (reqToken) {
      decodedUser = await verifyJWT(reqToken, jwtSecret);
    }

    // API Routing
    if (pathname.startsWith('/api/')) {

      // 1. Health Check
      if (pathname === '/api/health') {
        return jsonResponse({
          status: 'ok',
          runtime: 'Cloudflare Workers',
          d1Bound: Boolean(env.DB),
          totalUsers: Object.keys(usersDb).length,
          totalChats: Object.keys(chatsDb).length,
          e2eeActive: true,
          timestamp: new Date().toISOString(),
        });
      }

      // 2. Auth: Register / Signup
      if ((pathname === '/api/auth/register' || pathname === '/api/auth/signup') && request.method === 'POST') {
        try {
          const body: any = await request.json().catch(() => ({}));
          const { name, displayName, username, email, pin, password, bio } = body;

          const rawName = (name || displayName || username || 'User').toString().trim();
          const rawUsername = (username || email || name || '').toString().trim();
          const rawPin = (pin || password || '1234').toString().trim();

          if (!rawUsername) {
            return jsonResponse({ error: 'Username is required' }, 400);
          }

          const cleanUsername = rawUsername.startsWith('@')
            ? rawUsername.toLowerCase()
            : `@${rawUsername.toLowerCase()}`;

          // Check if user exists in D1 or memory
          let existingUser = Object.values(usersDb).find((u) => u.username.toLowerCase() === cleanUsername);
          if (!existingUser && env.DB) {
            existingUser = (await getD1UserByUsername(env.DB, cleanUsername)) || undefined;
          }

          if (existingUser) {
            return jsonResponse({ error: 'Username is already taken. Please choose another.' }, 409);
          }

          const userId = `usr-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
          const defaultAvatar = generateInitialsAvatarSvg(rawName, cleanUsername);

          const newUser: ServerUser = {
            id: userId,
            name: rawName,
            username: cleanUsername,
            bio: bio || 'AARVI User',
            avatar: defaultAvatar,
            publicKey: `E2EE-KEY-${Math.random().toString(36).substring(2, 10).toUpperCase()}`,
            pinHash: rawPin,
            status: 'online',
            lastSeen: new Date().toISOString(),
            isVerified: true,
          };

          usersDb[userId] = newUser;
          if (env.DB) {
            await saveD1User(env.DB, newUser);
          }

          const token = await signJWT({ id: newUser.id, username: newUser.username, name: newUser.name }, jwtSecret);

          return jsonResponse({
            success: true,
            token,
            user: newUser,
            message: 'User registered successfully.',
          }, 201);
        } catch (err: any) {
          return jsonResponse({ error: err?.message || 'Registration failed' }, 500);
        }
      }

      // 3. Auth: Login / Signin
      if ((pathname === '/api/auth/login' || pathname === '/api/auth/signin') && request.method === 'POST') {
        try {
          const body: any = await request.json().catch(() => ({}));
          const { username, email, pin, password } = body;

          const rawUsername = (username || email || '').toString().trim();
          const rawPin = (pin || password || '').toString().trim();

          if (!rawUsername) {
            return jsonResponse({ error: 'Username is required' }, 400);
          }
          if (!rawPin) {
            return jsonResponse({ error: 'Password is required' }, 400);
          }

          const cleanUsername = rawUsername.startsWith('@')
            ? rawUsername.toLowerCase()
            : `@${rawUsername.toLowerCase()}`;

          let user = Object.values(usersDb).find((u) => u.username.toLowerCase() === cleanUsername);
          if (!user && env.DB) {
            user = (await getD1UserByUsername(env.DB, cleanUsername, true)) || undefined;
            if (user) {
              usersDb[user.id] = user;
            }
          }

          if (!user) {
            return jsonResponse({ error: 'Account not found. Please register first.' }, 401);
          }

          if (user.pinHash && user.pinHash !== rawPin) {
            return jsonResponse({ error: 'Invalid password. Please try again.' }, 401);
          }

          user.status = 'online';
          user.lastSeen = new Date().toISOString();
          if (env.DB) {
            await saveD1User(env.DB, user);
          }

          const token = await signJWT({ id: user.id, username: user.username, name: user.name }, jwtSecret);

          return jsonResponse({
            success: true,
            token,
            user,
            message: 'Login successful.',
          });
        } catch (err: any) {
          const detail = String(err?.message || '');
          const isD1Limit = /D1.*(limit|exceed)|daily row read limit|daily row write limit/i.test(detail);
          console.error('[auth/login] D1 lookup failed:', detail);
          return jsonResponse({
            error: isD1Limit
              ? 'Database daily limit reached. Your account was not deleted. Please try again after the D1 quota resets.'
              : 'Login service is temporarily unavailable. Your account was not deleted; please try again shortly.',
            code: isD1Limit ? 'D1_LIMIT_REACHED' : 'AUTH_DATABASE_UNAVAILABLE'
          }, 503);
        }
      }

      // 4. Auth: Get Current User (/api/me or /api/auth/me)
      if ((pathname === '/api/auth/me' || pathname === '/api/me') && request.method === 'GET') {
        if (!decodedUser) {
          return jsonResponse({ error: 'Unauthorized: Invalid or missing token' }, 401);
        }
        let user: ServerUser | null;
        try {
          user = await getFullUser(env.DB, decodedUser.id, true);
        } catch (error: any) {
          const detail = String(error?.message || '');
          const isD1Limit = /D1.*(limit|exceed)|daily row read limit|daily row write limit/i.test(detail);
          return jsonResponse({
            error: isD1Limit
              ? 'Database daily limit reached. Your account was not deleted. Please try again after the D1 quota resets.'
              : 'Database temporarily unavailable. Your account was not deleted; please try again shortly.',
            code: isD1Limit ? 'D1_LIMIT_REACHED' : 'AUTH_DATABASE_UNAVAILABLE'
          }, 503);
        }
        if (!user) {
          return jsonResponse({ error: 'Unauthorized: Account not found or deleted' }, 401);
        }
        return jsonResponse({ user, status: 'authenticated' });
      }

      // 5. Search Registered Users
      if (pathname === '/api/users/search' && request.method === 'GET') {
        if (!decodedUser) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        const query = (url.searchParams.get('q') || '').toLowerCase().trim();
        const currentUserId = decodedUser.id;

        // Avoid expensive unbounded directory scans for empty/one-character input.
        if (query.length < 2) return jsonResponse({ users: [] });

        // Prefix-only matching can use the NOCASE indexes created at startup.
        const prefix = query.replace(/[\\%_]/g, (char) => `\\${char}`) + '%';
        let matches: ServerUser[] = [];
        if (env.DB) {
          try {
            const sql = `SELECT * FROM users
              WHERE id != ?
                AND (username LIKE ? ESCAPE '\\' COLLATE NOCASE
                  OR name LIKE ? ESCAPE '\\' COLLATE NOCASE)
              ORDER BY username
              LIMIT 50`;
            const params: any[] = [currentUserId, prefix, prefix];

            const rows: any = await env.DB.prepare(sql).bind(...params).all();
            if (rows && rows.results) {
              matches = rows.results.map((r: any) => ({
                id: r.id,
                name: r.name,
                username: r.username,
                avatar: r.avatar || generateInitialsAvatarSvg(r.name, r.username),
                bio: r.bio || '',
                publicKey: r.public_key || '',
                isVerified: Boolean(r.is_verified),
                status: (r.status as any) || 'offline',
                lastSeen: r.last_seen || '',
              }));
            }
          } catch (e) {
            console.error('User search D1 query error:', e);
          }
        } else {
          matches = Object.values(usersDb)
            .filter((u) => u.id !== currentUserId)
            .filter((u) => {
              if (!query) return true;
              return u.name.toLowerCase().includes(query) || u.username.toLowerCase().includes(query);
            });
        }

        return jsonResponse({ users: matches });
      }

      // 5.1 Push Notification VAPID Public Key Endpoint
      if (pathname === '/api/push/vapid-key' && request.method === 'GET') {
        const publicKey = env.VAPID_PUBLIC_KEY || DEFAULT_VAPID_PUBLIC_KEY;
        return jsonResponse({ publicKey });
      }

      // 5.2 Push Notification Subscribe Endpoint
      if (pathname === '/api/push/subscribe' && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const body: any = await request.json().catch(() => ({}));
        const { subscription } = body;
        if (!subscription || !subscription.endpoint || !subscription.keys) {
          return jsonResponse({ error: 'Invalid push subscription object' }, 400);
        }
        const { endpoint, keys } = subscription;
        const { p256dh, auth } = keys;

        await saveWorkerPushSubscription(env.DB, decodedUser.id, endpoint, p256dh, auth);
        return jsonResponse({ success: true, message: 'Push subscription persisted' });
      }

      // 5.3 Push Notification Diagnostic Status
      if (pathname === '/api/push/status' && request.method === 'GET') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);

        const userId = decodedUser.id;
        let d1SubscriptionCount = 0;
        let d1QueryOk = !env.DB;

        if (env.DB) {
          try {
            const row: any = await env.DB
              .prepare('SELECT COUNT(*) AS count FROM push_subscriptions WHERE user_id = ?')
              .bind(userId)
              .first();
            d1SubscriptionCount = Number(row?.count || 0);
            d1QueryOk = true;
          } catch (error) {
            console.error('[Push Diagnostics] D1 status query failed:', error);
          }
        }

        const memorySubscriptionCount = pushSubscriptionsDb[userId]?.length || 0;

        return jsonResponse({
          success: true,
          serverTime: new Date().toISOString(),
          d1QueryOk,
          d1SubscriptionCount,
          memorySubscriptionCount,
          subscriptionCount: Math.max(d1SubscriptionCount, memorySubscriptionCount),
          vapidConfigured: Boolean(
            env.VAPID_PUBLIC_KEY &&
            env.VAPID_PRIVATE_KEY &&
            env.VAPID_SUBJECT
          ),
          vapidPublicKeyAvailable: Boolean(
            env.VAPID_PUBLIC_KEY || DEFAULT_VAPID_PUBLIC_KEY
          ),
        });
      }

      // 5.4 Push Notification Test Endpoint
      // Sends a real Web Push to the currently authenticated user so
      // background/closed-app delivery can be tested without another account.
      if (pathname === '/api/push/test' && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);

        const subscriptions = await getWorkerPushSubscriptionsForUser(env.DB, decodedUser.id);
        if (subscriptions.length === 0) {
          return jsonResponse({
            success: false,
            sent: 0,
            failed: 0,
            subscriptionCount: 0,
            error: 'No push subscription is registered for this account',
          }, 400);
        }

        const vapidPublic = env.VAPID_PUBLIC_KEY || DEFAULT_VAPID_PUBLIC_KEY;
        const vapidPrivate = env.VAPID_PRIVATE_KEY || DEFAULT_VAPID_PRIVATE_KEY;
        const vapidSubject = env.VAPID_SUBJECT || DEFAULT_VAPID_SUBJECT;
        const payload = JSON.stringify({
          title: 'AARVI Push Test',
          body: 'Background push delivery test — AARVI is working.',
          messageId: `push-test-${Date.now()}`,
          tag: `aarvi-push-test-${Date.now()}`,
          icon: '/icon.png',
        });

        let sent = 0;
        let failed = 0;
        const errors: string[] = [];

        for (const sub of subscriptions) {
          try {
            await webPush.sendNotification(
              {
                endpoint: sub.endpoint,
                keys: {
                  p256dh: sub.p256dh,
                  auth: sub.auth,
                },
              },
              payload,
              {
                vapidDetails: {
                  subject: vapidSubject,
                  publicKey: vapidPublic,
                  privateKey: vapidPrivate,
                },
              }
            );
            sent += 1;
          } catch (err: any) {
            failed += 1;
            const statusCode = err?.statusCode;
            const message = err?.message || String(err);
            errors.push(statusCode ? `HTTP ${statusCode}: ${message}` : message);

            if (statusCode === 404 || statusCode === 410) {
              if (env.DB) {
                await env.DB
                  .prepare('DELETE FROM push_subscriptions WHERE endpoint = ?')
                  .bind(sub.endpoint)
                  .run()
                  .catch(() => {});
              }
              if (pushSubscriptionsDb[decodedUser.id]) {
                pushSubscriptionsDb[decodedUser.id] =
                  pushSubscriptionsDb[decodedUser.id].filter(
                    (saved) => saved.endpoint !== sub.endpoint
                  );
              }
            }
          }
        }

        return jsonResponse({
          success: sent > 0,
          sent,
          failed,
          subscriptionCount: subscriptions.length,
          errors: errors.slice(0, 3),
        }, sent > 0 ? 200 : 502);
      }

      // 5.3 Push Notification Unsubscribe Endpoint
      if (pathname === '/api/push/unsubscribe' && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const body: any = await request.json().catch(() => ({}));
        const { endpoint } = body;
        if (endpoint) {
          if (env.DB) {
            await env.DB.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').bind(decodedUser.id, endpoint).run().catch(() => {});
          }
          if (pushSubscriptionsDb[decodedUser.id]) {
            pushSubscriptionsDb[decodedUser.id] = pushSubscriptionsDb[decodedUser.id].filter((s) => s.endpoint !== endpoint);
          }
        }
        return jsonResponse({ success: true, message: 'Unsubscribed successfully' });
      }

      // 6. Get All Chats
      if (pathname === '/api/chats' && request.method === 'GET') {
        if (!decodedUser) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        const currentUserId = decodedUser.id;

        let responseChats: any[] = [];
        if (env.DB) {
          responseChats = await getD1ChatsForUser(env.DB, currentUserId);
        } else {
          const userChats = Object.values(chatsDb).filter((c) => c.memberIds.includes(currentUserId));
          responseChats = userChats.map((c) => {
            const members = c.memberIds.map((id) => usersDb[id] || { id, name: 'User', username: '@user', avatar: '' });
            const chatMsgs = messagesDb[c.id] || [];
            const unreadCount = chatMsgs.filter((m) => m.senderId !== currentUserId && m.status !== 'read').length;

            let displayName = c.name;
            let displayAvatar = c.avatar;
            if (!c.isGroup && !c.isSecret) {
              const otherUser = usersDb[c.memberIds.find((id) => id !== currentUserId) || ''];
              // Don't keep a direct chat whose other account no longer exists.
              if (!otherUser) return null;
              displayName = otherUser.name;
              displayAvatar = otherUser.avatar || c.avatar;
            }
            return {
              ...c,
              name: displayName,
              avatar: displayAvatar,
              members,
              unreadCount,
            };
          }).filter(Boolean);
        }

        return jsonResponse({ chats: responseChats });
      }

      // 7. Create Chat
      if (pathname === '/api/chats' && request.method === 'POST') {
        if (!decodedUser) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        const currentUserId = decodedUser.id;
        const body: any = await request.json().catch(() => ({}));
        const { recipientUserId, name, isGroup, isSecret, selfDestructTimer } = body;

        if (!isGroup && recipientUserId) {
          // Check for existing chat in D1 first
          const existingChat = env.DB
            ? await findExistingD1Chat(env.DB, currentUserId, recipientUserId, Boolean(isSecret))
            : Object.values(chatsDb).find(
                (c) => !c.isGroup && Boolean(c.isSecret) === Boolean(isSecret) && c.memberIds.includes(currentUserId) && c.memberIds.includes(recipientUserId)
              );

          if (existingChat) {
            const rawMembers = await Promise.all(existingChat.memberIds.map((mId) => getFullUser(env.DB, mId)));
            const members = rawMembers.filter((m): m is ServerUser => m !== null);
            let displayName = existingChat.name;
            let displayAvatar = existingChat.avatar;

            if (!existingChat.isGroup && !existingChat.isSecret) {
              const otherUser = members.find((m) => m.id !== currentUserId);
              if (otherUser) {
                displayName = otherUser.name;
                displayAvatar = otherUser.avatar;
              }
            }

            return jsonResponse({
              chat: {
                ...existingChat,
                name: displayName,
                avatar: displayAvatar,
                members,
                unreadCount: 0,
              },
            });
          }
        }

        const memberIds = Array.from(new Set([currentUserId, ...(recipientUserId ? [recipientUserId] : [])]));
        const chatId = `chat-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

        let recipientUser: ServerUser | null = null;
        if (recipientUserId) {
          recipientUser = await getFullUser(env.DB, recipientUserId);
        }

        const defaultName = isSecret
          ? `🔒 Secret Vault (${recipientUser ? recipientUser.name : 'Private'})`
          : recipientUser
          ? recipientUser.name
          : name || 'AARVI Conversation';

        const newChat: ServerChat = {
          id: chatId,
          name: defaultName,
          avatar: recipientUser ? recipientUser.avatar : generateInitialsAvatarSvg(defaultName, chatId),
          isGroup: Boolean(isGroup),
          isSecret: Boolean(isSecret),
          encryptionFingerprint: `KEY-${Math.floor(Math.random() * 8999 + 1000)}-AARVI-PROT`,
          selfDestructTimer: selfDestructTimer || 0,
          memberIds,
          createdAt: new Date().toISOString(),
        };

        chatsDb[chatId] = newChat;
        messagesDb[chatId] = [];

        if (env.DB) {
          await saveD1Chat(env.DB, newChat);
        }

        const rawMembers = await Promise.all(memberIds.map((mId) => getFullUser(env.DB, mId)));
        const members = rawMembers.filter((m): m is ServerUser => m !== null);
        const resChat = { ...newChat, members, unreadCount: 0 };

        broadcastEvent('chat:new', { chat: resChat });

        return jsonResponse({ chat: resChat }, 201);
      }

      // 8. Get new Firebase messages for a chat. Legacy D1 history is
      // loaded only by the initial /api/sync snapshot, never on chat re-open.
      if (pathname.match(/^\/api\/chats\/[^/]+\/messages$/) && request.method === 'GET') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const chatId = pathname.split('/')[3];
        const chat = env.DB ? await getD1ChatById(env.DB, chatId) : chatsDb[chatId];
        if (!chat || !chat.memberIds.includes(decodedUser.id)) {
          return jsonResponse({ error: 'Forbidden' }, 403);
        }
        try {
          const db = getFirebaseDatabase(env);
          const stored = await db.get<Record<string, ServerMessage>>(`chats/${chatId}/messages`);
          const messages = Object.values(stored || {})
            .filter((message) => message && message.chatId === chatId)
            .sort((a, b) => Date.parse(a.isoDate || a.timestamp) - Date.parse(b.isoDate || b.timestamp))
            .slice(-50);
          return jsonResponse({ chatId, messages, source: 'firebase' });
        } catch (error: any) {
          console.error('[Firebase] Message fetch failed:', error);
          return jsonResponse({ error: error?.message || 'Firebase message fetch failed' }, 503);
        }
      }

      // 9. Send Message (/api/messages, /api/messages/send, /api/messages/reply)
      if ((pathname === '/api/messages' || pathname === '/api/messages/send' || pathname === '/api/messages/reply') && request.method === 'POST') {
        if (!decodedUser) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        const currentUserId = decodedUser.id;
        const body: any = await request.json().catch(() => ({}));
        const { chatId, text, mediaType, mediaUrl, replyToId, replyToText, clientMsgId, isoDate: clientIsoDate } = body;

        if (!chatId || !text) {
          return jsonResponse({ error: 'chatId and text are required' }, 400);
        }

        let chat = env.DB ? await getD1ChatById(env.DB, chatId) : chatsDb[chatId];
        if (!chat) {
          return jsonResponse({ error: 'Conversation not found' }, 404);
        }

        if (clientMsgId && env.DB) {
          try {
            // Idempotency: if the same client request is retried after the
            // original request already committed, return the COMPLETE
            // persisted message. Returning only {id,text} here caused the
            // frontend's optimistic message and the server-confirmed
            // message to be rendered as two separate messages because the
            // confirmation was missing clientMsgId.
            const existingRow: any = await env.DB.prepare(
              'SELECT * FROM messages WHERE client_msg_id = ? AND sender_id = ? LIMIT 1'
            ).bind(clientMsgId, currentUserId).first();

            if (existingRow) {
              const existingMessage: ServerMessage = {
                id: existingRow.id,
                clientMsgId: existingRow.client_msg_id,
                chatId: existingRow.chat_id,
                senderId: existingRow.sender_id,
                senderName: existingRow.sender_name,
                text: existingRow.text,
                timestamp: existingRow.timestamp,
                isoDate: existingRow.iso_date,
                status: existingRow.status || 'sent',
                mediaType: existingRow.media_type,
                mediaUrl: existingRow.media_url,
                replyToId: existingRow.reply_to_id,
                replyToText: existingRow.reply_to_text,
                reactions: parseReactionsJson(existingRow.reactions_json),
                isEncrypted: Boolean(existingRow.is_encrypted),
                isEdited: Boolean(existingRow.is_edited),
              };

              return jsonResponse({
                success: true,
                duplicate: true,
                message: existingMessage,
              }, 200);
            }
          } catch {}
        }

        const senderUser = await getFullUser(env.DB, currentUserId);
        if (!senderUser) {
          return jsonResponse({ error: 'Unauthorized: Sender user profile not found' }, 401);
        }
        const msgId = `msg-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

        // Never use the sender's device clock for the sync cursor.
        // The server timestamp is authoritative for ordering and incremental sync.
        const serverNow = new Date().toISOString();

        const newMsg: ServerMessage = {
          id: msgId,
          clientMsgId,
          chatId,
          senderId: currentUserId,
          senderName: senderUser.name,
          text,
          timestamp: serverNow,
          isoDate: serverNow,
          status: 'sent',
          mediaType,
          mediaUrl,
          replyToId,
          replyToText,
          isEncrypted: true,
        };

        if (!messagesDb[chatId]) messagesDb[chatId] = [];
        messagesDb[chatId].push(newMsg);
        chat.lastMessage = newMsg;

        try {
          const firebase = getFirebaseDatabase(env);
          await firebase.put(`chats/${chatId}/messages/${msgId}`, newMsg);
        } catch (firebaseError: any) {
          console.error('[Firebase] Message write failed:', firebaseError);
          return jsonResponse({ error: firebaseError?.message || 'Firebase message write failed' }, 503);
        }
        // Keep chat metadata in D1; message content is Firebase-only from now on.
        chat.lastMessage = newMsg;
        if (env.DB) {
          await saveD1Chat(env.DB, chat);
        }

        try {
          await broadcastEvent('message:new', { message: newMsg, chatId });
        } catch (realtimeError) {
          console.error('[Realtime] message:new broadcast failed:', realtimeError);
        }

        // Trigger real Web Push notification to offline/background subscribers
        // Keep Web Push alive after the HTTP response is returned.
        // Cloudflare Workers can cancel floating promises at invocation end.
        ctx.waitUntil(
          sendWorkerWebPushToRecipients(env, chatId, currentUserId, newMsg).catch((err) => {
            console.error('[Worker Push] Error sending web push:', err);
          })
        );

        return jsonResponse({ success: true, message: newMsg, ackTimestamp: new Date().toISOString() }, 201);
      }

      // 10. Edit Message (/api/messages/:id/edit or /api/messages/edit)
      if ((pathname.match(/^\/api\/messages\/[^/]+\/edit$/) || pathname === '/api/messages/edit') && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const body: any = await request.json().catch(() => ({}));
        const messageId = pathname.startsWith('/api/messages/edit') ? body.messageId || body.id : pathname.split('/')[3];
        const { text } = body;

        if (!messageId || !text) {
          return jsonResponse({ error: 'messageId and text are required' }, 400);
        }

        if (env.DB) {
          try {
            const msgRow: any = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(messageId).first();
            if (!msgRow) return jsonResponse({ error: 'Message not found' }, 404);
            if (msgRow.sender_id !== decodedUser.id) {
              return jsonResponse({ error: 'Cannot edit message from another user' }, 403);
            }
            await env.DB.prepare('UPDATE messages SET text = ?, is_edited = 1, updated_at = ? WHERE id = ?').bind(text, new Date().toISOString(), messageId).run();
            broadcastEvent('message:edit', { chatId: msgRow.chat_id, messageId, text, isEdited: true });
            return jsonResponse({ success: true, messageId, text });
          } catch (e: any) {
            return jsonResponse({ error: e?.message || 'Edit failed' }, 500);
          }
        }

        return jsonResponse({ success: true });
      }

      // 11. Delete Message (/api/messages/:id/delete or /api/messages/delete)
      if ((pathname.match(/^\/api\/messages\/[^/]+\/delete$/) || pathname === '/api/messages/delete') && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const body: any = await request.json().catch(() => ({}));
        const messageId = pathname.startsWith('/api/messages/delete') ? body.messageId || body.id : pathname.split('/')[3];
        const { deleteForEveryone } = body;

        if (!messageId) {
          return jsonResponse({ error: 'messageId is required' }, 400);
        }

        if (env.DB) {
          try {
            const msgRow: any = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(messageId).first();
            if (msgRow && deleteForEveryone) {
              await env.DB.prepare('DELETE FROM messages WHERE id = ?').bind(messageId).run();
              broadcastEvent('message:delete', { chatId: msgRow.chat_id, messageId, deleteForEveryone: true });
            }
          } catch (e: any) {
            return jsonResponse({ error: e?.message || 'Delete failed' }, 500);
          }
        }

        return jsonResponse({ success: true, messageId, deleteForEveryone: Boolean(deleteForEveryone) });
      }

      // 12. Emoji Reaction (/api/messages/:id/react or /api/messages/react)
      if ((pathname.match(/^\/api\/messages\/[^/]+\/react$/) || pathname === '/api/messages/react') && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const body: any = await request.json().catch(() => ({}));
        const messageId = pathname.startsWith('/api/messages/react') ? body.messageId || body.id : pathname.split('/')[3];
        const { emoji } = body;

        if (!messageId || !emoji) {
          return jsonResponse({ error: 'messageId and emoji are required' }, 400);
        }

        if (env.DB) {
          try {
            const msgRow: any = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(messageId).first();
            if (!msgRow) return jsonResponse({ error: 'Message not found' }, 404);

            let reactions: ServerReaction[] = msgRow.reactions_json ? JSON.parse(msgRow.reactions_json) : [];
            let rObj = reactions.find((r) => r.emoji === emoji);
            if (rObj) {
              if (rObj.users.includes(decodedUser.id)) {
                rObj.users = rObj.users.filter((u) => u !== decodedUser.id);
              } else {
                rObj.users.push(decodedUser.id);
              }
              rObj.count = rObj.users.length;
            } else {
              rObj = { emoji, count: 1, users: [decodedUser.id] };
              reactions.push(rObj);
            }
            reactions = reactions.filter((r) => r.count > 0);

            await env.DB.prepare('UPDATE messages SET reactions_json = ?, updated_at = ? WHERE id = ?')
              .bind(JSON.stringify(reactions), new Date().toISOString(), messageId).run();

            broadcastEvent('message:react', { chatId: msgRow.chat_id, messageId, reactions });
            return jsonResponse({ success: true, reactions });
          } catch (e: any) {
            return jsonResponse({ error: e?.message || 'Reaction failed' }, 500);
          }
        }

        return jsonResponse({ success: true, reactions: [] });
      }

      // 13. Pin Message
      if ((pathname.match(/^\/api\/chats\/[^/]+\/pin-message$/) || pathname === '/api/chats/pin-message') && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const body: any = await request.json().catch(() => ({}));
        const chatId = pathname.includes('/pin-message') && !pathname.endsWith('/pin-message') ? pathname.split('/')[3] : body.chatId;
        const messageId = body.messageId;

        if (chatId) {
          broadcastEvent('chat:pin_message', { chatId, pinnedMessageId: messageId });
        }

        return jsonResponse({ success: true, pinnedMessageId: messageId });
      }

      // 14. Mark Read
      if (pathname.match(/^\/api\/chats\/[^/]+\/read$/) && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const chatId = pathname.split('/')[3];
        const currentUserId = decodedUser.id;

        let readMessageIds: string[] = [];

        if (env.DB) {
          try {
            const now = new Date().toISOString();

            // Mark all currently unread incoming messages in this chat as read.
            // The composite index on (chat_id, sender_id, status) keeps this
            // targeted to the current conversation and avoids the old LIMIT 50
            // bug where the badge cleared but older unread messages stayed unread.
            const unreadRows: any = await env.DB.prepare(
              `UPDATE messages
               SET status = 'read', updated_at = ?
               WHERE chat_id = ?
                 AND sender_id != ?
                 AND status IN ('sent', 'delivered', 'sending')
               RETURNING id`
            ).bind(now, chatId, currentUserId).all();

            readMessageIds = (unreadRows?.results || [])
              .map((row: any) => row.id)
              .filter(Boolean);
          } catch (e) {
            console.error('Failed to update message read status in D1:', e);
          }
        }

        // SSE gives an immediate receipt when both clients share an instance.
        // Incremental /api/sync also carries the updated status, so the
        // receipt remains reliable across Cloudflare Worker instances.
        try {
          await broadcastEvent('message:read', {
            chatId,
            userId: currentUserId,
            readMessageIds
          });
        } catch (realtimeError) {
          console.error('[Realtime] message:read broadcast failed:', realtimeError);
        }

        return jsonResponse({
          success: true,
          chatId,
          readMessageIds
        });
      }

      // 15. Typing Indicator
      if (pathname.match(/^\/api\/chats\/[^/]+\/typing$/) && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const chatId = pathname.split('/')[3];
        const body: any = await request.json().catch(() => ({}));
        const isTyping = Boolean(body.isTyping);

        let chat: ServerChat | null = null;
        if (env.DB) chat = await getD1ChatById(env.DB, chatId);
        else chat = chatsDb[chatId] || null;

        if (chat && chat.memberIds.includes(decodedUser.id)) {
          if (env.DB) {
            try {
              if (isTyping) {
                await env.DB.prepare(
                  `INSERT INTO typing_status (chat_id, user_id, user_name, expires_at)
                   VALUES (?, ?, ?, ?)
                   ON CONFLICT(chat_id, user_id) DO UPDATE SET
                     user_name = excluded.user_name,
                     expires_at = excluded.expires_at`
                ).bind(chatId, decodedUser.id, decodedUser.name, Date.now() + 5000).run();
              } else {
                await env.DB.prepare(
                  'DELETE FROM typing_status WHERE chat_id = ? AND user_id = ?'
                ).bind(chatId, decodedUser.id).run();
              }
            } catch (e) {
              console.warn('[Typing] Failed to persist typing state:', e);
            }
          }

          // SSE remains the instant path when both clients share a Worker instance.
          broadcastEvent('typing:change', {
            chatId,
            userId: decodedUser.id,
            userName: decodedUser.name,
            isTyping
          }, chat.memberIds);
        }

        return jsonResponse({ success: true });
      }

      // Cross-Worker fallback for typing indicators.
      if (pathname.match(/^\/api\/chats\/[^/]+\/typing$/) && request.method === 'GET') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const chatId = pathname.split('/')[3];

        let chat: ServerChat | null = null;
        if (env.DB) chat = await getD1ChatById(env.DB, chatId);
        else chat = chatsDb[chatId] || null;

        if (!chat || !chat.memberIds.includes(decodedUser.id)) {
          return jsonResponse({ error: 'Forbidden' }, 403);
        }

        if (!env.DB) return jsonResponse({ typing: null });

        try {
          const now = Date.now();
          await env.DB.prepare(
            'DELETE FROM typing_status WHERE chat_id = ? AND expires_at <= ?'
          ).bind(chatId, now).run();

          const row: any = await env.DB.prepare(
            `SELECT user_id, user_name, expires_at
             FROM typing_status
             WHERE chat_id = ? AND user_id != ? AND expires_at > ?
             ORDER BY expires_at DESC LIMIT 1`
          ).bind(chatId, decodedUser.id, now).first();

          return jsonResponse({
            typing: row ? {
              userId: row.user_id,
              userName: row.user_name,
              expiresAt: Number(row.expires_at)
            } : null
          });
        } catch (e) {
          console.warn('[Typing] Failed to read typing state:', e);
          return jsonResponse({ typing: null });
        }
      }

      // 16. Presence Status Update
      if (pathname === '/api/presence' && request.method === 'POST') {
        const body: any = await request.json().catch(() => ({}));
        let userToAuth = decodedUser;
        if (!userToAuth && body.token) {
          userToAuth = await verifyJWT(body.token, jwtSecret);
        }
        if (!userToAuth) return jsonResponse({ error: 'Unauthorized' }, 401);

        const { status } = body;
        const currentUserId = userToAuth.id;
        const newStatus = status === 'offline' ? 'offline' : 'online';
        const lastSeen = new Date().toISOString();

        if (usersDb[currentUserId]) {
          usersDb[currentUserId].status = newStatus;
          usersDb[currentUserId].lastSeen = lastSeen;
        }

        if (env.DB) {
          try {
            await env.DB.prepare(
              'UPDATE users SET status = ?, last_seen = ?, last_active_timestamp = ? WHERE id = ?'
            ).bind(newStatus, lastSeen, Date.now(), currentUserId).run();
          } catch {}
        }

        broadcastEvent('presence:change', { userId: currentUserId, status: newStatus, lastSeen });
        return jsonResponse({ success: true, status: newStatus, lastSeen });
      }

      // 17. Full Sync (now incremental — chats AND messages are only
      // recomputed when something actually changed, not on every poll)
      if (pathname === '/api/sync' && request.method === 'GET') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const currentUserId = decodedUser.id;
        const since = url.searchParams.get('since') || undefined;

        // Capture the upper bound before reading D1. Anything written after
        // this point is intentionally picked up by the next sync using this
        // timestamp as its cursor.
        const syncCutoff = new Date().toISOString();

        let userChats: any[] = [];
        const userMessagesMap: Record<string, ServerMessage[]> = {};

        if (env.DB) {
          // Ensure indexes once per Worker isolate so incremental sync can seek
          // directly to this user's chat messages instead of scanning the table.
          await ensureD1SyncIndexes(env.DB);
          if (!since) {
            // First sync after login/reload: full snapshot, as before.
            userChats = await getD1ChatsForUser(env.DB, currentUserId);
            for (const c of userChats) {
              const newMsgs = await getD1NewMessagesForChat(env.DB, c.id, since, syncCutoff);
              if (newMsgs.length > 0) {
                userMessagesMap[c.id] = newMsgs;
              }
            }
          } else {
            // Incremental sync: cheaply find which chats the user is in,
            // then only do the expensive per-chat work (members + unread
            // count) for chats that actually have new messages.
            const changedMessagesByChat = await getD1NewMessagesForUser(
              env.DB, currentUserId, since, syncCutoff
            );
            const changedChatIds = Object.keys(changedMessagesByChat);

            const changedChats: any[] = [];
            for (const cId of changedChatIds) {
              const newMsgs = changedMessagesByChat[cId];
              const chat = await getD1ChatById(env.DB, cId);
              if (!chat) continue;

              const rawMembers = await Promise.all(chat.memberIds.map((mId) => getFullUser(env.DB, mId)));
              const members = rawMembers.filter((m): m is ServerUser => m !== null);

              let displayName = chat.name;
              let displayAvatar = chat.avatar;
              if (!chat.isGroup && !chat.isSecret) {
                const otherUser = members.find((m) => m.id !== currentUserId);
                // Ignore orphaned direct chats after a user is removed from D1.
                if (!otherUser) continue;
                displayName = otherUser.name;
                displayAvatar = otherUser.avatar || generateInitialsAvatarSvg(otherUser.name, otherUser.username);
              } else if (chat.isSecret) {
                const otherUser = members.find((m) => m.id !== currentUserId);
                if (otherUser) {
                  displayName = `🔒 Secret Vault (${otherUser.name})`;
                  displayAvatar = otherUser.avatar;
                }
              }

              let unreadCount = 0;
              try {
                const unreadRow: any = await env.DB.prepare(
                  `SELECT COUNT(*) as cnt FROM messages WHERE chat_id = ? AND sender_id != ? AND status IN ('sent', 'delivered', 'sending')`
                ).bind(cId, currentUserId).first();
                if (unreadRow) unreadCount = Number(unreadRow.cnt || 0);
              } catch {}

              userMessagesMap[cId] = newMsgs;
              changedChats.push({ ...chat, name: displayName, avatar: displayAvatar, members, unreadCount, pinned: false });
            }
            userChats = changedChats; // may be empty — that's expected and cheap
          }
        } else {
          userChats = Object.values(chatsDb).filter((c) => c.memberIds.includes(currentUserId));
          if (!since) {
            for (const c of userChats) {
              userMessagesMap[c.id] = messagesDb[c.id] || [];
            }
          }
        }

        return jsonResponse({
          timestamp: syncCutoff,
          // On incremental syncs, omit `chats` entirely when nothing changed
          // so the frontend doesn't wipe its existing chat list with an
          // empty array (see App.tsx merge logic).
          chats: (since && userChats.length === 0) ? undefined : userChats,
          messagesMap: userMessagesMap,
          isPartial: Boolean(since),
        });
      }

      // 18. Media Upload Stub
      if (pathname === '/api/upload' && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        return jsonResponse({
          success: true,
          url: `https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?auto=format&fit=crop&w=800&q=80`,
          type: 'image',
        });
      }

      // 19. Realtime SSE Event Stream
      if (pathname === '/api/realtime' || pathname === '/api/realtime/stream') {
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        const encoder = new TextEncoder();

        const currentUserId = decodedUser?.id;
        activeStreams.push({ writer, encoder, userId: currentUserId });

        // Send initial connection event
        writer.write(encoder.encode(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`));

        if (currentUserId) {
          const nowIso = new Date().toISOString();
          if (usersDb[currentUserId]) {
            usersDb[currentUserId].status = 'online';
            usersDb[currentUserId].lastSeen = nowIso;
          }
          if (env.DB) {
            try {
              env.DB.prepare('UPDATE users SET status = ?, last_seen = ?, last_active_timestamp = ? WHERE id = ?')
                .bind('online', nowIso, Date.now(), currentUserId).run();
            } catch {}
          }
          broadcastEvent('presence:change', { userId: currentUserId, status: 'online', lastSeen: nowIso });
        }

        // Without this, no bytes flow on an idle connection and the
        // browser/network treats it as dead within ~30-60s, causing the
        // constant "Realtime Connection Re-establishing..." loop. A small
        // SSE comment every 15s keeps it alive without triggering any
        // client-side event handling (lines starting with ':' are ignored
        // by EventSource per spec).
        const keepAliveLoop = async () => {
          while (true) {
            await new Promise((resolve) => setTimeout(resolve, 15000));
            try {
              await writer.write(encoder.encode(`: keepalive\n\n`));
            } catch {
              break; // client disconnected — stop looping
            }
          }
        };
        ctx.waitUntil(keepAliveLoop());

        return new Response(readable, {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*',
          },
        });
      }

      return jsonResponse({ error: 'Endpoint not found' }, 404);
    }

    // Serve Manifest for PWA Standalone App
    if (pathname === '/manifest.json' || pathname === '/manifest.webmanifest') {
      const manifestJson = JSON.stringify({
        name: 'AARVI',
        short_name: 'AARVI',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'portrait-primary',
        description: 'AARVI Secure Messenger',
        theme_color: '#0f172a',
        background_color: '#020617',
        categories: ['social', 'messaging', 'utilities'],
        icons: [
          {
            src: '/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: '/maskable-icon.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable'
          },
          {
            src: '/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any'
          }
        ]
      }, null, 2);

      return new Response(manifestJson, {
        headers: {
          'Content-Type': 'application/manifest+json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=3600',
        },
      });
    }

    // Serve Service Worker for PWA and Push Notifications
    if (pathname === '/sw.js') {
      const swCode = `// AARVI Production Messenger Service Worker for Push Notifications, PWA Standalone Launch & Offline Caching
const CACHE_NAME = 'aarvi-messenger-v4';

const PRECACHE_ASSETS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/maskable-icon.png'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(PRECACHE_ASSETS).catch((err) => {
        console.warn('[SW] Precache partial error (non-fatal):', err);
      });
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      caches.keys().then((cacheNames) => {
        return Promise.all(
          cacheNames.map((cacheName) => {
            if (cacheName !== CACHE_NAME) {
              console.log('[SW] Purging obsolete cache:', cacheName);
              return caches.delete(cacheName);
            }
          })
        );
      })
    ])
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);

  if (
    request.method !== 'GET' ||
    url.pathname.startsWith('/api') ||
    url.pathname.includes('/api/') ||
    url.protocol === 'ws:' ||
    url.protocol === 'wss:'
  ) {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const copy = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('/', copy));
          }
          return networkResponse;
        })
        .catch(async () => {
          const cache = await caches.open(CACHE_NAME);
          const cachedIndex = await cache.match('/');
          if (cachedIndex) return cachedIndex;
          const cachedReq = await cache.match(request);
          return cachedReq || new Response('AARVI Offline Mode', { status: 503, headers: { 'Content-Type': 'text/html' } });
        })
    );
    return;
  }

  if (
    url.pathname.startsWith('/assets/') ||
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.css') ||
    url.pathname.endsWith('.png') ||
    url.pathname.endsWith('.svg') ||
    url.pathname.endsWith('.json') ||
    url.pathname.endsWith('.webmanifest')
  ) {
    event.respondWith(
      fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
            const responseToCache = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, responseToCache));
          }
          return networkResponse;
        })
        .catch(() => caches.match(request).then((cachedResponse) =>
          cachedResponse || new Response('', { status: 503 })
        ))
    );
    return;
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const chatId = event.notification.data?.chatId;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          try {
            await client.focus();
          } catch {}
          if (chatId) {
            client.postMessage({ type: 'OPEN_CHAT', chatId });
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        const targetUrl = chatId ? '/?chatId=' + encodeURIComponent(chatId) : '/';
        return await self.clients.openWindow(targetUrl);
      }
    })
  );
});

self.addEventListener('push', (event) => {
  if (!event.data) return;
  try {
    const data = event.data.json();
    const title = data.title || 'AARVI Messenger';
    const options = {
      body: data.body || 'New encrypted message received',
      icon: data.icon || '/icon-192.png',
      badge: '/icon-192.png',
      tag: data.tag || (data.chatId ? 'aarvi-chat-' + data.chatId : 'aarvi-msg'),
      data: {
        chatId: data.chatId,
        messageId: data.messageId,
      },
      vibrate: [100, 50, 100],
    };
    event.waitUntil(self.registration.showNotification(title, options));
  } catch (e) {
    console.error('[SW] Push payload parse error:', e);
  }
});`;

      return new Response(swCode, {
        headers: {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Service-Worker-Allowed': '/',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Access-Control-Allow-Origin': '*',
        },
      });
    }

    // Serve Static Frontend Assets in Production Worker
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('AARVI Cloudflare Worker Active', { status: 200 });
  },
};

  db: any,
  chatId: string,
  since?: string,
  until?: string
): Promise<ServerMessage[]> {
  if (!db) return [];

  try {
    // A small overlap protects against timestamp precision/race boundaries.
    // The client merges by message ID, so repeated rows are harmless.
    const sinceMs = since ? Date.parse(since) : NaN;
    const overlapSince = Number.isFinite(sinceMs)
      ? new Date(sinceMs - 2000).toISOString()
      : undefined;

    // Initial snapshot must be the newest 100 messages, not the oldest 100.
    if (!overlapSince) {
      return await getD1MessagesForChat(db, chatId);
    }

    const allRows: any[] = [];
    let cursorUpdatedAt = overlapSince;
    let cursorId = '';
    const pageSize = 500;

    // Keyset pagination: never silently drop rows beyond the former 500 cap.
    while (true) {
      const page: any = await db.prepare(
        `SELECT * FROM messages
         WHERE chat_id = ?
           AND updated_at <= ?
           AND (
             updated_at > ?
             OR (updated_at = ? AND id > ?)
           )
         ORDER BY updated_at ASC, id ASC
         LIMIT ?`
      ).bind(
        chatId, until || new Date().toISOString(),
        cursorUpdatedAt, cursorUpdatedAt, cursorId, pageSize
      ).all();

      const rows = page?.results || [];
      if (rows.length === 0) break;
      allRows.push(...rows);

      const last = rows[rows.length - 1];
      cursorUpdatedAt = last.updated_at;
      cursorId = last.id;
      if (rows.length < pageSize) break;
    }

    return allRows.map((m: any) => ({
      id: m.id,
      clientMsgId: m.client_msg_id,
      chatId: m.chat_id,
      senderId: m.sender_id,
      senderName: m.sender_name,
      text: m.text,
      timestamp: m.timestamp,
      isoDate: m.iso_date,
      status: m.status || 'sent',
      mediaUrl: m.media_url,
      mediaType: m.media_type,
      replyToId: m.reply_to_id,
      replyToText: m.reply_to_text,
      reactions: parseReactionsJson(m.reactions_json),
      isEncrypted: Boolean(m.is_encrypted),
      isEdited: Boolean(m.is_edited),
    }));
  } catch (err) {
    console.error('getD1NewMessagesForChat error:', err);
    return [];
  }
}

async function saveD1User(db: any, user: ServerUser) {
  if (!db) return;
  await db.prepare(
    `INSERT INTO users (id, name, username, avatar, bio, public_key, pin_hash, status, last_seen, is_verified)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
     ON CONFLICT(id) DO UPDATE SET
     name = excluded.name,
     avatar = excluded.avatar,
     bio = excluded.bio,
     pin_hash = excluded.pin_hash,
     status = excluded.status,
     last_seen = excluded.last_seen`
  ).bind(
    user.id,
    user.name,
    user.username,
    user.avatar || '',
    user.bio || '',
    user.publicKey || '',
    user.pinHash || '',
    user.status || 'offline',
    user.lastSeen || new Date().toISOString()
  ).run();
}

async function saveD1Chat(db: any, chat: ServerChat) {
  if (!db) return;
  await db.prepare(
    `INSERT INTO chats (id, name, avatar, is_group, is_secret, encryption_fingerprint, self_destruct_timer)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name`
  ).bind(
    chat.id,
    chat.name,
    chat.avatar || '',
    chat.isGroup ? 1 : 0,
    chat.isSecret ? 1 : 0,
    chat.encryptionFingerprint || '',
    chat.selfDestructTimer || 0
  ).run();

  for (const memberId of chat.memberIds || []) {
    await db.prepare(
      `INSERT INTO chat_members (chat_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING`
    ).bind(chat.id, memberId).run();
  }
}

async function saveD1Message(db: any, msg: ServerMessage, updatedAt?: string) {
  if (!db) return;

  const effectiveUpdatedAt =
    updatedAt ||
    msg.isoDate ||
    msg.timestamp ||
    new Date().toISOString();

  const values = [
    msg.id,
    msg.clientMsgId || null,
    msg.chatId,
    msg.senderId,
    msg.senderName,
    msg.text,
    msg.timestamp,
    msg.isoDate,
    msg.status || 'sent',
    msg.mediaUrl || null,
    msg.mediaType || null,
    msg.replyToId || null,
    msg.replyToText || null,
    msg.reactions ? JSON.stringify(msg.reactions) : null,
    msg.isEncrypted ? 1 : 0,
    msg.isEdited ? 1 : 0,
    effectiveUpdatedAt,
  ];

  try {
    await db.prepare(
      `INSERT INTO messages
       (id, client_msg_id, chat_id, sender_id, sender_name, text, timestamp,
        iso_date, status, media_url, media_type, reply_to_id, reply_to_text,
        reactions_json, is_encrypted, is_edited, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         text = excluded.text,
         reactions_json = excluded.reactions_json,
         is_edited = excluded.is_edited,
         status = excluded.status,
         updated_at = excluded.updated_at`
    ).bind(...values).run();
  } catch (firstError) {
    // Recover automatically if a request reaches an older D1 schema before
    // the startup migration has completed on that Worker isolate.
    try {
      await db.prepare(
        `ALTER TABLE messages ADD COLUMN updated_at TEXT`
      ).run();
    } catch {}

    try {
      await db.prepare(
        `INSERT INTO messages
         (id, client_msg_id, chat_id, sender_id, sender_name, text, timestamp,
          iso_date, status, media_url, media_type, reply_to_id, reply_to_text,
          reactions_json, is_encrypted, is_edited, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           text = excluded.text,
           reactions_json = excluded.reactions_json,
           is_edited = excluded.is_edited,
           status = excluded.status,
           updated_at = excluded.updated_at`
      ).bind(...values).run();
    } catch (secondError) {
      console.error('saveD1Message failed after schema recovery:', secondError);
      // Do not turn a successfully received message into a client-side
      // "sending" state solely because the sync metadata write failed.
      // Re-throw only when the actual message row could not be persisted.
      throw firstError;
    }
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const jwtSecret = env.JWT_SECRET || 'aarvi-secure-e2ee-jwt-secret-key-2026';

    // CORS Preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        },
      });
    }

    // Initialize D1 database schema if needed
    if (env.DB) {
      await ensureTables(env.DB);
    }

    // Helper: Authenticate JWT Token
    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');
    let reqToken = '';
    if (authHeader && authHeader.startsWith('Bearer ')) {
      reqToken = authHeader.substring(7).trim();
    } else {
      const urlObj = new URL(request.url);
      reqToken = urlObj.searchParams.get('token') || '';
    }

    let decodedUser: any = null;
    if (reqToken) {
      decodedUser = await verifyJWT(reqToken, jwtSecret);
    }

    // API Routing
    if (pathname.startsWith('/api/')) {

      // 1. Health Check
      if (pathname === '/api/health') {
        return jsonResponse({
          status: 'ok',
          runtime: 'Cloudflare Workers',
          d1Bound: Boolean(env.DB),
          totalUsers: Object.keys(usersDb).length,
          totalChats: Object.keys(chatsDb).length,
          e2eeActive: true,
          timestamp: new Date().toISOString(),
        });
      }

      // 2. Auth: Register / Signup
      if ((pathname === '/api/auth/register' || pathname === '/api/auth/signup') && request.method === 'POST') {
        try {
          const body: any = await request.json().catch(() => ({}));
          const { name, displayName, username, email, pin, password, bio } = body;

          const rawName = (name || displayName || username || 'User').toString().trim();
          const rawUsername = (username || email || name || '').toString().trim();
          const rawPin = (pin || password || '1234').toString().trim();

          if (!rawUsername) {
            return jsonResponse({ error: 'Username is required' }, 400);
          }

          const cleanUsername = rawUsername.startsWith('@')
            ? rawUsername.toLowerCase()
            : `@${rawUsername.toLowerCase()}`;

          // Check if user exists in D1 or memory
          let existingUser = Object.values(usersDb).find((u) => u.username.toLowerCase() === cleanUsername);
          if (!existingUser && env.DB) {
            existingUser = (await getD1UserByUsername(env.DB, cleanUsername)) || undefined;
          }

          if (existingUser) {
            return jsonResponse({ error: 'Username is already taken. Please choose another.' }, 409);
          }

          const userId = `usr-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
          const defaultAvatar = generateInitialsAvatarSvg(rawName, cleanUsername);

          const newUser: ServerUser = {
            id: userId,
            name: rawName,
            username: cleanUsername,
            bio: bio || 'AARVI User',
            avatar: defaultAvatar,
            publicKey: `E2EE-KEY-${Math.random().toString(36).substring(2, 10).toUpperCase()}`,
            pinHash: rawPin,
            status: 'online',
            lastSeen: new Date().toISOString(),
            isVerified: true,
          };

          usersDb[userId] = newUser;
          if (env.DB) {
            await saveD1User(env.DB, newUser);
          }

          const token = await signJWT({ id: newUser.id, username: newUser.username, name: newUser.name }, jwtSecret);

          return jsonResponse({
            success: true,
            token,
            user: newUser,
            message: 'User registered successfully.',
          }, 201);
        } catch (err: any) {
          return jsonResponse({ error: err?.message || 'Registration failed' }, 500);
        }
      }

      // 3. Auth: Login / Signin
      if ((pathname === '/api/auth/login' || pathname === '/api/auth/signin') && request.method === 'POST') {
        try {
          const body: any = await request.json().catch(() => ({}));
          const { username, email, pin, password } = body;

          const rawUsername = (username || email || '').toString().trim();
          const rawPin = (pin || password || '').toString().trim();

          if (!rawUsername) {
            return jsonResponse({ error: 'Username is required' }, 400);
          }
          if (!rawPin) {
            return jsonResponse({ error: 'Password is required' }, 400);
          }

          const cleanUsername = rawUsername.startsWith('@')
            ? rawUsername.toLowerCase()
            : `@${rawUsername.toLowerCase()}`;

          let user = Object.values(usersDb).find((u) => u.username.toLowerCase() === cleanUsername);
          if (!user && env.DB) {
            user = (await getD1UserByUsername(env.DB, cleanUsername, true)) || undefined;
            if (user) {
              usersDb[user.id] = user;
            }
          }

          if (!user) {
            return jsonResponse({ error: 'Account not found. Please register first.' }, 401);
          }

          if (user.pinHash && user.pinHash !== rawPin) {
            return jsonResponse({ error: 'Invalid password. Please try again.' }, 401);
          }

          user.status = 'online';
          user.lastSeen = new Date().toISOString();
          if (env.DB) {
            await saveD1User(env.DB, user);
          }

          const token = await signJWT({ id: user.id, username: user.username, name: user.name }, jwtSecret);

          return jsonResponse({
            success: true,
            token,
            user,
            message: 'Login successful.',
          });
        } catch (err: any) {
          const detail = String(err?.message || '');
          const isD1Limit = /D1.*(limit|exceed)|daily row read limit|daily row write limit/i.test(detail);
          console.error('[auth/login] D1 lookup failed:', detail);
          return jsonResponse({
            error: isD1Limit
              ? 'Database daily limit reached. Your account was not deleted. Please try again after the D1 quota resets.'
              : 'Login service is temporarily unavailable. Your account was not deleted; please try again shortly.',
            code: isD1Limit ? 'D1_LIMIT_REACHED' : 'AUTH_DATABASE_UNAVAILABLE'
          }, 503);
        }
      }

      // 4. Auth: Get Current User (/api/me or /api/auth/me)
      if ((pathname === '/api/auth/me' || pathname === '/api/me') && request.method === 'GET') {
        if (!decodedUser) {
          return jsonResponse({ error: 'Unauthorized: Invalid or missing token' }, 401);
        }
        let user: ServerUser | null;
        try {
          user = await getFullUser(env.DB, decodedUser.id, true);
        } catch (error: any) {
          const detail = String(error?.message || '');
          const isD1Limit = /D1.*(limit|exceed)|daily row read limit|daily row write limit/i.test(detail);
          return jsonResponse({
            error: isD1Limit
              ? 'Database daily limit reached. Your account was not deleted. Please try again after the D1 quota resets.'
              : 'Database temporarily unavailable. Your account was not deleted; please try again shortly.',
            code: isD1Limit ? 'D1_LIMIT_REACHED' : 'AUTH_DATABASE_UNAVAILABLE'
          }, 503);
        }
        if (!user) {
          return jsonResponse({ error: 'Unauthorized: Account not found or deleted' }, 401);
        }
        return jsonResponse({ user, status: 'authenticated' });
      }

      // 5. Search Registered Users
      if (pathname === '/api/users/search' && request.method === 'GET') {
        if (!decodedUser) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        const query = (url.searchParams.get('q') || '').toLowerCase().trim();
        const currentUserId = decodedUser.id;

        // Avoid expensive unbounded directory scans for empty/one-character input.
        if (query.length < 2) return jsonResponse({ users: [] });

        // Prefix-only matching can use the NOCASE indexes created at startup.
        const prefix = query.replace(/[\\%_]/g, (char) => `\\${char}`) + '%';
        let matches: ServerUser[] = [];
        if (env.DB) {
          try {
            const sql = `SELECT * FROM users
              WHERE id != ?
                AND (username LIKE ? ESCAPE '\\' COLLATE NOCASE
                  OR name LIKE ? ESCAPE '\\' COLLATE NOCASE)
              ORDER BY username
              LIMIT 50`;
            const params: any[] = [currentUserId, prefix, prefix];

            const rows: any = await env.DB.prepare(sql).bind(...params).all();
            if (rows && rows.results) {
              matches = rows.results.map((r: any) => ({
                id: r.id,
                name: r.name,
                username: r.username,
                avatar: r.avatar || generateInitialsAvatarSvg(r.name, r.username),
                bio: r.bio || '',
                publicKey: r.public_key || '',
                isVerified: Boolean(r.is_verified),
                status: (r.status as any) || 'offline',
                lastSeen: r.last_seen || '',
              }));
            }
          } catch (e) {
            console.error('User search D1 query error:', e);
          }
        } else {
          matches = Object.values(usersDb)
            .filter((u) => u.id !== currentUserId)
            .filter((u) => {
              if (!query) return true;
              return u.name.toLowerCase().includes(query) || u.username.toLowerCase().includes(query);
            });
        }

        return jsonResponse({ users: matches });
      }

      // 5.1 Push Notification VAPID Public Key Endpoint
      if (pathname === '/api/push/vapid-key' && request.method === 'GET') {
        const publicKey = env.VAPID_PUBLIC_KEY || DEFAULT_VAPID_PUBLIC_KEY;
        return jsonResponse({ publicKey });
      }

      // 5.2 Push Notification Subscribe Endpoint
      if (pathname === '/api/push/subscribe' && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const body: any = await request.json().catch(() => ({}));
        const { subscription } = body;
        if (!subscription || !subscription.endpoint || !subscription.keys) {
          return jsonResponse({ error: 'Invalid push subscription object' }, 400);
        }
        const { endpoint, keys } = subscription;
        const { p256dh, auth } = keys;

        await saveWorkerPushSubscription(env.DB, decodedUser.id, endpoint, p256dh, auth);
        return jsonResponse({ success: true, message: 'Push subscription persisted' });
      }

      // 5.3 Push Notification Diagnostic Status
      if (pathname === '/api/push/status' && request.method === 'GET') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);

        const userId = decodedUser.id;
        let d1SubscriptionCount = 0;
        let d1QueryOk = !env.DB;

        if (env.DB) {
          try {
            const row: any = await env.DB
              .prepare('SELECT COUNT(*) AS count FROM push_subscriptions WHERE user_id = ?')
              .bind(userId)
              .first();
            d1SubscriptionCount = Number(row?.count || 0);
            d1QueryOk = true;
          } catch (error) {
            console.error('[Push Diagnostics] D1 status query failed:', error);
          }
        }

        const memorySubscriptionCount = pushSubscriptionsDb[userId]?.length || 0;

        return jsonResponse({
          success: true,
          serverTime: new Date().toISOString(),
          d1QueryOk,
          d1SubscriptionCount,
          memorySubscriptionCount,
          subscriptionCount: Math.max(d1SubscriptionCount, memorySubscriptionCount),
          vapidConfigured: Boolean(
            env.VAPID_PUBLIC_KEY &&
            env.VAPID_PRIVATE_KEY &&
            env.VAPID_SUBJECT
          ),
          vapidPublicKeyAvailable: Boolean(
            env.VAPID_PUBLIC_KEY || DEFAULT_VAPID_PUBLIC_KEY
          ),
        });
      }

      // 5.4 Push Notification Test Endpoint
      // Sends a real Web Push to the currently authenticated user so
      // background/closed-app delivery can be tested without another account.
      if (pathname === '/api/push/test' && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);

        const subscriptions = await getWorkerPushSubscriptionsForUser(env.DB, decodedUser.id);
        if (subscriptions.length === 0) {
          return jsonResponse({
            success: false,
            sent: 0,
            failed: 0,
            subscriptionCount: 0,
            error: 'No push subscription is registered for this account',
          }, 400);
        }

        const vapidPublic = env.VAPID_PUBLIC_KEY || DEFAULT_VAPID_PUBLIC_KEY;
        const vapidPrivate = env.VAPID_PRIVATE_KEY || DEFAULT_VAPID_PRIVATE_KEY;
        const vapidSubject = env.VAPID_SUBJECT || DEFAULT_VAPID_SUBJECT;
        const payload = JSON.stringify({
          title: 'AARVI Push Test',
          body: 'Background push delivery test — AARVI is working.',
          messageId: `push-test-${Date.now()}`,
          tag: `aarvi-push-test-${Date.now()}`,
          icon: '/icon.png',
        });

        let sent = 0;
        let failed = 0;
        const errors: string[] = [];

        for (const sub of subscriptions) {
          try {
            await webPush.sendNotification(
              {
                endpoint: sub.endpoint,
                keys: {
                  p256dh: sub.p256dh,
                  auth: sub.auth,
                },
              },
              payload,
              {
                vapidDetails: {
                  subject: vapidSubject,
                  publicKey: vapidPublic,
                  privateKey: vapidPrivate,
                },
              }
            );
            sent += 1;
          } catch (err: any) {
            failed += 1;
            const statusCode = err?.statusCode;
            const message = err?.message || String(err);
            errors.push(statusCode ? `HTTP ${statusCode}: ${message}` : message);

            if (statusCode === 404 || statusCode === 410) {
              if (env.DB) {
                await env.DB
                  .prepare('DELETE FROM push_subscriptions WHERE endpoint = ?')
                  .bind(sub.endpoint)
                  .run()
                  .catch(() => {});
              }
              if (pushSubscriptionsDb[decodedUser.id]) {
                pushSubscriptionsDb[decodedUser.id] =
                  pushSubscriptionsDb[decodedUser.id].filter(
                    (saved) => saved.endpoint !== sub.endpoint
                  );
              }
            }
          }
        }

        return jsonResponse({
          success: sent > 0,
          sent,
          failed,
          subscriptionCount: subscriptions.length,
          errors: errors.slice(0, 3),
        }, sent > 0 ? 200 : 502);
      }

      // 5.3 Push Notification Unsubscribe Endpoint
      if (pathname === '/api/push/unsubscribe' && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const body: any = await request.json().catch(() => ({}));
        const { endpoint } = body;
        if (endpoint) {
          if (env.DB) {
            await env.DB.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').bind(decodedUser.id, endpoint).run().catch(() => {});
          }
          if (pushSubscriptionsDb[decodedUser.id]) {
            pushSubscriptionsDb[decodedUser.id] = pushSubscriptionsDb[decodedUser.id].filter((s) => s.endpoint !== endpoint);
          }
        }
        return jsonResponse({ success: true, message: 'Unsubscribed successfully' });
      }

      // 6. Get All Chats
      if (pathname === '/api/chats' && request.method === 'GET') {
        if (!decodedUser) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        const currentUserId = decodedUser.id;

        let responseChats: any[] = [];
        if (env.DB) {
          responseChats = await getD1ChatsForUser(env.DB, currentUserId);
        } else {
          const userChats = Object.values(chatsDb).filter((c) => c.memberIds.includes(currentUserId));
          responseChats = userChats.map((c) => {
            const members = c.memberIds.map((id) => usersDb[id] || { id, name: 'User', username: '@user', avatar: '' });
            const chatMsgs = messagesDb[c.id] || [];
            const unreadCount = chatMsgs.filter((m) => m.senderId !== currentUserId && m.status !== 'read').length;

            let displayName = c.name;
            let displayAvatar = c.avatar;
            if (!c.isGroup && !c.isSecret) {
              const otherUser = usersDb[c.memberIds.find((id) => id !== currentUserId) || ''];
              // Don't keep a direct chat whose other account no longer exists.
              if (!otherUser) return null;
              displayName = otherUser.name;
              displayAvatar = otherUser.avatar || c.avatar;
            }
            return {
              ...c,
              name: displayName,
              avatar: displayAvatar,
              members,
              unreadCount,
            };
          }).filter(Boolean);
        }

        return jsonResponse({ chats: responseChats });
      }

      // 7. Create Chat
      if (pathname === '/api/chats' && request.method === 'POST') {
        if (!decodedUser) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        const currentUserId = decodedUser.id;
        const body: any = await request.json().catch(() => ({}));
        const { recipientUserId, name, isGroup, isSecret, selfDestructTimer } = body;

        if (!isGroup && recipientUserId) {
          // Check for existing chat in D1 first
          const existingChat = env.DB
            ? await findExistingD1Chat(env.DB, currentUserId, recipientUserId, Boolean(isSecret))
            : Object.values(chatsDb).find(
                (c) => !c.isGroup && Boolean(c.isSecret) === Boolean(isSecret) && c.memberIds.includes(currentUserId) && c.memberIds.includes(recipientUserId)
              );

          if (existingChat) {
            const rawMembers = await Promise.all(existingChat.memberIds.map((mId) => getFullUser(env.DB, mId)));
            const members = rawMembers.filter((m): m is ServerUser => m !== null);
            let displayName = existingChat.name;
            let displayAvatar = existingChat.avatar;

            if (!existingChat.isGroup && !existingChat.isSecret) {
              const otherUser = members.find((m) => m.id !== currentUserId);
              if (otherUser) {
                displayName = otherUser.name;
                displayAvatar = otherUser.avatar;
              }
            }

            return jsonResponse({
              chat: {
                ...existingChat,
                name: displayName,
                avatar: displayAvatar,
                members,
                unreadCount: 0,
              },
            });
          }
        }

        const memberIds = Array.from(new Set([currentUserId, ...(recipientUserId ? [recipientUserId] : [])]));
        const chatId = `chat-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

        let recipientUser: ServerUser | null = null;
        if (recipientUserId) {
          recipientUser = await getFullUser(env.DB, recipientUserId);
        }

        const defaultName = isSecret
          ? `🔒 Secret Vault (${recipientUser ? recipientUser.name : 'Private'})`
          : recipientUser
          ? recipientUser.name
          : name || 'AARVI Conversation';

        const newChat: ServerChat = {
          id: chatId,
          name: defaultName,
          avatar: recipientUser ? recipientUser.avatar : generateInitialsAvatarSvg(defaultName, chatId),
          isGroup: Boolean(isGroup),
          isSecret: Boolean(isSecret),
          encryptionFingerprint: `KEY-${Math.floor(Math.random() * 8999 + 1000)}-AARVI-PROT`,
          selfDestructTimer: selfDestructTimer || 0,
          memberIds,
          createdAt: new Date().toISOString(),
        };

        chatsDb[chatId] = newChat;
        messagesDb[chatId] = [];

        if (env.DB) {
          await saveD1Chat(env.DB, newChat);
        }

        const rawMembers = await Promise.all(memberIds.map((mId) => getFullUser(env.DB, mId)));
        const members = rawMembers.filter((m): m is ServerUser => m !== null);
        const resChat = { ...newChat, members, unreadCount: 0 };

        broadcastEvent('chat:new', { chat: resChat });

        return jsonResponse({ chat: resChat }, 201);
      }

      // 8. Get Messages for Chat
      if (pathname.match(/^\/api\/chats\/[^/]+\/messages$/) && request.method === 'GET') {
        if (!decodedUser) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        const chatId = pathname.split('/')[3];
        let msgs: ServerMessage[] = [];
        if (env.DB) {
          msgs = await getD1MessagesForChat(env.DB, chatId);
        } else {
          msgs = messagesDb[chatId] || [];
        }
        return jsonResponse({ chatId, messages: msgs });
      }

      // 9. Send Message (/api/messages, /api/messages/send, /api/messages/reply)
      if ((pathname === '/api/messages' || pathname === '/api/messages/send' || pathname === '/api/messages/reply') && request.method === 'POST') {
        if (!decodedUser) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        const currentUserId = decodedUser.id;
        const body: any = await request.json().catch(() => ({}));
        const { chatId, text, mediaType, mediaUrl, replyToId, replyToText, clientMsgId, isoDate: clientIsoDate } = body;

        if (!chatId || !text) {
          return jsonResponse({ error: 'chatId and text are required' }, 400);
        }

        let chat = env.DB ? await getD1ChatById(env.DB, chatId) : chatsDb[chatId];
        if (!chat) {
          return jsonResponse({ error: 'Conversation not found' }, 404);
        }

        if (clientMsgId && env.DB) {
          try {
            // Idempotency: if the same client request is retried after the
            // original request already committed, return the COMPLETE
            // persisted message. Returning only {id,text} here caused the
            // frontend's optimistic message and the server-confirmed
            // message to be rendered as two separate messages because the
            // confirmation was missing clientMsgId.
            const existingRow: any = await env.DB.prepare(
              'SELECT * FROM messages WHERE client_msg_id = ? AND sender_id = ? LIMIT 1'
            ).bind(clientMsgId, currentUserId).first();

            if (existingRow) {
              const existingMessage: ServerMessage = {
                id: existingRow.id,
                clientMsgId: existingRow.client_msg_id,
                chatId: existingRow.chat_id,
                senderId: existingRow.sender_id,
                senderName: existingRow.sender_name,
                text: existingRow.text,
                timestamp: existingRow.timestamp,
                isoDate: existingRow.iso_date,
                status: existingRow.status || 'sent',
                mediaType: existingRow.media_type,
                mediaUrl: existingRow.media_url,
                replyToId: existingRow.reply_to_id,
                replyToText: existingRow.reply_to_text,
                reactions: parseReactionsJson(existingRow.reactions_json),
                isEncrypted: Boolean(existingRow.is_encrypted),
                isEdited: Boolean(existingRow.is_edited),
              };

              return jsonResponse({
                success: true,
                duplicate: true,
                message: existingMessage,
              }, 200);
            }
          } catch {}
        }

        const senderUser = await getFullUser(env.DB, currentUserId);
        if (!senderUser) {
          return jsonResponse({ error: 'Unauthorized: Sender user profile not found' }, 401);
        }
        const msgId = `msg-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

        // Never use the sender's device clock for the sync cursor.
        // The server timestamp is authoritative for ordering and incremental sync.
        const serverNow = new Date().toISOString();

        const newMsg: ServerMessage = {
          id: msgId,
          clientMsgId,
          chatId,
          senderId: currentUserId,
          senderName: senderUser.name,
          text,
          timestamp: serverNow,
          isoDate: serverNow,
          status: 'sent',
          mediaType,
          mediaUrl,
          replyToId,
          replyToText,
          isEncrypted: true,
        };

        if (!messagesDb[chatId]) messagesDb[chatId] = [];
        messagesDb[chatId].push(newMsg);
        chat.lastMessage = newMsg;

        if (env.DB) {
          await saveD1Message(env.DB, newMsg, serverNow);
          await saveD1Chat(env.DB, chat);
        }

        try {
          await broadcastEvent('message:new', { message: newMsg, chatId });
        } catch (realtimeError) {
          console.error('[Realtime] message:new broadcast failed:', realtimeError);
        }

        // Trigger real Web Push notification to offline/background subscribers
        // Keep Web Push alive after the HTTP response is returned.
        // Cloudflare Workers can cancel floating promises at invocation end.
        ctx.waitUntil(
          sendWorkerWebPushToRecipients(env, chatId, currentUserId, newMsg).catch((err) => {
            console.error('[Worker Push] Error sending web push:', err);
          })
        );

        return jsonResponse({ success: true, message: newMsg, ackTimestamp: new Date().toISOString() }, 201);
      }

      // 10. Edit Message (/api/messages/:id/edit or /api/messages/edit)
      if ((pathname.match(/^\/api\/messages\/[^/]+\/edit$/) || pathname === '/api/messages/edit') && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const body: any = await request.json().catch(() => ({}));
        const messageId = pathname.startsWith('/api/messages/edit') ? body.messageId || body.id : pathname.split('/')[3];
        const { text } = body;

        if (!messageId || !text) {
          return jsonResponse({ error: 'messageId and text are required' }, 400);
        }

        if (env.DB) {
          try {
            const msgRow: any = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(messageId).first();
            if (!msgRow) return jsonResponse({ error: 'Message not found' }, 404);
            if (msgRow.sender_id !== decodedUser.id) {
              return jsonResponse({ error: 'Cannot edit message from another user' }, 403);
            }
            await env.DB.prepare('UPDATE messages SET text = ?, is_edited = 1, updated_at = ? WHERE id = ?').bind(text, new Date().toISOString(), messageId).run();
            broadcastEvent('message:edit', { chatId: msgRow.chat_id, messageId, text, isEdited: true });
            return jsonResponse({ success: true, messageId, text });
          } catch (e: any) {
            return jsonResponse({ error: e?.message || 'Edit failed' }, 500);
          }
        }

        return jsonResponse({ success: true });
      }

      // 11. Delete Message (/api/messages/:id/delete or /api/messages/delete)
      if ((pathname.match(/^\/api\/messages\/[^/]+\/delete$/) || pathname === '/api/messages/delete') && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const body: any = await request.json().catch(() => ({}));
        const messageId = pathname.startsWith('/api/messages/delete') ? body.messageId || body.id : pathname.split('/')[3];
        const { deleteForEveryone } = body;

        if (!messageId) {
          return jsonResponse({ error: 'messageId is required' }, 400);
        }

        if (env.DB) {
          try {
            const msgRow: any = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(messageId).first();
            if (msgRow && deleteForEveryone) {
              await env.DB.prepare('DELETE FROM messages WHERE id = ?').bind(messageId).run();
              broadcastEvent('message:delete', { chatId: msgRow.chat_id, messageId, deleteForEveryone: true });
            }
          } catch (e: any) {
            return jsonResponse({ error: e?.message || 'Delete failed' }, 500);
          }
        }

        return jsonResponse({ success: true, messageId, deleteForEveryone: Boolean(deleteForEveryone) });
      }

      // 12. Emoji Reaction (/api/messages/:id/react or /api/messages/react)
      if ((pathname.match(/^\/api\/messages\/[^/]+\/react$/) || pathname === '/api/messages/react') && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const body: any = await request.json().catch(() => ({}));
        const messageId = pathname.startsWith('/api/messages/react') ? body.messageId || body.id : pathname.split('/')[3];
        const { emoji } = body;

        if (!messageId || !emoji) {
          return jsonResponse({ error: 'messageId and emoji are required' }, 400);
        }

        if (env.DB) {
          try {
            const msgRow: any = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(messageId).first();
            if (!msgRow) return jsonResponse({ error: 'Message not found' }, 404);

            let reactions: ServerReaction[] = msgRow.reactions_json ? JSON.parse(msgRow.reactions_json) : [];
            let rObj = reactions.find((r) => r.emoji === emoji);
            if (rObj) {
              if (rObj.users.includes(decodedUser.id)) {
                rObj.users = rObj.users.filter((u) => u !== decodedUser.id);
              } else {
                rObj.users.push(decodedUser.id);
              }
              rObj.count = rObj.users.length;
            } else {
              rObj = { emoji, count: 1, users: [decodedUser.id] };
              reactions.push(rObj);
            }
            reactions = reactions.filter((r) => r.count > 0);

            await env.DB.prepare('UPDATE messages SET reactions_json = ?, updated_at = ? WHERE id = ?')
              .bind(JSON.stringify(reactions), new Date().toISOString(), messageId).run();

            broadcastEvent('message:react', { chatId: msgRow.chat_id, messageId, reactions });
            return jsonResponse({ success: true, reactions });
          } catch (e: any) {
            return jsonResponse({ error: e?.message || 'Reaction failed' }, 500);
          }
        }

        return jsonResponse({ success: true, reactions: [] });
      }

      // 13. Pin Message
      if ((pathname.match(/^\/api\/chats\/[^/]+\/pin-message$/) || pathname === '/api/chats/pin-message') && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const body: any = await request.json().catch(() => ({}));
        const chatId = pathname.includes('/pin-message') && !pathname.endsWith('/pin-message') ? pathname.split('/')[3] : body.chatId;
        const messageId = body.messageId;

        if (chatId) {
          broadcastEvent('chat:pin_message', { chatId, pinnedMessageId: messageId });
        }

        return jsonResponse({ success: true, pinnedMessageId: messageId });
      }

      // 14. Mark Read
      if (pathname.match(/^\/api\/chats\/[^/]+\/read$/) && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const chatId = pathname.split('/')[3];
        const currentUserId = decodedUser.id;

        let readMessageIds: string[] = [];

        if (env.DB) {
          try {
            const now = new Date().toISOString();

            // Mark all currently unread incoming messages in this chat as read.
            // The composite index on (chat_id, sender_id, status) keeps this
            // targeted to the current conversation and avoids the old LIMIT 50
            // bug where the badge cleared but older unread messages stayed unread.
            const unreadRows: any = await env.DB.prepare(
              `UPDATE messages
               SET status = 'read', updated_at = ?
               WHERE chat_id = ?
                 AND sender_id != ?
                 AND status IN ('sent', 'delivered', 'sending')
               RETURNING id`
            ).bind(now, chatId, currentUserId).all();

            readMessageIds = (unreadRows?.results || [])
              .map((row: any) => row.id)
              .filter(Boolean);
          } catch (e) {
            console.error('Failed to update message read status in D1:', e);
          }
        }

        // SSE gives an immediate receipt when both clients share an instance.
        // Incremental /api/sync also carries the updated status, so the
        // receipt remains reliable across Cloudflare Worker instances.
        try {
          await broadcastEvent('message:read', {
            chatId,
            userId: currentUserId,
            readMessageIds
          });
        } catch (realtimeError) {
          console.error('[Realtime] message:read broadcast failed:', realtimeError);
        }

        return jsonResponse({
          success: true,
          chatId,
          readMessageIds
        });
      }

      // 15. Typing Indicator
      if (pathname.match(/^\/api\/chats\/[^/]+\/typing$/) && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const chatId = pathname.split('/')[3];
        const body: any = await request.json().catch(() => ({}));
        const isTyping = Boolean(body.isTyping);

        let chat: ServerChat | null = null;
        if (env.DB) chat = await getD1ChatById(env.DB, chatId);
        else chat = chatsDb[chatId] || null;

        if (chat && chat.memberIds.includes(decodedUser.id)) {
          if (env.DB) {
            try {
              if (isTyping) {
                await env.DB.prepare(
                  `INSERT INTO typing_status (chat_id, user_id, user_name, expires_at)
                   VALUES (?, ?, ?, ?)
                   ON CONFLICT(chat_id, user_id) DO UPDATE SET
                     user_name = excluded.user_name,
                     expires_at = excluded.expires_at`
                ).bind(chatId, decodedUser.id, decodedUser.name, Date.now() + 5000).run();
              } else {
                await env.DB.prepare(
                  'DELETE FROM typing_status WHERE chat_id = ? AND user_id = ?'
                ).bind(chatId, decodedUser.id).run();
              }
            } catch (e) {
              console.warn('[Typing] Failed to persist typing state:', e);
            }
          }

          // SSE remains the instant path when both clients share a Worker instance.
          broadcastEvent('typing:change', {
            chatId,
            userId: decodedUser.id,
            userName: decodedUser.name,
            isTyping
          }, chat.memberIds);
        }

        return jsonResponse({ success: true });
      }

      // Cross-Worker fallback for typing indicators.
      if (pathname.match(/^\/api\/chats\/[^/]+\/typing$/) && request.method === 'GET') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const chatId = pathname.split('/')[3];

        let chat: ServerChat | null = null;
        if (env.DB) chat = await getD1ChatById(env.DB, chatId);
        else chat = chatsDb[chatId] || null;

        if (!chat || !chat.memberIds.includes(decodedUser.id)) {
          return jsonResponse({ error: 'Forbidden' }, 403);
        }

        if (!env.DB) return jsonResponse({ typing: null });

        try {
          const now = Date.now();
          await env.DB.prepare(
            'DELETE FROM typing_status WHERE chat_id = ? AND expires_at <= ?'
          ).bind(chatId, now).run();

          const row: any = await env.DB.prepare(
            `SELECT user_id, user_name, expires_at
             FROM typing_status
             WHERE chat_id = ? AND user_id != ? AND expires_at > ?
             ORDER BY expires_at DESC LIMIT 1`
          ).bind(chatId, decodedUser.id, now).first();

          return jsonResponse({
            typing: row ? {
              userId: row.user_id,
              userName: row.user_name,
              expiresAt: Number(row.expires_at)
            } : null
          });
        } catch (e) {
          console.warn('[Typing] Failed to read typing state:', e);
          return jsonResponse({ typing: null });
        }
      }

      // 16. Presence Status Update
      if (pathname === '/api/presence' && request.method === 'POST') {
        const body: any = await request.json().catch(() => ({}));
        let userToAuth = decodedUser;
        if (!userToAuth && body.token) {
          userToAuth = await verifyJWT(body.token, jwtSecret);
        }
        if (!userToAuth) return jsonResponse({ error: 'Unauthorized' }, 401);

        const { status } = body;
        const currentUserId = userToAuth.id;
        const newStatus = status === 'offline' ? 'offline' : 'online';
        const lastSeen = new Date().toISOString();

        if (usersDb[currentUserId]) {
          usersDb[currentUserId].status = newStatus;
          usersDb[currentUserId].lastSeen = lastSeen;
        }

        if (env.DB) {
          try {
            await env.DB.prepare(
              'UPDATE users SET status = ?, last_seen = ?, last_active_timestamp = ? WHERE id = ?'
            ).bind(newStatus, lastSeen, Date.now(), currentUserId).run();
          } catch {}
        }

        broadcastEvent('presence:change', { userId: currentUserId, status: newStatus, lastSeen });
        return jsonResponse({ success: true, status: newStatus, lastSeen });
      }

      // 17. Full Sync (now incremental — chats AND messages are only
      // recomputed when something actually changed, not on every poll)
      if (pathname === '/api/sync' && request.method === 'GET') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        const currentUserId = decodedUser.id;
        const since = url.searchParams.get('since') || undefined;

        // Capture the upper bound before reading D1. Anything written after
        // this point is intentionally picked up by the next sync using this
        // timestamp as its cursor.
        const syncCutoff = new Date().toISOString();

        let userChats: any[] = [];
        const userMessagesMap: Record<string, ServerMessage[]> = {};

        if (env.DB) {
          // Ensure indexes once per Worker isolate so incremental sync can seek
          // directly to this user's chat messages instead of scanning the table.
          await ensureD1SyncIndexes(env.DB);
          if (!since) {
            // First sync after login/reload: full snapshot, as before.
            userChats = await getD1ChatsForUser(env.DB, currentUserId);
            for (const c of userChats) {
              const newMsgs = await getD1NewMessagesForChat(env.DB, c.id, since, syncCutoff);
              if (newMsgs.length > 0) {
                userMessagesMap[c.id] = newMsgs;
              }
            }
          } else {
            // Incremental sync: cheaply find which chats the user is in,
            // then only do the expensive per-chat work (members + unread
            // count) for chats that actually have new messages.
            const memberRows: any = await env.DB.prepare(
              'SELECT chat_id FROM chat_members WHERE user_id = ?'
            ).bind(currentUserId).all();
            const chatIds: string[] = (memberRows?.results || []).map((r: any) => r.chat_id);

            const changedChats: any[] = [];
            for (const cId of chatIds) {
              const newMsgs = await getD1NewMessagesForChat(env.DB, cId, since, syncCutoff);
              if (newMsgs.length === 0) continue; // nothing changed — skip entirely

              const chat = await getD1ChatById(env.DB, cId);
              if (!chat) continue;

              const rawMembers = await Promise.all(chat.memberIds.map((mId) => getFullUser(env.DB, mId)));
              const members = rawMembers.filter((m): m is ServerUser => m !== null);

              let displayName = chat.name;
              let displayAvatar = chat.avatar;
              if (!chat.isGroup && !chat.isSecret) {
                const otherUser = members.find((m) => m.id !== currentUserId);
                // Ignore orphaned direct chats after a user is removed from D1.
                if (!otherUser) continue;
                displayName = otherUser.name;
                displayAvatar = otherUser.avatar || generateInitialsAvatarSvg(otherUser.name, otherUser.username);
              } else if (chat.isSecret) {
                const otherUser = members.find((m) => m.id !== currentUserId);
                if (otherUser) {
                  displayName = `🔒 Secret Vault (${otherUser.name})`;
                  displayAvatar = otherUser.avatar;
                }
              }

              let unreadCount = 0;
              try {
                const unreadRow: any = await env.DB.prepare(
                  `SELECT COUNT(*) as cnt FROM messages WHERE chat_id = ? AND sender_id != ? AND status IN ('sent', 'delivered', 'sending')`
                ).bind(cId, currentUserId).first();
                if (unreadRow) unreadCount = Number(unreadRow.cnt || 0);
              } catch {}

              userMessagesMap[cId] = newMsgs;
              changedChats.push({ ...chat, name: displayName, avatar: displayAvatar, members, unreadCount, pinned: false });
            }
            userChats = changedChats; // may be empty — that's expected and cheap
          }
        } else {
          userChats = Object.values(chatsDb).filter((c) => c.memberIds.includes(currentUserId));
          if (!since) {
            for (const c of userChats) {
              userMessagesMap[c.id] = messagesDb[c.id] || [];
            }
          }
        }

        return jsonResponse({
          timestamp: syncCutoff,
          // On incremental syncs, omit `chats` entirely when nothing changed
          // so the frontend doesn't wipe its existing chat list with an
          // empty array (see App.tsx merge logic).
          chats: (since && userChats.length === 0) ? undefined : userChats,
          messagesMap: userMessagesMap,
          isPartial: Boolean(since),
        });
      }

      // 18. Media Upload Stub
      if (pathname === '/api/upload' && request.method === 'POST') {
        if (!decodedUser) return jsonResponse({ error: 'Unauthorized' }, 401);
        return jsonResponse({
          success: true,
          url: `https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?auto=format&fit=crop&w=800&q=80`,
          type: 'image',
        });
      }

      // 19. Realtime SSE Event Stream
      if (pathname === '/api/realtime' || pathname === '/api/realtime/stream') {
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        const encoder = new TextEncoder();

        const currentUserId = decodedUser?.id;
        activeStreams.push({ writer, encoder, userId: currentUserId });

        // Send initial connection event
        writer.write(encoder.encode(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`));

        if (currentUserId) {
          const nowIso = new Date().toISOString();
          if (usersDb[currentUserId]) {
            usersDb[currentUserId].status = 'online';
            usersDb[currentUserId].lastSeen = nowIso;
          }
          if (env.DB) {
            try {
              env.DB.prepare('UPDATE users SET status = ?, last_seen = ?, last_active_timestamp = ? WHERE id = ?')
                .bind('online', nowIso, Date.now(), currentUserId).run();
            } catch {}
          }
          broadcastEvent('presence:change', { userId: currentUserId, status: 'online', lastSeen: nowIso });
        }

        // Without this, no bytes flow on an idle connection and the
        // browser/network treats it as dead within ~30-60s, causing the
        // constant "Realtime Connection Re-establishing..." loop. A small
        // SSE comment every 15s keeps it alive without triggering any
        // client-side event handling (lines starting with ':' are ignored
        // by EventSource per spec).
        const keepAliveLoop = async () => {
          while (true) {
            await new Promise((resolve) => setTimeout(resolve, 15000));
            try {
              await writer.write(encoder.encode(`: keepalive\n\n`));
            } catch {
              break; // client disconnected — stop looping
            }
          }
        };
        ctx.waitUntil(keepAliveLoop());

        return new Response(readable, {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*',
          },
        });
      }

      return jsonResponse({ error: 'Endpoint not found' }, 404);
    }

    // Serve Manifest for PWA Standalone App
    if (pathname === '/manifest.json' || pathname === '/manifest.webmanifest') {
      const manifestJson = JSON.stringify({
        name: 'AARVI',
        short_name: 'AARVI',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'portrait-primary',
        description: 'AARVI Secure Messenger',
        theme_color: '#0f172a',
        background_color: '#020617',
        categories: ['social', 'messaging', 'utilities'],
        icons: [
          {
            src: '/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: '/maskable-icon.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable'
          },
          {
            src: '/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any'
          }
        ]
      }, null, 2);

      return new Response(manifestJson, {
        headers: {
          'Content-Type': 'application/manifest+json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=3600',
        },
      });
    }

    // Serve Service Worker for PWA and Push Notifications
    if (pathname === '/sw.js') {
      const swCode = `// AARVI Production Messenger Service Worker for Push Notifications, PWA Standalone Launch & Offline Caching
const CACHE_NAME = 'aarvi-messenger-v4';

const PRECACHE_ASSETS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/maskable-icon.png'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(PRECACHE_ASSETS).catch((err) => {
        console.warn('[SW] Precache partial error (non-fatal):', err);
      });
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      caches.keys().then((cacheNames) => {
        return Promise.all(
          cacheNames.map((cacheName) => {
            if (cacheName !== CACHE_NAME) {
              console.log('[SW] Purging obsolete cache:', cacheName);
              return caches.delete(cacheName);
            }
          })
        );
      })
    ])
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);

  if (
    request.method !== 'GET' ||
    url.pathname.startsWith('/api') ||
    url.pathname.includes('/api/') ||
    url.protocol === 'ws:' ||
    url.protocol === 'wss:'
  ) {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const copy = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('/', copy));
          }
          return networkResponse;
        })
        .catch(async () => {
          const cache = await caches.open(CACHE_NAME);
          const cachedIndex = await cache.match('/');
          if (cachedIndex) return cachedIndex;
          const cachedReq = await cache.match(request);
          return cachedReq || new Response('AARVI Offline Mode', { status: 503, headers: { 'Content-Type': 'text/html' } });
        })
    );
    return;
  }

  if (
    url.pathname.startsWith('/assets/') ||
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.css') ||
    url.pathname.endsWith('.png') ||
    url.pathname.endsWith('.svg') ||
    url.pathname.endsWith('.json') ||
    url.pathname.endsWith('.webmanifest')
  ) {
    event.respondWith(
      fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
            const responseToCache = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, responseToCache));
          }
          return networkResponse;
        })
        .catch(() => caches.match(request).then((cachedResponse) =>
          cachedResponse || new Response('', { status: 503 })
        ))
    );
    return;
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const chatId = event.notification.data?.chatId;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          try {
            await client.focus();
          } catch {}
          if (chatId) {
            client.postMessage({ type: 'OPEN_CHAT', chatId });
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        const targetUrl = chatId ? '/?chatId=' + encodeURIComponent(chatId) : '/';
        return await self.clients.openWindow(targetUrl);
      }
    })
  );
});

self.addEventListener('push', (event) => {
  if (!event.data) return;
  try {
    const data = event.data.json();
    const title = data.title || 'AARVI Messenger';
    const options = {
      body: data.body || 'New encrypted message received',
      icon: data.icon || '/icon-192.png',
      badge: '/icon-192.png',
      tag: data.tag || (data.chatId ? 'aarvi-chat-' + data.chatId : 'aarvi-msg'),
      data: {
        chatId: data.chatId,
        messageId: data.messageId,
      },
      vibrate: [100, 50, 100],
    };
    event.waitUntil(self.registration.showNotification(title, options));
  } catch (e) {
    console.error('[SW] Push payload parse error:', e);
  }
});`;

      return new Response(swCode, {
        headers: {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Service-Worker-Allowed': '/',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Access-Control-Allow-Origin': '*',
        },
      });
    }

    // Serve Static Frontend Assets in Production Worker
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('AARVI Cloudflare Worker Active', { status: 200 });
  },
};
