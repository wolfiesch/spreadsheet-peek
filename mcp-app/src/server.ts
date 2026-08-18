import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";

import { openNativeWorkbookViewer } from "./nativeViewer.js";
import { loadWorkbookPreview, selectionToTsv } from "./workbook.js";
import { APP_VERSION } from "./version.js";

const APP_URI = "ui://spreadsheet-peek/viewer/index.html";
const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const viewerHtmlPath = join(__dirname, "viewer", "index.html");

const previewInputSchema = {
  path: z
    .string()
    .describe("Absolute path to a local spreadsheet, Excel workbook, CSV, TSV, ODS, or delimited table file."),
  sheet: z.string().optional().describe("Optional workbook sheet name, such as P&L. Defaults to the first sheet."),
  range: z.string().optional().describe("Optional A1 range such as A1:H25."),
  maxRows: z.number().int().min(1).max(500).optional().describe("Maximum data rows to return."),
  maxColumns: z.number().int().min(1).max(120).optional().describe("Maximum columns to return."),
};

const server = new McpServer({
  name: "spreadsheet-peek",
  version: APP_VERSION,
});

server.registerResource(
  "Spreadsheet Peek Viewer",
  APP_URI,
  {
    title: "Spreadsheet Peek Viewer",
    description: "Interactive local spreadsheet grid viewer.",
    _meta: {
      ui: {
        csp: {
          resourceDomains: [],
          connectDomains: [],
        },
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: await readFile(viewerHtmlPath, "utf8"),
        _meta: {
          ui: {
            csp: {
              resourceDomains: [],
              connectDomains: [],
            },
          },
        },
      },
    ],
  }),
);

server.registerTool(
  "preview_workbook",
  {
    title: "Preview Workbook",
    description:
      "Preview a local spreadsheet, Excel workbook, CSV, TSV, ODS, or sheet by file path; returns bounded structured workbook data and a readable table summary.",
    inputSchema: z.object(previewInputSchema),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["model", "app"],
      },
      "ui/resourceUri": APP_URI,
    },
  },
  async (args) => previewResult(args),
);

server.registerTool(
  "open_workbook_viewer",
  {
    title: "Open Workbook Viewer",
    description:
      "Render a local spreadsheet, Excel workbook, CSV, TSV, ODS, or sheet inline from a file path using the Spreadsheet Peek grid viewer.",
    inputSchema: z.object(previewInputSchema),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["model"],
      },
      "ui/resourceUri": APP_URI,
    },
  },
  async (args) => {
    const fileName = displayFileName(args.path);
    const sheetSuffix = typeof args.sheet === "string" && args.sheet.trim() ? ` / ${args.sheet.trim()}` : "";
    return {
      content: [
        {
          type: "text" as const,
          text: `If supported by your client, open ${fileName}${sheetSuffix} in the Spreadsheet Peek inline viewer using the link below.`,
        },
        {
          type: "resource_link",
          uri: APP_URI,
          name: "Spreadsheet Peek Viewer",
          title: "Open interactive spreadsheet viewer",
          mimeType: RESOURCE_MIME_TYPE,
        },
      ],
    };
  },
);

server.registerTool(
  "open_native_workbook_viewer",
  {
    title: "Open Native Workbook Viewer",
    description:
      "Open a local spreadsheet in the WolfXL native GPU-accelerated viewer. Use this for full-row browsing beyond the inline viewer's bounded preview.",
    inputSchema: z.object({
      path: previewInputSchema.path,
      sheet: previewInputSchema.sheet,
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        visibility: ["model", "app"],
      },
    },
  },
  async (args) => {
    try {
      const launch = await openNativeWorkbookViewer(args);
      return {
        content: [
          {
            type: "text" as const,
            text: `Opened ${displayFileName(launch.filePath)} in the WolfXL native viewer.`,
          },
        ],
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: error instanceof Error ? error.message : String(error),
          },
        ],
      };
    }
  },
);

function displayFileName(path: unknown): string {
  if (typeof path !== "string") return "workbook";
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? "workbook";
}

async function previewResult(args: {
  path: string;
  sheet?: string;
  range?: string;
  maxRows?: number;
  maxColumns?: number;
}): Promise<CallToolResult> {
  try {
    const preview = await loadWorkbookPreview(args);
    const tsv = selectionToTsv(preview);
    return {
      content: [
        {
          type: "text" as const,
          text: `${preview.summary}\n\nRange: ${preview.range}\nSheets: ${preview.sheets
            .map((sheet) => sheet.name)
            .join(", ")}\n\n${tsv}`,
        },
      ],
      structuredContent: preview as unknown as Record<string, unknown>,
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}

const transport = new StdioServerTransport();
await server.connect(transport);
