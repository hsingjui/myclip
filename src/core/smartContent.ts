import { t } from "nsh/i18n";
import type { ClipPreview } from "../types";

const MAX_SMART_TEXT_CHARS = 20_000;
const MIN_TIMESTAMP_MS = Date.UTC(2000, 0, 1);
const MAX_TIMESTAMP_MS = Date.UTC(2100, 0, 1);
const MAX_URL_QUERY_ROWS = 24;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type SmartContentKind = "json" | "timestamp" | "base64" | "url";

export type SmartTranslationKey =
	| "smart.kind.timestamp"
	| "smart.summary.urlParamOne"
	| "smart.label.localTime"
	| "smart.label.utcTime"
	| "smart.label.seconds"
	| "smart.label.milliseconds"
	| "smart.label.decodedUrl"
	| "smart.action.minifyJson"
	| "smart.action.toLocalTime"
	| "smart.action.toIsoTime"
	| "smart.action.toUnixSeconds"
	| "smart.action.toUnixMillis"
	| "smart.action.decodeBase64"
	| "smart.action.decodeUrl"
	| "smart.action.encodeUrl";

export type SmartLabel =
	| { key: SmartTranslationKey }
	| { key: "smart.summary.urlParams"; count: number }
	| { text: string };

export function formatSmartLabel(label: SmartLabel): string {
	if ("text" in label) {
		return label.text;
	}
	if (label.key === "smart.summary.urlParams") {
		return t("smart.summary.urlParams", { count: label.count });
	}
	return t(label.key);
}

export interface SmartAction {
	id: string;
	label: SmartLabel;
	value: string;
}

export interface SmartSummary {
	label: SmartLabel;
	mono?: boolean;
}

export interface SmartKvRow {
	id: string;
	label: SmartLabel;
	value: string;
	mono?: boolean;
}

export type SmartPreviewBody =
	| {
			type: "code";
			content: string;
			primaryAction: SmartAction;
	  }
	| {
			type: "kv";
			rows: SmartKvRow[];
	  };

export interface SmartContentResult {
	kind: SmartContentKind;
	kindLabel: SmartLabel;
	summary?: SmartSummary;
	preview: SmartPreviewBody | null;
	actions: SmartAction[];
}

function singleLineSummary(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 120);
}

function pad(value: number, width = 2): string {
	return String(value).padStart(width, "0");
}

function formatLocalDateTime(date: Date, includeMillis: boolean): string {
	const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
	return includeMillis ? `${base}.${pad(date.getMilliseconds(), 3)}` : base;
}

function formatUtcDateTime(date: Date, includeMillis: boolean): string {
	const base = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
	return includeMillis
		? `${base}.${pad(date.getUTCMilliseconds(), 3)} UTC`
		: `${base} UTC`;
}

function tryJson(trimmed: string): SmartContentResult | null {
	if (trimmed[0] !== "{" && trimmed[0] !== "[") {
		return null;
	}
	try {
		JSON.parse(trimmed);
	} catch {
		return null;
	}

	// Strip whitespace outside strings without reserializing numbers or keys.
	const minified = trimmed.replace(/"(?:[^"\\]|\\.)*"|[ \t\r\n]+/g, (token) =>
		token[0] === '"' ? token : "",
	);
	if (minified === trimmed) return null;

	return {
		kind: "json",
		kindLabel: { text: "JSON" },
		preview: null,
		actions: [
			{
				id: "smart-json-minify",
				label: { key: "smart.action.minifyJson" },
				value: minified,
			},
		],
	};
}

const DATE_STRING_RE =
	/^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

