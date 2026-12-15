import { Injectable, NgZone } from '@angular/core';
import { BehaviorSubject, distinctUntilChanged, map, Observable, Subject } from 'rxjs';
import { Room, selfId } from 'trystero';
import { MULTIPLAYER } from '../../models/constants';
import { ControlInputMessage, ControlRequestMessage, ControlStateMessage, MultiplayerUserRole } from '../../models/multiplayer';
import { GuestPointer } from '../../helpers/guest-pointer.helper';
import { RemoteControlHelper, RemoteInputLimiter } from '../../helpers/remote-control.helper';
import { DosCI } from '../../typings/jsdos';
import { GuestKeyQueueService } from '../game/guest-key-queue.service';
import { DiagnosticsService } from '../shared/diagnostics.service';

/** What the host's page hands the service so it can play remote input into its emulator. */
export interface RemoteControlEmulator {
  dosCI: DosCI;
  /** Wake a sleeping guest before any send (EmulatorPowerService), as the touch layer does. */
  beforeSend?: () => void;
  /**
   * The remote player moved the guest's cursor: whatever else keeps a model of where it is (the
   * touch layer's own pointer engine) must forget it, or its next tap lands off by the difference.
   */
  onCursorMoved?: () => void;
}

/** How the host is told that someone asked to play. */
export interface ControlRequest {
  peerId: string;
}

/**
 * Remote play: the host grants spectators control, and a controlling spectator's clicks and keys
 * are played into the host's emulator. A guest that gains control does not become the host (decision
 * (c) of the multiplayer UX study): the streamer stays the host, and "who may inject clicks and keys"
 * is a capability the host grants and takes back.
 *
 * Load-bearing:
 *
 * - **The host decides, and the host is the stream.** A guest only believes a `ctlState` sent by
 *   the peer that delivered the video (`hostPeerId`); the host only plays input whose sender (taken
 *   from the transport, never the payload) is in its own list. A guest cannot grant itself.
 * - **Everything from the wire goes through `RemoteControlHelper.parseInput`** and a per-peer rate
 *   limit. Keys are an allowlist; text is length-capped and typed by the key queue, which is the
 *   only thing that sends keys to the guest (see *Typing into the guest*).
 * - **The remote cursor has its own pointer engine.** The guest's mouse is relative and blind (see
 *   `GuestPointer`), so the remote player's clicks are dead-reckoned like a finger's. Any local input
 *   that moves the cursor behind its back (the host's own mouse under pointer lock, a finger)
 *   invalidates it, and every remote move invalidates the touch layer's engine through
 *   `onCursorMoved`, so neither ever clicks from a stale model.
 * - **A drag never outlives its link.** Revoking control, the controller leaving, a stalled drag
 *   (`CONTROL_DRAG_STALL_MS` without a message), detaching and `clear()` all abort the engine, which
 *   releases a held button synchronously.
 * - **Per-room state, so `clear()` is called by `leaveRoom()`.** The emulator attachment is the
 *   page's and is dropped by `clear()` too: `GamePage` attaches again when it hosts again.
 */
@Injectable({
  providedIn: 'root'
})
export class MultiplayerControlService {
  private role: MultiplayerUserRole = MultiplayerUserRole.GUEST;
  private hostPeerId: () => string | null = () => null;

  private actions?: ReturnType<typeof MultiplayerControlService.makeActions>;

  private readonly controllersSubject = new BehaviorSubject<string[]>([]);
  /** Peers that may play right now (the host is never listed: it always can). */
  readonly controllers$: Observable<string[]> = this.controllersSubject.asObservable();
  /** This browser holds control (a guest). */
  readonly hasControl$: Observable<boolean> = this.controllers$.pipe(map(ids => ids.includes(selfId)), distinctUntilChanged());

  private readonly requestSubject = new Subject<ControlRequest>();
  /** Host only: a spectator asked to play. The page asks the host. */
  readonly requests$: Observable<ControlRequest> = this.requestSubject.asObservable();

  private readonly pendingSubject = new BehaviorSubject<boolean>(false);
  /** Guest only: a request is out and the host has not answered by granting it. */
  readonly requestPending$: Observable<boolean> = this.pendingSubject.asObservable();

  private readonly declinedSubject = new Subject<void>();
  /** Guest only: the host turned this browser's request down. */
  readonly declined$: Observable<void> = this.declinedSubject.asObservable();

  /** Host: peers whose request is out and not yet answered, so a dialog left open cannot grant a withdrawn one. */
  private requested = new Set<string>();

