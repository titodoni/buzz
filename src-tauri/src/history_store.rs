//! Encrypted per-account local Chat History store (ADR 0015).
//!
//! Each signed-in account gets its own SQLCipher database under
//! `<app_data_dir>/history/<account_uuid>.db`, unlocked by a random 32-byte key
//! stored in the OS keychain (`service = "app.buzz.desktop"`, separate from the
//! Message private key). The key never leaves Rust, is never logged, and there
//! is no file fallback when the keychain is unavailable.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use keyring::{Entry, Error as KeyringError};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State, WebviewWindow};

const SERVICE: &str = "app.buzz.desktop";
const KEY_PREFIX: &str = "history-key:";
const MAIN_LABEL: &str = "main";
const CHAT_LABEL_PREFIX: &str = "chat-";
const MAX_LIMIT: usize = 200;

const SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    friend_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    receiver_id TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    body TEXT,
    format TEXT,
    unreadable INTEGER NOT NULL DEFAULT 0,
    unverified INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sending', 'sent', 'failed')),
    sender_public_key TEXT,
    created_at TEXT NOT NULL,
    delivered_at TEXT,
    read_at TEXT
);
CREATE INDEX IF NOT EXISTS messages_friend_created_idx
    ON messages (friend_id, created_at DESC);
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
";

const META_IMPORT_DONE: &str = "server_import_done";

/// Holds open SQLCipher connections keyed by account UUID.
#[derive(Default)]
pub struct HistoryDb {
    conns: Mutex<HashMap<String, Connection>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryMessage {
    pub id: String,
    pub friend_id: String,
    pub sender_id: String,
    pub receiver_id: String,
    /// `"in"` or `"out"`.
    pub direction: String,
    /// `None` for unreadable/unverified markers (ADR 0015).
    pub body: Option<String>,
    /// JSON-serialized message format, if any.
    pub format: Option<String>,
    pub unreadable: bool,
    pub unverified: bool,
    /// `"sending"`, `"sent"`, or `"failed"`.
    pub status: String,
    pub sender_public_key: Option<String>,
    pub created_at: String,
    pub delivered_at: Option<String>,
    pub read_at: Option<String>,
}

fn valid_uuid(id: &str) -> bool {
    crate::ids::is_uuid(id)
}

fn valid_hex_key(key: &str) -> bool {
    key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit())
}

fn valid_direction(dir: &str) -> bool {
    matches!(dir, "in" | "out")
}

fn valid_status(status: &str) -> bool {
    matches!(status, "sending" | "sent" | "failed")
}

/// Enforces ADR 0015 window isolation: `main` may access any valid friend UUID;
/// a `chat-<friendId>` window may only access its own friend's history.
fn window_allows_friend(window_label: &str, friend_id: &str) -> bool {
    if !valid_uuid(friend_id) {
        return false;
    }
    if window_label == MAIN_LABEL {
        return true;
    }
    window_label
        .strip_prefix(CHAT_LABEL_PREFIX)
        .is_some_and(|label_friend| label_friend == friend_id)
}

fn generate_hex_key() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| "random key generation failed".to_string())?;
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    Ok(out)
}

fn keychain_entry(account: &str) -> Result<Entry, String> {
    if !valid_uuid(account) {
        return Err("invalid account".into());
    }
    let name = format!("{KEY_PREFIX}{account}");
    Entry::new(SERVICE, &name).map_err(|_| "keychain unavailable".to_string())
}

/// Returns the account's 64-hex-char SQLCipher key, creating one in the OS
/// keychain on first use. Fails with no fallback if the keychain is unavailable.
fn get_or_create_db_key(account: &str) -> Result<String, String> {
    let entry = keychain_entry(account)?;
    match entry.get_password() {
        Ok(key) if valid_hex_key(&key) => Ok(key),
        Ok(_) => Err("invalid stored database key".into()),
        Err(KeyringError::NoEntry) => {
            let key = generate_hex_key()?;
            entry
                .set_password(&key)
                .map_err(|_| "keychain write failed".to_string())?;
            Ok(key)
        }
        Err(_) => Err("keychain unavailable".into()),
    }
}

