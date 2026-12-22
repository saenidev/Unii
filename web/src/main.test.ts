// Main test
// =========
// `bun test web/src/main.test.ts`. The site's page over a stand-in for the
// browser: an element per selector, no drawing.

import { expect, test } from "bun:test";

const els = new Map<string, any>();

function element(): any {
  const el: any = {
    value: "", hidden: false, style: {}, dataset: {}, children: [],
    classList: { toggle() {}, add() {}, remove() {} },
    dispatchEvent: (ev: Event) => el["on" + ev.type]?.(ev),
    replaceChildren: (...kids: any[]) => (el.children = kids),
    getContext: () => ({}),
    querySelector: () => element(),
  };
  for (const name of ["insertAdjacentHTML", "removeAttribute", "focus", "hidePopover", "showPopover"]) {
    el[name] = () => {};
  }
  return el;
}

const $ = (sel: string) => els.get(sel) ?? els.set(sel, element()).get(sel);

const store = () => {
  const kept = new Map<string, string>();
  return { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, x: string) => kept.set(k, x) };
};

// the mic's prompts, each answered by the test; the streams' tracks open
const prompts: PromiseWithResolvers<any>[] = [];
let open = 0;
const stream = () => {
  open++;
  return { getTracks: () => [{ stop: () => open-- }] };
};

const posts: string[] = [];
let ws: any;

Object.assign(globalThis, {
  window: globalThis,
  onpopstate: null,
  innerHeight: 800,
  document: { ...element(), head: element(), body: element(), documentElement: element(), querySelector: $, querySelectorAll: () => [] },
  location: { search: "", pathname: "/", origin: "http://here" },
  history: { replaceState() {} },
  sessionStorage: store(),
  localStorage: { getItem: () => "1", setItem() {} },
  matchMedia: () => ({ matches: true }),
  visualViewport: {},
  requestAnimationFrame: () => 1,
  BroadcastChannel: class {},
  Image: class {},
  WebSocket: class { constructor() { ws = this; } send() {} close() {} },
  AudioContext: class { createAnalyser() { return {}; } createMediaStreamSource() { return { connect() {} }; } },
  MediaRecorder: class {
    static isTypeSupported(): boolean { return true; }
    mimeType = "audio/webm";
    onstop = () => {};
    start() {}
    stop() { this.onstop(); }
  },
  fetch: async (path: string) => {
    posts.push(path);
    return Response.json(path === "/api/me" ? { id: "u", bills: false, credits: null } : {});
  },
});
Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: () => {
  prompts.push(Promise.withResolvers());
  return prompts.at(-1)!.promise;
} } });

await import("./main.ts");
await Bun.sleep(20);
ws.onmessage({ data: JSON.stringify({ $: "view", parts: [], turn: 0 }) });

const says = () => posts.filter((path) => path.startsWith("/api/act?") && path.includes("$=say")).length;

test("a message not sent stays in the box, with its images and its draft", async () => {
  const box = $("textarea");
  const send = () => $("form").onsubmit({ preventDefault() {} });
  for (const text of ["/nope a long message", "/goal", "/unii status"]) {
    box.value = text;
    box.dispatchEvent(new Event("input"));
    $("#pics").replaceChildren();
    box.onpaste({ clipboardData: { files: [new Blob(["x"])] } });
    send();
    expect(box.value).toBe(text);
    expect($("#pics").children.length).toBeGreaterThan(0);
    expect((globalThis as any).sessionStorage.getItem("unii.draft.u")).toBe(text);
  }
  await Bun.sleep(5);
  expect(says()).toBe(0);
  box.value = "hello";
  send();
  await Bun.sleep(5);
  expect(says()).toBe(1);
  expect(box.value).toBe("");
  expect($("#pics").children.length).toBe(0);
});

test("clicks on the mic while the browser asks open one stream, which a click stops", async () => {
  const click = () => $(".mic").onclick();
  click();
  click();
  prompts.forEach((p) => p.resolve(stream()));
  await Bun.sleep(5);
  expect(open).toBe(1);
  click();
  expect(open).toBe(0);
  // refused, a later click asks again
  const asked = prompts.length;
  click();
  prompts.at(-1)!.reject(Error("denied"));
  await Bun.sleep(5);
  click();
  expect(prompts.length).toBe(asked + 2);
});
