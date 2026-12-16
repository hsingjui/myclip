//! Native system capabilities for MyClip (clipboard, cursor position, focus, auto-paste).

use nsh_core::prelude::*;

/// Registers native modules exported to TypeScript (`import ... from "myclip-core"`).
#[native_module("myclip-core")]
fn native(_registry: &mut Registry) {}
