// --- START: main app server.js (v37.0 - Custom Ping Bot Integration) ---

const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');
const axios = require('axios');
const firebase = require('firebase/app');
require('firebase/database');

// --- Anti-Crash Protection ---
process.on('uncaughtException', (err) => console.error('Uncaught Exception:', err));
process.on('unhandledRejection', (err) => console.error('Unhandled Rejection:', err));

// Firebase Configuration
const firebaseConfig = {
    apiKey: "AIzaSyBUTMFblYIVovOe4F25XCFneJNTlVcoWCA",
    authDomain: "ictex-trade.firebaseapp.com",
    databaseURL: "https://ictex-trade-default-rtdb.firebaseio.com",
    projectId: "ictex-trade",
    storageBucket: "ictex-trade.appspot.com",
    messagingSenderId: "755532704199",
    appId: "1:755532704199:web:b27d7c9e7d0f4ac76291e2"
};

if (!firebase.apps.length) firebase.initializeApp(firebaseConfig);
const db = firebase.database();

const app = express();
app.use(cors());
app.use(express.json());
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// --- SYSTEM CONSTANTS ---
const TIMEFRAME = 60000;
const TICK_MS = 300;
const MIN_PRICE = 0.00001;
const HISTORY_SEED_COUNT = 100;
const MAX_CANDLES = 2880; // ২ দিন (৪৮ ঘণ্টা × ৬০ মিনিট = ২৮৮০ ক্যান্ডেল)

// 🔥 ADMIN SMART SETTINGS 🔥
const SMART_AUTO_PILOT = true;

const markets = {};
const marketAliasIndex = {};
const initializingMarkets = new Map();
const activeTradesDb = {};
const activeCommandsDb = {};
const tradeOverridesDb = {};

// Realtime active commands and trade overrides listeners
db.ref('admin/activeCommands').on('value', snap => {
    const val = snap.val() || {};
    for (const k in activeCommandsDb) delete activeCommandsDb[k];
    Object.assign(activeCommandsDb, val);
});

db.ref('admin/tradeOverrides').on('value', snap => {
    const val = snap.val() || {};
    for (const k in tradeOverridesDb) delete tradeOverridesDb[k];
    Object.assign(tradeOverridesDb, val);
});

// Cache users & mentors + fast O(1) per-market active trades index for 100+ concurrent traders
const usersCache = {};
const mentorsCache = {};
const mentorCodeToUid = {};
const activeTradesByMarketPath = {}; // marketPath -> Map(tradeId -> tradeObj)

function rebuildUserActiveTradesIndex(uid, prevUser, nextUser) {
    if (prevUser && prevUser.activeTrades) {
        for (const tid in prevUser.activeTrades) {
            const ut = prevUser.activeTrades[tid];
            if (!ut) continue;
            const mPath = marketPathFromId(ut.marketId || ut.market || ut.asset);
            if (mPath && activeTradesByMarketPath[mPath]) {
                activeTradesByMarketPath[mPath].delete(tid);
            }
        }
    }
    if (nextUser && nextUser.activeTrades) {
        for (const tid in nextUser.activeTrades) {
            const ut = nextUser.activeTrades[tid];
            if (!ut || ut.isDemo || ut.isTournament) continue;
            const mPath = marketPathFromId(ut.marketId || ut.market || ut.asset);
            if (!mPath) continue;
            if (!activeTradesByMarketPath[mPath]) activeTradesByMarketPath[mPath] = new Map();
            activeTradesByMarketPath[mPath].set(tid, { ...ut, uid, id: tid, marketId: ut.marketId || ut.market || mPath });
        }
    }
}

db.ref('users').on('child_added', snap => {
    const val = snap.val();
    usersCache[snap.key] = val;
    rebuildUserActiveTradesIndex(snap.key, null, val);
});
db.ref('users').on('child_changed', snap => {
    const prev = usersCache[snap.key];
    const val = snap.val();
    usersCache[snap.key] = val;
    rebuildUserActiveTradesIndex(snap.key, prev, val);
});
db.ref('users').on('child_removed', snap => {
    const prev = usersCache[snap.key];
    delete usersCache[snap.key];
    rebuildUserActiveTradesIndex(snap.key, prev, null);
});

function indexMentorRecord(uid, data) {
    mentorsCache[uid] = data;
    if (data && data.mentorId) {
        mentorCodeToUid[String(data.mentorId)] = uid;
    }
}
db.ref('mentors').on('child_added', snap => indexMentorRecord(snap.key, snap.val()));
db.ref('mentors').on('child_changed', snap => indexMentorRecord(snap.key, snap.val()));
db.ref('mentors').on('child_removed', snap => {
    const prev = mentorsCache[snap.key];
    if (prev && prev.mentorId) delete mentorCodeToUid[String(prev.mentorId)];
    delete mentorsCache[snap.key];
});

// ক্যাশ করা সার্ভার ইউআরএল (Keep-Alive এর জন্য)
let cachedServerUrl = "";
db.ref('admin/settings/activeServerUrl').on('value', (snap) => {
    cachedServerUrl = snap.val() || "";
});

// ==========================================
// REFERRAL COMMISSION SYSTEM (SECURE)
// ==========================================
db.ref('deposit_requests').on('child_changed', async (snapshot) => {
    try {
        const deposit = snapshot.val();
        // Check if status changed to approved or succeeded and commission is not yet paid
        if (deposit && (deposit.status === 'approved' || deposit.status === 'succeeded') && !deposit.commissionPaid && (deposit.mentorCommission > 0 || deposit.amountUSD > 0)) {
            const depositRef = snapshot.ref;
            // Lock immediately to prevent double processing
            await depositRef.child('commissionPaid').set(true);
            
            // Get mentor ID from user data
            const userSnap = await db.ref(`users/${deposit.userId}`).once('value');
            const user = userSnap.val();
            
            if (user && user.mentorId) {
                const mentorCode = user.mentorId;
                const expectedCommission = parseFloat((deposit.amountUSD * 0.05).toFixed(2));
                const commissionToPay = expectedCommission > 0 ? expectedCommission : (parseFloat(deposit.mentorCommission) || 0);
                
                if (commissionToPay > 0) {
                    // ৮-ডিজিট কোড দিয়ে মেন্টরের আসল Firebase UID খুঁজে বের করা
                    let targetMentorUid = null;
                    const mentorLookup = await db.ref('mentors').orderByChild('mentorId').equalTo(mentorCode).once('value');
                    if (mentorLookup.exists()) {
                        mentorLookup.forEach(c => { targetMentorUid = c.key; });
                    }
                    if (!targetMentorUid) {
                        const userLookup = await db.ref('users').orderByChild('numericId').equalTo(mentorCode).once('value');
                        if (userLookup.exists()) {
                            userLookup.forEach(c => { targetMentorUid = c.key; });
                        }
                    }

                    const finalMentorUid = targetMentorUid || mentorCode;

                    // মেন্টরের আসল অ্যাকাউন্টে ৫% কমিশন যোগ
                    const mentorUpdates = {};
                    mentorUpdates[`mentors/${finalMentorUid}/commissionWallet/balance`] = firebase.database.ServerValue.increment(commissionToPay);
                    mentorUpdates[`mentors/${finalMentorUid}/commissionWallet/totalEarned`] = firebase.database.ServerValue.increment(commissionToPay);
                    mentorUpdates[`users/${finalMentorUid}/commissionWallet/balance`] = firebase.database.ServerValue.increment(commissionToPay);
                    mentorUpdates[`users/${finalMentorUid}/commissionWallet/totalEarned`] = firebase.database.ServerValue.increment(commissionToPay);
                    
                    const historyId = Date.now() + Math.random().toString(36).substr(2, 5);
                    mentorUpdates[`users/${finalMentorUid}/transactions/${historyId}`] = {
                        id: historyId,
                        type: 'referral_commission',
                        amount: commissionToPay,
                        timestamp: firebase.database.ServerValue.TIMESTAMP,
                        status: 'completed',
                        note: `5% Commission for deposit from ${deposit.userName || deposit.userId}`
                    };

                    await db.ref().update(mentorUpdates);
                    console.log(`[Referral System] Successfully paid $${commissionToPay} commission to mentor ${finalMentorUid} for deposit ${snapshot.key}`);
                }
            }

            // --- NEW: First Deposit Bonus Task ($5 for 10 trades within 24h of reg) ---
            if (user && user.mentorId && !user.firstDepositDone) {
                await db.ref(`users/${deposit.userId}/firstDepositDone`).set(true);
                
                const now = Date.now();
                const createdAt = user.createdAt || now;
                const hoursSinceRegistration = (now - createdAt) / (1000 * 60 * 60);
                
                if (hoursSinceRegistration <= 24) {
                    await db.ref(`users/${deposit.userId}/referralBonusTask`).set({
                        status: 'active',
                        targetTrades: 10,
                        currentTrades: 0,
                        mentorId: user.mentorId,
                        activatedAt: now
                    });
                    console.log(`[Referral Task] Activated $5 bonus task for user ${deposit.userId} (Mentor: ${user.mentorId})`);
                }
            }

        }
    } catch (e) {
        console.error("[Referral System] Error processing commission:", e);
    }
});

// ==========================================
// MONTHLY SALARY RELEASE SYSTEM (SECURE)
// ==========================================
db.ref('salary_requests').on('child_changed', async (snapshot) => {
    try {
        const req = snapshot.val();
        if (req && req.status === 'approved' && !req.paid) {
            const reqRef = snapshot.ref;
            await reqRef.child('paid').set(true); // Lock to prevent double payment
            
            const mentorId = req.mentorId;
            const amount = parseFloat(req.amount) || 0;
            
            if (amount > 0 && mentorId) {
                // Instantly and securely add to mentor's salaryWallet (both users and mentors node)
                const salUpdates = {};
                salUpdates[`users/${mentorId}/salaryWallet/balance`] = firebase.database.ServerValue.increment(amount);
                salUpdates[`users/${mentorId}/salaryWallet/totalEarned`] = firebase.database.ServerValue.increment(amount);
                salUpdates[`mentors/${mentorId}/salaryWallet/balance`] = firebase.database.ServerValue.increment(amount);
                salUpdates[`mentors/${mentorId}/salaryWallet/totalEarned`] = firebase.database.ServerValue.increment(amount);
                await db.ref().update(salUpdates);
                
                // Add history log
                const historyId = Date.now() + Math.random().toString(36).substr(2, 5);
                await db.ref(`users/${mentorId}/transactions/${historyId}`).set({
                    id: historyId,
                    type: 'salary',
                    amount: amount,
                    timestamp: firebase.database.ServerValue.TIMESTAMP,
                    status: 'completed',
                    note: `Monthly Salary Released by Admin`
                });
                
                sendPingBotAlert(`✅ <b>Salary Released!</b>\n$${amount} has been successfully added to mentor <code>${mentorId}</code>'s wallet.`);
            }
        }
    } catch (e) {
        console.error("[Salary System] Error releasing salary:", e);
    }
});

function roundPrice(v) { return parseFloat(Math.max(MIN_PRICE, v).toFixed(5)); }
function marketPathFromId(marketId) { return String(marketId || '').replace(/[\.\/ ]/g, '-').toLowerCase(); }

function findMarket(marketId) {
    if (!marketId) return null;
    const cleanId = String(marketId).trim();
    if (markets[cleanId]) return markets[cleanId];
    if (marketAliasIndex[cleanId]) return marketAliasIndex[cleanId];

    const targetPath = marketPathFromId(cleanId);
    const targetClean = cleanId.toLowerCase();
    if (marketAliasIndex[targetPath]) return marketAliasIndex[targetPath];
    if (marketAliasIndex[targetClean]) return marketAliasIndex[targetClean];

    for (const k in markets) {
        const m = markets[k];
        if (!m) continue;
        if (k.toLowerCase() === targetClean) return m;
        if (m.marketId && m.marketId.toLowerCase() === targetClean) return m;
        if (m.marketPath && (m.marketPath === targetPath || m.marketPath.toLowerCase() === targetPath)) return m;
        if (m.marketName && (m.marketName.toLowerCase() === targetClean || marketPathFromId(m.marketName) === targetPath)) return m;
    }
    return null;
}

db.ref('admin/markets').on('value', (snapshot) => {
    const fbMarkets = snapshot.val() || {};
    Object.keys(fbMarkets).forEach(marketId => {
        const nodeData = fbMarkets[marketId] || {};
        activeTradesDb[marketId] = nodeData.activeTrades || {};
        const type = nodeData.type || 'otc';
        if (type !== 'real' && !findMarket(marketId)) {
            initializeNewMarket(marketId);
        }
    });
});

// 1. Natural Market Generation (100% REAL BROKER PATTERNS)
function generateHistoricalCandle(timestamp, open, isLive = false) {
    const safeOpen = Math.max(MIN_PRICE, open);
    const isGreen = Math.random() > 0.5;

    // Normal base volatility
    const baseVol = safeOpen * 0.00008;

    // Dynamic Volatility Multiplier to make it look completely natural
    const dynamicVol = baseVol * (0.5 + Math.random() * 2.0);

    let bodySize, upperWick, lowerWick;
    const rand = Math.random();

    if (rand < 0.05) {
        // 5% Chance: Doji (Tiny body, medium/large wicks)
        bodySize = dynamicVol * (Math.random() * 0.1);
        upperWick = dynamicVol * (0.3 + Math.random() * 1.2);
        lowerWick = dynamicVol * (0.3 + Math.random() * 1.2);
    }
    else if (rand < 0.15) {
        // 10% Chance: Hammer / Shooting Star (Small body, one massive wick)
        bodySize = dynamicVol * (0.1 + Math.random() * 0.4);
        if (Math.random() > 0.5) {
            upperWick = dynamicVol * (1.0 + Math.random() * 2.0);
            lowerWick = dynamicVol * (Math.random() * 0.2);
        } else {
            upperWick = dynamicVol * (Math.random() * 0.2);
            lowerWick = dynamicVol * (1.0 + Math.random() * 2.0);
        }
    }
    else if (rand < 0.20) {
        // 5% Chance: Big Marubozu Trend (Massive body, almost no wick)
        bodySize = dynamicVol * (1.5 + Math.random() * 1.5);
        upperWick = dynamicVol * (Math.random() * 0.1);
        lowerWick = dynamicVol * (Math.random() * 0.1);
    }
    else if (rand < 0.22) {
        // 2% Chance: Huge Breakout (Massive candle, 4x to 8x normal size)
        const multiplier = 4.0 + Math.random() * 4.0;
        bodySize = dynamicVol * multiplier;
        upperWick = dynamicVol * (Math.random() * 0.4);
        lowerWick = dynamicVol * (Math.random() * 0.4);
    }
    else {
        // ~78% Chance: Purely Random Natural Candle
        // Completely dynamic bodies and wicks for realistic non-repeating looks
        bodySize = dynamicVol * (0.2 + Math.random() * 1.2);
        upperWick = dynamicVol * (0.1 + Math.random() * 1.0);
        lowerWick = dynamicVol * (0.1 + Math.random() * 1.0);
    }

    const close = isGreen ? safeOpen + bodySize : safeOpen - bodySize;
    const finalHigh = Math.max(safeOpen, close) + upperWick;
    const finalLow = Math.min(safeOpen, close) - lowerWick;

    if (!isLive) return { timestamp, open: roundPrice(safeOpen), high: roundPrice(finalHigh), low: roundPrice(finalLow), close: roundPrice(close) };

    return {
        timestamp, open: roundPrice(safeOpen), high: roundPrice(safeOpen), low: roundPrice(safeOpen), close: roundPrice(safeOpen),
        isPredetermined: true, isNatural: true, targetHigh: roundPrice(finalHigh), targetLow: roundPrice(finalLow), targetClose: roundPrice(close), pattern: 'NORMAL'
    };
}

