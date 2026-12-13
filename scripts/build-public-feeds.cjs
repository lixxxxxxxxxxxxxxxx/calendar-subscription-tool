// Compile only the repository's public calendar data. Never read visitor storage
// or send a subscription to an external server. Run from wrangler.public.toml.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const files = { holidays: 'china-holidays', lunar: 'lunar-calendar', solar: 'solar-terms', festivals: 'festivals', yiji: 'yi-ji' };
const index = {};
for (const [source, file] of Object.entries(files)) {
  const data = index[source] = {};
  for (const icons of [0, 1]) {
    const text = fs.readFileSync(`output/${file}${icons ? '' : '-noicon'}.ics`, 'utf8').replace(/\r?\n/g, '\r\n');
    assert(text.startsWith('BEGIN:VCALENDAR\r\n') && text.trimEnd().endsWith('END:VCALENDAR'), file);
    const seen = new Set();
    for (const [, event] of text.matchAll(/^BEGIN:VEVENT\r\n([\s\S]*?)^END:VEVENT\r?$/gm)) {
      // Keep the app's all-day events without adding the static files' alarms.
      const body = event.split('BEGIN:VALARM')[0];
      const start = body.match(/^DTSTART;VALUE=DATE:(\d{8})\r?$/m)?.[1];
      const end = body.match(/^DTEND;VALUE=DATE:(\d{8})\r?$/m)?.[1];
      const stamp = body.match(/^DTSTAMP:(\d{8}T\d{6})Z?\r?$/m)?.[1];
      const title = body.match(/^SUMMARY:[^\r\n]+(?:\r\n[ \t][^\r\n]*)*/m)?.[0];
      const description = body.match(/^DESCRIPTION:[^\r\n]*(?:\r\n[ \t][^\r\n]*)*/m)?.[0];
      assert(start && title && stamp && (!end || end > start), `${file}: invalid public event`);
      const uid = createHash('sha256').update([source, start, title].join('|')).digest('hex').slice(0, 32);
      if (seen.has(uid)) continue;
      seen.add(uid);
      const year = start.slice(0, 4);
      const pair = data[year] ||= ['', ''];
      pair[icons] += ['BEGIN:VEVENT', `UID:${uid}@calendar-public`, `DTSTAMP:${stamp}Z`,
        `DTSTART;VALUE=DATE:${start}`, ...(end ? [`DTEND;VALUE=DATE:${end}`] : []), title,
        ...(description ? [description] : []), 'END:VEVENT', ''].join('\r\n');
    }
    assert(seen.size > 0, `No events in ${file}`);
  }
  for (const [year, pair] of Object.entries(data)) {
    assert(pair.every(Boolean), `Missing icon variant: ${file} ${year}`);
  }
}
// Future holiday schedules may not yet have been announced. Do not invent them.
for (const year of Object.keys(index.lunar)) {
  for (const source of ['solar', 'festivals', 'yiji']) assert(index[source][year], `${source} ${year} missing`);
  index.holidays[year] ||= ['', ''];
}
const dir = '.wrangler/calendar-public';
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(`${dir}/index.mjs`, `import { handleVisitorCalendar } from '../../src/worker.js';
export { VisitorCalendar } from '../../src/worker.js';
const publicEvents = ${JSON.stringify(index)};
export default { fetch(request, env) { return handleVisitorCalendar(request, env, publicEvents); } };
`);
console.log('Public calendar years:', Object.keys(index.lunar).join(', '));
