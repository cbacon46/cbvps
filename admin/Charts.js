// @ts-check
// The two pictures on a project's page, as SVG with attributes and classes only (A14: no script, no inline style): a
// bar for each day's uptime, and the response time of the last checks. Each bar and mark has a title to hover for,
// and the numbers are on the page as text too.
import { html } from './Html.js';
import { formatMs, formatUptime, plural } from './Format.js';

const DAY = 86400000;
const DAYS = 90;
/** Below this share of a day's checks, the day is a bad one, not one with a blip. */
const BAD_DAY = 0.99;

/**
 * One bar per day, today on the right; days before the project was watched are faint. A day with trouble also has a
 * dot under it, so its colour isn't all that tells it apart.
 * @param {import('./Monitor.js').Measured} measured
 * @param {number} now
 */
export function uptimeBars(measured, now) {
  const byDay = new Map(measured.days.map((day) => [day.day, day]));
  const bars = Array.from({ length: DAYS }, (_, index) => {
    const date = new Date(now - (DAYS - 1 - index) * DAY).toISOString().slice(0, 10);
    const day = byDay.get(date);
    const x = index * 8 + 1;
    const watched = day && day.checks > 0;
    const missed = watched ? day.checks - day.ok : 0;
    const kind = !watched ? 'none' : missed === 0 ? 'ok' : day.ok / day.checks < BAD_DAY ? 'bad' : 'warn';
    const text = !watched ? 'not watched' : missed === 0 ? '100%' : `${formatUptime(day)}, ${plural(missed, 'check')} failed`;
    return html`<g class="day day-${kind}"><title>${date}: ${text}</title><rect x="${x}" y="0" width="6" height="28" rx="1.5"/>${
      missed > 0 ? html`<circle cx="${x + 3}" cy="33.5" r="2.5"/>` : ''}</g>`;
  });
  return html`<svg class="bars" viewBox="0 0 ${DAYS * 8} 37" role="img" aria-label="Uptime for each of the last ${DAYS} days">${bars}</svg>
        <p class="axis"><span>${DAYS} days ago</span><span>today</span></p>`;
}

/**
 * The response time of the last checks, from zero. A check that failed is a gap in the line, with a mark at the foot.
 * @param {import('./Monitor.js').Measured} measured
 * @param {number} now
 */
export function responseLine(measured, now) {
  const { recent } = measured;
  const times = recent.flatMap(({ ms }) => (ms === null ? [] : [ms]));
  if (recent.length < 2 || times.length < 2) return '';
  const top = Math.max(...times, 1);
  const width = 720;
  const height = 60;
  /** @param {number} index */
  const x = (index) => Math.round((index / (recent.length - 1)) * width * 10) / 10;
  /** @type {string[][]} */
  const runs = [[]];
  recent.forEach(({ ms }, index) => {
    if (ms === null) runs.push([]);
    else runs[runs.length - 1].push(`${x(index)},${Math.round((height - 4 - (ms / top) * (height - 8)) * 10) / 10}`);
  });
  const middle = [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)];
  const minutes = Math.max(1, Math.round((now - recent[0].at) / 60000));
  return html`<svg class="line" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="Response time over the last ${recent.length} checks">
          <title>Usually ${formatMs(middle)}, at most ${formatMs(top)}</title>
          <line class="floor" x1="0" y1="${height - 1}" x2="${width}" y2="${height - 1}" vector-effect="non-scaling-stroke"/>${runs.filter((run) => run.length > 1).map((run) => html`
          <polyline points="${run.join(' ')}" vector-effect="non-scaling-stroke"/>`)}${recent.map(({ ms }, index) => (ms === null ? html`
          <line class="miss" x1="${x(index)}" y1="${height - 12}" x2="${x(index)}" y2="${height}" vector-effect="non-scaling-stroke"/>` : ''))}
        </svg>
        <p class="axis"><span>${minutes} min ago</span><span>usually ${formatMs(middle)}, at most ${formatMs(top)}</span><span>now</span></p>`;
}
