import { normalizeRepository } from './setup.mjs';

const sourceLink = document.querySelector('#source-link');
const repository = normalizeRepository(document.body.dataset.repository ?? '');
if (repository) {
  sourceLink.href = repository;
  sourceLink.hidden = false;
}

const command = document.querySelector('#deploy-command');
const copy = document.querySelector('#copy-command');
const status = document.querySelector('#command-status');

copy.hidden = false;
copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(command.textContent);
    status.textContent = 'Command copied.';
  } catch {
    const range = document.createRange();
    range.selectNodeContents(command);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    status.textContent = 'Command selected. Use your browser’s Copy command.';
  }
});
