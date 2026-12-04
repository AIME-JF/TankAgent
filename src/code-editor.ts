const TOKEN_PATTERN = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\[\s\S]|[^\\`])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\b(const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|typeof|instanceof|in|of|try|catch|finally|throw|class|extends|true|false|null|undefined|void|delete)\b|\b(decide|self|enemies|bullets|map|beacon|beaconPreview|wallChange|Math|Map|Set|Array|Object|Number|String|Boolean|Infinity|NaN)\b|\b(\d+(?:\.\d+)?(?:e[+-]?\d+)?|\.\d+)\b|\b([A-Za-z_$][\w$]*)(?=\s*\()/g;

function classifyToken(
  comment?: string,
  str?: string,
  keyword?: string,
  builtin?: string,
  num?: string,
  fnCall?: string,
) {
  if (comment) return "tok-com";
  if (str) return "tok-str";
  if (keyword) return "tok-kw";
  if (builtin) return "tok-api";
  if (num) return "tok-num";
  if (fnCall) return "tok-fn";
  return "";
}

function renderHighlightedLine(text: string) {
  const line = document.createElement("div");
  line.className = "code-line";
  if (!text) {
    line.textContent = "\n";
    return line;
  }
  TOKEN_PATTERN.lastIndex = 0;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_PATTERN.exec(text)) !== null) {
    if (match.index > cursor) {
      line.append(text.slice(cursor, match.index));
    }
    const cls = classifyToken(match[1], match[2], match[3], match[4], match[5], match[6]);
    if (cls) {
      const span = document.createElement("span");
      span.className = cls;
      span.textContent = match[0];
      line.append(span);
    } else {
      line.append(match[0]);
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) line.append(text.slice(cursor));
  line.append("\n");
  return line;
}

export function parseErrorLine(message?: string | null): number | undefined {
  if (!message) return undefined;
  const match = /第\s*(\d+)\s*行/.exec(message);
  return match ? Number(match[1]) : undefined;
}

export interface CodeEditorController {
  refresh: () => void;
  setErrorLine: (line?: number) => void;
  jumpToLine: (line: number) => void;
}

export function installCodeEditor(
  textarea: HTMLTextAreaElement,
  gutter: HTMLElement,
  highlight: HTMLElement,
): CodeEditorController {
  let lastCode = "\0";
  let lineCount = 0;
  let activeLine = 1;
  let errorLine: number | undefined;

  function syncScroll() {
    highlight.scrollTop = textarea.scrollTop;
    highlight.scrollLeft = textarea.scrollLeft;
    gutter.scrollTop = textarea.scrollTop;
  }

  function currentCaretLine() {
    const pos = textarea.selectionStart ?? 0;
    let line = 1;
    const val = textarea.value;
    for (let i = 0; i < pos && i < val.length; i++) {
      if (val.charCodeAt(i) === 10) line++;
    }
    return line;
  }

  function updateLineMarkers() {
    const caretLine = currentCaretLine();
    activeLine = caretLine;
    const gutterItems = gutter.children;
    const codeLines = highlight.children;
    for (let i = 0; i < gutterItems.length; i++) {
      const lineNo = i + 1;
      gutterItems[i].classList.toggle("is-active", lineNo === activeLine);
      gutterItems[i].classList.toggle("is-error", lineNo === errorLine);
      if (codeLines[i]) {
        codeLines[i].classList.toggle("is-active", lineNo === activeLine);
        codeLines[i].classList.toggle("is-error", lineNo === errorLine);
      }
    }
  }

  function rebuildGutter(nextCount: number) {
    if (lineCount === nextCount) return;
    lineCount = nextCount;
    const fragment = document.createDocumentFragment();
    for (let i = 1; i <= nextCount; i++) {
      const num = document.createElement("span");
      num.className = "gutter-line";
      num.textContent = String(i);
      num.dataset.line = String(i);
      fragment.append(num);
    }
    gutter.replaceChildren(fragment);
  }

  function refresh() {
    const value = textarea.value;
    if (value !== lastCode) {
      lastCode = value;
      const lines = value.split("\n");
      rebuildGutter(lines.length);
      const fragment = document.createDocumentFragment();
      for (const row of lines) fragment.append(renderHighlightedLine(row));
      highlight.replaceChildren(fragment);
    }
    updateLineMarkers();
    syncScroll();
  }

  function setErrorLine(line?: number) {
    if (errorLine === line) return;
    errorLine = line;
    updateLineMarkers();
  }

  function jumpToLine(line: number) {
    const lines = textarea.value.split("\n");
    const target = Math.max(1, Math.min(lines.length, line));
    let offset = 0;
    for (let i = 0; i < target - 1; i++) offset += lines[i].length + 1;
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(offset, offset + lines[target - 1].length);
    const lineHeight = Number.parseFloat(getComputedStyle(textarea).lineHeight) || 22;
    textarea.scrollTop = Math.max(0, (target - 4) * lineHeight);
    updateLineMarkers();
    syncScroll();
  }

  gutter.addEventListener("click", event => {
    const item = (event.target as HTMLElement).closest<HTMLElement>("[data-line]");
    if (item?.dataset.line) jumpToLine(Number(item.dataset.line));
  });

  textarea.addEventListener("scroll", syncScroll, { passive: true });
  textarea.addEventListener("input", refresh);
  for (const evt of ["click", "keyup", "select", "focus"]) {
    textarea.addEventListener(evt, updateLineMarkers);
  }

  refresh();
  return { refresh, setErrorLine, jumpToLine };
}
