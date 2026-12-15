import { MULTIPLAYER } from '../models/constants';
import { EmulatorKeyCode } from '../models/game';
import { RemoteControlHelper, RemoteInputLimiter, RemotePointerGesture } from './remote-control.helper';

const K = EmulatorKeyCode;

describe('RemoteControlHelper', () => {

  describe('parseInput', () => {
    it('accepts the four pointer kinds and clamps them to the picture', () => {
      expect(RemoteControlHelper.parseInput({ t: 'click', x: 0.5, y: 0.25 })).toEqual({ t: 'click', x: 0.5, y: 0.25 });
      expect(RemoteControlHelper.parseInput({ t: 'down', x: -3, y: 9 })).toEqual({ t: 'down', x: 0, y: 1 });
      expect(RemoteControlHelper.parseInput({ t: 'move', x: '0.5', y: 0 })).toEqual({ t: 'move', x: 0.5, y: 0 });
      expect(RemoteControlHelper.parseInput({ t: 'up', x: 1, y: 1 })).toEqual({ t: 'up', x: 1, y: 1 });
    });

    it('drops a pointer message whose position is not a number, rather than clicking the corner', () => {
      expect(RemoteControlHelper.parseInput({ t: 'click', x: 'NaN', y: 0.5 })).toBeNull();
      expect(RemoteControlHelper.parseInput({ t: 'click', x: {}, y: 0.5 })).toBeNull();
      expect(RemoteControlHelper.parseInput({ t: 'click', x: 1e400, y: 0.5 })).toBeNull();
      expect(RemoteControlHelper.parseInput({ t: 'click', y: 0.5 })).toBeNull();
    });

    it('accepts only allowlisted keys, and only real booleans as modifiers', () => {
      expect(RemoteControlHelper.parseInput({ t: 'key', k: 'Enter', alt: false, ctrl: false, shift: false }))
        .toEqual({ t: 'key', k: 'Enter', alt: false, ctrl: false, shift: false });
      expect(RemoteControlHelper.parseInput({ t: 'key', k: 'j', alt: 'yes', ctrl: 1, shift: true }))
        .toEqual({ t: 'key', k: 'j', alt: false, ctrl: false, shift: true });
      expect(RemoteControlHelper.parseInput({ t: 'key', k: 'Meta', alt: false, ctrl: false, shift: false })).toBeNull();
      expect(RemoteControlHelper.parseInput({ t: 'key', k: 'AudioVolumeUp' })).toBeNull();
      expect(RemoteControlHelper.parseInput({ t: 'key', k: 42 })).toBeNull();
    });

    it('caps text and drops empty or non-string text', () => {
      const long = 'a'.repeat(MULTIPLAYER.CONTROL_MAX_TEXT_LENGTH + 10);
      expect(RemoteControlHelper.parseInput({ t: 'text', s: long })).toEqual({ t: 'text', s: 'a'.repeat(MULTIPLAYER.CONTROL_MAX_TEXT_LENGTH) });
      expect(RemoteControlHelper.parseInput({ t: 'text', s: '' })).toBeNull();
      expect(RemoteControlHelper.parseInput({ t: 'text', s: ['a'] })).toBeNull();
    });

    it('is total over anything JSON can produce', () => {
      for (const value of [null, undefined, 0, 'click', [], [{ t: 'click', x: 0, y: 0 }], { t: 'warp' }, { t: null }]) {
        expect(RemoteControlHelper.parseInput(value)).toBeNull();
      }
    });
  });

  describe('parseControllers', () => {
    it('keeps unique, short, non-empty strings, up to the limit', () => {
      expect(RemoteControlHelper.parseControllers(['a', 'b', 'a', '', 7, null, 'x'.repeat(65)])).toEqual(['a', 'b']);
      expect(RemoteControlHelper.parseControllers(['a', 'b', 'c'], 2)).toEqual(['a', 'b']);
    });

    it('reads anything that is not an array as nobody', () => {
      expect(RemoteControlHelper.parseControllers('a')).toEqual([]);
      expect(RemoteControlHelper.parseControllers({ 0: 'a' })).toEqual([]);
      expect(RemoteControlHelper.parseControllers(undefined)).toEqual([]);
    });
  });

  describe('toGuestPoint', () => {
    const frame = { width: 640, height: 480 };

    it('maps the picture onto the guest frame, edges to the first and last pixel', () => {
      expect(RemoteControlHelper.toGuestPoint(0, 0, frame)).toEqual({ x: 0, y: 0 });
      expect(RemoteControlHelper.toGuestPoint(1, 1, frame)).toEqual({ x: 639, y: 479 });
      expect(RemoteControlHelper.toGuestPoint(0.5, 0.5, frame)).toEqual({ x: 320, y: 240 });
    });

    it('always returns whole numbers inside the frame, whatever it is given', () => {
      for (const [x, y] of [[NaN, 2], [-1, Infinity], [0.3333, 0.6667]]) {
        const point = RemoteControlHelper.toGuestPoint(x, y, { width: 800, height: 600 });
        expect(Number.isInteger(point.x) && point.x >= 0 && point.x < 800).toBe(true);
        expect(Number.isInteger(point.y) && point.y >= 0 && point.y < 600).toBe(true);
      }
    });
  });

  describe('keyChord', () => {
    const key = (k: string, mods: { alt?: boolean; ctrl?: boolean; shift?: boolean } = {}) =>
      ({ t: 'key' as const, k, alt: !!mods.alt, ctrl: !!mods.ctrl, shift: !!mods.shift });

    it('sends named keys as themselves, modifiers first', () => {
      expect(RemoteControlHelper.keyChord(key('Enter'))).toEqual([K.KBD_enter]);
      expect(RemoteControlHelper.keyChord(key('Escape'))).toEqual([K.KBD_esc]);
      expect(RemoteControlHelper.keyChord(key('Tab', { shift: true }))).toEqual([K.KBD_leftshift, K.KBD_tab]);
      expect(RemoteControlHelper.keyChord(key('F10'))).toEqual([K.KBD_f10]);
      expect(RemoteControlHelper.keyChord(key('F4', { alt: true }))).toEqual([K.KBD_leftalt, K.KBD_f4]);
    });

    it('sends a letter or digit only as a chord with Alt or Ctrl (the menu bar)', () => {
      expect(RemoteControlHelper.keyChord(key('j', { alt: true }))).toEqual([K.KBD_leftalt, K.KBD_j]);
      expect(RemoteControlHelper.keyChord(key('5', { ctrl: true }))).toEqual([K.KBD_leftctrl, K.KBD_5]);
      expect(RemoteControlHelper.keyChord(key('j'))).toBeNull();
      expect(RemoteControlHelper.keyChord(key('j', { shift: true }))).toBeNull();
    });
  });

  describe('isHostMouseMotion', () => {
    const move = (movementX: number, movementY: number, isTrusted = true) => ({ isTrusted, movementX, movementY });

    it('counts a real mouse moving under the pointer lock', () => {
      expect(RemoteControlHelper.isHostMouseMotion(move(3, 0), true)).toBe(true);
      expect(RemoteControlHelper.isHostMouseMotion(move(0, -1), true)).toBe(true);
    });

    it("ignores Chrome's zero-movement mousemove under the lock, which fires every frame", () => {
      expect(RemoteControlHelper.isHostMouseMotion(move(0, 0), true)).toBe(false);
    });

    it('ignores motion without the lock (js-dos is not reading the mouse) and synthetic events', () => {
      expect(RemoteControlHelper.isHostMouseMotion(move(5, 5), false)).toBe(false);
      expect(RemoteControlHelper.isHostMouseMotion(move(5, 5, false), true)).toBe(false);
    });
  });

  describe('fromKeyboardEvent', () => {
    it('sends printable characters as text, so the host types them with its own rules', () => {
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'a' })).toEqual({ t: 'text', s: 'a' });
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'A', shiftKey: true })).toEqual({ t: 'text', s: 'A' });
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'ç' })).toEqual({ t: 'text', s: 'ç' });
      expect(RemoteControlHelper.fromKeyboardEvent({ key: ' ' })).toEqual({ t: 'text', s: ' ' });
    });

    it('sends named keys and Alt chords as keys', () => {
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'Enter' })).toEqual({ t: 'key', k: 'Enter', alt: false, ctrl: false, shift: false });
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'Tab', shiftKey: true })).toEqual({ t: 'key', k: 'Tab', alt: false, ctrl: false, shift: true });
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'J', altKey: true, shiftKey: true })).toEqual({ t: 'key', k: 'j', alt: true, ctrl: false, shift: true });
    });

    it("leaves the browser's own shortcuts and keys alone", () => {
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'c', ctrlKey: true })).toBeNull();
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'r', metaKey: true })).toBeNull();
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'Shift', shiftKey: true })).toBeNull();
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'Alt', altKey: true })).toBeNull();
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'Unidentified' })).toBeNull();
    });

    it('treats AltGr (Ctrl+Alt with a symbol) as the character it typed', () => {
      expect(RemoteControlHelper.fromKeyboardEvent({ key: '@', ctrlKey: true, altKey: true })).toEqual({ t: 'text', s: '@' });
    });

    it('ignores an IME that is composing', () => {
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'a', isComposing: true })).toBeNull();
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'Process', keyCode: 229 })).toBeNull();
    });

    it('lets a held arrow repeat, but never a held Enter or letter', () => {
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'ArrowDown', repeat: true })).not.toBeNull();
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'Enter', repeat: true })).toBeNull();
      expect(RemoteControlHelper.fromKeyboardEvent({ key: 'a', repeat: true })).toBeNull();
    });

    it('produces only what parseInput accepts and keyChord can send', () => {
      const events = [{ key: 'Enter' }, { key: 'F1' }, { key: 'x', altKey: true }, { key: 'PageDown' }, { key: 'Escape', shiftKey: true }];
      for (const event of events) {
        const message = RemoteControlHelper.fromKeyboardEvent(event);
        expect(RemoteControlHelper.parseInput(message)).toEqual(message);
        if (message?.t === 'key') expect(RemoteControlHelper.keyChord(message)).not.toBeNull();
      }
    });
  });
});

