# MyClip 技术设计

覆盖存储、采集、历史清理、选择窗口、粘贴、macOS 授权、设置、原生接口和实施计划。界面规范见 `docs/design.md`。

依据：NSH 官方文档（`nsh`、`nsh/desktop`、标准模块、nshm）与 clipboard-rs。标注「待验证」的条目尚未在真机上跑过。

## 1. 能力边界：NSH 自带什么，Rust 补什么

| 需求                                 | NSH 自带                                                        | 结论                                                      |
| ------------------------------------ | --------------------------------------------------------------- | --------------------------------------------------------- |
| SQLite                               | 无（`Storage` 是 5 MB 的 KV，`fs/promises` 单次写入上限 8 MiB） | Rust：`rusqlite`（bundled），与官方示例 Disktree 同一做法 |
| 监听剪贴板变化、RTF、写回文件列表    | `Clipboard` 只有读写文本 / HTML / 图片、读文件，没有变化事件    | Rust：clipboard-rs                                        |
| 全局快捷键                           | `GlobalShortcut.register`（系统保留键如 Win+V 会失败）          | TS；Win+V 由 Rust 键盘钩子                                |
| 弹出窗口、定位、失焦关闭             | `<Window kind="popup">`、`setBounds`、`displays()`              | TS                                                        |
| 鼠标屏幕坐标、文本光标位置           | 无                                                              | Rust                                                      |
| 记录 / 恢复前台应用、模拟 Cmd/Ctrl+V | 无                                                              | Rust                                                      |
| 托盘、开机自启、单实例、退出模式     | `Tray`、`Application`                                           | TS                                                        |
| 设置项（快捷键、清理规则等）         | `Storage`                                                       | TS（清理规则同步给 Rust）                                 |
| 辅助功能授权检测、拖图标授权         | 无                                                              | Rust（仅 macOS）                                          |

分工：Rust（`ext/myclip-core`）负责「采集 → 入库 → 查询 → 写回剪贴板 → 模拟粘贴」，这样图片字节不用经过 JS；TS 负责窗口、选择、搜索输入、设置。

## 2. 存储

### 2.1 位置

```text
${dataDir}/
├── myclip.db          SQLite，WAL，PRAGMA user_version 做迁移
├── blobs/ab/<sha256>  大内容（图片原图、超过 64 KB 的 HTML/RTF/文本）
└── thumbs/<sha256>.png 图片缩略图（列表直接用 file: URL 显示）
```

### 2.2 表结构

```sql
CREATE TABLE clips (
  id            INTEGER PRIMARY KEY,
  kind          TEXT NOT NULL,          -- text | rich | image | files
  hash          TEXT NOT NULL UNIQUE,   -- 去重键
  preview       TEXT NOT NULL,          -- 列表显示的前 ~200 字 / 文件名
  search_text   TEXT NOT NULL,          -- 参与搜索的文本，上限 100 KB
  byte_size     INTEGER NOT NULL,
  meta          TEXT,                   -- JSON：图片宽高、文件数等
  source_app    TEXT,                   -- bundle id / exe 名
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER NOT NULL,       -- 排序键；重复复制、粘贴时更新
  use_count     INTEGER NOT NULL DEFAULT 0,
  pinned_at     INTEGER                 -- 非空即收藏
);
CREATE INDEX clips_order ON clips (last_used_at DESC, id DESC);

-- 一条记录的多种格式，粘贴时全部写回
CREATE TABLE clip_formats (
  clip_id   INTEGER NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
  format    TEXT NOT NULL,              -- text/plain | text/html | text/rtf | image/png
  data      BLOB,                       -- 小内容内联
  blob_path TEXT,                       -- 大内容走 blobs/
  size      INTEGER NOT NULL,
  PRIMARY KEY (clip_id, format)
);

-- 复制的文件与文件夹：只存引用
CREATE TABLE clip_files (
  clip_id INTEGER NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
  idx     INTEGER NOT NULL,             -- 保持复制时的顺序
  path    TEXT NOT NULL,
  name    TEXT NOT NULL,
  is_dir  INTEGER NOT NULL,
  size    INTEGER,                      -- 文件夹为 NULL，不递归统计
  mtime   INTEGER,
  PRIMARY KEY (clip_id, idx)
);

CREATE VIRTUAL TABLE clips_fts USING fts5(
  search_text, content='clips', content_rowid='id', tokenize='trigram'
);
```

- 搜索用 FTS5 `trigram`：支持中文子串匹配；关键字不足 3 个字符时退回 `LIKE`。
- blob 按内容哈希命名，删除记录时若无其他记录引用再删文件。
- `clips_fts` 是外部内容表，由 `clips` 上的 insert / update / delete 触发器同步。
- 连接：Rust 里一个写连接（采集、清理、删除都在同一个后台线程串行执行）+ 一个只读连接给列表查询，WAL 下互不阻塞；所有接口都是 `async`，不占 UI 线程。
- 迁移：`PRAGMA user_version` 记版本号，启动时按顺序执行未跑过的迁移脚本，整个过程在一个事务里。

