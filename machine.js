// One machine: its status from the Asset List, its recent Repair log rows, and (for operators and admins)
// a form to report a problem, add an update, or mark it fixed. Changes go to the sheet through MachineSheet.update.

let machineNo = null;
let machine = null;
let canEdit = false;
let choice = null;

const STATUS_TEXT = { operational: 'Operational', maintenance: 'Maintenance', down: 'Down', '': 'Unknown' };

document.addEventListener('DOMContentLoaded', async () => {
    if (!await Auth.requireAuth()) return;
    machineNo = (new URLSearchParams(window.location.search).get('id') || '').trim();
    if (!machineNo) {
        showMessage('error', 'No machine picked. Open a machine from the Machine Map.');
        return;
    }
    const role = await Auth.getUserRole();
    canEdit = role === 'operator' || role === 'admin';
    await loadMachine();
});

async function loadMachine() {
    try {
        const all = await MachineSheet.machines();
        machine = all[machineNo] || null;
    } catch (error) {
        console.error('Could not read the Asset List:', error);
        showMessage('error', 'Could not read the machine list from the sheet. Check your signal and refresh.');
        return;
    }
    if (!machine) {
        document.getElementById('machineSubtitle').textContent = `Machine #${machineNo}`;
        showMessage('error', `Machine #${machineNo} is not on the Asset List.`);
        return;
    }
    render();
    loadHistory();
}

function kindOf(info) {
    return MachineSheet.statusKind(info && info.status);
}

function render() {
    const kind = kindOf(machine);
    document.title = `${machine.name || 'Machine'} - RBD App`;
    document.getElementById('machineTitle').textContent = machine.name || `Machine #${machineNo}`;
    document.getElementById('machineSubtitle').textContent = `Machine #${machineNo}`;

    const pill = document.getElementById('machineStatus');
    pill.textContent = STATUS_TEXT[kind];
    pill.className = `status-pill status-${kind || 'unknown'}`;

    // What's known about the current status
    const items = [];
    if (kind === 'down' || kind === 'maintenance') {
        items.push([kind === 'down' ? 'Down since' : 'In maintenance since', machine.since || 'Not recorded']);
        items.push([kind === 'down' ? 'Reason' : 'Work', machine.reason || 'Not recorded']);
        items.push(['Expected back', machine.expectedBack || 'Not set']);
    } else {
        items.push(['Last maintenance', machine.lastPerformed || 'Not recorded']);
        if (machine.nextDue) items.push(['Next due', machine.nextDue]);
    }
    if (machine.lastUpdate) items.push(['Last update', machine.lastUpdate]);
    const grid = document.createElement('div');
    grid.className = 'roll-info-grid';
    items.forEach(([k, v]) => {
        const item = document.createElement('div');
        item.className = 'roll-info-item';
        const key = document.createElement('span');
        key.className = 'k';
        key.textContent = k;
        const value = document.createElement('span');
        value.className = 'v';
        value.textContent = v;
        item.append(key, value);
        grid.appendChild(item);
    });
    const info = document.getElementById('machineInfo');
    info.innerHTML = '';
    info.appendChild(grid);

    const stale = MachineSheet.staleHours(machine);
    const warning = document.getElementById('staleWarning');
    warning.style.display = stale ? 'block' : 'none';
    warning.textContent = stale ? `${MachineSheet.staleText(stale)}. Add an update below, or mark it fixed if it's running again.` : '';

    document.getElementById('updateForm').style.display = canEdit ? 'block' : 'none';
    document.getElementById('readOnlyNote').style.display = canEdit ? 'none' : 'block';
    if (canEdit) renderChoices(kind);
}

// The choices depend on where the machine is now
function choicesFor(kind) {
    if (kind === 'maintenance') {
        return { title: 'Update this job', options: [
            ['operational', 'Fixed: back to Operational'],
            ['maintenance', 'Still in maintenance (add an update)'],
            ['down', 'Down']
        ] };
    }
    if (kind === 'down') {
        return { title: 'Update this job', options: [
            ['operational', 'Fixed: back to Operational'],
            ['down', 'Still down (add an update)'],
            ['maintenance', 'In maintenance']
        ] };
    }
    return { title: 'Report a problem', options: [
        ['down', 'Down: not running'],
        ['maintenance', 'Maintenance: being worked on']
    ] };
}

