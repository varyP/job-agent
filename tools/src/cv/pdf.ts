import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../paths.js";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";

const PDF_PAGE_MARGIN = "0.6in";

function injectPrintPageCss(html: string, format = "a4") {
  const normalizedFormat = String(format || "a4").toLowerCase();
  const pageSize = normalizedFormat === "letter" ? "Letter" : "A4";
  const pageStyle = `<style id="career-ops-page-setup">\n@page { size: ${pageSize}; margin: ${PDF_PAGE_MARGIN}; }\n</style>`;

  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${pageStyle}\n</head>`);
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b[^>]*>/i, (match) => `${match}\n<head>\n${pageStyle}\n</head>`);
  }
  return `${pageStyle}\n${html}`;
}

export async function renderHtmlToPdf(html: string, outputPath: string, opts: { format?: "a4" | "letter", baseDir?: string } = {}) {
  const format = opts.format || "a4";
  const baseDir = opts.baseDir || process.cwd();

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  html = injectPrintPageCss(html, format);

  const tmpHtmlPath = path.join(baseDir, `.career-ops-render-${randomUUID()}.html`);
  fs.writeFileSync(tmpHtmlPath, html, "utf-8");

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(tmpHtmlPath).href, { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);

    const pdfBuffer = await page.pdf({
      printBackground: true,
      margin: { top: "0", right: "0", bottom: "0", left: "0" },
      preferCSSPageSize: true,
    });

    fs.writeFileSync(outputPath, pdfBuffer);
    console.log(`✅ PDF generated: ${outputPath}`);
    return outputPath;
  } finally {
    await browser.close();
    try { fs.unlinkSync(tmpHtmlPath); } catch {}
  }
}
