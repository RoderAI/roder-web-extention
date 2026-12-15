import { computeAccessibleName, getRole } from "dom-accessibility-api";
export function implicitRole(element: HTMLElement): string | undefined {
  const role = getRole(element);
  return role === "presentation" || role === "none"
    ? undefined
    : (role ??
        (element.isContentEditable && element.hasAttribute("contenteditable")
          ? "textbox"
          : undefined));
}
const normalize = (value: string) =>
  value.replace(/[\s\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
export function accessibleName(el: HTMLElement): string | undefined {
  return normalize(computeAccessibleName(el)) || undefined;
}
function visible(el: HTMLElement) {
  return (
    !el.closest('[aria-hidden="true"],[inert]') &&
    el.checkVisibility({ checkVisibilityCSS: true }) &&
    el.getClientRects().length > 0
  );
}
export function byRole(role: string, name?: string) {
  if (!role?.trim()) throw Error("A non-empty role is required");
  return Array.from(document.querySelectorAll<HTMLElement>("*")).filter(
    (el) =>
      el instanceof HTMLElement &&
      implicitRole(el) === role &&
      visible(el) &&
      (name === undefined || (accessibleName(el) ?? "") === normalize(name)),
  );
}
export async function waitFor({
  role,
  name,
  state = "visible",
  timeoutMs = 3000,
}: {
  role: string;
  name?: string;
  state?: string;
  timeoutMs?: number;
}) {
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 0 ||
    timeoutMs > 10000 ||
    !["visible", "hidden"].includes(state)
  )
    throw Error("Expected visible or hidden and timeoutMs between 0 and 10000");
  const end = performance.now() + timeoutMs;
  for (;;) {
    const count = byRole(role, name).length;
    if (state === "visible" && count > 1)
      throw Error("Ambiguous element target");
    if (
      (count === 1 && state === "visible") ||
      (count === 0 && state === "hidden")
    )
      return { state, role, name };
    if (performance.now() >= end)
      throw Error("Timed out waiting for " + state + " " + role);
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(100, end - performance.now())),
    );
  }
}
export function domSnapshot(selector?: string) {
  const roots = selector
    ? document.querySelectorAll(selector)
    : [document.body];
  if (roots.length !== 1 || !(roots[0] instanceof HTMLElement))
    throw Error("Choose one DOM snapshot root");
  const lines: string[] = [];
  let left = 16000,
    visited = 0,
    cut = false;
  function row(depth: number, line: string) {
    const text = "  ".repeat(Math.min(depth, 12)) + "- " + line;
    if (text.length + 1 > left || lines.length >= 140) {
      cut = true;
      return;
    }
    left -= text.length + 1;
    lines.push(text);
  }
  function walk(node: Node, depth: number, nesting = 0) {
    if (++visited > 12000 || nesting > 100) {
      cut = true;
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      const text = normalize(node.textContent ?? "");
      if (text && node.parentElement && visible(node.parentElement))
        row(
          depth,
          "text: " +
            JSON.stringify(text.slice(0, 500) + (text.length > 500 ? "…" : "")),
        );
      return;
    }
    if (
      !(node instanceof HTMLElement) ||
      node.matches(
        'script,style,noscript,template,[hidden],[inert],[aria-hidden="true"],option',
      ) ||
      getComputedStyle(node).display === "none"
    )
      return;
    const role = implicitRole(node);
    if (role && visible(node)) {
      const name = accessibleName(node);
      let entry =
        normalize(role).slice(0, 50) + (name ? " " + JSON.stringify(name) : "");
      if (role === "heading")
        entry +=
          " [level=" +
          Number(
            node.getAttribute("aria-level") || node.tagName.slice(1) || 2,
          ) +
          "]";
      if (node.matches(':disabled,[aria-disabled="true"]'))
        entry += " [disabled]";
      if (node.matches(':checked,[aria-checked="true"]')) entry += " [checked]";
      if (node.matches('[aria-expanded="true"]')) entry += " [expanded]";
      if (node.matches('[aria-selected="true"]')) entry += " [selected]";
      const leaf =
        node.matches("input,textarea,select, [contenteditable=true]") ||
        (name &&
          name === normalize(node.innerText) &&
          !node.querySelector("button,a,input,[role]"));
      row(depth, entry + (!leaf && node.childNodes.length ? ":" : ""));
      if (leaf) return;
      depth++;
    }
    for (const child of node.childNodes) {
      if (cut) break;
      walk(child, depth, nesting + 1);
    }
  }
  walk(roots[0], 0);
  if (cut) lines.push("… truncated. Scope the snapshot with selector.");
  return lines.join("\n") || "(empty)";
}
