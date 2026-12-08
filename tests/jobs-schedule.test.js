const test = require('node:test');
const assert = require('node:assert/strict');
const { schedule, menuHTML, scoped, filtersFor } = require('../public/js/views/jobs.js');

test('launchd schedules read as plain English', () => {
  assert.equal(schedule({ calendar: { Hour: 3, Minute: 0 } }), 'Daily at 03:00');
  assert.equal(schedule({ calendar: { Weekday: 1, Hour: 9, Minute: 30 } }), 'Every Monday at 09:30');
  assert.equal(schedule({ calendar: { Minute: 15 } }), 'Hourly at :15');
  assert.equal(schedule({ calendar: { Hour: 3 } }), 'Every minute 03:00\u201303:59');
  assert.equal(schedule({ calendar: {} }), 'Every minute');
  assert.equal(schedule({ calendar: { Day: 1, Weekday: 1, Hour: 8, Minute: 0 } }), 'On day 1 or any Monday of the month at 08:00');
  assert.equal(schedule({ calendar: { Weekday: 1, Month: 6, Hour: 8, Minute: 0 } }), 'Every Monday in month 6 at 08:00');
  assert.equal(schedule({ calendar: { Day: 1, Weekday: 1, Month: 6, Hour: 8, Minute: 0 } }), 'On day 1 or any Monday in month 6 at 08:00');
  assert.equal(schedule({ calendar: { Weekday: 0 } }), 'Every Sunday every minute');
  assert.equal(schedule({ calendar: { Day: 1, Hour: 0, Minute: 5 } }), 'Day 1 of every month at 00:05');
  assert.equal(schedule({ interval: 900 }), 'Every 15 minutes');
  assert.equal(schedule({ interval: 3600 }), 'Every hour');
  assert.equal(schedule({ interval: 45 }), 'Every 45 seconds');
  assert.equal(schedule({ runAtLoad: true, keepAlive: true }), 'Always running · At login');
  assert.equal(schedule({ runAtLoad: true }, 'daemon'), 'At boot');
  assert.equal(schedule({}), 'On demand');
});

test('cron lines read as plain English', () => {
  assert.equal(schedule({ cron: '@daily' }), 'Daily');
  assert.equal(schedule({ cron: '*/7 * * * *' }), 'Hourly at minutes 0, 7, 14, 21, 28, 35, 42, 49, 56');
  assert.equal(schedule({ cron: '*/5 * * * *' }), 'Every 5 minutes');
  assert.equal(schedule({ cron: '30 9 * * 1-5' }), 'Weekdays at 09:30');
  assert.equal(schedule({ cron: '0 18 * * 5' }), 'Every Friday at 18:00');
  assert.equal(schedule({ cron: '0 0 1,15 * *' }), 'cron 0 0 1,15 * *');
});

const { toSchedule, fromSchedule } = require('../public/js/views/jobs.js');

test('form presets map to plist keys and cron expressions', () => {
  const cases = [
    [{ kind: 'minutes', n: '15' }, { StartInterval: 900 }, '*/15 * * * *'],
    [{ kind: 'hourly', minute: '5' }, { StartCalendarInterval: { Minute: 5 } }, '5 * * * *'],
    [{ kind: 'daily', time: '03:30' }, { StartCalendarInterval: { Hour: 3, Minute: 30 } }, '30 3 * * *'],
    [{ kind: 'weekly', weekday: '1', time: '09:00' }, { StartCalendarInterval: { Weekday: 1, Hour: 9, Minute: 0 } }, '0 9 * * 1'],
    [{ kind: 'login' }, { RunAtLoad: true }, null],
    [{ kind: 'boot' }, null, '@reboot'],
    [{ kind: 'cron', expr: ' 0 4 * * 1-5 ' }, null, '0 4 * * 1-5'],
  ];
  for (const [p, plist, cron] of cases) {
    assert.deepEqual(toSchedule(p, 'launchd'), plist, p.kind);
    assert.equal(toSchedule(p, 'cron'), cron, p.kind);
  }
});

test('a row prefills the form, round-tripping through toSchedule', () => {
  assert.deepEqual(fromSchedule({ kind: 'launchd', schedule: { interval: 900 } }), { kind: 'minutes', n: 15 });
  assert.deepEqual(fromSchedule({ kind: 'launchd', schedule: { calendar: { Weekday: 1, Hour: 9, Minute: 0 } } }), { kind: 'weekly', weekday: 1, time: '09:00' });
  assert.deepEqual(toSchedule(fromSchedule({ kind: 'launchd', schedule: { calendar: { Hour: 3, Minute: 5 } } }), 'launchd'), { StartCalendarInterval: { Hour: 3, Minute: 5 } });
  assert.deepEqual(fromSchedule({ kind: 'launchd', schedule: { runAtLoad: true } }), { kind: 'login' });
  assert.deepEqual(fromSchedule({ kind: 'cron', schedule: { cron: '@daily' } }), { kind: 'cron', expr: '@daily' });
  assert.equal(fromSchedule({ kind: 'launchd', schedule: { interval: 45 } }).kind, 'keep');
  assert.equal(fromSchedule({ kind: 'launchd', schedule: { runAtLoad: true, keepAlive: true } }).kind, 'keep');
});

test('cron Every N only takes even steps', () => {
  assert.equal(toSchedule({ kind: 'minutes', n: '45' }, 'cron'), null);
  assert.equal(toSchedule({ kind: 'minutes', n: '120' }, 'cron'), '0 */2 * * *');
  assert.equal(toSchedule({ kind: 'minutes', n: '300' }, 'cron'), null);
  assert.deepEqual(toSchedule({ kind: 'minutes', n: '45' }, 'launchd'), { StartInterval: 2700 });
});

