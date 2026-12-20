<p align="center">
  <img src="./assets/icon.svg" width="112" alt="MyClip 应用图标">
</p>

<h1 align="center">MyClip</h1>

<p align="center">轻量、原生、本地优先的跨平台剪贴板管理器，基于 NSH 与 Rust 构建。</p>

<p align="center">
  <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/hsingjui/myclip/actions/workflows/ci.yml"><img src="https://github.com/hsingjui/myclip/actions/workflows/ci.yml/badge.svg" alt="CI 状态"></a>
  <a href="https://github.com/hsingjui/myclip/releases"><img src="https://img.shields.io/github/v/release/hsingjui/myclip?style=flat-square&label=Release" alt="最新版本"></a>
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows-4B5563?style=flat-square" alt="支持平台：macOS | Windows">
  <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/Rust-2024-3776AB?style=flat-square" alt="Rust 2024 edition"></a>
  <a href="https://nsh.dev/"><img src="https://img.shields.io/badge/nsh-0.10.0-3776AB?style=flat-square" alt="nsh 0.10.0"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-4B5563?style=flat-square" alt="Apache-2.0 开源许可证"></a>
</p>

MyClip 在后台安静常驻，自动记录本地剪贴板历史；按下全局快捷键即可在文字光标或鼠标附近弹出菜单，即时搜索并自动粘贴回原应用，不打断输入心流。

## 核心特性