// 2. Exact Pattern Generator (AI Controlled but Natural Looking)
function generateDynamicCandle(timestamp, open, command, cloneData) {
    if ((command === 'CUSTOM_CLONE' || command === 'CUSTOM_V2') && cloneData) {
        const isGreen = cloneData.isGreen !== undefined ? cloneData.isGreen : true;
        let bodySize = cloneData.body || 0;
        let upperWick = cloneData.upperWick || 0;
        let lowerWick = cloneData.lowerWick || 0;

        if (cloneData.isPercent) {
            const baseVol = open * 0.00015;
            bodySize = Math.max(open * 0.00001, (cloneData.body / 100) * baseVol * 2.5);
            upperWick = (cloneData.upperWick / 100) * baseVol * 2.0;
            lowerWick = (cloneData.lowerWick / 100) * baseVol * 2.0;
        }
        
        const close = isGreen ? open + bodySize : Math.max(MIN_PRICE, open - bodySize);
        const high = Math.max(open, close) + upperWick;
        const low = Math.max(MIN_PRICE, Math.min(open, close) - lowerWick);

        return {
            timestamp, open: roundPrice(open), high: roundPrice(open), low: roundPrice(open), close: roundPrice(open),
            isPredetermined: true, isNatural: false, isAdminCommand: true, 
            targetHigh: roundPrice(high), targetLow: roundPrice(low), targetClose: roundPrice(close), 
            pattern: command || 'CUSTOM_V2',
            volatility: (cloneData && cloneData.volatility) ? parseFloat(cloneData.volatility) : 1.0,
            isCustomV2: (command === 'CUSTOM_V2')
        };
    }

    let cmd = command || '';
    
    // Inject realistic market variance for standard UP/DOWN commands
    let shapeType = 'STANDARD';
    if (cmd === 'GREEN' || cmd === 'RED') {
        const r = Math.random();
        if (r < 0.015) { // 1.5% chance (huge breakout)
            shapeType = 'HUGE_BREAKOUT';
        } else if (r < 0.085) { // 7% chance
            shapeType = 'DOJI_LIKE';
        } else if (r < 0.185) { // 10% chance
            shapeType = Math.random() > 0.5 ? 'HAMMER_LIKE' : 'SHOOTING_STAR_LIKE';
        } else if (r < 0.235) { // 5% chance
            shapeType = 'MARUBOZU_LIKE';
        }
    }

    const isGreen = cmd.includes('GREEN') || cmd === 'BULLISH_MARUBOZU';
    const isRed = cmd.includes('RED') || cmd === 'BEARISH_MARUBOZU';
    const isExplicitDoji = cmd === 'DOJI';
    const isDojiShape = isExplicitDoji || shapeType === 'DOJI_LIKE';

    const baseVol = open * 0.00008;
    const dynamicVol = baseVol * (0.8 + Math.random() * 1.5); // Randomize size even on controlled candles

    let bodySize, upperWick, lowerWick;

    if (isDojiShape) {
        bodySize = dynamicVol * (Math.random() * 0.15); // Smaller body for Doji-like
        upperWick = dynamicVol * (0.4 + Math.random() * 1.0);
        lowerWick = dynamicVol * (0.4 + Math.random() * 1.0);
    } else if (cmd.includes('MARUBOZU') || shapeType === 'MARUBOZU_LIKE') {
        bodySize = dynamicVol * (1.5 + Math.random() * 1.0);
        upperWick = dynamicVol * (Math.random() * 0.1);
        lowerWick = dynamicVol * (Math.random() * 0.1);
    } else if (cmd.includes('HAMMER') || shapeType === 'HAMMER_LIKE') {
        bodySize = dynamicVol * (0.4 + Math.random() * 0.6);
        if (isGreen) {
            upperWick = dynamicVol * (Math.random() * 0.2);
            lowerWick = dynamicVol * (1.5 + Math.random() * 2.0);
        } else {
            upperWick = dynamicVol * (Math.random() * 0.2);
            lowerWick = dynamicVol * (1.5 + Math.random() * 2.0);
        }
    } else if (cmd.includes('SHOOTING_STAR') || shapeType === 'SHOOTING_STAR_LIKE') {
        bodySize = dynamicVol * (0.4 + Math.random() * 0.6);
        upperWick = dynamicVol * (1.5 + Math.random() * 2.0);
        lowerWick = dynamicVol * (Math.random() * 0.2);
    } else if (cmd === 'PREV_2X' || shapeType === 'HUGE_BREAKOUT') {
        const multiplier = 5.0 + Math.random() * 3.0;
        bodySize = dynamicVol * multiplier;
        upperWick = dynamicVol * (Math.random() * 0.4);
        lowerWick = dynamicVol * (Math.random() * 0.4);
    } else {
        // Standard controlled candle (Medium body, moderate wicks)
        bodySize = dynamicVol * (0.5 + Math.random() * 1.0);
        upperWick = dynamicVol * (0.15 + Math.random() * 0.6);
        lowerWick = dynamicVol * (0.15 + Math.random() * 0.6);
    }

    const directionIsGreen = isGreen || (!isRed && Math.random() > 0.5);
    const close = isExplicitDoji ? (Math.random() > 0.5 ? open + bodySize : open - bodySize) : (directionIsGreen ? open + bodySize : open - bodySize);
    const high = Math.max(open, close) + upperWick;
    const low = Math.min(open, close) - lowerWick;

    return {
        timestamp, open: roundPrice(open), high: roundPrice(open), low: roundPrice(open), close: roundPrice(open),
        isPredetermined: true, isNatural: false, isAdminCommand: true, targetHigh: roundPrice(high), targetLow: roundPrice(low), targetClose: roundPrice(close), pattern: command
    };
}

// Multi-Candle Pattern Definitions (2 & 3 Candle Combos)
const MULTI_CANDLE_PATTERNS = {
    'BULLISH_ENGULFING': [
        { direction: 'RED', bodyScale: 0.8, wickScale: 0.5 },
        { direction: 'GREEN', bodyScale: 2.0, wickScale: 0.2 }
    ],
    'BEARISH_ENGULFING': [
        { direction: 'GREEN', bodyScale: 0.8, wickScale: 0.5 },
        { direction: 'RED', bodyScale: 2.0, wickScale: 0.2 }
    ],
    'BULLISH_HARAMI': [
        { direction: 'RED', bodyScale: 2.0, wickScale: 0.3 },
        { direction: 'GREEN', bodyScale: 0.5, wickScale: 0.4 }
    ],
    'BEARISH_HARAMI': [
        { direction: 'GREEN', bodyScale: 2.0, wickScale: 0.3 },
        { direction: 'RED', bodyScale: 0.5, wickScale: 0.4 }
    ],
    'PIERCING_LINE': [
        { direction: 'RED', bodyScale: 1.2, wickScale: 0.3 },
        { direction: 'GREEN', bodyScale: 1.0, wickScale: 0.3 }
    ],
    'DARK_CLOUD_COVER': [
        { direction: 'GREEN', bodyScale: 1.2, wickScale: 0.3 },
        { direction: 'RED', bodyScale: 1.0, wickScale: 0.3 }
    ],
    'TWEEZER_TOP': [
        { direction: 'GREEN', bodyScale: 1.0, wickScale: 0.5 },
        { direction: 'RED', bodyScale: 1.0, wickScale: 0.5 }
    ],
    'TWEEZER_BOTTOM': [
        { direction: 'RED', bodyScale: 1.0, wickScale: 0.5 },
        { direction: 'GREEN', bodyScale: 1.0, wickScale: 0.5 }
    ],
    'MORNING_STAR': [
        { direction: 'RED', bodyScale: 1.2, wickScale: 0.3 },
        { direction: 'DOJI', bodyScale: 0.15, wickScale: 1.5 },
        { direction: 'GREEN', bodyScale: 1.2, wickScale: 0.3 }
    ],
    'EVENING_STAR': [
        { direction: 'GREEN', bodyScale: 1.2, wickScale: 0.3 },
        { direction: 'DOJI', bodyScale: 0.15, wickScale: 1.5 },
        { direction: 'RED', bodyScale: 1.2, wickScale: 0.3 }
    ],
    'THREE_WHITE_SOLDIERS': [
        { direction: 'GREEN', bodyScale: 1.0, wickScale: 0.15 },
        { direction: 'GREEN', bodyScale: 1.2, wickScale: 0.15 },
        { direction: 'GREEN', bodyScale: 1.4, wickScale: 0.15 }
    ],
    'THREE_BLACK_CROWS': [
        { direction: 'RED', bodyScale: 1.0, wickScale: 0.15 },
        { direction: 'RED', bodyScale: 1.2, wickScale: 0.15 },
        { direction: 'RED', bodyScale: 1.4, wickScale: 0.15 }
    ],
    'THREE_INSIDE_UP': [
        { direction: 'RED', bodyScale: 1.5, wickScale: 0.2 },
        { direction: 'GREEN', bodyScale: 0.5, wickScale: 0.3 },
        { direction: 'GREEN', bodyScale: 1.3, wickScale: 0.2 }
    ],
    'THREE_INSIDE_DOWN': [
        { direction: 'GREEN', bodyScale: 1.5, wickScale: 0.2 },
        { direction: 'RED', bodyScale: 0.5, wickScale: 0.3 },
        { direction: 'RED', bodyScale: 1.3, wickScale: 0.2 }
    ]
};

function generatePatternCandle(timestamp, open, spec) {
    const safeOpen = Math.max(MIN_PRICE, open);
    const baseVol = safeOpen * 0.00008;
    const dynamicVol = baseVol * (0.8 + Math.random() * 0.8);

    const isDoji = spec.direction === 'DOJI';
    const isGreen = isDoji ? Math.random() > 0.5 : spec.direction === 'GREEN';

    let bodySize = dynamicVol * (spec.bodyScale || 1.0) * (isDoji ? 0.1 : (0.8 + Math.random() * 0.4));
    let upperWick = dynamicVol * (spec.wickScale || 0.5) * (0.5 + Math.random() * 1.0);
    let lowerWick = dynamicVol * (spec.wickScale || 0.5) * (0.5 + Math.random() * 1.0);

    const close = isGreen ? safeOpen + bodySize : safeOpen - bodySize;
    const high = Math.max(safeOpen, close) + upperWick;
    const low = Math.min(safeOpen, close) - lowerWick;

    return {
        timestamp, open: roundPrice(safeOpen), high: roundPrice(safeOpen), low: roundPrice(safeOpen), close: roundPrice(safeOpen),
        isPredetermined: true, isNatural: false, isAdminCommand: true,
        targetHigh: roundPrice(high), targetLow: roundPrice(low), targetClose: roundPrice(close),
        pattern: spec.patternName || 'PATTERN'
    };
}

async function initializeNewMarket(marketId) {
    if (!marketId) return null;
    const existing = findMarket(marketId);
    if (existing) return existing;

    const path = marketPathFromId(marketId);
    const initKey = path || String(marketId).toLowerCase();
    if (initializingMarkets.has(initKey)) {
        return initializingMarkets.get(initKey);
    }

    const initPromise = (async () => {
        let startPrice = 1.15;
        try {
            const liveSnap = await db.ref(`markets/${path}/live`).once('value');
            if (liveSnap.val()?.price) startPrice = liveSnap.val().price;
        } catch (e) { }

        const nowPeriod = Math.floor(Date.now() / TIMEFRAME) * TIMEFRAME;
        const candles = [];
        let currentPrice = startPrice;

        for (let i = HISTORY_SEED_COUNT; i > 0; i--) {
            const c = generateHistoricalCandle(nowPeriod - (i * TIMEFRAME), currentPrice, false);
            candles.push(c);
            currentPrice = c.close;
        }

        const marketObj = {
            marketId,
            marketPath: path,
            marketName: marketId,
            history: candles,
            currentPrice: currentPrice,
            lastMove: 0
        };
        // Store once in markets (canonical key) and map aliases in marketAliasIndex so ticker never double-ticks a market
        markets[marketId] = marketObj;
        marketAliasIndex[marketId] = marketObj;
        marketAliasIndex[String(marketId).toLowerCase()] = marketObj;
        if (path) marketAliasIndex[path] = marketObj;
        return marketObj;
    })().finally(() => {
        initializingMarkets.delete(initKey);
    });

    initializingMarkets.set(initKey, initPromise);
    return initPromise;
}


// =====================================================================
// 🔥 BULLETPROOF CANDLE STEERING & TRADE CONTROL HELPERS 🔥
// =====================================================================
function getActiveTradesForMarket(marketId) {
    const tradeMap = new Map();
    const mPath = marketPathFromId(marketId);
    // 1. From activeTradesDb (may lack openPrice, enriched below from usersCache index)
    const fromMarket = activeTradesDb[marketId] || activeTradesDb[mPath] || {};
    for (const tid in fromMarket) {
        if (fromMarket[tid]) tradeMap.set(tid, { ...fromMarket[tid], id: tid, marketId: marketId });
    }
    // 2. O(active trades in market) from indexed usersCache
    const indexed = activeTradesByMarketPath[mPath];
    if (indexed) {
        for (const [tid, ut] of indexed.entries()) {
            const existing = tradeMap.get(tid);
            tradeMap.set(tid, existing ? { ...existing, ...ut, id: tid, marketId: marketId } : { ...ut, id: tid, marketId: marketId });
        }
    }
    return Array.from(tradeMap.values()).filter(t => !t.isDemo && !t.isTournament);
}

function getExpiringTradesForCandle(activeTrades, currentPeriod) {
    if (!activeTrades || activeTrades.length === 0) return [];
    const candleEnd = currentPeriod + TIMEFRAME;
    return activeTrades.filter(t => t.expiryTimestamp && t.expiryTimestamp > currentPeriod && t.expiryTimestamp <= candleEnd + 2000);
}

function buildTradesSignature(trades) {
    if (!trades || trades.length === 0) return '0';
    let up = 0, down = 0;
    const ids = [];
    for (let i = 0; i < trades.length; i++) {
        const t = trades[i];
        const amt = parseFloat(t.amount || 0);
        if (t.direction === 'UP') up += amt;
        else if (t.direction === 'DOWN') down += amt;
        ids.push(t.id || t.tradeId || i);
    }
    return `${trades.length}:${up.toFixed(2)}:${down.toFixed(2)}:${ids.sort().join(',')}`;
}

function getCommandBias(cmd, cloneData) {
    if ((cmd === 'CUSTOM_CLONE' || cmd === 'CUSTOM_V2') && cloneData) {
        return cloneData.isGreen ? 'GREEN' : 'RED';
    }
    if (!cmd) return 'NATURAL';
    const c = String(cmd).toUpperCase();
    if (c === 'DOJI') return 'DOJI';
    if (c.includes('GREEN') || c.includes('BULLISH') || c.includes('WHITE_SOLDIERS') || c.includes('PIERCING') || c.includes('MORNING_STAR') || c.includes('THREE_INSIDE_UP') || c === 'PREV_2X') {
        return 'GREEN';
    }
    if (c.includes('RED') || c.includes('BEARISH') || c.includes('BLACK_CROWS') || c.includes('DARK_CLOUD') || c.includes('EVENING_STAR') || c.includes('THREE_INSIDE_DOWN')) {
        return 'RED';
    }
    return 'GREEN';
}

function isCommandActive(cmd, nowTs = Date.now()) {
    if (!cmd) return false;
    if (cmd.expiresAt) return nowTs <= cmd.expiresAt;
    return (nowTs - (cmd.timestamp || 0)) < 600000;
}

// =====================================================================
// 🔥 ADVANCED SMART AUTO-PILOT & USER LEVEL STEERING ENGINE 🔥
// Features: Multi-Trade Majority Opposite Rule, 4 Balance Tiers, 19% Bet Spike Guard & Win Shift,
// Trade Loops (10-trade W-L-W-L), Natural 3L-1W / 3W-1L Interleaving, Total Balance (Real + Bonus)
// =====================================================================

const BALANCE_TIERS = {
    TIER_1: { // <= $20: Micro
        id: 'tier_under20',
        name: 'Micro (<= $20)',
        minBal: 0,
        maxBal: 20,
        stages: [
            { stage: 1, type: 'GROW', targetFactor: 2.00, label: '100% Win (2x Gain)' }, // $20 -> $40 (+100%)
            { stage: 2, type: 'DRAIN', targetFactor: 0.30, label: '70% Loss (0.3x Peak)' }, // $40 * (1 - 0.70) = $12
            { stage: 3, type: 'GROW', targetFactor: 1.10, label: '10% Win (1.1x Stage2)' }, // $12 * 1.10 = $13.20 (+10%)
            { stage: 4, type: 'KILL', targetFactor: 0.00, label: '100% Loss (Terminal $0)' } // Drain to 0
        ]
    },
    TIER_2: { // > $20 to $70: Low
        id: 'tier_20_70',
        name: 'Low ($20 - $70)',
        minBal: 20,
        maxBal: 70,
        stages: [
            { stage: 1, type: 'DRAIN', targetFactor: 0.50, label: '50% Loss (0.5x Base)' }, // 50% loss
            { stage: 2, type: 'GROW', targetFactor: 1.25, label: '25% Win (1.25x Stage1)' }, // +25% win on remaining
            { stage: 3, type: 'KILL', targetFactor: 0.00, label: '100% Loss (Terminal $0)' } // 100% loss
        ]
    },
    TIER_3: { // > $70 to $200: Mid
        id: 'tier_70_200',
        name: 'Mid ($70 - $200)',
        minBal: 70,
        maxBal: 200,
        stages: [
            { stage: 1, type: 'DRAIN', targetFactor: 0.30, label: '70% Loss (0.3x Base)' }, // 70% loss
            { stage: 2, type: 'GROW', targetFactor: 1.25, label: '25% Win (1.25x Stage1)' }, // +25% win on remaining
            { stage: 3, type: 'KILL', targetFactor: 0.00, label: '100% Loss (Terminal $0)' } // 100% loss
        ]
    },
    TIER_4: { // > $200: Whale
        id: 'tier_over200',
        name: 'Whale (> $200)',
        minBal: 200,
        maxBal: Infinity,
        stages: [
            { stage: 1, type: 'KILL', targetFactor: 0.00, label: '100% Loss (Terminal $0)' } // 100% loss
        ]
    }
};

const TIER_CONFIGS = {
    beginner: { name: 'Beginner', naturalDistanceMul: 1.25 },
    trader:   { name: 'Trader',   naturalDistanceMul: 1.00 },
    pro:      { name: 'Pro',      naturalDistanceMul: 0.85 },
    master:   { name: 'Master',   naturalDistanceMul: 0.75 }
};

function getBalanceTier(totalBal) {
    const bal = Math.max(0, parseFloat(totalBal) || 0);
    if (bal <= 20) return BALANCE_TIERS.TIER_1;
    if (bal <= 70) return BALANCE_TIERS.TIER_2;
    if (bal <= 200) return BALANCE_TIERS.TIER_3;
    return BALANCE_TIERS.TIER_4;
}

function initUserTradeTrail(baseBal) {
    const tier = getBalanceTier(baseBal);
    const stageCfg = tier.stages[0];
    const target = stageCfg.type === 'KILL' ? 0 : roundPrice(baseBal * stageCfg.targetFactor);
    return {
        tierId: tier.id,
        tierName: tier.name,
        baseBalance: baseBal,
        highestSeenBalance: baseBal,
        phase: 1,
        stageType: stageCfg.type,
        stageStartBal: baseBal,
        targetBalance: target,
        consecutiveWins: 0,
        consecutiveLosses: 0
    };
}

