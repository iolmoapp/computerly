<p align="center">
  <img src="assets/icon.png" alt="Computerly" width="96" height="96" />
</p>

<h1 align="center">Computerly</h1>

<p align="center">
  Standalone, zero-runtime-dependency <strong>Model Context Protocol (MCP)</strong> server with native accessibility helpers for <strong>macOS</strong> (<code>AXUIElement</code> + <code>AXUIElementCopyMultipleAttributeValues</code> + <code>ScreenCaptureKit</code>), <strong>Windows</strong> (UIA <code>IUIAutomationCacheRequest</code>), <strong>Linux</strong> (AT-SPI2 <code>Cache.GetItems</code>), <strong>Android</strong> (<code>AccessibilityService</code> APK + persistent <code>UiAutomation</code> DEX with TalkBack prefetch batching), and managed CDP browser automation.
</p>

![Computerly Hero](assets/hero.png)

Works with any MCP-capable agent harness (Paseo, Pi, Claude Code, Codex, OpenCode, Antigravity, Gem CLI, Cursor, etc.) over standard stdio JSON-RPC.

## Features

- **Native macOS Helper (`~/Applications/Computerly.app`)**: Compiled locally from Swift (`dev.iolmoapp.computerly`), signed with a persistent local signing identity (`Computerly Local Signing`), and exposed over a local Unix domain socket (`~/Library/Caches/computerly/bridge.sock`).
- **11 MCP Tools**:
  - `find_roots` — list controllable windows, sheets, dialogs, popovers, menus, and browser pages (`@r` refs)
  - `observe_ui` — capture a bounded semantic/visual/fused UI outline (`@e` refs + `stateId`)
  - `search_ui` — search cached outlines by text, role, or capability
  - `expand_ui` — expand a specific `@e` subtree
  - `inspect_ui` — inspect exact attributes, frame, and capabilities of an `@e` node
  - `act_ui` — execute checked clicks, presses, text entry, keystrokes, scrolls, drags, and mouse moves with optional `expect` post-conditions
  - `read_text` — paginate long UI text (`@e`) or truncated output (`@o`)
  - `wait_for` — wait for a UI element/condition to appear or disappear
  - `launch_browser` / `navigate_browser` / `evaluate_browser` — managed Chrome/Helium CDP browser automation
- **Zero Runtime Dependencies**: Runs directly on Node.js 22+ using native TypeScript stripping.

## Quick Start (macOS)

Requires Node.js `>=22.12` and Xcode Command Line Tools (`xcrun swiftc`).

```bash
git clone https://github.com/iolmoapp/computerly.git
cd computerly
npm run setup
```

`npm run setup` compiles `native/macos/*.swift`, creates/reuses a persistent local code-signing identity in your login keychain, assembles and signs `~/Applications/Computerly.app`, and registers it with LaunchServices.

### Grant macOS Permissions

Because `Computerly.app` is a dedicated helper bundle (`dev.iolmoapp.computerly`), grant it access once in **System Settings → Privacy & Security**:

1. **Accessibility** — toggle `Computerly` on
2. **Screen & System Audio Recording** — toggle `Computerly` on

Run `computerly permissions` to pre-register `Computerly.app` in both System Settings panes and inspect live permission status, or `computerly status` to inspect daemon diagnostics.

### MCP Configuration

Add to your MCP client config (e.g. `~/.agents/mcps/mcp.json`):

```json
{
  "mcpServers": {
    "computerly": {
      "command": "node",
      "args": ["--no-warnings", "/path/to/computerly/bin/computerly-mcp.mjs"],
      "timeout": 75
    }
  }
}
```

## CLI

- `computerly setup` — compile, sign, and install `~/Applications/Computerly.app`
- `computerly status` — check daemon status, protocol version, and macOS permissions
- `computerly permissions` — pre-register `Computerly.app` with TCC and print permission status
- `computerly mcp` — run the stdio MCP server
- `computerly build` — build native helper binary (`--arch arm64|x64|universal`)

## Android (Embedded in Paseolly & USB ADB)

Computerly ships a shared zero-dependency Android accessibility bridge using Android's TalkBack prefetch batching (`FLAG_PREFETCH_DESCENDANTS_BREADTH_FIRST | FLAG_PREFETCH_SIBLINGS`):

1. **On-Device Paseolly (`com.paseolly.app`)** — zero extra APK, zero root, zero USB, zero Shizuku:
   - Paseolly embeds `ComputerlyAccessibilityService` (`127.0.0.1:17421`), bundles Computerly MCP, and auto-registers `computerly` for all 6 AI providers on startup.
   - Enable **Paseolly Computerly** once in **Android Settings → Accessibility** (one tap from Paseolly's **Phone Control** card).
2. **USB / Shizuku (`android-bridge.dex`)**:
   - Build with `computerly build --platform android` (`prebuilt/android/android-bridge.dex`).
   - Control a USB-connected phone from macOS/Linux/Windows with `COMPUTERLY_PLATFORM=android COMPUTERLY_ANDROID_MODE=adb computerly mcp` (persistent `UiAutomation` over `app_process` with `FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES`).

## Configuration

Optional JSON configuration is loaded from:
1. `~/.config/computerly/config.json`
2. `<cwd>/.computerly.json`
3. Environment overrides:
   - `COMPUTERLY_PLATFORM=macos|windows|linux|android`
   - `COMPUTERLY_ANDROID_MODE=auto|service|adb|shizuku`
   - `COMPUTERLY_ANDROID_SERIAL=<adb-serial>`
   - `COMPUTERLY_ANDROID_HOST=127.0.0.1` / `COMPUTERLY_ANDROID_PORT=17421`
   - `COMPUTERLY_BROWSER_USE=true|false`
   - `COMPUTERLY_HEADLESS=true|false`
   - `COMPUTERLY_CURSOR_OVERLAY=true|false`
   - `COMPUTERLY_MANAGED_BROWSER=chrome|helium`
   - `COMPUTERLY_HELPER_APP_PATH=/custom/path/Computerly.app`
   - `COMPUTERLY_SOCKET_PATH=/custom/path/bridge.sock`
   - `COMPUTERLY_CDP_PORT=9222`

## License

MIT License — Copyright (c) 2026 Olmo Pallaroni.
Portions derived from `pi-computer-use` (Copyright (c) 2026 Zane Chee, MIT License). See [LICENSE](./LICENSE).
