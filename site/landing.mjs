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
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
      status.textContent = 'Command selected. Use your browser’s Copy command.';
    } else status.textContent = 'Select the command and copy it manually.';
  }
});
