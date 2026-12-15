import { JsonValue } from 'trystero';

interface BaseMessage {
    [key: string]: JsonValue
}

/**
 * Sent once, targeted, by a host to every peer that joins. A guest learns who the
 * host is without waiting; a second host learns immediately that it has collided.
 */
export interface HostAnnounceMessage extends BaseMessage {
    hostName: string;
    /** How long this host has been broadcasting, by its own monotonic clock. */
    hostingForMs: number;
}

/** Request payload for the roleQuery action. Empty: the question is the message. */
export interface RoleQueryRequest extends BaseMessage {
    [key: string]: JsonValue
}

/** Reply to a roleQuery. Must never be undefined — trystero requires a payload. */
export interface RoleDescriptor extends BaseMessage {
    role: 'host' | 'guest';
    name: string;
    color: string;
    /** Elapsed broadcast time by the sender's own clock; 0 for a guest. */
    hostingForMs: number;
}

export interface CursorPositionMessage extends BaseMessage {
    x: number;
    y: number;
    color: string;
    name: string;
}

export interface CursorClickMessage extends BaseMessage {
    x: number;
    y: number;
    color: string;
}

export interface PlayerIdentMessage extends BaseMessage {
    name: string;
    color: string;
    /**
     * @deprecated Self-declared and therefore forgeable — a spectator with devtools could
     * award itself the host badge and end the room by leaving. Roles are now derived from
     * who actually delivered a video track (`MultiplayerStreamService.hostPeerId$`), and
     * nothing reads this field any more. Still populated on send so a new guest talking to
     * a not-yet-reloaded old host behaves; remove once old hosts are gone.
     */
    host: boolean;
}

/**
 * `system` lines are generated locally on each peer (joins, leaves) and never travel over
 * the wire — every peer already observes those events for itself, so broadcasting them
 * would duplicate them. Required rather than optional so a missing `kind` is a build
 * error under `strict` instead of a silently-untyped message.
 */
export type MultiplayerChatMessageKind = 'user' | 'system';

export interface MultiplayerChatMessage extends BaseMessage {
    id: string; // unique id for message
    senderId: string;
    text: string;
    timestamp: number; // set by the sender, so all peers order messages identically
    kind: MultiplayerChatMessageKind;
}

/**
 * "I am composing." Deliberately empty: the sender comes from the transport, and the
 * indicator expires on a timer rather than on a matching "stopped" message, which may
 * never arrive if the peer drops mid-sentence.
 */
export interface TypingMessage extends BaseMessage {}


/**
 * Remote play ("jogar junto"): a spectator the host has granted control sends its clicks and keys
 * to the host, which plays them into its own emulator. The host stays the host: control is a
 * separate capability it grants and takes back (decision (c) of the multiplayer UX study).
 *
 * Every field is a claim, like everything on the wire: the host takes the sender from the
 * transport, checks it against the peers it granted, and runs the payload through
 * `RemoteControlHelper.parseInput` before anything reaches the guest.
 */

/** Guest -> host. `want: true` asks for control; `want: false` gives it back. */
export interface ControlRequestMessage extends BaseMessage {
    want: boolean;
}

/**
 * Host -> everyone, whenever it changes and to each peer that joins: who may play now. Only the
 * peer that delivered the video (`hostPeerId`) is believed, so a spectator cannot grant itself.
 */
export interface ControlStateMessage extends BaseMessage {
    controllers: string[];
    /**
     * True only on the copy sent to a peer whose request the host turned down, so its "waiting"
     * state can end. Required, not optional: an optional field does not fit `BaseMessage`'s index
     * signature under `strict`.
     */
    declined: boolean;
}

/**
 * Guest -> host. Pointer positions are normalised to the whole picture (0..1 on each axis), the
 * same space as the shared cursor, so the host's camera and letterbox never enter into it.
 *
 * - `click`: a tap or short click, done by the host as one press-hold-release at that point.
 * - `down` / `move` / `up`: a drag (a scrollbar thumb, a slider), pressed where it started.
 * - `key`: one named key, optionally with modifiers (Enter, Esc, F1, Alt+J...).
 * - `text`: printable characters, typed through the host's key queue.
 */
export type ControlInputMessage =
    | { t: 'click'; x: number; y: number }
    | { t: 'down'; x: number; y: number }
    | { t: 'move'; x: number; y: number }
    | { t: 'up'; x: number; y: number }
    | { t: 'key'; k: string; alt: boolean; ctrl: boolean; shift: boolean }
    | { t: 'text'; s: string };
