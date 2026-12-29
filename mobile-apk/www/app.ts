import jsQR from "jsqr";

let stream: MediaStream | null = null;
let rafId = 0;
let lastFrameAt = 0;

/** Launch the bundled relay shell, carrying the pairing ticket in the hash. */
function openPairing(value: string): boolean {
  const match = /(?:^|[#?&])pair=([A-Za-z0-9_-]+)/.exec(value.trim());
  if (!match) return false;
  location.replace(`/__shell/index.html#pair=${match[1]}`);
  return true;
}

async function pairedAlready(): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open("pi-relay", 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("config")) db.createObjectStore("config");
      };
      request.onerror = () => resolve(false);
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("config")) { resolve(false); return; }
        const get = db.transaction("config").objectStore("config").get("phone");
        get.onsuccess = () => resolve(Boolean(get.result));
        get.onerror = () => resolve(false);
      };
    } catch {
      resolve(false);
    }
  });
}

function status(text: string): void {
  const el = document.getElementById("status");
  if (el) el.textContent = text;
}

function hint(text: string): void {
  const el = document.getElementById("scan-hint");
  if (el) el.textContent = text;
}

function stopScan(): void {
  if (rafId) cancelAnimationFrame(rafId);
  rafId = 0;
  if (stream) {
    for (const track of stream.getTracks()) track.stop();
    stream = null;
  }
  const scanner = document.getElementById("scanner");
  if (scanner) scanner.hidden = true;
}

async function scan(): Promise<void> {
  status("");
  stopScan();
  if (!navigator.mediaDevices?.getUserMedia) {
    status("This WebView does not support camera preview. Paste the pairing link instead.");
    return;
  }
  let media: MediaStream;
  try {
    media = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
    });
  } catch (error) {
    const name = (error as { name?: string })?.name || "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      status("Camera permission was denied. Allow camera access for Pi Assistant in Android Settings, or paste the pairing link.");
    } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      status("No camera found on this device. Paste the pairing link instead.");
    } else {
      status(`Could not open the camera: ${error instanceof Error ? error.message : String(error)}`);
    }
    return;
  }

  stream = media;
  const scanner = document.getElementById("scanner") as HTMLElement | null;
  const video = document.getElementById("preview") as HTMLVideoElement | null;
  if (!scanner || !video) {
    stopScan();
    return;
  }
  hint("Point the camera at the pairing QR code on your computer.");
  scanner.hidden = false;
  video.srcObject = media;
  try {
    await video.play();
  } catch {
    // Live preview may already be playing; jsQR checks readyState anyway.
  }

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const tick = (now: number) => {
    if (stream !== media || !ctx) return;
    // Decode at ~10 fps on a downscaled frame: fast on Android 12 CPUs and still sharp enough for QR.
    if (now - lastFrameAt >= 100 && video.readyState >= 2 && video.videoWidth > 0) {
      lastFrameAt = now;
      const scale = Math.min(1, 720 / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const decoded = jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: "dontInvert" });
      if (decoded?.data) {
        if (openPairing(decoded.data)) {
          stopScan();
          return;
        }
        hint("That QR code is not a Pi pairing code. Scan the QR in Settings › Remote relay on your computer.");
      }
    }
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);
}

document.getElementById("scan")?.addEventListener("click", () => { void scan(); });
document.getElementById("scan-cancel")?.addEventListener("click", stopScan);
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") stopScan();
});
document.getElementById("open")?.addEventListener("click", () => {
  const input = document.getElementById("link") as HTMLInputElement | null;
  if (!input || !openPairing(input.value)) status("Paste the full pairing link from your computer.");
});

void pairedAlready().then((paired) => {
  if (paired) location.replace("/__shell/index.html");
});