  /** Guest: the latest list each peer sent before the host was known. Per peer, so a forger cannot overwrite the host's. */
  private earlyStates = new Map<string, ControlStateMessage>();

  private readonly limiter = new RemoteInputLimiter();
  private emulator?: RemoteControlEmulator;
  private pointer?: GuestPointer;
  /** Which controller has the guest's button held down in a drag, if any. */
  private dragOwner: string | null = null;
  private dragStallTimer?: ReturnType<typeof setTimeout>;
  private localInputCleanup?: () => void;

  constructor(private zone: NgZone, private keyQueue: GuestKeyQueueService, private diagnostics: DiagnosticsService) { }

  get controllers(): string[] {
    return this.controllersSubject.value;
  }

  get hasControl(): boolean {
    return this.controllers.includes(selfId);
  }

  isController(peerId: string): boolean {
    return this.controllers.includes(peerId);
  }

  /** Host: this peer asked to play and has neither withdrawn nor been answered (granted, declined, gone). */
  isRequestPending(peerId: string): boolean {
    return this.requested.has(peerId);
  }

  /**
   * Register the room's actions. `hostPeerId` is read at message time, because a guest learns who
   * the host is from the stream, which can arrive after (and change after) setup.
   */
  setup(room: Room, role: MultiplayerUserRole, hostPeerId: () => string | null): void {
    this.role = role;
    this.hostPeerId = hostPeerId;

    const actions = MultiplayerControlService.makeActions(room);
    const { state, request, input } = actions;
    this.actions = actions;

    // Every handler is registered on both roles so nothing piles up unread in trystero's buffer
    // (it queues payloads for types nobody registered), and each one checks the role itself.
    state.onMessage = (data, { peerId }) => this.onState(data, peerId);
    request.onMessage = (data, { peerId }) => this.onRequest(data, peerId);
    // Outside the zone: remote input drives the pointer engine's timers at the frame rate, and none
    // of it changes anything Angular renders.
    input.onMessage = (data, { peerId }) => this.zone.runOutsideAngular(() => this.onInput(data, peerId));
  }

  /** The room's three actions, typed by inference so they are exactly what trystero returns. */
  private static makeActions(room: Room) {
    return {
      state: room.makeAction<ControlStateMessage>(MULTIPLAYER.EVENTS.CONTROL_STATE),
      request: room.makeAction<ControlRequestMessage>(MULTIPLAYER.EVENTS.CONTROL_REQUEST),
      input: room.makeAction<ControlInputMessage>(MULTIPLAYER.EVENTS.CONTROL_INPUT),
    };
  }

  /** A peer joined: a host tells it who may play, so a late joiner's buttons are right at once. */
  handlePeerJoin(peerId: string): void {
    if (this.role !== MultiplayerUserRole.HOST) return;
    void this.actions?.state.send({ controllers: this.controllers, declined: false }, { target: peerId }).catch(() => undefined);
  }

  /** A peer left: it can no longer hold control, and a drag it started is let go. */
  handlePeerLeave(peerId: string): void {
    this.limiter.forget(peerId);
    this.earlyStates.delete(peerId);
    this.requested.delete(peerId);
    if (this.role === MultiplayerUserRole.HOST) {
      if (this.isController(peerId)) this.setControllers(this.controllers.filter(id => id !== peerId), 'left');
      return;
    }
    // A guest whose host vanished holds nothing any more; the room's own grace handling decides the rest.
    // The room may already have forgotten who the host was (it releases the host before this runs).
    const host = this.hostPeerId();
    if (host === null || peerId === host) {
      this.controllersSubject.next([]);
      this.pendingSubject.next(false);
    }
  }

  clear(): void {
    this.detachEmulator('room left');
    this.actions = undefined;
    this.role = MultiplayerUserRole.GUEST;
    this.hostPeerId = () => null;
    this.limiter.clear();
    this.earlyStates.clear();
    this.requested.clear();
    this.controllersSubject.next([]);
    this.pendingSubject.next(false);
  }

  // ------------------------------------------------------------------------------------ host

  /**
   * Give the host's emulator to the service. Attaching again replaces the previous attachment. The
   * remote engine is created here and lives until `detachEmulator`, `clear()` or the next attach.
   */
  attachEmulator(emulator: RemoteControlEmulator): void {
    this.detachEmulator('replaced');
    this.emulator = emulator;
    this.zone.runOutsideAngular(() => {
      this.pointer = new GuestPointer(emulator.dosCI, {
        log: (message, data) => this.diagnostics.log('pointer', `remote: ${message}`, data),
        beforeSend: emulator.beforeSend,
      });
      this.localInputCleanup = this.watchLocalInput();
    });
  }

