import './styles/tokens.css';
import './styles/app.css';
import { logError, logInfo, logWarn } from './core/logger';
import { NearWaveApp } from './ui/app';

logInfo(
  'app',
  'NearWave initialized',
  JSON.stringify({
    origin: window.location.origin,
    isSecureContext: window.isSecureContext,
  })
);

window.addEventListener('error', (ev) => {
  logError('global', ev.message || 'Uncaught error', ev.error ?? ev);
});

window.addEventListener('unhandledrejection', (ev) => {
  logError('global', 'Unhandled promise rejection', ev.reason);
});

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('./sw.js', { scope: './' })
      .then((reg) => {
        logInfo('sw', `Service Worker registered (scope=${reg.scope})`);
      })
      .catch((err) => {
        logWarn('sw', 'Service Worker registration skipped/failed', err);
      });
  });
}

const root = document.getElementById('app');
if (root) {
  new NearWaveApp(root);
}