function parseDateString(trimmed: string): Date | null {
	const match = DATE_STRING_RE.exec(trimmed);
	if (!match) {
		return null;
	}
	const year = Number(match[1]);
	const month = Number(match[3]);
	const day = Number(match[4]);
	const hour = match[5] !== undefined ? Number(match[5]) : 0;
	const minute = match[6] !== undefined ? Number(match[6]) : 0;
	const second = match[7] !== undefined ? Number(match[7]) : 0;
	const millis = match[8] !== undefined ? Number(match[8].padEnd(3, "0")) : 0;
	const tz = match[9];

	if (
		month < 1 ||
		month > 12 ||
		day < 1 ||
		day > 31 ||
		hour > 23 ||
		minute > 59 ||
		second > 59
	) {
		return null;
	}

	// Verify calendar validity (e.g. reject 2026-02-30) independent of timezone.
	const check = new Date(Date.UTC(year, month - 1, day));
	if (
		check.getUTCFullYear() !== year ||
		check.getUTCMonth() !== month - 1 ||
		check.getUTCDate() !== day
	) {
		return null;
	}

	if (tz) {
		const normalizedTz =
			tz === "Z" || tz.includes(":")
				? tz
				: `${tz.slice(0, 3)}:${tz.slice(3)}`;
		const iso = `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}.${pad(millis, 3)}${normalizedTz}`;
		const parsed = new Date(iso);
		return Number.isNaN(parsed.getTime()) ? null : parsed;
	}

	return new Date(year, month - 1, day, hour, minute, second, millis);
}

function tryTimestamp(trimmed: string): SmartContentResult | null {
	if (/^\d{10}$/.test(trimmed) || /^\d{13}$/.test(trimmed)) {
		const isMillis = trimmed.length === 13;
		const raw = Number(trimmed);
		const ms = isMillis ? raw : raw * 1000;
		if (ms < MIN_TIMESTAMP_MS || ms > MAX_TIMESTAMP_MS) {
			return null;
		}
		const date = new Date(ms);
		const includeMillis = isMillis && ms % 1000 !== 0;
		const local = formatLocalDateTime(date, includeMillis);
		const utc = formatUtcDateTime(date, includeMillis);
		const iso = date.toISOString();
		const otherUnitRow: SmartKvRow = isMillis
			? {
					id: "seconds",
					label: { key: "smart.label.seconds" },
					value: String(Math.floor(ms / 1000)),
					mono: true,
				}
			: {
					id: "millis",
					label: { key: "smart.label.milliseconds" },
					value: String(ms),
					mono: true,
				};

		const toLocalAction: SmartAction = {
			id: "smart-ts-local",
			label: { key: "smart.action.toLocalTime" },
			value: local,
		};

		return {
			kind: "timestamp",
			kindLabel: { key: "smart.kind.timestamp" },
			summary: { label: { text: local }, mono: true },
			preview: {
				type: "kv",
				rows: [
					{
						id: "local",
						label: { key: "smart.label.localTime" },
						value: local,
						mono: true,
					},
					{
						id: "utc",
						label: { key: "smart.label.utcTime" },
						value: utc,
						mono: true,
					},
					{
						id: "iso",
						label: { text: "ISO 8601" },
						value: iso,
						mono: true,
					},
					otherUnitRow,
				],
			},
			actions: [
				toLocalAction,
				{
					id: "smart-ts-iso",
					label: { key: "smart.action.toIsoTime" },
					value: iso,
				},
			],
		};
	}

	if (trimmed.length >= 8 && trimmed.length <= 35) {
		const date = parseDateString(trimmed);
		if (!date) {
			return null;
		}
		const ms = date.getTime();
		if (ms < MIN_TIMESTAMP_MS || ms > MAX_TIMESTAMP_MS) {
			return null;
		}
		const seconds = String(Math.floor(ms / 1000));
		const millis = String(ms);
		const iso = date.toISOString();
		const toSecondsAction: SmartAction = {
			id: "smart-date-sec",
			label: { key: "smart.action.toUnixSeconds" },
			value: seconds,
		};

		return {
			kind: "timestamp",
			kindLabel: { key: "smart.kind.timestamp" },
			summary: { label: { text: seconds }, mono: true },
			preview: {
				type: "kv",
				rows: [
					{
						id: "seconds",
						label: { key: "smart.label.seconds" },
						value: seconds,
						mono: true,
					},
					{
						id: "millis",
						label: { key: "smart.label.milliseconds" },
						value: millis,
						mono: true,
					},
					{
						id: "iso",
						label: { text: "ISO 8601" },
						value: iso,
						mono: true,
					},
				],
			},
			actions: [
				toSecondsAction,
				{
					id: "smart-date-ms",
					label: { key: "smart.action.toUnixMillis" },
					value: millis,
				},
			],
		};
	}

	return null;
}

const PERCENT_ENCODED_RE = /%[0-9A-Fa-f]{2}/;

