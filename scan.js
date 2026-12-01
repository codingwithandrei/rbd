// One scanner for everything: point the camera at any RBD code and its page opens inside the app.
// Roll labels (and offcut labels) open the roll page; master roll QRs go through the home page, which
// sends them to receiving, slitting or roll selection depending on where the master is.

// The app's own addresses (the live site, or wherever this copy runs)
const APP_HOSTS = ['rbd-weld.vercel.app', window.location.host];

let opening = false;

document.addEventListener('DOMContentLoaded', async () => {
    if (!await Auth.requireAuth()) return;
    try {
        await DB.init();
    } catch (error) {
        console.error('Database init failed:', error);
    }
    startScan();
});

function setStatus(text, kind) {
    const status = document.getElementById('scanStatus');
    status.className = `scanner-status${kind ? ' ' + kind : ''}`;
    status.textContent = text;
}

async function startScan() {
    setStatus('Point the camera at a roll label or a master roll QR');
    try {
        await QRScanner.start('scanBox', handleCode);
    } catch (error) {
        setStatus(QRScanner.errorMessage(error), 'bad');
    }
}

// Where a scanned or typed code should go: { page, what } or null when it isn't one of ours
async function routeFor(text) {
    const value = String(text || '').trim();
    if (!value) return null;

    // A link: only follow our own app's links, and keep them inside the app
    let url = null;
    try {
        url = new URL(value);
    } catch (e) {
        // Not a link
    }
    if (url) {
        if (!APP_HOSTS.includes(url.host)) return null;
        const label = url.searchParams.get('label');
        if (label) {
            const code = label.toUpperCase();
            return { page: `roll.html?label=${encodeURIComponent(code)}`, what: `roll label ${code.split('-').slice(0, 2).join('-')}` };
        }
        const qr = url.searchParams.get('qr');
        const lot = url.searchParams.get('lot');
        const stock = url.searchParams.get('stock');
        if (qr || (lot && stock)) {
            const params = new URLSearchParams();
            if (qr) params.set('qr', qr);
            if (lot) params.set('lot', lot);
            if (stock) params.set('stock', stock);
            return { page: `index.html?${params.toString()}`, what: `master roll ${qr || `${lot}-${stock}`}` };
        }
        return null;
    }

    // Typed or plain text: a roll label number (B-0012, or just 12)
    const parsed = DB.rollLabels.parse(value);
    if (parsed && parsed.code) return { page: `roll.html?label=${encodeURIComponent(parsed.code)}`, what: 'roll label' };
    if (parsed && parsed.shortNo) {
        const label = await DB.rollLabels.getByShortNo(parsed.shortNo);
        if (label) return { page: `roll.html?label=${encodeURIComponent(label.code)}`, what: `roll label ${parsed.shortNo}` };
        return { missing: `Roll label ${parsed.shortNo} doesn't exist yet.` };
    }

    // A master roll's LOT-STOCK
    const master = await DB.qrCodes.getByValue(value);
    if (master) return { page: `index.html?qr=${encodeURIComponent(value)}`, what: `master roll ${value}` };
    return null;
}

async function handleCode(text) {
    if (opening) return;
    let route;
    try {
        route = await routeFor(text);
    } catch (error) {
        console.error('Could not look up the code:', error);
        QRScanner.feedback(false);
        setStatus('Could not look that up. Check your signal and try again.', 'bad');
        return;
    }
    if (!route || route.missing) {
        QRScanner.feedback(false);
        setStatus(route ? route.missing : "That isn't an RBD roll label or master roll QR.", 'bad');
        return;
    }
    opening = true;
    QRScanner.feedback(true);
    setStatus(`✓ Opening ${route.what}…`, 'ok');
    await QRScanner.stop();
    navigateTo(route.page);
}

async function submitManualCode() {
    const input = document.getElementById('manualCode');
    const value = input.value.trim();
    if (!value) return;
    await handleCode(value);
}

// Turn the camera off when leaving the page
window.addEventListener('pagehide', () => { QRScanner.stop(); });
