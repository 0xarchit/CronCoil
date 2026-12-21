import { mount } from 'svelte';
import App from './App.svelte';
import './style.css';

const target = document.getElementById('app');
if (target) {
  const fallback = target.innerHTML;
  const { csrf: initialCsrf, release } = target.dataset;
  try {
    mount(App, { target, props: { initialCsrf, release } });
    // Only remove the server-rendered boot fallback once the dashboard mounted.
    target.querySelector('.boot-fallback')?.remove();
    delete target.dataset.csrf;
  } catch (error) {
    // Keep the fallback script's retry UI available instead of leaving a blank page (L25).
    target.innerHTML = fallback;
    console.error('CronCoil failed to start', error);
  }
}
