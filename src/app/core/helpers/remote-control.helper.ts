import { MULTIPLAYER } from '../models/constants';
import { EmulatorKeyCode } from '../models/game';
import { ControlInputMessage } from '../models/multiplayer/multiplayer-messages.models';
import { GuestFrame, GuestPoint } from './guest-pointer.helper';
import { KeyboardEventLike } from './type-key.helper';
import { WireGuardHelper } from './wire-guard.helper';

const K = EmulatorKeyCode;

/**
 * The named keys a controlling guest may send, by `KeyboardEvent.key`. Everything Elifoot and
 * Windows 3.1 answer to from a keyboard: dialogs (Enter, Esc, Tab), lists (arrows, paging), the
 * menu bar (Alt+letter, below) and the function keys. Nothing else is accepted from the wire.
 */
const NAMED_KEYS: ReadonlyMap<string, EmulatorKeyCode> = new Map([
  ['Enter', K.KBD_enter],
  ['Escape', K.KBD_esc],
  ['Tab', K.KBD_tab],
  ['Backspace', K.KBD_backspace],
  ['Delete', K.KBD_delete],
  ['Insert', K.KBD_insert],
  ['ArrowLeft', K.KBD_left],
  ['ArrowRight', K.KBD_right],
  ['ArrowUp', K.KBD_up],
  ['ArrowDown', K.KBD_down],
  ['Home', K.KBD_home],
  ['End', K.KBD_end],
  ['PageUp', K.KBD_pageup],
  ['PageDown', K.KBD_pagedown],
  [' ', K.KBD_space],
  ['F1', K.KBD_f1], ['F2', K.KBD_f2], ['F3', K.KBD_f3], ['F4', K.KBD_f4],
  ['F5', K.KBD_f5], ['F6', K.KBD_f6], ['F7', K.KBD_f7], ['F8', K.KBD_f8],
  ['F9', K.KBD_f9], ['F10', K.KBD_f10], ['F11', K.KBD_f11], ['F12', K.KBD_f12],
]);

/** Keys a held key may repeat. Enter, Esc and Tab never do: a held Enter is a stampede (as on the type bar). */
const REPEATABLE_KEYS: ReadonlySet<string> = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Backspace', 'Delete',
]);

/** A letter or digit sent as a key (with Alt or Ctrl) rather than as text. */
const CHORD_CHAR = /^[a-z0-9]$/;

/**
 * Remote play, as pure functions: what a controlling guest's browser sends, and what the host does
 * with it. No DOM, no clock of its own, no emulator, so the table is a spec and not a guess.
 */
export class RemoteControlHelper {

