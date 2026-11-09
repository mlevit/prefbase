// Run by sync.test.ts as a child process. It is a CommonJS app that reads its settings synchronously, the way a job
// that launchd starts and restarts does: read at start-up, refresh from a timer, read again without waiting.
const { createPrefbase } = require("prefbase");

const [url, token, cacheDir] = process.argv.slice(2);
const segment = createPrefbase({ url, token, project: "demo", cacheDir, timeoutMs: 500 }).user("owner").segment("settings");

const summary = (state) => (state === null ? null : { theme: state.values.theme, stale: state.stale });

const atStart = segment.getSync();
const before = summary(atStart);

segment.refresh().then((fresh) => {
  console.log(JSON.stringify({ before, refreshed: fresh !== null, after: summary(segment.getSync()) }));
});