fn db_path(app: &AppHandle, account: &str) -> Result<PathBuf, String> {
    if !valid_uuid(account) {
        return Err("invalid account".into());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "app data dir unavailable".to_string())?
        .join("history");
    std::fs::create_dir_all(&dir).map_err(|_| "could not create history dir".to_string())?;
    Ok(dir.join(format!("{account}.db")))
}

/// Opens and unlocks a SQLCipher database at `path` using a 64-hex-char raw key.
fn open_encrypted_db(path: &Path, raw_hex_key: &str) -> Result<Connection, String> {
    if !valid_hex_key(raw_hex_key) {
        return Err("invalid database key".into());
    }
    let conn = Connection::open(path).map_err(|_| "could not open history db".to_string())?;
    let pragma_key = format!("x'{raw_hex_key}'");
    conn.pragma_update(None, "key", &pragma_key)
        .map_err(|_| "could not unlock history db".to_string())?;
    // Verify the key immediately against an existing database before running DDL.
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| {
        r.get::<_, i64>(0)
    })
    .map_err(|_| "history db key rejected".to_string())?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA busy_timeout = 5000;",
    )
    .map_err(|_| "could not configure history db".to_string())?;
    conn.execute_batch(SCHEMA_SQL)
        .map_err(|_| "could not initialize history schema".to_string())?;
    Ok(conn)
}

fn put_message_on(conn: &Connection, msg: &HistoryMessage) -> Result<(), String> {
    if !valid_uuid(&msg.id)
        || !valid_uuid(&msg.friend_id)
        || !valid_uuid(&msg.sender_id)
        || !valid_uuid(&msg.receiver_id)
    {
        return Err("invalid message id".into());
    }
    if !valid_direction(&msg.direction) || !valid_status(&msg.status) {
        return Err("invalid message metadata".into());
    }
    // Unreadable markers must never store plaintext body (ADR 0015).
    let stored_body = if msg.unreadable {
        None
    } else {
        msg.body.as_deref()
    };
    let stored_format = if msg.unreadable {
        None
    } else {
        msg.format.as_deref()
    };
    conn.execute(
        "INSERT INTO messages (
            id, friend_id, sender_id, receiver_id, direction,
            body, format, unreadable, unverified, status,
            sender_public_key, created_at, delivered_at, read_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
        ON CONFLICT(id) DO UPDATE SET
            body = CASE WHEN excluded.unreadable = 0 THEN excluded.body ELSE messages.body END,
            format = CASE WHEN excluded.unreadable = 0 THEN excluded.format ELSE messages.format END,
            unreadable = CASE WHEN excluded.unreadable = 0 THEN 0 ELSE messages.unreadable END,
            unverified = CASE WHEN excluded.unreadable = 0 THEN 0 ELSE excluded.unverified END,
            status = CASE
                WHEN messages.status = 'sent' THEN 'sent'
                ELSE excluded.status
            END,
            sender_public_key = COALESCE(excluded.sender_public_key, messages.sender_public_key),
            delivered_at = COALESCE(messages.delivered_at, excluded.delivered_at),
            read_at = COALESCE(messages.read_at, excluded.read_at)",
        params![
            msg.id,
            msg.friend_id,
            msg.sender_id,
            msg.receiver_id,
            msg.direction,
            stored_body,
            stored_format,
            i64::from(msg.unreadable),
            i64::from(msg.unverified),
            msg.status,
            msg.sender_public_key,
            msg.created_at,
            msg.delivered_at,
            msg.read_at,
        ],
    )
    .map_err(|_| "could not write history message".to_string())?;
    Ok(())
}

fn set_status_on(conn: &Connection, friend_id: &str, id: &str, status: &str) -> Result<(), String> {
    if !valid_uuid(friend_id) || !valid_uuid(id) || !valid_status(status) {
        return Err("invalid status update".into());
    }
    conn.execute(
        "UPDATE messages SET status = ?1 WHERE id = ?2 AND friend_id = ?3",
        params![status, id, friend_id],
    )
    .map_err(|_| "could not update message status".to_string())?;
    Ok(())
}

