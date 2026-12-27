import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { initSentry } from './config/sentry';
import { assertContractsLinked } from './config/contractsLink';
import {
  installChunkErrorAutoReload,
  clearChunkReloadGuard,
} from './utils/lazyWithRetry';
// Canonical design-token layer (P0.2) — declared FIRST so every stylesheet +
// primitive can read `var(--teal)` etc. This is the single source (generated
// from src/styles/tokens.ts). index.css consumes it at the app root.
import './styles/tokens.css';
import './index.css';

// Fail fast if the shared-contracts workspace link is broken (no logging, no UI).
assertContractsLinked();

// Initialize Sentry for error reporting and performance monitoring
initSentry();

// Self-heal stale code-split chunks after a redeploy:
// install a global ChunkLoadError net, and clear the one-time reload guard now
// that the app bundle loaded successfully (so a future redeploy can self-heal again).
installChunkErrorAutoReload();
clearChunkReloadGuard();

const root = ReactDOM.createRoot(
  document.getElementById('root') as HTMLElement
);

root.render(
  <App />
);
