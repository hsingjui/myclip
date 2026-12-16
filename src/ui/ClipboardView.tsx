import { Text, View } from "nsh";
import { filteredClipItems } from "../core/clipboard";

export function ClipboardView() {
	return (
		<View class="flex-1 items-center justify-center gap-2 p-4">
			<Text class="text-foreground text-lg font-semibold">MyClip</Text>
			<Text class="text-muted-foreground text-sm">
				{filteredClipItems().length > 0
					? `${filteredClipItems().length} 条剪贴板记录`
					: "暂无剪贴板记录"}
			</Text>
		</View>
	);
}