  detachEmulator(reason = 'detach'): void {
    this.endDrag(reason);
    this.localInputCleanup?.();
    this.localInputCleanup = undefined;
    this.pointer?.dispose();
    this.pointer = undefined;
    this.emulator = undefined;
  }

  /** Host: let this peer play. */
  grant(peerId: string): void {
    if (this.role !== MultiplayerUserRole.HOST || peerId === selfId || this.isController(peerId)) return;
    if (this.controllers.length >= MULTIPLAYER.MAX_CONTROLLERS) return;
    this.requested.delete(peerId);
    this.setControllers([...this.controllers, peerId], 'granted');
  }

  /** Host: take control back from this peer. */
  revoke(peerId: string): void {
    if (this.role !== MultiplayerUserRole.HOST || !this.isController(peerId)) return;
    this.setControllers(this.controllers.filter(id => id !== peerId), 'revoked');
  }

  /** Host: turn a request down. Only that peer is told, so its button stops waiting. */
  decline(peerId: string): void {
    if (this.role !== MultiplayerUserRole.HOST) return;
    this.requested.delete(peerId);
    void this.actions?.state.send({ controllers: this.controllers, declined: true }, { target: peerId }).catch(() => undefined);
  }

  /** Host: take control back from everyone. */
  revokeAll(): void {
    if (this.role !== MultiplayerUserRole.HOST || this.controllers.length === 0) return;
    this.setControllers([], 'revoked all');
  }

  private setControllers(ids: string[], reason: string): void {
    // A drag by someone who just lost control is let go now, not when their release arrives.
    if (this.dragOwner && !ids.includes(this.dragOwner)) this.endDrag(reason);
    this.controllersSubject.next(ids);
    void this.actions?.state.send({ controllers: ids, declined: false }).catch(() => undefined);
    this.diagnostics.log('pointer', 'remote: controllers changed', () => ({ reason, count: ids.length }));
  }

  private onRequest(data: ControlRequestMessage, peerId: string): void {
    if (this.role !== MultiplayerUserRole.HOST) return;
    if (data?.want === false) {
      this.requested.delete(peerId);
      this.revoke(peerId);
      return;
    }
    if (data?.want !== true || this.isController(peerId)) return;
    this.requested.add(peerId);
    this.zone.run(() => this.requestSubject.next({ peerId }));
  }

  private onInput(data: ControlInputMessage, peerId: string): void {
    if (this.role !== MultiplayerUserRole.HOST || !this.isController(peerId)) return;
    if (!this.emulator) return;
    if (!this.limiter.allow(peerId, performance.now())) return;
    const message = RemoteControlHelper.parseInput(data);
    if (!message) return;

    switch (message.t) {
      case 'click':
      case 'down':
      case 'move':
      case 'up':
        this.playPointer(message, peerId);
        break;
      case 'key': {
        const chord = RemoteControlHelper.keyChord(message);
        if (!chord) return;
        this.keyQueue.chord(this.emulator.dosCI, chord).catch(error => this.logKeyFailure(error));
        break;
      }
      case 'text':
        this.keyQueue.text(this.emulator.dosCI, message.s).catch(error => this.logKeyFailure(error));
        break;
    }
  }

  private playPointer(message: Extract<ControlInputMessage, { t: 'click' | 'down' | 'move' | 'up' }>, peerId: string): void {
    const pointer = this.pointer;
    const ci = this.emulator?.dosCI;
    if (!pointer || !ci) return;
    const width = ci.width();
    const height = ci.height();
    if (!(width > 0 && height > 0)) return;
    const point = RemoteControlHelper.toGuestPoint(message.x, message.y, { width, height });

    // Someone else's drag is in progress: theirs ends first. Two people holding one mouse button is not a thing.
    if (this.dragOwner && this.dragOwner !== peerId && message.t !== 'move' && message.t !== 'up') this.endDrag('another player');

    switch (message.t) {
      case 'click':
        if (this.dragOwner === peerId) this.endDrag('click during drag');
        void pointer.moveTo(point);
        void pointer.click();
        break;
      case 'down':
        // A second press from the same controller means its release was lost: let go first.
        if (this.dragOwner === peerId) this.endDrag('pressed again');
        void pointer.moveTo(point);
        void pointer.press();
        this.dragOwner = peerId;
        this.armDragStall();
        break;
      case 'move':
        if (this.dragOwner !== peerId) return;
        void pointer.moveTo(point);
        this.armDragStall();
        break;
      case 'up':
        if (this.dragOwner !== peerId) return;
        void pointer.moveTo(point);
        void pointer.release();
        this.clearDragStall();
        this.dragOwner = null;
        break;
    }
    this.emulator?.onCursorMoved?.();
  }

