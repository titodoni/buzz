# Buzz updates itself from GitHub Releases

Preferences > Updates checks for a newer build with the official Tauri updater plugin (`tauri-plugin-updater`, with `tauri-plugin-process` to restart). The release workflow signs every installer with a minisign key and uploads `latest.json` to the GitHub Release. The app reads `https://github.com/titodoni/buzz/releases/latest/download/latest.json`, checks the signature against the public key in `tauri.conf.json`, downloads, installs and restarts. The notes shown as "What's new" are the matching `CHANGELOG.md` section, which is also the release body.

## Consequences

- The update signature is separate from OS code signing. Builds are still unsigned for Windows and macOS (ADR 0012); the updater only trusts files signed with our key.
- The private key is the repository secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. If it is lost, installed apps cannot update and users must reinstall by hand. Keep a backup outside GitHub.
- GitHub's `latest` ignores drafts and pre-releases. A release reaches users only after it is published by hand and is not a pre-release.
- Checking happens once silently when the Buddy List starts (showing a dismissible update banner if a newer build exists) and manually via Preferences > Updates > Check for Updates. There is no background polling, in line with the no-polling rule.
- Versions before 0.1.5 have no updater and must be reinstalled once.
- Every release needs a `## <version>` section in `CHANGELOG.md`; the workflow fails without it.
