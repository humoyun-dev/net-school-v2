package meshcentral

import "regexp"

// MeshCentral viewer sahifasiga shlyuz qo‘shadigan «ko‘prik» (viewer-embed.ts): MeshCentral’ning o‘z panellari yashiriladi,
// ekran o‘zi ulanadi, holat panel oynasiga postMessage bilan yuboriladi, paneldan faqat connect, focus, cad va ro‘yxatdagi
// keys qabul qilinadi. Ruxsatlar o‘zgarmaydi: har kadr baribir viewer siyosati filtridan o‘tadi.
// Skript matni viewer-embed.ts viewerBridge ning esbuild (TS turlarisiz) nusxasi; u o‘zgarsa shu yerda ham yangilanadi.

const viewerStyle = `#deskarea1, #deskarea4, #DeskTools, #p11title { display: none !important; }
html, body, #container, #column_l { background: #000 !important; overflow: hidden !important; }
#deskarea3x { position: fixed !important; inset: 0 !important; width: auto !important; height: auto !important; max-height: none !important; background: #000 !important; }
#DeskParent { position: absolute !important; inset: 0 !important; right: 0 !important; }`

const viewerBridge = `function viewerBridge(win, panelOrigin) {
  const CONNECTED = 3;
  const KEY_COMBOS = {
    start: 1048576,
    taskbar: 1048660,
    lock: 1048652,
    desktop: 1048644,
    explorer: 1048645,
    alt_tab: 131081,
    alt_f4: 131187,
    task_manager: 589851
  };
  const GRACE_TICKS = 50;
  let last = "";
  let started = false;
  let pending = 0;
  const stateNow = () => win.desktop && typeof win.desktop.State === "number" ? win.desktop.State : 0;
  const post = (state) => {
    if (state === last || !win.parent) return;
    last = state;
    win.parent.postMessage({ source: "netschool-viewer", state }, panelOrigin);
  };
  const connect = () => {
    if (stateNow() !== 0 || !win.currentNode || typeof win.connectDesktop !== "function") return;
    pending = GRACE_TICKS;
    win.connectDesktop(null, 3);
  };
  const sendCombo = (combo) => {
    if (typeof combo !== "string" || !Object.hasOwn(KEY_COMBOS, combo) || stateNow() !== CONNECTED) return;
    const select = win.document.getElementById("deskkeys");
    if (!select || typeof win.deskSendKeys !== "function") return;
    const option = win.document.createElement("option");
    option.value = ` + "`" + `0x${(KEY_COMBOS[combo] ?? 0).toString(16)}` + "`" + `;
    const previous = select.value;
    select.appendChild(option);
    select.value = option.value;
    try {
      win.deskSendKeys();
    } finally {
      select.removeChild(option);
      select.value = previous;
    }
  };
  win.setInterval(() => {
    if (!started && win.currentNode) {
      started = true;
      connect();
    }
    const s = stateNow();
    if (s !== 0) pending = 0;
    if (s === CONNECTED) post("connected");
    else if (s !== 0 || !started) post("connecting");
    else if (pending > 0) {
      pending -= 1;
      post("connecting");
    } else post("disconnected");
  }, 300);
  win.addEventListener("mousedown", () => win.focus(), true);
  const cmdLetter = (e) => e.metaKey && !e.ctrlKey && !e.altKey && typeof e.key === "string" && e.key.length === 1;
  win.addEventListener(
    "keydown",
    (e) => {
      const m = win.desktop?.m;
      if (!cmdLetter(e) || stateNow() !== CONNECTED || !m) return;
      m.SendKeyMsg(m.KeyAction.DOWN, e);
      m.SendKeyMsg(m.KeyAction.UP, e);
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true
  );
  win.addEventListener(
    "keyup",
    (e) => {
      if (!cmdLetter(e) || stateNow() !== CONNECTED) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true
  );
  win.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== win.parent || event.origin !== panelOrigin || !data || data.target !== "netschool-viewer") {
      return;
    }
    if (data.command === "connect") connect();
    else if (data.command === "focus") win.focus();
    else if (data.command === "keys") sendCombo(data.combo);
    else if (data.command === "cad" && stateNow() === CONNECTED && typeof win.sendCAD === "function") win.sendCAD();
  });
}`

var panelOriginPattern = regexp.MustCompile(`^https://[A-Za-z0-9.-]+(?::\d{1,5})?$`)

// ViewerEmbedHTML panel origin’iga bog‘langan uslub va skript.
func ViewerEmbedHTML(panelOrigin string) (string, error) {
	if !panelOriginPattern.MatchString(panelOrigin) {
		return "", newError(CodeInvalidMessage, "Viewer embed: invalid panel origin")
	}
	return "<style>\n" + viewerStyle + "\n</style><script>(" + viewerBridge + ")(window, \"" + panelOrigin + "\");</script>", nil
}
