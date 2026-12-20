(() => {
  // Replace the boot indicator if the dashboard module fails to start (CB28).
  setTimeout(() => {
    const fallback = document.querySelector('.boot-fallback .boot-card');
    if (!fallback) return;
    fallback.setAttribute('role', 'alert');
    fallback.replaceChildren();
    const mark = document.createElement('img');
    mark.src = '/assets/croncoil-mark.svg';
    mark.width = 42;
    mark.height = 42;
    mark.alt = '';
    const title = document.createElement('strong');
    title.textContent = 'CronCoil could not open';
    const detail = document.createElement('span');
    detail.textContent = 'The dashboard did not finish loading. Check your connection to this Worker, then reload.';
    const reload = document.createElement('button');
    reload.type = 'button';
    reload.className = 'button primary';
    reload.textContent = 'Reload dashboard';
    reload.addEventListener('click', () => location.reload());
    fallback.append(mark, title, detail, reload);
  }, 8000);
})();