const { commandOf } = require('../public/js/views/jobs.js');
test('the command box edits only what DevDock wrote', () => {
  assert.deepEqual(commandOf({ kind: 'launchd', args: ['/bin/sh', '-c', 'echo "a b" | tee x'] }), { text: 'echo "a b" | tee x', editable: true });
  assert.deepEqual(commandOf({ kind: 'launchd', args: ['/usr/bin/rsync', '-a', '/my dir', "it's"] }), { text: "/usr/bin/rsync -a '/my dir' 'it'\\''s'", editable: false });
  assert.equal(commandOf({ kind: 'launchd', hasProgram: true, args: ['/bin/sh', '-c', 'x'] }).editable, false);
  assert.deepEqual(commandOf({ kind: 'cron', program: 'date +%F' }), { text: 'date +%F', editable: true });
});

const { presetsFor } = require('../public/js/views/jobs.js');
test('each scheduler offers its own presets', () => {
  assert.deepEqual(presetsFor('cron'), ['minutes', 'hourly', 'daily', 'weekly', 'boot', 'cron']);
  assert.deepEqual(presetsFor('launchd'), ['minutes', 'hourly', 'daily', 'weekly', 'login']);
  assert.equal(fromSchedule({ kind: 'launchd', schedule: { interval: 90000 } }).kind, 'keep');
});

const { formHTML } = require('../public/js/views/jobs.js');
test('the label pattern renders as a valid regex', () => {
  const html = formHTML(null, ['launchd', 'cron']);
  const pat = html.match(/pattern="([^"]+)"/)[1];
  assert.equal(pat, '[A-Za-z0-9._\\-]+');
  const re = new RegExp(`^(?:${pat})$`, 'v');
  assert.ok(re.test('com.me-x_1') && !re.test('a b') && !re.test('a/b'));
  assert.match(html, /<option value="cron">cron \(your crontab\)/);
});

test('job row menus: your jobs can change, system ones only copy and reveal', () => {
  const labels = h => [...h.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(m => m[1]).filter(l => l !== '⋯');
  const user = { id: 'u', kind: 'launchd', scope: 'user', label: 'com.me.x', loaded: true, path: '/Users/me/Library/LaunchAgents/com.me.x.plist', program: '/bin/sh', args: ['/bin/sh', '-c', 'echo hi'] };
  assert.deepEqual(labels(menuHTML(user, 0)), ['Edit', 'Disable', 'Run now', 'Show plist in Finder', 'Copy label', 'Copy command', 'Delete']);
  const sys = { id: 's', kind: 'launchd', scope: 'daemon', label: 'com.apple.y', path: '/System/Library/LaunchDaemons/com.apple.y.plist', program: '/usr/libexec/y', args: [] };
  assert.deepEqual(labels(menuHTML(sys, 1)), ['Show plist in Finder', 'Copy label', 'Copy command']);
  assert.match(menuHTML({ ...user, loaded: false }, 2), />Enable</);
});

test('jobs default to your own; the system toggle brings the rest back', () => {
  const all = [{ kind: 'launchd', scope: 'user' }, { kind: 'cron' }, { kind: 'launchd', scope: 'user', app: true }, { kind: 'launchd', scope: 'system-agent' }, { kind: 'launchd', scope: 'daemon' }];
  assert.equal(scoped(all, false).length, 2, 'Mine and Cron only: app jobs hide by default');
  assert.equal(scoped(all, true).length, 5);
  assert.deepEqual(filtersFor(false).map(f => f[1]), ['All', 'Mine', 'Cron']);
  assert.deepEqual(filtersFor(true).map(f => f[0]), ['all', 'user', 'app', 'system-agent', 'daemon', 'cron']);
});

test('an app job reads App and stays editable like a user job', () => {
  const app = { id: 'a', kind: 'launchd', scope: 'user', app: true, label: 'com.google.keystone', loaded: true, path: '/Users/me/Library/LaunchAgents/k.plist', program: '/x', args: [] };
  assert.match(menuHTML(app, 0), />Edit</);
});

test("a job id with a quote can't break out of its onclick", () => {
  const h = menuHTML({ id: "x'y", kind: 'cron', label: 'l', program: 'p' }, 0);
  assert.match(h, /onclick="DevDockViews\.jobs\.edit\(this\.dataset\.id\)" data-id="x&#39;y"/);
});

test('bulk leaves app jobs out unless only app jobs are picked', () => {
  const { bulk } = require('../public/js/views/jobs.js');
  const mine = { id: 'm', kind: 'launchd', scope: 'user', loaded: false }, app = { id: 'a', kind: 'launchd', scope: 'user', app: true, loaded: true };
  const labels = items => bulk(items.map(raw => ({ raw }))).map(a => a.label);
  assert.ok(!labels([mine, app]).includes('Disable'), 'the app job is not swept in');
  assert.ok(labels([app]).includes('Disable'));
});

test('an app job reads App in its chip and in the selection facts', () => {
  const { rowHTML, pick } = require('../public/js/views/jobs.js');
  const app = { id: 'g', kind: 'launchd', scope: 'user', app: true, label: 'com.google.x', program: '/x', schedule: {} };
  global.DevDock = { sourceData: { jobs: { jobs: [app] } } }; global.esc = String;
  try {
    assert.match(rowHTML(app, 0), /<span class="chip chip-mux">App<\/span>/);
    assert.equal(pick('g').facts.kind, 'App');
  } finally { delete global.DevDock; delete global.esc; }
});