fn update_receipts_on(
    conn: &Connection,
    friend_id: &str,
    id: &str,
    delivered_at: Option<&str>,
    read_at: Option<&str>,
) -> Result<(), String> {
    if !valid_uuid(friend_id) || !valid_uuid(id) {
        return Err("invalid receipt update".into());
    }
    conn.execute(
        "UPDATE messages
         SET delivered_at = COALESCE(delivered_at, ?1),
             read_at = COALESCE(read_at, ?2)
         WHERE id = ?3 AND friend_id = ?4",
        params![delivered_at, read_at, id, friend_id],
    )
    .map_err(|_| "could not update receipts".to_string())?;
    Ok(())
}

fn list_messages_on(
    conn: &Connection,
    friend_id: &str,
    before: Option<&str>,
    limit: usize,
) -> Result<Vec<HistoryMessage>, String> {
    if !valid_uuid(friend_id) {
        return Err("invalid friend id".into());
    }
    let n = limit.clamp(1, MAX_LIMIT) as i64;
    let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<HistoryMessage> {
        Ok(HistoryMessage {
            id: row.get(0)?,
            friend_id: row.get(1)?,
            sender_id: row.get(2)?,
            receiver_id: row.get(3)?,
            direction: row.get(4)?,
            body: row.get(5)?,
            format: row.get(6)?,
            unreadable: row.get::<_, i64>(7)? != 0,
            unverified: row.get::<_, i64>(8)? != 0,
            status: row.get(9)?,
            sender_public_key: row.get(10)?,
            created_at: row.get(11)?,
            delivered_at: row.get(12)?,
            read_at: row.get(13)?,
        })
    };
    let mut out = Vec::new();
    if let Some(cursor) = before {
        let mut stmt = conn
            .prepare(
                "SELECT id, friend_id, sender_id, receiver_id, direction,
                        body, format, unreadable, unverified, status,
                        sender_public_key, created_at, delivered_at, read_at
                 FROM messages
                 WHERE friend_id = ?1 AND created_at < ?2
                 ORDER BY created_at DESC
                 LIMIT ?3",
            )
            .map_err(|_| "could not query history".to_string())?;
        let rows = stmt
            .query_map(params![friend_id, cursor, n], map_row)
            .map_err(|_| "could not read history".to_string())?;
        for r in rows {
            out.push(r.map_err(|_| "could not decode history row".to_string())?);
        }
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id, friend_id, sender_id, receiver_id, direction,
                        body, format, unreadable, unverified, status,
                        sender_public_key, created_at, delivered_at, read_at
                 FROM messages
                 WHERE friend_id = ?1
                 ORDER BY created_at DESC
                 LIMIT ?2",
            )
            .map_err(|_| "could not query history".to_string())?;
        let rows = stmt
            .query_map(params![friend_id, n], map_row)
            .map_err(|_| "could not read history".to_string())?;
        for r in rows {
            out.push(r.map_err(|_| "could not decode history row".to_string())?);
        }
    }
    Ok(out)
}

fn with_account_db<T>(
    app: &AppHandle,
    account: &str,
    f: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    if !valid_uuid(account) {
        return Err("invalid account".into());
    }
    let state = app.state::<HistoryDb>();
    let mut guard = state
        .conns
        .lock()
        .map_err(|_| "history db lock poisoned".to_string())?;
    if !guard.contains_key(account) {
        let key = get_or_create_db_key(account)?;
        let path = db_path(app, account)?;
        let conn = open_encrypted_db(&path, &key)?;
        guard.insert(account.to_string(), conn);
    }
    let conn = guard
        .get(account)
        .ok_or_else(|| "history db unavailable".to_string())?;
    f(conn)
}

#[tauri::command]
pub async fn history_put_message(
    window: WebviewWindow,
    app: AppHandle,
    account: String,
    message: HistoryMessage,
) -> Result<(), String> {
    if !valid_uuid(&account) || !window_allows_friend(window.label(), &message.friend_id) {
        return Err("forbidden".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        with_account_db(&app, &account, |conn| put_message_on(conn, &message))
    })
    .await
    .map_err(|_| "history write failed".to_string())?
}

#[tauri::command]
pub async fn history_set_status(
    window: WebviewWindow,
    app: AppHandle,
    account: String,
    friend_id: String,
    id: String,
    status: String,
) -> Result<(), String> {
    if !valid_uuid(&account) || !window_allows_friend(window.label(), &friend_id) {
        return Err("forbidden".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        with_account_db(&app, &account, |conn| {
            set_status_on(conn, &friend_id, &id, &status)
        })
    })
    .await
    .map_err(|_| "history status update failed".to_string())?
}