function renderChoices(kind) {
    const { title, options } = choicesFor(kind);
    document.getElementById('formTitle').textContent = title;
    const group = document.getElementById('choiceGroup');
    group.innerHTML = '';
    options.forEach(([value, label]) => {
        const option = document.createElement('label');
        option.className = 'choice';
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'newStatus';
        input.value = value;
        input.addEventListener('change', () => pickChoice(value));
        const dot = document.createElement('span');
        dot.className = `dot dot-${value}`;
        const text = document.createElement('span');
        text.textContent = label;
        option.append(input, dot, text);
        group.appendChild(option);
    });
    choice = null;
    document.getElementById('formFields').style.display = 'none';
}

function show(id, visible) {
    document.getElementById(id).style.display = visible ? 'block' : 'none';
}

function pickChoice(value) {
    choice = value;
    const current = kindOf(machine);
    const out = current === 'down' || current === 'maintenance';
    document.querySelectorAll('#choiceGroup .choice').forEach(el => {
        el.classList.toggle('selected', el.querySelector('input').value === value);
    });

    const still = value === current && out;
    const fixed = value === 'operational';
    const reasonInput = document.getElementById('reason');

    // Reason: required for a new problem, optional (prefilled) for an update, hidden when fixed
    show('reasonGroup', !fixed);
    document.getElementById('reasonLabel').textContent = still
        ? 'Reason (change it if it has changed)'
        : value === 'down' ? 'Why is it down? *' : 'What maintenance is being done? *';
    reasonInput.placeholder = value === 'down' ? 'e.g. blade guard sensor fault' : 'e.g. replacing the sealing bar';
    reasonInput.value = still ? (machine.reason || '') : '';

    document.getElementById('noteLabel').textContent = fixed ? 'What was done? *' : still ? 'Update *' : 'Note';
    document.getElementById('note').placeholder = fixed ? 'e.g. replaced the drive belt and tested' : still ? 'e.g. waiting on the part, due Thursday' : 'Anything else to know';

    show('expectedGroup', !fixed);
    if (!still) document.getElementById('expectedBack').value = '';

    // Parts and cost belong to a job that's already open
    show('partsGroup', out);
    show('costGroup', out);

    document.getElementById('formError').innerHTML = '';
    show('formFields', true);
}

function previewPhoto() {
    const file = document.getElementById('photo').files[0];
    const preview = document.getElementById('photoPreview');
    if (!file) {
        preview.style.display = 'none';
        return;
    }
    preview.src = URL.createObjectURL(file);
    preview.style.display = 'block';
}

// Shrink the photo before sending (phone photos are several MB): longest side 1600 px, JPEG
function resizePhoto(file) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => {
            const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(img.width * scale);
            canvas.height = Math.round(img.height * scale);
            canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
            URL.revokeObjectURL(url);
            resolve(canvas.toDataURL('image/jpeg', 0.82).split(',')[1]);
        };
        img.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error('Could not read that photo. Try another one.'));
        };
        img.src = url;
    });
}

function formError(text) {
    const box = document.getElementById('formError');
    box.innerHTML = '';
    const div = document.createElement('div');
    div.className = 'error-message';
    div.textContent = text;
    box.appendChild(div);
}

