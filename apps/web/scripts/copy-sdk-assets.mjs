// Serves the SDK's drop-in "Message the creator" script from the app origin (/whisper-button.js)
// and the Night Market creator-button example page (/creator/), so the integration can be tried on
// the deployed app. (The no-wallet judge demo lives at /demo, a React route in the app itself.)
import { copyFileSync, existsSync, mkdirSync } from "node:fs";

const from = new URL("../../../packages/sdk/dist/whisper-button.js", import.meta.url);
if (!existsSync(from)) throw new Error("Build @whisper/sdk first (pnpm --filter @whisper/sdk build)");
mkdirSync(new URL("../public/creator/", import.meta.url), { recursive: true });
copyFileSync(from, new URL("../public/whisper-button.js", import.meta.url));
for (const f of ["index.html", "loader.js"]) copyFileSync(new URL(`../../../examples/creator-demo/${f}`, import.meta.url), new URL(`../public/creator/${f}`, import.meta.url));
console.log("copied whisper-button.js and creator/ into public/");