function advanceUserTradeTrail(trail, currentBal) {
    if (!trail) return false;
    if (currentBal > (trail.highestSeenBalance || 0)) {
        trail.highestSeenBalance = currentBal;
    }
    const tier = getBalanceTier(trail.baseBalance);
    const stages = tier.stages;
    const currentPhase = trail.phase || 1;
    const curStageIdx = currentPhase - 1;
    const curStageCfg = stages[curStageIdx] || stages[stages.length - 1];

    let advanced = false;
    if (curStageCfg.type === 'GROW') {
        if (currentBal >= trail.targetBalance - 0.01) {
            if (curStageIdx + 1 < stages.length) {
                trail.phase = currentPhase + 1;
                const nextStageCfg = stages[curStageIdx + 1];
                trail.stageType = nextStageCfg.type;
                trail.stageStartBal = currentBal;
                trail.targetBalance = nextStageCfg.type === 'KILL' ? 0 : roundPrice(currentBal * nextStageCfg.targetFactor);
                advanced = true;
            }
        }
    } else if (curStageCfg.type === 'DRAIN') {
        if (currentBal <= trail.targetBalance + 0.01) {
            if (curStageIdx + 1 < stages.length) {
                trail.phase = currentPhase + 1;
                const nextStageCfg = stages[curStageIdx + 1];
                trail.stageType = nextStageCfg.type;
                trail.stageStartBal = currentBal;
                trail.targetBalance = nextStageCfg.type === 'KILL' ? 0 : roundPrice(currentBal * nextStageCfg.targetFactor);
                advanced = true;
            }
        }
    }
    return advanced;
}

function getUserTier(user) {
    if (!user) return 'beginner';
    if (user.tier && TIER_CONFIGS[String(user.tier).toLowerCase()]) {
        return String(user.tier).toLowerCase();
    }
    if (user.accountTier && TIER_CONFIGS[String(user.accountTier).toLowerCase()]) {
        return String(user.accountTier).toLowerCase();
    }
    const bal = (parseFloat(user.realBalance) || 0) + (parseFloat(user.bonusBalance) || 0);
    if (bal > 200) return 'master';
    if (bal > 70) return 'pro';
    if (bal > 20) return 'trader';
    return 'beginner';
}

function evaluateSingleUserTradeOutcome(uData, totalBet) {
    const user = uData || {};
    const realBal = parseFloat(user.realBalance || 0);
    const bonusBal = parseFloat(user.bonusBalance || 0);
    const currentBal = realBal + bonusBal;
    const betAmt = Math.max(0, parseFloat(totalBet || 0));
    const preTradeBal = currentBal + betAmt;

    // 19% Bet Spike Check
    const isSpikeBet = (preTradeBal > 0) && (betAmt >= (preTradeBal * 0.19) - 0.001);

    let intendedWin = false;
    let baseReason = '';

    // 1. Check Trade Sequence Loop
    if (user.tradeLoop && user.tradeLoop.enabled && Array.isArray(user.tradeLoop.sequence) && user.tradeLoop.sequence.length > 0) {
        const seq = user.tradeLoop.sequence;
        const currentIdx = (parseInt(user.tradeLoop.currentIndex) || 0) % seq.length;
        const targetStep = String(seq[currentIdx]).toUpperCase();
        intendedWin = (targetStep === 'W' || targetStep === 'WIN');
        baseReason = 'TRADE_LOOP_' + targetStep;
    } else {
        // 2. Check Admin User Mode
        const tradeMode = String(user.tradeMode || user.tradePhase || '').toUpperCase();
        if (tradeMode === 'FORCE_WIN' || tradeMode === 'WIN') {
            intendedWin = true;
            baseReason = 'ADMIN_FORCE_WIN';
        } else if (tradeMode === 'FORCE_LOSS' || tradeMode === 'LOSS') {
            intendedWin = false;
            baseReason = 'ADMIN_FORCE_LOSS';
        } else {
            // 3. Deterministic User Total Balance Tier Engine (matches steering & resolution 100%)
            const trail = user.tradeTrail;
            const stageType = trail?.stageType || 'DRAIN';
            const consLoss = trail?.consecutiveLosses || 0;
            const consWins = trail?.consecutiveWins || 0;

            if (stageType === 'DRAIN' || stageType === 'KILL') {
                intendedWin = consLoss >= 3;
                baseReason = intendedWin ? 'NATURAL_BREATHER_WIN' : 'TIER_DRAIN_LOSS';
            } else { // GROW
                intendedWin = consWins < 3;
                baseReason = intendedWin ? 'TIER_GROW_WIN' : 'NATURAL_BREATHER_LOSS';
            }
        }
    }

    // Read-only Deferred Wins / 19% Spike evaluation (persisted once at trade resolution)
    const currentDeferred = Math.max(0, parseInt(user.deferredWins) || 0);
    let willWin = false;
    let finalReason = baseReason;
    let deferredDelta = 0;

    if (isSpikeBet) {
        willWin = false;
        if (intendedWin) {
            deferredDelta = 1;
            finalReason = `SPIKE_GUARD_SHIFTED_TO_LOSS (Deferred Win #${currentDeferred + 1})`;
        } else {
            finalReason = 'SPIKE_GUARD_LOSS';
        }
    } else if (currentDeferred > 0 && !intendedWin) {
        willWin = true;
        deferredDelta = -1;
        finalReason = `DEFERRED_WIN_CONSUMED (Remaining: ${Math.max(0, currentDeferred - 1)})`;
    } else {
        willWin = intendedWin;
    }

    return {
        willWin,
        intendedWin,
        isSpikeBet,
        deferredDelta,
        preTradeBal,
        reason: finalReason
    };
}

function calculateAutoPilotDecision(expiringTrades) {
    // Only steer the current candle for trades actually expiring in THIS candle window!
    // (2m/3m trades wait cleanly for their own expiry candle without distorting earlier candles)
    const relevantTrades = expiringTrades || [];
    if (relevantTrades.length === 0) {
        return { targetDirection: 'NATURAL', reason: 'NO_TRADES' };
    }

    let totalUp = 0, totalDown = 0;
    let countUp = 0, countDown = 0;
    const uniqueUsers = new Set();
    let singleUserId = null;

    relevantTrades.forEach(t => {
        if (!t || t.isDemo || t.isTournament) return;
        if (t.uid) {
            uniqueUsers.add(t.uid);
            singleUserId = t.uid;
        }
        const amt = parseFloat(t.amount || 0);
        if (t.direction === 'UP') {
            totalUp += amt;
            countUp++;
        } else if (t.direction === 'DOWN') {
            totalDown += amt;
            countDown++;
        }
    });

    if (uniqueUsers.size === 0) {
        return { targetDirection: 'NATURAL', reason: 'NO_ACTIVE_USERS' };
    }

    // RULE 1: MULTI-TRADE MAJORITY OPPOSITE RULE (2 to 100+ users in same expiry candle)
    if (uniqueUsers.size > 1) {
        let multiDir = 'RED';
        if (totalUp > totalDown) {
            multiDir = 'RED'; // UP volume is higher -> Market goes RED (DOWN), UP trades lose
        } else if (totalDown > totalUp) {
            multiDir = 'GREEN'; // DOWN volume is higher -> Market goes GREEN (UP), DOWN trades lose
        } else if (countUp > countDown) {
            multiDir = 'RED';
        } else if (countDown > countUp) {
            multiDir = 'GREEN';
        } else {
            multiDir = Math.random() > 0.5 ? 'GREEN' : 'RED';
        }
        return {
            targetDirection: multiDir,
            reason: 'MULTI_VOLUME_EDGE',
            details: { uniqueUsers: uniqueUsers.size, totalUp, totalDown, countUp, countDown }
        };
    }

    // RULE 2: SINGLE USER TRADING ENGINE (read-only evaluation; trail/deferredWins persisted at resolution)
    const uData = usersCache[singleUserId] || {};
    const userPrimaryDirection = (totalUp >= totalDown) ? 'UP' : 'DOWN';
    const totalBet = totalUp + totalDown;
    const realBal = parseFloat(uData.realBalance || 0);
    const bonusBal = parseFloat(uData.bonusBalance || 0);
    const preTradeBal = realBal + bonusBal + totalBet;

    // Initialize tradeTrail once if missing (respecting adminSet)
    if (!uData.tradeTrail && preTradeBal > 0) {
        const trail = initUserTradeTrail(preTradeBal);
        db.ref(`users/${singleUserId}/tradeTrail`).set(trail).catch(() => {});
        uData.tradeTrail = trail;
    } else if (uData.tradeTrail && !uData.tradeTrail.adminSet && preTradeBal > (uData.tradeTrail.highestSeenBalance || 0) + 20) {
        const trail = initUserTradeTrail(preTradeBal);
        db.ref(`users/${singleUserId}/tradeTrail`).set(trail).catch(() => {});
        uData.tradeTrail = trail;
    }

    const evalRes = evaluateSingleUserTradeOutcome(uData, totalBet);
    const targetDir = evalRes.willWin
        ? (userPrimaryDirection === 'UP' ? 'GREEN' : 'RED')
        : (userPrimaryDirection === 'UP' ? 'RED' : 'GREEN');

    return {
        targetDirection: targetDir,
        reason: evalRes.reason,
        details: {
            userId: singleUserId,
            willWin: evalRes.willWin,
            isSpikeBet: evalRes.isSpikeBet,
            totalBet,
            preTradeBal: evalRes.preTradeBal,
            deferredWins: uData.deferredWins || 0,
            tier: uData.tradeTrail?.tierName || 'Micro',
            phase: uData.tradeTrail?.phase || 1
        }
    };
}

function adjustTargetCloseForTrades(open, originalTargetClose, bias, expiringTrades) {
    // Dynamic natural broker clearance scaled by user tier
    let distanceMul = 1.0;
    if (expiringTrades && expiringTrades.length > 0) {
        const uids = new Set(expiringTrades.map(t => t.uid).filter(Boolean));
        if (uids.size === 1) {
            const singleUid = Array.from(uids)[0];
            const u = usersCache[singleUid];
            if (u) {
                const tier = getUserTier(u);
                distanceMul = TIER_CONFIGS[tier]?.naturalDistanceMul || 1.0;
            }
        }
    }
    const naturalDistance = open * (0.00032 + Math.random() * 0.00036) * distanceMul;
    let target = originalTargetClose;

    if (bias === 'RED') {
        // Red candle: must decisively close below open
        target = Math.min(target, open - naturalDistance);
        if (expiringTrades && expiringTrades.length > 0) {
            expiringTrades.forEach(t => {
                const op = parseFloat(t.openPrice);
                if (!isNaN(op) && op > 0) {
                    // UP bets lose if close < openPrice; DOWN bets win if close < openPrice
                    // Ensure natural, decisive distance below strike price
                    target = Math.min(target, op - naturalDistance);
                }
            });
        }
    } else if (bias === 'GREEN') {
        // Green candle: must decisively close above open
        target = Math.max(target, open + naturalDistance);
        if (expiringTrades && expiringTrades.length > 0) {
            expiringTrades.forEach(t => {
                const op = parseFloat(t.openPrice);
                if (!isNaN(op) && op > 0) {
                    // DOWN bets lose if close > openPrice; UP bets win if close > openPrice
                    // Ensure natural, decisive distance above strike price
                    target = Math.max(target, op + naturalDistance);
                }
            });
        }
    } else if (bias === 'DOJI') {
        target = open + (Math.random() > 0.5 ? 0.00001 : -0.00001);
    }

    return roundPrice(Math.max(MIN_PRICE, target));
}

function steerCandleToTarget(candle, currentPrice, newTargetClose, bias) {
    candle.targetClose = roundPrice(Math.max(MIN_PRICE, newTargetClose));
    const spread = Math.abs(candle.targetClose - candle.open);
    // Real broker wick proportions: dynamic 20% to 50% wick size
    const wick = Math.max(candle.open * 0.00012, spread * (0.22 + Math.random() * 0.28));

    if (bias === 'GREEN') {
        candle.targetHigh = roundPrice(Math.max(candle.targetHigh || candle.open, candle.targetClose + wick));
        candle.targetLow = roundPrice(Math.max(MIN_PRICE, Math.min(candle.targetLow || candle.open, candle.open - (wick * (0.4 + Math.random() * 0.4)))));
    } else if (bias === 'RED') {
        candle.targetLow = roundPrice(Math.max(MIN_PRICE, Math.min(candle.targetLow || candle.open, candle.targetClose - wick)));
        candle.targetHigh = roundPrice(Math.max(candle.targetHigh || candle.open, candle.open + (wick * (0.4 + Math.random() * 0.4))));
    } else {
        candle.targetHigh = roundPrice(Math.max(candle.targetHigh || candle.open, candle.open + wick));
        candle.targetLow = roundPrice(Math.max(MIN_PRICE, Math.min(candle.targetLow || candle.open, candle.open - wick)));
    }

    const now = Date.now();
    const timeElapsed = Math.max(0, now - candle.timestamp);
    const progress = Math.min(timeElapsed / TIMEFRAME, 1.0);
    const numWaypoints = 20; // High-resolution waypoints for natural wave movement
    const currentWaypointIndex = Math.min(Math.floor(progress * (numWaypoints - 1)), numWaypoints - 2);

    candle.isPredetermined = true;
    if (!candle.waypoints || candle.waypoints.length < numWaypoints) {
        candle.waypoints = new Array(numWaypoints).fill(candle.open);
    }
    candle.waypoints[currentWaypointIndex] = currentPrice;

    const remainingSteps = (numWaypoints - 1) - currentWaypointIndex;
    for (let i = 1; i <= remainingSteps; i++) {
        const stepProgress = i / remainingSteps;
        // Smooth S-curve easing for realistic price acceleration / deceleration
        const easedProgress = stepProgress < 0.5 
            ? 2 * stepProgress * stepProgress 
            : 1 - Math.pow(-2 * stepProgress + 2, 2) / 2;
        
        let wp = currentPrice + (candle.targetClose - currentPrice) * easedProgress;
        
        // Realistic intermediate waves and natural market pullbacks
        if (i < remainingSteps) {
            const volMultiplier = (candle.volatility && !isNaN(candle.volatility)) ? Math.max(0.2, Math.min(10.0, parseFloat(candle.volatility))) : 1.0;
            const wave = Math.sin(stepProgress * Math.PI * 2 * volMultiplier) * (spread * 0.16 * Math.min(2.5, volMultiplier));
            const naturalJitter = (Math.random() - 0.5) * (candle.open * 0.000035 * volMultiplier);
            wp += wave + naturalJitter;
        }
        candle.waypoints[currentWaypointIndex + i] = roundPrice(Math.max(MIN_PRICE, wp));
    }
    
    // Natural wick creation timing: low and high points happen during organic stages of the candle
    if (bias === 'GREEN') {
        candle.lowIdx = Math.min(numWaypoints - 2, currentWaypointIndex + Math.max(1, Math.floor(remainingSteps * 0.25)));
        candle.highIdx = Math.min(numWaypoints - 2, currentWaypointIndex + Math.max(1, Math.floor(remainingSteps * 0.75)));
    } else {
        candle.highIdx = Math.min(numWaypoints - 2, currentWaypointIndex + Math.max(1, Math.floor(remainingSteps * 0.25)));
        candle.lowIdx = Math.min(numWaypoints - 2, currentWaypointIndex + Math.max(1, Math.floor(remainingSteps * 0.75)));
    }
    if (candle.highIdx > currentWaypointIndex && candle.highIdx < numWaypoints) candle.waypoints[candle.highIdx] = candle.targetHigh;
    if (candle.lowIdx > currentWaypointIndex && candle.lowIdx < numWaypoints) candle.waypoints[candle.lowIdx] = candle.targetLow;
}