### 2.3 文件与文件夹

- **只存路径，不拷贝内容**。原因：大小不可控、文件夹要递归、占用磁盘、隐私；粘贴的语义本来就是「把这些文件再放上剪贴板」。
- 一次复制多个文件 / 文件夹 = 一条 `files` 记录 + N 行 `clip_files`。
- `hash` = 有序路径列表的 SHA-256；`preview` = `名称` 或 `名称 等 N 项`；`search_text` = 所有名称与路径。
- 打开窗口时对可见行做 `exists` 检查，失效项置灰；粘贴时只写回仍存在的路径，全部失效则禁止粘贴。
- 粘贴：clipboard-rs `set_files` 写回（macOS 文件 URL / Windows `CF_HDROP`）再模拟粘贴。访达 / 资源管理器里是复制文件，编辑器和聊天窗口里是插入附件或路径。附加操作「粘贴为路径文本」。
- Windows 的「剪切」（Preferred DropEffect = move）按复制处理。
- 不考虑 Mac App Store 沙箱（那需要 security-scoped bookmark）。

### 2.4 采集流程

1. clipboard-rs watcher 线程收到变化，等 50 ms 合并连发。
2. 跳过：自己写回的内容（写回时附带自定义格式标记）；密码管理器标记的内容（macOS `org.nspasteboard.ConcealedType` / `TransientType`，Windows `ExcludeClipboardContentFromMonitorProcessing`）。
3. 判定种类，优先级 `files > image > rich > text`（访达复制文件时同时带有文件名文本和图标图片，所以 files 最先）。
4. 读出全部可保存格式，算 `hash`：text 取纯文本；rich 取纯文本 + HTML；image 取 PNG 字节；files 取路径列表。
5. 事务内 upsert：`hash` 已存在则只更新 `last_used_at`（置顶），否则插入并写 blob、生成缩略图。
6. 单条超过大小上限（默认图片 20 MB）时不入库；入库后按 2.5 清理。
7. 向 TS 发 `change` 事件。

托盘菜单提供「暂停记录」开关，暂停期间 watcher 收到变化直接丢弃。按应用排除（不记录某些应用的复制）不在第一版。

### 2.5 历史清理

**自动清理**（三条规则都可在设置里改，收藏的记录不参与）：

| 规则     | 默认                                             | 依据                                              |
| -------- | ------------------------------------------------ | ------------------------------------------------- |
| 保留时长 | 30 天（可选 1 天 / 7 天 / 30 天 / 90 天 / 永久） | `last_used_at`，重复复制或粘贴过会续期            |
| 条数上限 | 1000 条                                          | 超出时删 `last_used_at` 最早的                    |
| 占用上限 | 1 GB                                             | 所有记录 `byte_size` 之和，超出时同样从最早的删起 |

触发时机：

- 每次入库后只检查条数和占用（两个聚合查询，开销小）。
- 启动时和之后每小时检查一次保留时长。
- 选择窗口打开期间不清理，避免列表在眼前变化。

**手动清理**：

- 单条删除（右键 / 快捷键）。
- 设置里「清空历史」：可选最近 1 小时 / 今天 / 全部，默认保留收藏，另有勾选项连收藏一起清。
- 清空全部时，如果系统剪贴板当前内容就是被删的记录，一并清空系统剪贴板。

**删除一条记录实际做什么**：

1. 一个事务内删 `clips` 行，`clip_formats`、`clip_files` 级联删除，触发器同步删 `clips_fts`。
2. 事务提交后删它的 blob 和缩略图文件。blob 按内容 sha256 命名，可能被多条记录共用，删文件前先查是否还有 `clip_formats.blob_path` 引用。
3. 先删库再删文件：中途崩溃只会留下无引用的文件，不会出现记录指向不存在的文件。启动时扫一遍 `blobs/` 和缩略图目录，删掉库里没有引用的文件。

**库文件空间与隐私**：

- `PRAGMA auto_vacuum = INCREMENTAL`（建库时设定），批量清理后执行 `incremental_vacuum` 把空间还给磁盘。
- `PRAGMA secure_delete = ON`：删除时把原数据页清零，删掉的密码等内容不会残留在库文件里。
- 清理后做一次 WAL checkpoint（TRUNCATE），避免已删内容留在 `-wal` 文件里。

**文件 / 文件夹记录**：原路径失效时不自动删除（可能只是外接盘没挂载），只置灰，按上面的规则自然淘汰。

## 3. 选择窗口与粘贴

### 3.1 应用形态

- 常驻后台：`Application.setQuitMode("explicit")`、`Tray`、单实例、`setLaunchAtLogin`；macOS 用 `nsh.json` 的 `macos.infoPlist.LSUIElement` 隐藏 Dock 图标。
- 选择窗口启动时创建一次并保持隐藏，每次只做 `setBounds` + `show`，避免每次建窗的延迟。

