export type ClipKind = "text" | "image" | "rtf" | "files";

export interface ClipItem {
	id: string;
	kind: ClipKind;
	preview: string;
	createdAt: number;
	pinned: boolean;
}
