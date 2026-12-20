import type { Page } from "playwright";
import { newSearchPage } from "./browser.js";

const PERPLEXITY_HOME = "https://www.perplexity.ai/";
export const DEFAULT_TIMEOUT_MS = 90_000;

// Composer selector — 2026-11-16 UI redesign removed the #ask-input textarea
// (verified live: page renders, but #ask-input no longer exists). The ask box
// is now a contenteditable div[role=textbox], aria-label "Type @ for connectors".
const ASK_INPUT = 'div[role="textbox"][contenteditable="true"]';

// Maps source name to its SVG icon id in the Perplexity UI — locale-independent
const SOURCE_ICON: Record<string, string> = {
  web:      "#pplx-icon-world",
  academic: "#pplx-icon-books",
  social:   "#pplx-icon-social",
};

export interface Source {
  title: string;
  url: string;
}

export interface SearchResult {
  answer: string;
  sources: Source[];
}

const log = (msg: string) => console.error(`[perplexity-web-mcp] ${msg}`);

export async function search(query: string, timeoutMs: number, model?: string, project?: string): Promise<SearchResult> {
  log(`Search: "${query}" (timeout: ${timeoutMs}ms, model: ${model ?? "default"}, project: ${project ?? "main"})`);
  return runSearch(query, timeoutMs, null, model, project);
}

export async function searchWithSources(query: string, timeoutMs: number, sources: string[], model?: string, project?: string): Promise<SearchResult> {
  log(`Search: "${query}" sources=[${sources.join(",")}] (timeout: ${timeoutMs}ms, model: ${model ?? "default"}, project: ${project ?? "main"})`);
  return runSearch(query, timeoutMs, sources, model, project);
}

