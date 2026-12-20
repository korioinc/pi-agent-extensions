import satisfies from "semver/functions/satisfies.js";
import { VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { applySessionAffinityHeaders } from "./src/affinity.ts";
import { getOpenBotCustomEndpointIds, isOpenBotPiHost } from "./src/host.ts";

export default function openbotSessionAffinityExtension(pi: ExtensionAPI): void {
  if (!satisfies(VERSION, ">=1.6.0 <2.0.0")) {
    throw new Error(
      `@korioinc/pi-openbot-session-affinity requires Pi >=1.6.0 <2.0.0; found ${VERSION}.`,
    );
  }
  if (!isOpenBotPiHost()) return;

  pi.on("before_provider_headers", (event, ctx) => {
    const customEndpointIds = getOpenBotCustomEndpointIds();
    if (customEndpointIds.size === 0) return;
    applySessionAffinityHeaders(event.headers, {
      model: ctx.model,
      sessionId: ctx.sessionManager.getSessionId(),
      customEndpointIds,
    });
  });
}
