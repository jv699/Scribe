import {
  BoxRenderable,
  InputRenderable,
  RenderableEvents,
  TextRenderable,
  type CliRenderer,
  type KeyBinding,
  type KeyEvent,
  type MouseEvent,
  type Renderable,
  type RenderContext,
  type SelectRenderable,
} from "@opentui/core";
import { theme } from "../theme.ts";

/**
 * Key bindings every text field shares. OpenTUI binds select-all to Cmd+A,
 * which terminals rarely pass through, so Ctrl+A takes it over from its
 * default "start of line" (Home still does that).
 */
export const TEXT_FIELD_KEYS: KeyBinding[] = [{ name: "a", ctrl: true, action: "select-all" }];

export interface TextFieldOptions {
  value?: string;
  placeholder?: string;
  maxLength?: number;
  /** Rows left below the field; none by default. */
  marginBottom?: number;
}

/**
 * The app's single-line text field: full width, on a raised surface that
 * lightens when focused, with the shared key bindings and a placeholder in a
 * theme colour. Every single-line field is built here so they can't drift.
 */
export function makeTextField(ctx: RenderContext, options: TextFieldOptions = {}): InputRenderable {
  return new InputRenderable(ctx, {
    ...(options.value !== undefined ? { value: options.value } : {}),
    ...(options.placeholder !== undefined ? { placeholder: options.placeholder } : {}),
    ...(options.maxLength !== undefined ? { maxLength: options.maxLength } : {}),
    ...(options.marginBottom !== undefined ? { marginBottom: options.marginBottom } : {}),
    width: "100%",
    backgroundColor: theme.surfaceRaised,
    focusedBackgroundColor: theme.surfaceActive,
    keyBindings: TEXT_FIELD_KEYS,
    placeholderColor: theme.textMuted,
  });
}

/** Columns between neighbouring buttons. */
export const BUTTON_GAP = 2;

/** Buttons side by side with the standard gap. */
export function makeButtonRow(ctx: RenderContext, buttons: readonly Renderable[]): BoxRenderable {
  const row = new BoxRenderable(ctx, { flexDirection: "row", flexShrink: 0 });
  buttons.forEach((button, index) => {
    if (index > 0) row.add(new BoxRenderable(ctx, { width: BUTTON_GAP }));
    row.add(button);
  });
  return row;
}

export interface FormRowsOptions {
  labelWidth: number;
  /** Rows left below each control's slot, for controls that carry no margin of their own. */
  slotMarginBottom?: number;
}

/**
 * Label-beside-control rows for a form, added to `parent` in order. Earlier
 * rows stack above later ones, because a dropdown hangs below its field and
 * must paint over the rows that follow. `trailing` sits after the control
 * (a verdict beside the field it is about).
 */
export function makeFormRows(
  ctx: RenderContext,
  parent: BoxRenderable,
  options: FormRowsOptions,
): (label: string, control: Renderable, trailing?: Renderable) => void {
  let rowCount = 0;
  return (label, control, trailing) => {
    const row = new BoxRenderable(ctx, { flexDirection: "row", width: "100%", zIndex: 100 - rowCount++ });
    row.add(new TextRenderable(ctx, { content: label, fg: theme.textMuted, width: options.labelWidth, flexShrink: 0 }));
    const slot = new BoxRenderable(ctx, {
      flexGrow: 1,
      flexShrink: 1,
      flexBasis: 0,
      ...(options.slotMarginBottom !== undefined ? { marginBottom: options.slotMarginBottom } : {}),
    });
    slot.add(control);
    row.add(slot);
    if (trailing) row.add(trailing);
    parent.add(row);
  };
}

export interface AccentPanelOptions {
  marginTop?: number;
  padding?: { top?: number; right?: number; bottom?: number; left?: number };
}

export interface AccentPanel {
  node: BoxRenderable;
  /** Add panel content here. */
  panel: BoxRenderable;
}

