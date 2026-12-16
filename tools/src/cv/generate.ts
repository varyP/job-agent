import fs from "node:fs";
import path from "node:path";
import {
  filterVerifiedBullets,
  filterVerifiedProjects,
  loadProfile,
  bulletText,
} from "../profile.js";
import { BASE_CV_TXT, OUTPUT_ROOT, REPO_ROOT } from "../paths.js";
import type { Profile } from "../types.js";
import { renderHtmlToPdf } from "./pdf.js";
import { loadQueue } from "./tailor.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatMonthYear(ym: string): string {
  const [year, month] = ym.slice(0, 7).split("-");
  const monthName = MONTHS[parseInt(month, 10) - 1];
  return monthName ? `${monthName} ${year}` : year;
}

function formatDates(d: { start: string; end: string | null; current?: boolean }): string {
  const start = formatMonthYear(d.start);
  const end = d.current || !d.end ? "Present" : formatMonthYear(d.end);
  return `${start} -- ${end}`;
}

export function profileToAtsText(profile: Profile): string {
  const lines: string[] = [];
  lines.push(profile.personal.name);
  lines.push(
    [profile.personal.location, profile.personal.email, profile.personal.phone, profile.personal.links?.linkedin]
      .filter(Boolean)
      .join(" | ")
  );
  lines.push("");
  lines.push("SUMMARY");
  lines.push(profile.summary.trim());
  lines.push("");
  lines.push("SKILLS");
  for (const s of profile.skills ?? []) {
    lines.push(`${s.category}: ${s.items.join(", ")}`);
  }
  lines.push("");
  lines.push("EXPERIENCE");
  for (const exp of profile.experience) {
    lines.push(`${exp.title} | ${exp.company} | ${formatDates(exp.dates)} | ${exp.location}`);
    for (const b of filterVerifiedBullets(exp.bullets)) {
      lines.push(`- ${b}`);
    }
    lines.push("");
  }
  if (profile.education?.length) {
    lines.push("EDUCATION");
    for (const ed of profile.education) {
      lines.push(
        `${ed.degree} | ${ed.institution} | ${formatDates({ start: ed.dates.start, end: ed.dates.end, current: false })}`
      );
    }
    lines.push("");
  }
  const projects = filterVerifiedProjects(profile.projects) ?? [];
  if (projects.length) {
    lines.push("PROJECTS");
    for (const p of projects) {
      lines.push(p.name);
      if (p.description) lines.push(p.description);
      if (p.outcome) lines.push(p.outcome);
    }
    lines.push("");
  }
  const awardsAndCerts = [...(profile.awards ?? []), ...(profile.certifications ?? [])];
  if (awardsAndCerts.length) {
    lines.push("AWARDS & CERTIFICATIONS");
    lines.push(awardsAndCerts.join(" | "));
  }
  return lines.join("\n").trim() + "\n";
}

function escapeHtml(str: string): string {
  return str.replace(/[&<>'"]/g, tag => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;'
  }[tag] || tag));
}