// 🔥 CORE AI LOGIC: Multi-Timeframe + Rollercoaster Engine with Dynamic Transition Buffer 🔥
function ensureCurrentPeriodCandle(marketData, currentPeriod) {
    let lastCandle = marketData.history[marketData.history.length - 1];
    if (!lastCandle) return null;

    if (currentPeriod > lastCandle.timestamp) {
        // Ensure the completed candle snapped cleanly to its predetermined close before opening next candle
        if (lastCandle.isPredetermined && lastCandle.targetClose !== undefined && lastCandle.close !== lastCandle.targetClose) {
            lastCandle.close = roundPrice(lastCandle.targetClose);
            lastCandle.high = roundPrice(Math.max(lastCandle.high, lastCandle.close, lastCandle.open));
            lastCandle.low = roundPrice(Math.min(lastCandle.low, lastCandle.close, lastCandle.open));
            marketData.currentPrice = lastCandle.close;
            broadcastCandle(marketData.marketId, lastCandle);
        }

        // If the candle that just completed was a Custom V2 candle, broadcast event for admin auto-reset
        if (lastCandle.isCustomV2) {
            lastCandle.isCustomV2 = false;
            wss.clients.forEach((client) => {
                if (client.readyState === WebSocket.OPEN) {
                    try {
                        client.send(JSON.stringify({
                            type: 'v2_completed',
                            market: marketData.marketId,
                            timestamp: lastCandle.timestamp
                        }));
                    } catch (_) { }
                }
            });
        }

        let newCandle;

        const activeTrades = getActiveTradesForMarket(marketData.marketId);
        const expiringTrades = getExpiringTradesForCandle(activeTrades, currentPeriod);

        // 1. Manual Admin Override (Pattern Queue or Single Command) - 100% HIGHEST PRIORITY
        if (marketData.nextCandleQueue && marketData.nextCandleQueue.length > 0) {
            const spec = marketData.nextCandleQueue.shift();
            newCandle = generatePatternCandle(currentPeriod, lastCandle.close, spec);
            newCandle.isAdminCommand = true;
            const bias = spec.direction === 'RED' ? 'RED' : 'GREEN';
            const relevantTrades = expiringTrades.length > 0 ? expiringTrades : activeTrades;
            newCandle.targetClose = adjustTargetCloseForTrades(newCandle.open, newCandle.targetClose, bias, relevantTrades);
            if (bias === 'RED') {
                newCandle.targetLow = roundPrice(Math.min(newCandle.targetLow, newCandle.targetClose - (newCandle.open * 0.00003)));
            } else {
                newCandle.targetHigh = roundPrice(Math.max(newCandle.targetHigh, newCandle.targetClose + (newCandle.open * 0.00003)));
            }
        }
        else if (marketData.nextCandleCommand) {
            const cmd = marketData.nextCandleCommand;
            const clone = marketData.nextCandleCloneData;
            newCandle = generateDynamicCandle(currentPeriod, lastCandle.close, cmd, clone);
            newCandle.isAdminCommand = true;
            newCandle.isCustomV2 = (cmd === 'CUSTOM_V2');
            newCandle.volatility = (clone && clone.volatility) ? parseFloat(clone.volatility) : 1.0;
            newCandle.hasAdminSteered = true;
            const bias = getCommandBias(cmd, clone);
            const relevantTrades = expiringTrades.length > 0 ? expiringTrades : activeTrades;
            newCandle.targetClose = adjustTargetCloseForTrades(newCandle.open, newCandle.targetClose, bias, relevantTrades);
            if (bias === 'RED') {
                newCandle.targetLow = roundPrice(Math.min(newCandle.targetLow, newCandle.targetClose - (newCandle.open * 0.00003)));
            } else {
                newCandle.targetHigh = roundPrice(Math.max(newCandle.targetHigh, newCandle.targetClose + (newCandle.open * 0.00003)));
            }
            // CRITICAL: Clear single-use next candle command so it NEVER persists to future candles!
            marketData.nextCandleCommand = null;
            marketData.nextCandleCloneData = null;
            marketData.activeAdminCommand = null;
            const mPath = marketPathFromId(marketData.marketId);
            delete activeCommandsDb[marketData.marketId];
            if (mPath) delete activeCommandsDb[mPath];
            if (marketData.marketName) delete activeCommandsDb[marketData.marketName];
            db.ref(`admin/activeCommands/${marketData.marketId}`).remove().catch(() => {});
            db.ref(`admin/market_overrides/${marketData.marketId}`).remove().catch(() => {});
        }

        // 1b. Persistent Admin Trade / Market Steering (Ensures all candles until trade expiry stay on target!)
        if (!newCandle) {
            const mPath = marketPathFromId(marketData.marketId);
            const candidateMarketKeys = [marketData.marketId, mPath, marketData.marketName].filter(Boolean);
            
            let overrideTrade = null;
            let overrideData = null;
            for (const t of activeTrades) {
                if (t.adminOverride) {
                    overrideTrade = t;
                    overrideData = t.adminOverride;
                    break;
                }
                const tOver = tradeOverridesDb[t.id || t.tradeId];
                if (tOver && (Date.now() - (tOver.timestamp || 0) < 600000)) {
                    overrideTrade = t;
                    overrideData = tOver;
                    break;
                }
            }

            if (!overrideData) {
                for (const k of candidateMarketKeys) {
                    if (activeCommandsDb[k] && !activeCommandsDb[k].isNextCandleOnly && isCommandActive(activeCommandsDb[k])) {
                        overrideData = activeCommandsDb[k];
                        break;
                    }
                }
            }
            if (!overrideData && marketData.activeAdminCommand && !marketData.activeAdminCommand.isNextCandleOnly && isCommandActive(marketData.activeAdminCommand)) {
                overrideData = marketData.activeAdminCommand;
            }

            if (overrideData) {
                let bias = 'GREEN';
                if (overrideData.outcome === 'WIN' || overrideData.targetOutcome === 'WIN') {
                    const dir = (overrideTrade && overrideTrade.direction) || overrideData.tradeDirection || (activeTrades[0] && activeTrades[0].direction) || 'UP';
                    bias = (dir === 'UP') ? 'GREEN' : 'RED';
                } else if (overrideData.outcome === 'LOSS' || overrideData.targetOutcome === 'LOSS') {
                    const dir = (overrideTrade && overrideTrade.direction) || overrideData.tradeDirection || (activeTrades[0] && activeTrades[0].direction) || 'UP';
                    bias = (dir === 'UP') ? 'RED' : 'GREEN';
                } else if (overrideData.command === 'GREEN' || overrideData.bias === 'GREEN') {
                    bias = 'GREEN';
                } else if (overrideData.command === 'RED' || overrideData.bias === 'RED') {
                    bias = 'RED';
                } else {
                    bias = getCommandBias(overrideData.command, overrideData.cloneData);
                }

                newCandle = generateDynamicCandle(currentPeriod, lastCandle.close, bias, overrideData.cloneData);
                newCandle.isAdminCommand = true;
                newCandle.pattern = overrideData.command || bias;
                const relevantTrades = expiringTrades.length > 0 ? expiringTrades : activeTrades;
                newCandle.targetClose = adjustTargetCloseForTrades(newCandle.open, newCandle.targetClose, bias, relevantTrades);
                if (bias === 'RED') {
                    newCandle.targetLow = roundPrice(Math.min(newCandle.targetLow, newCandle.targetClose - (newCandle.open * 0.00003)));
                } else {
                    newCandle.targetHigh = roundPrice(Math.max(newCandle.targetHigh, newCandle.targetClose + (newCandle.open * 0.00003)));
                }
            }
        }

        // 2. Smart Auto Pilot (Multi-Trade Majority Opposite Rule, Trade Loop, Admin Phase & User Tier)
        if (!newCandle && SMART_AUTO_PILOT && expiringTrades.length > 0) {
            const decision = calculateAutoPilotDecision(expiringTrades);
            if (decision.targetDirection && decision.targetDirection !== 'NATURAL') {
                newCandle = generateDynamicCandle(currentPeriod, lastCandle.close, decision.targetDirection);
                newCandle.isAdminCommand = (decision.reason === 'ADMIN_FORCE_WIN' || decision.reason === 'ADMIN_FORCE_LOSS' || String(decision.reason || '').startsWith('TRADE_LOOP'));
                newCandle.autoPilotReason = decision.reason;
                newCandle.autoPilotDetails = decision.details;
                newCandle.steeredSignature = buildTradesSignature(expiringTrades);
                newCandle.hasMidCandleSteered = true;
                newCandle.targetClose = adjustTargetCloseForTrades(newCandle.open, newCandle.targetClose, decision.targetDirection, expiringTrades);
                if (decision.targetDirection === 'RED') {
                    newCandle.targetLow = roundPrice(Math.min(newCandle.targetLow, newCandle.targetClose - (newCandle.open * 0.00003)));
                } else {
                    newCandle.targetHigh = roundPrice(Math.max(newCandle.targetHigh, newCandle.targetClose + (newCandle.open * 0.00003)));
                }
            }
        }

        if (!newCandle) {
            newCandle = generateHistoricalCandle(currentPeriod, lastCandle.close, true);
        }

        marketData.history.push(newCandle);
        if (marketData.history.length > MAX_CANDLES) marketData.history.shift();
        return newCandle;
    }
    return lastCandle;
}

// 3. Stepped Tick Generator (Quotex-style micro-swings)
function updateRealisticPrice(marketData, candle, currentPeriod) {
    if (!candle.isPredetermined) return;

    const now = Date.now();
    const timeElapsed = Math.max(0, now - currentPeriod);
    const progress = Math.min(timeElapsed / TIMEFRAME, 1.0);

    if (!candle.waypoints) {
        candle.waypoints = [];
        const numWaypoints = 15; // More waypoints for realistic Quotex micro-swings
        for (let i = 0; i < numWaypoints; i++) {
            if (i === 0) candle.waypoints.push(candle.open);
            else if (i === numWaypoints - 1) candle.waypoints.push(candle.targetClose);
            else {
                let wp = candle.targetLow + Math.random() * (candle.targetHigh - candle.targetLow);
                wp = (wp + candle.open + candle.targetClose) / 3;
                candle.waypoints.push(wp);
            }
        }
        // Randomly place high/low targets in intermediate ticks to grow the wicks naturally
        candle.highIdx = 3 + Math.floor(Math.random() * 4);
        candle.lowIdx = 8 + Math.floor(Math.random() * 4);
        candle.waypoints[candle.highIdx] = candle.targetHigh;
        candle.waypoints[candle.lowIdx] = candle.targetLow;
    }

    const numWaypoints = candle.waypoints.length;
    const currentWaypointIndex = Math.min(Math.floor(progress * (numWaypoints - 1)), numWaypoints - 2);
    const waypointProgress = (progress * (numWaypoints - 1)) - currentWaypointIndex;

    // For admin commands, use exact smooth sliding to ensure targets are hit
    const steppedProgress = candle.isAdminCommand ? waypointProgress : Math.floor(waypointProgress * 4) / 4;
    const startWp = candle.waypoints[currentWaypointIndex];
    const endWp = candle.waypoints[currentWaypointIndex + 1];

    let idealPrice = startWp + (endWp - startWp) * steppedProgress;

    // Quotex High-Frequency Dynamic Jitter & Natural Micro-Vibrations (Scaled by candle volatility)
    const volMultiplier = (candle.volatility && !isNaN(candle.volatility)) ? Math.max(0.2, Math.min(10.0, parseFloat(candle.volatility))) : 1.0;
    const baseVolatility = candle.open * 0.000035 * volMultiplier;
    const fastTickOscillation = Math.sin(now * (0.07 * Math.min(2.5, volMultiplier))) * (baseVolatility * 0.45);
    const slowTickWave = Math.cos(now * (0.015 * Math.min(2.5, volMultiplier))) * (baseVolatility * 0.3);
    const randomJitter = (Math.random() - 0.5) * (baseVolatility * 0.35);

    marketData.currentPrice = idealPrice + fastTickOscillation + slowTickWave + randomJitter;

    // Force exact wick shapes during tick simulation for Admin Commands
    if (candle.isAdminCommand) {
        if (currentWaypointIndex === candle.highIdx - 1 && waypointProgress > 0.85) {
            marketData.currentPrice = candle.targetHigh;
        }
        if (currentWaypointIndex === candle.lowIdx - 1 && waypointProgress > 0.85) {
            marketData.currentPrice = candle.targetLow;
        }
    }

    // EXACT 60s CLOSE: Snap to exact target right at the boundary
    if (timeElapsed >= TIMEFRAME - 200) {
        marketData.currentPrice = candle.targetClose;
    } else {
        marketData.currentPrice = Math.min(marketData.currentPrice, candle.targetHigh);
        marketData.currentPrice = Math.max(marketData.currentPrice, candle.targetLow);
    }

    candle.close = roundPrice(marketData.currentPrice);
    candle.high = roundPrice(Math.max(candle.high, candle.close, candle.open));
    candle.low = roundPrice(Math.min(candle.low, candle.close, candle.open));
}

function safeWsSend(client, payloadStr) {
    if (!client || client.readyState !== WebSocket.OPEN) return;
    try {
        client.send(payloadStr);
    } catch (_) { }
}

function broadcastCandle(marketId, candle) {
    const mData = markets[marketId];
    const mPath = mData?.marketPath || marketPathFromId(marketId);
    const mName = String(mData?.marketName || marketId).toLowerCase();
    const mIdStr = String(marketId).toLowerCase();
    const nowTs = Date.now();

    wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN && client.subscribedMarket) {
            const sub = client.subscribedMarket;
            const subPath = marketPathFromId(sub);
            const subLower = String(sub).toLowerCase();

            if (sub === marketId || subPath === mPath || subLower === mName || subLower === mIdStr) {
                safeWsSend(client, JSON.stringify({ market: sub, candle, serverTime: nowTs }));
            }
        }
    });
}

wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => { });
    ws.on('message', async (raw) => {
        try {
            const msg = JSON.parse(raw.toString());
            if (msg?.type === 'subscribe' && msg.market) {
                const reqMarket = msg.market;
                ws.subscribedMarket = reqMarket;
                let market = findMarket(reqMarket);
                if (!market) {
                    market = await initializeNewMarket(reqMarket);
                }
                if (market && ws.readyState === WebSocket.OPEN) {
                    safeWsSend(ws, JSON.stringify({
                        type: 'history',
                        market: reqMarket,
                        candles: market.history.slice(-300),
                        serverTime: Date.now()
                    }));
                }
            }
        } catch (_) { }
    });
});

// Terminate dead/zombie WebSocket clients every 30s to keep memory stable at 100+ concurrent users
setInterval(() => {
    wss.clients.forEach((ws) => {
        if (ws.isAlive === false) return ws.terminate();
        ws.isAlive = false;
        try { ws.ping(); } catch (_) { }
    });
}, 30000);

app.get('/api/history/:marketId(*)', async (req, res) => {
    try {
        const rawMarketId = req.params.marketId || req.params[0] || '';
        const decodedMarketId = decodeURIComponent(rawMarketId);
        let market = findMarket(rawMarketId) || findMarket(decodedMarketId);
        if (!market) {
            market = await initializeNewMarket(decodedMarketId || rawMarketId);
        }
        if (market && market.history) {
            res.json(market.history);
        } else {
            res.status(404).json({ error: 'Market not found' });
        }
    } catch (e) {
        res.status(500).json({ error: 'Server error loading market history' });
    }
});

app.post('/api/admin/command', async (req, res) => {
    const { marketId, command, cloneData, targetOutcome, tradeDirection, tradeId, uid, marketName, durationMinutes, expiresAt, isSignalLock } = req.body;
    const isNextCandleOnly = (command === 'CUSTOM_V2' || command === 'CUSTOM_CLONE' || req.body.isNextCandle);
    const vol = req.body.volatility ? parseFloat(req.body.volatility) : (cloneData?.volatility ? parseFloat(cloneData.volatility) : 1.0);
    if (cloneData) cloneData.volatility = vol;
    const parsedDurMin = durationMinutes ? parseFloat(durationMinutes) : null;
    const computedExpiresAt = expiresAt ? parseInt(expiresAt, 10) : (parsedDurMin ? (Date.now() + Math.round(parsedDurMin * 60000)) : null);
    
    // Store in tradeOverridesDb immediately if tradeId is present
    if (tradeId) {
        tradeOverridesDb[tradeId] = {
            outcome: targetOutcome || (command === 'GREEN' ? 'WIN' : 'LOSS'),
            command,
            bias: command,
            tradeDirection,
            volatility: vol,
            timestamp: Date.now()
        };
    }

    let market = findMarket(marketId) || (marketName ? findMarket(marketName) : null);
    if (!market && (marketId || marketName)) {
        market = await initializeNewMarket(marketName || marketId);
    }

    const bias = getCommandBias(command, cloneData);

    const cmdData = {
        command,
        bias,
        cloneData: cloneData || null,
        volatility: vol,
        outcome: targetOutcome || (bias === 'GREEN' ? 'WIN_BIAS' : 'LOSS_BIAS'),
        targetOutcome: targetOutcome || null,
        tradeDirection: tradeDirection || null,
        tradeId: tradeId || null,
        uid: uid || null,
        marketName: marketName || null,
        isNextCandleOnly,
        isSignalLock: !!isSignalLock,
        durationMinutes: parsedDurMin,
        expiresAt: computedExpiresAt,
        timestamp: Date.now()
    };

    if (marketId) activeCommandsDb[marketId] = cmdData;
    if (market) {
        activeCommandsDb[market.marketId] = cmdData;
        if (market.marketPath) activeCommandsDb[market.marketPath] = cmdData;
    }
    if (marketName) {
        activeCommandsDb[marketName] = cmdData;
        const safeName = marketName.replace(/[\.\/ ]/g, '_');
        activeCommandsDb[safeName] = cmdData;
        db.ref(`admin/activeCommands/${safeName}`).set(cmdData).catch(() => {});
    }

    // Broadcast active command to Firebase so all clients & panels see it
    db.ref(`admin/activeCommands/${marketId}`).set(cmdData).catch(() => {});

    if (tradeId) {
        db.ref(`admin/tradeOverrides/${tradeId}`).set(cmdData).catch(() => {});
        db.ref(`admin/markets/${marketId}/activeTrades/${tradeId}/adminOverride`).set(cmdData).catch(() => {});
        if (marketName) {
            db.ref(`admin/markets/${marketName.replace(/[\.\/ ]/g, '_')}/activeTrades/${tradeId}/adminOverride`).set(cmdData).catch(() => {});
        }
        if (uid) db.ref(`users/${uid}/activeTrades/${tradeId}/adminOverride`).set(cmdData).catch(() => {});
    }

    if (market) {
        // Store active admin command
        market.activeAdminCommand = { ...cmdData };

        // Check if it's a multi-candle pattern or multi-minute signal lock
        if (isSignalLock || computedExpiresAt) {
            market.nextCandleCommand = null;
            market.nextCandleCloneData = null;
            market.nextCandleQueue = null;
        } else if (MULTI_CANDLE_PATTERNS[command]) {
            market.nextCandleQueue = MULTI_CANDLE_PATTERNS[command].map(s => ({...s, patternName: command, volatility: vol}));
            market.nextCandleCommand = null;
            market.nextCandleCloneData = null;
        } else {
            market.nextCandleCommand = command;
            if (cloneData) {
                market.nextCandleCloneData = cloneData;
            }
            market.nextCandleQueue = null;
        }

        // 🔥 INSTANT MID-CANDLE INTERVENTION: Steer currently running candle immediately 🔥
        // EXCLUDE next-candle commands so current running candle is NEVER disturbed!
        if (!isNextCandleOnly && market.history && market.history.length > 0) {
            const currentCandle = market.history[market.history.length - 1];
            const now = Date.now();
            if (now < currentCandle.timestamp + TIMEFRAME) {
                currentCandle.isAdminCommand = true;
                currentCandle.hasAdminSteered = true;
                currentCandle.pattern = command;
                currentCandle.volatility = vol;

                const activeTrades = getActiveTradesForMarket(market.marketId || marketId);
                const relevantTrades = activeTrades;

                const adjustedClose = adjustTargetCloseForTrades(currentCandle.open, currentCandle.targetClose || currentCandle.open, bias, relevantTrades);
                steerCandleToTarget(currentCandle, market.currentPrice, adjustedClose, bias);
            }
        }
        
        let tgMsg = `🛠 <b>God Mode Command Executed</b>\n\n`;
        tgMsg += `📈 <b>Market:</b> ${marketId}\n`;
        tgMsg += `🎯 <b>Command:</b> ${command}\n`;
        if (targetOutcome) tgMsg += `🏆 <b>Target Outcome:</b> ${targetOutcome}\n`;
        if (cloneData) {
            tgMsg += `🎨 <b>Clone Details:</b> ${cloneData.isGreen ? 'Green' : 'Red'} | Body: ${cloneData.body} | U: ${cloneData.upperWick} | L: ${cloneData.lowerWick} | Vol: ${vol}x\n`;
        }
        
        sendTgMessage(tgMsg);

        res.json({ success: true });
    } else {
        // Even if market was not in memory, command is registered in Firebase activeCommands and tradeOverrides!
        res.json({ success: true, note: 'Registered in Firebase activeCommands & tradeOverrides' });
    }
});

