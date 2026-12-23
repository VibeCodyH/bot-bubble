# Bot Bubble

[![Sponsor](https://img.shields.io/badge/Sponsor-GitHub-ea4aaa)](https://github.com/sponsors/VibeCodyH) [![Ko-fi](https://img.shields.io/badge/Tip-Ko--fi-ff5e5b)](https://ko-fi.com/vibecody)

A small floating dot for your AI bots. Click it and a chat bubble opens with the real bot, your real threads, and the bot's own input bar. Drag it anywhere, lock it in place, and see an unread badge when a bot replies while the bubble is closed.

It works with the bot products themselves, not their APIs, so it runs on the subscriptions you already pay for. Works with Dots, Muse, Grok Bot, Gemini Agent, ChatGPT, Claude, Gemini and other chat sites, plus agent CLIs like Claude Code and Codex.

<p>
  <img src="docs/muse.png" alt="The bubble open on Muse, signed in, showing a weather question and Muse's reply" width="300">
  <img src="docs/codex.png" alt="The bubble open on the Codex CLI tab, answering a git question" width="300">
</p>
<p>
  <img src="docs/settings.png" alt="Settings window listing five bots" width="480">
</p>

| Type | What the bubble shows | Examples |
|------|-----------------------|----------|
| `web` | The bot's own web app, signed in as you, in a persistent session | Dots, Muse, Grok Bot, Gemini Agent |
| `app` | The vendor's own desktop app window, parked over the bubble | Grok Bot (desktop app) |
| `cli` | A chat view over an agent CLI on your subscription login | Claude Code, Codex, Grok Build, Muse Code |

## Install

**From source:** needs Node.js and npm.

```bash
git clone https://github.com/VibeCodyH/bot-bubble.git
cd bot-bubble
npm install
./bin/bot-bubble
```

To build the AppImage yourself, run `npm run dist`. It lands in `dist/`. macOS and Windows builds are covered under [Platforms](#platforms).

## Use

- **Click** the dot to open or close the bubble. **Esc** closes it.
- **Drag** the dot to move it. **Right-click** it for a menu: switch bots, New chat or Reload, Lock position, Settings, Quit.
- Run the app again while it's running to toggle the bubble, so you can bind it to a hotkey. `--settings` opens Settings, and `--open=<bot id>` opens the bubble on that bot.
- The position, lock state, active bot, and CLI threads are saved in `~/.local/share/bot-bubble/state.json`.

## Configure

Open **Settings** from the gear in the bot bar, the right-click menu, or `--settings`. Add, remove, reorder and rename bots, sign a web bot out, or clear a CLI conversation. Under **General**, pick a **Default bot** the bubble always opens on, or hide the **bot bar** so the dot opens straight into that bot. Changes apply immediately.

**Avatars:** a web bot's dot shows the bot's own avatar, animation included, copied from its page in your signed-in session. Change the avatar in the bot and the dot follows. That works for round video or image avatars, for faces a page draws live (Gemini Agent's), and for sprite-sheet pets: Bot Bubble animates the sheet itself, so the pet idles, blinks, and turns its head toward your cursor. Any bot can use a custom image instead.

Everything is stored in `~/.config/bot-bubble/config.json` if you'd rather edit by hand. Each bot needs an `id` (letters, digits, `-` or `_`), a `label` and a `type`:

```json
{
  "active": "dots",
  "providers": [
    { "id": "dots", "label": "Dots", "type": "web", "url": "https://chatgpt.com/dots" },
    { "id": "muse", "label": "Muse", "type": "web", "url": "https://muse.ai" },
    { "id": "grokbot", "label": "Grok Bot", "type": "web", "url": "https://grok.com/bot", "loadWidth": 768 },
    { "id": "gemini-agent", "label": "Gemini Agent", "type": "web", "url": "https://gemini.google.com/agent", "browser": true },
    { "id": "claude", "label": "Claude Code", "type": "cli", "agent": "claude" },
    { "id": "codex", "label": "Codex", "type": "cli", "agent": "codex" },
    { "id": "grok", "label": "Grok Build", "type": "cli", "agent": "grok" },
    { "id": "musecode", "label": "Muse Code", "type": "cli", "agent": "muse" }
  ]
}
```

`avatar` is optional and takes a list of image paths. The first one that exists is used. A web bot whose page stays blank in a narrow window can set `loadWidth` to the width it needs. The page then loads as if the window were that wide, and gets the real width once it has loaded. In real-browser mode this needs Brave or Chromium. `"browser": true` runs a web bot in a real browser window, described below. An `app` bot can set `"park": false` to get an Open button instead of having its window parked.

If Bot Bubble can't read the file, say after a typo in a hand edit, it starts with the default bots and keeps yours next to it as `config.json.broken-<time>`.

## How it works

- **Web bots** each get their own persistent Chromium session, so you sign in once per bot. They stay loaded in the background so a reply can light the badge before you open them. The badge comes from the page's own web notifications or from a reply streaming into a hidden page. Nothing is site-specific. Microphone and notification permissions are granted only to the bot's own site.
- **Real-browser mode** (per web bot, in Settings) is for bots whose sign-in refuses embedded browsers. Google sign-in does this on purpose, so an account that only signs in with Google can't log in inside the bubble. The Gemini and Gemini Agent presets have it on already. The bot then runs in a real Brave, Chromium or Chrome app window with its own profile. With Brave or Chromium, a small extension in that private profile reports replies and the bot's avatar back to Bot Bubble over a token-protected loopback connection, so unread badges and avatars still work and Esc closes the bubble. On Hyprland the browser starts hidden along with Bot Bubble, so a reply can light the badge before you first open that bot. Branded Chrome refuses command-line extensions, so it's the fallback: sign-in works, no extras.
- **Desktop apps** (`app` bots, like the Grok Bot desktop app) run as themselves. Bot Bubble starts the app if it isn't running, finds its main window by executable, and parks it over the bubble the same way as real-browser mode. It never closes the app: when you quit Bot Bubble or turn parking off, the window goes back to a normal workspace. Parking needs Hyprland for now; elsewhere the tab shows an Open button.
- **CLI agents** run headless in an empty folder under `~/.local/share/bot-bubble/workspace/`, and none of them can write. Claude Code and Grok Build get no tools at all. Codex runs in its read-only sandbox and Muse Code with writes disabled, so those two can still read files on disk. Images are sent as images. Other text files are inlined up to 100 KB.
- **Hyprland:** Wayland doesn't let a window position or pin itself, so on Hyprland Bot Bubble asks the compositor directly over its IPC socket. It registers a runtime window rule (float, pin, no border, no blur) and moves itself with dispatchers. Nothing is written to your Hyprland config. A Hyprland reload drops the rule, so Bot Bubble puts it back.

## Platforms

Developed on Fedora 44 with Hyprland 0.56 (Lua config). Reports and fixes for other setups are welcome.

| Platform | State |
|----------|-------|
| Hyprland 0.55+ | Full support, including real-browser window parking. |
| macOS 26 (Apple silicon) | Checked: the dot stays on top, the bubble opens, dragging and web bots work. |
| Windows 10 | Checked: the dot stays on top, the bubble opens, dragging and web bots work, and real-browser windows park over the bubble. |
| Older Hyprland, X11 | The dot uses Electron's own always-on-top and positioning. Untested. |
| GNOME, KDE and other Wayland compositors | The dot shows, but the compositor decides where. Position isn't restored. Untested. |

macOS and Windows builds aren't signed yet, so Gatekeeper and SmartScreen will warn on first launch. Build them with `npm run dist:mac` on a Mac or `npm run dist:win` on Windows.

Real-browser mode looks for Brave, Chromium or Chrome on your `PATH` on Linux, and in the standard install folders on macOS and Windows (untested on macOS). On Hyprland and Windows, Bot Bubble parks that window over the bubble, keeps it on top, and hides it when the bubble closes. Elsewhere it opens in its own browser window over the bubble, but Bot Bubble can't pin it or hide it.

## Status

v0.1. Dictation and voice come from each web bot's own input bar. CLI agents have none yet.

Grok Bot opens on grok.com, which has no address for your Bot, so the bubble lands on Grok with your Bots in the sidebar. To open one directly, sign in first, then paste its address (`https://grok.com/bot/...`) into the bot's Address in Settings. Signed out, a Bot's address shows Page not found. The dot draws the Bot's avatar itself, with its shape and color taken from the Grok Bot desktop app when it's installed. The **Grok Bot (desktop app)** preset parks the desktop app instead. Use it if you'd rather run the desktop app. It has no unread badge yet.

Gemini Agent needs a Google account that has the agent, which Google offers in the US, Canada, Australia and South Korea so far. Open the bot and sign in once in its window. Until you do, the window shows the ordinary Gemini chat.

## Support

Bot Bubble is free software. If it's useful to you:

- [Sponsor on GitHub](https://github.com/sponsors/VibeCodyH)
- [Leave a tip on Ko-fi](https://ko-fi.com/vibecody)

## License

[GPL-3.0](LICENSE). You can use, change and share it. If you distribute a modified version, you have to share its source under the same license.

## Not affiliated

Bot Bubble is an independent project. It isn't made, endorsed or supported by OpenAI, Meta, xAI, Anthropic, Google or any other company whose bots it works with. Product names belong to their owners and are used only to say what Bot Bubble works with.