| 特性               | 说明                                                                                                                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 原生零 WebView     | 基于 [NSH](https://nsh.dev/zh-CN/docs/nshm/)（TSX + TypeScript）与 Rust 原生模块（`nshm`）构建，低占用、唤起迅速；支持浅色 / 深色主题与原生毛玻璃 / 液态玻璃背景材质。                              |
| 全格式自动记录     | 完整保存纯文本、富文本（HTML / RTF）、图片（含缩略图）与文件列表，支持自动去重、收藏置顶、分类筛选与快速预览。                                                                                      |
| 光标跟随与无感直贴 | 在文字光标或鼠标附近弹出，选择后自动恢复原窗口焦点并直接粘贴；内置清理链接追踪参数（如 `utm_*`、`fbclid`、`spm`）、去首尾空白及纯文本粘贴。                                                         |
| 即时检索与拼音搜索 | 输入即搜，结合 SQLite FTS5 全文索引与内存热缓存，支持中英文关键词以及中文全拼 / 首字母匹配。                                                                                                        |
| 本地优先与隐私保护 | 所有历史仅存储于本地 SQLite；自动跳过密码管理器及隐私标记内容（`ConcealedType`、`TransientType`、`ExcludeClipboardContentFromMonitorProcessing`），支持随时暂停记录及按时长 / 条数 / 容量自动清理。 |
| 完整桌面体验       | 托盘 / 菜单栏常驻、开机静默启动、简体中文 / English 双语界面、应用内签名自动更新（可选 Nightly 通道）。                                                                                             |

## 下载安装

前往 [GitHub Releases](https://github.com/hsingjui/myclip/releases) 下载对应平台安装包（同时提供每日自动构建的 Nightly 版本）：

| 平台                      | 文件                                   | 说明                                 |
| ------------------------- | -------------------------------------- | ------------------------------------ |
| **Windows (x64)**         | `MyClip-v*-windows-x64-setup.exe`      | 安装版，支持应用内自动更新           |
| **Windows (x64)**         | `MyClip-Portable-*-windows-x86_64.zip` | 便携版，解压到独立目录后运行         |
| **macOS (Apple Silicon)** | `MyClip-v*-macos-arm64.dmg`            | 打开 DMG，将 MyClip 拖入「应用程序」 |

<details>
<summary><strong>macOS 首次使用提示（安全拦截与辅助功能权限）</strong></summary>

1. **首次打开拦截**：若安装包未使用 Apple Developer ID 证书公证，确认来源为本仓库 Release 后，可在终端执行以下命令解除隔离属性：

   ```sh
   xattr -rd com.apple.quarantine /Applications/MyClip.app
   ```

2. **自动粘贴权限**：macOS 下的自动粘贴需要「系统设置 → 隐私与安全性 → 辅助功能」授权。首次启动时会弹出引导流程；未授权时选择记录仍会自动复制到剪贴板，按 <kbd>⌘</kbd> + <kbd>V</kbd> 即可粘贴。

</details>

## 快捷键

| 操作                                                     | macOS                                                                 | Windows                                                                  |
| -------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 唤起快捷菜单 / 已打开时循环切换分类（可自定义）          | <kbd>⌘</kbd> + <kbd>⇧</kbd> + <kbd>V</kbd>                            | <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>V</kbd>                        |
| 上下移动选中项                                           | <kbd>↑</kbd> / <kbd>↓</kbd>                                           | <kbd>↑</kbd> / <kbd>↓</kbd>                                              |
| 进入预览 / 返回上一级（浏览态）                          | <kbd>→</kbd> / <kbd>←</kbd>                                           | <kbd>→</kbd> / <kbd>←</kbd>                                              |
| 翻页（下一页 / 上一页）                                  | <kbd>Tab</kbd> / <kbd>⇧</kbd> + <kbd>Tab</kbd>                        | <kbd>Tab</kbd> / <kbd>Shift</kbd> + <kbd>Tab</kbd>                       |
| 粘贴或复制选中项（二级预览仅有一项时，使用处理后的内容） | <kbd>Enter</kbd>                                                      | <kbd>Enter</kbd>                                                         |
| 切换纯文本 / 原格式粘贴                                  | <kbd>⇧</kbd> + <kbd>Enter</kbd>                                       | <kbd>Shift</kbd> + <kbd>Enter</kbd>                                      |
| 快速执行当页第 1–10 项                                   | <kbd>1</kbd>–<kbd>0</kbd> 或 <kbd>⌘</kbd> + <kbd>1</kbd>–<kbd>0</kbd> | <kbd>1</kbd>–<kbd>0</kbd> 或 <kbd>Ctrl</kbd> + <kbd>1</kbd>–<kbd>0</kbd> |
| 仅定位当页第 1–10 项                                     | <kbd>⌥</kbd> + <kbd>1</kbd>–<kbd>0</kbd>                              | <kbd>Alt</kbd> + <kbd>1</kbd>–<kbd>0</kbd>                               |
| 仅复制到剪贴板                                           | <kbd>⌘</kbd> + <kbd>C</kbd>                                           | <kbd>Ctrl</kbd> + <kbd>C</kbd>                                           |
| 收藏 / 取消收藏                                          | <kbd>⌘</kbd> + <kbd>P</kbd>                                           | <kbd>Ctrl</kbd> + <kbd>P</kbd>                                           |
| 预览 / 删除选中项（浏览态）                              | <kbd>Space</kbd> / <kbd>Delete</kbd>                                  | <kbd>Space</kbd> / <kbd>Delete</kbd>                                     |
| 即时搜索                                                 | 直接键入字符或 <kbd>⌘</kbd> + <kbd>F</kbd>                            | 直接键入字符或 <kbd>Ctrl</kbd> + <kbd>F</kbd>                            |
| 清空搜索 / 关闭窗口                                      | <kbd>Esc</kbd>                                                        | <kbd>Esc</kbd>                                                           |

## 技术架构

UI、状态管理与桌面交互优先由 TypeScript + TSX 实现；Rust `nshm`（`ext/myclip-core`）仅封装 TS 无法可靠完成的底层系统能力：基于 [clipboard-rs](https://github.com/ChurchTao/clipboard-rs) 的多格式监听、SQLite 存储与内存热缓存搜索、光标/窗口定位、焦点恢复、自动粘贴及系统级热键。

| 路径               | 内容                                                                 |
| ------------------ | -------------------------------------------------------------------- |
| `App.tsx`          | NSH 应用入口、窗口声明与生命周期                                     |
| `App.test.tsx`     | 无头端到端与 UI 测试                                                 |
| `nsh.json`         | NSH 应用配置、主题变量、权限与原生模块声明                           |
| `locales/`         | 中英文多语言资源（`zh.yml` / `en.yml`）                              |
| `src/core/`        | 纯 TS 业务层（历史、搜索、设置、托盘与自动更新）                     |
| `src/ui/`          | TSX 原生界面视图与组件                                               |
| `ext/myclip-core/` | Rust `nshm`（`capture` / `hotkey` / `paste` / `platform` / `store`） |

## 本地开发

环境要求：Rust（stable）、Node.js 22+、`pnpm`、[NSH CLI](https://nsh.dev/)（`0.10.0`）。

| 命令                 | 用途                                                     |
| -------------------- | -------------------------------------------------------- |
| `pnpm install`       | 安装格式化（`oxfmt`）与代码检查（`oxlint`）工具          |
| `nsh run`            | 启动开发宿主（支持热更新）                               |
| `nsh check`          | 类型检查 TSX / Rust 并同步 `.nsh/types/myclip-core.d.ts` |
| `nsh test`           | 运行无头测试与 Rust 单元测试                             |
| `pnpm check`         | 执行格式检查、`oxlint` 与 `nsh check`                    |
| `pnpm hooks:install` | 启用 `.githooks/` 中的本地 pre-commit 钩子               |

## 社区

[linux.do](https://linux.do)

## 开源许可证

MyClip 使用 [Apache License 2.0](./LICENSE) 开源。