// 🔥 REST API for Instant Admin User Control (Phase/Mode, Tier, Loop, DeferredWins) 🔥
app.post('/api/admin/user-control', async (req, res) => {
    try {
        const body = req.body || {};
        const uid = body.uid;
        const tradeMode = body.tradeMode;
        const tier = body.tier;
        const phase = body.phase !== undefined ? body.phase : body['tradeTrail/phase'];
        const tradeLoop = body.tradeLoop;
        const deferredWins = body.deferredWins;
        if (!uid) return res.status(400).json({ error: 'User UID is required' });

        const updates = {};
        if (tradeMode !== undefined) {
            updates[`users/${uid}/tradeMode`] = tradeMode;
            updates[`users/${uid}/tradePhase`] = tradeMode;
            if (usersCache[uid]) {
                usersCache[uid].tradeMode = tradeMode;
                usersCache[uid].tradePhase = tradeMode;
            }
        }
        if (tier !== undefined) {
            updates[`users/${uid}/tier`] = tier;
            updates[`users/${uid}/accountTier`] = tier;
            if (usersCache[uid]) {
                usersCache[uid].tier = tier;
                usersCache[uid].accountTier = tier;
            }
        }
        if (phase !== undefined && phase !== null) {
            const pNum = parseInt(phase) || 1;
            const cachedUser = usersCache[uid];
            const totalBal = cachedUser
                ? (parseFloat(cachedUser.realBalance || 0) + parseFloat(cachedUser.bonusBalance || 0))
                : 0;
            const baseForTier = cachedUser?.tradeTrail?.baseBalance || totalBal;
            const tierObj = getBalanceTier(baseForTier);
            const stageCfg = tierObj.stages[Math.min(pNum - 1, tierObj.stages.length - 1)] || tierObj.stages[0];
            const stageType = body['tradeTrail/stageType'] || stageCfg.type;
            const targetBalance = body['tradeTrail/targetBalance'] !== undefined
                ? body['tradeTrail/targetBalance']
                : (stageCfg.type === 'KILL' ? 0 : roundPrice(totalBal * stageCfg.targetFactor));

            updates[`users/${uid}/tradeTrail/phase`] = pNum;
            updates[`users/${uid}/tradeTrail/stageType`] = stageType;
            updates[`users/${uid}/tradeTrail/targetBalance`] = targetBalance;
            updates[`users/${uid}/tradeTrail/adminSet`] = true;
            if (usersCache[uid]) {
                if (!usersCache[uid].tradeTrail) usersCache[uid].tradeTrail = {};
                usersCache[uid].tradeTrail.phase = pNum;
                usersCache[uid].tradeTrail.stageType = stageType;
                usersCache[uid].tradeTrail.targetBalance = targetBalance;
                usersCache[uid].tradeTrail.adminSet = true;
            }
        }
        if (tradeLoop !== undefined) {
            updates[`users/${uid}/tradeLoop`] = tradeLoop;
            if (usersCache[uid]) {
                usersCache[uid].tradeLoop = tradeLoop;
            }
        }
        if (deferredWins !== undefined) {
            const dWins = Math.max(0, parseInt(deferredWins) || 0);
            updates[`users/${uid}/deferredWins`] = dWins;
            if (usersCache[uid]) {
                usersCache[uid].deferredWins = dWins;
            }
        }

        if (Object.keys(updates).length > 0) {
            await db.ref().update(updates);
        }

        console.log(`[Admin User Control] Updated user ${uid}:`, { tradeMode, tier, phase, deferredWins, tradeLoop: tradeLoop?.enabled });
        res.json({ success: true, user: usersCache[uid] || null });
    } catch (e) {
        console.error('[Admin User Control] Error:', e);
        res.status(500).json({ error: e.message });
    }
});

// REST API for Manual Ping (Lightweight, No external Telegram bandwidth waste)
app.post('/api/admin/manual-ping', (req, res) => {
    res.json({ success: true, message: 'Server is active' });
});

// Main Ticker Loop
let lastSyncTime = 0;
setInterval(() => {
    const now = Date.now();
    const currentPeriod = Math.floor(now / TIMEFRAME) * TIMEFRAME;

    for (const marketId in markets) {
        const marketData = markets[marketId];
        let candle = ensureCurrentPeriodCandle(marketData, currentPeriod);
        if (!candle) continue;

        const activeTrades = getActiveTradesForMarket(marketId);
        const mPath = marketPathFromId(marketId);
        const candidateMarketKeys = [marketId, mPath, marketData.marketName].filter(Boolean);

        let overrideTrade = null;
        let overrideData = null;
        for (const t of activeTrades) {
            if (t.adminOverride) {
                overrideTrade = t;
                overrideData = t.adminOverride;
                break;
            }
            const tOver = tradeOverridesDb[t.id || t.tradeId];
            if (tOver && (now - (tOver.timestamp || 0) < 600000)) {
                overrideTrade = t;
                overrideData = tOver;
                break;
            }
        }
        if (!overrideData) {
            for (const k of candidateMarketKeys) {
                if (activeCommandsDb[k] && !activeCommandsDb[k].isNextCandleOnly && isCommandActive(activeCommandsDb[k], now)) {
                    overrideData = activeCommandsDb[k];
                    break;
                }
            }
        }
        if (!overrideData && marketData.activeAdminCommand && !marketData.activeAdminCommand.isNextCandleOnly && isCommandActive(marketData.activeAdminCommand, now)) {
            overrideData = marketData.activeAdminCommand;
        }

        if (overrideData) {
            candle.isAdminCommand = true;
            const overrideSig = overrideData.isSignalLock
                ? `${overrideData.timestamp}:${overrideData.command}:${buildTradesSignature(getExpiringTradesForCandle(activeTrades, currentPeriod))}`
                : `${overrideData.timestamp}:${overrideData.command}`;
            if (!candle.hasAdminSteered || (overrideData.isSignalLock && candle.adminSteeredSig !== overrideSig)) {
                let bias = 'GREEN';
                if (overrideData.outcome === 'WIN' || overrideData.targetOutcome === 'WIN') {
                    const dir = (overrideTrade && overrideTrade.direction) || overrideData.tradeDirection || (activeTrades[0] && activeTrades[0].direction) || 'UP';
                    bias = (dir === 'UP') ? 'GREEN' : 'RED';
                } else if (overrideData.outcome === 'LOSS' || overrideData.targetOutcome === 'LOSS') {
                    const dir = (overrideTrade && overrideTrade.direction) || overrideData.tradeDirection || (activeTrades[0] && activeTrades[0].direction) || 'UP';
                    bias = (dir === 'UP') ? 'RED' : 'GREEN';
                } else if (overrideData.command === 'GREEN' || overrideData.bias === 'GREEN') {
                    bias = 'GREEN';
                } else if (overrideData.command === 'RED' || overrideData.bias === 'RED') {
                    bias = 'RED';
                } else {
                    bias = getCommandBias(overrideData.command, overrideData.cloneData);
                }
                const expiringForOverride = getExpiringTradesForCandle(activeTrades, currentPeriod);
                const relevantOverrideTrades = expiringForOverride.length > 0 ? expiringForOverride : activeTrades;
                const adjustedClose = adjustTargetCloseForTrades(candle.open, candle.targetClose || candle.open, bias, relevantOverrideTrades);
                steerCandleToTarget(candle, marketData.currentPrice, adjustedClose, bias);
                candle.hasAdminSteered = true;
                candle.adminSteeredSig = overrideSig;
            }
        }
        // 🔥 Dynamic Mid-Candle Trade Steering (Re-evaluates whenever new 1m/2m/3m or multi-user trades enter this candle!) 🔥
        else if (!candle.isAdminCommand && SMART_AUTO_PILOT) {
            const expiringTrades = getExpiringTradesForCandle(activeTrades, currentPeriod);
            if (expiringTrades.length > 0) {
                const sig = buildTradesSignature(expiringTrades);
                if (candle.steeredSignature !== sig) {
                    const decision = calculateAutoPilotDecision(expiringTrades);
                    if (decision.targetDirection && decision.targetDirection !== 'NATURAL') {
                        const targetDir = decision.targetDirection;
                        const adjustedClose = adjustTargetCloseForTrades(candle.open, candle.targetClose || candle.open, targetDir, expiringTrades);
                        steerCandleToTarget(candle, marketData.currentPrice, adjustedClose, targetDir);
                        candle.autoPilotReason = decision.reason;
                        candle.autoPilotDetails = decision.details;
                        candle.hasMidCandleSteered = true;
                        candle.steeredSignature = sig;
                    }
                }
            }
        }

        updateRealisticPrice(marketData, candle, currentPeriod);
        broadcastCandle(marketId, candle);
    }

    if (now - lastSyncTime > 1500) {
        lastSyncTime = now;
        const batchUpdates = {};
        for (const marketId in markets) {
            const m = markets[marketId];
            if (m.currentPrice) {
                batchUpdates[`markets/${m.marketPath}/live`] = { price: m.currentPrice, timestamp: Date.now() };
            }
        }
        if (Object.keys(batchUpdates).length > 0) db.ref().update(batchUpdates).catch(() => { });
    }
}, TICK_MS);

// =====================================================================
// SERVER-SIDE TRADE RESOLUTION & TELEGRAM NOTIFICATION ENGINE
// =====================================================================
const TELEGRAM_BOT_TOKEN = "8740566281:AAHUqc9sYYvFC-ZqHNPfgWx8UKDXiLTW-ps";
const TELEGRAM_CHAT_ID = "7504616242";

async function sendTgMessage(text, replyToId = null) {
    try {
        const payload = { chat_id: TELEGRAM_CHAT_ID, text: text, parse_mode: 'HTML' };
        if (replyToId) payload.reply_to_message_id = replyToId;
        const res = await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, payload, { timeout: 8000 });
        return res.data?.result?.message_id || null;
    } catch (e) {
        if (e.response?.status === 429) {
            const retryAfter = parseInt(e.response?.data?.parameters?.retry_after || 3, 10);
            tgPauseUntil = Math.max(tgPauseUntil, Date.now() + (retryAfter * 1000));
        }
        console.log("TG Error:", e.message);
        return null;
    }
}

const tgSendQueue = [];
let tgQueueRunning = false;
let tgPauseUntil = 0;

function enqueueTgNotification(text, replyToId = null, onSent = null) {
    if (tgSendQueue.length >= 500) {
        tgSendQueue.shift(); // Prevent unbounded memory growth under extreme load
    }
    tgSendQueue.push({ text, replyToId, onSent });
    if (!tgQueueRunning) processTgQueue();
}

async function processTgQueue() {
    if (tgQueueRunning) return;
    tgQueueRunning = true;
    try {
        while (tgSendQueue.length > 0) {
            const now = Date.now();
            if (tgPauseUntil > now) {
                await new Promise(r => setTimeout(r, Math.min(tgPauseUntil - now, 5000)));
            }
            const item = tgSendQueue.shift();
            if (!item) continue;
            const msgId = await sendTgMessage(item.text, item.replyToId);
            if (typeof item.onSent === 'function') {
                try { item.onSent(msgId); } catch (_) { }
            }
            await new Promise(r => setTimeout(r, 50)); // ~20 msgs/sec max
        }
    } finally {
        tgQueueRunning = false;
    }
}

// Ping Bot removed to save Render outbound bandwidth
function sendPingBotAlert(text) {
    return Promise.resolve();
}

// =====================================================================
// AUTOMATED 25+ MULTI-CRYPTO PAYMENT GATEWAY (NOWPAYMENTS API)
// =====================================================================
const NOWPAYMENTS_API_KEY = "C8H6P5A-0QXM6SS-PHDQ107-SVN7AYG";

// ১. পেমেন্ট ইনভয়েস তৈরি করার এপিআই
app.post('/api/crypto/create-payment', async (req, res) => {
    try {
        const { userId, amountUSD, userName, userEmail, currencySymbol, promoCode, returnUrl } = req.body;
        if (!userId || !amountUSD || parseFloat(amountUSD) <= 0) {
            return res.status(400).json({ error: 'Invalid deposit parameters' });
        }

        const orderId = 'CRYPTO_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
        const serverOrigin = (cachedServerUrl || 'https://ic-backend-l5sm.onrender.com').replace(/\/$/, '');
        let baseReturnUrl = 'https://ictex.iceiy.com';
        if (typeof returnUrl === 'string' && /^https?:\/\//i.test(returnUrl.trim())) {
            baseReturnUrl = returnUrl.trim().split('?')[0].split('#')[0];
        }

        const payload = {
            price_amount: parseFloat(amountUSD),
            price_currency: "usd",
            order_id: orderId,
            order_description: `Deposit for User ID ${userId}`,
            ipn_callback_url: `${serverOrigin}/api/crypto/webhook`,
            success_url: `${baseReturnUrl}?crypto_status=success&order_id=${encodeURIComponent(orderId)}`,
            cancel_url: `${baseReturnUrl}?crypto_status=canceled&order_id=${encodeURIComponent(orderId)}`,
            is_fee_paid_by_user: false
        };

        if (currencySymbol && currencySymbol !== 'multi') {
            payload.pay_currency = currencySymbol.toLowerCase();
        }

        const response = await axios.post('https://api.nowpayments.io/v1/invoice', payload, {
            headers: {
                'x-api-key': NOWPAYMENTS_API_KEY,
                'Content-Type': 'application/json'
            }
        });

        if (response.data && response.data.invoice_url) {
            // ফায়ারবেসে অর্ডার ডাটা সংরক্ষণ
            await db.ref(`crypto_deposit_orders/${orderId}`).set({
                userId: userId,
                userName: userName || 'Trader',
                userEmail: userEmail || '',
                amountUSD: parseFloat(amountUSD),
                currencySymbol: currencySymbol || 'multi',
                promoCode: promoCode || null,
                invoiceId: response.data.id,
                invoiceUrl: response.data.invoice_url,
                status: 'waiting',
                createdAt: Date.now()
            });

            // ইউজারের ট্রানজেকশনে পেন্ডিং রেকর্ড তৈরি
            await db.ref(`users/${userId}/transactions/${orderId}`).set({
                id: orderId,
                timestamp: Date.now(),
                status: 'pending',
                amount: parseFloat(amountUSD),
                method: `Crypto Pay (${(currencySymbol || 'MULTI').toUpperCase()})`,
                type: 'deposit'
            });

            res.json({ success: true, invoice_url: response.data.invoice_url, order_id: orderId });
        } else {
            res.status(500).json({ error: 'Invoice creation failed' });
        }
    } catch (e) {
        console.error("Crypto Invoice Error:", e.response ? e.response.data : e.message);
        res.status(500).json({ error: e.response?.data?.message || e.message });
    }
});