export function makeAccentPanel(ctx: RenderContext, options: AccentPanelOptions = {}): AccentPanel {
  const node = new BoxRenderable(ctx, {
    width: "100%",
    flexShrink: 0,
    border: ["left"],
    borderColor: theme.accent,
    marginTop: options.marginTop ?? 1,
  });

  const panel = new BoxRenderable(ctx, {
    width: "100%",
    flexDirection: "column",
    paddingLeft: options.padding?.left ?? 2,
    paddingRight: options.padding?.right ?? 2,
    paddingTop: options.padding?.top ?? 1,
    paddingBottom: options.padding?.bottom ?? 1,
    backgroundColor: theme.surfaceActive,
  });
  node.add(panel);

  return { node, panel };
}

export interface ButtonOptions {
  label: string;
  onClick?: () => void;
  variant?: "primary" | "ghost";
}

const BUTTON_COLORS = {
  primary: {
    idle: theme.accent,
    active: theme.flameCore,
    text: theme.text,
  },
  ghost: {
    idle: theme.textMuted,
    active: theme.flameCore,
    text: theme.text,
  },
} as const;

/**
 * OpenTUI focuses what was clicked after its handler has run, taking the focus
 * back from a dialog or field the click opened. A handler that sees to the
 * focus itself calls this first.
 */
export function ownFocus(ctx: RenderContext, event: MouseEvent): void {
  event.preventDefault();
  // The rest of what a click does by default: drop an older text selection. One
  // being dragged was started by this very press, before its handler ran.
  if (!ctx.getSelection()?.isDragging) ctx.clearSelection();
}

export function makeButton(ctx: RenderContext, options: ButtonOptions): BoxRenderable {
  const colors = BUTTON_COLORS[options.variant ?? "ghost"];

  const button = new BoxRenderable(ctx, {
    borderColor: colors.idle,
    // Without this OpenTUI paints its own default blue while focused.
    focusedBorderColor: colors.active,
    paddingLeft: 2,
    paddingRight: 2,
    border: true,
    focusable: true,
  });

  const label = new TextRenderable(ctx, {
    content: options.label,
    fg: colors.text,
  });
  button.add(label);

  function setActive(active: boolean): void {
    // OpenTUI destroys children before blurring their parent. Do not repaint
    // the label once either half of the button has begun destruction.
    if (button.isDestroyed || label.isDestroyed) return;

    const color = active ? colors.active : colors.idle;
    button.borderColor = color;
    label.fg = active ? colors.active : colors.text;
  }

  button.onMouseDown = (event) => {
    ownFocus(ctx, event);
    const before = ctx.currentFocusedRenderable;
    options.onClick?.();
    if (!button.isDestroyed && ctx.currentFocusedRenderable === before) button.focus();
  };
  button.onKeyDown = (key) => {
    if (key.name === "return" || key.name === "kpenter") options.onClick?.();
  };
  button.onMouseOver = () => setActive(true);
  button.onMouseOut = () => setActive(false);
  button.on(RenderableEvents.FOCUSED, () => setActive(true));
  button.on(RenderableEvents.BLURRED, () => setActive(false));

  return button;
}

export interface ToggleOptions {
  label: string;
  value: boolean;
  /** After a click, Space, or Enter flips it; not when `value` is set in code. */
  onChange?: (value: boolean) => void;
}

export interface Toggle {
  /** Focusable: the row itself. */
  node: BoxRenderable;
  value: boolean;
}

/**
 * An on/off row: `[x] label`. Space, Enter, or a click flips it; the row
 * lightens while focused, like a text field.
 */
