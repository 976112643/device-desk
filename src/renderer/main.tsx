import { createRoot } from "react-dom/client";
import { App } from "./App";
import { MirrorWindow } from "./components/MirrorWindow";
import { ToolWindow } from "./components/ToolWindow";
import "./styles.css";

const params = new URLSearchParams(window.location.search);
const win = params.get("win");
const serial = params.get("serial") ?? "";
const root = createRoot(document.getElementById("root")!);

if (win === "mirror" && serial) {
  root.render(<MirrorWindow serial={serial} />);
} else if (win === "tool" && serial) {
  root.render(<ToolWindow serial={serial} tool={params.get("tool") ?? ""} />);
} else {
  root.render(<App />);
}