// Normalizes a project arg (UUID or full URL) into the project page URL.
export function projectUrl(project: string): string {
  if (/^https?:\/\//i.test(project)) return project;
  return `https://www.perplexity.ai/projects/${project.replace(/^\/+/, "")}`;
}

// Model names as they appear in the UI model selector (2026-09).
// Max-tier models omitted — account has Pro, not Max.
// 2026-10-07: UI renamed — Best->"Nejští" (locale CZECH now; label is locale
// dependent!), GPT-5.6 Terra gone -> GPT-6.1 Sol selectable, Claude Sonnet 5
// -> Sonnet 5.5. Max-tagged entries listed but unselectable on Pro.
const MODEL_LABELS: Record<string, string> = {
  "best": "Nejlepší",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6.2-astra": "GPT-6.2 Astra",
  "gpt-6.3-astra": "GPT-6.3 Astra",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-5.6-terra": "GPT-5.6 Terra",
  "gemini-3.8-flash": "Gemini 3.8 Flash",
  "gemini-4-carbon": "Gemini 4 Carbon",
  "gemini-helium": "Gemini Helium",
  "gemini-4-neon": "Gemini 4 Neon",
  "claude-sonnet-5": "Claude Sonnet 5",
  "claude-sonnet-5-5": "Claude Sonnet 5.5",
  "claude-opus-5-5": "Claude Opus 5.5",
  "claude-fable-5-2": "Claude Fable 5.2",
  "kimi-k3": "Kimi K3",
  "glm-5.3": "GLM 5.3",
  "grok-4.6": "Grok 4.6",
  "grok-4.7": "Grok 4.7",
  "nemotron-3-ultra": "Nemotron 3 Ultra",
  "nemotron-3.5-super-vl": "Nemotron 3.5 Super VL",
};

// Locale-robust matcher: UI renders in the browser's language (CZ label
// "Nejlepší" vs EN "Best"). Substring label match fails when labels are
// localized; fall back to OR of known aliases per model key.
const MODEL_ALIASES: Record<string, string[]> = {
  best: ["Nejlepší", "Best"],
};

// Opens the model selector and picks the given model.
// The trigger button shows the CURRENTLY SELECTED model name (not the word
// "Model") — locate it by its chevron-down icon + non-empty label.
// A synthetic DOM .click() is ignored by the UI; a real mouse click at the
// button's coordinates is required.
export async function selectModel(page: Page, model: string): Promise<void> {
  const label = MODEL_LABELS[model];
  if (!label) throw new Error(`Unknown model: ${model}`);
  const aliases = MODEL_ALIASES[model] || [label];

  // 2026-11-24: the sidebar "Teammates" toggle is now the first chevron-down
  // button with text on the page — the old heuristic clicked it and the model
  // menu never opened (selectModel timeout). The composer's model selector is
  // the chevron button whose label IS a model name.
  const allLabels = [...Object.values(MODEL_LABELS), ...Object.values(MODEL_ALIASES).flat()];
  const box = await page.evaluate((labels: string[]) => {
    const chevBtns = Array.from(document.querySelectorAll("button")).filter(b => {
      const use = b.querySelector("use");
      const href = use?.getAttribute("xlink:href") || use?.getAttribute("href") || "";
      return href === "#pplx-icon-chevron-down" && !!(b.innerText || "").trim();
    });
    // Pass 1: model selector displays the currently selected model name
    let btn = chevBtns.find(b => labels.includes((b.innerText || "").trim()));
    // Pass 2: fallback — first chevron button sharing a container with the
    // ask textbox (composer), e.g. when the label set is stale
    if (!btn) {
      let scope = document.querySelector('div[role="textbox"][contenteditable="true"]');
      while (scope && scope !== document.body && !btn) {
        scope = scope.parentElement;
        if (!scope) break;
        const container: Element = scope;
        btn = chevBtns.find(b => container.contains(b));
      }
    }
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (btn.innerText || "").trim() };
  }, allLabels);
  if (!box) throw new Error("Model selector button not found");

  // If the composer already shows the wanted model (or an alias of it), skip
  if (aliases.includes(box.text)) {
    log(`Model already selected: ${box.text}`);
    return;
  }

  await page.mouse.click(box.x, box.y);
  await page.waitForTimeout(1000);

  // Menu items are role=menu entries whose text contains the model label.
  // Locale-robust: use OR of aliases when defined (CZ "Nejlepší" vs EN "Best").
  const pattern = aliases.join("|");
  const item = page.locator('[role="menu"] [role="menuitemradio"], [role="menu"] [role="menuitem"], [role="menu"] [role="option"], [role="menuitemradio"], [role="menuitem"], [role="option"]')
    .filter({ hasText: new RegExp(pattern) }).first();
  await item.waitFor({ state: "visible", timeout: 5_000 });
  await item.click();
  await page.waitForTimeout(500);
  log(`Model selected: ${label}`);
}

async function runSearch(query: string, timeoutMs: number, sources: string[] | null, model?: string, project?: string): Promise<SearchResult> {
  const page = await newSearchPage();

  try {
    const startUrl = project ? projectUrl(project) : PERPLEXITY_HOME;
    log(`Navigating to ${project ? "project " : ""}perplexity.ai...`);
    await page.goto(startUrl, { waitUntil: "domcontentloaded" });
    await dismissDialogs(page);

    // Wait for the search input to be ready before any further interaction
    await page.locator(ASK_INPUT).first().waitFor({ state: "visible", timeout: 10_000 });

    // Cookie/consent modal can render AFTER the input becomes visible (slow
    // clients; seen 2026-10-03 on pop-os local instance) — its full-screen
    // .inset-0 overlay then eats the model-selector mouse click. Dismiss again
    // now that the DOM has settled.
    await dismissDialogs(page);

    if (model) {
      log(`Selecting model: ${model}...`);
      try {
        await selectModel(page, model);
      } catch (e) {
        if (project) {
          // Project pages have a different settings picker (preset menu with
          // nested Radix submenu that resists automation, 2026-10-02). The
          // project's own default model applies — continue instead of failing.
          log(`Model selection failed on project page (${(e as Error).message.split('\n')[0]}) — using project default model.`);
        } else {
          throw e;
        }
      }
    }

    if (sources) {
      log(`Selecting sources: [${sources.join(", ")}]...`);
      await selectSources(page, sources);
    }

    log("Typing query...");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);

    const searchBox = page.locator(ASK_INPUT).first();
    await searchBox.waitFor({ state: "visible", timeout: 10_000 }).catch(async (err) => {
      const bodyHtml = await page.evaluate(() => document.body.innerHTML.slice(0, 5000));
      log(`DOM dump (first 5000 chars):\n${bodyHtml}`);
      throw err;
    });
    await searchBox.click();
    await searchBox.fill(query);
    await searchBox.press("Enter");

    log("Waiting for answer to complete...");
    // Poll until the answer paragraph stabilizes (or the anonymous login wall /
    // the sources badge appears). The old "button with digits" heuristic fires
    // too early on sidebar/toolbar buttons.
    const outcome = await waitForCompletion(page, timeoutMs, query);
    if (outcome === "wall") {
      // Anonymous wall — Perplexity often answers the 2nd query from the
      // same session, so retry once before giving up.
      log("Anonymous login wall hit, retrying query...");
      const retryBox = page.locator(ASK_INPUT).first();
      await retryBox.click();
      await retryBox.fill(query);
      await retryBox.press("Enter");
      await waitForCompletion(page, timeoutMs, query);
    }

    await dismissDialogs(page);

    log("Extracting answer from DOM...");
    const [answerRaw, citedSources] = await Promise.all([
      extractAnswer(page),
      extractSources(page),
    ]);
    // 2026 UI: the thread panel starts with the question bubble — strip it.
    const answer = stripQuestionEcho(answerRaw, query);

    log(`Done. Answer length: ${answer.length} chars, sources: ${citedSources.length}`);
    return { answer, sources: citedSources };
  } finally {
    await page.close();
  }
}

