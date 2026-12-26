import { Camera, CameraResultType, CameraSource } from "@capacitor/camera";
import jsQR from "jsqr";

/** Launch the bundled relay shell, carrying the pairing ticket in the hash. */
function openPairing(value: string): boolean {
  const match = /(?:^#?|&)pair=([A-Za-z0-9_-]+)/.exec(value.trim());
  if (!match) return false;
  location.replace(`/__shell/#pair=${match[1]}`);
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

async function scan(): Promise<void> {
  status("");
  try {
    const permission = await Camera.requestPermissions();
    if (permission.camera !== "granted") {
      status("Camera permission is needed to scan the pairing QR code.");
      return;
    }
    const photo = await Camera.getPhoto({
      resultType: CameraResultType.DataUrl,
      source: CameraSource.Camera,
      quality: 100,
      correctOrientation: true,
    });
    if (!photo.dataUrl) throw new Error("No image returned");
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("Could not read the photo"));
      image.src = photo.dataUrl!;
    });
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const decoded = jsQR(pixels.data, pixels.width, pixels.height);
    if (!decoded || !openPairing(decoded.data)) {
      status("That QR code is not a Pi pairing code. Show the QR code from Settings › Remote relay on your computer.");
      return;
    }
  } catch (error) {
    status(error instanceof Error ? error.message : String(error));
  }
}

document.getElementById("scan")?.addEventListener("click", () => { void scan(); });
document.getElementById("open")?.addEventListener("click", () => {
  const input = document.getElementById("link") as HTMLInputElement | null;
  if (!input || !openPairing(input.value)) status("Paste the full pairing link from your computer.");
});

void pairedAlready().then((paired) => {
  if (paired) location.replace("/__shell/");
});
