# Message history lives on the device, the server only relays

Status: Accepted (26 Nov 2026). Steps 1 and 2 implemented (v0.1.7); Step 3 (7-day server deletion) waits until active users have updated. The `tech.md` steering line on databases has been amended, and `rusqlite` with `bundled-sqlcipher-vendored-openssl` is approved for `src-tauri`.

Today every Encrypted Message stays in `public.messages` forever once delivered, and each chat window reads its history from there. We propose the WhatsApp model instead. Each computer keeps its own encrypted history in a local SQLite database, and the server holds a message only until it has been delivered, then deletes it.

The main reason is that server-side history buys users almost nothing today. ADR 0010 gives each account one key, and a new device or reinstall makes a fresh key. Old Encrypted Messages on the server can therefore only be opened on the computer that still holds the old key. Keeping that history on that computer loses very little. Meanwhile the server copy is what keeps message metadata around forever (audit finding F5, `docs/message-privacy-audit-2026-11-26.md`), and it is what a stolen private key would unlock (no forward secrecy, F4).

## Conflicts to resolve before accepting

- **Steering `tech.md` said "no second database".** A local SQLite file per device is a second store, even though it is not a second backend. Resolved: the owner accepted this ADR, and `tech.md` now names Chat History as the one exception.
- **ADR 0010, "each message is stored twice".** The sender copy (`cipher_sender`) exists so senders can reread their history from the server. With local history it is no longer needed. It stays during the transition (step 3), so ADR 0010 is amended, not replaced.

## Decision

### Local store

- One SQLite database per signed-in account, in the Tauri app data folder, encrypted with SQLCipher.
- The database key is a random 32-byte key in the OS keychain (`src-tauri/src/key_store.rs`, service `app.buzz.desktop`). It is separate from the Message private key, so one can be rotated without the other. Without a keychain there is no local store, matching ADR 0010's "no fallback" rule.
- The Rust shell owns the database. Windows reach it only through Tauri commands, and the database key never enters the webview. `main` (Buddy List) and `chat-*` get read and write commands for their own conversations. `preferences` and `toast` get none.
- Rows hold the decrypted body and format, ids, the friend id, the direction, the timestamps (`created_at`, `delivered_at`, `read_at`) and the sender public key. Messages that cannot be decrypted are stored as unreadable markers with no body, so the chat can still show "This message can't be read here".
- Message text never goes into localStorage, IndexedDB, logs or toasts.
- Dependency: `rusqlite` with the `bundled-sqlcipher-vendored-openssl` feature, in `src-tauri`. It is chosen over `tauri-plugin-sql` so the database key stays in Rust, and vendored OpenSSL keeps Windows, macOS, and Linux builds self-contained.

### Flow

- **Receive:** the app decrypts the message, writes it to the local store, and only then stamps `delivered_at`. If the local write fails, nothing is stamped and the message stays on the server for the next try.
- **Send:** the app writes the message to the local store as "sending", then inserts the ciphertext row (same id, ADR 0005), then marks the local row as sent. A failed insert leaves a local row marked "not sent" that the user can retry.
- **Receipts:** the sender learns `delivered_at` and `read_at` from `postgres_changes` UPDATE events, as today, and copies them into the local store.
- **History:** a chat window loads history from the local store and live messages from its Realtime channel. Cross-window updates (for example, the Buddy List clearing an unread badge) use the existing storage-event signal from ADR 0008, carrying ids only and never text.

### Server retention

- A `pg_cron` job deletes rows from `public.messages` where `delivered_at` is older than 7 days. This keeps read receipts working for a week. The existing 30-day purge of undelivered messages stays.
- The row's text cannot be recovered after deletion. The receiver's device is then the only copy, and the sender's device holds the sender's copy.
- A migration adds the job. A delete policy for users is not needed.

## Rollout

1. **Local store as a cache.** Ship the local store, writing on send and receive and reading history locally, while the server keeps everything. Nothing can be lost in this step.
2. **Import.** On first start with the new build, the app pages through the server history it can decrypt and writes it locally. It records the import as done, per account and per device.
3. **Server deletion.** Only after every active user is on a build from step 2, apply the 7-day deletion migration. `cipher_sender` is still written, so older builds keep working until they update.
4. **Drop the sender copy (optional, later).** A migration allows `cipher_sender` to be null, and the app stops writing it. This needs its own small ADR amendment.
5. **Encrypted export and backup (later, separate ADR).** A file the user saves, encrypted with a passphrase. Until it exists, the app must say plainly that history lives only on this computer.

## Consequences

- Admins, Supabase backups and a stolen private key expose at most about a week of delivered ciphertext and metadata, instead of everything.
- History opens offline and loads without a network round trip.
- If the disk fails, the app is uninstalled, or the user starts fresh, the history on that computer is gone. This is already true for reading old messages after a fresh start (ADR 0010), but it now also applies to the sender's own messages.
- Signing in on a second computer shows only messages that arrive from then on, or that are less than 7 days old and still on the server, if that computer has the key. With one key per account, a new computer has a new key anyway.
- Unfriending no longer controls old history. RLS hides server rows, but the local copy stays on each person's computer. The app should hide a removed friend's chat. Deleting it locally should be a user choice.
- The glossary defines the local store as **Chat History**.
- Product wording does not change. "Messages are encrypted on your device. Only you and your friend can read them." still holds, but do not claim that Buzz deletes messages from its servers until step 3 has shipped and been checked.

## Verification

- Unit tests for the receive order (decrypt, local write, then stamp) and the send state changes, using a fake store.
- Rust tests that the database cannot be opened without the keychain key, and that commands reject account ids that are not UUIDs (`crate::ids::is_uuid`).
- A two-user check in two desktop instances: send, receive, close and reopen, go offline, import, then the 7-day deletion with the interval shortened on a test project.
