// Firestore Database Management
// This file handles all database operations using Firebase Firestore

const DB = {
    storageType: 'firestore',

    // Departments a roll moves through; each scan records one automatically
    DEPARTMENTS: {
        INVENTORY: 'Inventory',   // master roll received
        SLITTING: 'Slitting',     // master roll slit into child rolls
        PRINTING: 'Printing',     // child roll sent to print presses (final step)
        PRODUCTION: 'Production'  // child roll used on a job without printing (final step)
    },

    // Default slit widths (mm) - these fit the print presses
    PRINT_SIZES: [225, 241, 325],

    // Master rolls are 1300mm wide and about 6000m long (the receiver enters the real length)
    MASTER_WIDTH_MM: 1300,
    MASTER_LENGTH_M: 6000,

    // Offcut left over from a run (master width minus the lanes): narrower than this is scrapped,
    // this wide or wider goes back to inventory as its own master roll (same lot, new stock number)
    OFFCUT_MIN_MM: 158,

    // Offcut stock numbers: 0410 + width in mm + a 2-digit code for the material, e.g. 041020001.
    // The code is per width: the first material to make a 200mm offcut gets 01, the next material 02, and so on.
    // Every later 200mm offcut of the same material reuses that material's number.
    // The next unused code lives in counters/offcut-<width> so it can later be set to match the main system's count.
    OFFCUT_STOCK_PREFIX: '0410',

    offcutStockNumber(widthMm, count) {
        return `${DB.OFFCUT_STOCK_PREFIX}${widthMm}${String(count).padStart(2, '0')}`;
    },

    _offcutCounterRef(widthMm) {
        return DB._getDB().collection('counters').doc(`offcut-${widthMm}`);
    },

    // The material a master roll is made of: its own stock number, or for an offcut, the original master's.
    // Offcuts cut before materials were recorded are traced back through the master they were cut from.
    async materialOf(master, depth = 0) {
        if (!master) return null;
        if (master.materialStock) return master.materialStock;
        if (master.isOffcut && master.parentMasterQR && depth < 10) {
            const parent = await DB.masterRolls.getByQR(master.parentMasterQR);
            if (parent) return DB.materialOf(parent, depth + 1);
        }
        return master.stockNumber;
    },

    // Offcuts of this width and material already in the system (not discarded), latest first
    async _sameMaterialOffcuts(widthMm, material) {
        if (!material) return [];
        const snapshot = await DB._getDB().collection('masterRolls').where('widthMm', '==', widthMm).get();
        const offcuts = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
            .filter(d => d.isOffcut && d.stockNumber && !DB.isDiscarded(d));
        const materials = await Promise.all(offcuts.map(d => DB.materialOf(d)));
        const time = d => {
            const t = d.reviewedAt || d.createdAt;
            return !t ? 0 : t.toMillis ? t.toMillis() : t.toDate().getTime();
        };
        return offcuts.filter((d, i) => materials[i] === material).sort((a, b) => time(b) - time(a));
    },

    // Stock number already given to an offcut of this material and width (the latest one, so a reviewer's change sticks), or null
    async existingOffcutStock(widthMm, material) {
        const matches = await DB._sameMaterialOffcuts(widthMm, material);
        return matches.length ? matches[0].stockNumber : null;
    },

    // Stock number the next offcut of this width cut from this master will get (the real one is assigned when the run is saved)
    async nextOffcutStockNumber(widthMm, master) {
        const existing = await DB.existingOffcutStock(widthMm, await DB.materialOf(master));
        if (existing) return existing;
        const counter = await DB._offcutCounterRef(widthMm).get();
        return DB.offcutStockNumber(widthMm, counter.exists ? counter.data().next : 1);
    },

    // While off, kept offcuts go straight to inventory.
    OFFCUT_REVIEW_ENABLED: true,

    // EmailJS sends the review email. These IDs are public by design; the reviewer's address is set in the
    // EmailJS template, so this page can't send to anyone else.
    EMAILJS: {
        serviceId: 'service_0kydkrl',
        templateId: 'template_77a2vci',
        publicKey: 'G6O-fi4Y5oNsqP4p4',
        // Notice to the inventory clerk once the reviewer answers: "ready to slit" on Save, "dispose of it" on Discard.
        // One template serves both (the free plan allows two templates); its recipient is set in that template.
        // Empty = not sent.
        readyTemplateId: 'template_f2qha1q'
    },

    // Kept offcuts wait for the reviewer's Save / Discard answer before they can be slit.
    // Offcuts with no reviewStatus count as approved.
    OFFCUT_REVIEW: {
        PENDING: 'pending',
        APPROVED: 'approved',
        DISCARDED: 'discarded'
    },

    isWaitingForReview(masterRoll) {
        return !!masterRoll && masterRoll.reviewStatus === DB.OFFCUT_REVIEW.PENDING;
    },

    isDiscarded(masterRoll) {
        return !!masterRoll && masterRoll.reviewStatus === DB.OFFCUT_REVIEW.DISCARDED;
    },

    // Width of a master roll (offcut masters are narrower than 1300mm)
    masterWidth(masterRoll) {
        return (masterRoll && masterRoll.widthMm) || DB.MASTER_WIDTH_MM;
    },

    // Child roll labels: printed blank, linked to a roll at the slitter
    LABEL_STATUS: {
        BLANK: 'BLANK',
        LINKED: 'LINKED'
    },

    // Base URL encoded in printed QR codes (always the live site, even when printed locally)
    PRODUCTION_URL: 'https://rbd-weld.vercel.app',

    // Masters received before meter tracking have no lengthTotal and use the old one-time slit flow
    isMeterTracked(masterRoll) {
        return !!masterRoll && (masterRoll.lengthTotal !== undefined || masterRoll.status === 'registered');
    },

    // Meters left on a master (masters received before meter tracking but not slit count as full)
    metersLeft(masterRoll) {
        if (!masterRoll) return 0;
        if (masterRoll.lengthRemaining !== undefined) return masterRoll.lengthRemaining;
        return masterRoll.status === 'registered' ? DB.MASTER_LENGTH_M : 0;
    },

    // Get Firestore instance
    _getDB() {
        const db = getFirestore();
        if (!db) {
            console.error('❌ Firestore instance is null! Firebase may not be initialized.');
            throw new Error('Firestore not initialized');
        }
        return db;
    },
    
    // Helper to convert Firestore document to plain object
    _docToObject(doc) {
        const data = doc.data();
        // Convert Firestore Timestamps to ISO strings
        const converted = {};
        for (const key in data) {
            if (data[key] && typeof data[key] === 'object' && data[key].toDate) {
                // Firestore Timestamp
                converted[key] = data[key].toDate().toISOString();
            } else {
                converted[key] = data[key];
            }
        }
        return { id: doc.id, ...converted };
    },
    
    // Initialize database (Firebase initialization)
    async init() {
        try {
            await initializeFirebase();
            console.log('✓ Database initialized using Firestore');
        } catch (error) {
            console.error('Database initialization error:', error);
            throw error;
        }
    },
    
    // Get snapshot of all data
    async getSnapshot() {
        try {
            const [masterRolls, childRolls, qrCodes, scanEvents] = await Promise.all([
                this.masterRolls.getAll(),
                this.childRolls.getAll(),
                this.qrCodes.getAll(),
                this.scanEvents.getAll()
            ]);
            return {
                storageType: this.storageType,
                masterRolls,
                childRolls,
                qrCodes,
                scanEvents
            };
        } catch (error) {
            console.error('Error getting snapshot:', error);
            return {
                storageType: this.storageType,
                masterRolls: [],
                childRolls: [],
                qrCodes: [],
                scanEvents: []
            };
        }
    },
    
    // Clear test data
    async clearTestData() {
        try {
            const testQRValues = ['123-1234', 'abc-1234', '12ab-4321'];
            const db = this._getDB();
            
            // Remove test QR codes
            const qrCodesSnapshot = await db.collection('qrCodes').where('qrValue', 'in', testQRValues).get();
            const qrBatch = db.batch();
            qrCodesSnapshot.forEach(doc => qrBatch.delete(doc.ref));
            await qrBatch.commit();
            
            // Remove test master rolls
            const masterRollsSnapshot = await db.collection('masterRolls').where('qrValue', 'in', testQRValues).get();
            const masterBatch = db.batch();
            masterRollsSnapshot.forEach(doc => masterBatch.delete(doc.ref));
            await masterBatch.commit();
            
            // Remove test child rolls
            const childRollsSnapshot = await db.collection('childRolls').where('masterRollQR', 'in', testQRValues).get();
            const childBatch = db.batch();
            childRollsSnapshot.forEach(doc => childBatch.delete(doc.ref));
            await childBatch.commit();
            
            console.log('Test data cleared successfully');
            return true;
        } catch (error) {
            console.error('Error clearing test data:', error);
            return false;
        }
    },

    // Master Roll Operations
    masterRolls: {
        // Get all master rolls
        async getAll() {
            try {
                const db = DB._getDB();
                const snapshot = await db.collection('masterRolls').get();
                return snapshot.docs.map(doc => DB._docToObject(doc));
            } catch (error) {
                console.error('Error getting master rolls:', error);
                return [];
            }
        },

        // Get master roll by QR value
        async getByQR(qrValue) {
            try {
                const db = DB._getDB();
                const snapshot = await db.collection('masterRolls').where('qrValue', '==', qrValue).limit(1).get();
                if (snapshot.empty) return null;
                return DB._docToObject(snapshot.docs[0]);
            } catch (error) {
                console.error('Error getting master roll by QR:', error);
                return null;
            }
        },

        // Create a new master roll
        async create(data) {
            try {
                const db = DB._getDB();
                const newRoll = {
                    qrValue: data.qrValue,
                    stockNumber: data.stockNumber,
                    lotNumber: data.lotNumber,
                    status: 'registered',
                    currentDepartment: DB.DEPARTMENTS.INVENTORY,
                    widthMm: data.widthMm || DB.MASTER_WIDTH_MM,
                    lengthTotal: data.lengthM || DB.MASTER_LENGTH_M,
                    lengthRemaining: data.lengthM || DB.MASTER_LENGTH_M,
                    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
                    registeredAt: firebase.firestore.FieldValue.serverTimestamp()
                };
                
                const docRef = await db.collection('masterRolls').add(newRoll);
                const saved = await docRef.get();
                const savedData = DB._docToObject(saved);
                
                console.log('✓ Master roll created:', savedData);
                return savedData;
            } catch (error) {
                console.error('Error creating master roll:', error);
                throw new Error('Failed to save master roll: ' + error.message);
            }
        },

        // Update master roll status to 'slit'
        async markAsSlit(qrValue) {
            try {
                const db = DB._getDB();
                const snapshot = await db.collection('masterRolls').where('qrValue', '==', qrValue).limit(1).get();
                
                if (snapshot.empty) {
                    throw new Error('Master roll not found');
                }
                
                const docRef = snapshot.docs[0].ref;
                await docRef.update({
                    status: 'slit',
                    currentDepartment: DB.DEPARTMENTS.SLITTING,
                    slitAt: firebase.firestore.FieldValue.serverTimestamp()
                });
                
                const updated = await docRef.get();
                const updatedData = DB._docToObject(updated);
                console.log('✓ Master roll marked as slit:', updatedData);
                return updatedData;
            } catch (error) {
                console.error('Error updating master roll status:', error);
                throw new Error('Failed to update master roll status: ' + error.message);
            }
        },

        // Update master roll
        async update(qrValue, data) {
            try {
                const db = DB._getDB();
                const snapshot = await db.collection('masterRolls').where('qrValue', '==', qrValue).limit(1).get();
                
                if (snapshot.empty) {
                    return null;
                }
                
                const docRef = snapshot.docs[0].ref;
                await docRef.update(data);
                
                const updated = await docRef.get();
                return DB._docToObject(updated);
            } catch (error) {
                console.error('Error updating master roll:', error);
                return null;
            }
        }
    },

    // Child Roll Operations
    childRolls: {
        // Get all child rolls
        async getAll() {
            try {
                const db = DB._getDB();
                const snapshot = await db.collection('childRolls').get();
                return snapshot.docs.map(doc => DB._docToObject(doc));
            } catch (error) {
                console.error('Error getting child rolls:', error);
                return [];
            }
        },

        // Get child rolls by master roll QR value
        async getByMasterQR(qrValue) {
            try {
                const db = DB._getDB();
                const snapshot = await db.collection('childRolls').where('masterRollQR', '==', qrValue).get();
                return snapshot.docs.map(doc => DB._docToObject(doc));
            } catch (error) {
                console.error('Error getting child rolls by master QR:', error);
                return [];
            }
        },

        // Get available child rolls
        async getAvailableByMasterQR(qrValue) {
            try {
                const db = DB._getDB();
                const snapshot = await db.collection('childRolls')
                    .where('masterRollQR', '==', qrValue)
                    .where('status', '==', 'AVAILABLE')
                    .get();
                return snapshot.docs.map(doc => DB._docToObject(doc));
            } catch (error) {
                console.error('Error getting available child rolls:', error);
                return [];
            }
        },

        // Create child rolls batch
        async createBatch(masterRollQR, widths, jobId = null) {
            try {
                const db = DB._getDB();
                
                // Check if child rolls already exist for this master roll
                const existing = await db.collection('childRolls')
                    .where('masterRollQR', '==', masterRollQR)
                    .get();
                
                if (!existing.empty) {
                    console.warn(`Child rolls already exist for master roll ${masterRollQR}. Found ${existing.size} existing rolls.`);
                    throw new Error(`This master roll has already been slit. ${existing.size} child rolls already exist.`);
                }
                
                const batch = db.batch();
                const timestamp = Date.now();
                const randomSuffix = Math.random().toString(36).substring(2, 9); // Add randomness to prevent collisions
                const newRolls = [];
                
                console.log(`Creating ${widths.length} child rolls for master roll ${masterRollQR}`);
                
                widths.forEach((width, index) => {
                    const rollData = {
                        masterRollQR: masterRollQR,
                        width: width,
                        status: 'AVAILABLE',
                        currentDepartment: DB.DEPARTMENTS.SLITTING,
                        jobId: jobId || `job-${timestamp}`,
                        createdAt: firebase.firestore.FieldValue.serverTimestamp()
                    };
                    // Use more unique ID: timestamp + random + index
                    const docRef = db.collection('childRolls').doc(`${timestamp}-${randomSuffix}-${index}`);
                    batch.set(docRef, rollData);
                    newRolls.push({ id: docRef.id, ...rollData });
                });
                
                await batch.commit();
                console.log(`✓ Created ${newRolls.length} child rolls successfully`);
                return newRolls;
            } catch (error) {
                console.error('Error creating child rolls:', error);
                throw new Error('Failed to save child rolls: ' + error.message);
            }
        },

        // Mark a child roll as used - department is Printing or Production (both final)
        async markAsUsed(childRollId, jobId = null, department = DB.DEPARTMENTS.PRODUCTION) {
            try {
                const db = DB._getDB();
                const docRef = db.collection('childRolls').doc(childRollId);
                const updateData = {
                    status: 'USED',
                    currentDepartment: department,
                    printed: department === DB.DEPARTMENTS.PRINTING,
                    usedAt: firebase.firestore.FieldValue.serverTimestamp()
                };
                
                // Add job ID if provided
                if (jobId) {
                    updateData.usedJobId = jobId;
                }
                
                await docRef.update(updateData);
                
                const updated = await docRef.get();
                return DB._docToObject(updated);
            } catch (error) {
                // Rethrow so the page shows the failure instead of a false "marked as used"
                console.error('Error marking child roll as used:', error);
                throw new Error('Failed to mark roll as used: ' + error.message);
            }
        },

        // Printing records its own job number when it gets a roll. Allowed once per roll.
        async setPrintingJob(childRollId, jobId, userEmail) {
            const db = DB._getDB();
            const docRef = db.collection('childRolls').doc(childRollId);
            await db.runTransaction(async (tx) => {
                const doc = await tx.get(docRef);
                if (!doc.exists) {
                    throw new Error('Roll not found');
                }
                const roll = doc.data();
                if (!roll.printed) {
                    throw new Error('This roll has not been sent to Printing');
                }
                if (roll.printingJobId) {
                    throw new Error(`Printing job ${roll.printingJobId} is already recorded on this roll`);
                }
                tx.update(docRef, {
                    printingJobId: jobId,
                    printingJobAt: firebase.firestore.FieldValue.serverTimestamp(),
                    printingJobBy: userEmail || null
                });
            });
        },

        // Get a child roll by ID (new rolls use their label code as the ID)
        async getById(childRollId) {
            const db = DB._getDB();
            const doc = await db.collection('childRolls').doc(childRollId).get();
            return doc.exists ? DB._docToObject(doc) : null;
        }
    },

    // Roll Label Operations - blank QR labels printed ahead of time, linked to a child roll at the slitter
    rollLabels: {
        // No 0/O/1/I so codes are easy to read and type
        _CODE_CHARS: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',

        // "B-0001" style number printed big on the label
        shortNo(number) {
            return 'B-' + String(number).padStart(4, '0');
        },

        // Full code in the QR: short number plus a random part so codes can't be guessed
        _newCode(number) {
            const chars = this._CODE_CHARS;
            const random = new Uint32Array(6);
            crypto.getRandomValues(random);
            const suffix = Array.from(random, n => chars[n % chars.length]).join('');
            return `${this.shortNo(number)}-${suffix}`;
        },

        // URL encoded in the label's QR (opens the roll page when scanned with a phone camera).
        // Kept short (no index.html) so the QR has fewer, bigger squares and scans more easily.
        url(code) {
            return `${DB.PRODUCTION_URL}/?label=${encodeURIComponent(code)}`;
        },

        // Read what a scanner returned: a label URL, a full code, or a typed number like "B-0001" / "12"
        parse(text) {
            const value = String(text || '').trim();
            if (!value) return null;
            try {
                const label = new URL(value).searchParams.get('label');
                if (label) return { code: label.toUpperCase() };
                return { otherUrl: value };
            } catch (e) {
                // Not a URL
            }
            const upper = value.toUpperCase();
            if (/^B-\d{4,}-[A-Z0-9]{6}$/.test(upper)) return { code: upper };
            const digits = upper.match(/^(?:B-?)?0*(\d+)$/);
            if (digits) return { shortNo: this.shortNo(parseInt(digits[1], 10)) };
            return null;
        },

        // Get a label by its full code
        async get(code) {
            const db = DB._getDB();
            const doc = await db.collection('rollLabels').doc(code).get();
            return doc.exists ? DB._docToObject(doc) : null;
        },

        // Get a label by its printed number (for typing it in when the camera can't read it)
        async getByShortNo(shortNo) {
            const db = DB._getDB();
            const snapshot = await db.collection('rollLabels').where('shortNo', '==', shortNo).limit(1).get();
            return snapshot.empty ? null : DB._docToObject(snapshot.docs[0]);
        },

        // All labels not yet linked to a roll, lowest number first (for printing them again)
        async getBlank() {
            const db = DB._getDB();
            const snapshot = await db.collection('rollLabels').where('status', '==', DB.LABEL_STATUS.BLANK).get();
            return snapshot.docs.map(doc => DB._docToObject(doc)).sort((a, b) => a.number - b.number);
        },

        // Resolve scanner text to a label record (null if it isn't one of our labels)
        async resolve(text) {
            const parsed = this.parse(text);
            if (!parsed || parsed.otherUrl) return null;
            return parsed.code ? this.get(parsed.code) : this.getByShortNo(parsed.shortNo);
        },

        // Reserve the next numbers and save that many blank labels
        async createBlankBatch(count) {
            const db = DB._getDB();
            const counterRef = db.collection('counters').doc('rollLabels');
            const firstNumber = await db.runTransaction(async (tx) => {
                const counter = await tx.get(counterRef);
                const next = counter.exists ? counter.data().next : 1;
                tx.set(counterRef, { next: next + count }, { merge: true });
                return next;
            });

            const printBatchId = `labels-${Date.now()}`;
            const batch = db.batch();
            const labels = [];
            for (let i = 0; i < count; i++) {
                const number = firstNumber + i;
                const code = this._newCode(number);
                const label = {
                    code: code,
                    shortNo: this.shortNo(number),
                    number: number,
                    status: DB.LABEL_STATUS.BLANK,
                    childRollId: null,
                    printBatchId: printBatchId,
                    createdAt: firebase.firestore.FieldValue.serverTimestamp()
                };
                batch.set(db.collection('rollLabels').doc(code), label);
                labels.push({ id: code, ...label });
            }
            await batch.commit();
            return labels;
        }
    },

    // Offcut Reviews - one per kept offcut. The document ID is the secret code in the reviewer's email links.
    // No sign-in is needed to open one or answer it: the code is the permission (see firestore.rules).
    offcutReviews: {
        _newToken() {
            const bytes = crypto.getRandomValues(new Uint8Array(24));
            return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
        },

        // Latest review for an offcut master
        async getByMaster(masterQR) {
            const db = DB._getDB();
            const snapshot = await db.collection('offcutReviews').where('masterQR', '==', masterQR).limit(1).get();
            return snapshot.empty ? null : { id: snapshot.docs[0].id, ...snapshot.docs[0].data() };
        },

        // Open a review by the code in its email link (null if there's no such review)
        async get(token) {
            const doc = await DB._getDB().collection('offcutReviews').doc(token).get();
            return doc.exists ? { id: doc.id, ...doc.data() } : null;
        },

        // Email the reviewer through EmailJS. Throws if it could not be sent.
        async sendEmail(token) {
            const review = await this.get(token);
            if (!review) {
                throw new Error('Review not found');
            }
            const reviewUrl = `${DB.PRODUCTION_URL}/offcut-review?token=${token}`;
            const response = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    service_id: DB.EMAILJS.serviceId,
                    template_id: DB.EMAILJS.templateId,
                    user_id: DB.EMAILJS.publicKey,
                    template_params: {
                        label_no: review.labelNo,
                        lot_number: review.lotNumber,
                        stock_number: review.stockNumber,
                        width_mm: review.widthMm,
                        length_m: review.lengthM,
                        parent_master: review.parentMasterQR,
                        job_number: review.jobId || '',
                        save_url: `${reviewUrl}&decision=save`,
                        discard_url: `${reviewUrl}&decision=discard`
                    }
                })
            });
            if (!response.ok) {
                throw new Error(`Review email not sent (${response.status})`);
            }
        },

        // Tell the floor a saved offcut is ready to slit, with its final stock number. Throws if it could not be sent.
        async sendReadyEmail(review) {
            return this._sendNotice(review, {
                status: 'Ready',
                ref: `stock ${review.stockNumber}`,
                headline: 'Offcut ready to slit',
                message: 'This offcut was reviewed and saved to inventory. It can now be slit.',
                stock_number: review.stockNumber
            });
        },

        // Tell the inventory clerk a kept offcut was discarded (rejected) so it gets thrown out. Throws if it could not be sent.
        async sendDiscardedEmail(review) {
            return this._sendNotice(review, {
                status: 'Discarded',
                ref: `label ${review.labelNo}`,
                headline: 'Offcut discarded: dispose of it',
                message: 'This offcut was reviewed and rejected. Please dispose of it. Do not put it in storage.',
                stock_number: 'none (discarded)'
            });
        },

        // Send the notice email about an answered review. False if the template isn't set up.
        async _sendNotice(review, wording) {
            const templateId = DB.EMAILJS.readyTemplateId;
            if (!templateId) {
                return false;
            }
            const response = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    service_id: DB.EMAILJS.serviceId,
                    template_id: templateId,
                    user_id: DB.EMAILJS.publicKey,
                    template_params: {
                        label_no: review.labelNo,
                        lot_number: review.lotNumber,
                        width_mm: review.widthMm,
                        length_m: review.lengthM,
                        parent_master: review.parentMasterQR,
                        job_number: review.jobId || '',
                        ...wording
                    }
                })
            });
            if (!response.ok) {
                throw new Error(`${wording.status} email not sent (${response.status})`);
            }
            return true;
        },

        // A stock number the reviewer can save: refused if it's badly formed or on another roll.
        // Throws an error whose message is meant for the reviewer.
        async _checkStockNumber(stockNumber, review) {
            if (!/^[A-Za-z0-9-]{1,40}$/.test(stockNumber)) {
                const error = new Error('Enter a stock number using only letters, numbers and dashes.');
                error.forReviewer = true;
                throw error;
            }
            const snapshot = await DB._getDB().collection('masterRolls').where('stockNumber', '==', stockNumber).get();
            const others = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
                .filter(d => d.id !== review.masterRollId && !DB.isDiscarded(d));
            if (!others.length) return;
            // Offcuts of the same material and width share one stock number, whatever their lot
            const material = review.materialStock
                || await DB.materialOf({ isOffcut: true, parentMasterQR: review.parentMasterQR, stockNumber: review.stockNumber });
            for (const other of others) {
                const sameMaterial = other.isOffcut && other.widthMm === review.widthMm && await DB.materialOf(other) === material;
                if (!sameMaterial) {
                    const otherMaterial = other.isOffcut ? await DB.materialOf(other) : other.stockNumber;
                    const error = new Error(`Stock number ${stockNumber} is already used for a different material (lot ${other.lotNumber}, master stock ${otherMaterial}${other.isOffcut ? `, ${other.widthMm} mm` : ''}). This offcut's master stock is ${material}. Enter a different number.`);
                    error.forReviewer = true;
                    throw error;
                }
            }
        },

        // The count at the end of an offcut stock number (041040010 at 400mm is 10), or null if it doesn't follow the pattern
        _countFromStock(stockNumber, widthMm) {
            const prefix = `${DB.OFFCUT_STOCK_PREFIX}${widthMm}`;
            const rest = stockNumber.startsWith(prefix) ? stockNumber.slice(prefix.length) : '';
            return /^[0-9]+$/.test(rest) ? parseInt(rest, 10) : null;
        },

        // Record the reviewer's answer on the review and its offcut together. The first answer is final.
        // Saving can replace the automatic stock number if it's already used in the reviewer's own system.
        async answer(token, decision, stockNumber) {
            const db = DB._getDB();
            const ref = db.collection('offcutReviews').doc(token);
            const status = decision === 'save' ? DB.OFFCUT_REVIEW.APPROVED : DB.OFFCUT_REVIEW.DISCARDED;
            const current = await this.get(token);
            if (current && current.status === DB.OFFCUT_REVIEW.PENDING && decision === 'save') {
                await this._checkStockNumber(stockNumber, current);
            }
            return db.runTransaction(async (tx) => {
                const doc = await tx.get(ref);
                if (!doc.exists) {
                    throw new Error('Review not found');
                }
                const review = doc.data();
                if (review.status !== DB.OFFCUT_REVIEW.PENDING) {
                    return { ...review, alreadyAnswered: true };
                }
                const now = firebase.firestore.FieldValue.serverTimestamp();
                const finalStock = decision === 'save' ? stockNumber : review.stockNumber;

                // If she saved a higher code (codes up to 10 are already used), the next new material continues from it.
                // Her number is also kept on the offcut, so later offcuts of this material and width reuse it.
                const count = decision === 'save' ? this._countFromStock(finalStock, review.widthMm) : null;
                const counterRef = DB._offcutCounterRef(review.widthMm);
                const counter = count !== null ? await tx.get(counterRef) : null;
                if (counter && count >= (counter.exists ? counter.data().next : 1)) {
                    tx.set(counterRef, { next: count + 1, lastReviewToken: token }, { merge: true });
                }

                tx.update(ref, { status: status, decidedAt: now, stockNumber: finalStock });
                tx.update(db.collection('masterRolls').doc(review.masterRollId), {
                    reviewStatus: status,
                    reviewedAt: now,
                    reviewToken: token,
                    stockNumber: finalStock,
                    ...(status === DB.OFFCUT_REVIEW.DISCARDED ? { status: 'discarded' } : {})
                });
                return { ...review, status: status, stockNumber: finalStock };
            });
        }
    },

    // Slitting Run Operations - one run cuts one length off a master into one or more lanes
    slitRuns: {
        // All runs for a master roll, oldest first
        async getByMaster(masterRollQR) {
            const db = DB._getDB();
            const snapshot = await db.collection('slitRuns').where('masterRollQR', '==', masterRollQR).get();
            return snapshot.docs.map(doc => DB._docToObject(doc))
                .sort((a, b) => (a.runNumber || 0) - (b.runNumber || 0));
        },

        // Save a run in one transaction: child rolls, linked labels, the offcut, the run, and the master's meters left.
        // Either everything saves or nothing does.
        // offcut: { keep, labelCode } - keep=true puts it back in inventory as its own master roll with the next offcut stock number
        // lengthM is the actual length cut (confirmed after labeling); targetLengthM is what the run was set up for
        async finish({ masterRollQR, jobId, widths, lengthM, targetLengthM, labelCodes, offcut, userEmail }) {
            const db = DB._getDB();
            const keepOffcut = !!(offcut && offcut.keep);
            if (widths.length !== labelCodes.length) {
                throw new Error('Every roll needs a label');
            }
            if (keepOffcut && !offcut.labelCode) {
                throw new Error('The offcut needs a label');
            }
            const allCodes = keepOffcut ? [...labelCodes, offcut.labelCode] : labelCodes;
            if (new Set(allCodes).size !== allCodes.length) {
                throw new Error('The same label was scanned twice');
            }

            const snapshot = await db.collection('masterRolls').where('qrValue', '==', masterRollQR).limit(1).get();
            if (snapshot.empty) {
                throw new Error('Master roll not found');
            }
            const masterRef = snapshot.docs[0].ref;
            const runRef = db.collection('slitRuns').doc();
            const labelRefs = allCodes.map(code => db.collection('rollLabels').doc(code));
            const offcutMasterRef = keepOffcut ? db.collection('masterRolls').doc() : null;
            const reviewToken = keepOffcut && DB.OFFCUT_REVIEW_ENABLED ? DB.offcutReviews._newToken() : null;

            // An offcut of a material and width that already has a stock number gets the same one
            // (looked up before the transaction, since a transaction can only read single documents)
            const material = await DB.materialOf(snapshot.docs[0].data());
            const plannedWidth = offcut && offcut.measuredWidthMm > 0 ? offcut.measuredWidthMm
                : DB.masterWidth(snapshot.docs[0].data()) - widths.reduce((sum, w) => sum + w, 0);
            const existingStock = keepOffcut ? await DB.existingOffcutStock(plannedWidth, material) : null;

            return db.runTransaction(async (tx) => {
                // Firestore needs all reads before any writes
                const masterDoc = await tx.get(masterRef);
                const labelDocs = await Promise.all(labelRefs.map(ref => tx.get(ref)));

                const master = masterDoc.data();
                if (!DB.isMeterTracked(master)) {
                    throw new Error('This master roll was slit the old way and has no meters to track');
                }
                if (DB.isWaitingForReview(master)) {
                    throw new Error('This offcut is waiting for review and cannot be slit yet');
                }
                if (DB.isDiscarded(master)) {
                    throw new Error('This offcut was discarded');
                }
                const left = DB.metersLeft(master);
                // The actual cut can run past the label's length on the last run; the master then stops at 0 m
                if (!(lengthM > 0)) {
                    throw new Error('Enter the length cut');
                }
                const masterWidth = DB.masterWidth(master);
                const calculatedOffcutWidth = masterWidth - widths.reduce((sum, w) => sum + w, 0);
                if (calculatedOffcutWidth < 0) {
                    throw new Error(`Rolls add up to more than the ${masterWidth}mm master width`);
                }
                // The slitter measures the real offcut: trimmed edges can leave it narrower than calculated
                const measuredWidth = offcut && offcut.measuredWidthMm;
                const offcutWidth = measuredWidth > 0 ? measuredWidth : calculatedOffcutWidth;
                if (keepOffcut && offcutWidth < DB.OFFCUT_MIN_MM) {
                    throw new Error(`Offcuts under ${DB.OFFCUT_MIN_MM}mm are scrapped, not kept`);
                }
                labelDocs.forEach((doc, i) => {
                    if (!doc.exists) {
                        throw new Error(`${allCodes[i]} is not one of our labels`);
                    }
                    if (doc.data().status !== DB.LABEL_STATUS.BLANK) {
                        throw new Error(`${doc.data().shortNo} is already on another roll`);
                    }
                });

                // Same material and width as an earlier offcut: reuse its number.
                // A new material takes the next code for this width (read inside the transaction so two runs can't share one).
                let offcutStock = null;
                const offcutCounterRef = keepOffcut ? DB._offcutCounterRef(offcutWidth) : null;
                let offcutCount = null;
                if (keepOffcut && existingStock && offcutWidth === plannedWidth) {
                    offcutStock = existingStock;
                } else if (keepOffcut) {
                    const counter = await tx.get(offcutCounterRef);
                    offcutCount = counter.exists ? counter.data().next : 1;
                    offcutStock = DB.offcutStockNumber(offcutWidth, offcutCount);
                }

                const now = firebase.firestore.FieldValue.serverTimestamp();
                const remaining = Math.max(0, left - lengthM);
                const runNumber = (master.runCount || 0) + 1;

                labelCodes.forEach((code, i) => {
                    const doc = labelDocs[i];
                    tx.set(db.collection('childRolls').doc(code), {
                        masterRollQR: masterRollQR,
                        lotNumber: master.lotNumber,
                        stockNumber: master.stockNumber,
                        width: widths[i],
                        lengthM: lengthM,
                        lane: i + 1,
                        runId: runRef.id,
                        runNumber: runNumber,
                        labelCode: code,
                        labelNo: doc.data().shortNo,
                        status: 'AVAILABLE',
                        currentDepartment: DB.DEPARTMENTS.SLITTING,
                        jobId: jobId,
                        createdAt: now
                    });
                    tx.update(labelRefs[i], {
                        status: DB.LABEL_STATUS.LINKED,
                        childRollId: code,
                        masterRollQR: masterRollQR,
                        linkedAt: now
                    });
                });

                // Offcut kept: it becomes its own master roll, scanned by its roll label (the label code is its QR value)
                const offcutAction = offcutWidth === 0 ? 'none' : (keepOffcut ? 'kept' : 'scrapped');
                if (keepOffcut) {
                    const offcutLabelIndex = labelCodes.length;
                    tx.set(offcutMasterRef, {
                        qrValue: offcut.labelCode,
                        labelNo: labelDocs[offcutLabelIndex].data().shortNo,
                        lotNumber: master.lotNumber,
                        stockNumber: offcutStock,
                        materialStock: material,
                        status: 'registered',
                        isOffcut: true,
                        ...(reviewToken ? { reviewStatus: DB.OFFCUT_REVIEW.PENDING } : {}),
                        parentMasterQR: masterRollQR,
                        fromRunId: runRef.id,
                        currentDepartment: DB.DEPARTMENTS.INVENTORY,
                        widthMm: offcutWidth,
                        lengthTotal: lengthM,
                        lengthRemaining: lengthM,
                        createdAt: now,
                        registeredAt: now
                    });
                    tx.update(labelRefs[offcutLabelIndex], {
                        status: DB.LABEL_STATUS.LINKED,
                        offcutMasterQR: offcut.labelCode,
                        masterRollQR: masterRollQR,
                        linkedAt: now
                    });
                    if (offcutCount !== null) {
                        tx.set(offcutCounterRef, { next: offcutCount + 1 }, { merge: true });
                    }
                    if (reviewToken) {
                        tx.set(db.collection('offcutReviews').doc(reviewToken), {
                            masterRollId: offcutMasterRef.id,
                            masterQR: offcut.labelCode,
                            labelNo: labelDocs[offcutLabelIndex].data().shortNo,
                            lotNumber: master.lotNumber,
                            stockNumber: offcutStock,
                            materialStock: material,
                            widthMm: offcutWidth,
                            lengthM: lengthM,
                            parentMasterQR: masterRollQR,
                            jobId: jobId,
                            status: DB.OFFCUT_REVIEW.PENDING,
                            createdBy: userEmail || null,
                            createdAt: now
                        });
                    }
                }

                tx.set(runRef, {
                    masterRollQR: masterRollQR,
                    runNumber: runNumber,
                    jobId: jobId,
                    lanes: widths.length,
                    widths: widths,
                    lengthM: lengthM,
                    targetLengthM: targetLengthM || lengthM,
                    labelCodes: labelCodes,
                    offcutWidthMm: offcutWidth,
                    offcutCalculatedWidthMm: calculatedOffcutWidth,
                    offcutAction: offcutAction,
                    offcutLabelCode: keepOffcut ? offcut.labelCode : null,
                    offcutStockNumber: offcutStock,
                    lengthBefore: left,
                    lengthAfter: remaining,
                    createdBy: userEmail || null,
                    createdAt: now
                });

                const masterUpdate = {
                    lengthTotal: master.lengthTotal || DB.MASTER_LENGTH_M,
                    lengthRemaining: remaining,
                    runCount: runNumber,
                    status: remaining === 0 ? 'used_up' : 'slit',
                    currentDepartment: DB.DEPARTMENTS.SLITTING,
                    lastRunAt: now
                };
                if (!master.slitAt) {
                    masterUpdate.slitAt = now;
                }
                tx.update(masterRef, masterUpdate);

                return { runId: runRef.id, runNumber: runNumber, remaining: remaining, offcutWidth: offcutWidth, offcutAction: offcutAction, offcutStockNumber: offcutStock, reviewToken: reviewToken };
            });
        },

        // Whether a saved run can still be redone: every roll from it is still at Slitting and its offcut hasn't been slit.
        // Returns { ok, reason, offcut, review } so the screen can show the right fields before the operator types anything.
        async redoCheck(run) {
            const db = DB._getDB();
            const rollDocs = await Promise.all((run.labelCodes || []).map(code => db.collection('childRolls').doc(code).get()));
            if (rollDocs.some(doc => !doc.exists || doc.data().status !== 'AVAILABLE')) {
                return { ok: false, reason: 'Rolls from this run have already left Slitting (sent to Printing or used on a job), so it can\'t be redone.' };
            }
            let offcut = null;
            let review = null;
            if (run.offcutAction === 'kept' && run.offcutLabelCode) {
                offcut = await DB.masterRolls.getByQR(run.offcutLabelCode);
                if (offcut && (offcut.runCount || 0) > 0) {
                    return { ok: false, reason: `The offcut from this run (${offcut.labelNo || run.offcutLabelCode}) has already been slit, so this run can't be redone.` };
                }
                if (offcut && DB.isWaitingForReview(offcut)) {
                    review = await DB.offcutReviews.getByMaster(run.offcutLabelCode);
                }
            }
            return { ok: true, offcut: offcut, review: review };
        },

        // Redo the measured length and/or offcut width of a saved run (the "Measure and confirm" step), with a reason.
        // The new length goes on every roll and the offcut, and the master's meters left are worked out again from all its runs.
        // The offcut width can only change while its review is pending; it then gets the stock number for the new width
        // and the caller re-emails the reviewer (returned reviewToken). Under the minimum, the offcut is scrapped instead.
        async redo({ runId, lengthM, offcutWidthMm, reason, userEmail }) {
            const db = DB._getDB();
            if (!(lengthM > 0)) throw new Error('Enter the actual length cut');
            if (!reason || !reason.trim()) throw new Error('Enter a reason for the redo');

            const runRef = db.collection('slitRuns').doc(runId);
            const runSnap = await runRef.get();
            if (!runSnap.exists) throw new Error('Run not found');
            const run = { id: runSnap.id, ...runSnap.data() };

            const check = await this.redoCheck(run);
            if (!check.ok) throw new Error(check.reason);
            const offcutKept = run.offcutAction === 'kept' && !!check.offcut;
            const widthChanges = offcutKept && offcutWidthMm > 0 && offcutWidthMm !== run.offcutWidthMm;
            if (widthChanges && !check.review) {
                throw new Error('The offcut was already reviewed, so its width can no longer change. Only the length can be redone.');
            }
            if (lengthM === run.lengthM && !widthChanges) throw new Error('Nothing changed');

            const masterSnap = await db.collection('masterRolls').where('qrValue', '==', run.masterRollQR).limit(1).get();
            if (masterSnap.empty) throw new Error('Master roll not found');
            const masterRef = masterSnap.docs[0].ref;
            const allRuns = await this.getByMaster(run.masterRollQR);
            const offcutRef = offcutKept ? db.collection('masterRolls').doc(check.offcut.id) : null;
            const reviewRef = check.review ? db.collection('offcutReviews').doc(check.review.id) : null;

            // New width: same material and width reuses that number, otherwise the next code for the new width
            const scrapOffcut = widthChanges && offcutWidthMm < DB.OFFCUT_MIN_MM;
            const material = offcutKept ? await DB.materialOf(check.offcut) : null;
            const existingStock = widthChanges && !scrapOffcut ? await DB.existingOffcutStock(offcutWidthMm, material) : null;

            return db.runTransaction(async (tx) => {
                const masterDoc = await tx.get(masterRef);
                const rollDocs = await Promise.all(run.labelCodes.map(code => tx.get(db.collection('childRolls').doc(code))));
                const offcutDoc = offcutRef ? await tx.get(offcutRef) : null;
                const reviewDoc = reviewRef ? await tx.get(reviewRef) : null;
                const counterRef = widthChanges && !scrapOffcut && !existingStock ? DB._offcutCounterRef(offcutWidthMm) : null;
                const counterDoc = counterRef ? await tx.get(counterRef) : null;

                // Checked again inside the transaction, in case a roll moved on or the reviewer answered meanwhile
                if (rollDocs.some(doc => !doc.exists || doc.data().status !== 'AVAILABLE')) {
                    throw new Error('Rolls from this run have already left Slitting, so it can\'t be redone.');
                }
                if (offcutDoc && (offcutDoc.data().runCount || 0) > 0) {
                    throw new Error('The offcut from this run has already been slit, so this run can\'t be redone.');
                }
                if (widthChanges && (!reviewDoc || reviewDoc.data().status !== DB.OFFCUT_REVIEW.PENDING)) {
                    throw new Error('The offcut was reviewed meanwhile, so its width can no longer change. Only the length can be redone.');
                }

                const now = firebase.firestore.FieldValue.serverTimestamp();
                const master = masterDoc.data();

                // Meters left, worked out again run by run with the new length (same rule as saving: never below 0)
                let left = master.lengthTotal || DB.MASTER_LENGTH_M;
                let thisBefore = null;
                let thisAfter = null;
                allRuns.forEach(r => {
                    const len = r.id === run.id ? lengthM : r.lengthM;
                    const before = left;
                    left = Math.max(0, before - len);
                    if (r.id === run.id) {
                        thisBefore = before;
                        thisAfter = left;
                    } else if (r.lengthBefore !== before || r.lengthAfter !== left) {
                        tx.update(db.collection('slitRuns').doc(r.id), { lengthBefore: before, lengthAfter: left });
                    }
                });
                const remaining = left;

                rollDocs.forEach(doc => tx.update(doc.ref, { lengthM: lengthM }));

                let offcutStock = run.offcutStockNumber || null;
                let offcutAction = run.offcutAction;
                let newOffcutWidth = run.offcutWidthMm;
                let reviewToken = null;
                if (offcutDoc) {
                    const offcutUpdate = { lengthTotal: lengthM, lengthRemaining: lengthM };
                    const reviewUpdate = { lengthM: lengthM };
                    if (scrapOffcut) {
                        // Too narrow after all: scrapped. Its label stays on the scrap, so it isn't reused.
                        offcutAction = 'scrapped';
                        offcutStock = null;
                        newOffcutWidth = offcutWidthMm;
                        Object.assign(offcutUpdate, { widthMm: offcutWidthMm, status: 'discarded', reviewStatus: DB.OFFCUT_REVIEW.DISCARDED });
                        Object.assign(reviewUpdate, { widthMm: offcutWidthMm, status: DB.OFFCUT_REVIEW.DISCARDED, decidedAt: now, cancelledByRedo: true });
                    } else if (widthChanges) {
                        newOffcutWidth = offcutWidthMm;
                        if (existingStock) {
                            offcutStock = existingStock;
                        } else {
                            const count = counterDoc.exists ? counterDoc.data().next : 1;
                            offcutStock = DB.offcutStockNumber(offcutWidthMm, count);
                            tx.set(counterRef, { next: count + 1 }, { merge: true });
                        }
                        Object.assign(offcutUpdate, { widthMm: offcutWidthMm, stockNumber: offcutStock });
                        Object.assign(reviewUpdate, { widthMm: offcutWidthMm, stockNumber: offcutStock });
                    }
                    tx.update(offcutRef, offcutUpdate);
                    if (reviewDoc) {
                        tx.update(reviewRef, reviewUpdate);
                        // Still waiting for an answer: the caller sends the reviewer the corrected details
                        if (!scrapOffcut) reviewToken = reviewRef.id;
                    }
                }

                tx.update(runRef, {
                    lengthM: lengthM,
                    lengthBefore: thisBefore,
                    lengthAfter: thisAfter,
                    offcutWidthMm: newOffcutWidth,
                    offcutAction: offcutAction,
                    offcutStockNumber: offcutStock,
                    redos: firebase.firestore.FieldValue.arrayUnion({
                        at: new Date().toISOString(),
                        by: userEmail || null,
                        reason: reason.trim(),
                        from: { lengthM: run.lengthM, offcutWidthMm: run.offcutWidthMm || null },
                        to: { lengthM: lengthM, offcutWidthMm: newOffcutWidth || null }
                    }),
                    lastRedoAt: now
                });

                tx.update(masterRef, {
                    lengthRemaining: remaining,
                    status: remaining === 0 ? 'used_up' : 'slit'
                });

                return {
                    runNumber: run.runNumber,
                    remaining: remaining,
                    offcutAction: offcutAction,
                    offcutWidth: newOffcutWidth,
                    offcutStockNumber: offcutStock,
                    offcutLabelNo: check.offcut ? check.offcut.labelNo : null,
                    reviewToken: reviewToken
                };
            });
        }
    },

    // QR Code Operations
    qrCodes: {
        // Get all QR codes
        async getAll() {
            try {
                const db = DB._getDB();
                console.log('📋 Fetching all QR codes from Firestore...');
                const snapshot = await db.collection('qrCodes').get();
                const codes = snapshot.docs.map(doc => DB._docToObject(doc));
                console.log(`✅ Retrieved ${codes.length} QR codes:`, codes);
                return codes;
            } catch (error) {
                console.error('❌ Error getting QR codes:', error);
                console.error('Error details:', {
                    message: error.message,
                    code: error.code,
                    stack: error.stack
                });
                return [];
            }
        },

        // Get QR code by value
        async getByValue(qrValue) {
            try {
                const db = DB._getDB();
                console.log('🔍 Searching for QR code with value:', qrValue);
                const snapshot = await db.collection('qrCodes').where('qrValue', '==', qrValue).limit(1).get();
                console.log('🔍 Query result:', {
                    empty: snapshot.empty,
                    size: snapshot.size,
                    docs: snapshot.docs.map(doc => ({ id: doc.id, data: doc.data() }))
                });
                if (snapshot.empty) {
                    console.log('⚠️ No QR code found with value:', qrValue);
                    // Try to get all QR codes to see what we have
                    const allQRCodes = await db.collection('qrCodes').get();
                    console.log('📋 All QR codes in database:', allQRCodes.docs.map(doc => ({
                        id: doc.id,
                        qrValue: doc.data().qrValue,
                        lotNumber: doc.data().lotNumber,
                        stockNumber: doc.data().stockNumber
                    })));
                    return null;
                }
                const result = DB._docToObject(snapshot.docs[0]);
                console.log('✅ Found QR code:', result);
                return result;
            } catch (error) {
                console.error('❌ Error getting QR code by value:', error);
                console.error('Error details:', {
                    message: error.message,
                    code: error.code,
                    stack: error.stack
                });
                return null;
            }
        },

        // Create QR code record
        async create(data) {
            try {
                const db = DB._getDB();
                const newCode = {
                    qrValue: data.qrValue,
                    lotNumber: data.lotNumber,
                    stockNumber: data.stockNumber,
                    qrUrl: data.qrUrl || null,  // Store QR code URL for printing
                    batchId: data.batchId || null,  // Store batch ID for grouping
                    createdAt: firebase.firestore.FieldValue.serverTimestamp()
                };
                
                const docRef = await db.collection('qrCodes').add(newCode);
                const saved = await docRef.get();
                const savedData = DB._docToObject(saved);
                
                console.log('✓ QR code created:', savedData);
                return savedData;
            } catch (error) {
                console.error('Error creating QR code:', error);
                throw new Error('Failed to save QR code: ' + error.message);
            }
        },

        // Update QR code fields by qrValue
        async update(qrValue, data) {
            try {
                const db = DB._getDB();
                const snapshot = await db.collection('qrCodes').where('qrValue', '==', qrValue).limit(1).get();
                if (snapshot.empty) {
                    return null;
                }
                await snapshot.docs[0].ref.update(data);
                const updated = await snapshot.docs[0].ref.get();
                return DB._docToObject(updated);
            } catch (error) {
                console.error('Error updating QR code:', error);
                throw error;
            }
        }
    },

    // Scan Event Operations
    scanEvents: {
        // Get all scan events
        async getAll() {
            try {
                const db = DB._getDB();
                const snapshot = await db.collection('scanEvents').get();
                return snapshot.docs.map(doc => DB._docToObject(doc));
            } catch (error) {
                console.error('Error getting scan events:', error);
                return [];
            }
        },

        // Create scan event
        async create(data) {
            try {
                const db = DB._getDB();
                const newEvent = {
                    qrValue: data.qrValue,
                    action: data.action,
                    childRollId: data.childRollId || null,
                    jobId: data.jobId || null,
                    department: data.department || null,
                    timestamp: firebase.firestore.FieldValue.serverTimestamp(),
                    userAgent: navigator.userAgent
                };
                
                const docRef = await db.collection('scanEvents').add(newEvent);
                const saved = await docRef.get();
                return DB._docToObject(saved);
            } catch (error) {
                console.error('Error creating scan event:', error);
                return null;
            }
        }
    },

    // Helper: Determine QR code stage
    async getQRStage(qrValue) {
        try {
            const masterRoll = await DB.masterRolls.getByQR(qrValue);
            
            if (!masterRoll) {
                const qrCode = await DB.qrCodes.getByValue(qrValue);
                if (qrCode) {
                    return 'stage1';
                }
                return 'not_found';
            }

            // Meter-tracked masters always open the slitting screen (it shows meters left or "used up")
            if (DB.isMeterTracked(masterRoll)) {
                return 'stage2';
            }

            // Old flow below: masters slit once before meter tracking
            if (masterRoll.status === 'registered') {
                const childRolls = await DB.childRolls.getByMasterQR(qrValue);
                if (childRolls.length === 0) {
                    return 'stage2';
                }
            }

            const availableRolls = await DB.childRolls.getAvailableByMasterQR(qrValue);
            if (availableRolls.length === 0) {
                return 'all_used';
            }

            return 'stage3';
        } catch (error) {
            console.error('Error getting QR stage:', error);
            return 'not_found';
        }
    },
    
    // Deleted Stock Numbers Operations
    deletedStockNumbers: {
        // Get all deleted stock numbers
        async getAll() {
            try {
                const db = DB._getDB();
                const snapshot = await db.collection('deletedStockNumbers').get();
                return snapshot.docs.map(doc => DB._docToObject(doc));
            } catch (error) {
                console.error('Error getting deleted stock numbers:', error);
                return [];
            }
        },
        
        // Get deleted stock number by stock number
        async getByStockNumber(stockNumber) {
            try {
                const db = DB._getDB();
                const snapshot = await db.collection('deletedStockNumbers')
                    .where('stockNumber', '==', stockNumber)
                    .limit(1)
                    .get();
                if (snapshot.empty) return null;
                return DB._docToObject(snapshot.docs[0]);
            } catch (error) {
                console.error('Error getting deleted stock number:', error);
                return null;
            }
        },
        
        // Create (move to deleted)
        async create(data) {
            try {
                const db = DB._getDB();
                const deletedStock = {
                    stockNumber: data.stockNumber,
                    originalData: data.originalData, // Store all related data
                    deletedAt: firebase.firestore.FieldValue.serverTimestamp(),
                    deletedBy: data.deletedBy || 'user'
                };
                
                const docRef = await db.collection('deletedStockNumbers').add(deletedStock);
                const saved = await docRef.get();
                const savedData = DB._docToObject(saved);
                
                console.log('✓ Stock number moved to deleted:', savedData);
                return savedData;
            } catch (error) {
                console.error('Error creating deleted stock number:', error);
                throw new Error('Failed to delete stock number: ' + error.message);
            }
        },
        
        // Restore (delete from deleted collection and restore original data)
        async restore(stockNumber) {
            try {
                const db = DB._getDB();
                const deleted = await this.getByStockNumber(stockNumber);
                if (!deleted) {
                    throw new Error('Deleted stock number not found');
                }
                
                // Restore original data
                if (deleted.originalData) {
                    // Restore master rolls if they existed
                    if (deleted.originalData.masterRolls && deleted.originalData.masterRolls.length > 0) {
                        const batch = db.batch();
                        deleted.originalData.masterRolls.forEach(roll => {
                            const rollRef = db.collection('masterRolls').doc();
                            batch.set(rollRef, roll);
                        });
                        await batch.commit();
                    }
                    
                    // Restore QR codes if they existed
                    if (deleted.originalData.qrCodes && deleted.originalData.qrCodes.length > 0) {
                        const batch = db.batch();
                        deleted.originalData.qrCodes.forEach(qr => {
                            const qrRef = db.collection('qrCodes').doc();
                            batch.set(qrRef, qr);
                        });
                        await batch.commit();
                    }
                }
                
                // Remove from deleted collection
                const snapshot = await db.collection('deletedStockNumbers')
                    .where('stockNumber', '==', stockNumber)
                    .get();
                const batch = db.batch();
                snapshot.docs.forEach(doc => batch.delete(doc.ref));
                await batch.commit();
                
                console.log('✓ Stock number restored:', stockNumber);
                return true;
            } catch (error) {
                console.error('Error restoring stock number:', error);
                throw new Error('Failed to restore stock number: ' + error.message);
            }
        },
        
        // Permanently delete (remove from deleted collection)
        async permanentlyDelete(stockNumber) {
            try {
                const db = DB._getDB();
                const snapshot = await db.collection('deletedStockNumbers')
                    .where('stockNumber', '==', stockNumber)
                    .get();
                const batch = db.batch();
                snapshot.docs.forEach(doc => batch.delete(doc.ref));
                await batch.commit();
                
                console.log('✓ Stock number permanently deleted:', stockNumber);
                return true;
            } catch (error) {
                console.error('Error permanently deleting stock number:', error);
                throw new Error('Failed to permanently delete stock number: ' + error.message);
            }
        }
    }
};