```tsx
<Window
	id="picker"
	kind="popup"
	frame="none"
	level="floating"
	workspaces="all"
	activate={false}
	focusable={isSearchMode}
	taskbar={false}
	closeOnEscape={false}
	closeOnBlur={false}
	defaultSize={{ width: 360, height: 480 }}
/>
```

高度按 10 行 + 搜索框 + 分类栏定，上面的数值是占位，做界面时再定。Windows 浏览态必须同时设 `focusable={false}`（否则仅 `activate={false}` 点击时仍会抢焦点，见 7.1 V1），进入搜索态时动态切为 `true` 再 `focus()`。

### 3.2 唤起

1. 快捷键默认 `mod+shift+v`，可在设置里改。普通组合键用 `GlobalShortcut.register`，返回 `false`（被占用）时提示。
2. **Windows 支持设为 Win+V**：系统剪贴板历史占用它，`RegisterHotKey` 会失败。录到 Win+V（以及其他系统保留的 Win 组合）时改由 Rust 的低级键盘钩子（`WH_KEYBOARD_LL`）拦截并吞掉按键，并在吞掉 `V` 时注入一次未分配虚拟键的 key-up（`VK 0xFF`，带自定义 `dwExtraInfo` 标记）使系统不将松开 Win 键识别为单独按下，从而不弹出开始菜单。不改注册表、不重启资源管理器。（Windows 实测通过，见 7.1 V3。）
3. 触发后先调 Rust `captureTarget()`，返回文本光标矩形、鼠标坐标和当前前台应用 / 窗口句柄。macOS 通过辅助功能 API 取选区矩形，取不到时尝试读取焦点文本输入框的边界；Windows 先 `GetGUIThreadInfo`，再 UIA。坐标都换算成 NSH 的屏幕坐标（主显示器左上角为原点、单位为点）。必须在显示窗口之前调用。
4. 定位优先级是**文字光标 → 焦点输入框（macOS）→ 鼠标**。文字锚点优先放下方 4 pt，靠近屏幕底部时改放上方；上下都放不下时尝试侧边，仍放不下就用空间更大的一侧。鼠标定位默认右下方 8 pt，碰到边缘时翻转。TS 按锚点所在显示器的 `visibleBounds` 限制面板位置。
5. 重置状态：清空搜索、选中第一条、回到第一页；然后 `show()`。macOS 上需紧接着调用 `Window.get("picker")?.focus()` 让非激活面板成为 key window（已实测不会激活本应用）；Windows 浏览态不调用 `focus()`。
6. 再按一次快捷键、Esc、点击窗口外都关闭（`hide`）。
7. macOS 未授权辅助功能时，或前台应用既未提供光标也未暴露输入框时，直接用鼠标位置。

### 3.3 焦点模型

交互对齐 CleanClip 的快捷菜单（`⌘;`）：打开后原输入框的光标不动，方向键和数字直接可用，**打字母直接开始搜索**，不需要先点搜索框。CleanClip 内部怎么实现没有验证，下面是我们自己的实现方式。

| 平台    | 做法                                                                                                                                                                                                                                           |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS   | 非激活面板（NSPanel non-activating）：窗口成为键盘窗口但不激活本应用，原应用保持激活、光标保留；按键（含输入法）直接进面板。粘贴时隐藏面板 + 合成 Cmd+V，无需恢复焦点。                                                                        |
| Windows | 没有「接收键盘但不激活」的窗口。分两个状态：**浏览**——窗口不激活，导航键由低级键盘钩子截获（与 Win+V 共用一个钩子）；**搜索**——截到第一个可打印字符时激活窗口、聚焦搜索框并把这个键重放进去（这样输入法可用），此后粘贴走 3.6 的恢复焦点流程。 |

- macOS 回退：若 NSH 的 popup 做不到非激活键盘窗口，则与 Windows 一样分两个状态，按键截获改用 event tap。
- Windows 浏览状态没有失焦事件，「点击窗口外关闭」由同一个钩子机制监听全局鼠标按下。

待验证 / 结论：

- macOS（已验证，走主方案）：NSH `kind="popup"` + `activate={false}` 搭配 `Window.get("picker")?.focus()` 为原生非激活 `NSPanel`，点击、按键与中文拼音输入法均直接进弹窗且原应用保持前台，无需 event tap 回退（详见 7.2）。
- Windows（已验证，走主方案）：浏览态同时设 `focusable={false}` 后显示与点击均不抢焦点；进入搜索态切 `focusable={true}` + `focus()` 并携带硬件扫描码 `wScan` 重放首键后，微软拼音中文输入法可用（详见 7.1 V1 / V3）。

### 3.4 操作

按 CleanClip 快捷菜单：

