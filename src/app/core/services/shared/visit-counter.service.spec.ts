import { Subject } from 'rxjs';
import { NavigationEnd, Router } from '@angular/router';
import { VISIT_PING_INTERVAL_MS, VisitCounterService } from './visit-counter.service';

describe('VisitCounterService', () => {
  let fetchSpy: jasmine.Spy;

  const calls = () => fetchSpy.calls.allArgs().map(([url, init]) => ({
    url: url as string,
    body: init?.body ? JSON.parse(init.body as string) : undefined,
  }));

  beforeEach(() => {
    jasmine.clock().install();
    fetchSpy = spyOn(window, 'fetch').and.returnValue(Promise.resolve(new Response(null, { status: 204 })));
  });

  afterEach(() => jasmine.clock().uninstall());

  it('sends nothing when the build has it off', () => {
    new VisitCounterService().start(false);
    jasmine.clock().tick(VISIT_PING_INTERVAL_MS * 3);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('counts one page open, then checks in every 30 s with the same tab id', () => {
    const service = new VisitCounterService();
    service.start(true);
    service.start(true);
    jasmine.clock().tick(VISIT_PING_INTERVAL_MS * 2);

    const sent = calls();
    expect(sent.filter(c => c.url === '/api/visit').length).toBe(1);
    const pings = sent.filter(c => c.url === '/api/ping');
    expect(pings.length).toBe(3); // at start, then twice
    expect(new Set(pings.map(p => p.body.id)).size).toBe(1);
    expect(pings[0].body.id).toMatch(/^[A-Za-z0-9-]{8,64}$/);
  });

  it('checks in at once when the router moves to another screen', () => {
    const events = new Subject<unknown>();
    new VisitCounterService({ events } as unknown as Router).start(true);
    const before = calls().filter(c => c.url === '/api/ping').length;
    events.next(new NavigationEnd(1, '/game', '/game'));
    expect(calls().filter(c => c.url === '/api/ping').length).toBe(before + 1);
  });

  it('never lets a failing server reach the game', async () => {
    fetchSpy.and.returnValue(Promise.reject(new TypeError('offline')));
    expect(() => new VisitCounterService().start(true)).not.toThrow();
    await Promise.resolve();
  });

  it('files each screen under the right heading', () => {
    expect(VisitCounterService.where('#/game')).toBe('game');
    expect(VisitCounterService.where('#/game?host=1')).toBe('game');
    expect(VisitCounterService.where('#/join-game')).toBe('watch');
    expect(VisitCounterService.where('#/join-game?room=ELI-ABCD')).toBe('watch');
    expect(VisitCounterService.where('#/home')).toBe('other');
    expect(VisitCounterService.where('')).toBe('other');
    expect(VisitCounterService.where('#/gameover')).toBe('other');
  });
});
