import { describe, expect, it } from 'vitest';
import { DEFAULT_DIRECTOR_CONFIG, ShowDirector } from './director.js';
import { emptyCrowdState } from './crowd.js';
import type { CrowdState, DjDirective, MusicSection } from './types.js';

function crowd(overrides: Partial<CrowdState> = {}): CrowdState {
  return { ...emptyCrowdState(0), dancers: 40, ...overrides };
}

/** A room that is warm, moving together and locked to the beat. */
function readyRoom(overrides: Partial<CrowdState> = {}): CrowdState {
  return crowd({
    energy: 0.75,
    movement: 0.7,
    entrainment: 0.8,
    cohesion: 0.8,
    trend: { energy: 0.004, movement: 0.002, arousal: 0.002 },
    ...overrides,
  });
}

/** Runs the director for `bars` and returns the sections it visited, in order. */
function runBars(
  director: ShowDirector,
  bars: number,
  state: CrowdState | ((bar: number) => CrowdState),
  directive: DjDirective = {},
): MusicSection[] {
  const visited: MusicSection[] = [];
  for (let bar = 0; bar < bars; bar += 1) {
    const plan = director.advance(bar, typeof state === 'function' ? state(bar) : state, directive);
    if (visited[visited.length - 1] !== plan.section) visited.push(plan.section);
  }
  return visited;
}

describe('ShowDirector', () => {
  it('opens on an intro and leaves once the floor fills', () => {
    const director = new ShowDirector();
    const empty = crowd({ dancers: 0 });
    const filling = crowd({ dancers: 20, energy: 0.35 });

    const plan = director.advance(0, empty, {});
    expect(plan.section).toBe('intro');

    const visited = runBars(director, 24, (bar) => (bar < 8 ? empty : filling));
    expect(visited).toContain('groove');
  });

  it('builds and drops for a room that is ready', () => {
    const director = new ShowDirector();
    const visited = runBars(director, 96, readyRoom());

    expect(visited).toContain('build');
    expect(visited).toContain('drop');
    expect(visited.indexOf('build')).toBeLessThan(visited.indexOf('drop'));
  });

  it('never drops when the DJ has switched drops off', () => {
    const director = new ShowDirector();
    const visited = runBars(director, 160, readyRoom({ energy: 0.85 }), { allowDrops: false });

    expect(visited).not.toContain('build');
    expect(visited).not.toContain('drop');
  });

  it('breaks down when the room is leaking energy', () => {
    const director = new ShowDirector();
    const dying = crowd({
      energy: 0.12,
      movement: 0.1,
      trend: { energy: -0.01, movement: -0.01, arousal: -0.005 },
    });
    const visited = runBars(director, 64, dying);
    expect(visited).toContain('breakdown');
  });

  it('cools the room down when exertion is dangerous, even at high energy', () => {
    const director = new ShowDirector();
    const visited = runBars(
      director,
      96,
      readyRoom({ energy: 0.9, movement: 0.9, exertion: 0.95 }),
    );

    expect(visited).toContain('cooldown');
    expect(visited).not.toContain('drop');
  });

  it('only changes section on a phrase boundary', () => {
    const director = new ShowDirector();
    const hot = readyRoom({ energy: 0.8, movement: 0.8 });
    const changes: number[] = [];
    let previous: MusicSection | null = null;

    for (let bar = 0; bar < 128; bar += 1) {
      const plan = director.advance(bar, hot, {});
      if (previous !== null && plan.section !== previous) changes.push(plan.startedAtBar);
      previous = plan.section;
    }

    expect(changes.length).toBeGreaterThan(0);
    for (const bar of changes) {
      expect(bar % DEFAULT_DIRECTOR_CONFIG.phraseBars).toBe(0);
    }
  });

  it('honours a forced section immediately and hands control back afterwards', () => {
    const director = new ShowDirector();
    const hot = readyRoom({ energy: 0.8, movement: 0.8 });
    runBars(director, 20, hot);

    const forced = director.advance(21, hot, { forceSection: 'breakdown' });
    expect(forced.section).toBe('breakdown');
    expect(forced.reason).toBe('DJ override');

    // Released: the director is free to move on at the next phrase boundary.
    const after = runBars(director, 200, hot, {});
    expect(after.length).toBeGreaterThan(1);
  });

  it('shapes tension as an arc rather than a mirror of the crowd', () => {
    const director = new ShowDirector();
    const hot = readyRoom({ energy: 0.8, movement: 0.8 });

    const tensionBySection = new Map<MusicSection, number[]>();
    for (let bar = 0; bar < 200; bar += 1) {
      const plan = director.advance(bar, hot, {});
      const list = tensionBySection.get(plan.section) ?? [];
      list.push(plan.tension);
      tensionBySection.set(plan.section, list);
    }

    const build = tensionBySection.get('build') ?? [];
    const groove = tensionBySection.get('groove') ?? [];
    expect(build.length).toBeGreaterThan(4);
    // A build must actually rise, and peak above a plain groove.
    expect(build[build.length - 1] as number).toBeGreaterThan(build[0] as number);
    expect(Math.max(...build)).toBeGreaterThan(Math.max(...groove));
  });

  it('refuses to build into a room whose timing is all over the place', () => {
    const director = new ShowDirector();
    const warmButLoose = readyRoom({ entrainment: 0.1, cohesion: 0.2 });
    const visited = runBars(director, 160, warmButLoose);
    expect(visited).not.toContain('build');
    expect(visited).not.toContain('drop');
  });

  it('grows more patient after a drop that fails to lift the room', () => {
    const director = new ShowDirector();
    const unresponsive = readyRoom({ trend: { energy: 0, movement: 0, arousal: 0 } });
    const before = director.requiredGrooveBars;

    let sawDrop = false;
    for (let bar = 0; bar < 300; bar += 1) {
      const plan = director.advance(bar, unresponsive, {});
      if (plan.section === 'drop') sawDrop = true;
    }

    expect(sawDrop).toBe(true);
    expect(director.dropLift).not.toBeNull();
    expect(director.requiredGrooveBars).toBeGreaterThan(before);
  });

  it('escapes a cooldown even if exertion never falls', () => {
    const director = new ShowDirector();
    // Exertion pinned high forever: the set must not be trapped.
    const stuck = readyRoom({ exertion: 1 });
    const visited = runBars(director, 400, stuck);
    expect(visited).toContain('cooldown');
    expect(visited.lastIndexOf('groove')).toBeGreaterThan(visited.indexOf('cooldown'));
  });

  it('reports a human-readable reason for its last decision', () => {
    const director = new ShowDirector();
    runBars(director, 40, readyRoom());
    expect(director.lastReason.length).toBeGreaterThan(3);
  });
});
