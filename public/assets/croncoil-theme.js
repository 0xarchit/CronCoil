(() => {
  let theme;
  try { theme = localStorage.getItem('croncoil-theme'); } catch { /* Storage can be unavailable. */ }
  if (theme !== 'dark' && theme !== 'light') {
    theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  document.documentElement.dataset.theme = theme;
})();
