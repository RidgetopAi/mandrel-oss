/**
 * Child fixture for callSummaryShutdown.contract.test.ts.
 *
 * Runs the REAL BackgroundServices.startAll(), records 3 calls, and on SIGTERM awaits the REAL
 * BackgroundServices.stopAll() (the call MandrelMcpServer.gracefulShutdown makes) before
 * printing an exit marker and exiting 0.
 */
import { BackgroundServices } from '../../services/backgroundServices.js';
import { recordCall } from '../../identity/callSummary.js';

const services = new BackgroundServices();
await services.startAll();

for (let i = 0; i < 3; i++) {
  recordCall({
    entry: 'http',
    credential: 'bearer',
    principal: 'resolved',
    identified: true,
    explicitProject: false,
    effect: 'read',
  } as never);
}

process.on('SIGTERM', () => {
  void services.stopAll().then(() => {
    console.log('CHILD_EXIT_MARKER');
    process.exit(0);
  });
});

// Keep the loop alive until signalled (every service timer is unref'd by design).
setInterval(() => undefined, 1 << 30);
console.log('CHILD_READY');