// Selects the given sources in the Perplexity "Connecteurs et sources" submenu.
// All icon IDs are locale-independent — they don't change with UI language.
async function selectSources(page: Page, sources: string[]): Promise<void> {
  const targetIcons = sources.map(s => SOURCE_ICON[s]).filter(Boolean);
  if (targetIcons.length === 0) return;

  // Open the "+" menu — located by its icon #pplx-icon-plus
  const addBtnLabel = await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('button[aria-haspopup="menu"]')).find(b => {
      const use = b.querySelector('use');
      return use && (use.getAttribute('xlink:href') === '#pplx-icon-plus' || use.getAttribute('href') === '#pplx-icon-plus');
    });
    return btn?.getAttribute('aria-label') ?? null;
  });
  if (!addBtnLabel) throw new Error("Could not find the + (add) button on Perplexity");
  await page.locator(`button[aria-label="${addBtnLabel}"]`).click();
  await page.waitForTimeout(300);

  // Open "Connecteurs et sources" submenu — located by its icon #pplx-icon-plug
  const connLabel = await page.evaluate(() => {
    const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => {
      const use = el.querySelector('use');
      return use && (use.getAttribute('xlink:href') === '#pplx-icon-plug' || use.getAttribute('href') === '#pplx-icon-plug');
    });
    return item?.getAttribute('aria-label') ?? item?.textContent?.trim() ?? null;
  });
  if (!connLabel) throw new Error("Could not find 'Connecteurs et sources' menuitem");
  await page.locator('[role="menuitem"]').filter({ hasText: connLabel.slice(0, 10) }).click();
  await page.locator('[role="menuitemcheckbox"]').first().waitFor({ state: "visible", timeout: 3_000 });

  // Read current state of all checkboxes
  const getCheckboxInfo = (iconId: string) => page.evaluate((id) => {
    const item = Array.from(document.querySelectorAll('[role="menuitemcheckbox"]')).find(el => {
      const use = el.querySelector('use');
      return use && (use.getAttribute('xlink:href') === id || use.getAttribute('href') === id);
    });
    return item ? { label: item.getAttribute('aria-label') ?? item.textContent?.trim() ?? "", checked: item.getAttribute('aria-checked') === 'true' } : null;
  }, iconId);

  // Build the desired state: check targets, uncheck everything else
  const allIcons = Object.values(SOURCE_ICON);
  for (const icon of allIcons) {
    const info = await getCheckboxInfo(icon);
    if (!info || !info.label) continue;
    const shouldBeChecked = targetIcons.includes(icon);
    if (info.checked !== shouldBeChecked) {
      await page.locator('[role="menuitemcheckbox"]').filter({ hasText: info.label }).click();
      await page.waitForTimeout(200);
    }
  }

  // Close menus
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
}

