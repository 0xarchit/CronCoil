import { cloudflareDeployUrl, dotenv, generateSecrets, normalizeRepository } from './setup.mjs';

const generate = document.querySelector('#generate');
const fields = document.querySelector('#secret-fields');
const owner = document.querySelector('#owner');
const encryption = document.querySelector('#encryption');
const toggle = document.querySelector('#toggle-secrets');
const status = document.querySelector('#secret-status');
const source = document.querySelector('#source');
const repository = document.querySelector('#repo');
const sourceHint = document.querySelector('#source-hint');
const deploy = document.querySelector('#cloudflare');
const sourceLink = document.querySelector('#source-link');
const publishedRepository = normalizeRepository(document.body.dataset.repository ?? '');
let secrets;

function showValues(show) {
  owner.type = encryption.type = show ? 'text' : 'password';
  toggle.setAttribute('aria-pressed', String(show));
  toggle.textContent = show ? 'Hide values' : 'Show values';
}

function updateDeployment() {
  const url = cloudflareDeployUrl(publishedRepository ?? repository.value);
  if (url) {
    deploy.href = url;
    deploy.removeAttribute('aria-disabled');
  } else {
    deploy.removeAttribute('href');
    deploy.setAttribute('aria-disabled', 'true');
  }
  const invalid = !publishedRepository && repository.value.trim() && !url;
  repository.setAttribute('aria-invalid', String(Boolean(invalid)));
  sourceHint.textContent = invalid ? 'Enter a GitHub repository URL such as https://github.com/owner/croncoil.'
    : 'Use the URL of a published CronCoil repository.';
}

if (publishedRepository) {
  source.hidden = true;
  sourceLink.href = publishedRepository;
  sourceLink.hidden = false;
}
repository.addEventListener('input', updateDeployment);
updateDeployment();

generate.disabled = typeof globalThis.crypto?.getRandomValues !== 'function';
if (generate.disabled) status.textContent = 'Secret generation is unavailable in this browser.';
generate.addEventListener('click', () => {
  if (secrets) return;
  try {
    secrets = generateSecrets();
    owner.value = secrets.CRONCOIL_OWNER_TOKEN;
    encryption.value = secrets.CRONCOIL_ENCRYPTION_KEY;
    fields.hidden = false;
    generate.hidden = true;
    status.textContent = 'Generated. Save both values somewhere private before leaving this page.';
    fields.querySelector('button').focus();
  } catch {
    status.textContent = 'Could not generate secrets. Try again in a browser with Web Crypto support.';
  }
});

toggle.addEventListener('click', () => showValues(owner.type === 'password'));
fields.addEventListener('click', async event => {
  const button = event.target.closest('[data-copy]');
  if (!button || !secrets) return;
  const input = button.dataset.copy === 'owner' ? owner : encryption;
  const label = input === owner ? 'Owner token' : 'Encryption key';
  try {
    await navigator.clipboard.writeText(input.value);
    button.textContent = 'Copied';
    button.setAttribute('aria-label', 'Copied ' + label.toLowerCase());
    status.textContent = label + ' copied.';
  } catch {
    button.textContent = 'Copy';
    button.setAttribute('aria-label', 'Copy ' + label.toLowerCase());
    showValues(true);
    input.focus();
    input.select();
    status.textContent = label + ' selected. Use your browser’s Copy command.';
  }
});

document.querySelector('#download').addEventListener('click', () => {
  if (!secrets) return;
  const url = URL.createObjectURL(new Blob([dotenv(secrets)], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'croncoil.env';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  status.textContent = 'Downloaded croncoil.env. Store it privately and keep it out of version control.';
});