function safeDecodeComponent(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function safeDecodeFullUrl(raw: string): string | null {
	try {
		return decodeURIComponent(raw);
	} catch {
		try {
			return decodeURI(raw);
		} catch {
			return null;
		}
	}
}

function tryUrl(trimmed: string): SmartContentResult | null {
	if (trimmed.includes("\n") || trimmed.includes("\r")) {
		return null;
	}

	let parsed: URL | undefined;
	if (/^https?:\/\/\S+$/i.test(trimmed)) {
		try {
			parsed = new URL(trimmed);
		} catch {
			return null;
		}
	}
	const standaloneQuery =
		/^\??[^=&#?/\s]+=[^#\s]*$/.test(trimmed) &&
		(trimmed.startsWith("?") || trimmed.includes("&"));
	if (parsed || standaloneQuery) {
		const hasEncoding = PERCENT_ENCODED_RE.test(trimmed);
		const decodedFull = hasEncoding ? safeDecodeFullUrl(trimmed) : null;
		const decodedChanged = decodedFull !== null && decodedFull !== trimmed;
		const params = Array.from(
			(parsed?.searchParams ?? new URLSearchParams(trimmed)).entries(),
		);

		if (!decodedChanged && params.length === 0) {
			return null;
		}

		const rows: SmartKvRow[] = [];
		if (decodedChanged && decodedFull) {
			rows.push({
				id: "decoded-url",
				label: { key: "smart.label.decodedUrl" },
				value: decodedFull,
			});
		}
		if (parsed) {
			rows.push({
				id: "host",
				label: { text: "Host" },
				value: parsed.host,
				mono: true,
			});
		}
		if (parsed?.pathname && parsed.pathname !== "/") {
			rows.push({
				id: "path",
				label: { text: "Path" },
				value: safeDecodeComponent(parsed.pathname),
				mono: true,
			});
		}
		for (let i = 0; i < params.length && i < MAX_URL_QUERY_ROWS; i += 1) {
			const [key, value] = params[i];
			rows.push({
				id: `param-${i}`,
				label: { text: key },
				value,
				mono: true,
			});
		}

		const decodeAction: SmartAction | null =
			decodedChanged && decodedFull
				? {
						id: "smart-url-decode",
						label: { key: "smart.action.decodeUrl" },
						value: decodedFull,
					}
				: null;

		const summary: SmartSummary | undefined =
			params.length > 0
				? {
						label:
							params.length === 1
								? { key: "smart.summary.urlParamOne" }
								: {
										key: "smart.summary.urlParams",
										count: params.length,
									},
					}
				: decodedChanged && decodedFull
					? { label: { text: singleLineSummary(decodedFull) } }
					: undefined;

		return {
			kind: "url",
			kindLabel: { text: "URL" },
			summary,
			preview: {
				type: "kv",
				rows,
			},
			actions: decodeAction ? [decodeAction] : [],
		};
	}

	if (!/\s/.test(trimmed) && PERCENT_ENCODED_RE.test(trimmed)) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(trimmed);
		} catch {
			return null;
		}
		if (decoded === trimmed) {
			return null;
		}
		const decodeAction: SmartAction = {
			id: "smart-url-decode",
			label: { key: "smart.action.decodeUrl" },
			value: decoded,
		};
		return {
			kind: "url",
			kindLabel: { text: "URL" },
			summary: { label: { text: singleLineSummary(decoded) } },
			preview: {
				type: "code",
				content: decoded,
				primaryAction: decodeAction,
			},
			actions: [decodeAction],
		};
	}

	return null;
}

const STANDARD_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const URLSAFE_B64_RE = /^[A-Za-z0-9\-_]+={0,2}$/;
const HEX_ONLY_RE = /^[0-9a-fA-F]+$/;