| 输入                   | 行为                                         |
| ---------------------- | -------------------------------------------- |
| 字母 / 文字            | 直接搜索，搜索框此时才出现                   |
| ↑ / ↓、⌥+数字          | 只移动选中（↑/↓ 越过页首 / 页尾时翻页）      |
| 数字 0…9、Enter        | 粘贴当前页对应编号的项 / 选中项              |
| Shift+Enter            | 粘贴为纯文本（files 为路径文本）             |
| mod+C                  | 只复制到剪贴板，不粘贴                       |
| 空格                   | 预览选中项（搜索框为空时）                   |
| Tab / Shift+Tab        | 下一页 / 上一页                              |
| Esc                    | 有搜索词先清空，否则关闭                     |
| 鼠标单击 / 双击 / 右键 | 选中 / 粘贴 / 菜单（纯文本粘贴、收藏、删除） |

- 每页固定 10 条，不滚动；每条前显示编号 0…9（第一条为 0），编号只对当前页有效。
- 我加的规则（CleanClip 的行为未确认）：搜索框已有内容时，数字和空格进搜索框，此时用 mod+数字粘贴第 N 项。
- CleanClip 的「长按数字 / Enter 打开格式菜单」先不做，用 Shift+Enter 和右键菜单代替。

### 3.5 搜索、分类与分页

- 搜索框是受控 `Input`，80 ms 防抖后调 Rust `list({ query, filter, limit: 10, offset })`，同时返回总条数用于显示页码。
- 排序固定为 `last_used_at DESC`，收藏不置顶：刚复制的内容永远是第 0 条，保证「复制 → 快捷键 → 0」这条路径。
- 分类栏参考 CleanClip：全部 / 收藏 / 文本 / 图片 / 文件，鼠标点击切换；搜索框为空时 ←/→ 也可切换（这个按键是我定的）。CleanClip 的链接、邮箱分类不在第一版。
- 搜索词或分类变化后回到第一页、选中第 0 条；每次请求带序号，丢弃过期返回。
- 窗口打开期间收到 `change` 事件（有新复制）：在第一页且无搜索词时刷新，否则不动。
- 现有 `src/core/clipboard.ts` 的内存过滤改成这套查询。

### 3.6 粘贴回原位置

1. TS：`picker.hide()`。
2. Rust `paste(id, { plain, restoreFocus })`：
   - 从库里取出该记录的全部格式，带自写标记写入系统剪贴板；
   - 仅窗口已激活时（`restoreFocus`，即 Windows 搜索状态或 macOS 回退方案）：把焦点还给 `captureTarget()` 记下的目标（macOS 激活该应用；Windows 需在 `picker.hide()` **之前**、本进程仍持有前台权时调用 `SetForegroundWindow`，再轮询到目标在前台，最多 300 ms，之后隐藏窗口，避免 Windows 前台锁导致 `SetForegroundWindow` 失败）；
   - 合成 Cmd+V / Ctrl+V（macOS `CGEvent`，Windows `SendInput`）；Windows 上若触发键是 Win+V，先等 Win 键松开再发；
   - 更新 `last_used_at`、`use_count`。
3. 粘贴后该内容留在系统剪贴板上（不恢复之前的内容）。

平台注意点：

- **macOS 需要「辅助功能」授权**才能合成按键，授权流程见第 4 节；未授权时退化为「只写入剪贴板 + 提示手动粘贴」。
- **Windows 无法向管理员权限窗口发送按键**（UIPI），同样退化为只写入剪贴板。

## 4. macOS 辅助功能授权

合成 Cmd+V、读取文本光标位置都需要「辅助功能」权限（未沙箱应用才能申请，不上 Mac App Store）。

**引导流程**（首次启动的初始化引导里的一步）

1. 首次启动显示引导窗口，其中一步是「授权辅助功能」：窗口里放一个可拖动的 MyClip 图标和一个「打开设置」按钮。不调用系统自带的授权弹窗（它只给一个跳转按钮）。
2. 点「打开设置」：打开 `x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`，引导窗口缩成一个浮动小窗（只剩图标和箭头），置顶并贴在系统设置窗口旁边。
3. 用户把图标拖进列表即完成添加并勾选。拖出的内容是 `MyClip.app` 的文件 URL，系统设置按普通的应用拖入处理，**不需要开发者签名**。
4. 每秒轮询 `AXIsProcessTrusted()`，授权后小窗自动消失，引导进入下一步（设置快捷键），无需重启应用。
5. 用户可以跳过这一步；之后首次粘贴时若仍未授权，再次弹出同一个小窗。未授权期间粘贴退化为只写剪贴板（3.6）。

实现：NSH 文档里没有「把文件拖出窗口」的 API，图标的拖动源在 Rust 里用 AppKit 的 `NSDraggingSource` 实现（TS 侧由 `onPressDown` 触发，因 NSH JS 回调运行在后台线程，Rust 需 `dispatch` 到主线程再调用 `contentView.beginDraggingSessionWithItems:event:source:`，带应用图标作为拖影）。已在 macOS 26.6.2 实测通过（详见 7.2 V5）。

**没有开发者签名的影响**