#[tauri::command]
pub async fn history_update_receipts(
    window: WebviewWindow,
    app: AppHandle,
    account: String,
    friend_id: String,
    id: String,
    delivered_at: Option<String>,
    read_at: Option<String>,
) -> Result<(), String> {
    if !valid_uuid(&account) || !window_allows_friend(window.label(), &friend_id) {
        return Err("forbidden".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        with_account_db(&app, &account, |conn| {
            update_receipts_on(
                conn,
                &friend_id,
                &id,
                delivered_at.as_deref(),
                read_at.as_deref(),
            )
        })
    })
    .await
    .map_err(|_| "history receipt update failed".to_string())?
}

#[tauri::command]
pub async fn history_list_messages(
    window: WebviewWindow,
    app: AppHandle,
    account: String,
    friend_id: String,
    before: Option<String>,
    limit: usize,
) -> Result<Vec<HistoryMessage>, String> {
    if !valid_uuid(&account) || !window_allows_friend(window.label(), &friend_id) {
        return Err("forbidden".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        with_account_db(&app, &account, |conn| {
            list_messages_on(conn, &friend_id, before.as_deref(), limit)
        })
    })
    .await
    .map_err(|_| "history read failed".to_string())?
}

fn get_import_done_on(conn: &Connection) -> Result<bool, String> {
    let mut stmt = conn
        .prepare("SELECT value FROM meta WHERE key = ?1")
        .map_err(|_| "could not query history meta".to_string())?;
    let mut rows = stmt
        .query(params![META_IMPORT_DONE])
        .map_err(|_| "could not read history meta".to_string())?;
    Ok(rows
        .next()
        .map_err(|_| "could not decode history meta".to_string())?
        .is_some())
}

fn mark_import_done_on(conn: &Connection, at: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![META_IMPORT_DONE, at],
    )
    .map_err(|_| "could not write history meta".to_string())?;
    Ok(())
}

/// True when the one-time server history import has completed for `account` (ADR 0015 Step 2).
#[tauri::command]
pub async fn history_get_import_done(
    window: WebviewWindow,
    app: AppHandle,
    account: String,
) -> Result<bool, String> {
    if window.label() != MAIN_LABEL || !valid_uuid(&account) {
        return Err("forbidden".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        with_account_db(&app, &account, get_import_done_on)
    })
    .await
    .map_err(|_| "history meta read failed".to_string())?
}

/// Records the one-time server history import as complete for `account` (ADR 0015 Step 2).
#[tauri::command]
pub async fn history_mark_import_done(
    window: WebviewWindow,
    app: AppHandle,
    account: String,
    at: String,
) -> Result<(), String> {
    if window.label() != MAIN_LABEL || !valid_uuid(&account) {
        return Err("forbidden".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        with_account_db(&app, &account, |conn| mark_import_done_on(conn, &at))
    })
    .await
    .map_err(|_| "history meta write failed".to_string())?
}

