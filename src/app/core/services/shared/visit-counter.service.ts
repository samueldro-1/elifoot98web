import { Injectable, Optional } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { environment } from 'src/environments/environment';

/** Which screen a tab is on, as the stats page groups it. */
export type VisitWhere = 'game' | 'watch' | 'other';

/** How often an open tab says it is still there. The server counts a tab as gone after 90 s without one. */
export const VISIT_PING_INTERVAL_MS = 30_000;

/**
 * Two counters kept by the app's own server (`server/server.mjs`): one page open per load, and the tabs
 * open right now, by screen. Nothing about the player is sent: a random id per tab, so the server can
 * tell tabs apart, and the screen it is on.
 *
 * Only where the build turns it on (`environment.visitCounter`, the production build served by that
 * server). Every request is fire and forget: a missing server, an error or a blocked request never
 * reaches the game.
 */
@Injectable({
  providedIn: 'root'
})
export class VisitCounterService {
  private started = false;
  private readonly tabId = VisitCounterService.newTabId();

  constructor(@Optional() private router?: Router) {}

  /** Count this page open and start checking in. Only the first call acts. */
  start(enabled: boolean = environment.visitCounter): void {
    if (this.started || !enabled) return;
    this.started = true;
    this.post('/api/visit');
    this.ping();
    setInterval(() => this.ping(), VISIT_PING_INTERVAL_MS);
    // A new screen shows on the stats page at once, not up to 30 s later. The router moves with
    // pushState, which fires no hashchange; hashchange still covers back/forward and typed URLs.
    this.router?.events.subscribe(event => {
      if (event instanceof NavigationEnd) this.ping();
    });
    window.addEventListener('hashchange', () => this.ping());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.ping();
    });
    // The tab is going: stop counting it now rather than in 90 s.
    window.addEventListener('pagehide', () => this.beacon('/api/bye', { id: this.tabId }));
  }

  /** The screen the stats page files this tab under. */
  static where(hash: string): VisitWhere {
    if (/^#\/game(?:[/?]|$)/.test(hash)) return 'game';
    if (/^#\/join-game(?:[/?]|$)/.test(hash)) return 'watch';
    return 'other';
  }

  private ping(): void {
    this.post('/api/ping', { id: this.tabId, where: VisitCounterService.where(location.hash) });
  }

  private post(url: string, body?: object): void {
    try {
      void fetch(url, {
        method: 'POST',
        keepalive: true,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      }).catch(() => undefined);
    } catch {
      // Counting is never worth an error.
    }
  }

  private beacon(url: string, body: object): void {
    try {
      const data = new Blob([JSON.stringify(body)], { type: 'application/json' });
      if (!navigator.sendBeacon?.(url, data)) this.post(url, body);
    } catch {
      // Counting is never worth an error.
    }
  }

  private static newTabId(): string {
    try {
      if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
    } catch {
      // Falls through.
    }
    return Array.from({ length: 4 }, () => Math.random().toString(36).slice(2, 10).padEnd(8, '0')).join('-');
  }
}