  /**
   * A peer's input message, validated, or `null` to drop it. Total over `unknown`: the payload is
   * `JSON.parse` output from a peer who may have devtools open, and a handler that throws takes the
   * whole action with it.
   */
  static parseInput(value: unknown): ControlInputMessage | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const message = value as Record<string, unknown>;
    switch (message['t']) {
      case 'click':
      case 'down':
      case 'move':
      case 'up': {
        // Non-finite is dropped rather than clamped to 0: a click in the corner is not what anyone meant.
        const x = Number(message['x']);
        const y = Number(message['y']);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
        return { t: message['t'], x: WireGuardHelper.unitInterval(x), y: WireGuardHelper.unitInterval(y) };
      }
      case 'key': {
        const k = message['k'];
        if (typeof k !== 'string' || !RemoteControlHelper.isKnownKey(k)) return null;
        return { t: 'key', k, alt: message['alt'] === true, ctrl: message['ctrl'] === true, shift: message['shift'] === true };
      }
      case 'text': {
        const s = WireGuardHelper.text(message['s'], MULTIPLAYER.CONTROL_MAX_TEXT_LENGTH);
        return s.length > 0 ? { t: 'text', s } : null;
      }
      default:
        return null;
    }
  }

  /** The host's answer to "who may play", validated: unique short strings, at most `max` of them. */
  static parseControllers(value: unknown, max = MULTIPLAYER.MAX_CONTROLLERS): string[] {
    if (!Array.isArray(value)) return [];
    const ids = new Set<string>();
    for (const item of value) {
      if (ids.size >= max) break;
      if (typeof item === 'string' && item.length > 0 && item.length <= MULTIPLAYER.WIRE_MAX_ID_LENGTH) ids.add(item);
    }
    return [...ids];
  }

  /**
   * A point normalised to the whole picture, in guest pixels. The far edge is the last pixel, not
   * one past it, and the result is always a whole number inside the frame: the pointer engine
   * refuses anything else, and a NaN would poison the guest's mouse until a reload.
   */
  static toGuestPoint(x: number, y: number, frame: GuestFrame): GuestPoint {
    const clamp = (value: number, size: number) =>
      Math.min(size - 1, Math.max(0, Math.round(WireGuardHelper.unitInterval(value) * (size - 1))));
    return { x: clamp(x, frame.width), y: clamp(y, frame.height) };
  }

  /**
   * The chord for a `key` message, modifiers first, or `null` when there is none. Shift alone on a
   * letter is text, not a key, and never arrives here from our own client; from the wire it is
   * refused rather than guessed at.
   */
  static keyChord(message: Extract<ControlInputMessage, { t: 'key' }>): EmulatorKeyCode[] | null {
    const modifiers: EmulatorKeyCode[] = [];
    if (message.ctrl) modifiers.push(K.KBD_leftctrl);
    if (message.alt) modifiers.push(K.KBD_leftalt);
    if (message.shift) modifiers.push(K.KBD_leftshift);

    const named = NAMED_KEYS.get(message.k);
    if (named !== undefined) return [...modifiers, named];

    if (CHORD_CHAR.test(message.k) && (message.alt || message.ctrl)) {
      return [...modifiers, K[('KBD_' + message.k) as keyof typeof K]];
    }
    return null;
  }

  /**
   * What a keydown on the guest's page means for the host's game, or `null` when it is not the
   * game's (a browser shortcut, an IME composing, a lone modifier). Printable characters travel as
   * text, so the host's key queue types them with its own rules (accents as Alt codes, CapsLock
   * guarded); named keys and Alt/Ctrl chords travel as keys.
   */
  static fromKeyboardEvent(event: KeyboardEventLike & { repeat?: boolean }): ControlInputMessage | null {
    if (event.isComposing || event.keyCode === 229) return null;
    if (event.repeat && !REPEATABLE_KEYS.has(event.key)) return null;
    // Cmd is the browser's (copy, reload, close the tab), never the game's.
    if (event.metaKey) return null;

    const alt = !!event.altKey;
    const ctrl = !!event.ctrlKey;
    const shift = !!event.shiftKey;

    if (NAMED_KEYS.has(event.key)) {
      // A space with no modifier is text: it is what types a space into a name field.
      if (event.key === ' ' && !alt && !ctrl) return { t: 'text', s: ' ' };
      return { t: 'key', k: event.key, alt, ctrl, shift };
    }

    if (event.key.length !== 1 && Array.from(event.key).length !== 1) return null;

    if (alt || ctrl) {
      // AltGr arrives as Ctrl+Alt with the character it typed (é, @ on many layouts): that is text.
      if (alt && ctrl && !CHORD_CHAR.test(event.key.toLowerCase())) return { t: 'text', s: event.key };
      const lower = event.key.toLowerCase();
      // Ctrl+C, Ctrl+V and friends stay with the browser; the game has no use for them.
      if (ctrl && !alt) return null;
      return CHORD_CHAR.test(lower) ? { t: 'key', k: lower, alt, ctrl, shift } : null;
    }

    return { t: 'text', s: event.key };
  }

  /**
   * Whether a mousemove on the host's page moved the guest's cursor, so the remote engine must forget
   * where it is. Only a real mouse under js-dos's pointer lock does, and only with motion: under the
   * lock Chrome fires a trusted mousemove with zero movement every frame (seen in a two-browser run),
   * which moves nothing in the guest (js-dos forwards `movementX/Y`) but, counted as motion, wiped the
   * model mid-walk, so every remote move re-homed and stopped short and the next remote click missed.
   */
  static isHostMouseMotion(event: { isTrusted: boolean; movementX: number; movementY: number }, pointerLocked: boolean): boolean {
    return event.isTrusted && pointerLocked && (event.movementX !== 0 || event.movementY !== 0);
  }

  static isKnownKey(key: string): boolean {
    return NAMED_KEYS.has(key) || CHORD_CHAR.test(key);
  }
}