  private armDragStall(): void {
    this.clearDragStall();
    this.dragStallTimer = setTimeout(() => this.endDrag('drag stalled'), MULTIPLAYER.CONTROL_DRAG_STALL_MS);
  }

  private clearDragStall(): void {
    clearTimeout(this.dragStallTimer);
    this.dragStallTimer = undefined;
  }

  /** Let go of a remote drag now. `abort` releases a held button synchronously. */
  private endDrag(reason: string): void {
    this.clearDragStall();
    if (this.dragOwner === null) return;
    this.dragOwner = null;
    this.pointer?.abort(reason);
  }

  /**
   * The host's own input moves the guest's cursor behind the remote engine's back: a mouse under
   * js-dos's pointer lock, or a finger (the touch layer, or js-dos's own touchpad). Either one makes
   * the engine forget where the cursor is, so the next remote click homes first instead of missing.
   */
  private watchLocalInput(): () => void {
    const forget = (reason: string) => this.pointer?.invalidate(reason);
    const onMouseMove = (event: MouseEvent) => {
      if (RemoteControlHelper.isHostMouseMotion(event, document.pointerLockElement !== null)) forget('host mouse');
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.isTrusted && (event.pointerType === 'touch' || event.pointerType === 'pen')) forget('host finger');
    };
    document.addEventListener('mousemove', onMouseMove, { capture: true, passive: true });
    document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
    return () => {
      document.removeEventListener('mousemove', onMouseMove, { capture: true });
      document.removeEventListener('pointerdown', onPointerDown, { capture: true });
    };
  }

  private logKeyFailure(error: unknown): void {
    this.diagnostics.log('key', 'remote key refused', () => ({ error: String(error) }));
  }

  // ----------------------------------------------------------------------------------- guest

  /** Guest: ask the host to play. The host's answer arrives as a `ctlState`. */
  requestControl(): void {
    if (this.role !== MultiplayerUserRole.GUEST || this.hasControl) return;
    const host = this.hostPeerId();
    if (!host || !this.actions) return;
    this.pendingSubject.next(true);
    void this.actions.request.send({ want: true }, { target: host }).catch(() => this.pendingSubject.next(false));
  }

  /** Guest: give control back (or withdraw a request). */
  releaseControl(): void {
    if (this.role !== MultiplayerUserRole.GUEST) return;
    const host = this.hostPeerId();
    this.pendingSubject.next(false);
    if (!host || !this.actions) return;
    void this.actions.request.send({ want: false }, { target: host }).catch(() => undefined);
  }

  /** Guest: send one input to the host. Dropped unless this browser holds control. */
  sendInput(message: ControlInputMessage): void {
    if (this.role !== MultiplayerUserRole.GUEST || !this.hasControl) return;
    const host = this.hostPeerId();
    if (!host || !this.actions) return;
    void this.actions.input.send(message, { target: host }).catch(() => undefined);
  }

  /**
   * The video has said who the host is. A list that peer sent before then (the host sends it the
   * moment we join, and the picture takes longer) is believed now; anyone else's is dropped.
   */
  onHostKnown(hostPeerId: string): void {
    const early = this.earlyStates.get(hostPeerId);
    this.earlyStates.clear();
    if (early) this.onState(early, hostPeerId);
  }

  private onState(data: ControlStateMessage, peerId: string): void {
    if (this.role !== MultiplayerUserRole.GUEST) return;
    // Only the host's word counts, and the host is whoever delivered the video. Until the video
    // arrives nobody is believed yet, so the latest list is kept for `onHostKnown` to judge.
    const host = this.hostPeerId();
    if (host === null) {
      // Bounded by the room: trystero only delivers from connected peers, and there are a handful.
      this.earlyStates.set(peerId, data);
      return;
    }
    if (peerId !== host) return;
    const ids = RemoteControlHelper.parseControllers(data?.controllers);
    this.zone.run(() => {
      if (ids.includes(selfId)) this.pendingSubject.next(false);
      if (data?.declined === true && this.pendingSubject.value) {
        this.pendingSubject.next(false);
        this.declinedSubject.next();
      }
      this.controllersSubject.next(ids);
    });
  }
}
