import type { AtsPlatform } from "../../types.js";

export function detectAtsPlatform(url: string, html = ""): AtsPlatform {
  const u = url.toLowerCase();
  const h = html.toLowerCase();
  if (u.includes("myworkdayjobs.com") || h.includes("workday")) return "workday";
  if (u.includes("greenhouse.io") || h.includes("greenhouse")) return "greenhouse";
  if (u.includes("lever.co") || h.includes("lever")) return "lever";
  if (u.includes("icims.com")) return "icims";
  if (u.includes("taleo.net")) return "taleo";
  return "custom";
}

export async function isJobClosed(page: import("playwright").Page): Promise<boolean> {
  const text = await page.evaluate(() => document.body?.innerText?.toLowerCase() || "").catch(() => "");
  
  const targetPhrases = [
    "sorry we couldn't find anything here",
    "this job is no longer available",
    "no longer open",
    "page not found",
    "404 error",
    "404 not found",
    "job has been filled",
    "position you are looking for is no longer accepting applications",
    "is no longer accepting applications",
    "job posting you're looking for might have closed"
  ];

  const lines = text.split(/[\n\r.]+/).map(l => l.trim()).filter(l => l.length > 5);
  
  for (const phrase of targetPhrases) {
    const targetWords = phrase.match(/\w+/g);
    if (!targetWords) continue;
    
    for (const line of lines) {
      const lineWords = new Set(line.match(/\w+/g) || []);
      let matches = 0;
      for (const tw of targetWords) {
        if (lineWords.has(tw)) matches++;
      }
      // If a single sentence contains >= 80% of the words from our target phrase, treat it as a match
      if (matches / targetWords.length >= 0.8) {
        return true;
      }
    }
  }
  return false;
}