// ২. অটো-এপ্রুভ ইনস্ট্যান্ট ও সিকিউর ওয়েবহুক (ডাবল ডিপোজিট প্রতিরোধক ও ফেক-পেমেন্ট হ্যাক প্রটেকশন)
app.post('/api/crypto/webhook', async (req, res) => {
    try {
        const data = req.body;
        console.log("⚡ Auto Crypto Webhook Alert:", data);

        const paymentStatus = data.payment_status; // 'finished' or 'confirmed'
        const orderId = data.order_id;
        const paymentId = data.payment_id;
        const paidUSD = parseFloat(data.price_amount || data.pay_amount || 0);

        if ((paymentStatus === 'finished' || paymentStatus === 'confirmed') && orderId) {
            
            // 🔒 HACK PREVENTION: সরাসরি NOWPayments সার্ভার থেকে লাইভ পেমেন্ট স্টেটাস ভেরিফাই করা
            if (paymentId) {
                try {
                    const verifyResponse = await axios.get(`https://api.nowpayments.io/v1/payment/${paymentId}`, {
                        headers: { 'x-api-key': NOWPAYMENTS_API_KEY }
                    });
                    const realPayment = verifyResponse.data;
                    if (!realPayment || (realPayment.payment_status !== 'finished' && realPayment.payment_status !== 'confirmed')) {
                        console.warn(`🚨 [Fake Hack Attempt Blocked] Payment ID ${paymentId} is NOT verified!`);
                        return res.status(400).send('Fake payment rejected');
                    }
                } catch (verifyErr) {
                    console.error("NOWPayments Verification Error:", verifyErr.message);
                    return res.status(400).send('Payment verification failed');
                }
            }

            const orderRef = db.ref(`crypto_deposit_orders/${orderId}`);
            
            // ডাবল ব্যালেন্স ক্রেডিট আটকানোর জন্য অ্যাটমিক ট্রানজ্যাকশন লক (Atomic Status Lock)
            const lockResult = await orderRef.child('status').transaction((currentStatus) => {
                if (currentStatus === 'completed') {
                    return; // অলরেডি কমপ্লিট হয়ে থাকলে প্রসেস বাতিল করবে
                }
                return 'completed';
            });

            // এই রিকোয়েস্টটিই প্রথম স্ট্যাটাস 'completed' করতে পেরেছে কি না যাচাই
            if (lockResult.committed && lockResult.snapshot.val() === 'completed') {
                const orderSnap = await orderRef.once('value');
                const order = orderSnap.val() || {};
                
                await orderRef.child('completedAt').set(Date.now());
                const userId = order.userId;
                const finalAmount = parseFloat(order.amountUSD) || paidUSD;

                if (!userId || finalAmount <= 0) {
                    return res.status(200).send('OK');
                }

                // ইউজার ডাটা ফেচ করা
                const userSnap = await db.ref(`users/${userId}`).once('value');
                const userData = userSnap.val() || {};

                const updates = {};

                // ১. প্রোমো কোড বোনাস ক্যালকুলেশন
                let bonusAmount = 0;
                if (order.promoCode) {
                    const promoSnap = await db.ref(`admin/promo_codes/${order.promoCode}`).once('value');
                    const promo = promoSnap.val();
                    if (promo && promo.status === 'active' && finalAmount >= (promo.minDeposit || 10)) {
                        let isValidPromo = true;
                        if (promo.isFirstDepositOnly) {
                            const depCount = (userData.taskProgress && userData.taskProgress.depositCount) ? userData.taskProgress.depositCount : 0;
                            if (depCount > 0) isValidPromo = false;
                        }
                        const usageCount = (userData.promoUsage && userData.promoUsage[order.promoCode]) || 0;
                        const limit = (order.promoCode === 'IC-50P-300TEX' || order.promoCode === 'IC-150P-5K') ? 3 : 2;
                        if (isValidPromo && usageCount < limit) {
                            bonusAmount = parseFloat((finalAmount * (promo.bonusPercentage / 100)).toFixed(2));
                            if (promo.maxBonus) {
                                bonusAmount = Math.min(bonusAmount, promo.maxBonus);
                            }
                            updates[`users/${userId}/promoUsage/${order.promoCode}`] = firebase.database.ServerValue.increment(1);
                        }
                    }
                }

                // ২. ব্যালেন্স ও হিস্ট্রি আপডেট অবজেক্ট
                updates[`users/${userId}/realBalance`] = firebase.database.ServerValue.increment(finalAmount);
                if (bonusAmount > 0) {
                    updates[`users/${userId}/bonusBalance`] = firebase.database.ServerValue.increment(bonusAmount);
                    updates[`users/${userId}/maxBonusLimit`] = firebase.database.ServerValue.increment(bonusAmount);
                }
                updates[`users/${userId}/lastDepositDate`] = Date.now();
                updates[`users/${userId}/taskProgress/totalDepositAmount`] = firebase.database.ServerValue.increment(finalAmount);
                updates[`users/${userId}/taskProgress/currentDepositAmount`] = firebase.database.ServerValue.increment(finalAmount);
                updates[`users/${userId}/taskProgress/depositCount`] = firebase.database.ServerValue.increment(1);
                updates[`users/${userId}/dailyBonus/qualifyingDeposit`] = firebase.database.ServerValue.increment(finalAmount);
                updates[`users/${userId}/transactions/${orderId}/status`] = 'succeeded';
                updates[`users/${userId}/transactions/${orderId}/processedByServer`] = true;
                updates[`depositRequests/${orderId}/processedByServer`] = true;

                // ৩. ৫% রেফারেল কমিশন স্বয়ংক্রিয়ভাবে মেন্টর ওয়ালেটে পাঠানো
                if (userData.mentorId) {
                    const mentorId = userData.mentorId;
                    const commission = parseFloat((finalAmount * 0.05).toFixed(2));
                    
                    if (commission > 0) {
                        updates[`mentors/${mentorId}/commissionWallet/balance`] = firebase.database.ServerValue.increment(commission);
                        updates[`mentors/${mentorId}/commissionWallet/totalEarned`] = firebase.database.ServerValue.increment(commission);
                        updates[`users/${mentorId}/commissionWallet/balance`] = firebase.database.ServerValue.increment(commission);
                        updates[`users/${mentorId}/commissionWallet/totalEarned`] = firebase.database.ServerValue.increment(commission);

                        const commTx = `REFBONUS_${Date.now()}`;
                        updates[`users/${mentorId}/transactions/${commTx}`] = {
                            id: commTx,
                            timestamp: Date.now(),
                            status: 'succeeded',
                            amount: commission,
                            method: 'Referral Commission (5%)',
                            type: 'bonus'
                        };
                    }

                    // ৪. ফার্স্ট ডিপোজিট বোনাস টাস্ক ($৫ বোনাস ১০টি ট্রেডের জন্য)
                    if (!userData.firstDepositDone) {
                        updates[`users/${userId}/firstDepositDone`] = true;
                        const now = Date.now();
                        const createdAt = userData.createdAt || now;
                        const hoursSinceRegistration = (now - createdAt) / (1000 * 60 * 60);

                        if (hoursSinceRegistration <= 24) {
                            updates[`users/${userId}/referralBonusTask`] = {
                                status: 'active',
                                targetTrades: 10,
                                currentTrades: 0,
                                mentorId: mentorId,
                                activatedAt: now
                            };
                        }
                    }
                }

                await db.ref().update(updates);

                // টেলিগ্রাম চ্যানেল/বটে ইনস্ট্যান্ট অ্যালার্ট পাঠানো
                sendTgMessage(
                    `⚡ <b>Crypto Deposit Auto-Approved!</b>\n\n` +
                    `👤 <b>User:</b> ${order.userName || 'Trader'} (<code>${userId}</code>)\n` +
                    `💰 <b>Deposited:</b> $${finalAmount.toFixed(2)} USD\n` +
                    (bonusAmount > 0 ? `🎁 <b>Bonus Credited:</b> $${bonusAmount.toFixed(2)} USD\n` : '') +
                    `🔗 <b>Method:</b> ${(order.currencySymbol || 'CRYPTO').toUpperCase()}\n` +
                    `🧾 <b>Order ID:</b> <code>${orderId}</code>`
                ).catch(() => {});

                console.log(`🎉 [Crypto Deposit Success] $${finalAmount} credited to user: ${userId}`);
            } else {
                console.log(`ℹ️ [Crypto Webhook] Order ${orderId} already processed.`);
            }
        } else if ((paymentStatus === 'failed' || paymentStatus === 'expired' || paymentStatus === 'refunded') && orderId) {
            await cancelUnpaidCryptoOrder(orderId, paymentStatus);
        }
        res.status(200).send('OK');
    } catch (e) {
        console.error("Crypto Webhook Process Error:", e.message);
        res.status(500).send('Error');
    }
});

async function cancelUnpaidCryptoOrder(orderId, reason = 'canceled') {
    if (!orderId) return { ok: false, status: 'invalid' };
    const orderRef = db.ref(`crypto_deposit_orders/${orderId}`);
    const orderSnap = await orderRef.once('value');
    if (!orderSnap.exists()) return { ok: false, status: 'not_found' };
    const order = orderSnap.val() || {};
    const lock = await orderRef.child('status').transaction(curr => {
        if (curr === 'completed' || curr === 'confirming' || curr === 'sending') return;
        return 'canceled';
    });
    if (lock.committed && lock.snapshot.val() === 'canceled') {
        const updates = {};
        updates[`crypto_deposit_orders/${orderId}/canceledAt`] = Date.now();
        updates[`crypto_deposit_orders/${orderId}/cancelReason`] = String(reason || 'canceled');
        if (order.userId) {
            updates[`users/${order.userId}/transactions/${orderId}/status`] = 'canceled';
            updates[`users/${order.userId}/transactions/${orderId}/processedByServer`] = true;
        }
        await db.ref().update(updates);
        return { ok: true, status: 'canceled' };
    }
    return { ok: false, status: order.status || 'locked' };
}

app.post('/api/crypto/cancel-order', async (req, res) => {
    try {
        const { userId, orderId } = req.body || {};
        if (!userId || !orderId) return res.status(400).json({ error: 'Missing userId or orderId' });
        const orderSnap = await db.ref(`crypto_deposit_orders/${orderId}`).once('value');
        if (!orderSnap.exists()) return res.status(404).json({ error: 'Order not found' });
        const order = orderSnap.val() || {};
        if (order.userId !== userId) return res.status(403).json({ error: 'Unauthorized order' });
        const result = await cancelUnpaidCryptoOrder(orderId, 'user_back_or_cancel');
        res.json({ success: true, ...result });
    } catch (e) {
        console.error('Crypto Cancel Order Error:', e.message);
        res.status(500).json({ error: e.message });
    }
});

// Expire stale unpaid crypto orders older than 60 minutes so they never remain Pending forever
setInterval(async () => {
    try {
        const cutoff = Date.now() - 60 * 60 * 1000;
        const snap = await db.ref('crypto_deposit_orders').orderByChild('status').equalTo('waiting').once('value');
        if (!snap.exists()) return;
        const orders = snap.val() || {};
        for (const [oid, ord] of Object.entries(orders)) {
            if (ord && ord.createdAt && ord.createdAt < cutoff) {
                await cancelUnpaidCryptoOrder(oid, 'expired_timeout');
            }
        }
    } catch (e) {
        console.warn('Stale crypto order cleanup error:', e.message);
    }
}, 15 * 60 * 1000);

// ⚡ HIGH-PERFORMANCE IN-MEMORY TRADE RESOLUTION ENGINE (Zero-Bandwidth, Batched 100+ Concurrent Safe, Non-Fake Sync)
const processingTrades = new Set(); // ডাবল রেজোলিউশন প্রতিরোধক মেমোরি গার্ড
const tgQueuedOpenIds = new Set();  // টেলিগ্রাম ওপেনিং নোটিফিকেশন ডুপ্লিকেট গার্ড
let isResolvingTrades = false;

async function flushFirebaseUpdateChunks(jobs) {
    if (!jobs || jobs.length === 0) return;

    // Group jobs into chunks where each user/mentor only appears once per chunk (prevents overwriting ServerValue.increment)
    const chunks = [];
    for (const job of jobs) {
        let placed = false;
        for (const chunk of chunks) {
            if (chunk.jobs.length < 25 && !chunk.touchedUids.has(job.uid) && (!job.mentorUid || !chunk.touchedUids.has(job.mentorUid))) {
                chunk.jobs.push(job);
                chunk.touchedUids.add(job.uid);
                if (job.mentorUid) chunk.touchedUids.add(job.mentorUid);
                Object.assign(chunk.updates, job.updates);
                placed = true;
                break;
            }
        }
        if (!placed) {
            const touchedUids = new Set([job.uid]);
            if (job.mentorUid) touchedUids.add(job.mentorUid);
            chunks.push({ jobs: [job], touchedUids, updates: { ...job.updates } });
        }
    }

    await Promise.all(chunks.map(async (chunk) => {
        try {
            await db.ref().update(chunk.updates);
        } catch (err) {
            console.error('[Batch Trade Flush] Chunk error, falling back to per-trade update:', err.message);
            for (const j of chunk.jobs) {
                try {
                    await db.ref().update(j.updates);
                } catch (e2) {
                    console.error(`[Trade Flush] Failed trade ${j.tradeId}:`, e2.message);
                }
            }
        }
    }));
}

const recentlySettledTrades = new Map(); // tradeId -> settledTimestamp (prevents any stale Firebase child_changed replay)

