// Build marker: latest deployment includes the App.tsx syntax fix and 50-message UI bound.
import React, { useState, useEffect, useRef } from 'react';
import { Chat, Message, User, AppSettings } from './types';
import { LoginScreen } from './components/LoginScreen';
import { SidebarChatList } from './components/SidebarChatList';
import { ChatWindow } from './components/ChatWindow';
import { NewChatModal } from './components/NewChatModal';
import { SecuritySettingsModal } from './components/SecuritySettingsModal';
import { ImageLightboxModal } from './components/ImageLightboxModal';
import { playSoundEffect } from './utils/audioEffects';
import { getDisplayAvatar } from './utils/avatar';
import { Bell, X } from 'lucide-react';

import {
  registerServiceWorker,
  showNativeNotification,
  seedHistoricMessageIds,
  markMessageAsNotified,
  isMessageNotified,
  subscribePushManager
} from './services/notifications';

import {
  apiGetMe,
  apiFetchChats,
  apiFetchMessages,
  apiSendMessage,
  apiEditMessage,
  apiDeleteMessage,
  apiReactToMessage,
  apiPinMessage,
  apiSendPresence,
  apiFetchPresence,
  apiFetchReadReceipts,
  apiGetTyping,
  subscribeRealtimeEvents,
  apiSync,
  apiMarkRead,
  clearAuthToken,
  getAuthToken
} from './services/api';

/**
 * Safely merges incremental server updates with local messages.
 *
 * Important:
 * - Existing confirmed messages are preserved.
 * - Optimistic messages are replaced by their server-confirmed version.
 * - Incremental sync responses cannot wipe old messages.
 */
function mergeServerAndLocalMessages(
  existingMsgs: Message[] = [],
  incomingMsgs: Message[] = [],
  deletedMessageIds?: ReadonlySet<string>
): Message[] {
  const messagesById = new Map<string, Message>();
  const clientIdToMessageId = new Map<string, string>();

  // Preserve existing local messages, except for local deletion tombstones.
  for (const message of existingMsgs) {
    if (deletedMessageIds?.has(message.id)) {
      continue;
    }

    messagesById.set(message.id, message);

    if (message.clientMsgId) {
      clientIdToMessageId.set(message.clientMsgId, message.id);
    }
  }

  // Merge incoming server messages.
  for (const incoming of incomingMsgs) {
    // The server may still return a stale copy during incremental sync.
    // A local tombstone must win so deleted messages cannot come back.
    if (deletedMessageIds?.has(incoming.id)) {
      continue;
    }

    let existing = messagesById.get(incoming.id);

    // Match server message with optimistic/local message.
    if (!existing && incoming.clientMsgId) {
      const localMessageId =
        clientIdToMessageId.get(incoming.clientMsgId);

      if (localMessageId) {
        existing = messagesById.get(localMessageId);

        // Remove optimistic message once server confirmation exists.
        if (localMessageId !== incoming.id) {
          messagesById.delete(localMessageId);
        }
      }
    }

    if (existing) {
      messagesById.set(incoming.id, {
        ...existing,
        ...incoming,

        // Preserve the original local timestamp.
        isoDate: existing.isoDate || incoming.isoDate,
        timestamp: existing.timestamp || incoming.timestamp
      });
    } else {
      messagesById.set(incoming.id, incoming);
    }

    if (incoming.clientMsgId) {
      clientIdToMessageId.set(
        incoming.clientMsgId,
        incoming.id
      );
    }
  }

  // Keep a rolling 50-message window across legacy D1 history and
  // new Firebase messages. Older D1 rows remain stored but leave the UI.
  return Array.from(messagesById.values())
    .sort((a, b) => {
      const aTime = new Date(
        a.isoDate || a.timestamp
      ).getTime();

      const bTime = new Date(
        b.isoDate || b.timestamp
      ).getTime();

      return aTime - bTime;
    })
    .slice(-50);
}

