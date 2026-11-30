// Light / dark theme, chosen with the toggle on the main page and remembered on this device.
// Loaded in <head> on every page so the saved theme applies before the page shows (no white flash).
(function () {
    var KEY = 'rbd-theme';
    function saved() {
        try { return localStorage.getItem(KEY); } catch (e) { return null; }
    }
    function apply(theme) {
        if (theme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
        else document.documentElement.removeAttribute('data-theme');
    }
    apply(saved());

    window.RBDTheme = {
        current: function () { return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'; },
        set: function (theme) {
            apply(theme);
            try { localStorage.setItem(KEY, theme); } catch (e) { /* private mode: applies for this page only */ }
        },
        toggle: function () {
            this.set(this.current() === 'dark' ? 'light' : 'dark');
            return this.current();
        }
    };
})();
