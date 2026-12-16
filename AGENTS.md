# MyClip

MyClip 是一款轻量、原生、本地优先的跨平台剪贴板管理器，交互体验参考 CleanClip，优先支持 macOS 和 Windows。

## 项目需求

- 后台常驻，自动监听并保存剪贴板历史，支持文本、图片、富文本和文件。
- 通过全局快捷键在鼠标附近唤起剪贴板窗口，支持键盘、鼠标操作和实时搜索。
- 选择历史记录后自动粘贴到原应用的输入位置，尽可能保持原有焦点和输入状态。
- 支持历史记录管理、去重、收藏及快捷键设置。
- 界面简洁流畅，注重低资源占用、响应速度和本地数据隐私。

## 技术栈

- **NSH + TSX**：原生 UI，不使用 WebView。
- **TypeScript**：优先实现业务逻辑、状态管理、数据存储及桌面交互。
- **Rust + nshm**：仅补充 TS 无法可靠实现的系统能力，如剪贴板监听、鼠标定位、焦点恢复及自动粘贴。
- **clipboard-rs**：用于跨平台剪贴板监听及完整格式读写。

优先使用 NSH 官方 API 和现有 nshm，尽可能减少自行编写的 Rust 代码。

参考：[NSH nshm](https://nsh.dev/zh-CN/docs/nshm/) · [clipboard-rs](https://github.com/ChurchTao/clipboard-rs)
