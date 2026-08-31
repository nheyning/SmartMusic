import { resolveServerUrl } from '@smartmusic/client';
import { CrowdRunner, waitForCrowd, type Observation } from './runner.js';
import { formatObservation, formatSummary, type RunSummary } from './format.js';

interface Options {
  url: string;
  size: number;
  seed: number;
  durationMs: number | null;
  stepMs: number;
  reportMs: number;
  quiet: boolean;
  style: string | null;
}

const USAGE = `
Fills a running SmartMusic server with simulated dancers.

  pnpm crowd -- [options]

  --url <url>        server, e.g. ws://localhost:8787/ws or 192.168.1.20:8787
  --size <n>         dancers on the floor (default 40)
  --seed <n>         crowd seed; the same seed is the same room (default 1234)
  --duration <sec>   stop after this long (default: run until interrupted)
  --interval <ms>    how often each dancer is advanced (default 250)
  --style <text>     send this style directive before starting
  --quiet            summary only, no live readout
  --help
`;

type ParseResult = { ok: true; options: Options } | { ok: false; help: boolean };

function parse(argv: string[]): ParseResult {
  const options: Options = {
    url: process.env.SMARTMUSIC_URL ?? 'ws://localhost:8787/ws',
    size: 40,
    seed: 1234,
    durationMs: null,
    stepMs: 250,
    reportMs: 2_000,
    quiet: false,
    style: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i] ?? '';
    switch (arg) {
      // pnpm forwards its own argument separator; ignore it.
      case '--':
        break;
      case '--help':
      case '-h':
        return { ok: false, help: true };
      case '--url':
        options.url = resolveServerUrl({
          protocol: 'http:',
          host: 'x',
          search: `?server=${next()}`,
        });
        break;
      case '--size':
        options.size = Math.max(1, Number.parseInt(next(), 10) || 40);
        break;
      case '--seed':
        options.seed = Number.parseInt(next(), 10) || 1234;
        break;
      case '--duration':
        options.durationMs = Math.max(1, Number.parseFloat(next()) || 60) * 1_000;
        break;
      case '--interval':
        options.stepMs = Math.max(50, Number.parseInt(next(), 10) || 250);
        break;
      case '--style':
        options.style = next();
        break;
      case '--quiet':
        options.quiet = true;
        break;
      default:
        console.error(`unknown option: ${arg}`);
        return { ok: false, help: false };
    }
  }
  return { ok: true, options };
}

async function main(): Promise<void> {
  const parsed = parse(process.argv.slice(2));
  if (!parsed.ok) {
    console.log(USAGE);
    process.exitCode = parsed.help ? 0 : 1;
    return;
  }
  const options = parsed.options;

  const enjoyments: number[] = [];
  let latest: Observation | null = null;
  let lastReport = 0;
  const startedAt = Date.now();

  const runner = new CrowdRunner({
    url: options.url,
    size: options.size,
    seed: options.seed,
    onObservation: (observation) => {
      latest = observation;
      enjoyments.push(observation.trueEnjoyment);
      const elapsed = Date.now() - startedAt;
      if (options.quiet || elapsed - lastReport < options.reportMs) return;
      lastReport = elapsed;
      console.log(formatObservation(observation, elapsed, options.size));
    },
  });

  console.log(`Connecting ${options.size} simulated dancers to ${options.url} ...`);
  runner.start();
  if (!(await waitForCrowd(runner))) {
    console.error(
      `Only ${runner.stats().connected} of ${options.size} dancers connected. Is the server running?`,
    );
    runner.stop();
    process.exit(1);
  }
  console.log('On the floor. The room is now feeding the music.\n');

  if (options.style) runner.direct({ style: options.style });

  let previous = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    runner.step(now, now - previous);
    previous = now;
    if (options.durationMs !== null && now - startedAt >= options.durationMs) finish();
  }, options.stepMs);

  let finished = false;
  function finish(): void {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    const stats = runner.stats();
    const summary: RunSummary = {
      durationMs: Date.now() - startedAt,
      size: options.size,
      samplesSent: stats.samplesSent,
      samplesDropped: stats.samplesDropped,
      hapticsReceived: stats.hapticsReceived,
      statesReceived: stats.statesReceived,
      meanEnjoyment:
        enjoyments.length > 0 ? enjoyments.reduce((a, b) => a + b, 0) / enjoyments.length : 0,
      finalEnjoyment: runner.trueEnjoyment,
      observations: latest?.learner.observations ?? 0,
      discarded: latest?.learner.discarded ?? 0,
      errors: stats.errors,
      insights: (latest?.learner.insights ?? [])
        .filter((insight) => insight.confidence > 0.15)
        .slice(0, 5),
    };
    console.log(formatSummary(summary));
    runner.stop();
    setTimeout(() => process.exit(0), 100).unref();
  }

  process.on('SIGINT', finish);
  process.on('SIGTERM', finish);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
