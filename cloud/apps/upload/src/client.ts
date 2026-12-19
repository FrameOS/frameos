// The page's script, run in the phone's browser. page.ts writes it into the
// page as its source (uploadPage.toString()), so it is one function that
// reads nothing from this module: everything it needs comes in `init` or is
// declared inside it. It is TypeScript for the checks; what reaches the
// browser is the function as esbuild leaves it.

export interface PageInit {
  /** The code in the page's address, or "". */
  code: string;
}

type FileState = "uploading" | "waiting" | "arriving" | "saved" | "refused" | "failed" | "expired" | "cancelled";

interface FrameView {
  name: string;
  folder: string;
  accept: string[] | null;
  maxBytes: number;
  width: number;
  height: number;
}

interface ServerFile {
  id: string;
  name: string;
  size: number;
  state: FileState;
  done: number;
  savedAs: string;
  error: string;
}

interface Item {
  key: number;
  file: File;
  name: string;
  size: number;
  /** "queued" and "shrinking" are the page's own, before the relay has it. */
  state: FileState | "queued" | "shrinking";
  done: number;
  id: string;
  savedAs: string;
  error: string;
  xhr: XMLHttpRequest | null;
  notBefore: number;
}

export function uploadPage(init: PageInit) {
  const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const codeInput = $<HTMLInputElement>("code");
  const joinForm = $<HTMLFormElement>("join");
  const joinButton = $<HTMLButtonElement>("join-button");
  const joinError = $<HTMLElement>("join-error");
  const sendSection = $<HTMLElement>("send");
  const endedSection = $<HTMLElement>("ended");
  const endedText = $<HTMLElement>("ended-text");
  const frameName = $<HTMLElement>("frame-name");
  const frameFolder = $<HTMLElement>("frame-folder");
  const frameLive = $<HTMLElement>("frame-live");
  const picker = $<HTMLInputElement>("files");
  const drop = $<HTMLElement>("drop");
  const rules = $<HTMLElement>("rules");
  const shrinkRow = $<HTMLElement>("shrink-row");
  const shrinkBox = $<HTMLInputElement>("shrink");
  const shrinkText = $<HTMLElement>("shrink-text");
  const list = $<HTMLUListElement>("list");
  const sendError = $<HTMLElement>("send-error");

  let ticket = "";
  let code = "";
  let frame: FrameView | null = null;
  const items: Item[] = [];
  let nextKey = 1;
  let statusTimer = 0;
  let pumping = false;

  const clean = (text: string) =>
    text
      .toUpperCase()
      .split("")
      .filter((letter) => ALPHABET.includes(letter))
      .join("")
      .slice(0, 6);
  const show = (element: HTMLElement, on: boolean) => {
    element.hidden = !on;
  };
  const sizeText = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    const mb = bytes / (1024 * 1024);
    return `${mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`;
  };
  const extension = (name: string) => {
    const dot = name.lastIndexOf(".");
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  };
  const final = (state: Item["state"]) => ["saved", "refused", "failed", "expired", "cancelled"].includes(state);
  const IMAGE_KINDS = ["jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "heif", "avif"];

  async function api(method: string, path: string, body?: unknown) {
    const response = await fetch(path, {
      method,
      headers: { ...(ticket ? { Authorization: `Bearer ${ticket}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    let data: Record<string, unknown> = {};
    try {
      data = (await response.json()) as Record<string, unknown>;
    } catch {
      data = {};
    }
    return { status: response.status, data };
  }

  // --- joining -----------------------------------------------------------

  async function join(typed: string) {
    const wanted = clean(typed);
    if (wanted.length !== 6) {
      joinError.textContent = "The code has six letters and digits.";
      return;
    }
    joinButton.disabled = true;
    joinError.textContent = "";
    try {
      ticket = "";
      const { status, data } = await api("POST", "/api/phone/join", { code: wanted });
      if (status !== 200) {
        joinError.textContent = String(data.message || "That did not work. Try again.");
        return;
      }
      ticket = String(data.ticket);
      code = String(data.code);
      frame = data.frame as FrameView;
      try {
        sessionStorage.setItem("frameos-upload", JSON.stringify({ code, ticket }));
      } catch {
        // A private window may refuse: a reload asks for the code again.
      }
      if (location.pathname !== `/${code}`) history.replaceState(null, "", `/${code}`);
      openSend();
    } catch {
      joinError.textContent = "No connection. Check your network and try again.";
    } finally {
      joinButton.disabled = false;
    }
  }

  function openSend() {
    show(joinForm, false);
    show(endedSection, false);
    show(sendSection, true);
    drawFrame(0);
    poll();
  }

  function end(message: string) {
    ticket = "";
    window.clearTimeout(statusTimer);
    for (const item of items) item.xhr?.abort();
    try {
      sessionStorage.removeItem("frameos-upload");
    } catch {
      // nothing kept
    }
    endedText.textContent = message;
    show(sendSection, false);
    show(endedSection, true);
  }

  // --- the frame ---------------------------------------------------------

  function drawFrame(seenAgo: number) {
    if (!frame) return;
    frameName.textContent = frame.name || "Your frame";
    frameFolder.textContent = frame.folder ? `Files go to ${frame.folder}/` : "Files go to its assets folder";
    const live = seenAgo < 30 * 1000;
    frameLive.textContent = live ? "Ready" : "Not answering";
    frameLive.className = live ? "live" : "live away";
    const kinds = frame.accept;
    const pictures = !kinds || kinds.every((kind) => IMAGE_KINDS.includes(kind));
    const what = !kinds ? "Any file" : pictures ? "Pictures" : kinds.map((kind) => "." + kind).join(" ");
    rules.textContent = `${what}, up to ${sizeText(frame.maxBytes)} each`;
    picker.accept = kinds ? kinds.map((kind) => "." + kind).join(",") : "";
    const canShrink = frame.width > 0 && frame.height > 0 && (!kinds || kinds.includes("jpg") || kinds.includes("jpeg"));
    show(shrinkRow, canShrink);
    shrinkText.textContent = `Make pictures the frame's size first (${frame.width} × ${frame.height}): smaller and quicker to send, but without what the camera wrote in them (the date, the place)`;
  }

  async function poll() {
    window.clearTimeout(statusTimer);
    if (!ticket) return;
    try {
      const { status, data } = await api("GET", "/api/phone/status");
      if (status === 404 || status === 401) {
        end("The frame stopped taking files: its scene closed, or it showed a new code. Scan the code on the frame again.");
        return;
      }
      if (status === 200) {
        frame = data.frame as FrameView;
        drawFrame(Number(data.frameSeenAgo) || 0);
        const views = (data.files as ServerFile[]) || [];
        for (const view of views) {
          const item = items.find((candidate) => candidate.id === view.id);
          if (!item || item.state === "queued" || item.state === "shrinking") continue;
          if (item.state === "uploading" && view.state === "uploading") continue; // its own progress is fresher
          item.state = view.state;
          item.done = view.done;
          item.savedAs = view.savedAs;
          item.error = view.error;
        }
        drawList();
      }
    } catch {
      // A blip: the next poll tells.
    }
    const busy = items.some((item) => !final(item.state));
    statusTimer = window.setTimeout(poll, busy ? 1500 : 5000);
  }

  // --- files -------------------------------------------------------------

  function add(files: FileList | File[]) {
    sendError.textContent = "";
    for (const file of Array.from(files)) {
      const item: Item = {
        key: nextKey++,
        file,
        name: file.name || "file",
        size: file.size,
        state: "queued",
        done: 0,
        id: "",
        savedAs: "",
        error: "",
        xhr: null,
        notBefore: 0,
      };
      const kinds = frame?.accept;
      if (kinds && !kinds.includes(extension(item.name)) && !(shrinkBox.checked && IMAGE_KINDS.includes(extension(item.name)))) {
        item.state = "refused";
        item.error = `The frame takes ${kinds.map((kind) => "." + kind).join(", ")} files.`;
      } else if (frame && file.size > frame.maxBytes && !(shrinkBox.checked && file.type.startsWith("image/"))) {
        item.state = "refused";
        item.error = `Bigger than the ${sizeText(frame.maxBytes)} the frame takes.`;
      }
      items.push(item);
    }
    drawList();
    pump();
  }

  /** A picture made the frame's size: covering it whichever way it is turned, as a JPEG. */
  async function shrunk(file: File): Promise<File | null> {
    if (!frame || !frame.width || !frame.height || !file.type.startsWith("image/")) return null;
    try {
      const bitmap = await createImageBitmap(file);
      const long = Math.max(frame.width, frame.height);
      const short = Math.min(frame.width, frame.height);
      const scale = Math.max(short / Math.min(bitmap.width, bitmap.height), long / Math.max(bitmap.width, bitmap.height));
      if (scale >= 1 && file.type === "image/jpeg") return null;
      const width = Math.max(1, Math.round(bitmap.width * Math.min(1, scale)));
      const height = Math.max(1, Math.round(bitmap.height * Math.min(1, scale)));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, width, height);
      bitmap.close();
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
      if (!blob) return null;
      const stem = file.name.replace(/\.[^.]*$/, "") || "picture";
      return new File([blob], `${stem}.jpg`, { type: "image/jpeg" });
    } catch {
      return null;
    }
  }

  async function pump() {
    if (pumping || !ticket) return;
    const now = Date.now();
    const item = items.find((candidate) => candidate.state === "queued" && candidate.notBefore <= now);
    if (!item) {
      const later = items.filter((candidate) => candidate.state === "queued").map((candidate) => candidate.notBefore);
      if (later.length) window.setTimeout(pump, Math.max(500, Math.min(...later) - now));
      return;
    }
    pumping = true;
    try {
      if (shrinkBox.checked) {
        item.state = "shrinking";
        drawList();
        const smaller = await shrunk(item.file);
        if (smaller) {
          item.file = smaller;
          item.name = smaller.name;
          item.size = smaller.size;
        }
        if (frame && item.size > frame.maxBytes) {
          item.state = "refused";
          item.error = `Bigger than the ${sizeText(frame.maxBytes)} the frame takes.`;
          return;
        }
        item.state = "queued";
      }
      await send(item);
    } finally {
      pumping = false;
      drawList();
      if (ticket) window.setTimeout(pump, 0);
    }
  }

  function send(item: Item) {
    return new Promise<void>((resolve) => {
      const xhr = new XMLHttpRequest();
      item.xhr = xhr;
      item.state = "uploading";
      item.done = 0;
      const query = `name=${encodeURIComponent(item.name)}&type=${encodeURIComponent(item.file.type || "")}`;
      xhr.open("PUT", `/api/phone/files?${query}`);
      xhr.setRequestHeader("Authorization", `Bearer ${ticket}`);
      xhr.upload.onprogress = (event) => {
        item.done = event.loaded;
        drawList();
      };
      xhr.onload = () => {
        item.xhr = null;
        let data: Record<string, unknown> = {};
        try {
          data = JSON.parse(xhr.responseText) as Record<string, unknown>;
        } catch {
          data = {};
        }
        if (xhr.status === 201) {
          item.id = String(data.id);
          item.state = "waiting";
          item.done = 0;
          poll();
        } else if (xhr.status === 503 || (xhr.status === 429 && data.error === "frame_behind")) {
          // Busy, or the frame has a queue: the file waits its turn here.
          const seconds = Number(xhr.getResponseHeader("Retry-After")) || 30;
          item.state = "queued";
          item.notBefore = Date.now() + seconds * 1000;
          item.error = String(data.message || "");
        } else if (xhr.status === 404 || xhr.status === 401) {
          end("The frame stopped taking files: its scene closed, or it showed a new code. Scan the code on the frame again.");
        } else if (item.state === "uploading") {
          item.state = "failed";
          item.error = String(data.message || `The upload did not go through (${xhr.status}).`);
        }
        resolve();
      };
      xhr.onerror = () => {
        item.xhr = null;
        if (item.state === "uploading") {
          item.state = "failed";
          item.error = "The connection dropped.";
        }
        resolve();
      };
      xhr.onabort = () => {
        item.xhr = null;
        resolve();
      };
      xhr.send(item.file);
    });
  }

  async function cancel(item: Item) {
    if (item.state === "queued" || item.state === "shrinking") {
      item.state = "cancelled";
    } else if (item.state === "uploading") {
      item.state = "cancelled";
      item.xhr?.abort();
    } else if (item.state === "waiting" || item.state === "arriving") {
      item.state = "cancelled";
      await api("DELETE", `/api/phone/files/${encodeURIComponent(item.id)}`).catch(() => null);
    }
    drawList();
  }

  function retry(item: Item) {
    item.state = "queued";
    item.error = "";
    item.done = 0;
    item.notBefore = 0;
    drawList();
    pump();
  }

  // --- drawing -----------------------------------------------------------

  function describe(item: Item): { text: string; share: number | null; tone: string } {
    const share = item.size ? Math.min(1, item.done / item.size) : 1;
    switch (item.state) {
      case "queued":
        return { text: item.error || "Waiting its turn", share: null, tone: "" };
      case "shrinking":
        return { text: "Making it the frame's size", share: null, tone: "" };
      case "uploading":
        return { text: `Sending, ${Math.floor(share * 100)}%`, share, tone: "" };
      case "waiting":
        return { text: "Sent. Waiting for the frame to take it", share: null, tone: "" };
      case "arriving":
        return { text: `On its way to the frame, ${Math.floor(share * 100)}%`, share, tone: "" };
      case "saved":
        return { text: item.savedAs && item.savedAs !== item.name ? `On the frame, as ${item.savedAs}` : "On the frame", share: null, tone: "ok" };
      case "cancelled":
        return { text: "Cancelled", share: null, tone: "muted" };
      case "expired":
        return { text: "The frame did not take it in time", share: null, tone: "bad" };
      default:
        return { text: item.error || "It did not go through", share: null, tone: "bad" };
    }
  }

  function drawList() {
    list.replaceChildren(
      ...items
        .slice()
        .reverse()
        .map((item) => {
          const row = document.createElement("li");
          const { text, share, tone } = describe(item);
          const head = document.createElement("div");
          head.className = "row-head";
          const name = document.createElement("span");
          name.className = "name";
          name.textContent = item.name;
          const size = document.createElement("span");
          size.className = "size";
          size.textContent = sizeText(item.size);
          head.append(name, size);
          row.append(head);
          if (share !== null) {
            const track = document.createElement("div");
            track.className = "track";
            const fill = document.createElement("div");
            fill.className = "fill";
            fill.style.width = `${Math.max(2, share * 100)}%`;
            track.append(fill);
            row.append(track);
          }
          const foot = document.createElement("div");
          foot.className = "row-foot";
          const status = document.createElement("span");
          status.className = `status ${tone}`;
          status.textContent = text;
          foot.append(status);
          if (!final(item.state)) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "link";
            button.textContent = "Cancel";
            button.onclick = () => void cancel(item);
            foot.append(button);
          } else if (item.state === "failed" || item.state === "expired") {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "link";
            button.textContent = "Try again";
            button.onclick = () => retry(item);
            foot.append(button);
          }
          row.append(foot);
          return row;
        }),
    );
  }

  // --- wiring ------------------------------------------------------------

  codeInput.addEventListener("input", () => {
    const value = clean(codeInput.value);
    codeInput.value = value.length > 3 ? `${value.slice(0, 3)} ${value.slice(3)}` : value;
    joinError.textContent = "";
    if (value.length === 6) void join(value);
  });
  joinForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void join(codeInput.value);
  });
  picker.addEventListener("change", () => {
    if (picker.files) add(picker.files);
    picker.value = "";
  });
  drop.addEventListener("dragover", (event) => {
    event.preventDefault();
    drop.classList.add("over");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (event) => {
    event.preventDefault();
    drop.classList.remove("over");
    if (event.dataTransfer?.files.length) add(event.dataTransfer.files);
  });
  shrinkBox.addEventListener("change", () => {
    try {
      localStorage.setItem("frameos-upload-shrink", shrinkBox.checked ? "1" : "");
    } catch {
      // not kept
    }
  });
  $<HTMLButtonElement>("leave").addEventListener("click", () => {
    end("");
    show(endedSection, false);
    show(joinForm, true);
    history.replaceState(null, "", "/");
    codeInput.value = "";
    codeInput.focus();
  });
  $<HTMLButtonElement>("again").addEventListener("click", () => {
    show(endedSection, false);
    show(joinForm, true);
    history.replaceState(null, "", "/");
    codeInput.value = "";
    codeInput.focus();
  });
  window.addEventListener("beforeunload", (event) => {
    if (items.some((item) => item.state === "uploading" || item.state === "queued" || item.state === "shrinking")) event.preventDefault();
  });

  try {
    shrinkBox.checked = localStorage.getItem("frameos-upload-shrink") === "1";
  } catch {
    shrinkBox.checked = false;
  }

  // A reload keeps the ticket this tab had for the same code.
  let kept: { code?: string; ticket?: string } = {};
  try {
    kept = JSON.parse(sessionStorage.getItem("frameos-upload") || "{}") as typeof kept;
  } catch {
    kept = {};
  }
  if (init.code && kept.code === init.code && kept.ticket) {
    ticket = kept.ticket;
    code = kept.code;
    void api("GET", "/api/phone/status").then(({ status, data }) => {
      if (status === 200) {
        frame = data.frame as FrameView;
        openSend();
      } else {
        ticket = "";
        void join(init.code);
      }
    });
  } else if (init.code) {
    codeInput.value = `${init.code.slice(0, 3)} ${init.code.slice(3)}`;
    void join(init.code);
  } else {
    codeInput.focus();
  }
}
