# Message privacy and trust audit (26 Nov 2026)

Question asked: can a user's chat messages be read by the project owner or by anyone else?

Answer: other users cannot read anyone's messages. The project owner and Supabase admins cannot read the text of encrypted messages, but they can see who talks to whom and when. This holds for the code and migrations in the repo at commit `e782631`. The live Supabase project was not checked, because the CLI is not linked to it and no local stack was running. See "Open checks" below.

Scope: `supabase/migrations/`, `lib/crypto/`, `lib/chat/send.ts`, `lib/feedback/`, `lib/alerts/`, `src-tauri/src/key_store.rs`, `src-tauri/capabilities/`, `.env`, and the built `out/` folder. Design reference: `docs/adr/0010-messages-are-encrypted-with-a-static-key-per-user.md`.

## What protects messages

| Control | Where | Effect |
|---|---|---|
| Encryption on the device | `lib/chat/send.ts`, `lib/crypto/box.ts`, `lib/crypto/message.ts` | Each message is sealed with libsodium `crypto_box` (X25519) before it leaves the app. A row holds `cipher_receiver` and `cipher_sender` and no readable body. |
| Private key in the OS keychain | `src-tauri/src/key_store.rs`, `lib/crypto/keyStore.ts` | The desktop app never stores the key in a file or localStorage. Without a keychain, sending is blocked. |
| Chat windows can only read the key | `src-tauri/capabilities/chat.json` | Only the Buddy List window (`default.json`) can set or delete the key. |
| No plaintext fallback (client) | `lib/chat/send.ts` | With no key of mine or of the friend's, or an unconfirmed key change, the message is not sent. |
| No plaintext inserts (database) | `20261124082027_require_encrypted_messages.sql` | The insert policy requires `encrypted`. Only in effect once this migration is applied. |
| Sender key must match the published key | `20261124124401_private_presence_and_sender_key.sql` | A trigger rejects encrypted rows whose `sender_public_key` differs from `user_keys`. |
| RLS on `messages` | `20250101000200_messages.sql`, `20250101001000_ignore_enforcement.sql` | Select only for sender or receiver, and only while the pair are accepted friends. Receivers may only set `delivered_at` and `read_at`. No delete policy. |
| No table grants for anon | `20261124124350_security_hardening.sql` | `revoke all on all tables in schema public from anon`. |
| Private Realtime channels | `20250101000600_realtime_private_channels.sql`, `20261124124401_...sql` | `chat:<a>_<b>` is limited to the two friends, `inbox:<id>` to its owner (friends can only send broadcasts), and `presence:<id>` to its owner and friends who are not ignored. |
| Key change warning and Safety Number | `lib/crypto/trust.ts`, `lib/crypto/safetyNumber.ts` | The app pins each friend's key and warns when it changes. |
| No secret key in the build | `.env`, `out/` | `.env` holds only the URL and publishable key and is git-ignored. The one `sb_secret_` match in `out/_next/static/chunks/` is a prefix check inside supabase-js, not a key. |
| No message text in logs, storage or toasts | `lib/`, `components/`, `app/` | No code logs message bodies or saves them in localStorage. Desktop toasts only say "<name> is now online". |

## What the project owner or a Supabase admin can see

- Metadata of every message: `sender_id`, `receiver_id`, `created_at`, `delivered_at`, `read_at`, `sender_public_key`.
- Each user's public key (`user_keys`).
- Plaintext data that is not encrypted by design: profiles, status messages, Now Playing, Hangout text (`hangouts.text`), and feedback (`feedback.message`).
- Messages stored before encryption shipped (`encrypted = false`). These are still readable in the dashboard.

Other users see none of this unless they are accepted friends, and then only their own conversations.

## Findings

| # | Severity | Finding | Suggested action |
|---|---|---|---|
| F1 | High if not applied | The cutover migration `20261124082027_require_encrypted_messages.sql` says not to apply it until every user runs the encrypting build. If the live project lacks it, an old or modified app can still insert plaintext messages. | Run check C1. Apply the migration if it is missing and all users are on 0.1.x with encryption. |
| F2 | Medium | Old plaintext rows (`encrypted = false`) stay readable by anyone with database access. | Run check C2. Decide with the owner whether to delete them. Deleting is not reversible, so back up first and ask before running it. |
| F3 | Medium (design) | Key swap: whoever controls the server (owner, or anyone with the service key) can replace a user's `user_keys` row and read new messages sent to that user. The key change warning catches this for known friends. A fresh install trusts the currently published key on first sight (ADR 0010, Issue #8). | Documented trade-off. Encourage Safety Number comparison in the UI. Do not change without an ADR. |
| F4 | Low (design) | No forward secrecy. A stolen private key decrypts every past message encrypted to it. | Documented in ADR 0010. No action unless the design changes. |
| F5 | Low | Delivered messages and their metadata are kept forever. The pg_cron job in `20250101000400_retention_cron.sql` only deletes undelivered messages older than 30 days. Unfriending hides messages through RLS but does not delete them. | Product decision: consider a retention limit for delivered messages. Needs owner approval. |
| F6 | Unknown | The Realtime setting "Allow public access" must be off so every channel goes through the RLS policies (`supabase/README.md`). It is a dashboard setting and cannot be checked from the repo. | Run check C3. |
| F7 | Info | In a plain browser (dev only) the private key is stored in localStorage (`browserKeyStore` in `lib/crypto/keyStore.ts`). The desktop app never does this. | No action. Never claim encryption in browser dev mode. |

## Open checks (live Supabase project)

All of these are read-only. Run them in the Supabase SQL editor for the production project.

```sql
-- C1. Cutover applied? with_check should contain "encrypted".
select with_check from pg_policies
 where tablename = 'messages' and policyname = 'messages_insert_as_sender';

-- C2. Leftover plaintext messages.
select count(*) from public.messages where not encrypted;

-- C4. No policy on messages for anon (expect 0 rows).
select policyname, roles from pg_policies
 where tablename = 'messages' and 'anon' = any(roles);

-- C5. RLS is on for every public table (expect 0 rows).
select tablename from pg_tables
 where schemaname = 'public' and not rowsecurity;
```

C3: in the dashboard, open Realtime settings and confirm "Allow public access" is off.

After these pass, run the two-user check in `docs/two-user-check.md` and `supabase/tests/rls.sql`, including the stranger user C.

## Product wording

The only approved claim (steering `product.md`, ADR 0010) is: "Messages are encrypted on your device. Only you and your friend can read them." It matches the code. Use it publicly only after C1 passes and the two-user check is done. Never claim that Buzz hides who talks to whom, Presence, Status, Now Playing or Hangouts.

## Status

| Item | Status |
|---|---|
| Code and migrations reviewed | Done |
| C1 to C5 on the live project | Not run |
| F1 | Open until C1 is confirmed |
| F2 | Open, needs owner decision |
| F5 | Open, needs owner decision |
| F3, F4, F7 | Accepted by design (ADR 0010) |
| F6 | Open until C3 is confirmed |
