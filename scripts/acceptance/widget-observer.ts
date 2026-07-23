import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";

const VIDEO_WIDGET_KEY = "pi-video-tui";

export default function registerAcceptanceWidgetObserver(pi: ExtensionAPI): void {
  let installed = false;

  pi.on("session_start", (_event, context) => {
    if (installed) return;
    installed = true;

    const originalSetWidget = context.ui.setWidget.bind(context.ui);
    context.ui.setWidget = ((key, component, options) => {
      const result = Reflect.apply(originalSetWidget, context.ui, [key, component, options]);
      if (key === VIDEO_WIDGET_KEY) {
        appendTrace({
          event: component === undefined ? "widget-removed" : "widget-mounted",
          key,
          pid: process.pid,
        });
      }
      return result;
    }) as typeof context.ui.setWidget;
  });
}

function appendTrace(event: Record<string, unknown>): void {
  const tracePath = process.env.PI_VIDEO_TUI_ACCEPTANCE_WIDGET_TRACE;
  if (!tracePath) return;
  appendFileSync(tracePath, `${JSON.stringify({ at: Date.now(), ...event })}\n`);
}
