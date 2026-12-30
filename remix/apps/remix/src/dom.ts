// A 40-line DOM helper, so the UI code reads like the markup it builds.

type Child = Node | string | number | boolean | null | undefined;

export type Attrs = Record<string, unknown> & {
  class?: string;
  text?: string;
  html?: string;
  dataset?: Record<string, string>;
  on?: Record<string, (event: Event) => void>;
};

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = String(value);
    else if (key === 'text') el.textContent = String(value);
    else if (key === 'html') el.innerHTML = String(value);
    else if (key === 'dataset') for (const [k, v] of Object.entries(value as Record<string, string>)) el.dataset[k] = v;
    else if (key === 'on') for (const [name, handler] of Object.entries(value as Record<string, (e: Event) => void>)) el.addEventListener(name, handler);
    else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, String(value));
  }
  for (const child of children.flat(3)) {
    if (typeof child === 'boolean' || child === null || child === undefined) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export const clear = (el: Element): void => {
  el.replaceChildren();
};

export const byId = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`no element #${id}`);
  return el as T;
};

/** Markdown-ish: paragraphs, `code`, **bold**, and links. Escaped first. */
export function richText(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  for (const paragraph of text.split(/\n{2,}/)) {
    const escaped = paragraph
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
      .replace(/\n/g, '<br>');
    fragment.append(h('p', { html: escaped }));
  }
  return fragment;
}

let toastHost: HTMLElement | null = null;

export function toast(message: string, kind: 'info' | 'warn' | 'error' = 'info', ms = 6000): void {
  toastHost ??= document.body.appendChild(h('div', { class: 'toasts' }));
  const el = h('div', { class: `toast toast-${kind}` }, h('span', { text: message }), h('button', { class: 'toast-x', text: '×', 'aria-label': 'Dismiss', on: { click: () => el.remove() } }));
  toastHost.append(el);
  if (ms) setTimeout(() => el.remove(), ms);
}

export interface DialogHandle {
  el: HTMLDialogElement;
  body: HTMLElement;
  close: () => void;
}

export function dialog(title: string, options: { wide?: boolean } = {}): DialogHandle {
  const body = h('div', { class: 'dialog-body' });
  const el = h('dialog', { class: `dialog${options.wide ? ' dialog-wide' : ''}` },
    h('header', { class: 'dialog-head' },
      h('h2', { text: title }),
      h('button', { class: 'icon-button', text: '×', 'aria-label': 'Close', on: { click: () => el.close() } }),
    ),
    body,
  );
  document.body.append(el);
  el.addEventListener('close', () => el.remove());
  el.showModal();
  // The dialog's content is appended by the caller after this returns, so the
  // first field cannot be focused yet; do it once the frame settles.
  requestAnimationFrame(() => {
    const first = body.querySelector<HTMLElement>('input, textarea, select');
    first?.focus();
  });
  return { el, body, close: () => el.close() };
}

// --- collapsible sidebar sections -------------------------------------------

const SECTION_KEY = 'cng-map-remix/sections/v1';

function sectionState(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(SECTION_KEY);
    return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function rememberSection(key: string, open: boolean): void {
  try {
    localStorage.setItem(SECTION_KEY, JSON.stringify({ ...sectionState(), [key]: open }));
  } catch {
    /* a browser with no storage still gets working sections, just not sticky ones */
  }
}

export interface SectionOptions {
  /** Storage key for the open/closed state. */
  key: string;
  title: string;
  defaultOpen?: boolean;
  /** Buttons for the header, shown only while open. */
  actions?: Element[];
  class?: string;
}

export interface SectionHandle {
  el: HTMLElement;
  body: HTMLElement;
  /** A glance-value for the collapsed header, e.g. the current basemap. */
  setSummary: (content: Element | string | null) => void;
  setOpen: (open: boolean) => void;
  isOpen: () => boolean;
}

export function section(options: SectionOptions): SectionHandle {
  const stored = sectionState()[options.key];
  let open = stored ?? options.defaultOpen ?? true;

  const summary = h('span', { class: 'section-summary' });
  const caret = h('span', { class: 'section-caret', 'aria-hidden': 'true', text: '▾' });
  const actions = h('div', { class: 'panel-card-actions' }, ...(options.actions ?? []));
  const body = h('div', { class: 'section-body' });

  const toggle = h('button', {
    class: 'section-toggle',
    type: 'button',
    'aria-expanded': String(open),
    on: {
      click: () => {
        setOpen(!open);
        rememberSection(options.key, open);
      },
    },
  },
    caret,
    h('h3', { text: options.title }),
    summary,
  );

  const el = h('section', { class: `panel-card${options.class ? ` ${options.class}` : ''}` },
    h('header', { class: 'panel-card-head' }, toggle, actions),
    body,
  );

  function setOpen(next: boolean): void {
    open = next;
    el.classList.toggle('is-collapsed', !open);
    toggle.setAttribute('aria-expanded', String(open));
    caret.textContent = open ? '▾' : '▸';
    body.hidden = !open;
    actions.hidden = !open;
    summary.hidden = open;
  }
  setOpen(open);

  return {
    el,
    body,
    setSummary: (content) => {
      if (content === null) summary.replaceChildren();
      else if (typeof content === 'string') summary.textContent = content;
      else summary.replaceChildren(content);
    },
    setOpen,
    isOpen: () => open,
  };
}
