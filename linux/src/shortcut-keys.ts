export function popoverShortcutFromKey(event: Pick<KeyboardEvent,
  "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey" | "getModifierState">): string | undefined {
  const { code, ctrlKey, altKey, shiftKey, metaKey } = event;
  if ((!ctrlKey && !altKey && !metaKey) || event.getModifierState("AltGraph")) return;
  if (!/^(?:Key[A-Z]|Digit[0-9]|F(?:[1-9]|1[0-2])|Space|Arrow(?:Up|Down|Left|Right)|Comma|Period|Slash)$/.test(code)) return;
  const key = code.replace(/^(Key|Digit)/, "");
  return [ctrlKey && "Ctrl", altKey && "Alt", shiftKey && "Shift", metaKey && "Super", key]
    .filter(Boolean).join("+");
}
