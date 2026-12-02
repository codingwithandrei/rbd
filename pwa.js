// Installable app (PWA) support, loaded on every page.
// - Registers the service worker (sw.js), which only adds a "No connection" page; it caches nothing else.
// - Keeps the phone's status bar color in step with light / dark mode.
// - Shows the "Install app" button (if the page has one, id="installAppButton") when Chrome offers install.
//   iPhones and iPads never offer it, so there the button shows the Add to Home Screen steps (id="installSteps").
(function () {
    if ('serviceWorker' in navigator && window.location.protocol !== 'file:') {
        window.addEventListener('load', function () {
            navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function (err) {
                console.warn('Service worker not registered:', err);
            });
        });
    }

    // Status bar color: brand blue in light mode, the dark background in dark mode
    function syncThemeColor() {
        var meta = document.querySelector('meta[name="theme-color"]');
        if (!meta) return;
        var dark = document.documentElement.getAttribute('data-theme') === 'dark';
        meta.setAttribute('content', dark ? '#121722' : '#2563eb');
    }
    syncThemeColor();
    if (window.MutationObserver) {
        new MutationObserver(syncThemeColor).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }

    // Install button
    var installPrompt = null;
    function isInstalled() {
        return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
    }
    function button() { return document.getElementById('installAppButton'); }
    function showButton(show) {
        var b = button();
        if (b) b.style.display = show ? 'block' : 'none';
    }

    window.addEventListener('beforeinstallprompt', function (e) {
        e.preventDefault(); // keep Chrome's own banner quiet; the button offers it instead
        installPrompt = e;
        if (!isInstalled()) {
            if (button()) showButton(true);
            else document.addEventListener('DOMContentLoaded', function () { showButton(true); });
        }
    });
    window.addEventListener('appinstalled', function () {
        installPrompt = null;
        showButton(false);
    });

    // iPads say they are Macs; a touch screen gives them away
    function isIOS() {
        var ua = navigator.userAgent;
        return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    }
    if (isIOS() && !isInstalled()) {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { showButton(true); });
        else showButton(true);
    }

    window.RBDInstallApp = function () {
        var steps = document.getElementById('installSteps');
        if (!installPrompt && isIOS() && steps) {
            steps.style.display = steps.style.display === 'none' ? 'block' : 'none';
            return;
        }
        if (!installPrompt) { showButton(false); return; }
        installPrompt.prompt();
        installPrompt.userChoice.then(function () {
            installPrompt = null;
            showButton(false);
        });
    };
})();
