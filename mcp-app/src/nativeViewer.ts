import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { resolveWorkbookPath, resolveWolfxlBinary } from "./workbook.js";

export async function openNativeWorkbookViewer(options: {
  path: string;
  sheet?: string;
  nativeViewerBin?: string;
}): Promise<{ filePath: string; viewerBin: string }> {
  const filePath = await resolveWorkbookPath(options.path);
  const viewerBin = options.nativeViewerBin ?? (await resolveNativeViewerBinary());
  const args = [filePath];
  if (options.sheet?.trim()) {
    args.push("--sheet", options.sheet.trim());
  }

  await new Promise<void>((resolve, reject) => {
    const child = spawn(viewerBin, args, {
      detached: true,
      stdio: "ignore",
    });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
    child.once("error", (error) => {
      reject(
        new Error(
          `failed to launch native workbook viewer ${viewerBin}: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    });
  });

  return { filePath, viewerBin };
}

export async function resolveNativeViewerBinary(): Promise<string> {
  const configured = process.env.SPREADSHEET_PEEK_WOLFXL_VIEW_BIN ?? process.env.WOLFXL_VIEW_BIN;
  if (configured?.trim()) {
    return configured.trim();
  }

  const executable = process.platform === "win32" ? "wolfxl-view.exe" : "wolfxl-view";
  const candidates = new Set<string>();
  const home = homedir();
  if (home) {
    candidates.add(join(home, ".cargo", "bin", executable));
  }

  const wolfxlBin = await resolveWolfxlBinary();
  if (wolfxlBin.includes("/") || wolfxlBin.includes("\\")) {
    candidates.add(join(dirname(wolfxlBin), executable));
  }

  if (process.platform === "darwin") {
    candidates.add(join("/opt/homebrew/bin", executable));
    candidates.add(join("/usr/local/bin", executable));
  } else if (process.platform !== "win32") {
    candidates.add(join("/usr/local/bin", executable));
    candidates.add(join("/usr/bin", executable));
  }

  for (const candidate of candidates) {
    if (await canExecute(candidate)) {
      return candidate;
    }
  }
  return executable;
}

async function canExecute(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
