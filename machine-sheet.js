// Reading the "[RBD] Equipment Maintenance" Google Sheet, shared by the Machine Map and the machine page.
// Reads go straight to the sheet (it is shared by link). Changes go through the sheet's own script
// (sheet-scripts/machine-status-tracker.gs), deployed as a web app at UPDATE_URL.
const MachineSheet = {
    SHEET_ID: '1EB0YOVXuM26vHOcMiU4pZQzsPChS71WEl-pCQXfdCdI',
    ASSET_TAB: 'Asset List',
    LOG_TAB: 'Repair log',
    UPDATE_URL: 'https://script.google.com/macros/s/AKfycbwi8IdPLRMvNwYU6vnCRJcLjzznYPvXf-arw3gp5PynJOixTkrjznUra9WoESj4FJhwVw/exec',
    // A machine that's down or in maintenance with no update for this long gets flagged on the map
    STALE_HOURS: 24,

    // Asset List columns, found by heading. First match wins, so "Status since" is claimed before plain "Status".
    ASSET_COLUMNS: {
        since: /status since|down since|since/,
        lastUpdate: /last update/,
        expectedBack: /expected|estimated|back up|eta/,
        reason: /reason|why/,
        status: /status/,
        lastPerformed: /last performed|last maintenance|last pm/,
        nextDue: /next due/,
        name: /equipment name/
    },

    // Repair log columns
    LOG_COLUMNS: {
        found: /discovery date/,
        itemId: /item id/,
        itemName: /item name/,
        issue: /^issue/,
        resolution: /resolution/,
        resolved: /resolved date/,
        days: /downtime \(days\)/,
        cost: /repair cost/,
        parts: /parts used/,
        photos: /photos/,
        by: /updated by/
    },

    async fetchTab(tab) {
        const url = `https://docs.google.com/spreadsheets/d/${this.SHEET_ID}/gviz/tq?tqx=out:json&sheet=${encodeURIComponent(tab)}&_=${Date.now()}`;
        const text = await (await fetch(url)).text();
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (start === -1 || end === -1) throw new Error('Unexpected Google Sheets response.');
        const payload = JSON.parse(text.slice(start, end + 1));
        return { cols: payload?.table?.cols || [], rows: payload?.table?.rows || [] };
    },

    // Which column index holds each field
    columnIndex(cols, patterns) {
        const index = {};
        Object.entries(patterns).forEach(([field, pattern]) => {
            const i = cols.findIndex((col, n) => pattern.test(String(col.label || '').toLowerCase().trim())
                && !Object.values(index).includes(n));
            if (i !== -1) index[field] = i;
        });
        return index;
    },

    // A cell as text: the sheet's own formatting when there is one, else a readable date or the raw value
    cellText(cell) {
        if (!cell || cell.v === null || cell.v === undefined || cell.v === '') return '';
        if (cell.f) return String(cell.f).trim();
        const date = this.cellDate(cell);
        if (date) return date.toLocaleDateString();
        return String(cell.v).trim();
    },

    // A date cell comes as "Date(2026,10,30,7,40,0)" (month from 0)
    cellDate(cell) {
        const match = /^Date\((\d+),(\d+),(\d+)(?:,(\d+),(\d+)(?:,(\d+))?)?/.exec(String(cell?.v ?? ''));
        if (!match) return null;
        return new Date(+match[1], +match[2], +match[3], +(match[4] || 0), +(match[5] || 0), +(match[6] || 0));
    },

    statusKind(raw) {
        const value = String(raw || '').toLowerCase();
        if (value.includes('down')) return 'down';
        if (value.includes('maintenance')) return 'maintenance';
        if (value.includes('operational')) return 'operational';
        return '';
    },

    // Every machine on the Asset List, by Machine # (column A)
    async machines() {
        const { cols, rows } = await this.fetchTab(this.ASSET_TAB);
        const index = this.columnIndex(cols, this.ASSET_COLUMNS);
        if (index.status === undefined) index.status = 1; // Column B
        const byId = {};
        for (const row of rows) {
            const id = row?.c?.[0]?.v;
            if (id === null || id === undefined || id === '') continue;
            const info = { machineNo: String(id).replace(/\.0$/, '').trim() };
            Object.keys(this.ASSET_COLUMNS).forEach(field => {
                info[field] = index[field] === undefined ? '' : this.cellText(row.c[index[field]]);
            });
            info.sinceDate = index.since === undefined ? null : this.cellDate(row.c[index.since]);
            info.lastUpdateDate = index.lastUpdate === undefined ? null : this.cellDate(row.c[index.lastUpdate]);
            info.lastPerformedDate = index.lastPerformed === undefined ? null : this.cellDate(row.c[index.lastPerformed]);
            info.status = info.status || 'Unknown';
            byId[info.machineNo] = info;
        }
        try {
            await this.addLastRepairs(byId);
        } catch (error) {
            // The status still shows without it
            console.warn('Could not read the Repair log for last maintenance dates:', error);
        }
        return byId;
    },

    // "Last maintenance" = the newest Resolved Date in the Repair log for each machine (or the Asset List's
    // "Last performed date" column, if the sheet has one and it's newer). Rows without an Item ID match by name.
    async addLastRepairs(byId) {
        const { cols, rows } = await this.fetchTab(this.LOG_TAB);
        const index = this.columnIndex(cols, this.LOG_COLUMNS);
        if (index.resolved === undefined) return;
        const byName = {};
        Object.values(byId).forEach(info => { if (info.name) byName[info.name.trim().toLowerCase()] = info; });
        rows.forEach(row => {
            if (!row?.c) return;
            const resolved = this.cellDate(row.c[index.resolved]);
            if (!resolved) return;
            const id = index.itemId === undefined ? '' : this.cellText(row.c[index.itemId]).replace(/\.0$/, '');
            const name = index.itemName === undefined ? '' : this.cellText(row.c[index.itemName]).trim().toLowerCase();
            const info = id ? byId[id] : byName[name];
            if (!info) return;
            if (!info.lastPerformedDate || resolved > info.lastPerformedDate) {
                info.lastPerformedDate = resolved;
                const pad = n => String(n).padStart(2, '0');
                info.lastPerformed = `${pad(resolved.getMonth() + 1)}/${pad(resolved.getDate())}/${resolved.getFullYear()}`;
            }
        });
    },

    // Hours since anyone updated a machine that's down or in maintenance; null when it's fine
    staleHours(info, now = new Date()) {
        if (!info) return null;
        const kind = this.statusKind(info.status);
        if (kind !== 'down' && kind !== 'maintenance') return null;
        const last = info.lastUpdateDate || info.sinceDate;
        if (!last) return null;
        const hours = (now - last) / 3600000;
        return hours >= this.STALE_HOURS ? hours : null;
    },

    staleText(hours) {
        const days = Math.floor(hours / 24);
        return days >= 2 ? `No update for ${days} days` : 'No update for over a day';
    },

    // The Repair log rows for one machine, newest first
    async repairLog(machineNo, machineName) {
        const { cols, rows } = await this.fetchTab(this.LOG_TAB);
        const index = this.columnIndex(cols, this.LOG_COLUMNS);
        const get = (row, field) => index[field] === undefined ? '' : this.cellText(row.c[index[field]]);
        const entries = [];
        rows.forEach(row => {
            if (!row?.c) return;
            const id = get(row, 'itemId').replace(/\.0$/, '');
            const name = get(row, 'itemName');
            const mine = id ? id === String(machineNo) : (machineName && name === machineName);
            if (!mine || !get(row, 'found')) return;
            const entry = {};
            Object.keys(this.LOG_COLUMNS).forEach(field => { entry[field] = get(row, field); });
            entries.push(entry);
        });
        return entries.reverse();
    },

    // Send a change to the sheet's script. The worker's sign-in token proves who it is.
    async update(change) {
        if (!this.UPDATE_URL) throw new Error('Changing machines from the app is not set up yet.');
        const user = getAuth().currentUser;
        if (!user) throw new Error('Sign in again and retry.');
        const idToken = await user.getIdToken();
        let response;
        try {
            // A plain-text body keeps this a simple request (no CORS preflight, which Apps Script can't answer)
            response = await fetch(this.UPDATE_URL, { method: 'POST', body: JSON.stringify({ ...change, idToken }) });
        } catch (error) {
            throw new Error('Could not reach the sheet. Check your signal and try again.');
        }
        let result;
        try {
            result = await response.json();
        } catch (error) {
            throw new Error('The sheet sent back an unexpected answer. Nothing may have been saved; check the machine and try again.');
        }
        if (!result.ok) throw new Error(result.error || 'The change was not saved.');
        return result.machine;
    }
};