describe('RemotePointerGesture', () => {
  it('turns a press that does not travel into one click where it began', () => {
    const gesture = new RemotePointerGesture(10);
    expect(gesture.down(0.2, 0.3, 100, 100)).toEqual([]);
    expect(gesture.move(0.21, 0.3, 104, 103)).toEqual([]);
    expect(gesture.up(0.21, 0.3)).toEqual([{ t: 'click', x: 0.2, y: 0.3 }]);
    expect(gesture.active).toBe(false);
  });

  it('turns a press that travels past the slop into a drag pressed where it began', () => {
    const gesture = new RemotePointerGesture(10);
    gesture.down(0.2, 0.3, 100, 100);
    expect(gesture.move(0.4, 0.3, 120, 100)).toEqual([{ t: 'down', x: 0.2, y: 0.3 }, { t: 'move', x: 0.4, y: 0.3 }]);
    expect(gesture.move(0.5, 0.3, 130, 100)).toEqual([{ t: 'move', x: 0.5, y: 0.3 }]);
    expect(gesture.up(0.55, 0.3)).toEqual([{ t: 'up', x: 0.55, y: 0.3 }]);
  });

  it('lets a cancelled drag go, and a cancelled click do nothing', () => {
    const drag = new RemotePointerGesture(10);
    drag.down(0, 0, 0, 0);
    drag.move(0.5, 0, 50, 0);
    expect(drag.cancel(0.5, 0)).toEqual([{ t: 'up', x: 0.5, y: 0 }]);

    const click = new RemotePointerGesture(10);
    click.down(0, 0, 0, 0);
    expect(click.cancel(0, 0)).toEqual([]);
  });

  it('ignores moves and lifts with nothing pressed', () => {
    const gesture = new RemotePointerGesture(10);
    expect(gesture.move(0.5, 0.5, 50, 50)).toEqual([]);
    expect(gesture.up(0.5, 0.5)).toEqual([]);
  });
});

describe('RemoteInputLimiter', () => {
  it('allows a burst up to the rate, then refills with time', () => {
    const limiter = new RemoteInputLimiter(5);
    const results = Array.from({ length: 7 }, () => limiter.allow('peer', 1000));
    expect(results).toEqual([true, true, true, true, true, false, false]);
    expect(limiter.allow('peer', 1200)).toBe(true); // 0.2 s refills one
    expect(limiter.allow('peer', 1200)).toBe(false);
  });

  it('counts each peer on its own', () => {
    const limiter = new RemoteInputLimiter(1);
    expect(limiter.allow('a', 0)).toBe(true);
    expect(limiter.allow('a', 0)).toBe(false);
    expect(limiter.allow('b', 0)).toBe(true);
  });

  it('starts a forgotten peer afresh, and never refills past the rate', () => {
    const limiter = new RemoteInputLimiter(2);
    limiter.allow('a', 0);
    limiter.allow('a', 0);
    limiter.forget('a');
    expect(limiter.allow('a', 0)).toBe(true);
    expect(limiter.allow('a', 1_000_000)).toBe(true);
    expect(limiter.allow('a', 1_000_000)).toBe(true);
    expect(limiter.allow('a', 1_000_000)).toBe(false);
  });
});
