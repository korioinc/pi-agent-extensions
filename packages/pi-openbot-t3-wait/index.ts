import satisfies from "semver/functions/satisfies.js";
import { VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOpenBotPiHost } from "./src/discovery.ts";
import { registerT3WaitNextTool } from "./src/tool.ts";

export default function openbotT3WaitExtension(pi: ExtensionAPI): void {
  if (!satisfies(VERSION, ">=1.6.0 <2.0.0")) {
    throw new Error(`@korioinc/pi-openbot-t3-wait requires Pi >=1.6.0 <2.0.0; found ${VERSION}.`);
  }
  if (!isOpenBotPiHost()) return;
  registerT3WaitNextTool(pi);
}
