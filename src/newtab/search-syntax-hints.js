import { searchHints } from "../lib/search-hints.js";

let instances = 0;

/**
 * A dropdown under a search box that offers filters after ":" and values after
 * a prefix such as `is:`. Tab or a click accepts; Enter accepts only a
 * highlighted row, so a finished query still opens its first result.
 */
export function createSearchSyntaxHints(input, getSources = () => ({})) {
  const id = `searchHints${++instances}`;
  const list = document.createElement("div");
  list.id = id;
  list.className = "search-hints";
  list.hidden = true;
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Search filters");
  input.parentElement.classList.add("search-hints-host");
  input.parentElement.append(list);
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", id);
  input.setAttribute("aria-expanded", "false");

  let hints = null;
  let active = -1;

  function refresh(event) {
    const caret = input.selectionStart;
    hints = event?.isComposing || caret !== input.selectionEnd
      ? null
      : searchHints(input.value.slice(0, caret), getSources?.() || {});
    if (!hints) return close();
    active = hints.preselect && hints.options[0].insert ? 0 : -1;
    list.replaceChildren(...hints.options.map(row));
    list.hidden = false;
    list.scrollTop = 0;
    input.setAttribute("aria-expanded", "true");
    highlight();
  }

  function row(option, index) {
    const node = document.createElement("div");
    node.id = `${id}-${index}`;
    node.className = "search-hints__option";
    node.setAttribute("role", "option");
    if (!option.insert) node.setAttribute("aria-disabled", "true");
    for (const part of ["syntax", "meaning"]) {
      const text = document.createElement("span");
      text.className = `search-hints__${part}`;
      text.textContent = option[part];
      node.append(text);
    }
    // Keep focus, and with it the caret, in the search box.
    node.addEventListener("mousedown", event => event.preventDefault());
    node.addEventListener("click", () => accept(index));
    node.addEventListener("pointermove", () => {
      if (!option.insert || active === index) return;
      active = index;
      highlight();
    });
    return node;
  }

  function highlight() {
    [...list.children].forEach((node, index) => node.setAttribute("aria-selected", String(index === active)));
    if (active < 0) {
      input.removeAttribute("aria-activedescendant");
      return;
    }
    input.setAttribute("aria-activedescendant", `${id}-${active}`);
    list.children[active].scrollIntoView({ block: "nearest" });
  }

  function accept(index) {
    const option = hints?.options[index];
    if (!option?.insert) return;
    const after = input.value.slice(input.selectionStart).replace(/^\s+/u, "");
    const before = input.value.slice(0, hints.start) + option.insert;
    input.value = before + after;
    input.setSelectionRange(before.length, before.length);
    // Runs the search, and reopens this list on the values of a chosen prefix.
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function close() {
    hints = null;
    active = -1;
    list.hidden = true;
    list.replaceChildren();
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }

  function handleKeydown(event) {
    if (!hints || event.isComposing) return;
    const plain = !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey;
    const selectable = hints.options.some(option => option.insert);
    if (event.key === "Escape") {
      close();
    } else if (plain && selectable && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const count = hints.options.length;
      active = event.key === "ArrowDown" ? (active + 1) % count : (active <= 0 ? count : active) - 1;
      highlight();
    } else if (plain && selectable && event.key === "Tab") {
      accept(Math.max(0, active));
    } else if (plain && event.key === "Enter" && active >= 0) {
      accept(active);
    } else {
      if (["ArrowLeft", "ArrowRight", "Home", "End", "Enter", "Tab"].includes(event.key)) close();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  const listeners = { input: refresh, click: refresh, compositionend: refresh, blur: close, keydown: handleKeydown };
  for (const [type, listener] of Object.entries(listeners)) input.addEventListener(type, listener);

  return {
    destroy() {
      for (const [type, listener] of Object.entries(listeners)) input.removeEventListener(type, listener);
      list.remove();
    }
  };
}
