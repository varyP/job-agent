import type { Page } from "playwright";
import { parse as parseYaml } from "yaml";
import { answerForLabel, fillFieldVerified } from "./fill-common.js";

/**
 * Accessibility-tree field discovery. The installed Playwright (1.60) has no
 * page.accessibility.snapshot(); locator.ariaSnapshot() (YAML) is the supported
 * API. Used as a semantic sweep to catch form fields the CSS-selector path
 * misses (unlabeled React widgets, non-Lever markup), never as a replacement
 * for it.
 */

export type A11yRole = "textbox" | "combobox" | "listbox" | "radio" | "checkbox" | "button";

export interface A11yField {
  role: A11yRole;
  name: string;
  required: boolean;
  checked: boolean;
  disabled: boolean;
}

const FIELD_ROLES = new Set<string>(["textbox", "combobox", "listbox", "radio", "checkbox", "button"]);

const NODE_RE = /^([a-z]+)\s+"(.*)"\s*((?:\[[^\]]*\]\s*)*)$/;

function parseNodeKey(key: string): A11yField | null {
  const m = key.match(NODE_RE);
  if (!m) return null;
  const [, role, name, attrs] = m;
  if (!FIELD_ROLES.has(role)) return null;
  return {
    role: role as A11yRole,
    name: name.trim(),
    required: /[✱*]\s*$/.test(name.trim()),
    checked: /\[checked\]/.test(attrs ?? ""),
    disabled: /\[disabled\]/.test(attrs ?? ""),
  };
}

function walk(node: unknown, out: A11yField[]): void {
  if (node == null) return;
  if (typeof node === "string") {
    const f = parseNodeKey(node);
    if (f) out.push(f);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) walk(item, out);
    return;
  }
  if (typeof node === "object") {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const f = parseNodeKey(key);
      if (f) out.push(f);
      walk(value, out);
    }
  }
}

/** Pure parser for ariaSnapshot YAML — exported for tests. */
export function parseAriaSnapshot(snapshotYaml: string): A11yField[] {
  let doc: unknown;
  try {
    doc = parseYaml(snapshotYaml);
  } catch {
    return [];
  }
  const out: A11yField[] = [];
  walk(doc, out);
  return out;
}

export async function enumerateA11yFields(page: Page): Promise<A11yField[]> {
  const snapshot = await page
    .locator("body")
    .ariaSnapshot({ timeout: 5000 })
    .catch(() => "");
  if (!snapshot) return [];
  return parseAriaSnapshot(snapshot);
}

/**
 * Semantic fill sweep: resolve textbox/combobox fields by role+name and fill any
 * the CSS path left empty. Native selects, radios, and checkboxes stay with the
 * existing container-based logic.
 */
export async function fillFieldsViaA11y(page: Page): Promise<number> {
  let filled = 0;
  let fields: A11yField[];
  try {
    fields = await enumerateA11yFields(page);
  } catch {
    return 0;
  }

  const seen = new Set<string>();
  for (const field of fields) {
    if (field.role !== "textbox" && field.role !== "combobox") continue;
    if (field.disabled || !field.name) continue;
    if (seen.has(`${field.role}:${field.name}`)) continue;
    seen.add(`${field.role}:${field.name}`);

    const value = answerForLabel(field.name, field.required);
    if (!value) continue;

    let loc = page.getByRole(field.role, { name: field.name, exact: true }).first();
    if ((await loc.count().catch(() => 0)) === 0) {
      loc = page.getByRole(field.role, { name: field.name }).first();
      if ((await loc.count().catch(() => 0)) === 0) continue;
    }
    if (!(await loc.isVisible().catch(() => false))) continue;

    const tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => "");
    if (tag === "select") continue;
    if (tag !== "input" && tag !== "textarea") continue;

    const skip = await loc
      .evaluate((el) => {
        const input = el as HTMLInputElement;
        if (input.disabled || input.readOnly) return true;
        const type = input.getAttribute("type") ?? "";
        return ["hidden", "file", "checkbox", "radio", "submit", "button"].includes(type);
      })
      .catch(() => true);
    if (skip) continue;

    const existing = (await loc.inputValue().catch(() => "")) ?? "";
    if (existing.trim()) continue;

    if (await fillFieldVerified(loc, value)) {
      console.log(`  A11y fill: ${field.role} "${field.name}"`);
      filled++;
    }
  }
  return filled;
}