// Strips the echoed question bubble from the start of an extracted answer.
// 2026-11-16: the echo can run the whole query together (newlines collapse to
// nothing during extraction, e.g. "tykáním.Popis"), so match whitespace-
// insensitively: walk both strings ignoring whitespace until the query is
// consumed, then drop that prefix. Falls back to the old 60-char strip.
export function stripQuestionEcho(answer: string, query: string): string {
  let out = (answer ?? "").trim();
  const qChars = (query ?? "").trim().replace(/\s+/g, "");
  if (qChars) {
    const aChars = out;
    let i = 0, q = 0;
    while (q < qChars.length && i < aChars.length) {
      if (/\s/.test(aChars[i])) { i++; continue; }
      if (aChars[i] === qChars[q]) { i++; q++; continue; }
      break;
    }
    if (q === qChars.length) return aChars.slice(i).trim();
  }
  const qhead = (query ?? "").trim().slice(0, 60);
  if (qhead && out.startsWith(qhead)) return out.slice(qhead.length).trim();
  // The question bubble can ELIDE spans of the query (observed 2026-11-16:
  // the word "ekonomický" dropped mid-bubble), breaking prefix matching.
  // The echo does end with the query's tail, though — cut through its first
  // occurrence. The tail is instruction text, never part of a real answer.
  const qtail = (query ?? "").trim().slice(-35);
  if (qtail.length >= 15) {
    const t = out.indexOf(qtail);
    if (t !== -1) return out.slice(t + qtail.length).trim();
  }
  return out;
}

// Waits until the answer in the thread-content area stabilizes, the anonymous
// login wall appears, or the timeout elapses. Returns "ok" | "wall" | "timeout".
export async function waitForCompletion(page: Page, timeoutMs: number, query: string | null = null): Promise<"ok" | "wall" | "timeout"> {
  const deadline = Date.now() + timeoutMs;
  const POLL_MS = 1500;
  let lastLen = -1;
  let stableSince = 0;
  const STABLE_NEEDED = 2; // consecutive stable polls (~3 s of no change)

  while (Date.now() < deadline) {
    await page.waitForTimeout(POLL_MS);
    const state = await page.evaluate((qtext: string | null) => {
      const tc = document.querySelector('div[class*="thread-content"]') ?? document.querySelector('[role="tabpanel"]');
      const body = document.body.innerText;
      let panelText = (tc as HTMLElement | null)?.innerText.trim() ?? "";
      // 2026-11-16: the panel opens with the echoed question bubble, which the
      // old heuristic mistook for a finished answer (echo bug). Measure only
      // text BEYOND the echo — while the model is still generating, that is
      // empty and the poller keeps waiting regardless of UI language.
      if (qtext) {
        const head = qtext.trim().slice(0, 40);
        const idx = panelText.indexOf(head);
        if (idx !== -1) {
          const echoEnd = idx + Math.min(qtext.trim().length, panelText.length - idx);
          panelText = (panelText.slice(0, idx) + panelText.slice(echoEnd)).trim();
        }
      }
      return {
        answerLen: panelText.length,
        hasSources: /Sources\s*\n?\s*\d+/i.test(body),
        generating: /Searching the web|Researching|Starting/i.test(body),
        wall: /Sign up and repeat your request/i.test(body),
      };
    }, query);

    if (state.wall) return "wall";
    // Done = sources badge present, no "Searching" indicator, AND the answer
    // text has stopped growing. The badge appears before the text finishes
    // streaming, so returning on the badge alone truncates the answer.
    if (state.answerLen === lastLen && state.answerLen > 0) {
      stableSince++;
      const settled = stableSince >= STABLE_NEEDED && state.answerLen > 50;
      if (settled && state.hasSources && !state.generating) return "ok";
      if (settled && !state.generating) return "ok";
    } else {
      stableSince = 0;
    }
    lastLen = state.answerLen;
  }
  return "timeout";
}

