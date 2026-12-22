// Draw docs/images/hero.webp: the real web client, at desktop and phone size,
// showing a made-up conversation on a throwaway account. No model is called.
// Needs Chrome, cwebp and any playwright-core, which the project itself doesn't:
//   bun --no-env-file scripts/hero.ts <path to playwright-core/index.js> [png]
import { $ } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const home = mkdtempSync(join(tmpdir(), "unii-hero-"));
const site = "http://127.0.0.1:9741";
Object.assign(process.env, { UNII_DIR: home, UNII_SITE: site, UNII_PREFLIGHT: "0" });
const { chromium } = (await import(process.argv[2])).default;
const { AskAI } = await import("../src/models/AskAI.ts");
const { Chat, serve } = await import("../src/server/Server.ts");
(AskAI as any).ask = () => ({ done: Promise.resolve({ ok: true, text: "", left: [] }), stop() {}, send() {} });
await serve(9741, null);

// Sign in the way a person does: the link goes to the server's own log.
const log = console.log;
const link = await new Promise<string>((done) => {
  console.log = (...said: unknown[]) => {
    const found = said.join(" ").match(/http\S+\/auth\?t=\S+/);
    if (found) done(found[0]);
  };
  void fetch(site + "/api/login", { method: "POST", body: JSON.stringify({ who: "demo@example.com" }) });
});
console.log = log;

const TALK: [string, string][] = [
  ["user", "For the demo, keep exports in UTC so daylight saving changes never shift the report."],
  ["unii", "Agreed: **exports stay in UTC**. The page still shows local time, so nobody has to convert."],
  ["user", "I'm adding a timezone option to the exporter. Why did we choose UTC?"],
  ["tool", 'recall {"query":"exports UTC"}'],
  ["echo", "#3 · user · keep exports in UTC so daylight saving changes never shift the report"],
  ["unii", `So a report never moves when the clocks change. You decided it for the demo, and we kept local time on the page.

A timezone option can keep that promise:

- **Store UTC**, always. The option changes only the display.
- **Print the offset** beside each time, as in \`14:00 +09:00\`.

| Check | Result |
| --- | --- |
| Clocks go forward | Same report |
| Clocks go back | Same report |

Want me to add it that way?`],
];

const browser = await chromium.launch({ channel: "chrome" });
let state: any;
async function open(width: number, height: number, scale: number, url = site) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, colorScheme: "dark", storageState: state });
  await context.addInitScript(() => localStorage.setItem("unii.intro", "1"));
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForSelector("#log .msg");
  return page;
}
async function shoot(page: any, name: string) {
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(home, name) });
  return "data:image/png;base64," + Buffer.from(await Bun.file(join(home, name)).arrayBuffer()).toString("base64");
}

try {
  const first = await open(1180, 880, 2, link);
  await first.click("text=Start fresh");
  state = await first.context().storageState();
  const user = Chat.cloud.db.query("select id, name from sessions").get() as { id: string; name: string };
  const chat = Chat.open(user)!;
  for (const [kind, text] of TALK) Chat.push(chat, null, kind as any, text);
  const wide = await shoot(await open(1180, 892, 2), "desk.png");
  const tall = await shoot(await open(390, 754, 3), "phone.png");

  // Fine strands of the Continuum mark, behind the screens
  let strands = "";
  for (let i = 0; i < 34; i++) {
    const y = i * 9;
    strands += `<path opacity="${(0.1 + i * 0.009).toFixed(3)}" d="M-60 ${330 + y} C380 ${330 + y} 420 ${1130 - y / 2} 900 ${1130 - y / 2} S1380 ${20 + y} 1700 ${20 + y} S1980 ${900 - y} 2100 ${620 + y / 2}"/>`;
  }
  const page = await (await browser.newContext({ viewport: { width: 2000, height: 1170 } })).newPage();
  await page.setContent(`<style>
    body { margin: 0; background: #000; width: 2000px; height: 1170px; position: relative; overflow: hidden }
    svg, img { position: absolute }
    img { box-sizing: border-box; background: #000; border: 2px solid #3a3a3a; box-shadow: 0 40px 120px #000 }
    .desk { left: 64px; top: 58px; width: 1400px; border-radius: 26px }
    .phone { right: 72px; top: 118px; width: 466px; border-radius: 62px; border: 10px solid #0c0c0c; padding-top: 40px; outline: 2px solid #5a5a5a }
  </style><svg width="2000" height="1170" fill="none" stroke="#fff" stroke-width="1.6">${strands}</svg>
  <img class="desk" src="${wide}"><img class="phone" src="${tall}">`);
  await page.waitForTimeout(300);
  const png = process.argv[3] ?? join(home, "hero.png");
  await page.screenshot({ path: png });
  await $`cwebp -quiet -q 88 ${png} -o ${join(root, "docs/images/hero.webp")}`;
} finally {
  await browser.close();
  rmSync(home, { recursive: true, force: true });
}
process.exit(0);