async function runTradeResolutionLoop() {
    if (isResolvingTrades) return;
    isResolvingTrades = true;
    const now = Date.now();
    const pendingFlushJobs = [];

    if (recentlySettledTrades.size > 0) {
        for (const [sid, ts] of recentlySettledTrades.entries()) {
            if (now - ts > 60000) recentlySettledTrades.delete(sid);
        }
    }

    try {
        const users = usersCache;
        if (!users || Object.keys(users).length === 0) return;

        // Snapshot each market's active trades ONCE per resolution pass so deleting trade #1..#99 never causes trade #100 to see 0 peers
        const marketTradesSnapshot = {};
        const getSnapshotForMarket = (marketKey) => {
            const mp = marketPathFromId(marketKey) || String(marketKey);
            if (!marketTradesSnapshot[mp]) {
                marketTradesSnapshot[mp] = getActiveTradesForMarket(marketKey);
            }
            return marketTradesSnapshot[mp];
        };

        for (const uid in users) {
            const user = users[uid];
            if (!user || !user.activeTrades) continue;

            for (const tradeId in user.activeTrades) {
                const trade = user.activeTrades[tradeId];
                if (!trade || processingTrades.has(tradeId) || recentlySettledTrades.has(tradeId)) continue;

                const payoutRate = parseFloat(trade.payoutRate) || 1.85;

                // ১. টেলিগ্রামে ওপেনিং ট্রেড নোটিফিকেশন (Non-blocking queue, never locks trade resolution)
                if (!trade.tgMessageId && !trade.isDemo && !trade.isTournament && !tgQueuedOpenIds.has(tradeId)) {
                    tgQueuedOpenIds.add(tradeId);
                    const realBal = parseFloat(user.realBalance || 0);
                    const bonusBal = parseFloat(user.bonusBalance || 0);
                    const currentBal = realBal + bonusBal;
                    const previousBal = currentBal + parseFloat(trade.amount || 0);
                    const expWinBal = currentBal + (parseFloat(trade.amount || 0) * payoutRate);

                    const rawDurSec = trade.durationSeconds
                        ? parseFloat(trade.durationSeconds)
                        : (trade.durationMinutes
                            ? parseFloat(trade.durationMinutes) * 60
                            : (trade.expiryTimestamp && (trade.timestamp || trade.openTime)
                                ? Math.max(1, Math.round((trade.expiryTimestamp - (trade.timestamp || trade.openTime)) / 1000))
                                : (parseFloat(trade.duration) || 60)));
                    const durLabel = rawDurSec >= 60
                        ? `${(rawDurSec / 60) % 1 === 0 ? (rawDurSec / 60) : (rawDurSec / 60).toFixed(1)} min (${Math.round(rawDurSec)}s)`
                        : `${Math.round(rawDurSec)} sec`;

                    const msg = `🟢 <b>New Trade Opened</b>\n\n` +
                        `👤 <b>Name:</b> ${user.name || 'Trader'}\n` +
                        `🆔 <b>UID:</b> ${uid}\n` +
                        `📈 <b>Market:</b> ${trade.market}\n` +
                        `⏱ <b>Duration:</b> ${durLabel}\n` +
                        `📊 <b>Direction:</b> ${trade.direction}\n` +
                        `💵 <b>Amount:</b> $${trade.amount}\n` +
                        `⏮ <b>Previous Total Balance:</b> $${previousBal.toFixed(2)}\n` +
                        `💰 <b>Current Total Balance:</b> $${currentBal.toFixed(2)} (Real: $${realBal.toFixed(2)} | Bonus: $${bonusBal.toFixed(2)})\n\n` +
                        `💸 <b>Total Balance if Win:</b> $${expWinBal.toFixed(2)}\n` +
                        `💸 <b>Total Balance if Loss:</b> $${currentBal.toFixed(2)}`;

                    enqueueTgNotification(msg, null, (msgId) => {
                        if (msgId && user.activeTrades && user.activeTrades[tradeId]) {
                            trade.tgMessageId = msgId;
                            db.ref(`users/${uid}/activeTrades/${tradeId}/tgMessageId`).set(msgId).catch(() => {});
                        }
                    });
                }

                // ২. ট্রেডের সময় শেষ হলে রেজোলিউশন করা
                if (now >= trade.expiryTimestamp) {
                    processingTrades.add(tradeId);

                    try {
                        const mId = trade.marketId || trade.market;
                        const market = findMarket(mId);

                        const candidateKeys = [
                            trade.marketId,
                            trade.market,
                            trade.asset,
                            mId,
                            marketPathFromId(trade.marketId),
                            marketPathFromId(trade.market),
                            market ? market.marketId : null,
                            market ? market.marketPath : null
                        ].filter(Boolean);

                        // Check for admin override from multiple sources (Direct trade override > Market command)
                        let override = trade.adminOverride;
                        if (!override && tradeOverridesDb[tradeId] && (now - (tradeOverridesDb[tradeId].timestamp || 0) < 600000)) {
                            override = tradeOverridesDb[tradeId];
                        }
                        if (!override) {
                            for (const k of candidateKeys) {
                                if (activeTradesDb[k] && activeTradesDb[k][tradeId] && activeTradesDb[k][tradeId].adminOverride) {
                                    override = activeTradesDb[k][tradeId].adminOverride;
                                    break;
                                }
                                if (activeCommandsDb[k] && isCommandActive(activeCommandsDb[k], now)) {
                                    override = activeCommandsDb[k];
                                    break;
                                }
                            }
                        }
                        if (!override && market && market.activeAdminCommand && isCommandActive(market.activeAdminCommand, now)) {
                            override = market.activeAdminCommand;
                        }

                        let forcedOutcome = null;
                        if (override) {
                            if (override.outcome === 'WIN' || override.targetOutcome === 'WIN') forcedOutcome = 'win';
                            else if (override.outcome === 'LOSS' || override.targetOutcome === 'LOSS') forcedOutcome = 'loss';
                            else if (override.command === 'GREEN' || override.bias === 'GREEN') {
                                forcedOutcome = (trade.direction === 'UP') ? 'win' : 'loss';
                            } else if (override.command === 'RED' || override.bias === 'RED') {
                                forcedOutcome = (trade.direction === 'DOWN') ? 'win' : 'loss';
                            }
                        }

                        // Multi-Trade Check ONLY against other users expiring in the SAME expiry window!
                        const allMarketTrades = getSnapshotForMarket(mId);
                        const sameExpiryOtherUsers = allMarketTrades.filter(t =>
                            t.uid !== uid &&
                            Math.abs((t.expiryTimestamp || 0) - (trade.expiryTimestamp || 0)) < 5000
                        );
                        const isMultiUserTrade = sameExpiryOtherUsers.length > 0;

                        const updates = {};
                        let deferredDelta = 0;

                        // If single user in this expiry window and no manual override, run deterministic engine
                        if (!forcedOutcome && !isMultiUserTrade) {
                            const evalRes = evaluateSingleUserTradeOutcome(user, trade.amount);
                            forcedOutcome = evalRes.willWin ? 'win' : 'loss';
                            deferredDelta = evalRes.deferredDelta || 0;
                            if (deferredDelta !== 0) {
                                const nextDeferred = Math.max(0, (parseInt(user.deferredWins) || 0) + deferredDelta);
                                user.deferredWins = nextDeferred;
                                updates[`users/${uid}/deferredWins`] = nextDeferred;
                            }
                        }

                        const betAmount = parseFloat(trade.amount) || 0;
                        const openPrice = parseFloat(trade.openPrice) || 0;
                        let closingPrice = trade.lockedClosingPrice;
                        let matchedCandle = null;

                        if (market && market.history && market.history.length > 0) {
                            matchedCandle = market.history.find(c => Math.abs((c.timestamp + TIMEFRAME) - trade.expiryTimestamp) < 3000);
                            if (matchedCandle && matchedCandle.isPredetermined && matchedCandle.targetClose !== undefined && now >= matchedCandle.timestamp + TIMEFRAME && matchedCandle.close !== matchedCandle.targetClose) {
                                matchedCandle.close = roundPrice(matchedCandle.targetClose);
                                matchedCandle.high = roundPrice(Math.max(matchedCandle.high, matchedCandle.close, matchedCandle.open));
                                matchedCandle.low = roundPrice(Math.min(matchedCandle.low, matchedCandle.close, matchedCandle.open));
                                broadcastCandle(market.marketId, matchedCandle);
                            }
                            if (!matchedCandle) {
                                matchedCandle = market.history.find(c => trade.expiryTimestamp >= c.timestamp && trade.expiryTimestamp <= (c.timestamp + TIMEFRAME + 1000));
                            }
                        }

                        if (closingPrice === undefined || closingPrice === null) {
                            if (matchedCandle) {
                                // If expiring mid-candle (intra-minute dynamic expiry), use live currentPrice; if at candle boundary, use candle.close
                                const isBoundary = Math.abs((matchedCandle.timestamp + TIMEFRAME) - trade.expiryTimestamp) < 3000;
                                closingPrice = isBoundary ? matchedCandle.close : (market.currentPrice || matchedCandle.close);
                            } else {
                                closingPrice = market?.currentPrice || openPrice;
                            }
                        }

                        let diff = closingPrice - openPrice;
                        const precision = 0.000001;
                        let result = 'push', payout = betAmount, profitChange = 0;

                        if (forcedOutcome === 'win') {
                            if ((trade.direction === 'UP' && diff <= precision) || (trade.direction === 'DOWN' && diff >= -precision)) {
                                closingPrice = (trade.direction === 'UP') ? roundPrice(openPrice + (openPrice * 0.00035)) : roundPrice(openPrice - (openPrice * 0.00035));
                                diff = closingPrice - openPrice;
                                // Keep chart candle 100% synced so there is NEVER a fake chart vs result mismatch
                                if (matchedCandle && market && !isMultiUserTrade) {
                                    matchedCandle.close = closingPrice;
                                    matchedCandle.targetClose = closingPrice;
                                    matchedCandle.high = roundPrice(Math.max(matchedCandle.high, closingPrice, matchedCandle.open));
                                    matchedCandle.low = roundPrice(Math.min(matchedCandle.low, closingPrice, matchedCandle.open));
                                    broadcastCandle(market.marketId, matchedCandle);
                                }
                            }
                            result = 'win';
                            payout = betAmount * payoutRate;
                            profitChange = payout - betAmount;
                        } else if (forcedOutcome === 'loss') {
                            if ((trade.direction === 'UP' && diff >= -precision) || (trade.direction === 'DOWN' && diff <= precision)) {
                                closingPrice = (trade.direction === 'UP') ? roundPrice(openPrice - (openPrice * 0.00035)) : roundPrice(openPrice + (openPrice * 0.00035));
                                diff = closingPrice - openPrice;
                                if (matchedCandle && market && !isMultiUserTrade) {
                                    matchedCandle.close = closingPrice;
                                    matchedCandle.targetClose = closingPrice;
                                    matchedCandle.high = roundPrice(Math.max(matchedCandle.high, closingPrice, matchedCandle.open));
                                    matchedCandle.low = roundPrice(Math.min(matchedCandle.low, closingPrice, matchedCandle.open));
                                    broadcastCandle(market.marketId, matchedCandle);
                                }
                            }
                            result = 'loss';
                            payout = 0;
                            profitChange = -betAmount;
                        } else {
                            if (Math.abs(diff) <= precision) {
                                result = 'push';
                                payout = betAmount;
                                profitChange = 0;
                            } else if ((diff > precision && trade.direction === 'UP') || (diff < -precision && trade.direction === 'DOWN')) {
                                result = 'win';
                                payout = betAmount * payoutRate;
                                profitChange = payout - betAmount;
                            } else {
                                result = 'loss';
                                payout = 0;
                                profitChange = -betAmount;
                            }
                        }

                        trade.lockedClosingPrice = closingPrice;

                        let updatedRealBal = parseFloat(user.realBalance || 0);
                        let updatedBonusBal = parseFloat(user.bonusBalance || 0);
                        let jobMentorUid = null;

                        if (!trade.isDemo && !trade.isTournament) {
                            const realAmt = parseFloat(trade.realAmount) || 0;
                            const bonusAmt = parseFloat(trade.bonusAmount) || 0;

                            let toBonus = 0;
                            let toReal = 0;

                            if (result === 'push') {
                                if (realAmt > 0) {
                                    updates[`users/${uid}/realBalance`] = firebase.database.ServerValue.increment(realAmt);
                                    updatedRealBal += realAmt;
                                }
                                if (bonusAmt > 0) {
                                    updates[`users/${uid}/bonusBalance`] = firebase.database.ServerValue.increment(bonusAmt);
                                    updatedBonusBal += bonusAmt;
                                }
                            } else if (result === 'win') {
                                const maxB = parseFloat(user.maxBonusLimit) || 0;
                                const curB = parseFloat(user.bonusBalance) || 0;
                                const refillNeeded = Math.max(0, maxB - curB);

                                if (payout <= refillNeeded) {
                                    toBonus = payout;
                                } else {
                                    toBonus = refillNeeded;
                                    toReal = payout - refillNeeded;
                                }

                                if (toBonus > 0) {
                                    updates[`users/${uid}/bonusBalance`] = firebase.database.ServerValue.increment(toBonus);
                                    updatedBonusBal += toBonus;
                                }
                                if (toReal > 0) {
                                    updates[`users/${uid}/realBalance`] = firebase.database.ServerValue.increment(toReal);
                                    updatedRealBal += toReal;
                                }
                            }

                            user.realBalance = updatedRealBal;
                            user.bonusBalance = updatedBonusBal;

                            updates[`users/${uid}/totalProfitLoss`] = firebase.database.ServerValue.increment(profitChange);

                            const todayUTC = new Date().toISOString().slice(0, 10);
                            if (user.dailyProfitDate !== todayUTC) {
                                updates[`users/${uid}/dailyProfit`] = profitChange;
                                updates[`users/${uid}/dailyProfitDate`] = todayUTC;
                                user.dailyProfitDate = todayUTC;
                                user.dailyProfit = profitChange;
                            } else {
                                updates[`users/${uid}/dailyProfit`] = firebase.database.ServerValue.increment(profitChange);
                                user.dailyProfit = (parseFloat(user.dailyProfit) || 0) + profitChange;
                            }

                            const newTotalBal = Math.max(0, updatedRealBal + updatedBonusBal);
                            let trail = user.tradeTrail;
                            if (!trail && newTotalBal > 0) {
                                trail = initUserTradeTrail(newTotalBal);
                                updates[`users/${uid}/tradeTrail`] = trail;
                                user.tradeTrail = trail;
                            } else if (trail) {
                                if (result === 'win') {
                                    trail.consecutiveWins = (trail.consecutiveWins || 0) + 1;
                                    trail.consecutiveLosses = 0;
                                } else if (result === 'loss') {
                                    trail.consecutiveLosses = (trail.consecutiveLosses || 0) + 1;
                                    trail.consecutiveWins = 0;
                                }
                                advanceUserTradeTrail(trail, newTotalBal);
                                updates[`users/${uid}/tradeTrail`] = trail;
                                user.tradeTrail = trail;
                            }

                            // In-memory referral bonus task check (zero blocking DB reads!)
                            const task = user.referralBonusTask;
                            if (task && task.status === 'active') {
                                const newTrades = (task.currentTrades || 0) + 1;
                                const finalBalance = newTotalBal;

                                if (newTrades >= 10 && finalBalance >= 0.5) {
                                    task.status = 'completed';
                                    task.currentTrades = 10;
                                    updates[`users/${uid}/referralBonusTask/status`] = 'completed';
                                    updates[`users/${uid}/referralBonusTask/currentTrades`] = 10;

                                    const finalTaskMentorUid = mentorCodeToUid[String(task.mentorId)] || task.mentorId;
                                    jobMentorUid = finalTaskMentorUid;

                                    updates[`mentors/${finalTaskMentorUid}/commissionWallet/balance`] = firebase.database.ServerValue.increment(5);
                                    updates[`mentors/${finalTaskMentorUid}/commissionWallet/totalEarned`] = firebase.database.ServerValue.increment(5);
                                    updates[`users/${finalTaskMentorUid}/commissionWallet/balance`] = firebase.database.ServerValue.increment(5);
                                    updates[`users/${finalTaskMentorUid}/commissionWallet/totalEarned`] = firebase.database.ServerValue.increment(5);

                                    const historyId = Date.now() + Math.random().toString(36).substr(2, 5);
                                    updates[`users/${finalTaskMentorUid}/transactions/${historyId}`] = {
                                        id: historyId,
                                        type: 'referral_bonus',
                                        amount: 5,
                                        timestamp: Date.now(),
                                        status: 'completed',
                                        note: `Bonus for ${uid} completing 10 trades`
                                    };
                                    console.log(`[Referral Task] Mentor ${finalTaskMentorUid} received $5 for user ${uid} completing 10 trades.`);
                                } else if (finalBalance < 0.5) {
                                    task.status = 'failed_balance';
                                    task.currentTrades = newTrades;
                                    updates[`users/${uid}/referralBonusTask/status`] = 'failed_balance';
                                    updates[`users/${uid}/referralBonusTask/currentTrades`] = newTrades;
                                } else {
                                    task.currentTrades = newTrades;
                                    updates[`users/${uid}/referralBonusTask/currentTrades`] = newTrades;
                                }
                            }
                        }

                        if (user.tradeLoop && user.tradeLoop.enabled && Array.isArray(user.tradeLoop.sequence) && user.tradeLoop.sequence.length > 0) {
                            const seqLen = user.tradeLoop.sequence.length;
                            const currentIdx = parseInt(user.tradeLoop.currentIndex) || 0;
                            let nextIdx = currentIdx + 1;
                            if (nextIdx >= seqLen) {
                                nextIdx = (user.tradeLoop.repeat !== false) ? 0 : seqLen - 1;
                            }
                            updates[`users/${uid}/tradeLoop/currentIndex`] = nextIdx;
                            user.tradeLoop.currentIndex = nextIdx;
                        }

                        // Remove active trade from user & all admin/markets keys
                        updates[`users/${uid}/activeTrades/${tradeId}`] = null;
                        if (trade.marketId) updates[`admin/markets/${trade.marketId}/activeTrades/${tradeId}`] = null;
                        const mPathClean = marketPathFromId(mId);
                        if (mPathClean) updates[`admin/markets/${mPathClean}/activeTrades/${tradeId}`] = null;

                        const historyEntry = { ...trade, closePrice: closingPrice, payout, result, timestamp: Date.now() };
                        updates[`users/${uid}/tradeHistory/${tradeId}`] = historyEntry;

                        // Remove from in-memory caches immediately so next loop won't re-pick
                        if (user.activeTrades) delete user.activeTrades[tradeId];
                        if (mPathClean && activeTradesByMarketPath[mPathClean]) {
                            activeTradesByMarketPath[mPathClean].delete(tradeId);
                        }
                        recentlySettledTrades.set(tradeId, now);
                        tgQueuedOpenIds.delete(tradeId);

                        pendingFlushJobs.push({
                            uid,
                            tradeId,
                            mentorUid: jobMentorUid,
                            updates,
                            tgReplyId: trade.tgMessageId || null,
                            tgText: trade.tgMessageId
                                ? `${result === 'win' ? '✅' : (result === 'loss' ? '❌' : '🔄')} <b>Trade Closed: ${result.toUpperCase()}</b>\n` +
                                  `💵 <b>Payout:</b> $${payout.toFixed(2)}\n` +
                                  `💰 <b>Current Total Balance:</b> $${(updatedRealBal + updatedBonusBal).toFixed(2)} (Real: $${updatedRealBal.toFixed(2)} | Bonus: $${updatedBonusBal.toFixed(2)})`
                                : null
                        });
                    } catch (tradeErr) {
                        console.error(`[Resolution Error] Trade ${tradeId}:`, tradeErr);
                        processingTrades.delete(tradeId);
                    }
                }
            }
        }

        if (pendingFlushJobs.length > 0) {
            await flushFirebaseUpdateChunks(pendingFlushJobs);
            for (const job of pendingFlushJobs) {
                processingTrades.delete(job.tradeId);
                if (job.tgText) {
                    enqueueTgNotification(job.tgText, job.tgReplyId);
                }
            }
        }
    } catch (e) {
        console.log("Server Resolution Loop Error:", e);
    } finally {
        isResolvingTrades = false;
        setTimeout(runTradeResolutionLoop, 400);
    }
}
setTimeout(runTradeResolutionLoop, 1000);


// =====================================================================
// 🔥 BULLETPROOF TELEGRAM BOT ENGINE & KEEP-ALIVE 24/7 ENGINE 🔥
// =====================================================================
const https = require('https');
let lastUpdateId = 0;

const activeLinkingSessions = {};
const activeSupportSessions = {};
const adminSupportMap = {};
const ADMIN_OWNER_ID = "7504616242";

// 1. Render-Keep Alive Mechanism (Self-Ping every 10 minutes, no database spam)
setInterval(async () => {
    if (cachedServerUrl && cachedServerUrl.startsWith('https://')) {
        try {
            await axios.get(`${cachedServerUrl}/ping`);
            console.log("⚙️ Render Keep-Alive: OK");
        } catch (e) {}
    }
}, 10 * 60 * 1000);

// 2. Hourly Heartbeat & Monthly Salary Engine (Clean, No Telegram Spam)
setInterval(async () => {
    try {
        await db.ref('admin/server_status').set({
            lastActive: Date.now(),
            version: 'V35.0'
        });
        
        // ==========================================
        // HOURLY MONTHLY SALARY ENGINE
        // ==========================================
        const mentorsSnap = await db.ref('mentors').once('value');
        if (mentorsSnap.exists()) {
            const now = Date.now();
            const updates = {};
            const mentorsData = mentorsSnap.val();
            
            for (const mentorId in mentorsData) {
                const mentor = mentorsData[mentorId];
                const realActive = mentor.studentCount?.active || 0;
                const botActive = mentor.studentCount?.botActive || 0;
                const activeUsers = realActive + botActive;
                
                if (activeUsers >= 15 && !mentor.salaryActive) {
                    // First time activating salary program
                    updates[`mentors/${mentorId}/salaryActive`] = true;
                    updates[`mentors/${mentorId}/salaryStartDate`] = now;
                    updates[`mentors/${mentorId}/lastSalaryDate`] = now;
                    updates[`mentors/${mentorId}/cycleMinActive`] = activeUsers;
                    
                    sendPingBotAlert(`🎉 <b>New Salary Enrollment!</b>\nMentor ID: <code>${mentorId}</code>\nActive Users: ${activeUsers}\nStatus: Entered Salary Program.`);
                } else if (activeUsers < 15 && mentor.salaryActive) {
                    // Demotion: Drop out of salary program
                    updates[`mentors/${mentorId}/salaryActive`] = false;
                    sendPingBotAlert(`⚠️ <b>Salary Program Demotion!</b>\nMentor ID: <code>${mentorId}</code>\nActive Users: ${activeUsers}\nStatus: Removed from Salary Program.`);
                } else if (activeUsers >= 15 && mentor.salaryActive) {
                    if (mentor.cycleMinActive === undefined || activeUsers < mentor.cycleMinActive) {
                        updates[`mentors/${mentorId}/cycleMinActive`] = activeUsers;
                    }
                    
                    // Auto Cycle Generation
                    const startDate = mentor.salaryStartDate || now;
                    const lastDate = mentor.lastSalaryDate || startDate;
                    const ldObj = new Date(lastDate);
                    const nextSalaryDate = new Date(ldObj.getFullYear(), ldObj.getMonth() + 1, 1).getTime();
                    
                    if (now >= nextSalaryDate) {
                        const cycleId = "CYC_" + lastDate;
                        if (!mentor.pendingSalaries || !mentor.pendingSalaries[cycleId]) {
                            const workedDays = Math.max(1, Math.ceil((nextSalaryDate - lastDate) / (1000 * 60 * 60 * 24)));
                            const effectiveActiveUsers = mentor.cycleMinActive !== undefined ? mentor.cycleMinActive : activeUsers;
                            
                            updates[`mentors/${mentorId}/pendingSalaries/${cycleId}`] = {
                                startDate: lastDate,
                                endDate: nextSalaryDate,
                                activeMembers: effectiveActiveUsers,
                                workedDays: workedDays,
                                status: 'pending',
                                timestamp: now
                            };
                            updates[`mentors/${mentorId}/lastSalaryDate`] = nextSalaryDate;
                            updates[`mentors/${mentorId}/cycleMinActive`] = activeUsers; // Reset for new cycle
                            
                            sendPingBotAlert(`💰 <b>Salary Generated!</b>\nMentor ID: <code>${mentorId}</code>\nCycle: ${new Date(lastDate).toLocaleDateString()} - ${new Date(nextSalaryDate).toLocaleDateString()}\nStatus: Pending Admin Approval.`);
                        }
                    }
                }
            }
            if (Object.keys(updates).length > 0) {
                await db.ref().update(updates);
            }
        }
    } catch (e) {
        console.log("Heartbeat/Salary Engine failed:", e.message);
    }
}, 60 * 60 * 1000); // প্রতি ১ ঘণ্টা পর পর পিং করবে এবং নতুন বটের মাধ্যমে নোটিফাই করবে

// Bulletproof message sending with retry
function sendTelegramMessage(chatId, text) {
    return new Promise((resolve) => {
        const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
        const payload = JSON.stringify({ chat_id: chatId, text: text, parse_mode: 'Markdown' });

        const req = https.request(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        }, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                try {
                    const data = JSON.parse(body);
                    if (data.ok && data.result) resolve(data.result.message_id);
                    else resolve(null);
                } catch (e) { resolve(null); }
            });
        });
        req.on('error', () => resolve(null));
        req.write(payload);
        req.end();
    });
}