export default function App() {
  const [currentUser, setCurrentUser] =
    useState<User | null>(null);

  const [isLoggedIn, setIsLoggedIn] =
    useState<boolean>(false);

  const [isAuthChecking, setIsAuthChecking] =
    useState<boolean>(true);

  // Message deletion tombstones prevent D1/sync/local-cache snapshots from
  // resurrecting messages after "Delete for me" or "Delete for everyone".
  const deletedMessageIdsRef =
    useRef<Set<string>>(new Set());

  const [chats, setChats] =
    useState<Chat[]>([]);

  const [messagesMap, setMessagesMap] =
    useState<Record<string, Message[]>>(() => {
      try {
        const cached = localStorage.getItem(
          'aarvi_messages_cache'
        );

        if (cached) {
          return JSON.parse(cached);
        }
      } catch {}

      return {};
    });

  const [activeChatId, setActiveChatId] =
    useState<string | null>(null);

  const [showNewChatModal, setShowNewChatModal] =
    useState(false);

  const [showSettingsModal, setShowSettingsModal] =
    useState(false);

  const [lightboxImage, setLightboxImage] =
    useState<string | null>(null);

  const [connectionStatus, setConnectionStatus] =
    useState<'connected' | 'reconnecting' | 'offline'>(
      'offline'
    );

  const [inAppToast, setInAppToast] =
    useState<{
      id: string;
      chatId: string;
      senderName: string;
      text: string;
      avatar?: string;
    } | null>(null);

  /*
   * Sync timestamp starts empty.
   * Backend decides what the first sync should return.
   */
  const lastSyncTimestampRef =
    useRef<string>('');

  const typingTimeoutRefs =
    useRef<Record<string, any>>({});

  const toastTimerRef =
    useRef<any>(null);

  const activeChatIdRef =
    useRef<string | null>(activeChatId);

  const chatsRef =
    useRef<Chat[]>(chats);

  const sessionStartTimeRef =
    useRef<number>(Date.now());

  // Prevents overlapping apiSync() calls when the 5s interval and a
  // focus/visibility-triggered poll fire close together.
  const isSyncingRef =
    useRef<boolean>(false);

  const handleSelectChatRef =
    useRef<(chatId: string) => void>(() => {});

  useEffect(() => {
    activeChatIdRef.current = activeChatId;
  }, [activeChatId]);

  useEffect(() => {
    chatsRef.current = chats;
  }, [chats]);

  /*
   * Cache messages.
   */
  useEffect(() => {
    if (
      messagesMap &&
      Object.keys(messagesMap).length > 0
    ) {
      try {
        localStorage.setItem(
          'aarvi_messages_cache',
          JSON.stringify(messagesMap)
        );
      } catch {}
    }
  }, [messagesMap]);

  /*
   * Register service worker.
   */
  useEffect(() => {
    registerServiceWorker();

    const handleSwMessage = (
      event: MessageEvent
    ) => {
      if (
        event.data &&
        event.data.type === 'OPEN_CHAT' &&
        event.data.chatId
      ) {
        handleSelectChatRef.current(event.data.chatId);
        return;
      }

      // A Web Push event can arrive on a different Worker isolate than the
      // app's SSE stream. Fetch Firebase immediately instead of waiting for
      // the periodic D1 sync fallback.
      if (
        event.data &&
        event.data.type === 'PUSH_MESSAGE_RECEIVED' &&
        event.data.chatId
      ) {
        const chatId = String(event.data.chatId);
        apiFetchMessages(chatId).then((result: any) => {
          if (!result || !Array.isArray(result.messages)) return;
          const incoming = result.messages as Message[];
          if (incoming.length) {
            seedHistoricMessageIds(incoming.map((message) => message.id));
          }
          setMessagesMap((prev) => ({
            ...prev,
            [chatId]: mergeServerAndLocalMessages(
              prev[chatId] || [],
              incoming,
              deletedMessageIdsRef.current
            )
          }));
          const latest = incoming[incoming.length - 1];
          if (latest) {
            setChats((prev) => (prev || []).map((chat) =>
              chat.id === chatId ? { ...chat, lastMessage: latest } : chat
            ));
          }
        }).catch(() => {});
      }
    };

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener(
        'message',
        handleSwMessage
      );
    }

    (window as any).__aarvi_openChat =
      (chatId: string) => {
        if (chatId) {
          handleSelectChatRef.current(chatId);
        }
      };

    try {
      const params = new URLSearchParams(
        window.location.search
      );

      const targetChatId =
        params.get('chatId');

      if (targetChatId) {
        setTimeout(() => {
          handleSelectChatRef.current(
            targetChatId
          );
        }, 100);

        window.history.replaceState(
          {},
          '',
          window.location.pathname
        );
      }
    } catch {}

    return () => {
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener(
          'message',
          handleSwMessage
        );
      }

      delete (window as any).__aarvi_openChat;
    };
  }, []);

  /*
   * Initial authentication.
   */
  useEffect(() => {
    const token = getAuthToken();

    if (!token) {
      setIsAuthChecking(false);
      return;
    }

    apiGetMe()
      .then((res) => {
        if (
          res &&
          res.user &&
          res.user.id
        ) {
          setCurrentUser(res.user);
          setIsLoggedIn(true);
        } else {
          clearAuthToken();
          setCurrentUser(null);
          setIsLoggedIn(false);
        }
      })
      .catch(() => {
        clearAuthToken();
        setCurrentUser(null);
        setIsLoggedIn(false);
      })
      .finally(() => {
        setIsAuthChecking(false);
      });
  }, []);

  /*
   * Initial chats and message history.
   */
  useEffect(() => {
    if (!isLoggedIn || !currentUser) return;

    // Every login/session must start a fresh server sync cursor.
    // Otherwise a second login in the same SPA session could reuse an old
    // incremental cursor and miss the account's existing chat snapshot.
    lastSyncTimestampRef.current = '';

    // Persist the browser's Web Push subscription for this exact user.
    // Passing the real AARVI JWT is important; notifications.ts also has a
    // storage fallback for older builds.
    subscribePushManager(getAuthToken() || undefined).catch(() => {});

    const loadAccountData = async () => {
      // Keep deletions scoped to the logged-in account.
      const deletionStorageKey =
        `aarvi_deleted_message_ids:${currentUser.id}`;

      try {
        const rawDeleted =
          localStorage.getItem(deletionStorageKey);
        const parsedDeleted =
          rawDeleted ? JSON.parse(rawDeleted) : [];
        deletedMessageIdsRef.current =
          new Set(
            Array.isArray(parsedDeleted)
              ? parsedDeleted.filter(
                  (id): id is string =>
                    typeof id === 'string'
                )
              : []
          );
      } catch {
        deletedMessageIdsRef.current = new Set();
      }

      // One full sync is the source of truth for login hydration.
      // /api/chats plus /api/sync plus one /api/messages request per chat
      // duplicated the same D1 reads on every account login.
      let fetchedChats: Chat[] = [];
      let initialSync: any = null;

      try {
        initialSync = await apiSync();
        if (initialSync && Array.isArray(initialSync.chats)) {
          fetchedChats = initialSync.chats as Chat[];
          if (initialSync.timestamp) {
            lastSyncTimestampRef.current = initialSync.timestamp;
          }
        }
      } catch {}

      // Keep the chat list available if the sync request itself fails.
      if (!initialSync || !Array.isArray(initialSync.chats)) {
        try {
          const data = await apiFetchChats();
          if (data && Array.isArray(data.chats)) {
            fetchedChats = data.chats;
          }
        } catch {}
      }

      setChats(fetchedChats);

      // The full sync already includes the latest persisted messages for
      // each chat. Hydrate them directly instead of fetching every chat again.
      const initialMessagesMap = initialSync?.messagesMap;
      if (initialMessagesMap && typeof initialMessagesMap === 'object') {
        for (const [chatId, rawMessages] of Object.entries(initialMessagesMap)) {
          const messages = (rawMessages || []) as Message[];
          seedHistoricMessageIds(messages.map((message) => message.id));
          setMessagesMap((prev) => ({
            ...prev,
            [chatId]: mergeServerAndLocalMessages(
              prev[chatId] || [],
              messages,
              deletedMessageIdsRef.current
            )
          }));
        }
      }
    };

    loadAccountData().catch(() => {});
  }, [
    isLoggedIn,
    currentUser?.id
  ]);

  /*
   * Realtime SSE subscription.
   *
   * IMPORTANT:
   * activeChatId is intentionally NOT a dependency.
   * Switching chats must not reconnect SSE.
   */
  useEffect(() => {
    if (!isLoggedIn || !currentUser) return;

    const unsubscribe =
      subscribeRealtimeEvents(
        (event) => {
          const { type, data } = event;

          if (type === 'message:new') {
            const {
              message,
              chatId
            } = data;

            setMessagesMap((prevMap) => ({
              ...prevMap,
              [chatId]:
                mergeServerAndLocalMessages(
                  prevMap[chatId] || [],
                  [message],
                  deletedMessageIdsRef.current
                )
            }));

            setChats((prevChats) =>
              (prevChats || []).map((chat) => {
                if (chat.id !== chatId) {
                  return chat;
                }

                const isCurrentActive =
                  activeChatIdRef.current ===
                    chatId &&
                  document.visibilityState === 'visible';

                return {
                  ...chat,
                  lastMessage: message,
                  isTyping: false,
                  typingUserName: undefined,

                  unreadCount:
                    isCurrentActive ||
                    message.senderId ===
                      currentUser.id
                      ? (
                          chat.unreadCount ||
                          0
                        )
                      : (
                          chat.unreadCount ||
                          0
                        ) + 1
                };
              })
            );

            /*
             * Notifications.
             */
            if (
              message.senderId !==
                currentUser.id &&
              appSettings.notifications !== false
            ) {
              playSoundEffect('receive');

              if ('vibrate' in navigator) {
                try {
                  navigator.vibrate([
                    120,
                    80,
                    120
                  ]);
                } catch {}
              }

              const currentChatList =
                chatsRef.current || [];

              const targetChat =
                currentChatList.find(
                  (c) =>
                    c.id === chatId
                );

              const otherMember =
                (
                  targetChat?.members ||
                  []
                ).find(
                  (member) =>
                    member.id ===
                    message.senderId
                );

              const senderName =
                message.senderName ||
                otherMember?.name ||
                targetChat?.name ||
                'AARVI User';

              const senderAvatar =
                message.senderAvatar ||
                otherMember?.avatar ||
                targetChat?.avatar;

              const previewText =
                message.text ||
                (
                  message.mediaType
                    ? `[${message.mediaType.toUpperCase()}]`
                    : 'Sent a message'
                );

              const isViewingCurrentChat =
                activeChatIdRef.current ===
                  chatId &&
                document.visibilityState === 'visible';

              if (!isViewingCurrentChat) {
                showNativeNotification(
                  `AARVI: ${senderName}`,
                  {
                    body: previewText,
                    senderName,
                    avatarUrl:
                      senderAvatar,
                    chatId,
                    messageId:
                      message.id
                  }
                );
              } else {
                markMessageAsNotified(
                  message.id
                );
              }

              if (!isViewingCurrentChat) {
                if (
                  toastTimerRef.current
                ) {
                  clearTimeout(
                    toastTimerRef.current
                  );
                }

                setInAppToast({
                  id: message.id,
                  chatId,
                  senderName,
                  text: previewText,
                  avatar:
                    senderAvatar
                });

                toastTimerRef.current =
                  setTimeout(() => {
                    setInAppToast(null);
                  }, 4500);
              }
            }
          }

          else if (
            type === 'message:read'
          ) {
            const {
              chatId,
              readMessageIds
            } = data;

            setMessagesMap(
              (prevMap) => ({
                ...prevMap,

                [chatId]:
                  (
                    prevMap[
                      chatId
                    ] || []
                  ).map((m) =>
                    readMessageIds &&
                    readMessageIds.includes(m.id)
                      ? {
                          ...m,
                          status: 'read'
                        }
                      : m
                  )
              })
            );
          }

          else if (
            type ===
            'message:delivered'
          ) {
            const {
              chatId,
              deliveredMessageIds
            } = data;

            setMessagesMap(
              (prevMap) => ({
                ...prevMap,

                [chatId]:
                  (
                    prevMap[
                      chatId
                    ] || []
                  ).map((m) =>
                    (
                      !deliveredMessageIds ||
                      deliveredMessageIds.includes(
                        m.id
                      )
                    )
                      ? {
                          ...m,
                          status:
                            m.status === 'read'
                              ? 'read'
                              : 'delivered'
                        }
                      : m
                  )
              })
            );
          }

          else if (
            type === 'message:edit'
          ) {
            const {
              chatId,
              messageId,
              text
            } = data;

            setMessagesMap(
              (prevMap) => ({
                ...prevMap,

                [chatId]:
                  (
                    prevMap[
                      chatId
                    ] || []
                  ).map((m) =>
                    m.id === messageId
                      ? {
                          ...m,
                          text,
                          isEdited: true
                        }
                      : m
                  )
              })
            );
          }

          else if (
            type === 'message:delete'
          ) {
            const {
              chatId,
              messageId
            } = data;

            if (messageId) {
              deletedMessageIdsRef.current.add(messageId);

              try {
                localStorage.setItem(
                  `aarvi_deleted_message_ids:${currentUser.id}`,
                  JSON.stringify(
                    Array.from(
                      deletedMessageIdsRef.current
                    )
                  )
                );
              } catch {}
            }

            setMessagesMap(
              (prevMap) => ({
                ...prevMap,

                [chatId]:
                  (
                    prevMap[
                      chatId
                    ] || []
                  ).filter(
                    (m) =>
                      m.id !==
                      messageId
                  )
              })
            );
          }

          else if (
            type === 'message:react'
          ) {
            const {
              chatId,
              messageId,
              reactions
            } = data;

            setMessagesMap(
              (prevMap) => ({
                ...prevMap,

                [chatId]:
                  (
                    prevMap[
                      chatId
                    ] || []
                  ).map((m) =>
                    m.id === messageId
                      ? {
                          ...m,
                          reactions
                        }
                      : m
                  )
              })
            );
          }

          else if (
            type ===
            'chat:pin_message'
          ) {
            const {
              chatId,
              pinnedMessageId
            } = data;

            setChats((prev) =>
              (
                prev || []
              ).map((chat) =>
                chat.id === chatId
                  ? {
                      ...chat,
                      pinnedMessageId
                    }
                  : chat
              )
            );
          }

          /*
           * Typing indicator.
           */
          else if (
            type ===
              'typing:change' ||
            type ===
              'typing:start' ||
            type ===
              'typing:stop'
          ) {
            const {
              chatId,
              userId,
              userName,
              isTyping
            } = data;

            const isTypingActive =
              type === 'typing:stop'
                ? false
                : Boolean(isTyping);

            if (
              userId !==
              currentUser.id
            ) {
              setChats((prev) =>
                (
                  prev || []
                ).map((chat) =>
                  chat.id ===
                  chatId
                    ? {
                        ...chat,
                        isTyping:
                          isTypingActive,
                        typingUserName:
                          isTypingActive
                            ? (
                                userName ||
                                'Someone'
                              )
                            : undefined
                      }
                    : chat
                )
              );

              if (
                typingTimeoutRefs
                  .current[
                    chatId
                  ]
              ) {
                clearTimeout(
                  typingTimeoutRefs
                    .current[
                      chatId
                    ]
                );
              }

              if (
                isTypingActive
              ) {
                typingTimeoutRefs
                  .current[
                    chatId
                  ] =
                  setTimeout(
                    () => {
                      setChats(
                        (prev) =>
                          (
                            prev ||
                            []
                          ).map(
                            (
                              chat
                            ) =>
                              chat.id ===
                                chatId &&
                              chat.isTyping
                                ? {
                                    ...chat,
                                    isTyping: false,
                                    typingUserName:
                                      undefined
                                  }
                                : chat
                          )
                      );
                    },
                    4000
                  );
              }
            }
          }

          /*
           * New chat.
           */
          else if (
            type === 'chat:new'
          ) {
            const { chat } = data;

            setChats((prev) => {
              if (
                (
                  prev || []
                ).some(
                  (c) =>
                    c.id ===
                    chat.id
                )
              ) {
                return prev;
              }

              return [
                chat,
                ...(prev || [])
              ];
            });
          }

          /*
           * Online/offline/last seen presence.
           *
           * This remains enabled.
           */
          else if (
            type ===
              'presence:change' ||
            type ===
              'presence:update'
          ) {
            const {
              userId,
              status,
              lastSeen
            } = data;

            setChats((prev) =>
              (
                prev || []
              ).map((chat) => {
                const isMember =
                  (
                    chat.memberIds ||
                    []
                  ).includes(
                    userId
                  ) ||
                  (
                    chat.members ||
                    []
                  ).some(
                    (member) =>
                      member.id ===
                      userId
                  );

                if (!isMember) {
                  return chat;
                }

                const newMembers =
                  (
                    chat.members ||
                    []
                  ).map(
                    (member) =>
                      member.id ===
                      userId
                        ? {
                            ...member,
                            status,
                            lastSeen
                          }
                        : member
                  );

                return {
                  ...chat,
                  members:
                    newMembers
                };
              })
            );
          }
        },

        /*
         * Connection status callback.
         */
        (status) => {
          setConnectionStatus(
            status
          );

          if (
            status ===
            'connected'
          ) {
            apiSendPresence(
              'online'
            ).catch(() => {});

            // Note: we deliberately do NOT trigger apiSync() here
            // anymore. When the realtime connection is unstable and
            // reconnects frequently, this handler used to fire just as
            // often — grabbing the same lock the reliable 15s background
            // poll uses, and never releasing it long enough for that
            // poll to run. The 5s interval below is now the sole,
            // uncontended path for catching up on messages/chats/
            // read-receipts, so it can never be starved like this again.
          }
        }
      );

    return () => {
      unsubscribe();
    };

  }, [
    isLoggedIn,
    currentUser?.id
  ]);

  /*
   * Background fallback sync.
   *
   * SSE is the instant path; this 6-second poll is only the cross-instance
   * fallback for messages and read receipts. Keep it moderate to limit D1 reads.
   */
  useEffect(() => {
    if (!isLoggedIn || !currentUser) {
      return;
    }

    const pollSync =
      async () => {
        // Background tabs do not need foreground sync traffic; visibility/focus
        // handlers trigger an immediate catch-up when the app becomes active.
        if (document.visibilityState !== 'visible') {
          return;
        }
        if (isSyncingRef.current) {
          return;
        }
        isSyncingRef.current = true;

        // Same safety net as the reconnect sync: if this request
        // hangs, don't let it block the interval forever.
        const syncSafetyTimer =
          setTimeout(() => {
            isSyncingRef.current = false;
          }, 15000);

        try {
          const syncRes =
            await apiSync(
              lastSyncTimestampRef.current
            );

          if (!syncRes) {
            return;
          }

          if (
            syncRes.chats
          ) {
            setChats(
              (
                prevChats
              ) => {
                const typingMap =
                  new Map(
                    (
                      prevChats ||
                      []
                    ).map(
                      (
                        chat
                      ) => [
                        chat.id,
                        chat.isTyping
                      ]
                    )
                  );

                const updated =
                  syncRes.chats.map(
                    (
                      chat: Chat
                    ) => ({
                      ...chat,
                      isTyping:
                        typingMap.get(
                          chat.id
                        ) ||
                        false
                    })
                  );

                // Partial sync: server only sent chats that actually
                // changed — merge into existing list.
                if (syncRes.isPartial) {
                  const updatedMap = new Map(
                    updated.map((c: Chat) => [c.id, c])
                  );
                  return (prevChats || []).map(
                    (c) => updatedMap.get(c.id) || c
                  );
                }

                // A transient/failed full sync must NEVER erase a known
                // chat list. D1 is persistent; an empty response here is
                // not proof that the account has no chats.
                if (updated.length === 0 && (prevChats || []).length > 0) {
                  return prevChats || [];
                }

                return updated;
              }
            );
          }

          if (
            syncRes.messagesMap
          ) {
            for (
              const [
                cId,
                msgs
              ] of Object.entries(
                syncRes.messagesMap
              )
            ) {
              const incomingMsgs =
                msgs as Message[];

              for (
                const msg of
                  incomingMsgs
              ) {
                if (
                  msg.senderId !==
                    currentUser.id &&
                  !isMessageNotified(
                    msg.id
                  )
                ) {
                  const msgTime =
                    new Date(
                      msg.isoDate ||
                      msg.timestamp
                    ).getTime();

                  if (
                    msgTime >=
                    sessionStartTimeRef.current -
                      10000
                  ) {
                    const isViewingCurrentChat =
                      activeChatIdRef.current ===
                        cId &&
                      document.visibilityState === 'visible';

                    if (
                      !isViewingCurrentChat &&
                      appSettings.notifications !==
                        false
                    ) {
                      const targetChat =
                        (
                          chatsRef.current ||
                          []
                        ).find(
                          (
                            chat
                          ) =>
                            chat.id ===
                            cId
                        );

                      const otherMember =
                        (
                          targetChat?.members ||
                          []
                        ).find(
                          (
                            member
                          ) =>
                            member.id ===
                            msg.senderId
                        );

                      const senderName =
                        msg.senderName ||
                        otherMember?.name ||
                        targetChat?.name ||
                        'AARVI User';

                      const senderAvatar =
                        msg.senderAvatar ||
                        otherMember?.avatar ||
                        targetChat?.avatar;

                      const previewText =
                        msg.text ||
                        (
                          msg.mediaType
                            ? `[${msg.mediaType.toUpperCase()}]`
                            : 'Sent a message'
                        );

                      showNativeNotification(
                        `AARVI: ${senderName}`,
                        {
                          body:
                            previewText,
                          senderName,
                          avatarUrl:
                            senderAvatar,
                          chatId:
                            cId,
                          messageId:
                            msg.id
                        }
                      );
                    }
                  }
                }
              }
            }

            setMessagesMap(
              (
                prevMap
              ) => {
                const nextMap = {
                  ...prevMap
                };

                let updated =
                  false;

                for (
                  const [
                    cId,
                    msgs
                  ] of Object.entries(
                    syncRes.messagesMap
                  )
                ) {
                  const merged =
                    mergeServerAndLocalMessages(
                      prevMap[cId] ||
                        [],
                      msgs as Message[],
                      deletedMessageIdsRef.current
                    );

                  nextMap[cId] =
                    merged;

                  updated = true;
                }

                return updated
                  ? nextMap
                  : prevMap;
              }
            );
          }

          if (
            syncRes.timestamp
          ) {
            lastSyncTimestampRef.current =
              syncRes.timestamp;
          }

        } catch {
        } finally {
          clearTimeout(syncSafetyTimer);
          isSyncingRef.current = false;
        }
      };

    /*
     * Initial recovery sync.
     */
    pollSync();

    /*
     * Polling is now the fallback realtime mechanism (15s), since SSE
     * broadcast via in-memory activeStreams only works when sender and
     * recipient happen to land on the same Worker instance — which
     * Cloudflare does not guarantee. Incremental /api/sync makes this
     * cheap even at this frequency (usually 0 new rows per call).
     */
    const syncInterval =
      setInterval(
        pollSync,
        30000
      );

    const handleVisibilityChange =
      () => {
        if (
          document.visibilityState ===
          'visible'
        ) {
          pollSync();
        }
      };

    document.addEventListener(
      'visibilitychange',
      handleVisibilityChange
    );

    window.addEventListener(
      'focus',
      handleVisibilityChange
    );

    return () => {
      clearInterval(
        syncInterval
      );

      document.removeEventListener(
        'visibilitychange',
        handleVisibilityChange
      );

      window.removeEventListener(
        'focus',
        handleVisibilityChange
      );
    };
  }, [
    isLoggedIn,
    currentUser?.id
  ]);

  /*
   * Typing fallback for Cloudflare Worker instances.
   * SSE is still the instant path; this short poll reads durable D1 state
   * when sender and recipient land on different Worker instances.
   */
  useEffect(() => {
    if (!isLoggedIn || !currentUser || !activeChatId) return;

    let stopped = false;
    const pollTyping = async () => {
      if (document.visibilityState !== 'visible' || !document.visibilityState === 'visible') return;
      const result = await apiGetTyping(activeChatId);
      if (stopped) return;

      const typing = result?.typing;
      setChats((prev) => (prev || []).map((chat) =>
        chat.id === activeChatId
          ? {
              ...chat,
              isTyping: Boolean(typing),
              typingUserName: typing?.userName || undefined,
            }
          : chat
      ));
    };

    pollTyping();
    // Typing is transient; reduce DB fallback reads and rely on SSE for instant updates.
    // Typing is transient; poll D1 fallback less often to reduce read queries.
    const timer = setInterval(pollTyping, 60000);

    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [isLoggedIn, currentUser?.id, activeChatId]);

  // Cross-instance presence refresh: SSE alone is isolate-local on Workers.
  useEffect(() => {
    if (!isLoggedIn || !currentUser) return;
    let stopped = false;
    const refreshPresence = async () => {
      if (document.visibilityState !== 'visible') return;
      const ids = Array.from(new Set((chats || []).flatMap((chat: any) => [
        ...(chat.memberIds || []),
        ...((chat.members || []).map((member: any) => member.id)),
      ]).filter((id: string) => id && id !== currentUser.id)));
      if (!ids.length) return;
      const result = await apiFetchPresence(ids);
      if (stopped || !Array.isArray(result?.presence)) return;
      const byId = new Map(result.presence.map((item: any) => [item.userId, item]));
      setChats((prev) => (prev || []).map((chat: any) => ({
        ...chat,
        members: (chat.members || []).map((member: any) => {
          const fresh: any = byId.get(member.id);
          return fresh ? { ...member, status: fresh.status, lastSeen: fresh.lastSeen || member.lastSeen } : member;
        }),
      })));
    };
    refreshPresence();
    const timer = setInterval(refreshPresence, 12000);
    const onVisible = () => { if (document.visibilityState === 'visible') refreshPresence(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { stopped = true; clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [isLoggedIn, currentUser?.id, chats.length]);

  // Cross-instance read receipts: poll only the currently open chat, never D1 message rows.
  useEffect(() => {
    if (!isLoggedIn || !currentUser || !activeChatId) return;
    let stopped = false;
    const refreshReceipts = async () => {
      if (document.visibilityState !== 'visible') return;
      const result = await apiFetchReadReceipts(activeChatId);
      if (stopped || !Array.isArray(result?.receipts) || !result.receipts.length) return;
      const statusById = new Map(result.receipts.map((item: any) => [item.messageId, item.status]));
      setMessagesMap((prev) => ({
        ...prev,
        [activeChatId]: (prev[activeChatId] || []).map((message) => {
          const status = statusById.get(message.id);
          return status && status !== message.status ? { ...message, status } : message;
        }),
      }));
    };
    refreshReceipts();
    const timer = setInterval(refreshReceipts, 5000);
    return () => { stopped = true; clearInterval(timer); };
  }, [isLoggedIn, currentUser?.id, activeChatId]);

  /*
   * Presence heartbeat.
   *
   * Online/offline system remains active.
   */
  useEffect(() => {
    if (!isLoggedIn || !currentUser) {
      return;
    }

    apiSendPresence(
      'online'
    ).catch(() => {});

    const interval =
      setInterval(
        () => {
          apiSendPresence(
            'online'
          ).catch(() => {});
        },
        45000
      );

    const handleBeforeUnload =
      () => {
        try {
          const blob =
            new Blob(
              [
                JSON.stringify({
                  status:
                    'offline'
                })
              ],
              {
                type:
                  'application/json'
              }
            );

          navigator.sendBeacon(
            '/api/presence',
            blob
          );
        } catch {}
      };

    window.addEventListener(
      'beforeunload',
      handleBeforeUnload
    );

    window.addEventListener(
      'pagehide',
      handleBeforeUnload
    );

    return () => {
      clearInterval(
        interval
      );

      window.removeEventListener(
        'beforeunload',
        handleBeforeUnload
      );

      window.removeEventListener(
        'pagehide',
        handleBeforeUnload
      );
    };

  }, [
    isLoggedIn,
    currentUser?.id
  ]);

  /*
   * App settings.
   */
  const [
    appSettings,
    setAppSettings
  ] = useState<AppSettings>(
    () => {
      try {
        const saved =
          localStorage.getItem(
            'aarvi_app_settings'
          );

        if (saved) {
          return JSON.parse(
            saved
          );
        }
      } catch {}

      return {
        theme:
          'dark',
        wallpaper:
          'default',
        fontSize:
          'medium',
        notifications:
          true
      };
    }
  );

  const handleUpdateSettings =
    (
      newSet:
        Partial<AppSettings>
    ) => {
      setAppSettings(
        (prev) => {
          const updated = {
            ...prev,
            ...newSet
          };

          localStorage.setItem(
            'aarvi_app_settings',
            JSON.stringify(
              updated
            )
          );

          return updated;
        }
      );
    };

  /*
   * Chat selection.
   */
  const handleSelectChat =
    (
      chatId: string
    ) => {
      setActiveChatId(
        chatId
      );

      if (
        window.history.state
          ?.chatId !==
        chatId
      ) {
        window.history.pushState(
          {
            chatOpen:
              true,
            chatId
          },
          ''
        );
      }

      setChats((prev) =>
        (
          prev || []
        ).map((chat) =>
          chat.id === chatId
            ? {
                ...chat,
                unreadCount:
                  0
              }
            : chat
        )
      );

      // Mark incoming messages read immediately when the user opens the chat.
      // This clears the badge and emits read receipts without waiting for a timer.
      apiMarkRead(chatId).then((success) => {
        if (!success) return;
        setMessagesMap((prev) => ({
          ...prev,
          [chatId]: (prev[chatId] || []).map((message) =>
            message.senderId !== currentUser?.id &&
            message.status !== 'read'
              ? { ...message, status: 'read' }
              : message
          )
        }));
        setChats((prev) =>
          (prev || []).map((chat) =>
            chat.id === chatId ? { ...chat, unreadCount: 0 } : chat
          )
        );
      }).catch(() => {});

      apiFetchMessages(
        chatId
      )
        .then(
          (
            mRes
          ) => {
            if (
              mRes &&
              mRes.messages
            ) {
              setMessagesMap(
                (prev) => ({
                  ...prev,
                  [chatId]:
                    mergeServerAndLocalMessages(
                      prev[
                        chatId
                      ] || [],
                      mRes.messages,
                      deletedMessageIdsRef.current
                    )
                })
              );

              // Also refresh the home-list preview for this chat —
              // opening a chat used to update messagesMap only, so
              // going back to the list could still show a stale
              // lastMessage until the next background poll caught up.
              const freshLast =
                mRes.messages[
                  mRes.messages.length - 1
                ];

              if (freshLast) {
                setChats((prev) =>
                  (prev || []).map((chat) =>
                    chat.id === chatId
                      ? {
                          ...chat,
                          lastMessage: freshLast
                        }
                      : chat
                  )
                );
              }
            }
          }
        )
        .catch(() => {});
    };

  useEffect(() => {
    handleSelectChatRef.current =
      handleSelectChat;
  });

  useEffect(() => {
    const handlePopState =
      () => {
        if (
          activeChatId
        ) {
          setActiveChatId(
            null
          );
        }
      };

    window.addEventListener(
      'popstate',
      handlePopState
    );

    return () => {
      window.removeEventListener(
        'popstate',
        handlePopState
      );
    };
  }, [
    activeChatId
  ]);

  /*
   * Send message.
   */
  const handleSendMessage =
    async (
      text: string,
      mediaType?:
        | 'image'
        | 'voice'
        | 'file'
        | 'location',
      mediaUrl?: string,
      replyTo?: {
        id: string;
        text: string;
      }
    ) => {
      if (
        !activeChatId ||
        !currentUser
      ) {
        return;
      }

      const targetChatId =
        activeChatId;

      const clientMsgId =
        `cmsg-${Date.now()}-${Math.random()
          .toString(36)
          .substring(2, 8)}`;

      const nowIso =
        new Date()
          .toISOString();

      const optimisticMsg:
        Message = {
          id:
            clientMsgId,
          clientMsgId,
          chatId:
            targetChatId,
          senderId:
            currentUser.id,
          senderName:
            currentUser.name,
          text,
          timestamp:
            nowIso,
          isoDate:
            nowIso,
          status:
            'sending',
          mediaType,
          mediaUrl,
          replyToText:
            replyTo?.text,
          isEncrypted:
            true
        };

      setMessagesMap(
        (prevMap) => ({
          ...prevMap,
          [targetChatId]:
            mergeServerAndLocalMessages(
              prevMap[
                targetChatId
              ] || [],
              [
                optimisticMsg
              ],
              deletedMessageIdsRef.current
            )
        })
      );

      setChats((prev) =>
        (
          prev || []
        ).map((chat) =>
          chat.id ===
          targetChatId
            ? {
                ...chat,
                lastMessage:
                  optimisticMsg
              }
            : chat
        )
      );

      try {
        const ackRes =
          await apiSendMessage(
            targetChatId,
            text,
            mediaType,
            mediaUrl,
            replyTo?.id,
            replyTo?.text,
            clientMsgId
          );

        if (
          ackRes &&
          ackRes.message
        ) {
          const confirmedMsg =
            ackRes.message;

          setMessagesMap(
            (prevMap) => ({
              ...prevMap,
              [targetChatId]:
                mergeServerAndLocalMessages(
                  prevMap[
                    targetChatId
                  ] || [],
                  [
                    confirmedMsg
                  ],
                  deletedMessageIdsRef.current
                )
            })
          );

          setChats((prev) =>
            (
              prev || []
            ).map((chat) =>
              chat.id ===
              targetChatId
                ? {
                    ...chat,
                    lastMessage:
                      confirmedMsg
                  }
                : chat
            )
          );
        }

      } catch (err) {
        console.error(
          'Failed to deliver message:',
          err
        );
      }
    };

  /*
   * Message edit.
   */
  const handleEditMessage =
    async (
      messageId: string,
      text: string
    ) => {
      if (
        !activeChatId
      ) return;

      setMessagesMap(
        (prev) => ({
          ...prev,
          [activeChatId]:
            (
              prev[
                activeChatId
              ] || []
            ).map((m) =>
              m.id ===
              messageId
                ? {
                    ...m,
                    text,
                    isEdited:
                      true
                  }
                : m
            )
        })
      );

      try {
        await apiEditMessage(
          messageId,
          text
        );
      } catch (
        err
      ) {
        console.error(
          'Edit message failed:',
          err
        );
      }
    };

  /*
   * Delete message.
   */
  const handleDeleteMessage =
    async (
      messageId: string,
      deleteForEveryone: boolean
    ) => {
      const targetChatId = activeChatId;
      if (!targetChatId || !messageId || !currentUser) return;

      const deletionStorageKey =
        `aarvi_deleted_message_ids:${currentUser.id}`;

      // Add a tombstone before the request so a concurrent sync cannot
      // reinsert the message while deletion is in flight.
      deletedMessageIdsRef.current.add(messageId);
      try {
        localStorage.setItem(
          deletionStorageKey,
          JSON.stringify(
            Array.from(deletedMessageIdsRef.current)
          )
        );
      } catch {}

      // Optimistically remove it from the visible chat.
      setMessagesMap(
        (prev) => ({
          ...prev,
          [targetChatId]:
            (
              prev[targetChatId] || []
            ).filter(
              (m) =>
                m.id !== messageId
            )
        })
      );

      try {
        await apiDeleteMessage(
          messageId,
          deleteForEveryone
        );
      } catch (err) {
        // API failure: remove the tombstone and restore from the server.
        deletedMessageIdsRef.current.delete(messageId);
        try {
          localStorage.setItem(
            deletionStorageKey,
            JSON.stringify(
              Array.from(deletedMessageIdsRef.current)
            )
          );
        } catch {}

        console.error(
          'Delete message failed:',
          err
        );

        try {
          const restored = await apiFetchMessages(targetChatId);
          if (restored?.messages) {
            setMessagesMap((prev) => ({
              ...prev,
              [targetChatId]:
                mergeServerAndLocalMessages(
                  prev[targetChatId] || [],
                  restored.messages,
                  deletedMessageIdsRef.current
                )
            }));
          }
        } catch {}
      }
    };

  /*
   * React to message.
   */
  const handleReactMessage =
    async (
      messageId: string,
      emoji: string
    ) => {
      if (
        !activeChatId ||
        !currentUser
      ) {
        return;
      }

      setMessagesMap(
        (prev) => {
          const msgs =
            prev[
              activeChatId
            ] || [];

          return {
            ...prev,
            [activeChatId]:
              msgs.map(
                (message) => {
                  if (
                    message.id !==
                    messageId
                  ) {
                    return message;
                  }

                  const reactions =
                    message.reactions ||
                    [];

                  const existing =
                    reactions.find(
                      (r) =>
                        r.emoji ===
                        emoji
                    );

                  let updatedReactions;

                  if (
                    existing
                  ) {
                    const hasUser =
                      existing.users.includes(
                        currentUser.id
                      );

                    if (
                      hasUser
                    ) {
                      const newUsers =
                        existing.users.filter(
                          (userId) =>
                            userId !==
                            currentUser.id
                        );

                      updatedReactions =
                        reactions
                          .map(
                            (
                              reaction
                            ) =>
                              reaction.emoji ===
                              emoji
                                ? {
                                    ...reaction,
                                    count:
                                      newUsers.length,
                                    users:
                                      newUsers
                                  }
                                : reaction
                          )
                          .filter(
                            (
                              reaction
                            ) =>
                              reaction.count >
                              0
                          );
                    } else {
                      const newUsers =
                        [
                          ...existing.users,
                          currentUser.id
                        ];

                      updatedReactions =
                        reactions.map(
                          (
                            reaction
                          ) =>
                            reaction.emoji ===
                            emoji
                              ? {
                                  ...reaction,
                                  count:
                                    newUsers.length,
                                  users:
                                    newUsers
                                }
                              : reaction
                        );
                    }
                  } else {
                    updatedReactions =
                      [
                        ...reactions,
                        {
                          emoji,
                          count:
                            1,
                          users:
                            [
                              currentUser.id
                            ]
                        }
                      ];
                  }

                  return {
                    ...message,
                    reactions:
                      updatedReactions
                  };
                }
              )
          };
        }
      );

      try {
        await apiReactToMessage(
          messageId,
          emoji
        );
      } catch (
        err
      ) {
        console.error(
          'React message failed:',
          err
        );
      }
    };

  /*
   * Pin message.
   */
  const handlePinMessage =
    async (
      chatId: string,
      messageId:
        | string
        | null
    ) => {
      setChats((prev) =>
        (
          prev || []
        ).map((chat) =>
          chat.id === chatId
            ? {
                ...chat,
                pinnedMessageId:
                  messageId ||
                  undefined
              }
            : chat
        )
      );

      try {
        await apiPinMessage(
          chatId,
          messageId
        );
      } catch (
        err
      ) {
        console.error(
          'Pin message failed:',
          err
        );
      }
    };

  /*
   * Forward message.
   */
  const handleForwardMessage =
    async (
      targetChatId: string,
      message: Message
    ) => {
      const text =
        `[Forwarded from ${message.senderName}]: ${message.text}`;

      const fwdIso =
        new Date()
          .toISOString();

      await apiSendMessage(
        targetChatId,
        text,
        message.mediaType,
        message.mediaUrl
      );

      setMessagesMap(
        (prev) => {
          const targetMsgs =
            prev[
              targetChatId
            ] || [];

          const fwdMsg:
            Message = {
              id:
                `fwd-${Date.now()}`,
              chatId:
                targetChatId,
              senderId:
                currentUser!.id,
              senderName:
                currentUser!.name,
              text,
              timestamp:
                fwdIso,
              isoDate:
                fwdIso,
              status:
                'sent',
              mediaType:
                message.mediaType,
              mediaUrl:
                message.mediaUrl,
              isEncrypted:
                true
            };

          return {
            ...prev,
            [targetChatId]:
              [
                ...targetMsgs,
                fwdMsg
              ]
          };
        }
      );
    };

  /*
   * New chat.
   */
  const handleChatCreated =
    (
      newChat: Chat
    ) => {
      setChats((prev) => {
        if (
          (
            prev || []
          ).some(
            (chat) =>
              chat.id ===
              newChat.id
          )
        ) {
          return prev;
        }

        return [
          newChat,
          ...(prev || [])
        ];
      });

      setActiveChatId(
        newChat.id
      );
    };

  const handleSetSelfDestructTimer =
    (
      chatId: string,
      seconds: number
    ) => {
      setChats((prev) =>
        (
          prev || []
        ).map((chat) =>
          chat.id === chatId
            ? {
                ...chat,
                selfDestructTimer:
                  seconds
              }
            : chat
        )
      );
    };

  /*
   * Logout.
   */
  const handleLogout =
    () => {
      // Reset the incremental sync cursor so the next login always restores
      // the complete account/chat snapshot from D1.
      lastSyncTimestampRef.current = '';

      clearAuthToken();

      try {
        localStorage.removeItem(
          'aarvi_messages_cache'
        );
      } catch {}

      setIsLoggedIn(
        false
      );

      setCurrentUser(
        null
      );

      setChats([]);

      setMessagesMap({});

      setActiveChatId(
        null
      );
    };

  const unreadTotal =
    (chats || []).reduce(
      (
        total,
        chat
      ) =>
        total +
        (
          chat?.unreadCount ||
          0
        ),
      0
    );

  const activeChat =
    (
      chats || []
    ).find(
      (chat) =>
        chat.id ===
        activeChatId
    ) || null;

  // Only pass the newest 100 messages into the active chat UI.
  // Full history remains in messagesMap/cache, but old messages never reach ChatWindow.
  const activeMessages =
    activeChatId &&
    Array.isArray(messagesMap[activeChatId])
      ? messagesMap[activeChatId].slice(-100)
      : [];

  if (
    isAuthChecking
  ) {
    return (
      <div className="h-screen w-screen bg-slate-950 flex flex-col items-center justify-center text-emerald-400 font-sans space-y-3">
        <div className="w-12 h-12 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center animate-pulse">
          🔒
        </div>

        <p className="text-xs font-bold tracking-wider uppercase text-slate-300">
          Initializing AARVI Production Messenger Engine...
        </p>
      </div>
    );
  }

  if (
    !isLoggedIn ||
    !currentUser
  ) {
    return (
      <LoginScreen
        onLoginSuccess={
          (user) => {
            setCurrentUser(
              user
            );

            setIsLoggedIn(
              true
            );
          }
        }
      />
    );
  }

  return (
    <div className="h-[100dvh] w-full max-w-full overflow-hidden bg-slate-950 flex flex-col font-sans antialiased selection:bg-emerald-500 selection:text-slate-950">

      {connectionStatus !==
        'connected' && (
        <div className="bg-amber-950/80 border-b border-amber-900 text-amber-200 text-[11px] font-medium px-4 py-1 text-center flex items-center justify-center gap-2 z-50">
          <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping" />

          <span>
            Realtime Connection Re-establishing...
          </span>
        </div>
      )}

      {inAppToast && (
        <div
          onClick={() => {
            handleSelectChat(
              inAppToast.chatId
            );

            setInAppToast(
              null
            );
          }}
          className="fixed top-4 right-4 z-[100] bg-slate-900/95 border border-emerald-500/50 text-white rounded-2xl p-3.5 shadow-2xl flex items-center space-x-3.5 max-w-sm w-[92vw] sm:w-auto cursor-pointer animate-in fade-in slide-in-from-top-4 duration-300 hover:border-emerald-400 transition-all backdrop-blur-md"
        >
          <div className="relative flex-shrink-0">
            <img
              src={getDisplayAvatar(
                inAppToast.senderName,
                inAppToast.avatar,
                inAppToast.chatId
              )}
              alt={
                inAppToast.senderName
              }
              className="w-11 h-11 rounded-full object-cover border border-emerald-500/40 bg-slate-800"
            />

            <span className="absolute -top-1 -right-1 bg-emerald-500 text-slate-950 p-1 rounded-full shadow-md">
              <Bell className="w-3 h-3" />
            </span>
          </div>

          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between gap-2">
              <h5 className="text-xs font-bold text-emerald-400 truncate">
                {
                  inAppToast.senderName
                }
              </h5>

              <span className="text-[10px] text-slate-400 font-mono flex-shrink-0">
                New Message
              </span>
            </div>

            <p className="text-xs text-slate-200 truncate mt-0.5">
              {
                inAppToast.text
              }
            </p>
          </div>

          <button
            onClick={(e) => {
              e.stopPropagation();

              setInAppToast(
                null
              );
            }}
            className="p-1 text-slate-400 hover:text-white rounded-lg flex-shrink-0 hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <div className="flex-1 flex overflow-hidden relative">

        <div
          className={`w-full md:w-80 lg:w-96 flex-shrink-0 h-full ${
            activeChatId
              ? 'hidden md:flex'
              : 'flex'
          }`}
        >
          <SidebarChatList
            chats={chats}
            activeChatId={
              activeChatId
            }
            onSelectChat={
              handleSelectChat
            }
            currentUser={
              currentUser
            }
            onOpenNewChatModal={() =>
              setShowNewChatModal(
                true
              )
            }
            onOpenSettingsModal={() =>
              setShowSettingsModal(
                true
              )
            }
            onLockApp={
              handleLogout
            }
            unreadTotal={
              unreadTotal
            }
          />
        </div>

        <div
          className={`flex-1 min-w-0 h-full flex flex-col ${
            !activeChatId
              ? 'hidden md:flex'
              : 'flex'
          }`}
        >
          {activeChat ? (
            <ChatWindow
              chat={
                activeChat
              }
              messages={
                activeMessages
              }
              onSendMessage={
                handleSendMessage
              }
              currentUser={
                currentUser
              }
              onOpenImagePreview={
                (url) =>
                  setLightboxImage(
                    url
                  )
              }
              onSetSelfDestructTimer={
                handleSetSelfDestructTimer
              }
              onBackToChatList={() =>
                setActiveChatId(
                  null
                )
              }
              onEditMessage={
                handleEditMessage
              }
              onDeleteMessage={
                handleDeleteMessage
              }
              onReactMessage={
                handleReactMessage
              }
              onPinMessage={
                handlePinMessage
              }
              allChats={
                chats
              }
              onForwardMessage={
                handleForwardMessage
              }
              onReadMarked={(chatId) => {
                setChats((prev) =>
                  prev.map((item) =>
                    item.id === chatId
                      ? { ...item, unreadCount: 0 }
                      : item
                  )
                );
              }}
            />
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center bg-slate-950 p-6 text-center text-slate-500 space-y-3">
              <div className="w-16 h-16 rounded-3xl bg-slate-900 border border-slate-800 flex items-center justify-center text-emerald-400">
                🔒
              </div>

              <h3 className="text-lg font-bold text-white">
                AARVI Production Messenger
              </h3>

              <p className="text-xs max-w-sm">
                Select a conversation or click{' '}
                <span className="text-emerald-400 font-bold">
                  +
                </span>{' '}
                to start an end-to-end encrypted chat with any registered user.
              </p>
            </div>
          )}
        </div>
      </div>

      <NewChatModal
        isOpen={
          showNewChatModal
        }
        onClose={() =>
          setShowNewChatModal(
            false
          )
        }
        onChatCreated={
          handleChatCreated
        }
        currentUserId={
          currentUser.id
        }
      />

      <SecuritySettingsModal
        isOpen={
          showSettingsModal
        }
        onClose={() =>
          setShowSettingsModal(
            false
          )
        }
        currentUser={
          currentUser
        }
        onClearStorage={
          handleLogout
        }
        onLogout={
          handleLogout
        }
        settings={
          appSettings
        }
        onUpdateSettings={
          handleUpdateSettings
        }
      />

      <ImageLightboxModal
        imageUrl={
          lightboxImage
        }
        onClose={() =>
          setLightboxImage(
            null
          )
        }
      />
    </div>
  );
}
