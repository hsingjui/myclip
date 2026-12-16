import { computed, signal } from "nsh";
import type { ClipItem } from "../types";

export const clipItems = signal<ClipItem[]>([]);
export const searchQuery = signal("");

export const filteredClipItems = computed(() => {
	const keyword = searchQuery().trim().toLowerCase();
	if (!keyword) {
		return clipItems();
	}
	return clipItems().filter((item) =>
		item.preview.toLowerCase().includes(keyword),
	);
});