async function submitUpdate(event) {
    event.preventDefault();
    if (!choice) return;
    // render() below resets the choices, so keep this one
    const picked = choice;
    const current = kindOf(machine);
    const still = picked === current;
    const fixed = picked === 'operational';
    const reason = document.getElementById('reason').value.trim();
    const note = document.getElementById('note').value.trim();

    if (!fixed && !still && !reason) return formError(picked === 'down' ? 'Say why the machine is down.' : 'Say what maintenance is being done.');
    if ((fixed || still) && !note) return formError(fixed ? 'Say what was done.' : 'Add an update.');

    const change = {
        machineNo,
        status: picked,
        reason: fixed ? '' : reason,
        note,
        expectedBack: fixed ? '' : document.getElementById('expectedBack').value,
        parts: document.getElementById('parts').value.trim(),
        cost: document.getElementById('cost').value
    };

    const saveBtn = document.getElementById('saveBtn');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';
    try {
        const file = document.getElementById('photo').files[0];
        if (file) {
            saveBtn.textContent = 'Uploading photo…';
            change.photo = { data: await resizePhoto(file), type: 'image/jpeg' };
            saveBtn.textContent = 'Saving…';
        }
        const updated = await MachineSheet.update(change);
        machine = { ...machine, ...updated,
            lastUpdateDate: new Date(),
            sinceDate: picked !== current ? (fixed ? null : new Date()) : machine.sinceDate };
        document.getElementById('updateForm').reset();
        document.getElementById('photoPreview').style.display = 'none';
        render();
        showMessage('success', fixed
            ? 'Saved. The machine is back to Operational and its repair log entry is closed.'
            : still ? 'Update saved to the repair log.'
            : `Saved. The machine is marked ${STATUS_TEXT[picked]} and a repair log entry is open.`);
        window.scrollTo(0, 0);
        // The sheet takes a moment to show the new row to readers
        setTimeout(loadHistory, 2000);
    } catch (error) {
        console.error('Machine update failed:', error);
        formError(error.message);
    } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save';
    }
}

function showMessage(type, text) {
    const box = document.getElementById('pageMessage');
    box.innerHTML = '';
    if (!text) return;
    const div = document.createElement('div');
    div.className = type === 'error' ? 'error-message' : 'success-message';
    div.textContent = text;
    box.appendChild(div);
}

async function loadHistory() {
    const box = document.getElementById('history');
    let entries;
    try {
        entries = await MachineSheet.repairLog(machineNo, machine && machine.name);
    } catch (error) {
        console.error('Could not read the Repair log:', error);
        box.innerHTML = '<p class="field-hint">Could not read the repair log.</p>';
        return;
    }
    box.innerHTML = '';
    if (!entries.length) {
        box.innerHTML = '<p class="field-hint">Nothing logged for this machine yet.</p>';
        return;
    }
    entries.slice(0, 6).forEach(entry => {
        const item = document.createElement('div');
        item.className = 'history-item';

        const when = document.createElement('div');
        when.className = 'when';
        if (entry.resolved) {
            when.textContent = `${entry.found} → ${entry.resolved}${entry.days ? ` · ${entry.days} ${entry.days === '1' ? 'day' : 'days'}` : ''}`;
        } else {
            when.textContent = `${entry.found} · `;
            const open = document.createElement('span');
            open.className = 'open-tag';
            open.textContent = 'open';
            when.appendChild(open);
        }
        item.appendChild(when);

        const issue = document.createElement('div');
        issue.className = 'issue';
        issue.textContent = entry.issue || 'No issue written';
        item.appendChild(issue);

        const lines = [];
        if (entry.resolution) lines.push(entry.resolution);
        if (entry.parts) lines.push(`Parts: ${entry.parts.replace(/\n/g, ', ')}`);
        if (entry.cost) lines.push(`Repair cost: ${entry.cost}`);
        if (entry.by) lines.push(`By: ${entry.by}`);
        if (lines.length) {
            const notes = document.createElement('div');
            notes.className = 'notes';
            notes.textContent = lines.join('\n');
            item.appendChild(notes);
        }

        // Photo links: only Google Drive links from the sheet
        const links = String(entry.photos || '').split(/\s+/).filter(url => /^https:\/\/drive\.google\.com\//.test(url));
        if (links.length) {
            const photos = document.createElement('div');
            photos.style.marginTop = '6px';
            links.forEach((url, i) => {
                const a = document.createElement('a');
                a.href = url;
                a.target = '_blank';
                a.rel = 'noopener';
                a.textContent = links.length === 1 ? 'Photo' : `Photo ${i + 1}`;
                photos.appendChild(a);
            });
            item.appendChild(photos);
        }
        box.appendChild(item);
    });
}
