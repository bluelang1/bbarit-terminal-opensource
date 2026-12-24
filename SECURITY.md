# Security

BBARIT Terminal is a desktop development environment with shell, filesystem, browser, and agent capabilities. It runs with the permissions of the current OS user. Review commands, agent instructions, imported skills, and project contents before allowing them to act on sensitive workspaces.

Keep development/debug bridges on a trusted local machine. Do not expose their ports through a reverse proxy, tunnel, or untrusted network. The loopback bridges (19980/19981 invoke and editor, the design server on 19985/19986) refuse requests whose `Host` is not loopback or whose `Origin` is not this app's own webview, so a page in a normal browser cannot drive them; native local clients send no `Origin` and are accepted without a token. The agent control WebSocket (`tauri-plugin-mcp-bridge`, 9223 release / 9323 debug) can run JavaScript in the app webview; the vendored copy under `src-tauri/vendor` refuses any upgrade that carries a browser `Origin` or a non-loopback `Host`, and `BBARIT_DISABLE_MCP_BRIDGE` turns it off entirely. A local development build is not a hosted multi-user service or a sandbox for untrusted code.

The invoke bridge refuses a few things even to local clients (`src-tauri/src/bridge_guard.rs`), so that an agent talked into calling a tool cannot do them:

- `write_config` keeps the current values of the settings listed in `src/terminal/protectedConfigPaths.json` (Telegram, Discord and Slack access and mirroring, the secretary password, the agent team switch, team board storage), and writes nothing when there is no readable config file. When the app rebuilds a missing config from its older saved settings, these start from their defaults.
- `read_config` shows `[hidden]` instead of environment variable values (`env`, `envVars`) and of any value whose name ends in password, token, secret or a kind of key (API, access, private). Secrets written elsewhere, such as in an MCP server's `args`, in a URL or under a name like `Authorization`, are not found. Writing `[hidden]` back keeps the saved value, and is refused when it is not certain which value is meant or when an MCP server's command or arguments changed. While environment variables keep a saved value, no other variable next to it can be added or changed (one such as `NODE_OPTIONS` or `PATH` would make the same command run another program); removing variables is allowed, and the user can change them in the app. The app's own `config.get` (`bbarit-ctl config get`, the remote secretary) and `config.patch` (`bbarit-ctl config set`) follow the same rule (`src/config/configSecrets.ts`). The values can still be read in other ways: from `~/.config/octo/config.json` and the files the app writes for the CLIs (`~/.config/octo/mcp-claude.json`, `~/.codex/config.toml`), and with `bbarit-ctl js`, which runs any code in the app window.
- The `kv_*` commands refuse keys that hold tokens, API keys, passwords, the prompt library, a tab's prompt history or the older agent settings. Other saved text, such as agent chats, scheduled jobs and memos, stays readable.
- `telegram_send_message` sends only while Telegram is on and only to an allowed chat; `telegram_get_updates` is refused. `discord_send_message` and `slack_send_message` send only while that integration is on and only to a channel id on its list (`agent.discordAllowedChannels`, `agent.slackAllowedChannels`).

Discord and Slack remote control runs only messages from a listed person in a listed channel (`src/terminal/chatAccess.ts`), and never one that is more than two minutes old, such as those that arrive together after sleep, an offline time, or a late permission to read the channel's history.

None of this is a boundary against a hostile program running as the same user. The bridge also writes files and runs shell commands, and any such program can edit `~/.config/octo/config.json` or read `~/.config/octo/.env` directly.

The webview has a Content Security Policy (`src-tauri/tauri.conf.json`). It is deliberately loose: inline and eval scripts stay allowed because the app and its `srcdoc` previews need them, and `https:` script/style sources stay allowed because generated design HTML commonly loads CDN scripts and web fonts, and `srcdoc` frames inherit the parent policy. What it does block is plain-`http:` and `data:` scripts, plugins (`object-src`), and `<base>` hijacking. Tightening it further means serving previews from the local design server instead of `srcdoc`.

Supply external service credentials locally. User configuration and agent sessions can contain credentials and private project information; do not commit local environment files, browser profiles, databases, signing material, logs, or `.octo-tmp` captures. The source exporter excludes these paths and scans known secret formats, but pattern checks cannot detect every secret.

Use a dedicated temporary project and test credentials for verification. Native macOS and Windows behavior must be checked separately. Public builds must use the open-source build wrapper, without the original release signing identities, updater endpoints, or private deployment scripts. A fork may ship its own updater through `src-tauri/tauri.fork.conf.json` (`npm run tauri:build:fork`): that file holds only the fork's minisign public key and GitHub release endpoint, the private key lives in CI secrets or a local file and is never committed, and the release workflow only produces draft releases that a maintainer publishes by hand.

## Tab sharing (view only)

The code is in the app (`src-tauri/src/share/`), but it is not available in the UI yet: nothing starts it, and nothing listens on its port.

- **What a guest sees:** everything the shared tab shows, including output and requests from before sharing started. File contents, environment variables and tokens that appear on the screen are visible too; nothing is masked. A guest can only watch: the server reads one message, the token, and closes the connection on anything after it. A plain shell tab cannot be shared.
- **What the internet can reach:** a temporary Cloudflare address leads to port 19995 (19996 in debug builds) and nothing else. That port answers three things: the guest page, its two files, and the WebSocket. The Web Terminal, the bridges and the gateway are on other ports. The port is open, and the app's own `cloudflared` process runs, only while at least one tab is being shared. After a restart of the app every share is paused until the host resumes it. When the tunnel breaks, all shares are paused and nothing restarts by itself. The traffic passes through Cloudflare, which can read it.
- **Tokens:** each guest has a personal one (24 random bytes). The app saves only its SHA-256 hash; the token itself stays in memory until the app closes, so that the host can copy it again. It is never logged or part of an event. Revoking an invite, ending a share or closing the tab cuts the guest first and then updates the saved copy. If the app crashes in between, or cannot write to its database until it closes, the invite is there again after the restart, in a paused share.
- **Who can share:** only the app's own windows can call the `share_*` commands. The invoke bridge, the MCP server, the gateway and `bbarit-ctl` have no such command, and the saved invites cannot be read or written as a KV entry, not even by the app's windows. `bbarit-ctl js` runs any code in the app window, so it can call these commands like everything else.
- **Limits:** 64 guests at once, 20 invites per tab, one connection per invite, 6 connects per invite and minute. Someone with a link but without a valid token cannot see anything, but can take up waiting places and so delay other guests of that share when they connect. The page itself does not tell whether a share exists.

## Update-signing key

Installed fork builds accept an update only if it is signed with the fork's minisign key; the matching public key is built into the app.

- **Where it lives:** in GitHub as the secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, read by the release workflow, and on the owner's Mac as `~/.tauri/bbarit-fork.key` (password-protected). GitHub never shows a stored secret again, so it does not count as a backup.
- **Back it up:** keep the key file and its password in a second place off that Mac, such as a password manager or an encrypted disk. Never commit either one.
- **If the key or its password is lost:** existing installs can no longer update automatically, because they reject anything signed with a new key. Users have to download and reinstall a build that carries the new public key.
- **If the key leaks:** treat it as compromised, remove it from GitHub, and ship a build with a new key. Existing installs keep trusting the old key until they are reinstalled.

## Reporting a vulnerability

Report vulnerabilities privately through the repository's private vulnerability reporting feature when available, or contact the maintainers privately through their GitHub profile. Do not post credentials, private captures, or exploit details in a public issue. Include the affected revision, platform, minimal reproduction, and expected/actual behavior with sensitive values removed.

No security support lifetime or completed independent security audit is claimed by this source release.
