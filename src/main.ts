import './styles/tokens.css';
import './styles/app.css';
import { NearWaveApp } from './ui/app';

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
      // SW registration may be skipped on unsupported origins
    });
  });
}

const root = document.getElementById('app');
if (root) {
  new NearWaveApp(root);
}
