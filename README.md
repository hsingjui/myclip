<p align="center">
  <img src="./assets/icon.svg" width="112" alt="MyClip application icon">
</p>

<h1 align="center">MyClip</h1>

<p align="center">A lightweight, native, local-first cross-platform clipboard manager built with NSH and Rust.</p>

<p align="center">
  <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/hsingjui/myclip/actions/workflows/ci.yml"><img src="https://github.com/hsingjui/myclip/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="https://github.com/hsingjui/myclip/releases"><img src="https://img.shields.io/github/v/release/hsingjui/myclip?style=flat-square&label=Release" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows-4B5563?style=flat-square" alt="Platform: macOS | Windows">
  <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/Rust-2024-3776AB?style=flat-square" alt="Rust 2024 edition"></a>
  <a href="https://nsh.dev/"><img src="https://img.shields.io/badge/nsh-0.10.0-3776AB?style=flat-square" alt="nsh 0.10.0"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-4B5563?style=flat-square" alt="Apache-2.0 License"></a>
</p>

MyClip runs quietly in the background, captures your clipboard history locally, and pops up right next to your caret or cursor on a global shortcut so you can search and paste without breaking flow.

## Highlights

| Highlight                   | Details                                                                                                                                                                                                                                      |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native UI, zero WebView     | Built with [NSH](https://nsh.dev/) (TSX + TypeScript) and a Rust native module (`nshm`) for low memory footprint and instant startup, with light/dark themes and native blur / liquid glass backdrops.                                       |
| Full-format capture         | Records plain text, rich text (HTML / RTF), images (with thumbnails), and file lists, with auto-deduplication, pinning, category filtering, and quick preview.                                                                               |
| Caret-aware auto-paste      | Opens near the active text caret or mouse pointer, restores focus to the previous app, and pastes directly. Supports stripping URL tracking parameters (`utm_*`, `fbclid`, `spm`), trimming whitespace, and plain-text paste.                |
| Instant & pinyin search     | Type to search immediately using SQLite FTS5 plus an in-memory hot cache, supporting English, Chinese text, full pinyin, and pinyin initials.                                                                                                |
| Local-first privacy         | All history stays in local SQLite. Automatically skips password-manager and concealed markers (`ConcealedType`, `TransientType`, `ExcludeClipboardContentFromMonitorProcessing`), with pause-recording and configurable auto-cleanup limits. |
| Complete desktop experience | Tray / menu bar resident, launch at login, English / 简体中文 localization, and signed in-app auto-updates (including an optional Nightly channel).                                                                                          |

## Download

Download the latest release (or daily Nightly build) from [GitHub Releases](https://github.com/hsingjui/myclip/releases):

| Platform                  | Asset                                  | Notes                                                 |
| ------------------------- | -------------------------------------- | ----------------------------------------------------- |
| **Windows (x64)**         | `MyClip-v*-windows-x64-setup.exe`      | Installer with in-app auto-update support             |
| **Windows (x64)**         | `MyClip-Portable-*-windows-x86_64.zip` | Portable build; extract to a dedicated folder and run |
| **macOS (Apple Silicon)** | `MyClip-v*-macos-arm64.dmg`            | Open the DMG and drag MyClip into Applications        |

<details>
<summary><strong>macOS first-launch notes (Gatekeeper & Accessibility)</strong></summary>

1. **Unnotarized build warning**: If a release is not signed and notarized with an Apple Developer ID, verify it comes from this repository's Releases page, then remove the quarantine flag:

   ```sh
   xattr -rd com.apple.quarantine /Applications/MyClip.app
   ```

2. **Auto-paste permission**: Auto-pasting on macOS requires Accessibility permission (**System Settings → Privacy & Security → Accessibility**). An onboarding guide walks you through setup on first launch. Without it, selecting an item still copies it to the clipboard so you can press <kbd>⌘</kbd> + <kbd>V</kbd>.

</details>

## Keyboard Shortcuts

| Action                                                                                                  | macOS                                                                 | Windows                                                                  |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Open quick menu / cycle category when open (customizable)                                               | <kbd>⌘</kbd> + <kbd>⇧</kbd> + <kbd>V</kbd>                            | <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>V</kbd>                        |
| Move selection up / down                                                                                | <kbd>↑</kbd> / <kbd>↓</kbd>                                           | <kbd>↑</kbd> / <kbd>↓</kbd>                                              |
| Enter preview / go back one level (browse mode)                                                         | <kbd>→</kbd> / <kbd>←</kbd>                                           | <kbd>→</kbd> / <kbd>←</kbd>                                              |
| Next / previous page                                                                                    | <kbd>Tab</kbd> / <kbd>⇧</kbd> + <kbd>Tab</kbd>                        | <kbd>Tab</kbd> / <kbd>Shift</kbd> + <kbd>Tab</kbd>                       |
| Paste or copy the selected item (the processed result if it is the only one in the open detail preview) | <kbd>Enter</kbd>                                                      | <kbd>Enter</kbd>                                                         |
| Toggle plain-text / original-format paste                                                               | <kbd>⇧</kbd> + <kbd>Enter</kbd>                                       | <kbd>Shift</kbd> + <kbd>Enter</kbd>                                      |
| Quick-activate item 1–10 on current page                                                                | <kbd>1</kbd>–<kbd>0</kbd> or <kbd>⌘</kbd> + <kbd>1</kbd>–<kbd>0</kbd> | <kbd>1</kbd>–<kbd>0</kbd> or <kbd>Ctrl</kbd> + <kbd>1</kbd>–<kbd>0</kbd> |
| Focus item 1–10 without pasting                                                                         | <kbd>⌥</kbd> + <kbd>1</kbd>–<kbd>0</kbd>                              | <kbd>Alt</kbd> + <kbd>1</kbd>–<kbd>0</kbd>                               |
| Copy selected item only                                                                                 | <kbd>⌘</kbd> + <kbd>C</kbd>                                           | <kbd>Ctrl</kbd> + <kbd>C</kbd>                                           |
| Pin / unpin selected item                                                                               | <kbd>⌘</kbd> + <kbd>P</kbd>                                           | <kbd>Ctrl</kbd> + <kbd>P</kbd>                                           |
| Preview / delete selected item (browse mode)                                                            | <kbd>Space</kbd> / <kbd>Delete</kbd>                                  | <kbd>Space</kbd> / <kbd>Delete</kbd>                                     |
| Live search                                                                                             | Start typing or <kbd>⌘</kbd> + <kbd>F</kbd>                           | Start typing or <kbd>Ctrl</kbd> + <kbd>F</kbd>                           |
| Clear search / close menu                                                                               | <kbd>Esc</kbd>                                                        | <kbd>Esc</kbd>                                                           |

## Architecture

UI, state management, and desktop workflows live in TypeScript and TSX. The Rust `nshm` crate (`ext/myclip-core`) only handles native capabilities that TypeScript cannot reliably implement on its own: multi-format clipboard watching via [clipboard-rs](https://github.com/ChurchTao/clipboard-rs), SQLite storage with an in-memory hot search cache, caret/window positioning, focus restoration, auto-paste, and system hotkeys.

| Path               | Contents                                                                |
| ------------------ | ----------------------------------------------------------------------- |
| `App.tsx`          | NSH application entry point, window declarations, and lifecycle         |
| `App.test.tsx`     | Headless end-to-end and UI tests                                        |
| `nsh.json`         | NSH manifest, theme tokens, capabilities, and native module config      |
| `locales/`         | English (`en.yml`) and Simplified Chinese (`zh.yml`) translations       |
| `src/core/`        | Pure TypeScript domain logic (history, search, settings, tray, updater) |
| `src/ui/`          | Native TSX views and components                                         |
| `ext/myclip-core/` | Rust `nshm` (`capture`, `hotkey`, `paste`, `platform`, `store`)         |

## Development

Requires a stable Rust toolchain, Node.js 22+, `pnpm`, and the [NSH CLI](https://nsh.dev/) (`0.10.0`).

| Command              | Purpose                                                         |
| -------------------- | --------------------------------------------------------------- |
| `pnpm install`       | Install formatting (`oxfmt`) and lint (`oxlint`) tooling        |
| `nsh run`            | Start the development host with hot reload                      |
| `nsh check`          | Type-check TSX and Rust, and sync `.nsh/types/myclip-core.d.ts` |
| `nsh test`           | Run headless UI tests and Rust unit tests                       |
| `pnpm check`         | Run `oxfmt --check`, `oxlint`, and `nsh check`                  |
| `pnpm hooks:install` | Enable local pre-commit checks from `.githooks/`                |

## Community

[linux.do](https://linux.do)

## License

MyClip is licensed under the [Apache License 2.0](./LICENSE).