function isReadableDecodedText(text: string, hadB64Marker: boolean): boolean {
	if (text.trim().length === 0) {
		return false;
	}
	let total = 0;
	let commonReadable = 0;
	let hasStructureOrNonAscii = false;

	for (const ch of text) {
		const cp = ch.codePointAt(0) ?? 0;
		// Reject NUL, C0 controls (except tab/CR/LF), DEL, and C1 controls.
		if (
			(cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) ||
			(cp >= 0x7f && cp <= 0x9f)
		) {
			return false;
		}
		total += 1;
		const isCommonAscii =
			(cp >= 0x20 && cp <= 0x7e) || cp === 0x09 || cp === 0x0a || cp === 0x0d;
		const isCjk =
			(cp >= 0x4e00 && cp <= 0x9fff) ||
			(cp >= 0x3000 && cp <= 0x303f) ||
			(cp >= 0xff00 && cp <= 0xffef);
		if (isCommonAscii || isCjk) {
			commonReadable += 1;
		}
		if (
			cp > 0x7e ||
			cp === 0x20 ||
			cp === 0x0a ||
			cp === 0x09 ||
			"{}[]:/._-@=?&,\"'<>".includes(ch)
		) {
			hasStructureOrNonAscii = true;
		}
	}

	if (total === 0) {
		return false;
	}
	if (!hadB64Marker) {
		if (commonReadable / total < 0.95) {
			return false;
		}
		if (total < 12 && !hasStructureOrNonAscii) {
			return false;
		}
	}
	return true;
}

function tryBase64(trimmed: string): SmartContentResult | null {
	if (/[ \t]/.test(trimmed)) {
		return null;
	}
	const compact = trimmed.replace(/\r?\n/g, "");
	if (compact.length < 8 || compact.length % 4 === 1) {
		return null;
	}
	const isStandard = STANDARD_B64_RE.test(compact);
	const isUrlSafe = !isStandard && URLSAFE_B64_RE.test(compact);
	if (!isStandard && !isUrlSafe) {
		return null;
	}

	const hadB64Marker = /[+/=_-]/.test(compact);
	if (!hadB64Marker && HEX_ONLY_RE.test(compact)) {
		return null;
	}

	const normalized = isUrlSafe
		? compact.replaceAll("-", "+").replaceAll("_", "/")
		: compact;
	const padded =
		normalized.length % 4 === 0
			? normalized
			: normalized + "=".repeat(4 - (normalized.length % 4));

	let bytes: Buffer;
	try {
		bytes = Buffer.from(padded, "base64");
	} catch {
		return null;
	}
	if (bytes.length < 4) {
		return null;
	}
	if (
		bytes.toString("base64").replace(/=+$/, "") !== padded.replace(/=+$/, "")
	) {
		return null;
	}

	let decoded: string;
	try {
		decoded = utf8Decoder.decode(bytes);
	} catch {
		return null;
	}
	if (!isReadableDecodedText(decoded, hadB64Marker)) {
		return null;
	}

	const decodeAction: SmartAction = {
		id: "smart-base64-decode",
		label: { key: "smart.action.decodeBase64" },
		value: decoded,
	};

	return {
		kind: "base64",
		kindLabel: { text: "Base64" },
		summary: { label: { text: singleLineSummary(decoded) } },
		preview: {
			type: "code",
			content: decoded,
			primaryAction: decodeAction,
		},
		actions: [decodeAction],
	};
}

export function resolveSmartContent(
	text: string | null | undefined,
	options?: { truncated?: boolean },
): SmartContentResult | null {
	if (!text || options?.truncated) {
		return null;
	}
	const trimmed = text.trim();
	if (trimmed.length === 0 || trimmed.length > MAX_SMART_TEXT_CHARS) {
		return null;
	}
	const result =
		tryJson(trimmed) ??
		tryTimestamp(trimmed) ??
		tryUrl(trimmed) ??
		tryBase64(trimmed);
	if (text.length > MAX_SMART_TEXT_CHARS) return result;

	let encoded: string;
	try {
		encoded = encodeURIComponent(text);
	} catch {
		return result;
	}
	if (encoded === text) return result;

	const action: SmartAction = {
		id: "smart-url-encode",
		label: { key: "smart.action.encodeUrl" },
		value: encoded,
	};
	if (result) {
		result.actions.push(action);
		return result;
	}
	return {
		kind: "url",
		kindLabel: { text: "URL" },
		preview: null,
		actions: [action],
	};
}

const previewSmartCache = new WeakMap<ClipPreview, SmartContentResult | null>();

export function resolveClipPreviewSmartContent(
	detail: ClipPreview | null,
): SmartContentResult | null {
	if (
		!detail ||
		detail.summaryOnly ||
		(detail.kind !== "text" && detail.kind !== "rich")
	) {
		return null;
	}
	if (previewSmartCache.has(detail)) {
		return previewSmartCache.get(detail) ?? null;
	}
	const result = resolveSmartContent(detail.text, {
		truncated: detail.textTruncated,
	});
	previewSmartCache.set(detail, result);
	return result;
}
