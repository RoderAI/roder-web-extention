import { domSnapshot, waitFor } from "./semantics";
import { attachFile, captions } from "./context";
import { captureSnapshot, getPageText } from "./snapshot";
import { safeFieldValue } from "../shared/redaction";
import {
  resolveTarget,
  focused,
  highlight,
  probe,
  selectOption,
} from "./actions";
import { documentToken } from "./refs";
import { maskSecrets, settle } from "./observation";
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const supported = [
    "attachFile",
    "captions",
    "ping",
    "domSnapshot",
    "waitFor",
    "snapshot",
    "getText",
    "highlight",
    "probe",
    "focused",
    "viewport",
    "mask",
    "settle",
    "select",
  ];
  if (!supported.includes(message?.type)) return false;
  void (async () => {
    switch (message.type) {
      case "attachFile":
        return attachFile(message);
      case "captions":
        return captions();
      case "domSnapshot":
        return { tree: domSnapshot(message.selector) };
      case "waitFor":
        return waitFor(message);
      case "ping":
        return { documentToken };
      case "snapshot":
        return { snapshot: captureSnapshot(message.include) };
      case "getText": {
        if (
          !message.role &&
          !message.name &&
          !message.ref &&
          !message.selector &&
          !message.text
        )
          return { text: getPageText() };
        const target = resolveTarget(message);
        const text =
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement
            ? (safeFieldValue(target.value, target, 12000) ?? "")
            : target.innerText.slice(0, 12000);
        return { text };
      }
      case "highlight":
        return highlight(message);
      case "probe":
        return probe(message);
      case "select":
        return selectOption(message);
      case "focused":
        return focused(message.ref);
      case "viewport":
        return {
          width: innerWidth,
          height: innerHeight,
          scrollX,
          scrollY,
          ratio: devicePixelRatio,
        };
      case "mask":
        maskSecrets(message.on);
        return {};
      case "settle":
        await settle();
        return {};
    }
  })()
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((error) =>
      sendResponse({ ok: false, error: String(error.message ?? error) }),
    );
  return true;
});
