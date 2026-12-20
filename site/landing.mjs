function wireCopy(button, command, status) {
  if (!button || !command || !status) return;
  let reset;
  button.hidden = false;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(command.textContent);
      status.textContent = 'Command copied.';
      button.classList.add('is-copied');
      clearTimeout(reset);
      reset = setTimeout(() => button.classList.remove('is-copied'), 1800);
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
}

wireCopy(
  document.querySelector('#copy-command'),
  document.querySelector('#deploy-command'),
  document.querySelector('#command-status'),
);
wireCopy(
  document.querySelector('#quickstart-copy'),
  document.querySelector('#quickstart-command'),
  document.querySelector('#quickstart-status'),
);
wireCopy(
  document.querySelector('#copy-update'),
  document.querySelector('#update-command'),
  document.querySelector('#update-status'),
);

// Long-press menus and native drags stay off the page, except on command blocks.
const commandArea = 'pre, .install-command, .popup-command, .terminal-preview';
document.addEventListener('contextmenu', event => {
  if (event.target.closest(commandArea)) return;
  event.preventDefault();
});
document.addEventListener('dragstart', event => {
  if (event.target.closest(commandArea)) return;
  event.preventDefault();
});