/// Closes the cached SQLCipher connection for `account` (called on sign-out).
#[tauri::command]
pub fn history_close(state: State<'_, HistoryDb>, account: String) -> Result<(), String> {
    if !valid_uuid(&account) {
        return Err("invalid account".into());
    }
    let mut guard = state
        .conns
        .lock()
        .map_err(|_| "history db lock poisoned".to_string())?;
    guard.remove(&account);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACC: &str = "00000000-0000-4000-8000-000000000001";
    const FRIEND_A: &str = "00000000-0000-4000-8000-00000000000a";
    const FRIEND_B: &str = "00000000-0000-4000-8000-00000000000b";
    const MSG_1: &str = "00000000-0000-4000-8000-000000000101";
    const MSG_2: &str = "00000000-0000-4000-8000-000000000102";
    const KEY_1: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const KEY_2: &str = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

    fn temp_db(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("buzz-history-{name}-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&p);
        let _ = std::fs::remove_file(format!("{}-wal", p.display()));
        let _ = std::fs::remove_file(format!("{}-shm", p.display()));
        p
    }

    fn sample_msg(id: &str, friend_id: &str, body: &str, created_at: &str) -> HistoryMessage {
        HistoryMessage {
            id: id.into(),
            friend_id: friend_id.into(),
            sender_id: ACC.into(),
            receiver_id: friend_id.into(),
            direction: "out".into(),
            body: Some(body.into()),
            format: None,
            unreadable: false,
            unverified: false,
            status: "sending".into(),
            sender_public_key: Some("pub-key".into()),
            created_at: created_at.into(),
            delivered_at: None,
            read_at: None,
        }
    }

    #[test]
    fn database_cannot_be_opened_without_the_right_key() {
        let path = temp_db("wrong-key");
        {
            let conn = open_encrypted_db(&path, KEY_1).expect("create db");
            put_message_on(
                &conn,
                &sample_msg(MSG_1, FRIEND_A, "secret", "2026-12-03T10:00:00Z"),
            )
            .expect("insert");
        }
        assert!(open_encrypted_db(&path, "").is_err());
        assert!(open_encrypted_db(&path, KEY_2).is_err());
        let conn = open_encrypted_db(&path, KEY_1).expect("reopen with right key");
        let rows = list_messages_on(&conn, FRIEND_A, None, 50).expect("list");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].body.as_deref(), Some("secret"));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn rejects_non_uuid_account_and_friend_ids() {
        assert!(keychain_entry("not-a-uuid").is_err());
        assert!(keychain_entry("../escape").is_err());
        assert!(!window_allows_friend("main", "not-a-uuid"));
        assert!(!window_allows_friend("preferences", FRIEND_A));
        assert!(!window_allows_friend("toast", FRIEND_A));
        assert!(window_allows_friend("main", FRIEND_A));
        assert!(window_allows_friend(&format!("chat-{FRIEND_A}"), FRIEND_A));
        assert!(!window_allows_friend(&format!("chat-{FRIEND_A}"), FRIEND_B));
    }

    #[test]
    fn status_receipts_pagination_and_unreadable_markers() {
        let path = temp_db("flow");
        let conn = open_encrypted_db(&path, KEY_1).expect("create db");

        let m1 = sample_msg(MSG_1, FRIEND_A, "first", "2026-12-03T10:00:00Z");
        put_message_on(&conn, &m1).expect("put m1");
        set_status_on(&conn, FRIEND_A, MSG_1, "sent").expect("mark sent");
        update_receipts_on(&conn, FRIEND_A, MSG_1, Some("2026-12-03T10:00:01Z"), None)
            .expect("delivered");
        // Monotonic: passing None does not wipe delivered_at.
        update_receipts_on(&conn, FRIEND_A, MSG_1, None, Some("2026-12-03T10:00:05Z"))
            .expect("read");

        let mut m2 = sample_msg(
            MSG_2,
            FRIEND_A,
            "should-be-stripped",
            "2026-12-03T10:01:00Z",
        );
        m2.unreadable = true;
        put_message_on(&conn, &m2).expect("put unreadable");

        let latest = list_messages_on(&conn, FRIEND_A, None, 1).expect("page 1");
        assert_eq!(latest.len(), 1);
        assert_eq!(latest[0].id, MSG_2);
        assert!(latest[0].unreadable);
        assert_eq!(latest[0].body, None);

        let older =
            list_messages_on(&conn, FRIEND_A, Some(&latest[0].created_at), 50).expect("page 2");
        assert_eq!(older.len(), 1);
        assert_eq!(older[0].id, MSG_1);
        assert_eq!(older[0].status, "sent");
        assert_eq!(
            older[0].delivered_at.as_deref(),
            Some("2026-12-03T10:00:01Z")
        );
        assert_eq!(older[0].read_at.as_deref(), Some("2026-12-03T10:00:05Z"));

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn import_done_flag_persists_across_reopen() {
        let path = temp_db("import-meta");
        {
            let conn = open_encrypted_db(&path, KEY_1).expect("create db");
            assert!(!get_import_done_on(&conn).expect("initial false"));
            mark_import_done_on(&conn, "2026-12-03T12:00:00Z").expect("mark done");
            assert!(get_import_done_on(&conn).expect("now true"));
        }
        {
            let conn = open_encrypted_db(&path, KEY_1).expect("reopen db");
            assert!(get_import_done_on(&conn).expect("persisted true"));
        }
        let _ = std::fs::remove_file(&path);
    }
}
