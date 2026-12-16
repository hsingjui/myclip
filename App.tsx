import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { ClipboardView } from "./src/ui/ClipboardView";

mount(() => <Window id="main">{ClipboardView}</Window>);