- 系统按代码签名识别应用。从 NSH 0.10 起，`nsh package` 不带 `--sign` 时不签名；显式传 `--sign -` 才会使用 ad hoc 签名。这种签名随构建变化，**每次更新后授权失效**：列表里仍显示已勾选但实际不生效，需要先移除再重新添加。
- 解决：用钥匙串生成一个自签名的代码签名证书（免费），每次都 `nsh package --target macos --sign "<证书名>"`，签名身份固定，更新后授权保留。已在 macOS 26.6.2 实测通过：Hardened Runtime 与时间戳均正常生成，重新打包后辅助功能授权保留（详见 7.2 V6）。
- 检测到「列表里已勾选但 `AXIsProcessTrusted()` 为 false」的情况时，引导改为提示先移除旧条目（或执行 `tccutil reset Accessibility <bundle id>`）再重新拖入。
- 自签名解决不了 Gatekeeper：没有 Developer ID 和公证，用户首次打开会被拦，要到「系统设置 → 隐私与安全性」点「仍要打开」。这与辅助功能授权无关。
- `nsh dev` 开发时权限记在开发宿主进程上，不是 MyClip；授权流程要用打包后的 `.app` 测。

## 5. 设置

设置窗口从托盘菜单打开，是普通窗口（会激活）。配置存 NSH `Storage`，启动时和修改时把清理规则同步给 Rust。

| 设置项                                     | 默认                   |
| ------------------------------------------ | ---------------------- |
| 唤起快捷键（录制；Windows 可录 Win+V）     | `mod+shift+v`          |
| 开机自启                                   | 关                     |
| 保留时长 / 条数上限 / 占用上限（2.5）      | 30 天 / 1000 条 / 1 GB |
| 单张图片大小上限                           | 20 MB                  |
| 当前条数与占用、清空历史                   | —                      |
| 辅助功能授权状态与重新授权入口（仅 macOS） | —                      |

## 6. Rust 模块接口（`myclip-core`）

```ts
Store.list(q: { query?: string; filter?: "pinned" | ClipKind; limit: number; offset?: number }): Promise<{ items: ClipItem[]; total: number }>
Store.remove(id): Promise<void>
Store.setPinned(id, pinned): Promise<void>
Store.clear(opts: { since?: number; keepPinned: boolean }): Promise<void>     // since 省略 = 全部
Store.setLimits(opts: { maxAgeDays: number | null; maxCount: number; maxBytes: number; maxImageBytes: number }): Promise<void>
Store.setPaused(paused: boolean): void
Store.usage(): Promise<{ count: number; bytes: number }>                      // 设置页显示占用
Store.on("change", listener): () => void

Paste.captureTarget(): { caret: Rect | null; focusedInput: Rect | null; cursor: Point; app: string | null }
Paste.paste(id, opts: { plain?: boolean; restoreFocus?: boolean }): Promise<"pasted" | "copiedOnly">
Paste.copy(id): Promise<void>                                                 // mod+C：只写剪贴板
Paste.accessibility(): "granted" | "denied" | "notNeeded"
Paste.openAccessibilitySettings(): void
Paste.beginAppIconDrag(): void                                                // 仅 macOS：从引导窗口发起拖动 MyClip.app

Hotkey.setSystemShortcut(shortcut: string | null, onPress): Promise<boolean>  // 仅 Windows：Win+V 等系统保留键
Hotkey.captureKeys(listener: ((key) => void) | null): void                    // 窗口未激活时截获导航键 / 首个可打印字符
Hotkey.onOutsidePress(listener): () => void                                   // 窗口未激活时点击窗口外
```

Rust 依赖：`rusqlite`（bundled）、`clipboard-rs`、`sha2`、`image`（缩略图）、平台 API（`objc2-app-kit` / `windows`）。

## 7. 待验证项

实现前先用最小实验逐项确认，结果决定走主方案还是回退方案。

| #   | 验证什么                                                                                | 平台            | 不成立时                                    |
| --- | --------------------------------------------------------------------------------------- | --------------- | ------------------------------------------- |
| V1  | `kind="popup"` + `activate={false}` 的窗口能显示、能收鼠标点击、不抢原应用焦点          | macOS / Windows | Rust 里直接改原生窗口属性                   |
| V2  | macOS 上该窗口能在不激活应用的前提下接收键盘和输入法                                    | macOS           | 改为两状态模型 + event tap 截键（3.3 回退） |
| V3  | 低级键盘钩子能拦下 Win+V 且不弹开始菜单；钩子截获导航键、首个文字键重放后中文输入法正常 | Windows         | Win+V 改用注册表方案；搜索改为按 Tab 进入   |
| V4  | 能读到文本光标矩形：macOS 辅助功能 API，Windows caret / UIA；统计常用应用里的成功率     | macOS / Windows | 只是更多情况落到鼠标位置                    |
| V5  | 能从 NSH 窗口发起原生拖动，系统设置的辅助功能列表接受拖入                               | macOS           | 引导改为「打开设置 + 图文说明点 + 号添加」  |
| V6  | `nsh package --sign` 接受自签名证书，重新打包后辅助功能授权保留                         | macOS           | 每次更新后引导用户重新授权                  |
| V7  | 写回剪贴板 + 合成 Cmd/Ctrl+V 能粘贴到原输入位置（文本、图片、富文本、文件各试一次）     | macOS / Windows | —                                           |

