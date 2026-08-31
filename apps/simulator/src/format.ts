import type { Observation } from './runner.js';

export function bar(value: number, width = 10): string {
  const filled = Math.max(0, Math.min(width, Math.round(value * width)));
  return '#'.repeat(filled) + '.'.repeat(width - filled);
}

export function clockTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function signed(value: number, digits = 2): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`;
}

/** One line of live readout: the state of the room and what the model believes. */
export function formatObservation(
  observation: Observation,
  elapsedMs: number,
  size: number,
): string {
  const { crowd, params, plan, learner } = observation;
  const top = learner.insights[0];
  const belief = top
    ? `${top.knob} ${signed(top.effect)} (${Math.round(top.confidence * 100)}%)`
    : 'nothing yet';

  return [
    clockTime(elapsedMs),
    `${plan.section.padEnd(9)}`,
    `${params.bpm.toFixed(1).padStart(5)} bpm`,
    `energy ${crowd.energy.toFixed(2)} ${bar(crowd.energy)}`,
    `entrain ${crowd.entrainment.toFixed(2)}`,
    `cohere ${crowd.cohesion.toFixed(2)}`,
    `on floor ${String(crowd.dancers - crowd.resting).padStart(3)}/${String(size).padStart(3)}`,
    `enjoy ${observation.trueEnjoyment.toFixed(2)}`,
    `learner ${String(learner.observations).padStart(3)} probes, reward ${signed(learner.averageReward)}, believes ${belief}`,
  ].join('  ');
}

export interface RunSummary {
  durationMs: number;
  size: number;
  samplesSent: number;
  samplesDropped: number;
  hapticsReceived: number;
  statesReceived: number;
  meanEnjoyment: number;
  finalEnjoyment: number;
  observations: number;
  discarded: number;
  errors: string[];
  insights: { knob: string; effect: number; confidence: number }[];
}

export function formatSummary(summary: RunSummary): string {
  const lines: string[] = [
    '',
    `Set over after ${clockTime(summary.durationMs)} with ${summary.size} simulated dancers.`,
    '',
    `  samples sent        ${summary.samplesSent}${summary.samplesDropped > 0 ? ` (${summary.samplesDropped} dropped while offline)` : ''}`,
    `  room states seen    ${summary.statesReceived}`,
    `  haptic cues felt    ${summary.hapticsReceived}`,
    `  mean enjoyment      ${summary.meanEnjoyment.toFixed(3)}`,
    `  enjoyment at close  ${summary.finalEnjoyment.toFixed(3)}`,
    `  learner probes      ${summary.observations} credited, ${summary.discarded} discarded`,
    '',
  ];

  if (summary.insights.length > 0) {
    lines.push('  What the learner believes this room wants:');
    for (const insight of summary.insights) {
      const direction = insight.effect >= 0 ? 'more' : 'less';
      lines.push(
        `    ${insight.knob.padEnd(11)} ${direction.padEnd(4)}  effect ${signed(insight.effect)}  confidence ${Math.round(insight.confidence * 100)}%`,
      );
    }
    lines.push('');
  }

  if (summary.errors.length > 0) {
    lines.push('  Server complained about:');
    for (const error of summary.errors) lines.push(`    ${error}`);
    lines.push('');
  }

  return lines.join('\n');
}
