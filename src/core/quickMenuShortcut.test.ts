import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { createShortcutRegistrar } from "./quickMenuShortcut";

function createBackend(taken: readonly string[] = []) {
	const events: string[] = [];
	const pending: Array<() => void> = [];
	let deferred = false;
	return {
		events,
		pending,
		defer(on: boolean) {
			deferred = on;
		},
		backend: {
			register(shortcut: string) {
				const settle = () => {
					events.push(`register:${shortcut}`);
					return !taken.includes(shortcut);
				};
				if (!deferred) {
					return settle();
				}
				return new Promise<boolean>((resolve) =>
					pending.push(() => resolve(settle())),
				);
			},
			unregister(shortcut: string) {
				events.push(`unregister:${shortcut}`);
			},
		},
	};
}

test("rolls back to the live shortcut when a new one is taken", async () => {
	const { backend, events } = createBackend(["mod+shift+b"]);
	const registrar = createShortcutRegistrar(backend);
	registrar.setHandler(() => {});

	expect(await registrar.apply("mod+shift+v")).toEqual({
		ok: true,
		active: "mod+shift+v",
	});
	expect(await registrar.apply("mod+shift+b")).toEqual({
		ok: false,
		active: "mod+shift+v",
	});
	expect(events).toEqual([
		"register:mod+shift+v",
		"unregister:mod+shift+v",
		"register:mod+shift+b",
		"register:mod+shift+v",
	]);
	try {
		setLocale("zh");
		expect(registrar.shortcutConflict()).toBe("快捷键已被占用");
		setLocale("en");
		expect(registrar.shortcutConflict()).toBe("Shortcut already in use");
	} finally {
		setLocale(null);
	}
	expect(registrar.unavailableShortcut()).toBeNull();
});

test("marks the shortcut unavailable when nothing can be registered", async () => {
	const { backend } = createBackend(["mod+shift+v"]);
	const registrar = createShortcutRegistrar(backend);
	registrar.setHandler(() => {});

	expect(await registrar.apply("mod+shift+v")).toEqual({
		ok: false,
		active: null,
	});
	expect(registrar.unavailableShortcut()).toBe("mod+shift+v");
});

test("suspends a registration still in flight when recording starts", async () => {
	const { backend, events, pending, defer } = createBackend();
	const registrar = createShortcutRegistrar(backend);
	registrar.setHandler(() => {});

	defer(true);
	const applying = registrar.apply("mod+shift+v");
	const suspending = registrar.suspend();
	await Promise.resolve();
	expect(pending).toHaveLength(1);
	pending[0]();
	await applying;
	await suspending;
	expect(events).toEqual(["register:mod+shift+v", "unregister:mod+shift+v"]);

	defer(false);
	await registrar.resume();
	expect(events.at(-1)).toBe("register:mod+shift+v");
});

test("recording a new shortcut falls back to the suspended one", async () => {
	const { backend, events } = createBackend(["mod+shift+b"]);
	const registrar = createShortcutRegistrar(backend);
	registrar.setHandler(() => {});

	await registrar.apply("mod+shift+v");
	await registrar.suspend();
	expect(await registrar.apply("mod+shift+b")).toEqual({
		ok: false,
		active: "mod+shift+v",
	});
	expect(events.at(-1)).toBe("register:mod+shift+v");
});