macOS 的在本机做；Windows 的需要一台 Windows 机器（开 Windows 子会话）。

### 7.1 Windows 实测结论（Stage 0）

测试环境：Windows Server 2022（1600×1200，96 DPI / 100% 缩放）、`nsh 0.9.0 (ec27ee3 nightly 2026-12-14)`、Rust `windows 0.62.2` + `clipboard-rs 0.3.6`、微软拼音中文输入法（`zh-Hans-CN`，`HKL=0x08040804`）。

| #   | 结论                                 | 实测结果与设计调整                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1  | **通过（需加 `focusable={false}`）** | 仅设 `activate={false}` 时 NSH 显示走 `SW_SHOWNOACTIVATE` 不抢焦点，但不会设 `WS_EX_NOACTIVATE` / `MA_NOACTIVATE`（`exstyle=0x00000088`），鼠标点击窗口会抢走前台焦点。**调整**：浏览态同时传 `focusable={false}`（实测 `exstyle=0x08000088`，`WS_EX_NOACTIVATE=true`、`WS_EX_TOOLWINDOW=true`、`WS_EX_TOPMOST=true`），显示与点击按钮（`onPress` 正常触发）均保持 `notepad.exe` 在前台；进入搜索态时动态将 `focusable` 改为 `true` 并调用 `Window.get("picker")?.focus()`，NSH 动态移除 `WS_EX_NOACTIVATE` 并激活窗口。无需在 Rust 侧改原生窗口属性。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| V3  | **通过（走主方案）**                 | 1) **Win+V 拦截**：`WH_KEYBOARD_LL` 拦截并吞掉 `V` 时，若不补发掩码键，松开 `LWin` 会弹出开始菜单（`SearchApp.exe`）；注入 `VK 0xFF` key-up（带自定义 `dwExtraInfo` 标记）后，前台保持原应用、开始菜单与系统剪贴板历史均不弹出。<br>2) **导航键与外部点击**：`WH_KEYBOARD_LL` 可在原应用保持前台时完整截获并吞掉 `↑/↓/0-9/Enter/Esc`，原应用不收字符；同线程 `WH_MOUSE_LL` 可检测窗口外点击。<br>3) **首字符重放 + 中文输入法**：在 Notepad 处于微软拼音中文态下，钩子吞掉首键 `h` → 激活 NSH popup（`<Input>` 聚焦）→ 等待 `GetForegroundWindow()` 就绪 + 约 30 ms 后用 `SendInput` **同时带 `wVk` 与硬件扫描码 `wScan`**（取自 `KBDLLHOOKSTRUCT.scanCode` / `MapVirtualKeyW`）重放 `h` → 续打 `a` `o` `Space`，NSH `<Input>` 正常拼出 `好`（Notepad 未收到任何字符）。实现注意点：`SetFocus` 必须在窗口所属 UI 线程调用；激活过渡期（~30–50 ms）内到达的后续按键建议暂存排队再按序重放，避免快打乱序。                                                                                                                                                                                           |
| V4  | **通过（含退化过滤规则）**           | 进程开启 `DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2`，物理坐标除以 `GetDpiForWindow / 96.0` 转逻辑 pt。实测 5 个应用 / 7 个输入场景：<br>- **Notepad (`Edit`)**：`GetGUIThreadInfo` 命中；UIA 不支持。<br>- **WordPad (`RICHEDIT50W`)**：`GetGUIThreadInfo`、UIA `TextPattern2.GetCaretRange`、`TextPattern.GetSelection` 均命中。<br>- **Chrome 地址栏 (`OmniboxViewViews`)**：`GetGUIThreadInfo` 无；UIA `TextPattern2` 不支持；**`TextPattern.GetSelection` 命中**。<br>- **Chrome 网页 `contenteditable`**：`GetGUIThreadInfo` 无；**UIA `TextPattern.GetSelection` 命中**。<br>- **Chrome 网页 `<textarea>`**：`GetGUIThreadInfo` 无；UIA `TextPattern.GetSelection` 返回**退化空矩形 `(0,0,1,0)`**（高度为 0）。<br>- **PowerShell (`conhost.exe`)**：`GetGUIThreadInfo` 命中；UIA `GetSelection` 返回空。<br>- **Explorer（文件列表）**：均无文本光标，按预期落到鼠标位置。<br>**调整**：查询顺序定为 `GetGUIThreadInfo` → UIA `TextPattern2.GetCaretRange` → UIA `TextPattern.GetSelection` → 鼠标位置；必须校验返回矩形 `height > 0` 且非 `(0,0)` 退化矩形，否则视为无效并退回鼠标位置。 |
| V7  | **通过（含焦点恢复顺序调整）**       | 四种类型均通过 `clipboard-rs` 写回 + `SendInput` Ctrl+V（含等待 Win 键松开）实测粘贴成功：<br>- **纯文本**（附自定义 `RegisterClipboardFormatW` 自写标记）→ Notepad，光标处精确插入。<br>- **富文本**：RTF → WordPad（保留粗体/斜体）；HTML → Chrome `contenteditable`（保留粗体/斜体与中文）。<br>- **图片**（64×64 PNG）→ WordPad，图片正常嵌入。<br>- **文件列表**（`CF_HDROP`）→ Explorer 目标目录，文件实际复制到目标文件夹并校验内容一致。<br>**调整**：1) `clipboard-rs` 的单格式 `set_*` 会清空剪贴板，多格式写回需用批量 `set(Vec<ClipboardContent>)` 后再以 `OpenClipboard` + `SetClipboardData`（不调 `EmptyClipboard`）追加自定义自写标记；2) `restoreFocus: true` 时必须在 `picker.hide()` **之前**（本进程仍为前台时）调用 `SetForegroundWindow(target)` 并轮询确认前台切换，否则非前台进程调用易被 Windows 前台锁拦截（实测后台进程调 `SetForegroundWindow` 300 ms 超时失败）。                                                                                                                                                                                                     |

