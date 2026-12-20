// Single Vite entry point for riglab: mounts the app shell and lazily loads the active route.
import "./styles/tokens.css";
import "./styles/shell.css";
import { startAppShell } from "./shell.ts";

startAppShell(document.getElementById("app")!);
