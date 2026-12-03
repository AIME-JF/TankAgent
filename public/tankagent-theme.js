(() => {
  const key = "tankagent.theme";
  const root = document.documentElement;
  const themeColor = document.querySelector('meta[name="theme-color"]');

  function applyTheme(theme) {
    root.dataset.theme = theme;
    themeColor?.setAttribute("content", theme === "dark" ? "#0b1020" : "#fdfdfe");
  }

  let theme = "light";
  try {
    if (localStorage.getItem(key) === "dark") theme = "dark";
  } catch { /* Keep the current page usable when storage is blocked. */ }
  applyTheme(theme);

  document.addEventListener("DOMContentLoaded", () => {
    const button = document.getElementById("theme-toggle");
    if (!button) return;
    const updateButton = () => {
      button.setAttribute("aria-checked", String(theme === "dark"));
      button.title = theme === "dark" ? "切换为浅色主题" : "切换为深色主题";
    };
    updateButton();
    button.hidden = false;
    button.addEventListener("click", () => {
      theme = theme === "dark" ? "light" : "dark";
      applyTheme(theme);
      updateButton();
      try { localStorage.setItem(key, theme); } catch { /* The current page keeps the selected theme. */ }
    });
  }, { once: true });
})();