export function profileToHtml(profile: Profile): string {
  const templatePath = path.join(REPO_ROOT, "tools", "templates", "cv-template.html");
  let template = fs.readFileSync(templatePath, "utf-8");

  template = template.replace(/\{\{LANG\}\}/g, "en");
  template = template.replace(/\{\{NAME\}\}/g, escapeHtml(profile.personal.name));
  template = template.replace(/\{\{PAGE_WIDTH\}\}/g, "8.5in"); // standard letter/A4 approximate
  
  template = template.replace(/\{\{PHOTO\}\}/g, ""); 
  template = template.replace(/\{\{PHONE\}\}/g, escapeHtml(profile.personal.phone));
  template = template.replace(/\{\{EMAIL\}\}/g, escapeHtml(profile.personal.email));
  template = template.replace(/\{\{LOCATION\}\}/g, escapeHtml(profile.personal.location));

  const linkedin = profile.personal.links?.linkedin ?? "";
  // Print the address itself: ATS parsers read text, not link targets.
  const linkedinText = linkedin.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, "");
  template = template.replace(/\{\{LINKEDIN_URL\}\}/g, escapeHtml(linkedinText ? `https://www.${linkedinText}` : ""));
  template = template.replace(/\{\{LINKEDIN_DISPLAY\}\}/g, escapeHtml(linkedinText));

  const portfolio = profile.personal.links?.portfolio ?? profile.personal.links?.github ?? "";
  if (!portfolio) {
    template = template.replace(/<span class="separator">[^<]*<\/span>\s*<a[^>]*\{\{PORTFOLIO_URL\}\}[^>]*>[^<]*<\/a>/g, "");
  }
  template = template.replace(/\{\{PORTFOLIO_URL\}\}/g, escapeHtml(portfolio));
  template = template.replace(/\{\{PORTFOLIO_DISPLAY\}\}/g, portfolio ? "Portfolio" : "");

  template = template.replace(/\{\{SECTION_SUMMARY\}\}/g, "Summary");
  template = template.replace(/\{\{SUMMARY_TEXT\}\}/g, escapeHtml(profile.summary.trim()));
  
  template = template.replace(/\{\{SECTION_COMPETENCIES\}\}/g, "");
  template = template.replace(/\{\{COMPETENCIES\}\}/g, "");

  template = template.replace(/\{\{SECTION_EXPERIENCE\}\}/g, "Experience");
  const expHtml = profile.experience.map(exp => `
    <div class="job">
      <div class="job-header">
        <div>
          <div class="job-role">${escapeHtml(exp.title)}</div>
          <div class="job-company">${escapeHtml(exp.company)}</div>
        </div>
        <div style="text-align: right;">
          <div class="job-period">${escapeHtml(formatDates(exp.dates))}</div>
          <div class="job-location">${escapeHtml(exp.location)}</div>
        </div>
      </div>
      <ul>
        ${filterVerifiedBullets(exp.bullets).map(b => `<li>${escapeHtml(b)}</li>`).join("")}
      </ul>
    </div>
  `).join("");
  template = template.replace(/\{\{EXPERIENCE\}\}/g, expHtml);

  template = template.replace(/\{\{SECTION_PROJECTS\}\}/g, "Projects");
  const verifiedProjects = filterVerifiedProjects(profile.projects) ?? [];
  const projHtml = verifiedProjects.map(p => {
    const desc = p.description ?? "";
    const outcome = p.outcome ?? "";
    return `
    <div class="project">
      <div class="project-title">${escapeHtml(p.name)}</div>
      <div class="project-desc">${escapeHtml(desc)} ${escapeHtml(outcome)}</div>
    </div>`;
  }).join("");
  template = template.replace(/\{\{PROJECTS\}\}/g, projHtml);

  template = template.replace(/\{\{SECTION_EDUCATION\}\}/g, "Education");
  const eduHtml = (profile.education ?? []).map(ed => `
    <div class="edu-item">
      <div class="edu-header">
        <div>
          <span class="edu-title">${escapeHtml(ed.degree)}</span>
          <span class="edu-org"> — ${escapeHtml(ed.institution)}</span>
        </div>
        <div class="edu-year">${escapeHtml(formatDates({ start: ed.dates.start, end: ed.dates.end, current: false }))}</div>
      </div>
    </div>
  `).join("");
  template = template.replace(/\{\{EDUCATION\}\}/g, eduHtml);

  const certs = [...(profile.awards ?? []), ...(profile.certifications ?? [])];
  template = template.replace(/\{\{SECTION_CERTIFICATIONS\}\}/g, certs.length ? "Certifications & Awards" : "");
  const certHtml = certs.map(c => `<div class="cert-item"><div class="cert-title">${escapeHtml(c)}</div></div>`).join("");
  template = template.replace(/\{\{CERTIFICATIONS\}\}/g, certHtml);

  template = template.replace(/\{\{SECTION_SKILLS\}\}/g, "Skills");
  const skillsHtml = (profile.skills ?? []).map(s => `
    <div class="skill-category">${escapeHtml(s.category)}: <span class="skill-item">${escapeHtml(s.items.join(", "))}</span></div>
  `).join("");
  template = template.replace(/\{\{SKILLS\}\}/g, `<div class="skills-grid" style="display:flex;flex-direction:column;gap:4px;">${skillsHtml}</div>`);

  return template;
}