function deleteTelegramMessage(chatId, messageId) {
    if (!messageId) return;
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/deleteMessage`;
    const payload = JSON.stringify({ chat_id: chatId, message_id: messageId });
    const req = https.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } });
    req.on('error', () => { }); req.write(payload); req.end();
}

function forwardTelegramMessage(toChatId, fromChatId, messageId) {
    return new Promise((resolve) => {
        const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/forwardMessage`;
        const payload = JSON.stringify({ chat_id: toChatId, from_chat_id: fromChatId, message_id: messageId });
        const req = https.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, (res) => {
            let body = ''; res.on('data', chunk => body += chunk);
            res.on('end', () => { try { const data = JSON.parse(body); resolve(data.ok && data.result ? data.result.message_id : null); } catch (e) { resolve(null); } });
        });
        req.on('error', () => resolve(null)); req.write(payload); req.end();
    });
}

// Robust recursive polling loop
function pollTelegramUpdates() {
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?offset=${lastUpdateId + 1}&timeout=10`;

    const req = https.get(url, (res) => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', async () => {
            try {
                const response = JSON.parse(body);
                if (response.ok && response.result.length > 0) {
                    for (const update of response.result) {
                        lastUpdateId = update.update_id;
                        if (update.message) {
                            const msgDate = update.message.date || 0;
                            const nowSec = Math.floor(Date.now() / 1000);
                            if (msgDate < nowSec - 60) continue; // Ignore expired messages

                            const text = update.message.text ? update.message.text.trim() : "";
                            const chatId = String(update.message.chat.id);
                            const textLower = text.toLowerCase();

                            if (chatId === ADMIN_OWNER_ID && update.message.reply_to_message) {
                                const replyToId = update.message.reply_to_message.message_id;
                                const targetUserId = adminSupportMap[replyToId];
                                if (targetUserId && text) await sendTelegramMessage(targetUserId, `💬 *Response from Support:* \n\n${text}`);
                                continue;
                            }

                            if (textLower === '/start') {
                                if (activeSupportSessions[chatId]) { await sendTelegramMessage(chatId, `⚠️ *Active Help Session*\nPlease end the active session first using /endhelp.`); continue; }
                                await sendTelegramMessage(chatId, `✨ *WELCOME TO ICTEX SECURE GATEWAY* ✨\n\nHello Trader! I am the official ICTEX Security and Referral Bot.\n\n*Available Commands:*\n🔑 /linkictex - Link account securely.\n👤 /accounts - View linked profile.\n🔍 /check <UID> - Verify your referred member stats.\n💬 /help - Open a direct support session.`);
                            }
                            else if (textLower === '/accounts') {
                                try {
                                    const snap = await db.ref('users').orderByChild('telegramChatId').equalTo(chatId).once('value');
                                    if (snap.exists()) {
                                        let u = null, uUid = '';
                                        snap.forEach(c => { u = c.val(); uUid = c.key; });
                                        const realBal = parseFloat(u.realBalance || 0).toFixed(2);
                                        const bonusBal = parseFloat(u.bonusBalance || 0).toFixed(2);
                                        const kyc = (u.kycStatus || 'unverified').toUpperCase();
                                        const numId = u.numericId || uUid.slice(-8);

                                        await sendTelegramMessage(chatId, 
                                            `👤 *LINKED ICTEX PROFILE*\n\n` +
                                            `📛 *Name:* ${u.name || u.displayName || 'Trader'}\n` +
                                            `📧 *Email:* \`${u.email || 'N/A'}\`\n` +
                                            `🆔 *Trader UID:* \`${numId}\`\n` +
                                            `🌍 *Country:* ${u.country || 'N/A'}\n` +
                                            `💰 *Real Balance:* $${realBal}\n` +
                                            `🎁 *Bonus Balance:* $${bonusBal}\n` +
                                            `🛡 *KYC Status:* ${kyc}\n` +
                                            `🔗 *Referral Code:* \`${numId}\`\n\n` +
                                            `_💡 Send /check <UID> to view your student details._`
                                        );
                                    } else {
                                        await sendTelegramMessage(chatId, `⚠️ *No Account Linked*\nNo ICTEX account is currently paired with this Telegram.\n\nUse /linkictex to pair your account.`);
                                    }
                                } catch (e) {
                                    console.error("/accounts error:", e);
                                    await sendTelegramMessage(chatId, `⚠️ Error fetching linked profile.`);
                                }
                            }
                            else if (textLower === '/linkictex') {
                                if (activeSupportSessions[chatId]) { await sendTelegramMessage(chatId, `⚠️ Please end the active help session first using /endhelp.`); continue; }
                                
                                // 1 Telegram = 1 Account Strict Restriction
                                const existingSnap = await db.ref('users').orderByChild('telegramChatId').equalTo(chatId).once('value');
                                if (existingSnap.exists()) {
                                    let existingNumId = '';
                                    existingSnap.forEach(c => { existingNumId = c.val().numericId || c.key.slice(-8); });
                                    await sendTelegramMessage(chatId, `⚠️ *ALREADY LINKED*\nThis Telegram is already bound to ICTEX Account \`#${existingNumId}\`.\n\n1 Telegram account can only be linked to 1 ICTEX account. Unlink from your profile first to switch.`);
                                    continue;
                                }

                                if (activeLinkingSessions[chatId]) {
                                    clearTimeout(activeLinkingSessions[chatId].timeoutRef);
                                    if (activeLinkingSessions[chatId].linkMessageId) deleteTelegramMessage(chatId, activeLinkingSessions[chatId].linkMessageId);
                                }
                                const linkMessageId = await sendTelegramMessage(chatId, `🔑 *ICTEX Secure Account Link Initiation*\nPlease go to your **ICTEX Trading Terminal -> Profile Settings**, copy your 15-digit secure linking code, and paste it here.\n\n*Code format:* \`XXXXX - XXXXX - XXXXX\``);
                                activeLinkingSessions[chatId] = {
                                    linkMessageId: linkMessageId,
                                    expiresAt: Date.now() + 60000,
                                    timeoutRef: setTimeout(async () => {
                                        if (linkMessageId) deleteTelegramMessage(chatId, linkMessageId);
                                        const expiredMessageId = await sendTelegramMessage(chatId, `⚠️ *Linking Session Expired*\nYour 1-minute account linking session has expired. Type /linkictex to start again.`);
                                        setTimeout(() => { if (expiredMessageId) deleteTelegramMessage(chatId, expiredMessageId); }, 10000);
                                        delete activeLinkingSessions[chatId];
                                    }, 60000)
                                };
                            }
                            else if (textLower.startsWith('/check') || /^\d{6,10}$/.test(text)) {
                                const checkTargetUid = textLower.startsWith('/check') ? text.replace('/check', '').trim() : text.trim();
                                if (!checkTargetUid) {
                                    await sendTelegramMessage(chatId, `💡 *Usage:* \`/check <Trader UID>\`\nExample: \`/check 07402558\``);
                                    continue;
                                }

                                // 1. Identify Requester's Referral Code
                                const myUserSnap = await db.ref('users').orderByChild('telegramChatId').equalTo(chatId).once('value');
                                if (!myUserSnap.exists()) {
                                    await sendTelegramMessage(chatId, `⚠️ *Link Required*\nPlease link your ICTEX account first using /linkictex to check your referral network.`);
                                    continue;
                                }

                                let myUser = null, myUid = '';
                                myUserSnap.forEach(c => { myUser = c.val(); myUid = c.key; });
                                const myRefCode = (myUser.numericId || myUid.slice(-8)).toString().toUpperCase();

                                // 2. Find Target User
                                const allUsersSnap = await db.ref('users').once('value');
                                const allUsers = allUsersSnap.exists() ? allUsersSnap.val() : {};
                                
                                let target = null, targetUid = '';
                                Object.keys(allUsers).forEach(uKey => {
                                    const u = allUsers[uKey];
                                    const numId = (u.numericId || '').toString();
                                    if (numId === checkTargetUid || uKey === checkTargetUid || uKey.slice(-8) === checkTargetUid) {
                                        target = u;
                                        targetUid = uKey;
                                    }
                                });

                                if (!target) {
                                    await sendTelegramMessage(chatId, `❌ *User Not Found*\nNo account exists with Trader UID \`${checkTargetUid}\`.`);
                                    continue;
                                }

                                // 3. Verify if target is in requester's referral network
                                const targetMentor = (target.mentorId || '').toString().toUpperCase();
                                if (targetMentor !== myRefCode && targetMentor !== myUid.toUpperCase()) {
                                    await sendTelegramMessage(chatId, 
                                        `❌ *NOT IN YOUR REFERRAL NETWORK*\n\n` +
                                        `Trader UID \`${checkTargetUid}\` did *NOT* register using your referral code (\`${myRefCode}\`).`
                                    );
                                    continue;
                                }

                                // 4. Compute Comprehensive Referral Statistics
                                const targetName = target.name || target.displayName || 'Trader';
                                const targetCountry = target.country || 'N/A';
                                const targetBalance = ((parseFloat(target.realBalance || 0)) + (parseFloat(target.bonusBalance || 0))).toFixed(2);
                                const targetPnl = parseFloat(target.totalProfitLoss || 0).toFixed(2);
                                
                                const totalDeposit = parseFloat(target.taskProgress?.totalDepositAmount || 0);
                                
                                // Fetch transactions for last deposit & total withdraw
                                const txs = target.transactions ? Object.values(target.transactions) : [];
                                let totalWithdraw = 0;
                                let lastDepositAmt = 0;
                                let lastDepositDate = 'N/A';

                                txs.forEach(t => {
                                    if (t.type === 'withdraw' && (t.status === 'succeeded' || t.status === 'completed')) {
                                        totalWithdraw += Math.abs(parseFloat(t.amount || 0));
                                    }
                                    if (t.type === 'deposit' && (t.status === 'succeeded' || t.status === 'completed')) {
                                        if (t.timestamp && (!lastDepositAmt || t.timestamp > (t._lastTs || 0))) {
                                            lastDepositAmt = Math.abs(parseFloat(t.amount || 0));
                                            lastDepositDate = new Date(t.timestamp).toLocaleDateString();
                                            t._lastTs = t.timestamp;
                                        }
                                    }
                                });

                                // Calculate Total Commission Earned From this user (5% deposit + $5 task if completed)
                                const depositCommission = totalDeposit * 0.05;
                                const taskBonus = (target.referralBonusTask && target.referralBonusTask.status === 'completed') ? 5 : 0;
                                const totalEarnedFromUser = depositCommission + taskBonus;

                                await sendTelegramMessage(chatId,
                                    `📊 *REFERRAL STUDENT REPORT*\n\n` +
                                    `👤 *Name:* ${targetName}\n` +
                                    `🆔 *Trader UID:* \`${target.numericId || targetUid.slice(-8)}\`\n` +
                                    `🌍 *Country:* ${targetCountry}\n` +
                                    `💰 *Real Balance:* $${targetBalance}\n` +
                                    `📈 *Overall PnL:* $${targetPnl}\n` +
                                    `💵 *Total Deposited:* $${totalDeposit.toFixed(2)}\n` +
                                    `🕒 *Last Deposit:* $${lastDepositAmt.toFixed(2)} (${lastDepositDate})\n` +
                                    `💸 *Total Withdrawn:* $${totalWithdraw.toFixed(2)}\n` +
                                    `────────────────────\n` +
                                    `🏆 *Your Total Earnings From User:* $${totalEarnedFromUser.toFixed(2)}\n` +
                                    `• 5% Deposit Commission: $${depositCommission.toFixed(2)}\n` +
                                    `• $5 First Deposit Bonus Task: ${taskBonus > 0 ? '✅ $5.00 Earned' : '⏳ In Progress / Not Met'}`
                                );
                            }
                            else if (textLower === '/help') {
                                if (activeSupportSessions[chatId]) { await sendTelegramMessage(chatId, `⚠️ You are already in an active support session.`); continue; }
                                activeSupportSessions[chatId] = { active: true, isFirstMessage: true };
                                await sendTelegramMessage(chatId, `💬 *ICTEX Help Desk Started*\nYou are now connected to the Support Desk. Please describe your problem in detail.\n\n🔒 _Tap /endhelp to close the session._`);
                            }
                            else if (textLower === '/endhelp' || textLower === '/end') {
                                if (activeSupportSessions[chatId]) {
                                    delete activeSupportSessions[chatId];
                                    await sendTelegramMessage(chatId, `🔒 *SUPPORT SESSION CLOSED*`);
                                }
                            }
                            else {
                                if (activeSupportSessions[chatId] && activeSupportSessions[chatId].active) {
                                    if (activeSupportSessions[chatId].isFirstMessage) {
                                        activeSupportSessions[chatId].isFirstMessage = false;
                                        await sendTelegramMessage(chatId, `Please wait, our support agents will contact you shortly.`);
                                    }
                                    const forwardedId = await forwardTelegramMessage(ADMIN_OWNER_ID, chatId, update.message.message_id);
                                    if (forwardedId) adminSupportMap[forwardedId] = chatId;
                                }
                                else {
                                    const session = activeLinkingSessions[chatId];
                                    if (session && Date.now() < session.expiresAt) {
                                        const codeMatch = text.match(/[a-zA-Z0-9]{5}\s*-\s*[a-zA-Z0-9]{5}\s*-\s*[a-zA-Z0-9]{5}/);
                                        if (codeMatch) {
                                            const linkCode = codeMatch[0].toUpperCase();
                                            const linkSnap = await db.ref(`telegram_links/${linkCode}`).once('value');
                                            if (linkSnap.exists()) {
                                                const uid = linkSnap.val().uid;

                                                // Enforce: 1 Telegram = 1 Account
                                                const existingSnap = await db.ref('users').orderByChild('telegramChatId').equalTo(chatId).once('value');
                                                if (existingSnap.exists()) {
                                                    let existingNumId = '';
                                                    existingSnap.forEach(c => { existingNumId = c.val().numericId || c.key.slice(-8); });
                                                    await sendTelegramMessage(chatId, `⚠️ *LINKING CANCELLED*\nThis Telegram is already bound to ICTEX Account \`#${existingNumId}\`. 1 Telegram account can only link 1 ICTEX account.`);
                                                    continue;
                                                }

                                                await db.ref(`users/${uid}`).update({ telegramChatId: chatId, twoFactorEnabled: true });
                                                await linkSnap.ref.remove();
                                                clearTimeout(session.timeoutRef);
                                                if (session.linkMessageId) deleteTelegramMessage(chatId, session.linkMessageId);
                                                delete activeLinkingSessions[chatId];
                                                await sendTelegramMessage(chatId, `🎉 *ACCOUNT PAIRED SUCCESSFULLY!* 🎉\nYour Telegram profile is now bound to ICTEX Account.\n\nType /accounts to view profile or /check <UID> to inspect referrals.`);
                                            } else {
                                                await sendTelegramMessage(chatId, `❌ *PAIRING ATTEMPT FAILED*\nThe linking code is invalid or expired.`);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            } catch (e) { console.log("Long Poll parsing error:", e.message); }

            // Recurse immediately for seamless polling
            setTimeout(pollTelegramUpdates, 800);
        });
        res.on('error', (err) => {
            console.log("TG Response error:", err.message);
            setTimeout(pollTelegramUpdates, 5000);
        });
    }).on('error', (err) => {
        console.log("TG Poll Network error:", err.message);
        setTimeout(pollTelegramUpdates, 5000); // Wait 5s and retry on network drop
    });

    // Prevent silent connection hanging (bot freeze bug fix)
    req.setTimeout(15000, () => {
        console.log("TG Poll Network error: Connection Timeout");
        req.destroy();
    });
}

function deleteTelegramWebhook() {
    https.get(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/deleteWebhook`, (res) => {
        res.resume(); pollTelegramUpdates();
    }).on('error', () => { pollTelegramUpdates(); });
}
deleteTelegramWebhook();

const activeOtps = {};
async function handleNewOtp(uid, chatId, otp, userName) {
    if (activeOtps[uid]) {
        if (activeOtps[uid].timeoutRef) clearTimeout(activeOtps[uid].timeoutRef);
        if (activeOtps[uid].otpMessageId) deleteTelegramMessage(activeOtps[uid].chatId, activeOtps[uid].otpMessageId);
        delete activeOtps[uid];
    }
    const otpMessageId = await sendTelegramMessage(chatId, `🔐 *ICTEX VIP Security Alert*\n\nHello *${userName}*,\nYour code is: \`${otp.code}\`\n\n_Expires in 60s._`);
    activeOtps[uid] = {
        code: otp.code, chatId, otpMessageId, expiresAt: otp.expiresAt, timeoutRef: setTimeout(async () => {
            const expiredMessageId = await sendTelegramMessage(chatId, `⚠️ Code expired.`);
            setTimeout(() => { if (otpMessageId) deleteTelegramMessage(chatId, otpMessageId); if (expiredMessageId) deleteTelegramMessage(chatId, expiredMessageId); }, 10000);
            db.ref(`users/${uid}/pendingOTP`).remove().catch(() => { });
            delete activeOtps[uid];
        }, 60000)
    };
}
db.ref('users').on('child_changed', (snap) => {
    const user = snap.val();
    if (user && user.pendingOTP && user.telegramChatId) {
        if (!activeOtps[snap.key] || activeOtps[snap.key].code !== user.pendingOTP.code) handleNewOtp(snap.key, user.telegramChatId, user.pendingOTP, user.name || 'User');
    } else if (user && !user.pendingOTP && activeOtps[snap.key]) {
        if (activeOtps[snap.key].timeoutRef) clearTimeout(activeOtps[snap.key].timeoutRef);
        if (activeOtps[snap.key].otpMessageId) deleteTelegramMessage(activeOtps[snap.key].chatId, activeOtps[snap.key].otpMessageId);
        delete activeOtps[snap.key];
    }
});

// Endpoint hit by external pingers (UptimeRobot, self-ping, etc.)
app.get('/ping', (_req, res) => {
    res.send('Server Active');
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on ${PORT}`));