export function makeToggle(ctx: RenderContext, options: ToggleOptions): Toggle {
  const node = new BoxRenderable(ctx, { flexDirection: "row", focusable: true, flexShrink: 0 });
  const mark = new TextRenderable(ctx, { content: "", width: 4, flexShrink: 0 });
  const label = new TextRenderable(ctx, { content: options.label, fg: theme.text });
  node.add(mark);
  node.add(label);

  let value = options.value;
  function paint(): void {
    if (node.isDestroyed || mark.isDestroyed) return;
    mark.content = value ? "[x]" : "[ ]";
    mark.fg = value ? theme.accent : theme.textMuted;
    node.backgroundColor = node.focused ? theme.surfaceActive : "transparent";
  }
  function flip(): void {
    value = !value;
    paint();
    options.onChange?.(value);
  }
  node.onMouseDown = () => {
    node.focus();
    flip();
  };
  node.onKeyDown = (key) => {
    if (key.name === "space" || key.name === "return" || key.name === "kpenter") flip();
  };
  node.on(RenderableEvents.FOCUSED, paint);
  node.on(RenderableEvents.BLURRED, paint);
  paint();

  return {
    node,
    get value() {
      return value;
    },
    set value(next: boolean) {
      value = next;
      paint();
    },
  };
}

export interface SelectFocusStyleOptions {
  /**
   * Whether the selection still means something while the list is unfocused
   * (it marks what is open). It then keeps a quiet bar; otherwise none.
   */
  keepWhenBlurred?: () => boolean;
  /** Runs before restyling on blur, e.g. to move the selection back to what is open. */
  onBlur?: () => void;
  /** The kept bar's colour; defaults to the quiet `surfaceActive`. */
  blurredColor?: string;
}

/**
 * Only the focused list gets the accent bar, so two lists side by side never
 * both look selected. The `▶` marker is turned off for good, because toggling
 * it would shift every row sideways; the bar alone carries the selection.
 * Returns a function that restyles after `keepWhenBlurred`'s answer changes.
 */
export function styleSelectFocus(select: SelectRenderable, options: SelectFocusStyleOptions = {}): () => void {
  select.showSelectionIndicator = false;
  function restyle(): void {
    if (select.isDestroyed) return;
    if (select.focused) {
      select.selectedBackgroundColor = theme.accent;
      select.selectedTextColor = theme.text;
    } else if (options.keepWhenBlurred?.()) {
      select.selectedBackgroundColor = options.blurredColor ?? theme.surfaceActive;
      select.selectedTextColor = theme.text;
    } else {
      // Indistinguishable from its neighbours.
      select.selectedBackgroundColor = "transparent";
      select.selectedTextColor = theme.text;
    }
  }
  select.on(RenderableEvents.FOCUSED, restyle);
  select.on(RenderableEvents.BLURRED, () => {
    if (select.isDestroyed) return;
    options.onBlur?.();
    restyle();
  });
  restyle();
  return restyle;
}

// Select rows share one frame buffer; these internal fields enable mouse hit-testing.
interface SelectRowLayout {
  scrollOffset: number;
  linesPerItem: number;
}

export function enableSelectMouse(select: SelectRenderable, isEnabled: () => boolean = () => true): void {
  const layout = select as unknown as SelectRowLayout;

  function optionAt(y: number): number | null {
    if (!isEnabled()) return null;
    const row = y - select.y;
    if (row < 0 || layout.linesPerItem <= 0) return null;
    const index = layout.scrollOffset + Math.floor(row / layout.linesPerItem);
    return index < select.options.length ? index : null;
  }

  select.onMouseMove = (event) => {
    const index = optionAt(event.y);
    if (index !== null) select.setSelectedIndex(index);
  };
  select.onMouseDown = (event) => {
    const index = optionAt(event.y);
    if (index === null) return;
    ownFocus(select.ctx, event);
    // Keep subsequent arrow keys on the clicked list.
    select.focus();
    select.setSelectedIndex(index);
    select.selectCurrent();
  };
  select.onMouseScroll = (event) => {
    if (!isEnabled()) return;
    if (event.scroll?.direction === "up") select.moveUp();
    else if (event.scroll?.direction === "down") select.moveDown();
  };
}

export function tabWalk(renderer: CliRenderer, focusChain: readonly Renderable[], key: KeyEvent): boolean {
  if (key.name !== "tab" || focusChain.length === 0) return false;
  key.preventDefault();
  const index = focusChain.indexOf(renderer.currentFocusedRenderable as Renderable);
  const direction = key.shift ? -1 : 1;
  focusChain[(index + direction + focusChain.length) % focusChain.length]?.focus();
  return true;
}
