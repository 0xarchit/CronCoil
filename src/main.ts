import { mount } from 'svelte';
import App from './App.svelte';
import './style.css';

const target = document.getElementById('app')!;
const initialCsrf = target.dataset.csrf;
delete target.dataset.csrf;
target.replaceChildren();
mount(App, { target, props: { initialCsrf } });
