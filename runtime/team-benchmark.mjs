import { randomInt } from 'node:crypto';
import { teamBenchmarkStore } from '../pool/health-store.mjs';
import { teamQuestions } from './team-questions.mjs';

const minute = 60_000;
export const benchmarkDelay = () => randomInt(20 * minute, 60 * minute + 1);
const subjectPattern = /^[a-f0-9]{64}$/;
const emptyClock = { nextAt: 0, cursor: '' };

function decode(rows) {
  if (!rows.length) return [emptyClock, []];
  const [clock, ...progress] = rows;
  if (!Number.isSafeInteger(clock?.nextAt) || clock.nextAt < 0 || typeof clock.cursor !== 'string' ||
      !progress.every(p => subjectPattern.test(p?.subject ?? '') && Number.isInteger(p.sent) && p.sent > 0 &&
        p.sent <= teamQuestions.length && ['pending', 'correct', 'incorrect', 'ungraded'].includes(p.last)) ||
      new Set(progress.map(p => p.subject)).size !== progress.length) throw Error('invalid benchmark state');
  return [clock, progress];
}

export function createTeamBenchmark({ root, candidates, prepare, now = Date.now, interval = benchmarkDelay,
  schedule = (run, delay) => setTimeout(run, delay).unref(), clear = clearTimeout, onError = () => {} }) {
  const store = teamBenchmarkStore(root);
  const controller = new AbortController();
  const { signal } = controller;
  let timer, running;

  async function tick() {
    const [clock, progress] = decode(store.read({ create: false }));
    if (clock.nextAt > now()) return clock.nextAt - now();
    const eligible = candidates().filter(({ subject }) => (progress.find(p => p.subject === subject)?.sent ?? 0) < teamQuestions.length)
      .sort((a, b) => a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
    const candidate = eligible.find(row => row.id > clock.cursor) ?? eligible[0];
    if (!candidate) return;
    const plan = await prepare(candidate, signal);
    if (signal.aborted) return plan?.close();
    try {
      if (!candidates().some(r => r.id === candidate.id && r.owner === candidate.owner && r.subject === candidate.subject)) return;
      let index;
      store.change(rows => {
        const [latest, saved] = decode(rows);
        const previous = saved.find(p => p.subject === candidate.subject);
        const sent = previous?.sent ?? 0;
        if (latest.nextAt > now() || sent >= teamQuestions.length) return rows;
        const nextAt = now() + interval();
        if (!plan) return [{ nextAt, cursor: candidate.id }, ...saved];
        index = sent;
        return [{ nextAt, cursor: candidate.id }, ...saved.filter(p => p !== previous),
          { subject: candidate.subject, sent: sent + 1, last: 'pending' }];
      });
      if (index === undefined) return;
      // Reserve before POST: a crash, timeout or ambiguous result cannot replay a question.
      const question = teamQuestions[index];
      let last = 'ungraded';
      try {
        const answer = (await plan.send(question.text))?.text?.trim();
        if (/^[+-]?\d{1,16}$/.test(answer ?? '')) last = Number(answer) === question.expected ? 'correct' : 'incorrect';
      } finally {
        store.change(rows => {
          const [clock, saved] = decode(rows);
          return [clock, ...saved.map(p => p.subject === candidate.subject && p.sent === index + 1 ? { ...p, last } : p)];
        });
      }
    } finally { plan?.close(); }
  }

  const arm = delay => { if (!signal.aborted) timer = schedule(run, delay); };
  function run() {
    running = tick().catch(onError).then(delay => {
      if (signal.aborted) return;
      const [clock] = decode(store.read({ create: false }));
      arm(typeof delay === 'number' ? delay : clock.nextAt > now() ? clock.nextAt - now() : interval());
    }).catch(() => { onError(); arm(interval()); });
    return running;
  }
  arm(interval());
  return { async close() { controller.abort(); clear(timer); await running; } };
}
