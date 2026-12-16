# MyClip

轻量、原生、本地优先的跨平台剪贴板管理器，基于 NSH（TSX + TypeScript）与 Rust `nshm`。

## 目录结构

```text
.
├── App.tsx                  # NSH 应用入口（挂载顶层 Window）
├── App.test.tsx             # 端到端 / UI 测试
├── nsh.json                 # NSH 配置与本地 nshm 依赖声明
├── src/
│   ├── types.ts             # 共享领域类型
│   ├── core/                # 纯 TS 业务层（状态、历史、搜索、存储与 native 适配）
│   └── ui/                  # TSX 界面视图与组件（仅依赖 src/core）
└── ext/
    └── myclip-core/         # Rust nshm（仅实现 TS 无法可靠完成的系统能力）
        ├── Cargo.toml
        └── src/lib.rs       # #[native_module("myclip-core")] 注册入口
```

## 常用命令

```sh
nsh run                      # 启动开发宿主（支持热更新）
nsh check                    # 类型检查 TSX 与 Rust crate，并同步 .nsh/types/myclip-core.d.ts
nsh test                     # 运行 headless 测试与 Rust 单元测试
pnpm check                   # 执行格式、lint 与 nsh check
```