export async function dismissDialogs(page: Page): Promise<void> {
  // Generic dismiss first: Escape closes open menus, bottom sheets and toast
  // overlays that would otherwise intercept the model-selector click
  // ("subtree intercepts pointer events" TimeoutError, seen 2026-10-02).
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(300);
  // Cookie policy bottom sheet (project pages, seen 2026-10-02) — buttons
  // "Allow all" / "Only necessary". Old FR/EN banner variants kept too.
  const cookieBtn = page.locator(
    'button:has-text("Cookies nécessaires"), button:has-text("Necessary cookies"), button:has-text("Allow all"), button:has-text("Only necessary"), button:has-text("Povolit vše"), button:has-text("Jen nezbytné"), button:has-text("Pouze nezbytné"), button:has-text("Přijmout vše")'
  ).first();
  if (await cookieBtn.isVisible({ timeout: 1_500 }).catch(() => false)) {
    log("Dismissing cookie banner...");
    await cookieBtn.click().catch(() => {});
    await page.waitForTimeout(300);
  }

  // Login/signup overlay — Perplexity renders this as a generic div, not a <dialog>.
  // The close button text is "Fermer" (FR) or has aria-label "Close" (EN).
  const closeBtn = page.locator(
    'button:has-text("Fermer"), button[aria-label="Close"], button[aria-label="Fermer"]'
  ).first();
  if (await closeBtn.isVisible({ timeout: 1_500 }).catch(() => false)) {
    log("Dismissing login overlay...");
    await closeBtn.click().catch(() => {});
    await page.waitForTimeout(300);
  }
}

export async function extractAnswer(page: Page): Promise<string> {
  return page.evaluate(() => {
    // 2026 UI: answer lives in div[class*="thread-content"]; old UI used [role="tabpanel"]
    const panel =
      document.querySelector('div[class*="thread-content"]') ??
      document.querySelector('[role="tabpanel"]');
    if (!panel) return "";

    function getCleanText(el: Element): string {
      let text = "";
      for (const node of Array.from(el.childNodes)) {
        if (node.nodeType === Node.TEXT_NODE) {
          text += node.textContent ?? "";
        } else if (node.nodeType === Node.ELEMENT_NODE) {
          const child = node as Element;
          const style = window.getComputedStyle(child);
          // Skip citation chips: pointer cursor + short text (e.g. "wikipedia+3")
          if (style.cursor === "pointer" && (child.textContent?.trim().length ?? 0) < 40) {
            continue;
          }
          text += getCleanText(child);
        }
      }
      return text;
    }

    const parts: string[] = [];
    const seen = new Set<string>();

    panel.querySelectorAll("h2, h3, p, li, pre code").forEach((el) => {
      if (el.tagName === "P" && el.closest("li")) return;
      if (el.tagName === "LI" && el.querySelector("li")) return;

      const tag = el.tagName.toLowerCase();
      const text = getCleanText(el).trim().replace(/\s+/g, " ");
      if (!text || seen.has(text)) return;
      seen.add(text);

      if (tag === "h2" || tag === "h3") {
        parts.push(`\n## ${text}\n`);
      } else if (tag === "code") {
        parts.push("```\n" + text + "\n```");
      } else if (tag === "li") {
        parts.push("- " + text);
      } else {
        parts.push(text);
      }
    });

    let result = parts.join("\n").trim();
    if (!result) {
      // Fallback: no block elements found (Perplexity sometimes renders answer
      // as plain text nodes or unusual tags) — use visible innerText of the panel.
      result = (panel as HTMLElement).innerText.trim();
    }
    return result;
  });
}

export async function extractSources(page: Page): Promise<Source[]> {
  return page.evaluate(() => {
    const sources: { title: string; url: string }[] = [];
    const seen = new Set<string>();

    document.querySelectorAll<HTMLAnchorElement>('a[href^="http"]').forEach((link) => {
      const url = link.href;
      if (seen.has(url) || url.includes("perplexity.ai")) return;
      if (/perplexity\.com\/hub\/(legal|privacy)/i.test(url)) return;
      seen.add(url);
      const title = link.textContent?.trim() || new URL(url).hostname;
      sources.push({ title, url });
    });

    return sources.slice(0, 10);
  });
}
