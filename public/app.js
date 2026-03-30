const root = document.documentElement;
const toggle = document.querySelector("[data-theme-toggle]");
const storedTheme = localStorage.getItem("xta-theme");

if (storedTheme === "night") {
  root.dataset.theme = "night";
}

if (toggle) {
  toggle.addEventListener("click", () => {
    const nextTheme = root.dataset.theme === "night" ? "day" : "night";
    root.dataset.theme = nextTheme;
    localStorage.setItem("xta-theme", nextTheme);
  });
}
