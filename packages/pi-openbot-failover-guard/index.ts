import satisfies from "semver/functions/satisfies.js";
import { VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerFailoverGuard } from "./src/guard.ts";
import { isOpenBotPiHost } from "./src/host.ts";

export default function openbotFailoverGuardExtension(pi: ExtensionAPI): void {
  if (!satisfies(VERSION, ">=1.6.0 <2.0.0")) {
    throw new Error(
      `@korioinc/pi-openbot-failover-guard requires Pi >=1.6.0 <2.0.0; found ${VERSION}.`,
    );
  }
  if (!isOpenBotPiHost()) return;
  registerFailoverGuard(pi);
}