**Windows 阶段 0 未覆盖项（需在后续真机 / 阶段 7 补测）**：

- **UIPI 跨权限退化**：当前测试机为管理员提权会话（`TokenIsElevated=true`），未能复现「普通权限 MyClip 向管理员窗口 `SendInput` 被 UIPI 拦截」的场景；3.6 节的 UIPI 检测与 `copiedOnly` 退化设计保留，待非提权标准用户环境验证。
- **未安装的常用第三方应用**：测试机未安装 VS Code、Windows Terminal、微信、Office，V4 光标定位成功率尚未覆盖这些应用；且单显示器 100% 缩放，高 DPI（125%/150%/200%）与多屏跨 DPI 坐标换算待真机复测。
- **按应用独立输入法模式**：Windows 默认全局输入法下微软拼音重放已通过；「允许我为每个应用窗口使用不同的输入法」开启时的跨窗口 IME 状态同步未测。

### 7.2 macOS 实测结论（Stage 0）

测试环境：`macOS 26.6.2 (Build 25G83, arm64)`、`nsh 0.9.0 (24aaed6)`、单显示器。

| #   | 结论                       | 实测现象与设计调整                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1  | **通过（走主方案）**       | `<Window kind="popup" activate={false} ...>` 唤起后 `NSWorkspace.frontmostApplication` 保持在原应用（TextEdit），菜单栏与交通灯均不失焦；窗口内按钮点击正常触发且不激活本应用。注意：仅 `open=true` 不调用 `focus()` 时面板不会成为 key window，首次点击会被消耗用于成为 key window；需在显示后调用 `Window.get("picker")?.focus()`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| V2  | **通过（走主方案）**       | 在 `activate={false}` 弹窗上调用 `Window.get("picker")?.focus()` 后，无需点击即可直接接收键盘输入、组合死键（`Option+e` → `é`）以及 macOS 中文拼音输入法（`com.apple.inputmethod.SCIM.ITABC` 正常弹出候选栏并上屏「把持」），全程 TextEdit 保持前台激活。macOS 无需 event tap 两状态回退。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| V4  | **通过（需过滤异常矩形）** | `AXUIElementCreateSystemWide()` 稳定返回 `-25204 (kAXErrorCannotComplete)`，**必须改为 `NSWorkspace.shared.frontmostApplication.processIdentifier` → `AXUIElementCreateApplication(pid)` → `kAXFocusedUIElementAttribute`**。实测 6 类场景：① TextEdit `AXTextArea` 成功 `(319, 201, 0, 14)`；② Finder 搜索框 `AXTextField` 成功 `(1044, 196, 0, 16)`；③ Safari 地址栏 `AXTextField` 成功 `(558, 123, 855.9, 16)`；④ Chrome 网页 `<textarea>` 初始返回 `-25212`，开启无障碍树后返回精确光标 `(152, 150, 0, 21)`；⑤ Terminal.app `AXTextArea` 与 Chrome 地址栏 `AXTextField` 虽返回 `kAXErrorSuccess`，但矩形为无效的 `(0, 1200, 0, 0)`（屏幕左下角零高）；⑥ Safari 未点击的网页 `<textarea>` 与 Notes 首启弹窗返回无值/不支持。**实现调整**：必须校验返回矩形 `height > 0 && height < 200` 且落于显示器范围内，否则视为 `null` 回退鼠标坐标；AX 坐标已为左上角原点（与 NSH 一致），`NSEvent.mouseLocation` 需用主屏高度做 `y` 轴翻转。 |
| V5  | **通过（走主方案）**       | NSH 的 TSX `onPressDown` 回调运行在 JS 后台线程，直接调 AppKit 会因非主线程失败。**实现调整**：`Paste.beginAppIconDrag()` 必须通过 `DispatchQueue::main().exec_async` 切回主线程，此时 `NSApp.currentEvent` 仍为 `LeftMouseDown`（保留合成 `LeftMouseDown` 作为兜底），调用 `contentView.beginDraggingSessionWithItems:event:source:` 拖出 `.app` 文件 URL。实测拖入「系统设置 → 隐私与安全性 → 辅助功能」列表后系统接受拖入、弹出解锁密码框，授权后 `AXIsProcessTrusted()` 立即变为 `true`，无需重启应用。                                                                                                                                                                                                                                                                                                                                                                                                                            |
| V6  | **通过（走主方案）**       | 在登录钥匙串导入自签名代码签名证书（`codeSigning` EKU）并信任后，`nsh package --target macos --sign "<证书名>"` 正常打包，签名包含 Hardened Runtime（`flags=0x10000(runtime)`）与安全时间戳并通过 `codesign --verify --deep --strict`。授权后修改版本号（`1.0.0` → `1.0.1`）与代码重新打包（`CDHash` 变化），替换 `.app` 并以 `open -n` 独立启动，`AXIsProcessTrusted()` 仍为 `true`。注意：开发验收时须用 `open -n` 启动 `.app`，直接从终端运行会继承父进程 TCC 权限。                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| V7  | **通过**                   | 写入 `NSPasteboard`（同时附带自定义自写标记 `com.myclip.self-write`）后通过 `CGEvent`（`kVK_ANSI_V = 9` + `.maskCommand`，投递到 `.cghidEventTap`）合成 `Cmd+V`，四种类型全部成功：① 纯文本（含中文 `MYCLIP_V7_TEXT_你好`）粘贴到 TextEdit；② 富文本（RTF + HTML + 纯文本，红字加粗）保留样式粘贴到 TextEdit；③ 图片（64×64 PNG）以附件形式粘贴到 TextEdit；④ 文件（`NSURL` 文件 URL）在 Finder 目录中完成文件复制。自写标记不干扰任何类型的粘贴。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

