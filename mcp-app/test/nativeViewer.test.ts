import assert from "node:assert/strict";
import test from "node:test";

import { openNativeWorkbookViewer, resolveNativeViewerBinary } from "../src/nativeViewer.js";

test("native viewer binary honors the explicit environment override", async () => {
  const previous = process.env.SPREADSHEET_PEEK_WOLFXL_VIEW_BIN;
  process.env.SPREADSHEET_PEEK_WOLFXL_VIEW_BIN = "  /opt/custom/wolfxl-view  ";
  try {
    assert.equal(await resolveNativeViewerBinary(), "/opt/custom/wolfxl-view");
  } finally {
    if (previous === undefined) {
      delete process.env.SPREADSHEET_PEEK_WOLFXL_VIEW_BIN;
    } else {
      process.env.SPREADSHEET_PEEK_WOLFXL_VIEW_BIN = previous;
    }
  }
});

test("native viewer rejects unsupported files before launching a process", async () => {
  await assert.rejects(
    () =>
      openNativeWorkbookViewer({
        path: import.meta.filename,
        nativeViewerBin: "/definitely/not/wolfxl-view",
      }),
    /unsupported file extension/,
  );
});
