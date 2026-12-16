//! Native system capabilities for MyClip (SQLite store, clipboard capture,
//! cursor/caret position, focus restoration, auto-paste, global hotkeys).

use nsh_core::prelude::*;

pub mod capture;
pub mod paste;
pub mod platform;
pub mod store;
// Reserved submodules for upcoming parallel stages:
// pub mod hotkey;

/// Registers native modules exported to TypeScript (`import ... from "myclip-core"`).
#[native_module("myclip-core")]
fn native(registry: &mut Registry) {
    registry.module::<store::Store>();
    registry.module::<paste::Paste>();
}

#[cfg(test)]
mod tests {
    #[test]
    fn every_export_is_documented() {
        let reg = crate::registry();
        assert_eq!(reg.undocumented(), Vec::<String>::new());
    }

    #[test]
    fn registry_exports_store_module_methods() {
        let reg = crate::registry();
        let store = reg
            .module_specs()
            .into_iter()
            .find(|m| m.name == "Store")
            .expect("Store module registered");
        let methods: Vec<&str> = store.functions.iter().map(|f| f.name).collect();
        for expected in [
            "list",
            "remove",
            "setPinned",
            "clear",
            "setLimits",
            "setPaused",
            "usage",
            "on",
        ] {
            assert!(
                methods.contains(&expected),
                "expected `{expected}` in Store methods: {methods:?}"
            );
        }
    }
    #[test]
    fn registry_exports_paste_module_methods() {
        let reg = crate::registry();
        let paste = reg
            .module_specs()
            .into_iter()
            .find(|m| m.name == "Paste")
            .expect("Paste module registered");
        let methods: Vec<&str> = paste.functions.iter().map(|f| f.name).collect();
        for expected in [
            "captureTarget",
            "paste",
            "copy",
            "checkFiles",
            "accessibility",
        ] {
            assert!(
                methods.contains(&expected),
                "expected `{expected}` in Paste methods: {methods:?}"
            );
        }
    }
}