export function generateOutputs(profilePath?: string): { html: string; txt: string } {
  const profile = loadProfile(profilePath);
  const txt = profileToAtsText(profile);
  const html = profileToHtml(profile);
  fs.mkdirSync(OUTPUT_ROOT, { recursive: true });
  fs.writeFileSync(BASE_CV_TXT, txt);
  fs.writeFileSync(path.join(OUTPUT_ROOT, "base.html"), html);
  return { html, txt };
}

export function generateForJob(jobId: string, profilePath: string): string {
  const outDir = path.join(OUTPUT_ROOT, "tailored", jobId);
  fs.mkdirSync(outDir, { recursive: true });
  const profile = loadProfile(profilePath);
  const txt = profileToAtsText(profile);
  const html = profileToHtml(profile);
  fs.writeFileSync(path.join(outDir, "cv.txt"), txt);
  fs.writeFileSync(path.join(outDir, "cv.html"), html);
  return outDir;
}

export async function compileTailoredPdf(jobId: string): Promise<string> {
  const jobDir = path.join(OUTPUT_ROOT, "tailored", jobId);
  const htmlPath = path.join(jobDir, "cv.html");
  const pdfPath = path.join(jobDir, "cv.pdf");
  
  if (!fs.existsSync(htmlPath)) {
    throw new Error(`Tailored cv.html missing for ${jobId}`);
  }

  const html = fs.readFileSync(htmlPath, "utf-8");
  await renderHtmlToPdf(html, pdfPath, { format: "a4", baseDir: path.join(REPO_ROOT, "tools") });
  return pdfPath;
}

export async function resolveTailoredResumePaths(jobId: string): Promise<{ cvTxt: string; cvPdf: string | null }> {
  const tailoredDir = path.join(OUTPUT_ROOT, "tailored", jobId);
  const cvTxt = path.join(tailoredDir, "cv.txt");
  if (!fs.existsSync(tailoredDir) || !fs.existsSync(cvTxt)) {
    throw new Error(`Tailored CV missing for ${jobId}. Run tailor step first: ${tailoredDir}`);
  }
  
  let cvPdf = path.join(tailoredDir, "cv.pdf");
  if (!fs.existsSync(cvPdf)) {
    try {
      cvPdf = await compileTailoredPdf(jobId);
    } catch (e) {
      console.error(`  Tailored PDF compile skipped (${(e as Error).message})`);
      return { cvTxt, cvPdf: null };
    }
  }

  const job = loadQueue().find((j: any) => j.id === jobId);
  if (job) {
    const profile = loadProfile();
    const safeName = profile.personal.name.replace(/[^a-z0-9]/gi, "_");
    const safeOrg = (job.company || "Company").replace(/[^a-z0-9]/gi, "_");
    const safeRole = (job.title || "Role").replace(/[^a-z0-9]/gi, "_");
    const friendlyName = `${safeName}_${safeOrg}_${safeRole}.pdf`.replace(/_+/g, "_");
    const friendlyPath = path.join(tailoredDir, friendlyName);
    if (!fs.existsSync(friendlyPath)) {
      fs.copyFileSync(cvPdf, friendlyPath);
    }
    return { cvTxt, cvPdf: friendlyPath };
  }
  
  return { cvTxt, cvPdf };
}