/** What the guest's pointer tracker asks the page to send. */
export type RemotePointerOutput = Extract<ControlInputMessage, { t: 'click' | 'down' | 'move' | 'up' }>;

/**
 * Turns one pointer's samples on the guest's picture into remote input. A press that lifts without
 * travelling is a `click` (one press-hold-release on the host, which survives network jitter far
 * better than a press and a release sent apart); one that travels past the slop becomes a drag,
 * pressed where it started. Coordinates in: normalised point plus css px for the slop. Pure.
 */
export class RemotePointerGesture {
  private origin: { x: number; y: number; px: number; py: number } | null = null;
  private dragging = false;

  constructor(private readonly slopPx: number = MULTIPLAYER.CONTROL_DRAG_SLOP_PX) { }

  get active(): boolean {
    return this.origin !== null;
  }

  get isDragging(): boolean {
    return this.dragging;
  }

  down(x: number, y: number, px: number, py: number): RemotePointerOutput[] {
    this.origin = { x, y, px, py };
    this.dragging = false;
    return [];
  }

  move(x: number, y: number, px: number, py: number): RemotePointerOutput[] {
    if (!this.origin) return [];
    if (!this.dragging) {
      if (Math.hypot(px - this.origin.px, py - this.origin.py) < this.slopPx) return [];
      this.dragging = true;
      return [{ t: 'down', x: this.origin.x, y: this.origin.y }, { t: 'move', x, y }];
    }
    return [{ t: 'move', x, y }];
  }

  up(x: number, y: number): RemotePointerOutput[] {
    if (!this.origin) return [];
    const origin = this.origin;
    const wasDragging = this.dragging;
    this.origin = null;
    this.dragging = false;
    // A click lands where the press began: the pointer wobbling on the way up is not an aim.
    return wasDragging ? [{ t: 'up', x, y }] : [{ t: 'click', x: origin.x, y: origin.y }];
  }

  /** The pointer was lost (cancelled, left the picture). A drag must still be let go. */
  cancel(x: number, y: number): RemotePointerOutput[] {
    const wasDragging = this.dragging;
    this.origin = null;
    this.dragging = false;
    return wasDragging ? [{ t: 'up', x, y }] : [];
  }
}

/**
 * A token bucket per sender, with time as an argument. The host's key queue and pointer engine pace
 * everything they are given; a peer that floods would only build a backlog that replays for minutes.
 */
export class RemoteInputLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();

  constructor(private readonly perSecond: number = MULTIPLAYER.CONTROL_MAX_INPUTS_PER_SECOND) { }

  allow(peerId: string, now: number): boolean {
    const bucket = this.buckets.get(peerId) ?? { tokens: this.perSecond, at: now };
    const elapsed = Math.max(0, now - bucket.at);
    bucket.tokens = Math.min(this.perSecond, bucket.tokens + (elapsed / 1000) * this.perSecond);
    bucket.at = now;
    const allowed = bucket.tokens >= 1;
    if (allowed) bucket.tokens -= 1;
    this.buckets.set(peerId, bucket);
    return allowed;
  }

  forget(peerId: string): void {
    this.buckets.delete(peerId);
  }

  clear(): void {
    this.buckets.clear();
  }
}