**本次未在 macOS 上覆盖的项**：

- 第三方 Electron / 商业应用（VS Code、微信等）的光标定位与粘贴（本机未安装，留待阶段 3/4 在目标应用补测）。
- 多显示器 / 外接屏 DPI 缩放下的光标与弹窗翻转边界（本机为单显示器）。
- Windows 侧全部验证项（V1/V3/V4/V7 的 Windows 部分，已由 T0-win 独立验证，详见 7.1）。

## 8. 实施计划

每个阶段结束都能单独运行和验收；每阶段一个或多个独立提交，提交前先征得同意。

| 阶段              | 内容                                                                                                              | 验收                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 0. 验证           | 做第 7 节的 V1–V7，把结论写回本文档，确定各平台走主方案还是回退方案                                               | 每项有明确结论和录屏 / 日志                                            |
| 1. 存储           | `myclip-core` 加 rusqlite：建库、迁移、触发器、`Store.list / remove / setPinned / clear / usage`；TS 侧类型与封装 | Rust 单测：去重、FTS 中文子串、短词 LIKE、分页、级联删除               |
| 2. 采集           | clipboard-rs watcher、种类判定、hash 去重、blob 与缩略图、自写标记与密码类型跳过、文件 / 文件夹入库、暂停记录     | 实际复制文本 / 富文本 / 图片 / 文件 / 文件夹，查库核对；重复复制只置顶 |
| 3. 选择窗口       | 托盘常驻、隐藏的 picker 窗口、快捷键注册、`captureTarget` 与定位、每页 10 条列表、编号、分类栏、搜索、键鼠操作    | 多显示器和屏幕边缘的定位；3.4 表里每个按键逐项核对                     |
| 4. 粘贴           | `Paste.paste / copy`、合成按键、需要时恢复焦点、纯文本粘贴、失效文件置灰、未授权时退化                            | 在备忘录、浏览器、VS Code、微信、访达里粘贴四种类型，光标位置不变      |
| 5. macOS 授权引导 | 首次启动引导、拖图标授权、轮询检测、失效检测与重新授权提示、自签名打包脚本                                        | 全新系统账户上从首次启动走到第一次成功粘贴；重新打包后授权仍有效       |
| 6. 清理与设置     | 自动清理三条规则、孤儿文件回收、vacuum / secure_delete、设置窗口（第 5 节）、快捷键录制、开机自启                 | Rust 单测覆盖三条规则和收藏豁免；改设置后立即生效                      |
| 7. Windows        | Win+V 钩子、浏览 / 搜索两状态、点击窗口外关闭、UIPI 退化、安装包                                                  | 在 Windows 上重复阶段 3、4、6 的验收                                   |

顺序上的考虑：

- 阶段 0 放最前，因为 V1、V2、V3 会改变窗口和按键的实现方式。
- 阶段 1–6 先在 macOS 上完成；Rust 接口从一开始就按平台分模块，Windows 的平台代码集中在阶段 7。
- 阶段 1、2 不依赖窗口方案，可以和阶段 0 并行。

不在第一版：文件副本存储、Paste Queue、长按打开格式菜单、链接 / 邮箱分类、按应用排除、多设备同步。
