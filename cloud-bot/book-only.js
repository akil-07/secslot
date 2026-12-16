process.on('unhandledRejection', (reason, promise) => {
    console.error('UNHANDLED REJECTION:', reason);
});
process.on('uncaughtException', (error) => {
    console.error('UNCAUGHT EXCEPTION:', error);
});

const { chromium, request } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const portalAgent = require('./portal-agent');
const https = require('https');

// Fix for Playwright temp dir permission issue
const localTemp = path.join(__dirname, 'temp');
if (!fs.existsSync(localTemp)) fs.mkdirSync(localTemp);
process.env.TEMP = localTemp;
process.env.TMP = localTemp;
process.env.TMPDIR = localTemp;

require('dotenv').config();
const { GoogleGenAI } = require('@google/genai');

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROK_API_KEY = process.env.GROK_API_KEY || process.env.XAI_API_KEY;
const aiClient = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;

const CHAT_ID = process.env.CHAT_ID;
const SAVEETHA_USER = process.env.SAVEETHA_USER;
const SAVEETHA_PASS = process.env.SAVEETHA_PASS;
const ACCOUNTS_JSON = process.env.ACCOUNTS_JSON;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID || process.env.CHAT_ID || '6374825608';
// User Registry
let ACCOUNTS = {};
let USER_SESSIONS = new Map(); // chatId -> { context, config, persistentPage, isBusy }
let globalBrowser = null;
let apiRequest = null; // Playwright standalone request context (independent of browser)
const NOTIFY_CONFIG_FILE = path.join(__dirname, 'admin_notify.json');
let superAdminNotificationsEnabled = true;
try {
    if (fs.existsSync(NOTIFY_CONFIG_FILE)) {
        const d = JSON.parse(fs.readFileSync(NOTIFY_CONFIG_FILE, 'utf8'));
        if (typeof d.enabled === 'boolean') superAdminNotificationsEnabled = d.enabled;
    } else if (process.env.SUPER_ADMIN_NOTIFICATIONS !== undefined) {
        superAdminNotificationsEnabled = String(process.env.SUPER_ADMIN_NOTIFICATIONS).toLowerCase() !== 'false';
    }
} catch (_) { }

function saveAdminNotifyConfig() {
    try {
        fs.writeFileSync(NOTIFY_CONFIG_FILE, JSON.stringify({ enabled: superAdminNotificationsEnabled }, null, 2));
    } catch (_) { }
}
const CMD_MONITOR_FILE = path.join(__dirname, 'cmd_monitor.json');
let cmdMonitorEnabled = true;
try {
    if (fs.existsSync(CMD_MONITOR_FILE)) {
        const d = JSON.parse(fs.readFileSync(CMD_MONITOR_FILE, 'utf8'));
        if (typeof d.enabled === 'boolean') cmdMonitorEnabled = d.enabled;
    }
} catch (_) { }
function saveCmdMonitorConfig() {
    try {
        fs.writeFileSync(CMD_MONITOR_FILE, JSON.stringify({ enabled: cmdMonitorEnabled }, null, 2));
    } catch (_) { }
}
const userCommandHistory = []; // Recent commands from non-super-admin users (max 100)
const SCAN_MONITOR_FILE = path.join(__dirname, 'scan_monitor.json');
let scanMonitorEnabled = true;
try {
    if (fs.existsSync(SCAN_MONITOR_FILE)) {
        const d = JSON.parse(fs.readFileSync(SCAN_MONITOR_FILE, 'utf8'));
        if (typeof d.enabled === 'boolean') scanMonitorEnabled = d.enabled;
    }
} catch (_) { }
function saveScanMonitorConfig() {
    try {
        fs.writeFileSync(CMD_MONITOR_FILE ? SCAN_MONITOR_FILE : path.join(__dirname, 'scan_monitor.json'), JSON.stringify({ enabled: scanMonitorEnabled }, null, 2));
    } catch (_) { }
}
const PENDING_REQUESTS_FILE = path.join(__dirname, 'pending_requests.json');
const pendingAccessRequests = new Map(); // chatId -> { chatId, user, pass, tgName, requestedAt }
const accessRequestCooldowns = new Map(); // chatId -> timestamp ms
try {
    if (fs.existsSync(PENDING_REQUESTS_FILE)) {
        const arr = JSON.parse(fs.readFileSync(PENDING_REQUESTS_FILE, 'utf8'));
        if (Array.isArray(arr)) {
            arr.forEach(r => { if (r && r.chatId) pendingAccessRequests.set(String(r.chatId), r); });
        }
    }
} catch (_) { }
function savePendingRequests() {
    try {
        fs.writeFileSync(PENDING_REQUESTS_FILE, JSON.stringify(Array.from(pendingAccessRequests.values()), null, 2));
    } catch (_) { }
}
const pendingOtpRequests = new Map(); // chatId -> callback function
const pendingTimeConfirmations = new Map();
const pendingLeaveConfirmations = new Map(); // chatId -> { params, unusualTime, isTooEarly }
const passwordResetPendingUsers = new Set(); // Users waiting for password reset, do not retry automatically
const invalidCredentialsUsers = new Set(); // Users with invalid login credentials, do not retry automatically
const lastUserErrors = new Map(); // chatId -> { time, command, error }

function recordUserError(chatId, command, errorMsg) {
    if (!chatId) return;
    lastUserErrors.set(String(chatId), {
        time: new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata' }),
        command: command || 'general',
        error: String(errorMsg || 'Unknown error').substring(0, 300)
    });
}

async function getApiRequest() {
    if (!apiRequest) {
        try {
            apiRequest = await request.newContext();
        } catch (e) {
            console.error('[Bot] Failed to create standalone apiRequest context:', e.message);
        }
    }
    return apiRequest;
}

async function ensureBrowser() {
    if (!globalBrowser || !globalBrowser.isConnected()) {
        console.log('[Bot] Launching (or re-launching) multi-user browser...');
        USER_SESSIONS.clear();
        globalBrowser = await chromium.launch({
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
        });
        globalBrowser.on('disconnected', () => {
            console.warn('[Bot] Chromium browser disconnected or crashed! Clearing sessions.');
            USER_SESSIONS.clear();
            globalBrowser = null;
        });
    }
    return globalBrowser;
}

function isSessionAlive(session) {
    if (!session || !session.context) return false;
    try {
        const b = session.context.browser();
        if (!b || !b.isConnected()) return false;
        session.context.pages();
        return true;
    } catch (_) {
        return false;
    }
}

function getAdminChatIds() {
    const ids = new Set();
    for (const [id, acc] of Object.entries(ACCOUNTS)) {
        if (acc && String(acc.user) === '25013635') {
            ids.add(String(id));
        }
    }
    // Fallback only if ACCOUNTS has not loaded yet
    if (ids.size === 0 && Object.keys(ACCOUNTS).length === 0 && ADMIN_CHAT_ID) {
        ids.add(String(ADMIN_CHAT_ID));
    }
    return Array.from(ids).filter(Boolean);
}

function isSuperAdmin(chatId) {
    if (!chatId) return false;
    const cid = String(chatId);
    return getAdminChatIds().includes(cid);
}

async function notifyAdmins(message, sourceChatId = null, photoPath = null) {
    if (!superAdminNotificationsEnabled) return;
    const adminIds = getAdminChatIds();
    for (const adminId of adminIds) {
        if (sourceChatId && String(adminId) === String(sourceChatId)) continue;
        try {
            if (photoPath && fs.existsSync(photoPath)) {
                await sendTelegramPhoto(photoPath, message, adminId);
            } else {
                await sendTelegram(message, adminId);
            }
        } catch (e) {
            console.error(`[AdminNotify] Failed to notify ${adminId}:`, e.message);
        }
    }
}

function getNowIST() {
    return new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
}

// ─── Git Live Auto-Updater (Hot-Reload Without Runner Restart) ────────────────
function checkForGitUpdates() {
    try {
        execSync('git fetch origin main', { timeout: 20000, stdio: 'ignore' });
        const local = execSync('git rev-parse HEAD', { timeout: 5000 }).toString().trim();
        const remote = execSync('git rev-parse origin/main', { timeout: 5000 }).toString().trim();
        if (local && remote && local !== remote) {
            let commits = '';
            try {
                commits = execSync('git log HEAD..origin/main --oneline', { timeout: 5000 }).toString().trim();
            } catch (_) { }
            return { hasUpdate: true, local, remote, commits };
        }
        return { hasUpdate: false, local, remote };
    } catch (e) {
        return { hasUpdate: false, error: e.message };
    }
}

function startGitAutoUpdater() {
    // Check every 3 minutes for new commits on origin/main
    setInterval(async () => {
        try {
            const check = checkForGitUpdates();
            if (check && check.hasUpdate) {
                console.log(`[Auto-Update] 🚀 New code detected on GitHub!`);
                console.log(`[Auto-Update] Commits:\n${check.commits || check.remote}`);

                const adminIds = getAdminChatIds();
                for (const aId of adminIds) {
                    await sendTelegram(
                        `🔄 *Auto-Update Detected on GitHub!*\n\n` +
                        `📝 *New Commit(s):*\n\`${check.commits || check.remote.slice(0, 7)}\`\n\n` +
                        `⚡ *Hot-reloading bot with latest code in 2 seconds (no VM restart needed)...*`,
                        aId
                    ).catch(() => { });
                }

                try {
                    execSync('git pull origin main', { stdio: 'inherit' });
                } catch (_) { }
                await new Promise(r => setTimeout(r, 1500));
                process.exit(0);
            }
        } catch (e) {
            console.warn(`[Auto-Update] Check error: ${e.message}`);
        }
    }, 3 * 60 * 1000);
}

// ─── Twilio & CallMeBot Voice Call Reminders for Hostel Attendance ────────────
let TWILIO_CONFIG = {
    accountSid: process.env.TWILIO_ACCOUNT_SID || '',
    authToken: process.env.TWILIO_AUTH_TOKEN || '',
    fromNumber: process.env.TWILIO_FROM_NUMBER || '',
    toNumber: process.env.TWILIO_TO_NUMBER || ''
};
let TWILIO_ACCOUNTS = {}; // chatId -> { accountSid, authToken, fromNumber, toNumber }
const TWILIO_CONFIG_FILE = path.join(__dirname, 'twilio_config.json');

function getTwilioConfigForUser(chatId) {
    const cid = String(chatId || '');
    if (cid && TWILIO_ACCOUNTS[cid] && TWILIO_ACCOUNTS[cid].accountSid) {
        return TWILIO_ACCOUNTS[cid];
    }
    return TWILIO_CONFIG;
}

function loadTwilioConfig() {
    try {
        if (fs.existsSync(TWILIO_CONFIG_FILE)) {
            const data = JSON.parse(fs.readFileSync(TWILIO_CONFIG_FILE, 'utf8'));
            if (data) {
                if (data.accounts) {
                    TWILIO_ACCOUNTS = { ...TWILIO_ACCOUNTS, ...data.accounts };
                }
                TWILIO_CONFIG = { ...TWILIO_CONFIG, ...data };
            }
        }
    } catch (_) { }
}
loadTwilioConfig();

function saveTwilioConfig(cfg, chatId = null) {
    if (cfg && cfg.accountSid && cfg.accountSid.toLowerCase().startsWith('ac')) {
        cfg.accountSid = 'AC' + cfg.accountSid.substring(2);
    }
    if (chatId) {
        const cid = String(chatId);
        TWILIO_ACCOUNTS[cid] = { ...(TWILIO_ACCOUNTS[cid] || {}), ...cfg };
    } else {
        TWILIO_CONFIG = { ...TWILIO_CONFIG, ...cfg };
    }
    try {
        const payload = {
            ...TWILIO_CONFIG,
            accounts: TWILIO_ACCOUNTS
        };
        fs.writeFileSync(TWILIO_CONFIG_FILE, JSON.stringify(payload, null, 2));
    } catch (_) { }
    if (typeof syncTwilioConfigToGist === 'function') {
        syncTwilioConfigToGist().catch(() => { });
    }
}

async function triggerTwilioVoiceCall(message, customTo, chatId = null) {
    const twilioCfg = getTwilioConfigForUser(chatId);
    let { accountSid, authToken, fromNumber, toNumber } = twilioCfg;
    if (accountSid && accountSid.toLowerCase().startsWith('ac')) {
        accountSid = 'AC' + accountSid.substring(2);
    }
    const destPhone = customTo || toNumber;

    if (!accountSid || !authToken || !fromNumber) {
        return {
            success: false,
            error: 'Twilio is not fully configured (missing Account SID, Auth Token, or From Number).\n\nTo configure, send:\n`!settwilio <AccountSid> <AuthToken> <FromNumber> <ToNumber>`\nor add GitHub Repository Secrets.'
        };
    }
    if (!destPhone) {
        return {
            success: false,
            error: 'No recipient phone number configured. Use `!setphone +91XXXXXXXXXX` to save your number.'
        };
    }

    const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
    const speechText = message || 'Attention! This is your Saveetha Hostel Attendance reminder. Please mark your hostel attendance now.';

    // TwiML payload with clear speech and repetition
    const twiml = `<Response><Pause length="1"/><Say voice="Polly.Aditi" language="en-IN">${speechText}</Say><Pause length="2"/><Say voice="Polly.Aditi" language="en-IN">Repeating: ${speechText}</Say><Pause length="1"/></Response>`;

    const params = new URLSearchParams();
    params.append('To', destPhone);
    params.append('From', fromNumber);
    params.append('Twiml', twiml);

    const postData = params.toString();

    console.log(`[Twilio] Placing voice call from ${fromNumber} to ${destPhone}...`);

    return new Promise((resolve) => {
        const req = https.request({
            hostname: 'api.twilio.com',
            path: `/2010-04-01/Accounts/${accountSid}/Calls.json`,
            method: 'POST',
            headers: {
                'Authorization': `Basic ${auth}`,
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': Buffer.byteLength(postData)
            }
        }, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(body);
                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        console.log(`[Twilio] Call queued successfully: SID=${parsed.sid}, status=${parsed.status}`);
                        resolve({ success: true, sid: parsed.sid, status: parsed.status, to: destPhone });
                    } else {
                        console.error(`[Twilio] Call error (${res.statusCode}):`, parsed.message || body);
                        resolve({ success: false, error: parsed.message || `HTTP ${res.statusCode}`, code: parsed.code });
                    }
                } catch (e) {
                    resolve({ success: false, error: body.substring(0, 200) });
                }
            });
        });

        req.on('error', (err) => {
            console.error('[Twilio] Request error:', err.message);
            resolve({ success: false, error: err.message });
        });

        req.write(postData);
        req.end();
    });
}

let CALLMEBOT_USER = process.env.CALLMEBOT_USER || '@akil.404';
let CALLMEBOT_ACCOUNTS = {};
const CALLMEBOT_CONFIG_FILE = path.join(__dirname, 'call_config.json');

function getCallMeBotUserForChat(chatId) {
    const cid = String(chatId || '');
    if (cid && CALLMEBOT_ACCOUNTS[cid]) {
        return CALLMEBOT_ACCOUNTS[cid];
    }
    return CALLMEBOT_USER;
}

function loadCallConfig() {
    try {
        if (fs.existsSync(CALLMEBOT_CONFIG_FILE)) {
            const data = JSON.parse(fs.readFileSync(CALLMEBOT_CONFIG_FILE, 'utf8'));
            if (data) {
                if (data.user) CALLMEBOT_USER = data.user;
                if (data.accounts) CALLMEBOT_ACCOUNTS = { ...CALLMEBOT_ACCOUNTS, ...data.accounts };
            }
        }
    } catch (_) { }
}
loadCallConfig();

function saveCallConfig(target, chatId = null) {
    CALLMEBOT_USER = target;
    if (chatId) {
        CALLMEBOT_ACCOUNTS[String(chatId)] = target;
    }
    try {
        fs.writeFileSync(CALLMEBOT_CONFIG_FILE, JSON.stringify({ user: target, accounts: CALLMEBOT_ACCOUNTS }, null, 2));
    } catch (_) { }
    if (typeof syncCallConfigToGist === 'function') {
        syncCallConfigToGist(target).catch(() => { });
    }
}

async function triggerCallMeBotVoiceCall(targetUser, message) {
    const user = targetUser || CALLMEBOT_USER;
    if (!user) {
        return {
            success: false,
            reason: 'No CallMeBot user configured.\n\nUse `!setcall @your_username` to configure your Telegram username.'
        };
    }
    const cleanUser = user.startsWith('@') || user.startsWith('+') ? user : `@${user}`;
    // CallMeBot strictly requires message <= 256 characters
    const textMsg = (message || 'Saveetha attendance reminder. Please mark your attendance now.').substring(0, 240);
    const encodedText = encodeURIComponent(textMsg);

    const callEndpoint = async (hostname) => {
        const url = `https://${hostname}/start.php?user=${encodeURIComponent(cleanUser)}&text=${encodedText}&lang=en-US-Standard-B&rpt=2`;
        return new Promise((resolve) => {
            const req = https.get(url, { timeout: 15000 }, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    const cleanText = data.replace(/<[^>]*>?/gm, ' ').replace(/\s+/g, ' ').trim();
                    const notAuthorized = /not authorized|not received/i.test(cleanText);
                    const isError = /error:|invalid/i.test(cleanText);

                    if (notAuthorized) {
                        resolve({
                            success: false,
                            notAuthorized: true,
                            reason: `Telegram authorization required.\nPlease open @CallMeBot_txtbot on Telegram and send /start to allow voice calls:\n👉 https://t.me/CallMeBot_txtbot`
                        });
                    } else if (isError) {
                        resolve({ success: false, reason: cleanText });
                    } else {
                        resolve({ success: true, data: cleanText });
                    }
                });
            });
            req.on('error', (err) => {
                resolve({ success: false, reason: `Connection error: ${err.message}` });
            });
            req.on('timeout', () => {
                req.destroy();
                resolve({ success: false, reason: 'Request timed out' });
            });
        });
    };

    let result = await callEndpoint('api.callmebot.com');
    if (!result.success && !result.notAuthorized) {
        result = await callEndpoint('api2.callmebot.com');
    }
    return result;
}

const HOSTEL_CALL_COOLDOWN_MS = 9.5 * 60 * 1000; // Enforce >= ~10 min between hostel calls
const HOSTEL_CALL_STATE_FILE = path.join(__dirname, 'hostel_call_state.json');
let lastHostelCallTimestamps = {}; // targetKey -> epoch ms
try {
    if (fs.existsSync(HOSTEL_CALL_STATE_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(HOSTEL_CALL_STATE_FILE, 'utf8'));
        if (parsed && typeof parsed === 'object') lastHostelCallTimestamps = parsed;
    }
} catch (_) { }

function saveHostelCallTimestamps() {
    try {
        fs.writeFileSync(HOSTEL_CALL_STATE_FILE, JSON.stringify(lastHostelCallTimestamps, null, 2));
    } catch (_) { }
}

function getHostelCallTargetKey(chatId = null) {
    const twilioCfg = getTwilioConfigForUser(chatId);
    if (twilioCfg.accountSid && twilioCfg.authToken && twilioCfg.fromNumber) {
        return `twilio:${twilioCfg.toNumber || 'default'}`;
    }
    const callUser = getCallMeBotUserForChat(chatId);
    if (callUser) {
        return `callmebot:${String(callUser).toLowerCase()}`;
    }
    return `chat:${chatId || 'default'}`;
}

async function triggerHostelCallReminder(message, customTo = null, chatId = null) {
    const twilioCfg = getTwilioConfigForUser(chatId);
    // Prefer Twilio if configured
    if (twilioCfg.accountSid && twilioCfg.authToken && twilioCfg.fromNumber) {
        console.log(`[Hostel Call] Calling via Twilio for ${chatId || 'default'}...`);
        return await triggerTwilioVoiceCall(message, customTo, chatId);
    }
    // Fall back to CallMeBot if set
    const callUser = getCallMeBotUserForChat(chatId);
    if (callUser) {
        console.log(`[Hostel Call] Calling via CallMeBot for ${callUser}...`);
        return await triggerCallMeBotVoiceCall(callUser, message);
    }
    return {
        success: false,
        error: 'No voice service configured. Please configure Twilio using `!settwilio` or set TWILIO secrets.'
    };
}

// ─── Persistent Task State (Gist-backed for GitHub Actions survival) ─────────
const TASKS_FILE = path.join(__dirname, 'active_tasks.json');
const GIST_TOKEN = process.env.GIST_TOKEN;
const GIST_ID = process.env.GIST_ID;
const GIST_FILENAME = 'saveetha_bot_tasks.json';

const BLOCKED_USERS_FILE = path.join(__dirname, 'blocked_users.json');
let blockedUsers = new Set();
try {
    if (fs.existsSync(BLOCKED_USERS_FILE)) {
        const raw = fs.readFileSync(BLOCKED_USERS_FILE, 'utf-8');
        const list = JSON.parse(raw);
        blockedUsers = new Set(list);
    }
} catch (e) {
    console.error('[Persist] Failed to load blocked users:', e.message);
}

function saveBlockedUsers() {
    try {
        fs.writeFileSync(BLOCKED_USERS_FILE, JSON.stringify(Array.from(blockedUsers), null, 2), 'utf-8');
    } catch (e) {
        console.error('[Persist] Failed to save blocked users:', e.message);
    }
    syncBlockedToGist().catch(e => console.error(e));
}

async function syncBlockedToGist() {
    if (!GIST_TOKEN || !GIST_ID) return;
    try {
        const https = require('https');
        const body = JSON.stringify({
            files: {
                'saveetha_blocked.json': {
                    content: JSON.stringify(Array.from(blockedUsers), null, 2)
                }
            }
        });
        await new Promise((resolve, reject) => {
            const req = https.request({
                hostname: 'api.github.com',
                path: `/gists/${GIST_ID}`,
                method: 'PATCH',
                headers: {
                    'Authorization': `Bearer ${GIST_TOKEN}`,
                    'User-Agent': 'saveetha-bot',
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                    'Accept': 'application/vnd.github.v3+json',
                    'X-GitHub-Api-Version': '2022-11-28'
                }
            }, (res) => {
                res.on('data', () => { });
                res.on('end', () => {
                    if (res.statusCode >= 200 && res.statusCode < 300) resolve();
                    else reject(new Error(`Gist save failed: ${res.statusCode}`));
                });
            });
            req.on('error', reject);
            req.write(body);
            req.end();
        });
        console.log('[Persist] Synced blocked users to Gist.');
    } catch (e) {
        console.error('[Persist] Failed to sync blocked users:', e.message);
    }
}

async function syncCallConfigToGist(target) {
    if (!GIST_TOKEN || !GIST_ID) return;
    try {
        const body = JSON.stringify({
            files: {
                'saveetha_call_config.json': {
                    content: JSON.stringify({ user: target }, null, 2)
                }
            }
        });
        await new Promise((resolve, reject) => {
            const req = https.request({
                hostname: 'api.github.com',
                path: `/gists/${GIST_ID}`,
                method: 'PATCH',
                headers: {
                    'Authorization': `Bearer ${GIST_TOKEN}`,
                    'User-Agent': 'saveetha-bot',
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                    'Accept': 'application/vnd.github.v3+json',
                    'X-GitHub-Api-Version': '2022-11-28'
                }
            }, (res) => {
                res.on('data', () => { });
                res.on('end', () => {
                    if (res.statusCode >= 200 && res.statusCode < 300) resolve();
                    else reject(new Error(`Gist call config save failed: ${res.statusCode}`));
                });
            });
            req.on('error', reject);
            req.write(body);
            req.end();
        });
        console.log('[Persist] Synced call config to Gist.');
    } catch (e) {
        console.error('[Persist] Failed to sync call config to Gist:', e.message);
    }
}

async function syncTwilioConfigToGist(cfg) {
    if (!GIST_TOKEN || !GIST_ID) return;
    try {
        const payload = cfg || {
            ...TWILIO_CONFIG,
            accounts: TWILIO_ACCOUNTS
        };
        const body = JSON.stringify({
            files: {
                'saveetha_twilio_config.json': {
                    content: JSON.stringify(payload, null, 2)
                }
            }
        });
        await new Promise((resolve, reject) => {
            const req = https.request({
                hostname: 'api.github.com',
                path: `/gists/${GIST_ID}`,
                method: 'PATCH',
                headers: {
                    'Authorization': `Bearer ${GIST_TOKEN}`,
                    'User-Agent': 'saveetha-bot',
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                    'Accept': 'application/vnd.github.v3+json',
                    'X-GitHub-Api-Version': '2022-11-28'
                }
            }, (res) => {
                res.on('data', () => { });
                res.on('end', () => {
                    if (res.statusCode >= 200 && res.statusCode < 300) resolve();
                    else reject(new Error(`Gist twilio config save failed: ${res.statusCode}`));
                });
            });
            req.on('error', reject);
            req.write(body);
            req.end();
        });
        console.log('[Persist] Synced twilio config to Gist.');
    } catch (e) {
        console.error('[Persist] Failed to sync twilio config to Gist:', e.message);
    }
}

// Save tasks to local file AND to GitHub Gist (so they survive runner restarts)
let gistSaveTimeout = null;
let pendingGistData = null;
let isSyncing = false;

async function syncToGist() {
    if (!GIST_TOKEN || !GIST_ID || !pendingGistData) return;
    const dataToSync = pendingGistData;
    isSyncing = true;

    let retries = 3;
    while (retries > 0) {
        try {
            const https = require('https');
            const body = JSON.stringify({
                files: {
                    [GIST_FILENAME]: {
                        content: JSON.stringify(dataToSync, null, 2)
                    }
                }
            });
            await new Promise((resolve, reject) => {
                const req = https.request({
                    hostname: 'api.github.com',
                    path: `/gists/${GIST_ID}`,
                    method: 'PATCH',
                    headers: {
                        'Authorization': `Bearer ${GIST_TOKEN}`,
                        'User-Agent': 'saveetha-bot',
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(body),
                        'Accept': 'application/vnd.github.v3+json',
                        'X-GitHub-Api-Version': '2022-11-28'
                    }
                }, (res) => {
                    let data = '';
                    res.on('data', chunk => data += chunk);
                    res.on('end', () => {
                        if (res.statusCode >= 200 && res.statusCode < 300) {
                            resolve();
                        } else {
                            reject(new Error(`Gist save failed: ${res.statusCode}`));
                        }
                    });
                });
                req.on('error', reject);
                req.write(body);
                req.end();
            });
            // Success
            break;
        } catch (e) {
            console.error(`[Persist] Gist save failed, retries left: ${retries - 1}. Error:`, e.message);
            if (e.message.includes('403')) {
                console.error('[Persist] GitHub API 403 Secondary Rate Limit hit. Stopping aggressive retries to let the API cooldown.');
                break;
            }
            retries--;
            if (retries > 0) {
                await new Promise(r => setTimeout(r, 5000)); // wait 5s before retry
            }
        }
    }
    isSyncing = false;

    // If more changes arrived while syncing, trigger again
    if (pendingGistData !== dataToSync && !gistSaveTimeout) {
        gistSaveTimeout = setTimeout(() => {
            gistSaveTimeout = null;
            syncToGist();
        }, 5000);
    }
}

async function saveTasksToGist(tasksData) {
    // Always save locally first (instantly)
    try {
        fs.writeFileSync(TASKS_FILE, JSON.stringify(tasksData, null, 2), 'utf-8');
    } catch (e) {
        console.error('[Persist] Failed to save tasks locally:', e.message);
    }

    if (!GIST_TOKEN || !GIST_ID) return;

    // Check if tasks were removed (length is less than before)
    const isDeletion = pendingGistData && tasksData.tasks && pendingGistData.tasks && tasksData.tasks.length < pendingGistData.tasks.length;

    pendingGistData = tasksData;

    // If it's a deletion, try to save faster to ensure finished tasks are cleared, otherwise wait longer
    const delay = isDeletion ? 3000 : 20000;

    if (!gistSaveTimeout && !isSyncing) {
        gistSaveTimeout = setTimeout(() => {
            gistSaveTimeout = null;
            syncToGist();
        }, delay);
    }
}

// Load tasks from Gist first (cross-runner), fall back to local file
async function loadTasksFromGist(silent = false) {
    // Try Gist first
    if (GIST_TOKEN && GIST_ID) {
        try {
            const https = require('https');
            const data = await new Promise((resolve, reject) => {
                const req = https.request({
                    hostname: 'api.github.com',
                    path: `/gists/${GIST_ID}?t=${Date.now()}`,
                    method: 'GET',
                    headers: {
                        'Authorization': `Bearer ${GIST_TOKEN}`,
                        'User-Agent': 'saveetha-bot',
                        'Accept': 'application/vnd.github.v3+json',
                        'X-GitHub-Api-Version': '2022-11-28'
                    }
                }, (res) => {
                    let body = '';
                    res.on('data', chunk => body += chunk);
                    res.on('end', () => {
                        if (res.statusCode >= 200 && res.statusCode < 300) {
                            resolve(body);
                        } else {
                            reject(new Error(`Gist load failed: ${res.statusCode}`));
                        }
                    });
                });
                req.on('error', reject);
                req.end();
            });
            const gist = JSON.parse(data);
            if (gist.files && gist.files[GIST_FILENAME] && gist.files[GIST_FILENAME].content) {
                const tasks = JSON.parse(gist.files[GIST_FILENAME].content);
                if (!silent) {
                    console.log(`[Persist] Loaded tasks from Gist: counter=${tasks.counter}, ${(tasks.tasks || []).length} task(s).`);
                }
                return tasks;
            }
        } catch (e) {
            if (!silent) console.error('[Persist] Failed to load from Gist:', e.message);
        }
    }

    // Fallback to local file
    try {
        if (fs.existsSync(TASKS_FILE)) {
            const raw = fs.readFileSync(TASKS_FILE, 'utf-8');
            const tasks = JSON.parse(raw);
            if (!silent) {
                console.log(`[Persist] Loaded tasks from local file: counter=${tasks.counter}, ${(tasks.tasks || []).length} task(s).`);
            }
            return tasks;
        }
    } catch (e) {
        if (!silent) console.error('[Persist] Failed to load tasks locally:', e.message);
    }
    return null;
}

function clearPersistedTasks() {
    try {
        if (fs.existsSync(TASKS_FILE)) fs.unlinkSync(TASKS_FILE);
    } catch (_) { }
    // Also clear Gist
    saveTasksToGist({ counter: 0, tasks: [] }).catch(() => { });
}


// ─── Account Initialization ──────────────────────────────────────────────────

async function initAccounts() {
    // 1. Always load the primary user first
    if (CHAT_ID && SAVEETHA_USER && SAVEETHA_PASS) {
        ACCOUNTS[CHAT_ID] = { user: SAVEETHA_USER, pass: SAVEETHA_PASS, name: 'Primary User' };
    }

    // 2. Load additional dynamic users from JSON
    try {
        if (ACCOUNTS_JSON) {
            const additionalAccounts = JSON.parse(ACCOUNTS_JSON);
            Object.assign(ACCOUNTS, additionalAccounts);
            console.log('[Bot] Loaded additional JSON accounts:', Object.keys(additionalAccounts).join(', '));
        }
    } catch (e) {
        console.error('[Bot] ACCOUNTS_JSON parse error:', e.message);
    }

    try {
        if (GIST_TOKEN && GIST_ID) {
            const https = require('https');
            const data = await new Promise((resolve, reject) => {
                const req = https.request({
                    hostname: 'api.github.com',
                    path: `/gists/${GIST_ID}?t=${Date.now()}`,
                    method: 'GET',
                    headers: {
                        'Authorization': `Bearer ${GIST_TOKEN}`,
                        'User-Agent': 'saveetha-bot',
                        'Accept': 'application/vnd.github.v3+json',
                        'X-GitHub-Api-Version': '2022-11-28'
                    }
                }, (res) => {
                    let body = '';
                    res.on('data', chunk => body += chunk);
                    res.on('end', () => resolve(body));
                });
                req.on('error', reject);
                req.end();
            });
            const gist = JSON.parse(data);
            if (gist.files && gist.files['saveetha_accounts.json'] && gist.files['saveetha_accounts.json'].content) {
                const gistAccounts = JSON.parse(gist.files['saveetha_accounts.json'].content);
                if (gistAccounts && Object.keys(gistAccounts).length > 0) {
                    // Treat Gist saveetha_accounts.json as authoritative so !removeuser / pruned accounts don't resurrect from ACCOUNTS_JSON
                    ACCOUNTS = Object.assign({}, gistAccounts);
                } else {
                    Object.assign(ACCOUNTS, gistAccounts);
                }
                console.log('[Bot] Loaded Gist accounts:', Object.keys(gistAccounts).length);
            }
            if (gist.files && gist.files['saveetha_blocked.json'] && gist.files['saveetha_blocked.json'].content) {
                const gistBlocked = JSON.parse(gist.files['saveetha_blocked.json'].content);
                gistBlocked.forEach(id => blockedUsers.add(id));
                console.log('[Bot] Loaded Gist blocked users:', gistBlocked.length);
            }
            if (gist.files && gist.files['saveetha_call_config.json'] && gist.files['saveetha_call_config.json'].content) {
                try {
                    const gistCall = JSON.parse(gist.files['saveetha_call_config.json'].content);
                    if (gistCall && gistCall.user) {
                        CALLMEBOT_USER = gistCall.user;
                        console.log('[Bot] Loaded Gist call config user:', CALLMEBOT_USER);
                    }
                } catch (_) { }
            }
            if (gist.files && gist.files['saveetha_twilio_config.json'] && gist.files['saveetha_twilio_config.json'].content) {
                try {
                    const gistTwilio = JSON.parse(gist.files['saveetha_twilio_config.json'].content);
                    if (gistTwilio) {
                        if (gistTwilio.accounts) {
                            TWILIO_ACCOUNTS = { ...TWILIO_ACCOUNTS, ...gistTwilio.accounts };
                        }
                        TWILIO_CONFIG = { ...TWILIO_CONFIG, ...gistTwilio };
                        console.log('[Bot] Loaded Gist Twilio config. Default To:', TWILIO_CONFIG.toNumber, 'Accounts:', Object.keys(TWILIO_ACCOUNTS).join(', '));
                    }
                } catch (_) { }
            }
        }
    } catch (e) {
        console.error('[Bot] Gist accounts parse error:', e.message);
    }

    console.log('[Bot] Total authorized users:', Object.keys(ACCOUNTS).length);
}

async function syncAccountsToGist() {
    if (!GIST_TOKEN || !GIST_ID) return;
    try {
        const https = require('https');
        const dataToSync = Object.assign({}, ACCOUNTS);

        const body = JSON.stringify({
            files: {
                'saveetha_accounts.json': {
                    content: JSON.stringify(dataToSync, null, 2)
                }
            }
        });
        await new Promise((resolve, reject) => {
            const req = https.request({
                hostname: 'api.github.com',
                path: `/gists/${GIST_ID}`,
                method: 'PATCH',
                headers: {
                    'Authorization': `Bearer ${GIST_TOKEN}`,
                    'User-Agent': 'saveetha-bot',
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                    'Accept': 'application/vnd.github.v3+json',
                    'X-GitHub-Api-Version': '2022-11-28'
                }
            }, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    if (res.statusCode >= 200 && res.statusCode < 300) resolve();
                    else reject(new Error(`Gist save failed: ${res.statusCode}`));
                });
            });
            req.on('error', reject);
            req.write(body);
            req.end();
        });
        console.log('[Persist] Synced accounts to Gist.');
    } catch (e) {
        console.error('[Persist] Failed to sync accounts to Gist:', e.message);
    }
}

function getUserConfig(chatId) {
    return ACCOUNTS[chatId] || null;
}

async function fetchGistCommands() {
    if (!GIST_TOKEN || !GIST_ID) return [];
    try {
        const https = require('https');
        // 1. Fetch commands
        const data = await new Promise((resolve, reject) => {
            const req = https.request({
                hostname: 'api.github.com',
                path: `/gists/${GIST_ID}`,
                method: 'GET',
                headers: {
                    'Authorization': `Bearer ${GIST_TOKEN}`,
                    'User-Agent': 'saveetha-bot',
                    'Accept': 'application/vnd.github.v3+json',
                    'X-GitHub-Api-Version': '2022-11-28'
                }
            }, (res) => {
                let body = '';
                res.on('data', chunk => body += chunk);
                res.on('end', () => resolve(body));
            });
            req.on('error', reject);
            req.end();
        });
        const gist = JSON.parse(data);
        if (gist.files && gist.files['saveetha_commands.json'] && gist.files['saveetha_commands.json'].content) {
            const contentObj = JSON.parse(gist.files['saveetha_commands.json'].content);
            const commands = contentObj.commands || [];

            if (commands.length > 0) {
                // 2. Clear commands from Gist
                await new Promise((resolve, reject) => {
                    const req = https.request({
                        hostname: 'api.github.com',
                        path: `/gists/${GIST_ID}`,
                        method: 'PATCH',
                        headers: {
                            'Authorization': `Bearer ${GIST_TOKEN}`,
                            'User-Agent': 'saveetha-bot',
                            'Accept': 'application/vnd.github.v3+json',
                            'X-GitHub-Api-Version': '2022-11-28'
                        }
                    }, resolve);
                    req.on('error', reject);
                    req.write(JSON.stringify({
                        files: {
                            'saveetha_commands.json': { content: '{"commands":[]}' }
                        }
                    }));
                    req.end();
                });
                return commands;
            }
        }
    } catch (e) {
        console.error('[Gist] Failed to fetch commands:', e.message);
    }
    return [];
}

// ─── Telegram Helpers ────────────────────────────────────────────────────────

async function sendTelegram(text, chatId = CHAT_ID) {
    const str = String(text || '');
    if (str.length > 3900) {
        const chunks = [];
        let remaining = str;
        while (remaining.length > 3900) {
            let cut = remaining.lastIndexOf('\n', 3900);
            if (cut < 1000) cut = 3900;
            chunks.push(remaining.slice(0, cut));
            remaining = remaining.slice(cut).replace(/^\n+/, '');
        }
        if (remaining) chunks.push(remaining);
        for (const chunk of chunks) {
            await sendTelegram(chunk, chatId);
        }
        return;
    }

    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
    const payload = { chat_id: chatId, text: str, parse_mode: 'Markdown' };
    try {
        const req = await getApiRequest();
        if (req) {
            try {
                const res = await req.post(url, { data: payload });
                const data = await res.json();
                if (!data.ok) {
                    console.error('[Telegram] Error:', data.description);
                    if (data.description && data.description.toLowerCase().includes('can\'t parse entities')) {
                        await req.post(url, { data: { chat_id: chatId, text } }).catch(() => { });
                    }
                } else {
                    return;
                }
            } catch (postErr) {
                if (String(postErr.message).includes('closed') || String(postErr.message).includes('disposed')) {
                    apiRequest = null;
                }
                throw postErr;
            }
        }
    } catch (e) {
        console.error('[Telegram] Failed to send via Playwright, trying fallback fetch:', e.message);
        try {
            if (typeof fetch !== 'undefined') {
                const fetchRes = await fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                const data = await fetchRes.json();
                if (data && data.ok) {
                    return;
                }
            }
        } catch (fetchErr) {
            console.error('[Telegram] Fallback fetch also failed:', fetchErr.message);
        }
    }
}

async function sendTelegramPhoto(photoPath, caption, chatId = CHAT_ID) {
    try {
        const req = await getApiRequest();
        if (!req) {
            if (caption) await sendTelegram(caption, chatId);
            return;
        }
        const safeCaption = caption || '';
        const isLongCaption = safeCaption.length > 1000;
        const photoCaption = isLongCaption ? '📸 *Screenshot*' : safeCaption;

        const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`;
        const res = await req.post(url, {
            multipart: {
                chat_id: chatId,
                caption: photoCaption,
                photo: {
                    name: 'screenshot.png',
                    mimeType: 'image/png',
                    buffer: fs.readFileSync(photoPath)
                }
            }
        });
        const data = await res.json();
        if (!data.ok) {
            console.error('[Telegram] Photo error:', data.description);
            if (safeCaption) await sendTelegram(safeCaption, chatId);
        } else {
            console.log('[Telegram] Photo sent.');
            if (isLongCaption && safeCaption) {
                await sendTelegram(safeCaption, chatId);
            }
        }
    } catch (e) {
        console.error('[Telegram] Failed to send photo:', e.message);
        if (String(e.message).includes('closed') || String(e.message).includes('disposed')) {
            apiRequest = null;
        }
        if (caption) await sendTelegram(caption, chatId).catch(() => { });
    }
}

async function downloadTelegramFile(fileId) {
    try {
        const getFileUrl = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getFile?file_id=${fileId}`;
        let resData = null;
        const req = await getApiRequest();
        if (req) {
            try {
                const res = await req.get(getFileUrl);
                resData = await res.json();
            } catch (err) {
                if (String(err.message).includes('closed') || String(err.message).includes('disposed')) {
                    apiRequest = null;
                }
            }
        }
        if (!resData && typeof fetch !== 'undefined') {
            const res = await fetch(getFileUrl);
            resData = await res.json();
        }

        if (!resData || !resData.ok || !resData.result || !resData.result.file_path) {
            console.error('[Telegram] Failed to get file path:', resData);
            return null;
        }

        const downloadUrl = `https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${resData.result.file_path}`;
        const activeReq = await getApiRequest();
        if (activeReq) {
            try {
                const fRes = await activeReq.get(downloadUrl);
                return await fRes.body();
            } catch (err) {
                if (String(err.message).includes('closed') || String(err.message).includes('disposed')) {
                    apiRequest = null;
                }
            }
        }
        if (typeof fetch !== 'undefined') {
            const fRes = await fetch(downloadUrl);
            const ab = await fRes.arrayBuffer();
            return Buffer.from(ab);
        }
        return null;
    } catch (e) {
        console.error('[Telegram] downloadTelegramFile error:', e.message);
        return null;
    }
}

// ─── Gemini AI Utilities ─────────────────────────────────────────────────────
const userChatHistories = new Map(); // chatId -> Array<{ role: 'user' | 'model', parts: [{ text: string }] }>

function appendChatHistory(chatId, role, text) {
    if (!userChatHistories.has(chatId)) {
        userChatHistories.set(chatId, []);
    }
    const history = userChatHistories.get(chatId);
    history.push({ role, parts: [{ text: String(text).substring(0, 1500) }] });
    if (history.length > 12) {
        history.splice(0, history.length - 12);
    }
}

function getChatHistory(chatId) {
    return userChatHistories.get(chatId) || [];
}

async function callGroq(messages, jsonMode = true) {
    if (!GROQ_API_KEY) return null;
    const models = [
        'openai/gpt-oss-120b',
        'openai/gpt-oss-20b',
        'qwen/qwen3.8-27b',
        'llama-3.3-70b-versatile',
        'llama-3.1-8b-instant'
    ];
    let lastError = null;

    for (const model of models) {
        try {
            const body = {
                model,
                messages,
                temperature: 0.1
            };
            if (jsonMode) {
                body.response_format = { type: 'json_object' };
            }

            const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${GROQ_API_KEY}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(body)
            });

            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`Groq HTTP ${res.status}: ${errText}`);
            }

            const data = await res.json();
            if (data && data.choices && data.choices[0] && data.choices[0].message) {
                return data.choices[0].message.content;
            }
        } catch (e) {
            lastError = e;
            console.warn(`[Groq] Model ${model} failed: ${e.message}`);
        }
    }
    throw lastError || new Error('Groq API calls failed');
}

async function callGrok(messages, jsonMode = true) {
    if (!GROK_API_KEY) return null;
    const models = [
        'grok-2-latest',
        'grok-beta',
        'grok-2-1212'
    ];
    let lastError = null;

    for (const model of models) {
        try {
            const body = {
                model,
                messages,
                temperature: 0.1
            };
            if (jsonMode) {
                body.response_format = { type: 'json_object' };
            }

            const res = await fetch('https://api.x.ai/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${GROK_API_KEY}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(body)
            });

            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`xAI Grok HTTP ${res.status}: ${errText}`);
            }

            const data = await res.json();
            if (data && data.choices && data.choices[0] && data.choices[0].message) {
                return data.choices[0].message.content;
            }
        } catch (e) {
            lastError = e;
            console.warn(`[xAI Grok] Model ${model} failed: ${e.message}`);
        }
    }
    throw lastError || new Error('xAI Grok API calls failed');
}

async function callGrokVision(prompt, imgBase64) {
    if (!GROK_API_KEY) return null;
    try {
        const body = {
            model: 'grok-2-vision-1212',
            messages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: prompt },
                        { type: 'image_url', image_url: { url: `data:image/png;base64,${imgBase64}` } }
                    ]
                }
            ],
            temperature: 0.1,
            response_format: { type: 'json_object' }
        };
        const res = await fetch('https://api.x.ai/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${GROK_API_KEY}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
        });
        if (!res.ok) {
            const errText = await res.text();
            throw new Error(`xAI Grok Vision HTTP ${res.status}: ${errText}`);
        }
        const data = await res.json();
        if (data && data.choices && data.choices[0] && data.choices[0].message) {
            return data.choices[0].message.content;
        }
    } catch (e) {
        console.warn(`[xAI Grok Vision] Failed: ${e.message}`);
    }
    return null;
}

async function callGemini(contents) {
    if (!aiClient) return null;
    const models = [
        'gemini-3.5-flash',
        'gemini-3.5-flash-lite',
        'gemini-3.8-flash',
        'gemini-2.5-flash'
    ];
    let lastError = null;
    for (const model of models) {
        let attempts = 0;
        while (attempts < 2) {
            attempts++;
            try {
                const result = await aiClient.models.generateContent({
                    model,
                    contents,
                });
                if (result && result.text) return result.text;
                break;
            } catch (e) {
                lastError = e;
                const is503 = e.message && (e.message.includes('503') || e.message.includes('UNAVAILABLE') || e.message.includes('high demand'));
                console.warn(`[Gemini] Model ${model} (attempt ${attempts}) failed: ${e.message}`);
                if (is503 && attempts < 2) {
                    await new Promise(r => setTimeout(r, 1500));
                    continue;
                }
                break;
            }
        }
    }
    throw lastError || new Error('Gemini API call failed');
}

async function callSmartAI(systemPrompt, history = [], userPrompt = '', jsonMode = true) {
    const formattedMessages = [{ role: 'system', content: systemPrompt }];
    if (Array.isArray(history)) {
        for (const h of history) {
            const role = h.role === 'model' ? 'assistant' : 'user';
            const text = h.parts && h.parts[0] ? h.parts[0].text : '';
            if (text) formattedMessages.push({ role, content: text });
        }
    }
    if (userPrompt) {
        formattedMessages.push({ role: 'user', content: userPrompt });
    }

    // 1. Primary Engine: Groq (Ultra-fast ~0.2s inference)
    if (GROQ_API_KEY) {
        try {
            const res = await callGroq(formattedMessages, jsonMode);
            if (res) return res;
        } catch (err) {
            console.warn(`[AI] Groq primary engine error, cascading to xAI Grok: ${err.message}`);
        }
    }

    // 2. Secondary Engine: xAI Grok
    if (GROK_API_KEY) {
        try {
            const res = await callGrok(formattedMessages, jsonMode);
            if (res) return res;
        } catch (err) {
            console.warn(`[AI] xAI Grok engine error, cascading to Gemini: ${err.message}`);
        }
    }

    // 3. Tertiary Engine: Google Gemini Fallback
    if (aiClient) {
        try {
            const geminiContents = [
                { role: 'user', parts: [{ text: systemPrompt }] },
                { role: 'model', parts: [{ text: '{"action":"reply","message":"Ready to help!"}' }] }
            ];
            if (Array.isArray(history)) {
                geminiContents.push(...history);
            }
            if (userPrompt) {
                geminiContents.push({ role: 'user', parts: [{ text: userPrompt }] });
            }
            const res = await callGemini(geminiContents);
            if (res) return res;
        } catch (err) {
            console.warn(`[AI] Gemini engine error: ${err.message}`);
        }
    }

    throw new Error('No AI provider available (Groq, xAI Grok, and Gemini all unavailable or unconfigured)');
}

function parseAiJson(aiRaw) {
    let clean = (aiRaw || '').trim();
    if (clean.startsWith('```json')) {
        clean = clean.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
    } else if (clean.startsWith('```')) {
        clean = clean.replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
    }
    const firstBrace = clean.indexOf('{');
    const lastBrace = clean.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
        clean = clean.substring(firstBrace, lastBrace + 1);
    }
    return JSON.parse(clean);
}

async function analyzeAttendanceWithGemini(data, studentName, userQuery) {
    const prompt = `You are a smart academic counselor and advisor for a Saveetha University student named "${studentName}".
Saveetha University strictly requires a minimum of 80% attendance in each subject to be eligible for exams. Below 80% means detention / repeat.

Here is the student's live attendance data:
${JSON.stringify(data, null, 2)}

User question: "${userQuery}"

Provide a clear, engaging, and motivating analysis formatted for Telegram Markdown:
1. 📊 *Overall Status Summary* (Total subjects, overall attendance health).
2. 🚨 *Attention Needed (< 80%)*: List any subjects under 80%. For each, calculate how many consecutive classes they MUST attend to hit 80%.
3. 🟢 *Safe Buffer (>= 80%)*: List subjects safely above 80% and how many classes they can bunk/skip without falling below 80%.
4. 💡 *Proactive Advice*: A short, realistic recommendation for this student.

Keep formatting clean with bullet points and emojis. Do NOT wrap in markdown code blocks.`;

    try {
        return await callSmartAI(prompt, [], userQuery, false);
    } catch (e) {
        console.error('[AI] Attendance analysis failed:', e.message);
        return null;
    }
}

async function analyzeScreenshotWithAI(screenshotPath, issueDesc, contextInfo = {}) {
    if (!screenshotPath || !fs.existsSync(screenshotPath)) return null;
    let imgBuf;
    try {
        imgBuf = fs.readFileSync(screenshotPath);
    } catch (_) {
        return null;
    }
    const base64 = imgBuf.toString('base64');

    const prompt = `You are an expert diagnostic AI for Saveetha University Student Portal ("Learner" / accounts.saveetha.in / learner.saveetha.in).
A student or admin encountered an error and triggered an automated diagnostic report.

Context:
- Student Name: ${contextInfo.userName || 'Unknown'}
- Roll Number: ${contextInfo.rollNo || 'Unknown'}
- Page URL: ${contextInfo.url || 'Unknown'}
- Page Title: ${contextInfo.title || 'Unknown'}
- Last Command: ${contextInfo.lastCommand || 'None'}
- Last Bot Error: ${contextInfo.lastError || 'None'}
- User Reported Note: "${issueDesc || 'None'}"

Inspect the screenshot carefully and provide a concise, high-accuracy diagnosis formatted for Telegram Markdown:
1. 🔍 *Visual Screen State*: What is shown on screen? (e.g. Saveetha Change Password page, 503 Service Unavailable, Cloudflare challenge, 404 Not Found, Invalid credentials banner, Timetable, etc.)
2. ⚠️ *Root Cause*: Why did this occur?
3. 🛠️ *Actionable Fix*:
   - If password change needed: specify command \`!changepass <new_password>\` or portal change with \`!setpass <new_password>\`.
   - If session disconnected: advise running \`!login\` or \`!fix\`.
   - If Saveetha server is down/503: clarify that Saveetha University portal is temporarily unresponsive.
   - For Admin: mention \`!fixuser <id>\` if applicable.

Keep it concise (3-4 bullet points). Do NOT wrap your whole response in markdown code blocks.`;

    let diagnosis = null;
    if (aiClient) {
        try {
            diagnosis = await callGemini([
                {
                    role: 'user',
                    parts: [
                        { inlineData: { mimeType: 'image/png', data: base64 } },
                        { text: prompt }
                    ]
                }
            ]);
        } catch (e) {
            console.warn(`[Diagnostic AI] Gemini vision failed: ${e.message}`);
        }
    }

    if (!diagnosis && GROK_API_KEY) {
        try {
            const res = await fetch('https://api.x.ai/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${GROK_API_KEY}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    model: 'grok-2-vision-1212',
                    messages: [
                        {
                            role: 'user',
                            content: [
                                { type: 'text', text: prompt },
                                { type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } }
                            ]
                        }
                    ],
                    temperature: 0.2
                })
            });
            if (res.ok) {
                const data = await res.json();
                if (data && data.choices && data.choices[0] && data.choices[0].message) {
                    diagnosis = data.choices[0].message.content;
                }
            }
        } catch (e) {
            console.warn(`[Diagnostic AI] Grok vision failed: ${e.message}`);
        }
    }

    return diagnosis;
}

async function getTelegramUpdates(offset) {
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?timeout=20&offset=${offset}`;
    try {
        const req = await getApiRequest();
        if (req) {
            const res = await req.get(url, { timeout: 40000 });
            const data = await res.json();
            if (!data.ok) {
                console.error('[Telegram] API Error:', data);
                return [];
            }
            return data.result || [];
        }
    } catch (e) {
        console.error('[Telegram] getUpdates error:', e.message);
        if (String(e.message).includes('closed') || String(e.message).includes('disposed')) {
            apiRequest = null;
        }
        // Sleep to prevent infinite loop spam if context crashes
        await new Promise(resolve => setTimeout(resolve, 3000));
    }

    // Attempt native fetch fallback if Playwright context died
    try {
        if (typeof fetch !== 'undefined') {
            const fetchRes = await fetch(url);
            const data = await fetchRes.json();
            if (data && data.ok) return data.result || [];
        }
    } catch (fallbackErr) {
        // Silently ignore fallback fetch errors to avoid more console spam
    }

    return [];
}

// ─── Time Helper ─────────────────────────────────────────────────────────────

function getDelayMsUntil(timeStr) {
    if (!timeStr) return 0;
    const now = new Date();
    const match = timeStr.match(/(\d{1,2})(?:[\.:]\s*(\d{2}))?\s*(AM|PM|am|pm)?/i);
    if (!match) return 0;

    let hours = parseInt(match[1], 10);
    const mins = match[2] ? parseInt(match[2], 10) : 0;
    const isPM = match[3] && match[3].toLowerCase() === 'pm';
    const isAM = match[3] && match[3].toLowerCase() === 'am';

    if (isPM && hours < 12) hours += 12;
    if (isAM && hours === 12) hours = 0;

    const target = new Date(now);
    target.setHours(hours, mins, 0, 0);
    let diff = target.getTime() - now.getTime();
    if (diff < -12 * 60 * 60 * 1000) {
        target.setDate(target.getDate() + 1);
        diff = target.getTime() - now.getTime();
    } else if (diff < 0) {
        diff = 0;
    }
    return diff;
}

function levenshtein(a, b) {
    if (!a || !b) return (a || b || '').length;
    const m = a.length, n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            dp[i][j] = Math.min(
                dp[i - 1][j] + 1,
                dp[i][j - 1] + 1,
                dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
            );
        }
    }
    return dp[m][n];
}

function inspectTimeString(rawTimeStr) {
    if (!rawTimeStr) return null;
    const str = rawTimeStr.trim();

    const hasDigits = /\d/.test(str);
    if (!hasDigits) {
        return {
            isValid: false,
            isTypo: false,
            error: `Invalid time "${rawTimeStr}". No numbers found.`
        };
    }

    const match = str.match(/^(\d{1,2})(?:[:\.](\d{2}))?\s*([a-zA-Z\.]*)$/);
    if (!match) {
        return {
            isValid: false,
            isTypo: false,
            error: `Could not parse time "${rawTimeStr}".`
        };
    }

    const hours = parseInt(match[1], 10);
    const minsStr = match[2] || '00';
    const mins = parseInt(minsStr, 10);
    const rawSuffix = match[3] || '';
    const cleanSuffix = rawSuffix.toLowerCase().replace(/[^a-z]/g, '');

    if (hours < 0 || hours > 23 || mins < 0 || mins > 59) {
        return {
            isValid: false,
            isTypo: false,
            error: `Invalid time range in "${rawTimeStr}".`
        };
    }

    if (!cleanSuffix) {
        return {
            isValid: true,
            hours,
            mins,
            meridian: null,
            formatted: `${hours}:${minsStr}`
        };
    }

    if (cleanSuffix === 'am' || cleanSuffix === 'pm') {
        return {
            isValid: true,
            hours,
            mins,
            meridian: cleanSuffix.toUpperCase(),
            formatted: `${hours}:${minsStr} ${cleanSuffix.toUpperCase()}`
        };
    }

    // Suffix is misspelled (e.g. "pn", "an", "om", "qm")
    const pmTypos = ['pn', 'om', 'on', 'qm', 'pl', 'pj', 'pk', 'p', 'pmm', 'pmn', 'pms'];
    const amTypos = ['an', 'sm', 'sn', 'wm', 'al', 'aj', 'ak', 'a', 'amm', 'amn', 'ams', 'em', 'im'];

    let suggestedMeridian = null;
    if (pmTypos.includes(cleanSuffix) || cleanSuffix.startsWith('p')) {
        suggestedMeridian = 'PM';
    } else if (amTypos.includes(cleanSuffix) || cleanSuffix.startsWith('a')) {
        suggestedMeridian = 'AM';
    } else if (cleanSuffix.includes('n')) {
        if (cleanSuffix.includes('p')) suggestedMeridian = 'PM';
        else if (cleanSuffix.includes('a')) suggestedMeridian = 'AM';
        else suggestedMeridian = 'PM';
    } else {
        if (levenshtein(cleanSuffix, 'pm') <= 1) suggestedMeridian = 'PM';
        else if (levenshtein(cleanSuffix, 'am') <= 1) suggestedMeridian = 'AM';
    }

    const suggestedTime = suggestedMeridian ? `${hours}:${minsStr} ${suggestedMeridian}` : null;

    return {
        isValid: false,
        isTypo: true,
        rawTime: rawTimeStr,
        wrongSuffix: rawSuffix,
        suggestedMeridian,
        suggestedTime
    };
}

function parseTimeHoursMinutes(timeStr) {
    if (!timeStr) return null;
    const match = timeStr.trim().match(/(\d{1,2})(?:[\.:]\s*(\d{2}))?\s*(am|pm)?/i);
    if (!match) return null;

    let hours = parseInt(match[1], 10);
    const mins = match[2] ? parseInt(match[2], 10) : 0;
    const meridian = match[3] ? match[3].toLowerCase() : null;

    if (meridian === 'pm') {
        if (hours < 12) hours += 12;
    } else if (meridian === 'am') {
        if (hours === 12) hours = 0;
    } else {
        if (hours >= 1 && hours <= 6) {
            hours += 12;
        }
    }

    return { hours, mins, totalMinutes: hours * 60 + mins };
}

function isOutsideNormalHours(timeStr) {
    if (!timeStr) return null;
    const parsed = parseTimeHoursMinutes(timeStr);
    if (!parsed) return null;

    const startMins = 8 * 60; // 08:00 AM (480 mins)
    const endMins = 18 * 60;  // 06:00 PM (1080 mins)

    if (parsed.totalMinutes < startMins) {
        return { isTooEarly: true, isTooLate: false, timeStr, parsed };
    }
    if (parsed.totalMinutes > endMins) {
        return { isTooEarly: false, isTooLate: true, timeStr, parsed };
    }
    return null;
}

// ─── Booking Logic ────────────────────────────────────────────────────────────

async function runBookingOnPage(page, targetKeyword, targetTime, targetVenue, targetDate, silent = false, chatId = CHAT_ID) {
    console.log(`[Bot] Navigating to Event Booking page...`);
    // Cache-busting query param ensures a fresh page load every scan
    const cacheBuster = `_cb=${Date.now()}`;
    await page.goto(`https://learner.saveetha.in/academicevents/event-booking/?${cacheBuster}`, {
        waitUntil: 'domcontentloaded',
        timeout: 60000
    });

    // Check if session expired — if redirected to login page, re-login
    const currentUrl = page.url();
    if (currentUrl.includes('/login')) {
        console.log('[Bot] Session expired — re-logging in...');
        const config = page._userConfig;
        await doLogin(page, config.user, config.pass);
        await page.goto('https://learner.saveetha.in/academicevents/event-booking/', {
            waitUntil: 'domcontentloaded',
            timeout: 60000
        });
    }

    // 503 auto-recovery via timetable page
    if (await is503(page)) {
        console.warn('[Bot] ⚠️ 503 detected on event-booking! Redirecting directly to timetable page to recover...');
        await page.goto('https://learner.saveetha.in/academics/people_schedule/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => null);
        await page.waitForTimeout(2000);
        await page.goto(`https://learner.saveetha.in/academicevents/event-booking/?${cacheBuster}`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => null);
    }

    console.log(`[Bot] Scanning for slots matching: "${targetKeyword}"${targetTime ? ` at "${targetTime}"` : ''}${targetVenue ? ` in "${targetVenue}"` : ''}...`);

    const evaluation = await page.evaluate((params) => {
        const { kw, time, venue, date } = params;
        const results = [];
        const allAvailable = [];

        // Clean up any stale tags from previous runs
        document.querySelectorAll('[data-saveetha-btn],[data-saveetha-input],[data-saveetha-cancel]').forEach(el => {
            el.removeAttribute('data-saveetha-btn');
            el.removeAttribute('data-saveetha-input');
            el.removeAttribute('data-saveetha-cancel');
        });

        const allClickable = document.querySelectorAll('a, button, input[type="button"], input[type="submit"]');
        const btns = Array.from(allClickable).filter(el => {
            if (el.offsetParent === null) return false;
            const text = (el.innerText || el.value || el.textContent || '').trim().toLowerCase();
            return text === 'book' || text === 'book now' || text === 'register' ||
                text === 'book slot' || text === 'enroll' ||
                text.startsWith('book') || text.includes('waitlist');
        });

        function normalize(str) {
            if (!str) return '';
            return str.toLowerCase()
                .replace(/([ap])\s*\.?\s*m\.?/gi, '$1m')
                .replace(/[-_/·•]/g, ' ')
                .replace(/[^a-z0-9\s:]/g, '')
                .replace(/\s+/g, ' ')
                .replace(/(\d)(am|pm)/g, '$1 $2')
                .trim();
        }

        function parseMinutes(str) {
            if (!str) return null;
            const cleaned = str.toLowerCase()
                .replace(/([ap])\s*\.?\s*m\.?/gi, '$1m')
                .replace(/\s+/g, ' ')
                .trim();
            const match = cleaned.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/);
            if (!match) return null;
            let hour = parseInt(match[1], 10);
            const minute = match[2] ? parseInt(match[2], 10) : 0;
            const meridian = match[3];

            if (meridian === 'pm') {
                if (hour < 12) hour += 12;
            } else if (meridian === 'am') {
                if (hour === 12) hour = 0;
            }
            return hour * 60 + minute;
        }

        function extractSlotStartTime(fullText) {
            const timingPortion = fullText.split(/booking\s*window|cancellation\s*ends/i)[0] || fullText;
            const rangeMatch = timingPortion.match(/(\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?|[ap]m))\s*[-–—to]+/i);
            if (rangeMatch) return rangeMatch[1];
            const singleMatch = timingPortion.match(/\b(\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?|[ap]m))\b/i);
            if (singleMatch) return singleMatch[1];
            return '';
        }

        function doesTimeMatch(cardRaw, targetTimeStr) {
            if (!targetTimeStr) return true;
            const targetMin = parseMinutes(targetTimeStr);
            if (targetMin === null) return true;

            const slotStartStr = extractSlotStartTime(cardRaw);
            const slotMin = parseMinutes(slotStartStr);
            if (slotMin !== null && slotMin === targetMin) return true;

            // Handle no meridian specified in target (e.g. "@3")
            if (slotMin !== null && !/(am|pm)/i.test(targetTimeStr)) {
                if (slotMin % 720 === targetMin % 720) return true;
            }

            // Fallback: check any time expression in timing portion
            const timingPortion = cardRaw.split(/booking\s*window|cancellation\s*ends/i)[0] || cardRaw;
            const matches = timingPortion.matchAll(/\b(\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?|[ap]m))\b/gi);
            for (const m of matches) {
                const mMin = parseMinutes(m[1]);
                if (mMin !== null && mMin === targetMin) return true;
            }

            return false;
        }

        const MONTHS = {
            jan: 1, january: 1,
            feb: 2, february: 2,
            mar: 3, march: 3,
            apr: 4, april: 4,
            may: 5,
            jun: 6, june: 6,
            jul: 7, july: 7,
            aug: 8, august: 8,
            sep: 9, sept: 9, september: 9,
            oct: 10, october: 10,
            nov: 11, november: 11,
            dec: 12, december: 12
        };

        function extractSlotDate(fullTextRaw) {
            if (!fullTextRaw) return null;
            // Exclude administrative dates (booking window, cancellation ends/closes)
            const timingPortion = fullTextRaw.split(/booking\s*window|cancellation\s*ends|cancellation\s*closed|cancellation\s*closes/i)[0] || fullTextRaw;

            // 1. "Nov 14, 2026" or "Nov 14"
            const m1 = timingPortion.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,?\s*(\d{4}))?\b/i);
            if (m1) {
                return {
                    month: MONTHS[m1[1].toLowerCase()],
                    day: parseInt(m1[2], 10),
                    year: m1[3] ? parseInt(m1[3], 10) : null
                };
            }

            // 2. "14 Nov 2026" or "14 Nov"
            const m2 = timingPortion.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*(?:\s*,?\s*(\d{4}))?\b/i);
            if (m2) {
                return {
                    month: MONTHS[m2[2].toLowerCase()],
                    day: parseInt(m2[1], 10),
                    year: m2[3] ? parseInt(m2[3], 10) : null
                };
            }

            // 3. "14/11/2026" or "14-11-2026"
            const m3 = timingPortion.match(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{4}))?\b/);
            if (m3) {
                return {
                    day: parseInt(m3[1], 10),
                    month: parseInt(m3[2], 10),
                    year: m3[3] ? parseInt(m3[3], 10) : null
                };
            }

            return null;
        }

        function parseTargetDate(dateStr) {
            if (!dateStr) return null;
            const str = dateStr.trim().toLowerCase();

            if (str === 'today') {
                const now = new Date();
                return { day: now.getDate(), month: now.getMonth() + 1, year: now.getFullYear() };
            }
            if (str === 'tomorrow') {
                const d = new Date();
                d.setDate(d.getDate() + 1);
                return { day: d.getDate(), month: d.getMonth() + 1, year: d.getFullYear() };
            }

            const m1 = str.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*(?:\s*,?\s*(\d{4}))?\b/i);
            if (m1) {
                return {
                    day: parseInt(m1[1], 10),
                    month: MONTHS[m1[2].toLowerCase()],
                    year: m1[3] ? parseInt(m1[3], 10) : null
                };
            }

            const m2 = str.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,?\s*(\d{4}))?\b/i);
            if (m2) {
                return {
                    month: MONTHS[m2[1].toLowerCase()],
                    day: parseInt(m2[2], 10),
                    year: m2[3] ? parseInt(m2[3], 10) : null
                };
            }

            const m3 = str.match(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{4}))?\b/);
            if (m3) {
                return {
                    day: parseInt(m3[1], 10),
                    month: parseInt(m3[2], 10),
                    year: m3[3] ? parseInt(m3[3], 10) : null
                };
            }

            const mDayOnly = str.match(/^(\d{1,2})(?:st|nd|rd|th)?$/);
            if (mDayOnly) {
                return { day: parseInt(mDayOnly[1], 10), month: null, year: null };
            }

            return null;
        }

        function doesDateMatch(cardRaw, targetDateStr) {
            if (!targetDateStr) return true;
            const target = parseTargetDate(targetDateStr);
            const slotDate = extractSlotDate(cardRaw);

            if (target && slotDate) {
                if (target.day && slotDate.day && target.day !== slotDate.day) return false;
                if (target.month && slotDate.month && target.month !== slotDate.month) return false;
                if (target.year && slotDate.year && target.year !== slotDate.year) return false;
                return true;
            }

            // Fallback: strictly check timing/event portion of the card (excluding cancellation/booking window)
            const timingPortion = cardRaw.split(/booking\s*window|cancellation\s*ends|cancellation\s*closed|cancellation\s*closes/i)[0] || cardRaw;
            const timingNorm = normalize(timingPortion);
            const dateWords = normalize(targetDateStr).split(' ').filter(Boolean);
            return dateWords.every(w => new RegExp('\\b' + w + '\\b').test(timingNorm));
        }

        const kwNorm = normalize(kw);
        const venueNorm = normalize(venue);

        for (let i = 0; i < btns.length; i++) {
            const btn = btns[i];
            let current = btn;
            let card = null;
            for (let d = 0; d < 10; d++) {
                if (!current || current === document.body) break;
                current = current.parentElement;
                if (!current) break;
                const hasHeading = current.querySelector('h1,h2,h3,h4,h5,strong,b,[class*="title"],[class*="heading"]');
                const rect = current.getBoundingClientRect();
                if (hasHeading && rect.height > 50 && rect.height < 2500) {
                    card = current;
                    break;
                }
            }

            const fullTextRaw = card ? card.innerText : btn.innerText;
            // Ignore accidental navbar/sidebar button captures
            if (/my reward points|circulars|workflow requests/i.test(fullTextRaw) && !/venue|slot|am|pm/i.test(fullTextRaw)) {
                continue;
            }

            const fullTextNorm = normalize(fullTextRaw);
            const btnText = (btn.innerText || btn.value || '').trim().toLowerCase();
            const isWaitlist = btnText.includes('waitlist');

            let summary = fullTextRaw.replace(/\n+/g, ' | ').trim();
            if (summary.length > 80) summary = summary.substring(0, 80) + '...';
            allAvailable.push(summary);

            // Get the title/heading text separately for smarter matching
            const titleEl = card ? card.querySelector('h1,h2,h3,h4,h5,strong,b,[class*="title"],[class*="heading"]') : null;
            const titleTextNorm = normalize(titleEl ? titleEl.innerText : '');

            // Use whole-word regex so "world" doesn't match "real-world" or "worldwide"
            const kwWords = kwNorm.split(' ').filter(Boolean);
            function wholeWordMatch(text, words) {
                return words.every(w => new RegExp('\\b' + w + '\\b').test(text));
            }

            // Prioritize title match; fall back to full card text
            let matchKeyword = !kwNorm || wholeWordMatch(titleTextNorm, kwWords) || wholeWordMatch(fullTextNorm, kwWords);

            let matchTime = doesTimeMatch(fullTextRaw, time);

            let matchVenue = true;
            if (venueNorm) {
                const cleanV = venueNorm.replace(/^(room|hall|lab|venue|in)\s+/i, '').trim();
                matchVenue = fullTextNorm.includes(venueNorm) || (cleanV && fullTextNorm.includes(cleanV));
            }

            let matchDate = doesDateMatch(fullTextRaw, date);

            // ⛔ Check "Already Booked" or "Opening Soon" status
            const isAlreadyBooked = /booked|registered|enrolled|joined/i.test(btnText) && !btnText.includes('book');
            const isOpeningSoon = /opening\s*soon/i.test(fullTextRaw);

            if (matchKeyword && matchTime && matchVenue && matchDate) {
                if (isOpeningSoon) {
                    results.push({ index: i, fullText: fullTextNorm, isWaitlist, isOpeningSoon: true });
                } else if (isAlreadyBooked) {
                    results.push({ index: i, fullText: fullTextNorm, isWaitlist, isAlreadyBooked: true });
                } else {
                    // Tag the button AND find purpose input immediately while DOM is stable
                    const tagId = 'target-' + Date.now() + '-' + i;
                    btn.setAttribute('data-saveetha-btn', tagId);

                    let purposeTagged = false;
                    if (card) {
                        const inputs = card.querySelectorAll('input[type="text"], textarea, input:not([type])');
                        for (const inp of inputs) {
                            if (inp.offsetParent === null) continue;
                            const p = (inp.placeholder || '').toLowerCase();
                            const n = (inp.getAttribute('name') || '').toLowerCase();
                            const a = (inp.getAttribute('aria-label') || '').toLowerCase();
                            if (p.includes('purpose') || p.includes('reason') || p.includes('attend') ||
                                n.includes('purpose') || a.includes('purpose')) {
                                inp.setAttribute('data-saveetha-input', 'purpose');
                                purposeTagged = true;
                                break;
                            }
                        }
                        if (!purposeTagged) {
                            const inputs2 = card.querySelectorAll('input[type="text"], textarea, input:not([type])');
                            for (const inp of inputs2) {
                                if (inp.offsetParent !== null) {
                                    inp.setAttribute('data-saveetha-input', 'purpose');
                                    purposeTagged = true;
                                    break;
                                }
                            }
                        }
                    }

                    results.push({ index: i, fullText: fullTextNorm, isWaitlist, tagId, purposeTagged });
                }
            }
        }
        return { slotsFound: results, availableSlots: [...new Set(allAvailable)] };
    }, { kw: targetKeyword, time: targetTime, venue: targetVenue, date: targetDate });

    const slotsFound = evaluation.slotsFound;
    const availableSlots = evaluation.availableSlots;

    // Filter out non-bookable results for the actual booking logic, but keep them for reporting
    const bookableSlots = slotsFound.filter(s => !s.isAlreadyBooked && !s.isOpeningSoon);

    if (bookableSlots.length === 0) {
        console.log('[Bot] No bookable slot found.');
        const alreadyBooked = slotsFound.find(s => s.isAlreadyBooked);

        if (alreadyBooked) {
            console.log('[Bot] Slot is already booked.');
            await sendTelegram(`✅ *Status:* You are already booked/registered for *"${targetKeyword}"*. The scan will now stop.`, chatId);
            return 'ALREADY_BOOKED';
        }

        if (!silent) {
            let reasonMsg = '';
            const openingSoon = slotsFound.find(s => s.isOpeningSoon);

            if (openingSoon) {
                reasonMsg = `\n\n🕒 *Status:* Found the slot, but it says "Opening Soon".`;
            } else {
                // Check if any available slot matches the keyword at another time/venue!
                const keywordMatches = availableSlots.filter(s => {
                    const sLower = s.toLowerCase();
                    const words = targetKeyword.toLowerCase().split(' ').filter(Boolean);
                    return words.length > 0 && words.every(w => sLower.includes(w));
                });

                let suggestionMsg = '';
                if (keywordMatches.length > 0 && (targetTime || targetVenue || targetDate)) {
                    suggestionMsg = `\n\n💡 *Found matching slot at a different date/time/venue:*\n` +
                        keywordMatches.map(s => `👉 \`${s}\``).join('\n') +
                        `\n_Tip: To book it, use the exact date/time shown above!_\n`;
                }

                const displayedSlots = availableSlots.slice(0, 15);
                const moreCount = availableSlots.length - displayedSlots.length;
                reasonMsg = suggestionMsg + (availableSlots.length > 0
                    ? `\n*All Available Slots:*\n` + displayedSlots.map(s => `- ${s}`).join('\n') + (moreCount > 0 ? `\n_...and ${moreCount} more slots_` : '')
                    : '\n\nNo slots are currently available on the page.');
            }

            await sendTelegram(`⚠️ No bookable slot found for *"${targetKeyword}"*${targetTime ? ` at *${targetTime}*` : ''}${targetDate ? ` on *${targetDate}*` : ''}${targetVenue ? ` in venue *${targetVenue}*` : ''}.${reasonMsg}`, chatId);
        }
        return false;
    }

    console.log(`[Bot] Match found: ${bookableSlots[0].fullText.substring(0, 60)}...`);

    const tagged = await page.evaluate((targetData) => {
        document.querySelectorAll('[data-saveetha-btn],[data-saveetha-input]').forEach(el => {
            el.removeAttribute('data-saveetha-btn');
            el.removeAttribute('data-saveetha-input');
        });

        const allClickable = document.querySelectorAll('a, button, input[type="button"], input[type="submit"]');
        const btns = Array.from(allClickable).filter(el => {
            if (el.offsetParent === null) return false;
            const text = (el.innerText || el.value || el.textContent || '').trim().toLowerCase();
            return text === 'book' || text === 'book now' || text === 'register' ||
                text === 'book slot' || text === 'enroll' ||
                text.startsWith('book') || text.includes('waitlist');
        });

        const btn = (targetData.tagId && document.querySelector(`[data-saveetha-btn="${targetData.tagId}"]`)) || btns[targetData.index];
        if (!btn) return { success: false, reason: 'Button vanished' };

        let current = btn;
        let card = null;
        for (let d = 0; d < 10; d++) {
            if (!current || current === document.body) break;
            current = current.parentElement;
            if (!current) break;
            const hasHeading = current.querySelector('h1,h2,h3,h4,h5,strong,b,[class*="title"],[class*="heading"]');
            const rect = current.getBoundingClientRect();
            if (hasHeading && rect.height > 50 && rect.height < 2500) {
                card = current;
                break;
            }
        }

        btn.setAttribute('data-saveetha-btn', 'target');
        let purposeFound = false;
        if (card) {
            const inputs = card.querySelectorAll('input[type="text"], textarea, input:not([type])');
            for (const inp of inputs) {
                if (inp.offsetParent === null) continue;
                const p = (inp.placeholder || '').toLowerCase();
                const n = (inp.getAttribute('name') || '').toLowerCase();
                const a = (inp.getAttribute('aria-label') || '').toLowerCase();
                if (p.includes('purpose') || p.includes('reason') || p.includes('attend') ||
                    n.includes('purpose') || a.includes('purpose')) {
                    inp.setAttribute('data-saveetha-input', 'purpose');
                    purposeFound = true;
                    break;
                }
            }
            if (!purposeFound) {
                const inputs2 = card.querySelectorAll('input[type="text"], textarea, input:not([type])');
                for (const inp of inputs2) {
                    if (inp.offsetParent !== null) {
                        inp.setAttribute('data-saveetha-input', 'purpose');
                        purposeFound = true;
                        break;
                    }
                }
            }
        }
        return { success: true, purposeFound };
    }, bookableSlots[0]);

    if (!tagged.success) {
        await sendTelegram(`⚠️ Found the slot but failed to tag it: ${tagged.reason}`, chatId);
        return false;
    }

    const bookBtn = page.locator('[data-saveetha-btn="target"]');
    await bookBtn.scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);

    if (tagged.purposeFound) {
        const purposeInput = page.locator('[data-saveetha-input="purpose"]');
        console.log('[Bot] Filling purpose input...');
        await purposeInput.scrollIntoViewIfNeeded();
        await purposeInput.click({ force: true });
        await page.waitForTimeout(100);
        await page.keyboard.press('Control+A');
        await page.keyboard.press('Delete');
        await page.waitForTimeout(100);
        await purposeInput.pressSequentially('To attend as part of academic curriculum', { delay: 10 });
        await page.waitForTimeout(200);
    }

    console.log('[Bot] Clicking Book Now...');
    await bookBtn.scrollIntoViewIfNeeded();
    await page.waitForTimeout(100);
    await bookBtn.click({ force: true });
    console.log('[Bot] Book Now clicked!');
    await page.waitForTimeout(500);

    // Handle confirmation modals
    try {
        const swal2Confirm = page.locator('.swal2-confirm');
        if (await swal2Confirm.count() > 0) {
            console.log('[Bot] SweetAlert2 confirm found — clicking...');
            await swal2Confirm.first().click();
            await page.waitForTimeout(500);
        } else {
            const modalBtns = page.locator('.modal button, [role="dialog"] button, .swal-button');
            const count = await modalBtns.count();
            for (let i = 0; i < count; i++) {
                const t = (await modalBtns.nth(i).innerText().catch(() => '')).toLowerCase().trim();
                if (t === 'ok' || t === 'confirm' || t === 'yes' || t === 'book') {
                    console.log(`[Bot] Modal button "${t}" — clicking...`);
                    await modalBtns.nth(i).click();
                    await page.waitForTimeout(500);
                    break;
                }
            }
        }
    } catch (modalErr) {
        console.log('[Bot] Modal check:', modalErr.message);
    }

    await page.waitForTimeout(500);

    // Verify booking by checking for a success/info banner message (poll up to 3s)
    let bannerFound = { found: false, text: '' };
    for (let i = 0; i < 6; i++) {
        try {
            bannerFound = await page.evaluate(() => {
                const alerts = document.querySelectorAll('.alert, .toast, .message, .notification, [class*="alert"], [class*="success"], [class*="msg"]');
                let text = '';
                alerts.forEach(el => {
                    if (el.offsetParent !== null && el.innerText.trim().length > 0) {
                        text += el.innerText.trim() + ' ';
                    }
                });
                const lower = text.toLowerCase();
                if (lower.includes('booked') || lower.includes('cancelled') || lower.includes('waitlist') || lower.includes('success')) {
                    const isAlready = lower.includes('already');
                    const isFull = /\bfull\b/.test(lower);
                    return { found: true, text: text.trim(), isAlready, isFull };
                }
                return { found: false, text: text.trim() };
            });
            if (bannerFound.found) break;
        } catch (e) {
            console.log('[Bot] Evaluation error during banner check (page navigation?):', e.message);
        }
        await page.waitForTimeout(500);
    }

    if (!bannerFound.found) {
        console.log(`[Bot] Expected confirmation banner not found. Text was: "${bannerFound.text}". Misunderstood click, returning false.`);
        if (!silent) {
            // Only send telegram message if it's not a silent scan
            await sendTelegram(`⚠️ Attempted to book *"${targetKeyword}"*, but could not verify success (no banner found). Misunderstood button. Searching again...`, chatId);
        }
        return false;
    }

    if (bannerFound.isAlready) {
        console.log(`[Bot] Confirmed via banner (Already Booked): ${bannerFound.text}`);
        await sendTelegram(`✅ *Status:* You are already booked/waitlisted for *"${targetKeyword}"*. The scan will now stop.`, chatId);
        return 'ALREADY_BOOKED';
    }

    if (bannerFound.isFull) {
        console.log(`[Bot] Confirmed via banner (Waitlist Full): ${bannerFound.text}`);
        if (!silent) {
            await sendTelegram(`⚠️ Attempted to book *"${targetKeyword}"*, but waitlist is full: ${bannerFound.text}. Searching again...`, chatId);
        }
        return false;
    }

    console.log(`[Bot] Confirmed via banner: ${bannerFound.text}`);

    const finalUrl = page.url();
    console.log(`[Bot] Final URL: ${finalUrl}`);

    const studentName = page._userConfig?.name || (ACCOUNTS[chatId] && ACCOUNTS[chatId].name) || 'Student';
    const studentUser = page._userConfig?.user || (ACCOUNTS[chatId] && ACCOUNTS[chatId].user) || '';

    const actionStr = bookableSlots[0].isWaitlist ? '📋 Waitlisted' : '✅ Booked';
    const tmpPath = path.join(__dirname, '_tmp_screenshot.png');
    await page.screenshot({ path: tmpPath, fullPage: false });
    await sendTelegramPhoto(
        tmpPath,
        `🎉 *${actionStr} Successfully!*\n\n` +
        `👤 *Booked By:* ${studentName}${studentUser ? ` (\`${studentUser}\`)` : ''}\n` +
        `🎯 *Slot:* ${targetKeyword}${targetTime ? ` at ${targetTime}` : ''}${targetDate ? ` on ${targetDate}` : ''}\n` +
        `🔗 *URL:* ${finalUrl}\n\n` +
        `Booking complete! 🚀`,
        chatId
    );

    // Alert all admins about this student's booking
    await notifyAdmins(
        `🎉 *Student Successfully Booked!*\n\n` +
        `👤 *Booked By:* ${studentName} (\`${studentUser || chatId}\`)\n` +
        `🎯 *Slot:* ${targetKeyword}${targetTime ? ` at ${targetTime}` : ''}${targetDate ? ` on ${targetDate}` : ''}\n` +
        `📋 *Status:* ${actionStr} Successfully!`,
        chatId,
        tmpPath
    );

    try { fs.unlinkSync(tmpPath); } catch (_) { }
    return true;
}

async function runUnbookingOnPage(page, targetKeyword, targetTime, chatId = CHAT_ID) {
    console.log(`[Bot] Navigating to Event Booking page for Unbooking...`);
    await page.goto('https://learner.saveetha.in/academicevents/event-booking/', {
        waitUntil: 'domcontentloaded',
        timeout: 60000
    });

    const currentUrl = page.url();
    if (currentUrl.includes('/login')) {
        const config = page._userConfig;
        await doLogin(page, config.user, config.pass);
        await page.goto('https://learner.saveetha.in/academicevents/event-booking/', {
            waitUntil: 'domcontentloaded',
            timeout: 60000
        });
    }

    console.log(`[Bot] Scanning for slots to CANCEL: "${targetKeyword}"...`);

    const evaluation = await page.evaluate((params) => {
        const { kw, time } = params;
        const results = [];
        const allClickable = document.querySelectorAll('a, button, input[type="button"], input[type="submit"]');

        const btns = Array.from(allClickable).filter(el => {
            if (el.offsetParent === null) return false;
            const text = (el.innerText || el.value || el.textContent || '').trim().toLowerCase();
            return text === 'cancel' || text === 'unbook' || text === 'remove' || text === 'withdraw' || text.includes('cancel');
        });

        function normalize(str) {
            if (!str) return '';
            return str.toLowerCase()
                .replace(/([ap])\s*\.?\s*m\.?/gi, '$1m')
                .replace(/[-_/·•]/g, ' ')
                .replace(/[^a-z0-9\s]/g, '')
                .replace(/\s+/g, ' ')
                .trim();
        }

        function parseMinutes(str) {
            if (!str) return null;
            const cleaned = str.toLowerCase()
                .replace(/([ap])\s*\.?\s*m\.?/gi, '$1m')
                .replace(/\s+/g, ' ')
                .trim();
            const match = cleaned.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/);
            if (!match) return null;
            let hour = parseInt(match[1], 10);
            const minute = match[2] ? parseInt(match[2], 10) : 0;
            const meridian = match[3];

            if (meridian === 'pm') {
                if (hour < 12) hour += 12;
            } else if (meridian === 'am') {
                if (hour === 12) hour = 0;
            }
            return hour * 60 + minute;
        }

        function extractSlotStartTime(fullText) {
            const timingPortion = fullText.split(/booking\s*window|cancellation\s*ends/i)[0] || fullText;
            const rangeMatch = timingPortion.match(/(\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?|[ap]m))\s*[-–—to]+/i);
            if (rangeMatch) return rangeMatch[1];
            const singleMatch = timingPortion.match(/\b(\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?|[ap]m))\b/i);
            if (singleMatch) return singleMatch[1];
            return '';
        }

        function doesTimeMatch(cardRaw, targetTimeStr) {
            if (!targetTimeStr) return true;
            const targetMin = parseMinutes(targetTimeStr);
            if (targetMin === null) return true;

            const slotStartStr = extractSlotStartTime(cardRaw);
            const slotMin = parseMinutes(slotStartStr);
            if (slotMin !== null && slotMin === targetMin) return true;

            if (slotMin !== null && !/(am|pm)/i.test(targetTimeStr)) {
                if (slotMin % 720 === targetMin % 720) return true;
            }
            return false;
        }

        const kwNorm = normalize(kw);

        for (let i = 0; i < btns.length; i++) {
            const btn = btns[i];
            let current = btn;
            let card = null;
            for (let d = 0; d < 10; d++) {
                if (!current || current === document.body) break;
                current = current.parentElement;
                if (!current) break;
                const hasHeading = current.querySelector('h1,h2,h3,h4,h5,strong,b,[class*="title"],[class*="heading"]');
                if (hasHeading) { card = current; break; }
            }

            const fullTextRaw = card ? card.innerText : btn.innerText;
            const fullTextNorm = normalize(fullTextRaw);
            const matchKeyword = !kwNorm || fullTextNorm.includes(kwNorm);
            const matchTime = doesTimeMatch(fullTextRaw, time);

            if (matchKeyword && matchTime) {
                results.push({ index: i, fullText: fullTextNorm });
            }
        }
        return { slotsFound: results };
    }, { kw: targetKeyword, time: targetTime });

    if (evaluation.slotsFound.length === 0) {
        await sendTelegram(`⚠️ Could not find any booked slot matching *"${targetKeyword}"*${targetTime ? ` at *${targetTime}*` : ''} to cancel.`, chatId);
        return;
    }

    // Click the cancel button
    const tagged = await page.evaluate((targetData) => {
        const allClickable = document.querySelectorAll('a, button, input[type="button"], input[type="submit"]');
        const btns = Array.from(allClickable).filter(el => {
            if (el.offsetParent === null) return false;
            const text = (el.innerText || el.value || el.textContent || '').trim().toLowerCase();
            return text === 'cancel' || text === 'unbook' || text === 'remove' || text === 'withdraw' || text.includes('cancel');
        });
        const btn = btns[targetData.index];
        if (!btn) return false;
        btn.setAttribute('data-saveetha-cancel', 'true');
        return true;
    }, evaluation.slotsFound[0]);

    if (tagged) {
        console.log('[Bot] Clicking Cancel/Unbook...');
        await page.locator('[data-saveetha-cancel="true"]').click({ force: true });
        await page.waitForTimeout(2000);

        // Handle confirmation
        try {
            const confirmBtn = page.locator('.swal2-confirm, .modal button:has-text("Yes"), .modal button:has-text("Confirm")');
            if (await confirmBtn.count() > 0) {
                await confirmBtn.first().click();
                await page.waitForTimeout(2000);
            }
        } catch (e) { }

        const tmpPath = path.join(__dirname, '_cancel_screenshot.png');
        await page.screenshot({ path: tmpPath });
        await sendTelegramPhoto(tmpPath, `🛑 *Slot Cancelled Successfully!*\n\n🎯 Slot: ${targetKeyword}\n\nCancellation complete.`, chatId);

        const studentName = page._userConfig?.name || (ACCOUNTS[chatId] && ACCOUNTS[chatId].name) || 'Student';
        const studentUser = page._userConfig?.user || (ACCOUNTS[chatId] && ACCOUNTS[chatId].user) || '';
        await notifyAdmins(
            `🛑 *User Cancelled Slot!*\n\n` +
            `👤 *User:* ${studentName}${studentUser ? ` (\`${studentUser}\`)` : ''} (\`${chatId}\`)\n` +
            `🎯 *Slot:* ${targetKeyword}\n\nCancellation complete.`,
            chatId,
            tmpPath
        );
        try { fs.unlinkSync(tmpPath); } catch (_) { }
    }
}

// ─── OTP Attendance Automation (Auto-Reloading & Exact URL Routing) ──────────

async function waitForOtpWindow(page, timeoutMs = 15 * 60 * 1000, phase = 'start') {
    const targetType = phase === 'start' ? 'in' : 'out';
    const otpLabel = phase === 'start' ? 'IN OTP' : 'OUT OTP';
    console.log(`[OTP] Polling for ${otpLabel} window (type=${targetType})...`);
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        try {
            const check = await page.evaluate((type) => {
                function isVisible(el) {
                    if (!el) return false;
                    const style = window.getComputedStyle(el);
                    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
                    const rect = el.getBoundingClientRect();
                    return rect.width > 0 && rect.height > 0;
                }

                const isTargetIn = type === 'in';
                const headerLabel = isTargetIn ? 'IN OTP' : 'OUT OTP';
                const otherLabel = isTargetIn ? 'OUT OTP' : 'IN OTP';

                // 1. Text-range slicing across document.body.innerText
                const bodyText = (document.body ? document.body.innerText : '') || '';
                const inRegex = /\bIN\s+OTP\b/i;
                const outRegex = /\bOUT\s+OTP\b/i;
                const feedbackRegex = /\bClass\s+Feedback\b|\bFeedback\b/i;

                const inMatch = inRegex.exec(bodyText);
                const outMatch = outRegex.exec(bodyText);
                const feedbackMatch = feedbackRegex.exec(bodyText);

                const inPos = inMatch ? inMatch.index : -1;
                const outPos = outMatch ? outMatch.index : -1;
                const feedbackPos = feedbackMatch ? feedbackMatch.index : -1;

                let sliceText = '';
                if (isTargetIn) {
                    if (inPos !== -1) {
                        const endPos = (outPos > inPos) ? outPos : (feedbackPos > inPos ? feedbackPos : inPos + 1500);
                        sliceText = bodyText.substring(inPos, endPos);
                    }
                } else {
                    if (outPos !== -1) {
                        const endPos = (feedbackPos > outPos) ? feedbackPos : outPos + 1500;
                        sliceText = bodyText.substring(outPos, endPos);
                    }
                }

                // 2. DOM-based container isolation: walk up until parent contains the other phase
                const allEls = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6, b, strong, span, div, p, label'));
                const headerEl = allEls.find(el => {
                    const t = (el.innerText || '').trim().toUpperCase();
                    return t === headerLabel || t.startsWith(headerLabel + '\n');
                });

                let containerEl = null;
                if (headerEl) {
                    let curr = headerEl;
                    while (curr && curr.parentElement && curr.parentElement !== document.body && curr.parentElement !== document.documentElement) {
                        const pText = (curr.parentElement.innerText || '').toUpperCase();
                        if (pText.includes(otherLabel)) {
                            containerEl = curr;
                            break;
                        }
                        curr = curr.parentElement;
                        containerEl = curr;
                    }
                }

                const containerText = (containerEl ? containerEl.innerText : '');
                const combinedText = (containerText + '\n' + sliceText).toLowerCase();

                // 3. Check if already marked / approved for this specific phase
                const isApproved =
                    combinedText.includes('your in attendance has been approved') ||
                    combinedText.includes('your out attendance has been approved') ||
                    combinedText.includes('approved for this session') ||
                    combinedText.includes('attendance has been approved') ||
                    (isTargetIn && (
                        combinedText.includes('in attendance has been approved') ||
                        combinedText.includes('in otp approved') ||
                        combinedText.includes('in otp submitted') ||
                        combinedText.includes('in approved')
                    )) ||
                    (!isTargetIn && (
                        combinedText.includes('out attendance has been approved') ||
                        combinedText.includes('out otp approved') ||
                        combinedText.includes('out otp submitted') ||
                        combinedText.includes('out approved')
                    ));

                if (isApproved) {
                    return { status: 'already_marked', reason: `${headerLabel} already marked/approved` };
                }

                // 4. Check for active OTP input for this phase
                let activeInput = null;
                if (containerEl) {
                    const inps = Array.from(containerEl.querySelectorAll('input:not([type="hidden"])'));
                    activeInput = inps.find(i => isVisible(i) && !i.disabled && !i.readOnly && i.id !== 'feedbackRating' && i.name !== 'comments') || null;
                }

                if (!activeInput) {
                    const form = document.querySelector(`form[data-otp-type="${type}" i], form[data-otp-form][data-otp-type="${type}" i]`);
                    if (form) {
                        const inps = Array.from(form.querySelectorAll('input:not([type="hidden"])'));
                        activeInput = inps.find(i => isVisible(i) && !i.disabled && !i.readOnly) || null;
                    }
                }

                if (!activeInput) {
                    const allInputs = Array.from(document.querySelectorAll('input:not([type="hidden"])'));
                    for (const inp of allInputs) {
                        if (!isVisible(inp) || inp.disabled || inp.readOnly) continue;
                        if (inp.id === 'feedbackRating' || inp.name === 'comments' || (inp.placeholder || '').toLowerCase().includes('search')) continue;
                        const ph = (inp.placeholder || '').toLowerCase();
                        const nm = (inp.name || inp.id || '').toLowerCase();
                        if (isTargetIn) {
                            if (ph.includes('in otp') || nm.includes('in_otp') || nm.includes('inotp') || (ph.includes('otp') && !ph.includes('out') && !nm.includes('out'))) {
                                activeInput = inp;
                                break;
                            }
                        } else {
                            if (ph.includes('out otp') || nm.includes('out_otp') || nm.includes('outotp')) {
                                activeInput = inp;
                                break;
                            }
                        }
                    }
                }

                // 5. Fallback: single visible candidate input on page
                if (!activeInput) {
                    const candidateInputs = Array.from(document.querySelectorAll('input:not([type="hidden"])')).filter(inp => {
                        if (!isVisible(inp) || inp.disabled || inp.readOnly) return false;
                        if (inp.id === 'feedbackRating' || inp.name === 'comments') return false;
                        const card = inp.closest('form, div');
                        const cText = (card ? card.innerText : '').toLowerCase();
                        if (cText.includes('class feedback') || cText.includes('overall rating')) return false;
                        return true;
                    });
                    if (candidateInputs.length === 1) {
                        activeInput = candidateInputs[0];
                    }
                }

                // Modal container fallback
                if (!activeInput) {
                    const otpContainers = document.querySelectorAll(
                        '[class*="otp" i], [id*="otp" i], [class*="attendance" i], ' +
                        '.modal.show, .modal[style*="display: block"], [role="dialog"], .swal2-container, .popup'
                    );
                    for (const c of otpContainers) {
                        if (!isVisible(c)) continue;
                        const inp = c.querySelector('input[type="text"], input[type="number"], input[maxlength]');
                        if (inp && isVisible(inp) && !inp.disabled && !inp.readOnly) {
                            activeInput = inp;
                            break;
                        }
                    }
                }

                if (activeInput) {
                    return { status: 'open', reason: `${headerLabel} input is active and ready` };
                }

                return { status: 'waiting', reason: `Waiting for faculty to generate ${headerLabel}` };
            }, targetType);

            if (check.status === 'already_marked') {
                console.log(`[OTP] ${otpLabel}: ${check.reason}`);
                return { open: false, alreadyMarked: true, reason: check.reason };
            }

            if (check.status === 'open') {
                console.log(`[OTP] ${otpLabel} DETECTED! (${check.reason})`);
                return { open: true, alreadyMarked: false, reason: check.reason };
            }

            const secsLeft = Math.round((deadline - Date.now()) / 1000);
            console.log(`[OTP] ${otpLabel} not yet open (${secsLeft}s left). Reloading page in 5s...`);
            if (page.isClosed()) {
                return { open: false, alreadyMarked: false, reason: 'Page closed' };
            }
            await page.waitForTimeout(5000);

            if (page.isClosed()) {
                return { open: false, alreadyMarked: false, reason: 'Page closed' };
            }
            // Reload page so Django server-rendered HTML reflects when faculty generates OTP
            await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => { });

        } catch (e) {
            console.error(`[OTP] Polling error: ${e.message}`);
            if (page.isClosed() || (e.message && e.message.includes('Target page, context or browser has been closed'))) {
                return { open: false, alreadyMarked: false, reason: 'Page or browser closed' };
            }
            try {
                await page.waitForTimeout(5000);
            } catch (_) {
                return { open: false, alreadyMarked: false, reason: 'Page closed during timeout' };
            }
        }
    }

    console.log(`[OTP] Timeout — ${otpLabel} never opened.`);
    return { open: false, alreadyMarked: false, reason: 'Timeout' };
}

async function enterOtpOnPage(page, otp, phase = 'start') {
    const targetType = phase === 'start' ? 'in' : 'out';
    const otpLabel = phase === 'start' ? 'IN' : 'OUT';
    console.log(`[OTP] Entering ${otpLabel} OTP: ${otp}`);

    const phaseSelectors = phase === 'start'
        ? [
            'input[placeholder*="Enter IN OTP" i]',
            'input[placeholder*="IN OTP" i]',
            'input[name*="in_otp" i]',
            'input[name*="inotp" i]',
            `form[data-otp-type="in" i] input:not([type="hidden"])`,
            `form[data-otp-form][data-otp-type="in" i] input:not([type="hidden"])`
        ]
        : [
            'input[placeholder*="Enter OUT OTP" i]',
            'input[placeholder*="OUT OTP" i]',
            'input[name*="out_otp" i]',
            'input[name*="outotp" i]',
            `form[data-otp-type="out" i] input:not([type="hidden"])`,
            `form[data-otp-form][data-otp-type="out" i] input:not([type="hidden"])`
        ];

    const otpInputSelectors = [
        ...phaseSelectors,
        `form[data-otp-form][data-otp-type="${targetType}" i] input:not([type="hidden"])`,
        'form[data-otp-form] input:not([type="hidden"])',
        'input[placeholder*="Enter OTP" i]',
        'input[placeholder*="OTP" i]',
        'input[name*="otp" i]',
        'input[maxlength="6"]',
        'input[maxlength="4"]',
        '[class*="otp" i] input:not([type="hidden"])',
        '[id*="otp" i] input:not([type="hidden"])',
        '.modal input[type="text"]',
        '.modal input[type="number"]',
        '[role="dialog"] input[type="text"]',
        '[role="dialog"] input[type="number"]',
        '.swal2-container input',
        'input[type="text"]:visible',
        'input[type="number"]:visible'
    ];

    let inputLocator = null;
    for (const sel of otpInputSelectors) {
        const loc = page.locator(sel).first();
        if (await loc.count() > 0) {
            const isVis = await loc.isVisible().catch(() => false);
            if (isVis) {
                inputLocator = loc;
                console.log(`[OTP] Found input with selector: ${sel}`);
                break;
            }
        }
    }

    if (!inputLocator) {
        console.log('[OTP] Could not find OTP input field on page.');
        return { success: false, reason: 'OTP input field not found on page' };
    }

    await inputLocator.click();
    await inputLocator.fill('');
    await inputLocator.fill(otp);
    await new Promise(r => setTimeout(r, 500));

    // Submit button selectors
    const submitSelectors = [
        `form[data-otp-type="${targetType}" i] button[type="submit"]`,
        `form[data-otp-type="${targetType}" i] button`,
        'form[data-otp-form] button[type="submit"]',
        'form[data-otp-form] button',
        'button:has-text("Submit")',
        'button:has-text("Confirm")',
        'button:has-text("Verify")',
        'button:has-text("OK")',
        '.swal2-confirm',
        'button[type="submit"]',
        'input[type="submit"]'
    ];

    for (const sel of submitSelectors) {
        const loc = page.locator(sel).first();
        if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
            await loc.click();
            console.log(`[OTP] Clicked submit button: ${sel}`);
            return { success: true };
        }
    }

    await inputLocator.press('Enter');
    console.log('[OTP] Pressed Enter.');
    return { success: true };
}

async function enterAndVerifyOtp(page, userOtp, phase, className, chatId) {
    const res = await enterOtpOnPage(page, userOtp, phase);
    if (!res.success) {
        await sendTelegram(`❌ Failed to enter OTP: ${res.reason}`, chatId);
        return false;
    }

    // Wait for Saveetha POST submission to complete
    await page.waitForTimeout(3000);

    // Verify if attendance was marked/approved
    let afterStatus = await getPageAttendanceStatus(page);
    const checkApproved = phase === 'start' ? afterStatus.inApproved : afterStatus.outApproved;

    // If server hasn't re-rendered yet, do a quick reload to get latest status
    if (!checkApproved) {
        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => { });
        await page.waitForTimeout(2000);
        afterStatus = await getPageAttendanceStatus(page);
    }

    const isSuccess = phase === 'start' ? afterStatus.inApproved : afterStatus.outApproved;
    const afterPic = path.join(__dirname, `_otp_done_${Date.now()}.png`);

    try {
        await page.screenshot({ path: afterPic });
        if (isSuccess) {
            await sendTelegramPhoto(
                afterPic,
                `🎉 *OTP Entered & Attendance Approved!* ✅\n\n` +
                `📚 *Class:* *${className}*\n` +
                `🎯 *Phase:* ${phase === 'start' ? 'IN Attendance' : 'OUT Attendance'}\n` +
                `🔢 *Entered OTP:* \`${userOtp}\`\n` +
                `🟢 *Result:* Approved for this session!`,
                chatId
            );
        } else {
            await sendTelegramPhoto(
                afterPic,
                `📸 *OTP Submitted:* \`${userOtp}\`\n\n` +
                `📚 *Class:* *${className}*\n` +
                `Please check the screenshot above for confirmation.`,
                chatId
            );
        }
    } catch (_) { }
    try { fs.unlinkSync(afterPic); } catch (_) { }
    return isSuccess;
}

async function handleAttendanceOtp(session, targetKeyword, phase = 'start', chatId = CHAT_ID, prefilledOtp = null, maxScanDurationMs = 15 * 60 * 1000) {
    if (!isSuperAdmin(chatId)) {
        console.log(`[OTP] Skipped attendance monitor for non-superadmin: ${chatId}`);
        return;
    }
    if (!isSessionAlive(session)) {
        await sendTelegram(`⚠️ Session is not active or browser closed. Please run !login or retry in a few moments.`, chatId);
        return;
    }
    let page;
    try {
        page = await session.context.newPage();
    } catch (err) {
        console.error('[AttendanceOTP] Failed to open new page:', err.message);
        await sendTelegram(`⚠️ Could not open attendance page: ${err.message}`, chatId);
        return;
    }
    const phaseLabel = phase === 'start' ? 'IN OTP (Class Start)' : 'OUT OTP (Class End)';
    const emoji = phase === 'start' ? '📥' : '📤';

    try {
        await sendTelegram(
            `⏰ *Attendance Scanner Active*\n\n` +
            `📚 Class: *${targetKeyword || 'Current Class'}*\n` +
            `🎯 Phase: *${phaseLabel}*\n` +
            `⏱️ Refresh interval: *Every 5 seconds*\n\n` +
            `Locating class and opening attendance process page...`,
            chatId
        );

        // 1. Go to people_schedule
        await page.goto('https://learner.saveetha.in/academics/people_schedule/', { waitUntil: 'domcontentloaded', timeout: 60000 });
        if (page.url().includes('/login')) {
            await doLogin(page, session.config.user, session.config.pass);
            await page.goto('https://learner.saveetha.in/academics/people_schedule/', { waitUntil: 'domcontentloaded', timeout: 60000 });
        }
        await page.waitForTimeout(2500);

        // 2. Find attendance target for targetKeyword (or current active class/event)
        const attendanceTarget = await findAttendanceTarget(page, targetKeyword);

        if (!attendanceTarget) {
            await sendTelegram(`⚠️ No class or event card found on schedule for *${targetKeyword || 'today'}*.`, chatId);
            return;
        }

        // Open View Attendance or View Event
        const opened = await openAttendanceOrEventPage(page, attendanceTarget);
        if (!opened) {
            const errPic = path.join(__dirname, `_att_err_${Date.now()}.png`);
            try {
                await page.screenshot({ path: errPic });
                await sendTelegramPhoto(errPic, `⚠️ Found *${attendanceTarget.name}*, but could not click or open View Attendance / View Event.\nPlease see screenshot above.`, chatId);
                fs.unlinkSync(errPic);
            } catch (_) {
                await sendTelegram(`⚠️ Found *${attendanceTarget.name}*, but could not click or open View Attendance / View Event.`, chatId);
            }
            return;
        }

        // 3. Inspect attendance status immediately
        const initialStatus = await getPageAttendanceStatus(page);
        const targetType = phase === 'start' ? 'in' : 'out';
        const isPhaseDone = targetType === 'in' ? initialStatus.inApproved : initialStatus.outApproved;

        // If ALREADY DONE, say so immediately!
        if (isPhaseDone) {
            if (initialStatus.inApproved && initialStatus.outApproved) {
                await sendTelegram(
                    `✅ *It is already done!*\n\n` +
                    `Both *IN* and *OUT* attendance have already been approved for *${attendanceTarget.name}*! 🎓🎉\n\n` +
                    `No OTP entry needed.`,
                    chatId
                );
            } else {
                await sendTelegram(
                    `✅ *It is already done!*\n\n` +
                    `Your *${phase === 'start' ? 'IN' : 'OUT'} OTP* attendance has already been approved for *${attendanceTarget.name}*! 🎉\n\n` +
                    (phase === 'start' ? `ℹ️ *OUT OTP Status:* ${initialStatus.outText}` : `ℹ️ *IN OTP Status:* ${initialStatus.inText}`),
                    chatId
                );
            }
            return;
        }

        // 4. Poll for OTP box if not already open (with 5-second auto-reload)
        const isPhaseOpen = targetType === 'in' ? initialStatus.inOpen : initialStatus.outOpen;
        let otpResult = { open: isPhaseOpen, alreadyMarked: false };

        if (!isPhaseOpen) {
            otpResult = await waitForOtpWindow(page, maxScanDurationMs, phase);
        }

        if (otpResult.alreadyMarked) {
            await sendTelegram(
                `✅ *It is already done!*\n\n` +
                `*${phaseLabel}* has already been approved for *${attendanceTarget.name}*! 🎉\n\n` +
                `No OTP entry needed.`,
                chatId
            );
            return;
        }

        if (!otpResult.open) {
            await sendTelegram(`ℹ️ Attendance scan window ended for *${attendanceTarget.name}*. No OTP opened.`, chatId);
            return;
        }

        // 5. Box is OPEN!
        let userOtp = prefilledOtp;

        if (!userOtp) {
            const beforePic = path.join(__dirname, `_otp_open_${Date.now()}.png`);
            try {
                await page.screenshot({ path: beforePic });
                await sendTelegramPhoto(beforePic, `🚨 *${phase === 'start' ? 'IN' : 'OUT'} OTP Box is OPEN!*`, chatId);
            } catch (_) { }
            try { fs.unlinkSync(beforePic); } catch (_) { }

            await sendTelegram(
                `🔔 *OTP Window is Open!*\n\n` +
                `${emoji} *${phase === 'start' ? 'Entry (IN)' : 'Exit (OUT)'} OTP* for:\n*${attendanceTarget.name}*\n\n` +
                `👉 Reply directly to this bot with the *6-digit OTP* now:`,
                chatId
            );

            userOtp = await new Promise(resolve => {
                const timeout = setTimeout(() => {
                    if (pendingOtpRequests.has(chatId)) {
                        pendingOtpRequests.delete(chatId);
                    }
                    resolve(null);
                }, 5 * 60 * 1000);

                pendingOtpRequests.set(chatId, (code) => {
                    clearTimeout(timeout);
                    resolve(code.trim());
                });
            });

            if (!userOtp) {
                await sendTelegram(`⏰ Timed out waiting for OTP (5 minutes). Session closed for *${attendanceTarget.name}*.`, chatId);
                return;
            }
        } else {
            console.log(`[OTP] Using prefilled OTP: ${userOtp}`);
        }

        await enterAndVerifyOtp(page, userOtp, phase, attendanceTarget.name, chatId);

    } catch (e) {
        console.error('[AttendanceOTP] Error:', e);
        await sendTelegram(`⚠️ Attendance monitor error: ${e.message}`, chatId);
    } finally {
        if (page && !page.isClosed()) {
            await page.close().catch(() => { });
        }
    }
}

// ─── Find Target Class/Event from Schedule ────────────────────────────────────

async function clickInnerAttendanceIfPresent(page) {
    try {
        await page.evaluate(() => {
            const innerBtns = Array.from(document.querySelectorAll('a, button, [role="button"], input[type="button"], .nav-link, .tab'));
            const attBtn = innerBtns.find(b => {
                const t = (b.innerText || b.value || '').trim().toLowerCase();
                return (
                    t === 'attendance' ||
                    t === 'view attendance' ||
                    t === 'mark attendance' ||
                    t === 'event attendance' ||
                    t === 'enter otp' ||
                    t === 'otp attendance' ||
                    t === 'otp'
                );
            });
            if (attBtn && attBtn.offsetParent !== null) {
                attBtn.click();
            }
        });
        await page.waitForTimeout(1500);
    } catch (_) { }
}

async function openAttendanceOrEventPage(page, target) {
    if (!target) return false;
    const initialUrl = page.url();
    console.log(`[Attendance] Entering attendance/event for "${target.name}" (isEvent=${target.isEvent}, btn="${target.btnText}", href="${target.href}")...`);

    // Strategy 1: Click the tagged button from the schedule card
    const taggedBtn = await page.$('[data-saveetha-view-target="true"]');
    if (taggedBtn) {
        console.log(`[Attendance] Clicking tagged button ("${target.btnText || 'VIEW'}")...`);
        try {
            await Promise.all([
                page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => null),
                taggedBtn.click()
            ]);
        } catch (clickErr) {
            console.log(`[Attendance] Standard click failed, using evaluate click: ${clickErr.message}`);
            await page.evaluate(() => {
                const el = document.querySelector('[data-saveetha-view-target="true"]');
                if (el) el.click();
            }).catch(() => { });
        }
        await page.waitForTimeout(2500);

        if (page.url() !== initialUrl && !page.url().includes('people_schedule')) {
            console.log(`[Attendance] Successfully navigated via click to: ${page.url()}`);
            await clickInnerAttendanceIfPresent(page);
            return true;
        }
    }

    // Strategy 2: Direct href navigation if available
    if (target.href && !target.href.includes('#') && !target.href.includes('people_schedule')) {
        console.log(`[Attendance] Navigating directly to URL: ${target.href}`);
        await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForTimeout(2000);
        await clickInnerAttendanceIfPresent(page);
        return true;
    }

    // Strategy 3: Find View Attendance / View Event button near the target card text
    const clickedBySearch = await page.evaluate((targetName) => {
        const codeMatch = (targetName || '').match(/\b\d{2}[A-Za-z]{2,5}\d{3,4}\b/);
        const courseCode = codeMatch ? codeMatch[0].toLowerCase() : '';
        const words = (targetName || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 3);

        const allClickables = Array.from(document.querySelectorAll('a, button, [role="button"], input[type="button"]'));
        for (const btn of allClickables) {
            const btnText = (btn.innerText || btn.textContent || btn.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
            const isViewBtn = btnText === 'view attendance' || btnText === 'view event' || btnText.includes('view attendance') || btnText.includes('view event') || btnText === 'view';
            if (!isViewBtn) continue;
            const container = btn.closest('tr, li, .card, [class*="card"], div');
            if (container) {
                const cText = (container.innerText || '').toLowerCase();
                const matches = (courseCode && cText.includes(courseCode)) ||
                    words.some(w => cText.includes(w));
                if (matches) {
                    btn.click();
                    return true;
                }
            }
        }
        const first = allClickables.find(b => {
            const t = (b.innerText || b.textContent || b.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
            return t === 'view attendance' || t === 'view event' || t.includes('view attendance') || t.includes('view event');
        });
        if (first) {
            first.click();
            return true;
        }
        return false;
    }, target.name);

    if (clickedBySearch) {
        await page.waitForTimeout(2500);
        await clickInnerAttendanceIfPresent(page);
        if (page.url() !== initialUrl && !page.url().includes('people_schedule')) return true;
    }

    // Check if an inline modal or attendance drawer appeared without changing URL
    const hasModalOrInputs = await page.evaluate(() => {
        const inps = Array.from(document.querySelectorAll('input:not([type="hidden"])'));
        const modal = document.querySelector('.modal.show, .modal-open, .drawer, [role="dialog"]');
        return !!modal || inps.some(i => (i.placeholder || '').toLowerCase().includes('otp') || (i.name || '').toLowerCase().includes('otp'));
    });

    return hasModalOrInputs;
}

// ─── Find Target Class from Schedule ──────────────────────────────────────────

async function findAttendanceTarget(page, kw) {
    const nowIST = getNowIST();
    const currentIstMins = nowIST.getHours() * 60 + nowIST.getMinutes();

    return await page.evaluate(({ targetKw, nowMins }) => {
        // Clear any previous view target tags
        document.querySelectorAll('[data-saveetha-view-target]').forEach(el => el.removeAttribute('data-saveetha-view-target'));

        function parseTimeRange(text) {
            const m = text.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?\s*[-–—]\s*(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
            if (!m) return { startMin: null, endMin: null, startStr: '', endStr: '' };
            let sh = parseInt(m[1], 10);
            let startAmpm = m[3] ? m[3].toUpperCase() : null;
            let eh = parseInt(m[4], 10);
            let endAmpm = m[6] ? m[6].toUpperCase() : null;

            if (!startAmpm && endAmpm) {
                if (endAmpm === 'AM') startAmpm = 'AM';
                else if (endAmpm === 'PM') startAmpm = (sh === 12 || (sh >= 8 && sh < 12)) ? 'AM' : 'PM';
            }
            if (startAmpm === 'PM' && sh < 12) sh += 12;
            if (startAmpm === 'AM' && sh === 12) sh = 0;
            const startMin = sh * 60 + parseInt(m[2], 10);

            if (endAmpm === 'PM' && eh < 12) eh += 12;
            if (endAmpm === 'AM' && eh === 12) eh = 0;
            const endMin = eh * 60 + parseInt(m[5], 10);

            return { startMin, endMin, startStr: `${m[1]}:${m[2]} ${startAmpm || ''}`.trim(), endStr: `${m[4]}:${m[5]} ${endAmpm || ''}`.trim() };
        }

        // 1. Locate all schedule/timetable cards
        const allEls = Array.from(document.querySelectorAll('div, li, section, article, tr'));
        const cardEls = allEls.filter(el => {
            const txt = el.innerText || '';
            if (txt.length < 15 || txt.length > 2500) return false;
            const hasVenue = /VENUE\s*:/i.test(txt);
            const hasSlot = /SLOT\s*:/i.test(txt);
            const hasEvent = /EVENT\s*[-–—]|TYPE\s*:\s*LEARNING|PURPOSE\s*:/i.test(txt);
            const hasTime = /(\d{1,2})[\.:](\d{2})\s*(AM|PM)?/i.test(txt);
            return (hasVenue || hasSlot || hasEvent) && hasTime;
        }).sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);

        const selectedCards = [];
        for (const el of cardEls) {
            if (!selectedCards.some(prev => el.contains(prev))) {
                selectedCards.push(el);
            }
        }

        // Expand any inner child cards to their full outer card container that holds the VIEW button
        const expandedCards = selectedCards.map(el => {
            let curr = el;
            for (let i = 0; i < 4; i++) {
                if (!curr.parentElement || curr.parentElement.tagName === 'BODY') break;
                const btns = Array.from(curr.querySelectorAll('a, button, [role="button"], input[type="button"]'));
                const hasView = btns.some(b => {
                    const t = (b.innerText || b.textContent || b.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
                    const h = (b.getAttribute('href') || '').toLowerCase();
                    return t.includes('view') || t.includes('attendance') || t.includes('event') || h.includes('attendance');
                });
                if (hasView) return curr;
                curr = curr.parentElement;
            }
            return el;
        });

        // Fallback: If no card found by structured filter, find containers of View buttons
        if (expandedCards.length === 0) {
            const viewBtns = Array.from(document.querySelectorAll('a, button, [role="button"], input[type="button"]')).filter(b => {
                const t = (b.innerText || b.textContent || b.value || '').trim().toLowerCase();
                const h = (b.getAttribute('href') || '').toLowerCase();
                return t.includes('view') || t.includes('attendance') || t.includes('event') || h.includes('attendance');
            });
            for (const b of viewBtns) {
                let card = b.closest('tr, li, .card, div');
                if (card && !expandedCards.includes(card)) expandedCards.push(card);
            }
        }

        // 2. Parse card information and locate button inside each
        const candidateItems = [];
        expandedCards.forEach((card, idx) => {
            const cardText = (card.innerText || '').trim();
            const timeInfo = parseTimeRange(cardText);

            let lines = cardText.split('\n').map(l => l.trim()).filter(Boolean);
            let name = '';
            for (const line of lines) {
                if (
                    !line.match(/^\d{1,2}:\d{2}/) &&
                    !/^SLOT\s*:/i.test(line) &&
                    !/^VENUE\s*:/i.test(line) &&
                    !/^TYPE\s*:/i.test(line) &&
                    !/^PURPOSE\s*:/i.test(line) &&
                    !/^ClassAttendance\s*:/i.test(line) &&
                    !/^CANCELLATION/i.test(line) &&
                    !/^VIEW/i.test(line) &&
                    !/^FEEDBACK/i.test(line) &&
                    !/^(MON|TUE|WED|THU|FRI|SAT|SUN)/i.test(line)
                ) {
                    name = line;
                    break;
                }
            }
            if (!name) name = lines[0] || `Class ${idx + 1}`;

            const isEvent = /EVENT\s*[-–—]|TYPE\s*:\s*LEARNING|PURPOSE\s*:/i.test(cardText);

            // Find button/link: "VIEW ATTENDANCE", "VIEW EVENT", "VIEW", or matching href
            const clickables = Array.from(card.querySelectorAll('a, button, [role="button"], input[type="button"], span.btn, div.btn, .btn'));
            let targetBtn = clickables.find(b => {
                const t = (b.innerText || b.textContent || b.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
                return t === 'view attendance' || t === 'view event' || t === 'view' || t === 'attendance' || t === 'event';
            });

            if (!targetBtn) {
                targetBtn = clickables.find(b => {
                    const t = (b.innerText || b.textContent || b.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
                    const h = (b.getAttribute('href') || '').toLowerCase();
                    return (t.includes('view') && (t.includes('attendance') || t.includes('event'))) ||
                        h.includes('attendance') || h.includes('academicevents');
                });
            }

            if (!targetBtn && clickables.length > 0) {
                targetBtn = clickables.find(b => {
                    const t = (b.innerText || b.textContent || b.value || '').trim().toLowerCase();
                    return t.includes('view') || t.includes('attend');
                }) || clickables[clickables.length - 1];
            }

            let href = null;
            let btnText = '';
            if (targetBtn) {
                btnText = (targetBtn.innerText || targetBtn.textContent || targetBtn.value || '').replace(/\s+/g, ' ').trim();
                const rawHref = targetBtn.getAttribute('href');
                if (rawHref && !rawHref.startsWith('#') && !rawHref.startsWith('javascript:')) {
                    href = rawHref.startsWith('http') ? rawHref : `https://learner.saveetha.in${rawHref}`;
                }
            }

            candidateItems.push({
                cardIdx: idx,
                name: name.substring(0, 120),
                isEvent,
                btnText,
                href,
                startMin: timeInfo.startMin,
                endMin: timeInfo.endMin,
                fullText: cardText,
                hasBtn: !!targetBtn
            });
        });

        if (candidateItems.length === 0) return null;

        // 3. Selection Strategy:
        let chosenItem = null;

        // Strategy A: Match by targetKw
        if (targetKw) {
            const kwLow = targetKw.toLowerCase().trim();
            chosenItem = candidateItems.find(it => it.fullText.toLowerCase().includes(kwLow) || it.name.toLowerCase().includes(kwLow));
            if (!chosenItem) {
                const words = kwLow.split(/[^a-z0-9]/).filter(w => w.length > 2);
                if (words.length > 0) {
                    chosenItem = candidateItems.find(it => {
                        const low = it.fullText.toLowerCase();
                        return words.every(w => low.includes(w));
                    }) || candidateItems.find(it => {
                        const low = it.fullText.toLowerCase();
                        return words.some(w => low.includes(w));
                    });
                }
            }
        }

        // Night time check: If between 8:30 PM (1230 mins) and 6:00 AM (360 mins)
        const isNightTime = (nowMins >= 20 * 60 + 30) || (nowMins <= 6 * 60);
        if (!chosenItem && isNightTime) {
            chosenItem = candidateItems.find(it => /hostel|hos\b|boyshostel|girlshostel/i.test(it.fullText));
        }

        // Strategy B: Match active class based on current IST time
        if (!chosenItem) {
            for (const item of candidateItems) {
                if (item.startMin !== null && item.endMin !== null) {
                    const s = item.startMin;
                    const e = item.endMin;
                    let isActive = false;
                    if (e < s) {
                        isActive = (nowMins >= s - 15) || (nowMins <= e + 15);
                    } else {
                        isActive = (nowMins >= s - 15) && (nowMins <= e + 15);
                    }
                    if (isActive) {
                        chosenItem = item;
                        break;
                    }
                }
            }
        }

        // Strategy C: Closest class by time
        if (!chosenItem) {
            let minDiff = Infinity;
            for (const item of candidateItems) {
                if (item.startMin !== null) {
                    const diff = Math.min(
                        Math.abs(nowMins - item.startMin),
                        1440 - Math.abs(nowMins - item.startMin)
                    );
                    if (diff < minDiff) {
                        minDiff = diff;
                        chosenItem = item;
                    }
                }
            }
        }

        if (!chosenItem) chosenItem = candidateItems[0];

        // 4. Tag the chosen button on the DOM for Playwright
        const chosenCard = expandedCards[chosenItem.cardIdx] || selectedCards[chosenItem.cardIdx];
        if (chosenCard) {
            const clickables = Array.from(chosenCard.querySelectorAll('a, button, [role="button"], input[type="button"], span.btn, div.btn, .btn'));
            let targetBtn = clickables.find(b => {
                const t = (b.innerText || b.textContent || b.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
                return t === 'view attendance' || t === 'view event' || t === 'view' || t === 'attendance' || t === 'event';
            });
            if (!targetBtn) {
                targetBtn = clickables.find(b => {
                    const t = (b.innerText || b.textContent || b.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
                    const h = (b.getAttribute('href') || '').toLowerCase();
                    return (t.includes('view') && (t.includes('attendance') || t.includes('event'))) ||
                        h.includes('attendance') || h.includes('academicevents');
                }) || clickables[clickables.length - 1];
            }
            if (targetBtn) {
                targetBtn.setAttribute('data-saveetha-view-target', 'true');
            }
        }

        return chosenItem;
    }, { targetKw: kw, nowMins: currentIstMins });
}

async function getPageAttendanceStatus(page) {
    return await page.evaluate(() => {
        function isVisible(el) {
            if (!el) return false;
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
        }

        function inspectPhase(type) {
            const isTargetIn = type === 'in';
            const headerLabel = isTargetIn ? 'IN OTP' : 'OUT OTP';
            const otherLabel = isTargetIn ? 'OUT OTP' : 'IN OTP';

            // 1. Text-range slicing across document.body.innerText
            const bodyText = (document.body ? document.body.innerText : '') || '';
            const inRegex = /\bIN\s+OTP\b/i;
            const outRegex = /\bOUT\s+OTP\b/i;
            const feedbackRegex = /\bClass\s+Feedback\b|\bFeedback\b/i;

            const inMatch = inRegex.exec(bodyText);
            const outMatch = outRegex.exec(bodyText);
            const feedbackMatch = feedbackRegex.exec(bodyText);

            const inPos = inMatch ? inMatch.index : -1;
            const outPos = outMatch ? outMatch.index : -1;
            const feedbackPos = feedbackMatch ? feedbackMatch.index : -1;

            let sliceText = '';
            if (isTargetIn) {
                if (inPos !== -1) {
                    const endPos = (outPos > inPos) ? outPos : (feedbackPos > inPos ? feedbackPos : inPos + 1500);
                    sliceText = bodyText.substring(inPos, endPos);
                }
            } else {
                if (outPos !== -1) {
                    const endPos = (feedbackPos > outPos) ? feedbackPos : outPos + 1500;
                    sliceText = bodyText.substring(outPos, endPos);
                }
            }

            // 2. DOM-based container isolation: walk up until parent contains the other phase
            const allEls = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6, b, strong, span, div, p, label'));
            const headerEl = allEls.find(el => {
                const t = (el.innerText || '').trim().toUpperCase();
                return t === headerLabel || t.startsWith(headerLabel + '\n');
            });

            let containerEl = null;
            if (headerEl) {
                let curr = headerEl;
                while (curr && curr.parentElement && curr.parentElement !== document.body && curr.parentElement !== document.documentElement) {
                    const pText = (curr.parentElement.innerText || '').toUpperCase();
                    if (pText.includes(otherLabel)) {
                        containerEl = curr;
                        break;
                    }
                    curr = curr.parentElement;
                    containerEl = curr;
                }
            }

            const containerText = (containerEl ? containerEl.innerText : '');
            let combinedText = (containerText + '\n' + sliceText).toLowerCase();
            const bodyTextLow = bodyText.toLowerCase();

            if (!containerEl && inPos === -1 && outPos === -1) {
                combinedText = bodyTextLow;
            }

            const isApprovedPageWide =
                bodyTextLow.includes('your in attendance has been approved') ||
                bodyTextLow.includes('your out attendance has been approved') ||
                bodyTextLow.includes('attendance has been approved') ||
                bodyTextLow.includes('attendance approved') ||
                bodyTextLow.includes('approved for this session') ||
                bodyTextLow.includes('attendance marked') ||
                bodyTextLow.includes('attendance recorded') ||
                bodyTextLow.includes('already attended') ||
                bodyTextLow.includes('status: approved') ||
                bodyTextLow.includes('status : approved') ||
                bodyTextLow.includes('status: present') ||
                bodyTextLow.includes('status : present') ||
                /classattendance\s*:\s*present/i.test(bodyText);

            // 3. Is it approved?
            let isApproved =
                combinedText.includes('your in attendance has been approved') ||
                combinedText.includes('your out attendance has been approved') ||
                combinedText.includes('approved for this session') ||
                combinedText.includes('attendance has been approved') ||
                (isTargetIn && (
                    combinedText.includes('in attendance has been approved') ||
                    combinedText.includes('in otp approved') ||
                    combinedText.includes('in otp submitted') ||
                    combinedText.includes('in approved')
                )) ||
                (!isTargetIn && (
                    combinedText.includes('out attendance has been approved') ||
                    combinedText.includes('out otp approved') ||
                    combinedText.includes('out otp submitted') ||
                    combinedText.includes('out approved')
                ));

            if (!isApproved && (!containerEl && inPos === -1 && outPos === -1)) {
                isApproved = isApprovedPageWide;
            }

            // 4. Is it open with an active input?
            let activeInput = null;
            if (containerEl) {
                const inps = Array.from(containerEl.querySelectorAll('input:not([type="hidden"])'));
                activeInput = inps.find(i => isVisible(i) && !i.disabled && !i.readOnly && i.id !== 'feedbackRating' && i.name !== 'comments') || null;
            }

            if (!activeInput) {
                const form = document.querySelector(`form[data-otp-type="${type}" i], form[data-otp-form][data-otp-type="${type}" i]`);
                if (form) {
                    const inps = Array.from(form.querySelectorAll('input:not([type="hidden"])'));
                    activeInput = inps.find(i => isVisible(i) && !i.disabled && !i.readOnly) || null;
                }
            }

            if (!activeInput) {
                const allInputs = Array.from(document.querySelectorAll('input:not([type="hidden"])'));
                for (const inp of allInputs) {
                    if (!isVisible(inp) || inp.disabled || inp.readOnly) continue;
                    if (inp.id === 'feedbackRating' || inp.name === 'comments' || (inp.placeholder || '').toLowerCase().includes('search')) continue;
                    const ph = (inp.placeholder || '').toLowerCase();
                    const nm = (inp.name || inp.id || '').toLowerCase();
                    if (isTargetIn) {
                        if (ph.includes('in otp') || nm.includes('in_otp') || nm.includes('inotp') || (ph.includes('otp') && !ph.includes('out') && !nm.includes('out'))) {
                            activeInput = inp;
                            break;
                        }
                    } else {
                        if (ph.includes('out otp') || nm.includes('out_otp') || nm.includes('outotp')) {
                            activeInput = inp;
                            break;
                        }
                    }
                }
            }

            // 5. Fallback: single visible candidate input on page
            if (!activeInput) {
                const candidateInputs = Array.from(document.querySelectorAll('input:not([type="hidden"])')).filter(inp => {
                    if (!isVisible(inp) || inp.disabled || inp.readOnly) return false;
                    if (inp.id === 'feedbackRating' || inp.name === 'comments') return false;
                    const card = inp.closest('form, div');
                    const cText = (card ? card.innerText : '').toLowerCase();
                    if (cText.includes('class feedback') || cText.includes('overall rating')) return false;
                    return true;
                });
                if (candidateInputs.length === 1) {
                    activeInput = candidateInputs[0];
                } else if (candidateInputs.length > 1) {
                    activeInput = candidateInputs.find(inp => {
                        const ph = (inp.placeholder || '').toLowerCase();
                        const nm = (inp.name || inp.id || '').toLowerCase();
                        return ph.includes('otp') || nm.includes('otp') || ph.includes('code') || nm.includes('code');
                    }) || null;
                }
            }

            const isOpen = !isApproved && !!activeInput;

            // 6. Status text
            let statusText = isTargetIn ? '⏳ Waiting for faculty to generate' : '⏳ Waiting for faculty to generate OUT OTP';
            if (isApproved) {
                const approvedMatch = combinedText.match(/approved on ([^\n\.]+)/i);
                statusText = approvedMatch ? `✅ Already done (Approved on ${approvedMatch[1].trim()})` : '✅ Already done (Approved for this session)';
            } else if (isOpen) {
                statusText = '🚨 OPEN NOW for entry!';
            } else if (combinedText.includes('will be enabled after') || combinedText.includes('after your in otp')) {
                statusText = '⏳ Will be enabled after IN OTP entry';
            } else if (combinedText.includes('will be available once') || combinedText.includes('once your faculty generates it')) {
                statusText = isTargetIn ? '⏳ Waiting for faculty to generate IN OTP' : '⏳ Waiting for faculty to generate OUT OTP';
            }

            return { approved: isApproved, open: isOpen, text: statusText };
        }

        const inPhase = inspectPhase('in');
        const outPhase = inspectPhase('out');

        return {
            inApproved: inPhase.approved,
            inOpen: inPhase.open,
            inText: inPhase.text,
            outApproved: outPhase.approved,
            outOpen: outPhase.open,
            outText: outPhase.text
        };
    });
}

async function checkAttendanceStatus(session, targetKeyword, chatId = CHAT_ID) {
    if (!isSuperAdmin(chatId)) {
        await sendTelegram(`⛔ The OTP attendance feature is restricted to Super Admin only.`, chatId);
        return;
    }
    if (!isSessionAlive(session)) {
        await sendTelegram(`⚠️ Session is not active or browser closed. Please run !login or retry in a few moments.`, chatId);
        return;
    }
    let page;
    try {
        page = await session.context.newPage();
    } catch (err) {
        console.error('[AttendanceStatus] Failed to open new page:', err.message);
        await sendTelegram(`⚠️ Could not open status checker: ${err.message}`, chatId);
        return;
    }
    try {
        await page.goto('https://learner.saveetha.in/academics/people_schedule/', { waitUntil: 'domcontentloaded', timeout: 60000 });
        if (page.url().includes('/login')) {
            await doLogin(page, session.config.user, session.config.pass);
            await page.goto('https://learner.saveetha.in/academics/people_schedule/', { waitUntil: 'domcontentloaded', timeout: 60000 });
        }
        await page.waitForTimeout(2500);

        const target = await findAttendanceTarget(page, targetKeyword);
        if (!target) {
            await sendTelegram(`⚠️ No class or event card found on schedule for *${targetKeyword || 'today'}*.`, chatId);
            return;
        }

        const opened = await openAttendanceOrEventPage(page, target);
        if (!opened) {
            const errPic = path.join(__dirname, `_status_err_${Date.now()}.png`);
            try {
                await page.screenshot({ path: errPic });
                await sendTelegramPhoto(errPic, `⚠️ Found *${target.name}*, but could not click or open View Attendance / View Event.\nPlease see screenshot above.`, chatId);
                fs.unlinkSync(errPic);
            } catch (_) {
                await sendTelegram(`⚠️ Found *${target.name}*, but could not click or open View Attendance / View Event.`, chatId);
            }
            return;
        }

        const status = await getPageAttendanceStatus(page);

        const screenshotPath = path.join(__dirname, `_status_${Date.now()}.png`);
        try {
            await page.screenshot({ path: screenshotPath });
            let msg = `📋 *Attendance Status*\n\n` +
                `📚 *Class:* *${target.name}*\n\n` +
                `• *IN OTP:* ${status.inText}\n` +
                `• *OUT OTP:* ${status.outText}\n`;

            if (status.inApproved && status.outApproved) {
                msg += `\n🎉 *It is already done!* Both IN and OUT attendance are complete for this session.`;
                await sendTelegramPhoto(screenshotPath, msg, chatId);
                return;
            } else if (status.inApproved && !status.outOpen) {
                msg += `\n✅ *It is already done!* IN attendance has already been approved for this session.`;
            }

            const isOpen = status.inOpen || status.outOpen;
            if (isOpen) {
                const activePhase = status.inOpen ? 'start' : 'end';
                const activeLabel = status.inOpen ? 'IN OTP' : 'OUT OTP';
                msg += `\n🚨 *${activeLabel} Box is OPEN NOW!*`;
                msg += `\n\n👉 *Reply directly with your 6-digit OTP now to submit!*`;
                await sendTelegramPhoto(screenshotPath, msg, chatId);

                // Wait for user to reply with 6-digit OTP via Telegram!
                const userOtp = await new Promise(resolve => {
                    const timeout = setTimeout(() => {
                        if (pendingOtpRequests.has(chatId)) {
                            pendingOtpRequests.delete(chatId);
                        }
                        resolve(null);
                    }, 5 * 60 * 1000);

                    pendingOtpRequests.set(chatId, (code) => {
                        clearTimeout(timeout);
                        resolve(code.trim());
                    });
                });

                if (!userOtp) {
                    await sendTelegram(`⏰ Timed out waiting for OTP. Session closed for *${target.name}*.`, chatId);
                    return;
                }

                await enterAndVerifyOtp(page, userOtp, activePhase, target.name, chatId);
                return;
            } else {
                await sendTelegramPhoto(screenshotPath, msg, chatId);
            }
        } catch (err) {
            await sendTelegram(
                `📋 *Attendance Status — ${target.name}*\n\n` +
                `• *IN OTP:* ${status.inText}\n` +
                `• *OUT OTP:* ${status.outText}`,
                chatId
            );
        } finally {
            try { fs.unlinkSync(screenshotPath); } catch (_) { }
        }
    } catch (e) {
        console.error('[AttendanceStatus] Error:', e);
        await sendTelegram(`⚠️ Error checking attendance status: ${e.message}`, chatId);
    } finally {
        if (page && !page.isClosed()) {
            await page.close().catch(() => { });
        }
    }
}

// Backward-compatibility alias
async function startAttendanceMonitor(context, config, targetKeyword, startTimeStr, endTimeStr, chatId) {
    const session = USER_SESSIONS.get(chatId) || { context, config };
    return handleAttendanceOtp(session, targetKeyword, 'start', chatId);
}

// ─── Login & Password Management ─────────────────────────────────────────────

async function changeSaveethaPassword(user, oldPass, newPass) {
    console.log(`[PasswordChange] Starting automated password change on Saveetha portal for ${user}...`);
    const activeBrowser = await ensureBrowser();
    const page = await activeBrowser.newPage();
    try {
        await page.goto('https://learner.saveetha.in/', { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForSelector('#id_username', { timeout: 15000 });
        await page.fill('#id_username, input[name="username"]', String(user));
        await page.fill('input[type="password"]', String(oldPass));
        await page.click('button[type="submit"], input[type="submit"]');
        await page.waitForTimeout(4000);

        if (!page.url().includes('/change-password')) {
            if (page.url().includes('learner.saveetha.in')) {
                return { success: true, message: 'Password change was not requested; login succeeded directly.' };
            }
            const errOnPage = await page.evaluate(() => {
                const el = document.querySelector('.alert-danger, .errorlist, .invalid-feedback, #error-message');
                return el ? el.innerText.trim() : '';
            });
            throw new Error(`Did not reach change password page. ${errOnPage || `Current URL: ${page.url()}`}`);
        }

        // Fill old password, new password, confirm new password
        await page.fill('#id_old_password, input[name="old_password"]', String(oldPass));
        await page.fill('#id_new_password1, input[name="new_password1"]', String(newPass));
        await page.fill('#id_new_password2, input[name="new_password2"]', String(newPass));

        const updateBtn = page.locator('button:has-text("Update password"), button[type="submit"], input[type="submit"]').first();
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null),
            updateBtn.click({ force: true })
        ]);

        await page.waitForTimeout(3000);

        // Check if error appeared
        const errorMsg = await page.evaluate(() => {
            const el = document.querySelector('.alert-danger, .errorlist, .invalid-feedback, #error-message');
            return el ? el.innerText.trim() : '';
        });

        if (errorMsg) {
            throw new Error(`Saveetha rejected new password: ${errorMsg}`);
        }

        console.log('[PasswordChange] Successfully changed password on Saveetha portal! URL:', page.url());
        return { success: true };
    } finally {
        if (page && !page.isClosed()) {
            await page.close().catch(() => { });
        }
    }
}

async function extractStudentProfileFromPage(page) {
    try {
        return await page.evaluate(() => {
            // Strategy 1: Look at elements in the sidebar containing "Logged in as"
            const allEls = Array.from(document.querySelectorAll('div, aside, nav, footer, p, span, li, a'));
            const headerEl = allEls.find(e => {
                const t = (e.innerText || '').trim();
                return /Logged\s+in\s+as\s*:/i.test(t) && t.length < 250;
            });

            if (headerEl) {
                const parent = headerEl.closest('div, aside, nav, footer, section') || headerEl.parentElement;
                if (parent) {
                    const lines = parent.innerText.split('\n').map(l => l.trim()).filter(Boolean);
                    const idx = lines.findIndex(l => /Logged\s+in\s+as\s*:/i.test(l));
                    if (idx !== -1 && lines[idx + 2]) {
                        const roll = lines[idx + 1];
                        const name = lines[idx + 2];
                        if (name && name.length >= 2 && !/^Ref\d/i.test(name) && !/^\d+$/.test(name)) {
                            return { roll, name };
                        }
                    }
                }
            }

            // Strategy 2: Global body innerText regex
            const bodyTxt = document.body ? document.body.innerText : '';
            const m = bodyTxt.match(/Logged\s+in\s+as\s*:\s*[\r\n]+([A-Za-z0-9_-]+)[\r\n]+([A-Za-z. ]+?)(?=[\r\n]+Ref|[\r\n]+NOVEMBER|[\r\n]*$)/i);
            if (m && m[2] && !/^Ref/i.test(m[2])) {
                return { roll: m[1].trim(), name: m[2].trim() };
            }

            return null;
        });
    } catch (_) {
        return null;
    }
}

/**
 * Detects if the current page has hit a Saveetha 503 Service Unavailable / Gateway error.
 */
async function is503(page) {
    if (!page) return false;
    try {
        const title = (await page.title().catch(() => '')) || '';
        if (/50[234]|service (temporarily )?unavailable|gateway time|bad gateway/i.test(title)) return true;
        const bodySnippet = await page.evaluate(() => {
            const b = document.body;
            if (!b) return '';
            return (b.innerText || '').slice(0, 1000);
        }).catch(() => '');
        if (/503\s+Service\s+(Temporarily\s+)?Unavailable|502\s+Bad\s+Gateway|504\s+Gateway\s+Time-out|nginx\s*\/?\s*[\d\.]*/i.test(bodySnippet)) {
            return true;
        }
    } catch (_) { }
    return false;
}

/**
 * 503 Auto-Recovery: When any Saveetha page throws 503 Service Unavailable,
 * directly redirecting to the timetable page (/academics/people_schedule/) bypasses
 * the heavy dashboard database locks and immediately succeeds.
 */
async function recover503ViaTimetable(page, contextLabel = '') {
    try {
        if (await is503(page)) {
            console.warn(`[503-Recovery] ⚠️ 503 Service Unavailable detected on ${contextLabel || page.url()}! Directly redirecting to Timetable page...`);
            await page.waitForTimeout(1000);
            await page.goto('https://learner.saveetha.in/academics/people_schedule/', {
                waitUntil: 'domcontentloaded',
                timeout: 60000
            }).catch(() => null);
            await page.waitForTimeout(2000);
            return true;
        }
    } catch (e) {
        console.warn(`[503-Recovery] Failed recovery navigation: ${e.message}`);
    }
    return false;
}

// Dual login queue: interactive/priority commands NEVER wait behind background startup logins!
let activePriorityLogins = 0;
let activeBgLogins = 0;
const priorityLoginQueue = [];
const bgLoginQueue = [];

async function acquireLoginSlot(isPriority = true) {
    if (isPriority) {
        if (activePriorityLogins < 3) {
            activePriorityLogins++;
            return;
        }
        await new Promise(resolve => priorityLoginQueue.push(resolve));
        activePriorityLogins++;
    } else {
        if (activeBgLogins < 2) {
            activeBgLogins++;
            return;
        }
        await new Promise(resolve => bgLoginQueue.push(resolve));
        activeBgLogins++;
    }
}

function releaseLoginSlot(isPriority = true) {
    if (isPriority) {
        activePriorityLogins = Math.max(0, activePriorityLogins - 1);
        if (priorityLoginQueue.length > 0) {
            const next = priorityLoginQueue.shift();
            setTimeout(next, 400);
        }
    } else {
        activeBgLogins = Math.max(0, activeBgLogins - 1);
        if (bgLoginQueue.length > 0) {
            const next = bgLoginQueue.shift();
            setTimeout(next, 1200);
        }
    }
}

async function doLogin(page, user, pass, options = {}) {
    const isPriority = options.priority !== false;
    await acquireLoginSlot(isPriority);
    try {
        console.log(`[Bot] Logging in as ${user}${isPriority ? ' [priority]' : ' [bg]'}...`);

        const entryUrls = [
            'https://learner.saveetha.in/academics/people_schedule/',
            'https://learner.saveetha.in/academicevents/event-booking/',
            'https://learner.saveetha.in/sso/login/',
            'https://learner.saveetha.in/'
        ];

        let attempts = 0;
        const maxAttempts = isPriority ? 6 : 4;

        while (attempts < maxAttempts) {
            attempts++;
            try {
                if (attempts > 1 || !page.url().includes('accounts.saveetha.in')) {
                    const targetEntry = entryUrls[(attempts - 1) % entryUrls.length];
                    await page.goto(targetEntry, { waitUntil: 'domcontentloaded', timeout: 60000 });
                }

                // Fail fast if 503/502/504 so we don't hammer the server twice in one attempt or waste 12s on selectors
                if (await is503(page)) {
                    const title = await page.title().catch(() => '503 Service Temporarily Unavailable');
                    if (attempts < maxAttempts) {
                        const backoffMs = Math.min(3000 + attempts * 2000, 15000) + Math.floor(Math.random() * 1500);
                        console.warn(`[Login] 503 detected (${title}) for ${user} (attempt ${attempts}/${maxAttempts}). Waiting ${(backoffMs / 1000).toFixed(1)}s before retry...`);
                        await new Promise(r => setTimeout(r, backoffMs));
                        continue;
                    }
                    throw new Error(`Saveetha portal returned 503 (${title}) after ${maxAttempts} login attempts. URL: ${page.url()}`);
                }

                // Check if already logged in on learner.saveetha.in (not on /sso/login or accounts.saveetha.in)
                const curUrl = page.url();
                if (curUrl.includes('learner.saveetha.in') && !curUrl.includes('/sso/login') && !curUrl.includes('accounts.saveetha.in')) {
                    const hasScheduleOrNav = await page.locator('a[href*="logout"], .navbar, #sidebar, table').first().count().catch(() => 0);
                    if (hasScheduleOrNav > 0) {
                        console.log(`[Bot] Already logged in for ${user} at ${curUrl}`);
                        return;
                    }
                }

                // Try combined selector for the username field (fast single wait instead of 8x8s sequential waits)
                const userSelectors = [
                    '#id_username',
                    'input[name="username"]',
                    'input[name="uid"]',
                    '#username',
                    'input[type="text"]',
                    'input[placeholder*="user" i]',
                    'input[placeholder*="id" i]',
                    'input[placeholder*="roll" i]'
                ];

                let userInput = null;
                try {
                    await page.waitForSelector(userSelectors.join(', '), { timeout: 12000, state: 'visible' });
                    for (const sel of userSelectors) {
                        const loc = page.locator(sel).first();
                        if (await loc.isVisible().catch(() => false)) {
                            userInput = loc;
                            break;
                        }
                    }
                } catch (_) { }

                if (!userInput) {
                    const title = await page.title().catch(() => 'unknown');
                    if ((await is503(page) || /50[234]|temporarily unavailable|gateway time/i.test(title)) && attempts < maxAttempts) {
                        console.warn(`[Login] Portal busy (${title}). Retrying login attempt ${attempts + 1}...`);
                        await page.waitForTimeout(4000);
                        continue;
                    }
                    throw new Error(`Could not find username input on login page. URL: ${page.url()}, Title: ${title}`);
                }

                // Fill using React-compatible method
                await userInput.fill(String(user));

                const passInput = page.locator('input[type="password"]').first();
                await passInput.fill(String(pass));

                // Click login button
                const loginSelectors = [
                    'button[type="submit"]',
                    'input[type="submit"]',
                    'button:has-text("Login")',
                    'button:has-text("Sign in")',
                    'button:has-text("Log in")'
                ];

                let clicked = false;
                for (const sel of loginSelectors) {
                    try {
                        const btn = page.locator(sel).first();
                        if (await btn.count() > 0) {
                            await btn.click({ force: true });
                            clicked = true;
                            break;
                        }
                    } catch (_) { }
                }
                if (!clicked) await page.keyboard.press('Enter');

                await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);

                // Wait for SSO redirects to complete
                try {
                    await page.waitForURL(url => !url.href.includes('accounts.saveetha.in'), { timeout: 15000 });
                } catch (e) {
                    // ignore timeout, we'll validate the URL next
                }
                await page.waitForTimeout(1000);

                // 503 recovery right after login redirect
                if (await is503(page)) {
                    console.warn(`[Login] ⚠️ 503 Service Unavailable encountered post-login! Directly redirecting to timetable page...`);
                    await page.goto('https://learner.saveetha.in/academics/people_schedule/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => null);
                    await page.waitForTimeout(2000);
                }

                let finalUrl = page.url();

                if (finalUrl.includes('/change-password')) {
                    console.warn(`[Login] 🔐 ${user}: Password reset required on Saveetha portal`);
                    const err = new Error(`Account ${user} must change password on Saveetha portal (Saveetha enforced a mandatory password reset on accounts.saveetha.in). Use !changepass <new_pass> or change it on https://accounts.saveetha.in and use !setpass <new_pass>.`);
                    err.code = 'PASSWORD_CHANGE_REQUIRED';
                    throw err;
                }

                if (finalUrl.includes('accounts.saveetha.in')) {
                    // Check if there is an explicit error message on the page
                    let errorMsg = await page.evaluate(() => {
                        const el = document.querySelector('.alert-danger, .errorlist, .invalid-feedback, #error-message, .error, p.help-block-error');
                        return el ? el.innerText.trim() : '';
                    });

                    if (!errorMsg) {
                        // No error banner found! Server was just slow completing SSO token redirect.
                        console.log(`[Login] Still on accounts.saveetha.in but no error banner found. Waiting 4s for SSO redirect or navigating directly to portal...`);
                        await page.waitForTimeout(2000);
                        await page.waitForURL(url => !url.href.includes('accounts.saveetha.in'), { timeout: 8000 }).catch(() => null);
                        finalUrl = page.url();

                        // If still stuck on accounts.saveetha.in, navigate directly to timetable to check if session was authenticated
                        if (finalUrl.includes('accounts.saveetha.in')) {
                            console.log(`[Login] Attempting direct navigation to timetable to verify if session cookie was established...`);
                            await page.goto('https://learner.saveetha.in/academics/people_schedule/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
                            await page.waitForTimeout(2000);
                            finalUrl = page.url();
                        }
                    }

                    // If still on accounts.saveetha.in after recovery attempt, re-check for genuine error banner
                    if (finalUrl.includes('accounts.saveetha.in')) {
                        errorMsg = await page.evaluate(() => {
                            const el = document.querySelector('.alert-danger, .errorlist, .invalid-feedback, #error-message, .error, p.help-block-error');
                            return el ? el.innerText.trim() : '';
                        });
                        if (errorMsg) {
                            console.warn(`[Login] ❌ ${user}: ${errorMsg}`);
                            const err = new Error(`Login failed for ${user}: ${errorMsg}`);
                            err.code = 'INVALID_CREDENTIALS';
                            throw err;
                        } else {
                            // Truly slow/stuck SSO gateway — let the retry loop attempt again without falsely marking credentials invalid
                            throw new Error(`Login timed out waiting for Saveetha SSO redirect on ${finalUrl}`);
                        }
                    }
                }

                console.log(`[Bot] ✅ ${user} logged in successfully.`);

                // Extract & remember real name from bottom left of the portal
                try {
                    const profile = await extractStudentProfileFromPage(page);
                    if (profile && profile.name) {
                        console.log(`[Bot] 👤 Identified user from portal: ${profile.name} (${profile.roll || user})`);
                        if (page._userConfig) {
                            page._userConfig.name = profile.name;
                        }
                        let changed = false;
                        for (const [cid, acc] of Object.entries(ACCOUNTS)) {
                            if (acc && String(acc.user) === String(user)) {
                                if (acc.name !== profile.name) {
                                    acc.name = profile.name;
                                    changed = true;
                                }
                            }
                        }
                        if (changed) syncAccountsToGist().catch(() => { });
                    }
                } catch (_) { }

                return; // Login succeeded
            } catch (err) {
                const isClosedErr = page.isClosed() || /target page, context or browser has been closed/i.test(err.message || '');
                if (isClosedErr || err.code === 'PASSWORD_CHANGE_REQUIRED' || err.code === 'INVALID_CREDENTIALS' || attempts >= maxAttempts) throw err;
                console.warn(`[Login] Error on attempt ${attempts}: ${err.message}. Retrying in 3s...`);
                await new Promise(r => setTimeout(r, 3000));
            }
        }
    } finally {
        releaseLoginSlot(isPriority);
    }
}

// ─── Timetable Scraper ───────────────────────────────────────────────────────

// ─── Target Date / Weekday Parser & Calendar Navigation ───────────────────────

function parseTargetDate(inputStr) {
    const nowIST = getNowIST();
    if (!inputStr || !inputStr.trim()) {
        return buildDateInfo(nowIST, true, 'Today');
    }

    const clean = inputStr.trim().toLowerCase();

    // 1. Relative keywords
    if (clean === 'today') {
        return buildDateInfo(nowIST, true, 'Today');
    }
    if (clean === 'tomorrow' || clean === 'tmrw' || clean === 'tommorow') {
        const d = new Date(nowIST);
        d.setDate(d.getDate() + 1);
        return buildDateInfo(d, false, 'Tomorrow');
    }
    if (clean === 'yesterday') {
        const d = new Date(nowIST);
        d.setDate(d.getDate() - 1);
        return buildDateInfo(d, false, 'Yesterday');
    }

    // 2. Weekdays
    const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const shortWeekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

    const isNext = clean.startsWith('next ') || clean.includes(' next');
    const isThis = clean.startsWith('this ') || clean.includes(' this');
    const isLast = clean.startsWith('last ') || clean.startsWith('prev ');

    const stripped = clean.replace(/^(next|this|last|prev)\s+/i, '').trim();

    let targetDayIndex = -1;
    for (let i = 0; i < 7; i++) {
        if (stripped === weekdays[i] || stripped === shortWeekdays[i]) {
            targetDayIndex = i;
            break;
        }
    }

    if (targetDayIndex !== -1) {
        const currentDayIndex = nowIST.getDay();
        let diff = targetDayIndex - currentDayIndex;

        if (isNext) {
            diff = diff <= 0 ? diff + 7 : diff + 7;
        } else if (isLast) {
            diff = diff >= 0 ? diff - 7 : diff;
        } else if (isThis) {
            diff = targetDayIndex - currentDayIndex;
        } else {
            if (diff < 0) {
                if ((currentDayIndex === 6 || currentDayIndex === 0) && targetDayIndex >= 1 && targetDayIndex <= 5) {
                    diff += 7;
                } else if (diff < -2) {
                    diff += 7;
                }
            }
        }

        const d = new Date(nowIST);
        d.setDate(d.getDate() + diff);
        const label = diff === 0 ? 'Today' : (diff === 1 ? 'Tomorrow' : (diff === -1 ? 'Yesterday' : ''));
        return buildDateInfo(d, diff === 0, label);
    }

    // 3. DD/MM/YYYY or DD-MM-YYYY or DD/MM or DD-MM
    const dmyMatch = clean.match(/^(\d{1,2})[\/\-\.](\d{1,2})(?:[\/\-\.](\d{4}|\d{2}))?$/);
    if (dmyMatch) {
        let day = parseInt(dmyMatch[1], 10);
        let month = parseInt(dmyMatch[2], 10) - 1;
        let year = dmyMatch[3] ? parseInt(dmyMatch[3], 10) : nowIST.getFullYear();
        if (year < 100) year += 2000;
        const d = new Date(year, month, day, 12, 0, 0);
        return buildDateInfo(d, isSameDay(d, nowIST));
    }

    // 4. YYYY-MM-DD
    const ymdMatch = clean.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
    if (ymdMatch) {
        let year = parseInt(ymdMatch[1], 10);
        let month = parseInt(ymdMatch[2], 10) - 1;
        let day = parseInt(ymdMatch[3], 10);
        const d = new Date(year, month, day, 12, 0, 0);
        return buildDateInfo(d, isSameDay(d, nowIST));
    }

    // 5. Month names: "2 nov", "nov 2", "2nd november", "november 2"
    const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const mNameMatch = clean.match(/(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})(?:\s+(\d{4}))?/) ||
        clean.match(/([a-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s+(\d{4}))?/);
    if (mNameMatch) {
        let dayStr = mNameMatch[1].match(/^\d+$/) ? mNameMatch[1] : mNameMatch[2];
        let monthStr = mNameMatch[1].match(/^\d+$/) ? mNameMatch[2] : mNameMatch[1];
        let yearStr = mNameMatch[3];

        let mIdx = monthNames.findIndex(m => monthStr.startsWith(m));
        if (mIdx !== -1) {
            let day = parseInt(dayStr, 10);
            let year = yearStr ? parseInt(yearStr, 10) : nowIST.getFullYear();
            const d = new Date(year, mIdx, day, 12, 0, 0);
            return buildDateInfo(d, isSameDay(d, nowIST));
        }
    }

    // 6. Just a day number: "14", "2"
    if (/^\d{1,2}$/.test(clean)) {
        const day = parseInt(clean, 10);
        if (day >= 1 && day <= 31) {
            const d = new Date(nowIST.getFullYear(), nowIST.getMonth(), day, 12, 0, 0);
            return buildDateInfo(d, isSameDay(d, nowIST));
        }
    }

    return null;
}

function isSameDay(d1, d2) {
    return d1.getFullYear() === d2.getFullYear() &&
        d1.getMonth() === d2.getMonth() &&
        d1.getDate() === d2.getDate();
}

function buildDateInfo(d, isToday = false, extraLabel = '') {
    const daysShort = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
    const daysFull = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const monthsShort = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    const monthsFull = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

    const dayNumber = d.getDate();
    const dayNameShort = daysShort[d.getDay()];
    const dayNameFull = daysFull[d.getDay()];
    const monthNameShort = monthsShort[d.getMonth()];
    const monthNameFull = monthsFull[d.getMonth()];
    const year = d.getFullYear();

    const displayDate = `${dayNameFull}, ${dayNumber} ${monthNameFull} ${year}`;

    return {
        date: d,
        dayNumber,
        dayNameShort,
        dayNameFull,
        monthNameShort,
        monthNameFull,
        year,
        isToday,
        extraLabel,
        displayDate
    };
}

async function selectDateOnSchedulePage(page, targetDateInfo) {
    if (!targetDateInfo || targetDateInfo.isToday) return true;

    const { dayNumber, dayNameShort, monthNameShort, year } = targetDateInfo;
    console.log(`[Schedule] Selecting target date: ${dayNumber} ${dayNameShort} (${monthNameShort} ${year})...`);

    // Step 1: Check and match month header if needed
    for (let monthAttempt = 0; monthAttempt < 12; monthAttempt++) {
        const headerText = await page.evaluate(() => {
            const all = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6, div, span, b, strong'));
            const header = all.find(el => {
                const t = (el.innerText || '').trim().toUpperCase();
                return /(JANUARY|FEBRUARY|MARCH|APRIL|MAY|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER)\s+\d{4}/.test(t);
            });
            return header ? header.innerText.trim().toUpperCase() : '';
        });

        if (headerText) {
            const mMatch = headerText.match(/(JANUARY|FEBRUARY|MARCH|APRIL|MAY|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER)\s+(\d{4})/);
            if (mMatch) {
                const curMonthStr = mMatch[1];
                const curYear = parseInt(mMatch[2], 10);
                const monthNames = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'];
                const curMonthIdx = monthNames.indexOf(curMonthStr);
                const targetMonthIdx = targetDateInfo.date.getMonth();
                const targetYear = targetDateInfo.date.getFullYear();

                const totalCurMonths = curYear * 12 + curMonthIdx;
                const totalTargetMonths = targetYear * 12 + targetMonthIdx;
                const monthDiff = totalTargetMonths - totalCurMonths;

                if (monthDiff !== 0) {
                    await page.evaluate((dir) => {
                        const all = Array.from(document.querySelectorAll('button, a, div, span, i'));
                        const monthHeader = all.find(el => /(JANUARY|FEBRUARY|MARCH|APRIL|MAY|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER)\s+\d{4}/.test((el.innerText || '').trim().toUpperCase()));
                        if (!monthHeader) return false;
                        const container = monthHeader.closest('div, header, section') || monthHeader.parentElement;
                        if (!container) return false;
                        const chevrons = Array.from(container.querySelectorAll('button, a, span, i')).filter(el => {
                            const t = (el.innerText || '').trim();
                            const c = (el.className || '').toLowerCase();
                            return t === '<' || t === '>' || t === '‹' || t === '›' || /chevron|angle|prev|next/i.test(c);
                        });
                        if (dir === 'next' && chevrons.length > 0) {
                            chevrons[chevrons.length - 1].click();
                            return true;
                        } else if (dir === 'prev' && chevrons.length > 0) {
                            chevrons[0].click();
                            return true;
                        }
                        return false;
                    }, monthDiff > 0 ? 'next' : 'prev');
                    await page.waitForTimeout(1500);
                    continue;
                }
            }
        }
        break;
    }

    // Step 2: In the current month, find the day cell in the strip or scroll carousel
    for (let attempt = 0; attempt < 8; attempt++) {
        const clickResult = await page.evaluate(({ dNum, dName }) => {
            function isVisible(el) {
                if (!el) return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
            }

            const all = Array.from(document.querySelectorAll('div, a, button, li, span'));
            const candidates = all.filter(el => {
                if (!isVisible(el)) return false;
                const txt = (el.innerText || '').trim().toUpperCase();
                if (txt.length > 35) return false;
                const tokens = txt.split(/[\s\n\r]+/).filter(Boolean);
                const hasNum = tokens.includes(String(dNum));
                const hasName = tokens.some(t => t.startsWith(dName) || t === dName);
                return hasNum && hasName;
            });

            if (candidates.length > 0) {
                candidates.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
                const target = candidates[0];
                target.click();
                return { clicked: true, text: target.innerText.replace(/\n/g, ' ') };
            }
            return { clicked: false };
        }, { dNum: dayNumber, dName: dayNameShort });

        if (clickResult && clickResult.clicked) {
            console.log(`[Schedule] Clicked date cell: "${clickResult.text}"`);
            await page.waitForTimeout(2500);
            return true;
        }

        // Scroll carousel if day cell is not in currently visible 7 days
        const scrolled = await page.evaluate(({ dNum }) => {
            const all = Array.from(document.querySelectorAll('div, a, button, li, span'));
            const stripNums = [];
            all.forEach(el => {
                const txt = (el.innerText || '').trim().toUpperCase();
                if (txt.length < 30 && /(MON|TUE|WED|THU|FRI|SAT|SUN)/i.test(txt)) {
                    const m = txt.match(/\b\d{1,2}\b/);
                    if (m) stripNums.push(parseInt(m[0], 10));
                }
            });

            const rightChevrons = all.filter(el => {
                const t = (el.innerText || '').trim();
                const c = (el.className || '').toLowerCase();
                return (t === '>' || t === '›' || /chevron-right|angle-right|next/i.test(c)) && el.offsetParent !== null;
            });
            const leftChevrons = all.filter(el => {
                const t = (el.innerText || '').trim();
                const c = (el.className || '').toLowerCase();
                return (t === '<' || t === '‹' || /chevron-left|angle-left|prev/i.test(c)) && el.offsetParent !== null;
            });

            let goRight = true;
            if (stripNums.length > 0) {
                const min = Math.min(...stripNums);
                if (dNum < min) goRight = false;
            }

            if (goRight && rightChevrons.length > 0) {
                rightChevrons[rightChevrons.length - 1].click();
                return { ok: true, dir: 'right' };
            } else if (!goRight && leftChevrons.length > 0) {
                leftChevrons[leftChevrons.length - 1].click();
                return { ok: true, dir: 'left' };
            }
            return { ok: false };
        }, { dNum: dayNumber });

        if (scrolled && scrolled.ok) {
            console.log(`[Schedule] Scrolled carousel ${scrolled.dir}...`);
            await page.waitForTimeout(1500);
        } else {
            break;
        }
    }

    return false;
}

/**
 * Scrapes schedule from people_schedule page for today or a specific target date.
 * Returns an array of { slot, venue, timeStr, hour, minute } sorted by time.
 * If wantScreenshot=true, returns { slots, screenshotPath }.
 */
async function fetchTimetable(context, config, targetDateInfo = null, wantScreenshot = false) {
    let page;
    try {
        page = await context.newPage();
    } catch (err) {
        console.error(`[Timetable] Failed to open new tab: ${err.message}`);
        return wantScreenshot ? { slots: [], screenshotPath: null } : [];
    }
    try {
        console.log(`[Timetable] Fetching schedule for ${config.name}${targetDateInfo ? ` (${targetDateInfo.displayDate})` : ''}...`);
        await page.goto('https://learner.saveetha.in/academics/people_schedule/', {
            waitUntil: 'domcontentloaded',
            timeout: 60000
        });

        for (let r503 = 0; r503 < 3 && await is503(page); r503++) {
            console.warn(`[Timetable] 503 on people_schedule for ${config.name} (retry ${r503 + 1}/3)...`);
            await new Promise(r => setTimeout(r, 2500));
            await page.goto('https://learner.saveetha.in/academics/people_schedule/', {
                waitUntil: 'domcontentloaded',
                timeout: 60000
            }).catch(() => null);
        }

        // If redirected to login, re-login
        if (page.url().includes('/login')) {
            console.log(`[Timetable] Session expired for ${config.name} — re-logging in...`);
            await doLogin(page, config.user, config.pass);
            await page.goto('https://learner.saveetha.in/academics/people_schedule/', {
                waitUntil: 'domcontentloaded',
                timeout: 60000
            });
        }

        // Wait for table/schedule content
        await page.waitForTimeout(3000);

        // If target date is specified and not today, select it on the calendar strip
        if (targetDateInfo && !targetDateInfo.isToday) {
            await selectDateOnSchedulePage(page, targetDateInfo);
        }

        const slots = await page.evaluate((targetDayParam) => {
            const results = [];
            const today = new Date();
            const todayStr = targetDayParam ? targetDayParam.dayNameFull.toLowerCase() : today.toLocaleDateString('en-IN', { weekday: 'long' }).toLowerCase();
            const todayDate = targetDayParam ? targetDayParam.dateStr : today.toISOString().split('T')[0];
            const todayDayNum = targetDayParam ? targetDayParam.dayNumber : today.getDate();

            function parseTime(timeText) {
                if (!timeText) return null;
                const m = timeText.match(/(\d{1,2})[\.:](\d{2})\s*(AM|PM|am|pm)?/i);
                if (!m) return null;
                let h = parseInt(m[1], 10);
                const min = parseInt(m[2], 10);
                const period = (m[3] || '').toLowerCase();
                if (period === 'pm' && h < 12) h += 12;
                if (period === 'am' && h === 12) h = 0;

                let durationMinutes = null;
                const rangeMatch = timeText.match(/(\d{1,2})[\.:](\d{2})\s*(AM|PM|am|pm)?\s*[-–—to]+\s*(\d{1,2})[\.:](\d{2})\s*(AM|PM|am|pm)?/i);
                if (rangeMatch) {
                    let eh = parseInt(rangeMatch[4], 10);
                    const emin = parseInt(rangeMatch[5], 10);
                    let ePeriod = (rangeMatch[6] || period).toLowerCase();
                    if (ePeriod === 'pm' && eh < 12) eh += 12;
                    if (ePeriod === 'am' && eh === 12) eh = 0;
                    let startMins = h * 60 + min;
                    let endMins = eh * 60 + emin;
                    if (endMins < startMins) endMins += 1440;
                    durationMinutes = endMins - startMins;
                }

                return { hour: h, minute: min, timeStr: timeText.trim(), durationMinutes };
            }

            // ── Strategy 0: Saveetha people_schedule labeled-card format (PRIMARY) ──
            const allEls = Array.from(document.querySelectorAll('div, li, section, article, tr'));
            const cardEls = allEls
                .filter(el => {
                    const txt = el.innerText || '';
                    if (txt.length < 15 || txt.length > 1000) return false;
                    const hasVenue = /VENUE\s*:/i.test(txt);
                    const hasSlot = /SLOT\s*:/i.test(txt);
                    const hasEvent = /EVENT\s*[-–—]|TYPE\s*:\s*LEARNING|PURPOSE\s*:/i.test(txt);
                    const hasTime = /(\d{1,2})[\.:](\d{2})\s*(AM|PM)?/i.test(txt);
                    return hasVenue && (hasSlot || hasEvent || hasTime);
                })
                .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);

            const selectedCards = [];
            for (const el of cardEls) {
                if (!selectedCards.some(prev => el.contains(prev))) {
                    selectedCards.push(el);
                }
            }

            for (const card of selectedCards) {
                let lines = (card.innerText || '').split('\n').map(l => l.trim()).filter(Boolean);

                if (lines.length > 0 && (/^SLOT\s*:/i.test(lines[0]) || /^VENUE\s*:/i.test(lines[0]) || /^Lesson\s*:/i.test(lines[0]) || /^TYPE\s*:/i.test(lines[0]) || /^PURPOSE\s*:/i.test(lines[0]))) {
                    let curr = card;
                    for (let i = 0; i < 3; i++) {
                        if (!curr.parentElement) break;
                        curr = curr.parentElement;
                        const parentLines = (curr.innerText || '').split('\n').map(l => l.trim()).filter(Boolean);
                        if (parentLines.length > 0 && parentLines[0] !== lines[0]) {
                            const pLine = parentLines[0];
                            if (pLine.length > 3 &&
                                !/^(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)/i.test(pLine) &&
                                !/^\d{1,2}\s*(MON|TUE|WED|THU|FRI|SAT|SUN)/i.test(pLine) &&
                                !/^(MON|TUE|WED|THU|FRI|SAT|SUN)/i.test(pLine)) {
                                lines.unshift(pLine);
                                break;
                            }
                        }
                    }
                }

                let venue = '', slotCode = '', timeInfo = null, subject = '', purpose = '', attendanceStatus = '';
                let isEvent = false;

                if (/EVENT\s*[-–—]|TYPE\s*:\s*LEARNING|PURPOSE\s*:/i.test(card.innerText || '')) {
                    isEvent = true;
                }

                for (const line of lines) {
                    if (/^VENUE\s*:/i.test(line)) {
                        venue = line.replace(/^VENUE\s*:\s*/i, '').trim();
                    } else if (/^SLOT\s*:/i.test(line)) {
                        slotCode = line.replace(/^SLOT\s*:\s*/i, '').trim();
                    } else if (/^PURPOSE\s*:/i.test(line)) {
                        purpose = line.replace(/^PURPOSE\s*:\s*/i, '').trim();
                    } else if (/ClassAttendance\s*:\s*/i.test(line)) {
                        const attM = line.match(/ClassAttendance\s*:\s*(Present|Absent|OD|On-Duty|Pending|Not Marked|[A-Za-z]+?)(?=\s*Reward|\s*Points|[A-Z][a-z]+:|\s*$)/i);
                        if (attM) attendanceStatus = attM[1];
                    } else if (/(\d{1,2})[\.:](\d{2})\s*(AM|PM|am|pm)?/i.test(line) && !timeInfo) {
                        timeInfo = parseTime(line);
                    } else if (line.length > 3 &&
                        !/^(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)/i.test(line) &&
                        !/^\d{1,2}\s*(MON|TUE|WED|THU|FRI|SAT|SUN)/i.test(line) &&
                        !/^(MON|TUE|WED|THU|FRI|SAT|SUN)/i.test(line) &&
                        !/^TYPE\s*:/i.test(line) &&
                        !/^PURPOSE\s*:/i.test(line) &&
                        !/^CANCELLATION\s*/i.test(line) &&
                        !/Cancellation Closed/i.test(line) &&
                        !/Feedback pending/i.test(line) &&
                        !/ClassAttendance/i.test(line) &&
                        !/Reward Points/i.test(line) &&
                        !/VIEW\s*ATTENDANCE/i.test(line) &&
                        !/VIEW\s*EVENT/i.test(line)) {
                        if (!subject) subject = line;
                    }
                }

                if (isEvent && !slotCode) {
                    slotCode = 'EVENT';
                }

                let displaySubject = subject || (isEvent ? 'Academic Event' : 'Class');
                if (isEvent && purpose && !displaySubject.toLowerCase().includes(purpose.toLowerCase())) {
                    displaySubject = `${displaySubject} (${purpose})`;
                }

                if (timeInfo && (displaySubject || venue)) {
                    results.push({
                        slot: displaySubject,
                        venue: venue || 'N/A',
                        slotCode: slotCode || '',
                        isEvent,
                        purpose,
                        attendanceStatus,
                        ...timeInfo,
                        hasToday: true
                    });
                }
            }

            // ── Strategy 1: Table rows (fallback) ─────────────────────────────────
            const tables = document.querySelectorAll('table');
            for (const table of tables) {
                const rows = table.querySelectorAll('tr');

                let venueColIndex = -1;
                let slotColIndex = -1;
                let timeColIndex = -1;
                const headerRow = table.querySelector('tr:first-child');
                if (headerRow) {
                    const headers = Array.from(headerRow.querySelectorAll('th, td'))
                        .map(c => c.innerText.trim().toLowerCase());
                    headers.forEach((h, i) => {
                        if (/venue|location|room|place|hall/i.test(h)) venueColIndex = i;
                        if (/slot|subject|course|class|title|module/i.test(h)) slotColIndex = i;
                        if (/time|period|hour/i.test(h)) timeColIndex = i;
                    });
                }

                for (const row of rows) {
                    const cells = Array.from(row.querySelectorAll('td, th')).map(c => c.innerText.trim());
                    if (cells.length < 2) continue;
                    const rowText = cells.join(' ').toLowerCase();

                    if (row.querySelectorAll('th').length === cells.length) continue;

                    const hasTargetDate = rowText.includes(todayStr) || rowText.includes(todayDate) ||
                        rowText.includes(todayDayNum + '/');

                    let timeInfo = null;
                    let slot = '';
                    let venue = '';

                    if (venueColIndex >= 0 && venueColIndex < cells.length) {
                        venue = cells[venueColIndex];
                    }
                    if (slotColIndex >= 0 && slotColIndex < cells.length) {
                        slot = cells[slotColIndex];
                    }
                    if (timeColIndex >= 0 && timeColIndex < cells.length) {
                        timeInfo = parseTime(cells[timeColIndex]);
                    }

                    if (!timeInfo || !slot) {
                        for (let i = 0; i < cells.length; i++) {
                            const t = parseTime(cells[i]);
                            if (t && !timeInfo) { timeInfo = t; continue; }
                            if (!venue && /hall|room|lab|block|floor|dept|building|wing|annex|\bab\b|\bmb\b|\bit\b|\b[a-z]?\d{1,4}\b/i.test(cells[i]) && cells[i].length < 60) {
                                venue = cells[i];
                            } else if (!slot && cells[i].length > 3 && cells[i].length < 120 && i > 0) {
                                slot = cells[i];
                            }
                        }
                        if (!venue && cells.length >= 3) {
                            for (let i = cells.length - 1; i >= 0; i--) {
                                const c = cells[i];
                                if (c && c !== slot && !parseTime(c) && c.length < 80) {
                                    venue = c;
                                    break;
                                }
                            }
                        }
                    }

                    if (timeInfo && slot) {
                        results.push({ slot, venue: venue || 'N/A', ...timeInfo, hasToday: hasTargetDate });
                    }
                }
            }

            // Deduplicate by time+slot and sort
            const seen = new Set();
            const deduped = results.filter(r => {
                const key = `${r.hour}:${r.minute}-${r.slot}`;
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });

            return deduped.sort((a, b) => (a.hour * 60 + a.minute) - (b.hour * 60 + b.minute));
        }, targetDateInfo ? {
            dayNameFull: targetDateInfo.dayNameFull,
            dateStr: targetDateInfo.date.toISOString().split('T')[0],
            dayNumber: targetDateInfo.dayNumber
        } : null);

        console.log(`[Timetable] Found ${slots.length} slots for ${config.name}`);

        let screenshotPath = null;
        if (wantScreenshot) {
            screenshotPath = path.join(__dirname, `_tt_${Date.now()}.png`);
            try {
                await page.screenshot({ path: screenshotPath });
            } catch (e) {
                screenshotPath = null;
            }
            return { slots, screenshotPath };
        }

        return slots;
    } catch (err) {
        console.error(`[Timetable] Error fetching for ${config.name}:`, err.message);
        if (wantScreenshot) return { slots: [], screenshotPath: null };
        return [];
    } finally {
        if (page && !page.isClosed()) {
            await page.close().catch(() => { });
        }
    }
}

/**
 * Format timetable slots into a readable Telegram message.
 */
function formatTimetable(slots, name, targetDateInfo = null) {
    const dateStr = targetDateInfo ? targetDateInfo.displayDate : new Date().toLocaleDateString('en-IN', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
    });
    const extra = targetDateInfo && targetDateInfo.extraLabel ? ` (${targetDateInfo.extraLabel})` : '';

    if (!slots || slots.length === 0) {
        return `📅 *Timetable for ${name}*\n🗓️ *${dateStr}*${extra}\n\n✅ No classes scheduled for this day. Enjoy your day! 🎉`;
    }

    let msg = `📅 *Timetable for ${name}*\n🗓️ *${dateStr}*${extra}\n${'─'.repeat(30)}\n\n`;
    for (const s of slots) {
        const h = s.hour % 12 || 12;
        const period = s.hour < 12 ? 'AM' : 'PM';
        const minStr = String(s.minute).padStart(2, '0');
        const venueDisplay = (s.venue && s.venue !== 'N/A') ? s.venue : 'N/A (Check Portal)';
        const icon = s.isEvent ? '🎯' : (/hostel|hos\b/i.test(s.slot) ? '🏨' : '📚');
        msg += `🕐 *${h}:${minStr} ${period}*\n`;
        msg += `${icon} ${s.slot}\n`;
        msg += `📍 Venue: *${venueDisplay}*\n`;
        if (s.attendanceStatus) {
            msg += `📋 Attendance: *${s.attendanceStatus}*\n`;
        }
        msg += '\n';
    }
    msg += `_Have a productive day! 💪_`;
    return msg;
}

/**
 * Format the single immediate next upcoming or ongoing class/event for Telegram.
 */
function formatNextClass(slots, name) {
    const nowIST = getNowIST();
    const nowMins = nowIST.getHours() * 60 + nowIST.getMinutes();
    const currentTimeStr = nowIST.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });

    if (!slots || slots.length === 0) {
        return `📅 *Next Class / Event for ${name}*\n⏰ Current Time: *${currentTimeStr}*\n\n✅ No classes or events scheduled for today. Enjoy your day! 🎉`;
    }

    const sorted = [...slots].sort((a, b) => (a.hour * 60 + a.minute) - (b.hour * 60 + b.minute));

    let ongoingSlot = null;
    let nextSlot = null;

    for (const s of sorted) {
        const startMins = s.hour * 60 + s.minute;
        const duration = (s.durationMinutes && s.durationMinutes > 0) ? s.durationMinutes : 90;
        const endMins = startMins + duration;

        if (nowMins >= startMins && nowMins < endMins) {
            if (!ongoingSlot) ongoingSlot = s;
        } else if (startMins > nowMins) {
            if (!nextSlot) {
                nextSlot = s;
                break;
            }
        }
    }

    function formatCountdown(minutes) {
        if (minutes <= 0) return 'now';
        if (minutes === 1) return 'in 1 min';
        if (minutes < 60) return `in ${minutes} mins`;
        const hrs = Math.floor(minutes / 60);
        const mins = minutes % 60;
        return mins > 0 ? `in ${hrs}h ${mins}m` : `in ${hrs}h`;
    }

    function formatSlotItem(s, isOngoing) {
        const h = s.hour % 12 || 12;
        const period = s.hour < 12 ? 'AM' : 'PM';
        const minStr = String(s.minute).padStart(2, '0');
        const startFormatted = `${h}:${minStr} ${period}`;

        const startMins = s.hour * 60 + s.minute;
        const duration = (s.durationMinutes && s.durationMinutes > 0) ? s.durationMinutes : 90;
        const endMins = startMins + duration;
        const endH = Math.floor(endMins / 60) % 24;
        const endH12 = endH % 12 || 12;
        const endPeriod = endH < 12 ? 'AM' : 'PM';
        const endMinStr = String(endMins % 60).padStart(2, '0');
        const endFormatted = `${endH12}:${endMinStr} ${endPeriod}`;

        const venueDisplay = (s.venue && s.venue !== 'N/A') ? s.venue : 'N/A (Check Portal)';
        const icon = s.isEvent ? '🎯' : (/hostel|hos\b/i.test(s.slot) ? '🏨' : '📚');

        let block = `${icon} *${s.slot}*\n`;
        if (isOngoing) {
            const remaining = Math.max(0, endMins - nowMins);
            block += `⏰ *Time:* ${s.timeStr || `${startFormatted} - ${endFormatted}`} 🔴 *(Ends ${formatCountdown(remaining)})*\n`;
        } else {
            const untilStart = Math.max(0, startMins - nowMins);
            block += `⏰ *Time:* ${s.timeStr || `${startFormatted} - ${endFormatted}`} ⏳ *(Starts ${formatCountdown(untilStart)})*\n`;
        }
        block += `📍 *Venue:* \`${venueDisplay}\`\n`;
        if (s.slotCode && s.slotCode !== 'N/A') {
            block += `🏷️ *Slot Code:* \`${s.slotCode}\`\n`;
        }
        if (s.purpose) {
            block += `📝 *Purpose:* ${s.purpose}\n`;
        }
        if (s.attendanceStatus) {
            block += `📋 *Attendance:* *${s.attendanceStatus}*\n`;
        }
        return block;
    }

    let msg = `🎓 *Schedule Status for ${name}*\n⏰ Current IST: *${currentTimeStr}*\n${'─'.repeat(30)}\n\n`;

    if (ongoingSlot && nextSlot) {
        msg += `🔴 *CURRENTLY ONGOING:*\n`;
        msg += formatSlotItem(ongoingSlot, true);
        msg += `\n${'─'.repeat(25)}\n\n`;
        msg += `⏳ *NEXT UPCOMING ${nextSlot.isEvent ? 'EVENT' : 'CLASS'}:*\n`;
        msg += formatSlotItem(nextSlot, false);
    } else if (ongoingSlot && !nextSlot) {
        msg += `🔴 *CURRENTLY ONGOING (Last class of today):*\n`;
        msg += formatSlotItem(ongoingSlot, true);
        msg += `\n🎉 *No more classes or events after this for today!*`;
    } else if (nextSlot) {
        msg += `⏳ *NEXT UPCOMING ${nextSlot.isEvent ? 'EVENT' : 'CLASS'}:*\n`;
        msg += formatSlotItem(nextSlot, false);
    } else {
        msg += `🎉 *All Done For Today!*\n\nAll scheduled classes and events for today have concluded.\nEnjoy your rest! 🌟`;
    }

    return msg;
}

// ─── Workflow Requests Scraper ───────────────────────────────────────────────

/**
 * Scrapes workflow requests from the learner portal.
 */
async function fetchWorkflowRequests(context, config, keyword = '') {
    let page;
    try {
        page = await context.newPage();
    } catch (err) {
        console.error(`[Workflow] Failed to open new tab: ${err.message}`);
        return [];
    }
    try {
        console.log(`[Workflow] Fetching workflow requests for ${config.name}...`);
        await page.goto('https://learner.saveetha.in/academics/workflow-requests/', {
            waitUntil: 'domcontentloaded',
            timeout: 60000
        });

        if (page.url().includes('/login')) {
            console.log(`[Workflow] Session expired for ${config.name} — re-logging in...`);
            await doLogin(page, config.user, config.pass);
            await page.goto('https://learner.saveetha.in/academics/workflow-requests/', {
                waitUntil: 'domcontentloaded',
                timeout: 60000
            });
        }

        await page.waitForTimeout(3000);

        // Find all "Open" buttons for requests
        let requestLinks = await page.evaluate(() => {
            const links = Array.from(document.querySelectorAll('a.btn-outline-primary'));
            return links.filter(l => l.innerText.trim().toLowerCase() === 'open').map(l => {
                const card = l.closest('.card');
                let title = 'Unknown Request';
                let status = 'Unknown Status';
                if (card) {
                    const h5 = card.querySelector('h5');
                    if (h5) title = h5.innerText.trim();
                    const badge = card.querySelector('.badge');
                    if (badge) status = badge.innerText.trim();
                }
                return { href: l.href, title, status };
            });
        });

        if (keyword) {
            requestLinks = requestLinks.filter(r => r.title.toLowerCase().includes(keyword.toLowerCase()));
        }

        if (requestLinks.length === 0) {
            return `No open workflow requests found for *${config.name}*${keyword ? ` matching "${keyword}"` : ''}.`;
        }

        let msg = `📋 *Workflow Requests for ${config.name}*\n\n`;

        // Check all requests
        for (let i = 0; i < requestLinks.length; i++) {
            const req = requestLinks[i];
            msg += `🔹 *${req.title}* (${req.status})\n`;

            await page.goto(req.href, { waitUntil: 'domcontentloaded', timeout: 60000 });
            await page.waitForTimeout(2000);

            // Try to click "Approval Flow" tab
            const clicked = await page.evaluate(() => {
                const tabs = Array.from(document.querySelectorAll('a, button, [role="tab"], li, span'));
                for (const tab of tabs) {
                    if (tab.innerText?.trim().toLowerCase().includes('approval flow') || tab.innerText?.trim().toLowerCase().includes('approval')) {
                        tab.click();
                        return true;
                    }
                }
                return false;
            });

            if (clicked) {
                await page.waitForTimeout(2000); // wait for JS to load table
                // Scrape the table
                const approvalData = await page.evaluate(() => {
                    const rows = Array.from(document.querySelectorAll('table tbody tr'));
                    return rows.map(r => {
                        const cols = r.querySelectorAll('td');
                        if (cols.length >= 5) {
                            return {
                                role: cols[1].innerText.trim(),
                                approver: cols[2].innerText.trim(),
                                status: cols[4].innerText.trim()
                            };
                        }
                        return null;
                    }).filter(Boolean);
                });

                if (approvalData.length > 0) {
                    approvalData.forEach(level => {
                        const icon = level.status.toLowerCase().includes('approved') ? '✅' : (level.status.toLowerCase().includes('rejected') ? '❌' : '⏳');
                        msg += `  ↳ ${icon} ${level.role}: ${level.status} (${level.approver})\n`;
                    });
                } else {
                    msg += `  ↳ ⏳ Pending (No approval steps assigned yet)\n`;
                }
            } else {
                msg += `  ↳ ⚠️ Could not load Approval Flow.\n`;
            }
            msg += `\n`;
        }

        return msg.trim();
    } catch (e) {
        console.error('[Workflow] Error:', e);
        throw new Error('Failed to scrape workflow requests.');
    } finally {
        await page.close();
    }
}

// ─── Attendance Scraper ───────────────────────────────────────────────────────

/**
 * Scrapes attendance from studentsubjects page.
 */
async function fetchAttendance(context, config) {
    let page;
    try {
        page = await context.newPage();
    } catch (err) {
        console.error(`[Attendance] Failed to open new tab: ${err.message}`);
        return [];
    }
    try {
        console.log(`[Attendance] Fetching attendance for ${config.name}...`);
        await page.goto('https://learner.saveetha.in/academics/studentsubjects/', {
            waitUntil: 'domcontentloaded',
            timeout: 60000
        });

        // If redirected to login, re-login
        if (page.url().includes('/login')) {
            console.log(`[Attendance] Session expired for ${config.name} — re-logging in...`);
            await doLogin(page, config.user, config.pass);
            await page.goto('https://learner.saveetha.in/academics/studentsubjects/', {
                waitUntil: 'domcontentloaded',
                timeout: 60000
            });
        }

        // Wait for table/schedule content
        await page.waitForTimeout(3000);

        const attendanceData = await page.evaluate(() => {
            const results = [];

            // ── Strategy 1: Table rows ─────────────────────────────────
            const tables = document.querySelectorAll('table');
            for (const table of tables) {
                const rows = table.querySelectorAll('tr');
                if (rows.length < 2) continue;

                const headerRow = table.querySelector('tr:first-child');
                let subjectCol = -1, percentCol = -1, attendedCol = -1, totalCol = -1;

                if (headerRow) {
                    const headers = Array.from(headerRow.querySelectorAll('th, td')).map(c => c.innerText.trim().toLowerCase());
                    headers.forEach((h, i) => {
                        if (h.includes('subject') || h.includes('course') || h.includes('name')) subjectCol = i;
                        if (h.includes('%') || h.includes('percentage') || h.includes('percent')) percentCol = i;
                        if (h.includes('present') || h.includes('attended') || h.includes('attend')) attendedCol = i;
                        if (h.includes('total') || h.includes('conducted')) totalCol = i;
                    });
                }

                if (subjectCol === -1) subjectCol = 0; // fallback to first column

                for (let i = 1; i < rows.length; i++) {
                    const row = rows[i];
                    // Skip if it's just headers
                    if (row.querySelectorAll('th').length === row.querySelectorAll('th, td').length) continue;

                    const cells = Array.from(row.querySelectorAll('td, th')).map(c => c.innerText.trim());
                    if (cells.length < 2) continue;

                    let subject = cells[subjectCol] || '';
                    let percent = percentCol !== -1 ? cells[percentCol] : '';
                    let attended = attendedCol !== -1 ? cells[attendedCol] : '';
                    let total = totalCol !== -1 ? cells[totalCol] : '';

                    if (!percent) {
                        for (const cell of cells) {
                            if (cell.includes('%')) { percent = cell; break; }
                        }
                    }
                    if (!attended && !total) {
                        for (const cell of cells) {
                            const match = cell.match(/^(\d+)\s*\/\s*(\d+)$/);
                            if (match) { attended = match[1]; total = match[2]; break; }
                        }
                    }

                    if (subject) {
                        results.push({ subject, percent, attended, total });
                    }
                }
                if (results.length > 0) break; // Use the first table that yields results
            }

            // ── Strategy 2: Cards ──────────────────────────────────────
            if (results.length === 0) {
                const allElements = Array.from(document.querySelectorAll('div, section, article, li'));
                // Find all elements that contain typical card keywords
                const cardCandidates = allElements.filter(el => {
                    const txt = el.innerText || '';
                    return txt.includes('Overall Attendance') && (txt.includes('Slot:') || txt.includes('Academic Term:'));
                });

                // De-duplicate (keep only the smallest containers that still have all the info)
                cardCandidates.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
                const selectedCards = [];
                for (const el of cardCandidates) {
                    if (!selectedCards.some(prev => el.contains(prev)) && el.innerText.length < 1500) {
                        selectedCards.push(el);
                    }
                }

                for (const card of selectedCards) {
                    const lines = card.innerText.split('\n').map(l => l.trim()).filter(Boolean);
                    let subject = lines[0]; // The first line is usually the subject
                    let percent = '';
                    let attended = '';
                    let total = '';

                    for (let i = 0; i < lines.length; i++) {
                        const line = lines[i];
                        if (line.includes('Overall Attendance') && i + 1 < lines.length) {
                            let nextLine = lines[i + 1];
                            if (nextLine.includes('%') || nextLine.includes('N/A')) {
                                percent = nextLine;
                            }
                        } else if (line.includes('%') && !percent) {
                            percent = line;
                        }

                        // Match the "Present" stats (e.g. "18.00 / 24.00")
                        // It could be on the same line as "Present" or the line immediately after
                        const match = line.match(/([\d.]+)\s*\/\s*([\d.]+)/);
                        if (match && !attended) {
                            attended = parseFloat(match[1]).toString();
                            total = parseFloat(match[2]).toString();
                        }
                    }
                    if (subject && percent) {
                        // Look for total scheduled sessions in card if displayed
                        let totalSessions = '';
                        const totMatch = (card.innerText || '').match(/Total\s*(?:Sessions|Classes)?\s*:?\s*(\d+)/i);
                        if (totMatch) totalSessions = totMatch[1];

                        // Prevent duplicates (sometimes the DOM has hidden copies of cards)
                        if (!results.some(r => r.subject === subject)) {
                            results.push({ subject, percent, attended, total, totalSessions });
                        }
                    }
                }
            }
            return results;
        });

        return attendanceData;
    } catch (err) {
        console.error(`[Attendance] Error fetching for ${config.name}:`, err.message);
        throw err;
    } finally {
        if (page && !page.isClosed()) {
            await page.close().catch(() => { });
        }
    }
}

function formatAttendance(data, userName) {
    if (!data || data.length === 0) {
        return `⚠️ Could not find attendance records for ${userName}.`;
    }

    let msg = `📊 *Attendance for ${userName}*\n\n`;

    let totalAttended = 0;
    let totalConducted = 0;

    data.forEach(item => {
        // Only escape basic Markdown characters (*, _, `, [) since we use 'Markdown' parse_mode, not V2.
        let sub = item.subject.replace(/([_*`\[])/g, '\\$1');
        if (sub.length > 55) sub = sub.substring(0, 52) + '...';

        let percentNum = parseFloat(item.percent);
        let icon = '⚪';
        if (!isNaN(percentNum)) {
            if (percentNum >= 85) icon = '🟢';
            else if (percentNum >= 75) icon = '🟡';
            else icon = '🔴';
        }

        let percentText = item.percent ? item.percent.replace(/([_*`\[])/g, '\\$1') : 'N/A';
        let stats = '';

        // Only show (Attended/Total) if Total is not 0.
        if (item.attended && item.total && item.total !== '0') {
            stats = ` (${item.attended}/${item.total})`;
            totalAttended += parseFloat(item.attended);
            totalConducted += parseFloat(item.total);
        }

        msg += `${icon} *${sub}*\n   └ ${percentText}${stats}\n\n`;
    });

    if (totalConducted > 0) {
        let overallPercent = ((totalAttended / totalConducted) * 100).toFixed(2);
        msg += `\n🎯 *Overall Attendance: ${overallPercent}%* _(${totalAttended}/${totalConducted})_`;
    }

    return msg.trim();
}

// ─── Bunk Calculator ──────────────────────────────────────────────────────────

async function fetchBunkStatsForSubject(context, config, targetSubject, subjectSummary = null, odCount = 0) {
    let page;
    try {
        page = await context.newPage();
    } catch (err) {
        console.error(`[Bunk] Failed to open new tab: ${err.message}`);
        return null;
    }
    try {
        console.log(`[Bunk] Fetching bunk stats for: ${targetSubject}...`);
        await page.goto('https://learner.saveetha.in/academics/studentsubjects/', {
            waitUntil: 'domcontentloaded',
            timeout: 60000
        });

        if (page.url().includes('/login')) {
            await doLogin(page, config.user, config.pass);
            await page.goto('https://learner.saveetha.in/academics/studentsubjects/', {
                waitUntil: 'domcontentloaded',
                timeout: 60000
            });
        }
        await page.waitForTimeout(3000);

        // Find the button inside the card that contains the targetSubject
        const clickSuccess = await page.evaluate((subj) => {
            const buttons = Array.from(document.querySelectorAll('a, button, [role="button"]'))
                .filter(b => (b.innerText || '').includes('View Slot Details'));

            for (const btn of buttons) {
                // find closest card container
                let card = btn.closest('div[class*="card"], div[class*="MuiPaper"], div[class*="box"], section, article, li');
                if (!card && btn.parentElement && btn.parentElement.parentElement) {
                    card = btn.parentElement.parentElement.parentElement; // fallback 3 levels up
                }

                if (card && (card.innerText || '').includes(subj)) {
                    btn.click();
                    return true;
                }
            }

            // Extreme fallback: just click the first button if only 1 exists, otherwise fail
            if (buttons.length === 1) {
                buttons[0].click();
                return true;
            }
            return false;
        }, targetSubject);

        if (!clickSuccess) {
            console.warn(`[Bunk] Could not find 'View Slot Details' button for ${targetSubject}. Proceeding with card summary.`);
        } else {
            await page.waitForTimeout(3000); // Wait for modal/drawer to load
            await page.waitForSelector('text="Total Sessions"', { timeout: 8000 }).catch(() => { });
        }

        const pageText = await page.innerText('body');

        let presentHours = null, conductedHours = null;
        let totalSessions = null, upcomingSessions = null;
        let percent = 0;

        // 1. Overall Attendance %
        const attMatch = pageText.match(/Overall Attendance[\s\S]{0,50}?([\d.]+)%/i);
        if (attMatch) percent = parseFloat(attMatch[1]);

        // 2. Present / Attended hours vs Conducted hours
        const presentMatch = pageText.match(/Present[\s\S]{0,30}?([\d.]+)\s*\/\s*([\d.]+)/i) ||
            pageText.match(/(?:Attended|Present)[\s\S]{0,30}?([\d.]+)\s*(?:\/|out of)\s*([\d.]+)/i);
        if (presentMatch) {
            presentHours = parseFloat(presentMatch[1]);
            conductedHours = parseFloat(presentMatch[2]);
        }

        // 3. Total scheduled sessions for this course
        const totalMatch = pageText.match(/Total Sessions[\s\S]{0,30}?(?<!\d)(\d+)(?!\d)/i) ||
            pageText.match(/Total sessions scheduled:?\s*(\d+)/i) ||
            pageText.match(/Total Classes:?\s*(\d+)/i) ||
            pageText.match(/Total:?\s*(\d+)/i);
        if (totalMatch) {
            totalSessions = parseInt(totalMatch[1], 10);
        }

        // 4. Upcoming / Remaining sessions
        const upMatch = pageText.match(/Upcoming(?:\s*Sessions)?:?\s*(\d+)/i) ||
            pageText.match(/Remaining(?:\s*Sessions)?:?\s*(\d+)/i);
        if (upMatch) {
            upcomingSessions = parseInt(upMatch[1], 10);
        }

        // 5. Fallback from subjectSummary (scraped directly from the subject card on main page)
        if (subjectSummary) {
            if (presentHours === null && subjectSummary.attended !== undefined && subjectSummary.attended !== '') {
                const a = parseFloat(subjectSummary.attended);
                if (!isNaN(a)) presentHours = a;
            }
            if (conductedHours === null && subjectSummary.total !== undefined && subjectSummary.total !== '') {
                const c = parseFloat(subjectSummary.total);
                if (!isNaN(c)) conductedHours = c;
            }
            if (!percent && subjectSummary.percent) {
                const p = parseFloat(subjectSummary.percent.replace(/[^0-9.]/g, ''));
                if (!isNaN(p)) percent = p;
            }
        }

        // Clean up numbers
        if (presentHours === null || isNaN(presentHours)) presentHours = 0;
        if (conductedHours === null || isNaN(conductedHours)) conductedHours = 0;
        if (percent === null || isNaN(percent)) {
            percent = conductedHours > 0 ? (presentHours / conductedHours) * 100 : 0;
        }

        // In Saveetha, 1 class session = 2 credit hours (e.g. 4/8 on portal = 2 classes attended / 4 classes conducted)
        const hoursPerSession = 2;
        const conductedSessions = Math.round(conductedHours / hoursPerSession);
        const presentSessions = Math.round(presentHours / hoursPerSession);

        if (totalSessions && totalSessions > 0) {
            // If totalSessions from portal is in hours (e.g. > 60), normalize to classes
            if (totalSessions > 60) totalSessions = Math.round(totalSessions / 2);
            if (conductedHours === 0) {
                upcomingSessions = totalSessions;
            } else {
                upcomingSessions = Math.max(0, totalSessions - conductedSessions);
            }
        } else {
            if (upcomingSessions === null) upcomingSessions = 0;
            totalSessions = conductedSessions + upcomingSessions;
        }

        const remainingHours = upcomingSessions * hoursPerSession;
        const totalSemesterHours = totalSessions * hoursPerSession;

        let maxBunkSessions = 0;
        let projectedFinalPercent = percent;

        if (totalSemesterHours > 0) {
            // Target is 80% attendance (totalSemesterHours * 0.80)
            const targetAttendedHours = totalSemesterHours * 0.80;
            const missedHours = Math.max(0, conductedHours - presentHours);

            // Allowed total misses across semester (20% of semester hours)
            const maxAllowedMissHours = Math.floor(totalSemesterHours * 0.20);
            const remainingBunkHours = maxAllowedMissHours - missedHours;
            maxBunkSessions = Math.floor(remainingBunkHours / hoursPerSession);

            projectedFinalPercent = ((presentHours + remainingHours) / totalSemesterHours) * 100;
        } else if (conductedHours > 0) {
            const targetAttended = conductedHours * 0.80;
            if (presentHours >= targetAttended) {
                maxBunkSessions = Math.floor((presentHours - 0.80 * conductedHours) / (0.80 * hoursPerSession));
            } else {
                const neededHours = 0.80 * conductedHours - presentHours;
                maxBunkSessions = -Math.ceil(neededHours / (0.20 * hoursPerSession));
            }
        }

        // OD Cutoff calculations (each OD class adds 2 hours of attendance credit)
        let maxBunkWithOD = maxBunkSessions;
        let projectedFinalPercentWithOD = projectedFinalPercent;
        if (odCount > 0) {
            maxBunkWithOD = maxBunkSessions + odCount;
            if (totalSemesterHours > 0) {
                const effectiveAttended = presentHours + remainingHours + (odCount * hoursPerSession);
                projectedFinalPercentWithOD = Math.min(100, (effectiveAttended / totalSemesterHours) * 100);
            }
        }

        const result = {
            subject: targetSubject,
            percent,
            presentHours,
            conductedHours,
            totalSessions,
            upcomingSessions,
            totalSemesterHours,
            maxBunkSessions,
            projectedFinalPercent,
            odCount,
            maxBunkWithOD,
            projectedFinalPercentWithOD,
            targetPercent: 80
        };

        return [result];
    } catch (err) {
        console.error(`[Bunk] Error for ${config.name}:`, err.message);
        throw err;
    } finally {
        if (page && !page.isClosed()) {
            await page.close().catch(() => { });
        }
    }
}

function formatBunkStats(data, userName, odCount = 0) {
    if (!data || data.length === 0) {
        return `⚠️ Could not calculate bunk stats for ${userName}. (Missing schedule info)`;
    }

    let msg = `🛌 *Bunk & Cutoff Calculator (80% Limit) for ${userName}*\n\n`;

    data.forEach(item => {
        let sub = item.subject.replace(/([_*`\[])/g, '\\$1');
        if (sub.length > 55) sub = sub.substring(0, 52) + '...';

        let status = '';
        if (item.maxBunkSessions > 0) {
            status = `🟢 *You can safely bunk ${item.maxBunkSessions} class${item.maxBunkSessions > 1 ? 'es' : ''}!*`;
        } else if (item.maxBunkSessions === 0) {
            status = `🟡 *Do NOT bunk anymore!* You are on the borderline (attend all remaining classes).`;
        } else {
            const shortage = Math.abs(item.maxBunkSessions);
            if (item.projectedFinalPercent !== undefined && item.projectedFinalPercent < 80) {
                status = `🔴 *Shortage!* Even attending all remaining classes yields ${item.projectedFinalPercent.toFixed(1)}%. You need ${shortage} extra class${shortage > 1 ? 'es' : ''} to reach 80%.`;
            } else {
                status = `🔴 *Shortage!* You need to attend ${shortage} extra class${shortage > 1 ? 'es' : ''} to reach 80%.`;
            }
        }

        msg += `🔹 *${sub}*\n`;
        const conductedCls = Math.round(item.conductedHours / 2);
        const presentCls = Math.round(item.presentHours / 2);
        if (item.conductedHours === 0) {
            msg += `   ├ Current: *0.0%* _(0 classes conducted yet)_\n`;
        } else {
            msg += `   ├ Current Attendance: *${item.percent.toFixed(1)}%* _(${presentCls}/${conductedCls} classes · ${item.presentHours}/${item.conductedHours} hrs)_\n`;
        }
        if (item.totalSessions > 0) {
            msg += `   ├ Total Semester Classes: *${item.totalSessions}* _(${item.upcomingSessions} remaining)_\n`;
            if (item.projectedFinalPercent !== undefined) {
                msg += `   ├ If attend all remaining (${item.upcomingSessions} cls): *${item.projectedFinalPercent.toFixed(1)}%*\n`;
            }
        }
        msg += `   ├ Standard Bunk Allowance: ${status}\n`;

        if (odCount > 0) {
            let odStatus = '';
            if (item.maxBunkWithOD > 0) {
                odStatus = `🟢 *${item.maxBunkWithOD} class(es) can be safely cutoff / bunked!* (+${odCount} extra bunks from OD)`;
            } else if (item.maxBunkWithOD === 0) {
                odStatus = `🟡 *Borderline with OD!* (OD clears your shortage, but attend remaining classes)`;
            } else {
                const rem = Math.abs(item.maxBunkWithOD);
                odStatus = `🔴 *Still short by ${rem} class(es)* even with ${odCount} OD classes.`;
            }
            msg += `   │\n`;
            msg += `   🎓 *With ${odCount} On-Duty (OD) Class(es) Credited:*\n`;
            msg += `   ├ Total Cutoff Allowance: ${odStatus}\n`;
            msg += `   └ Projected Sem Finish: *${item.projectedFinalPercentWithOD.toFixed(1)}%*\n\n`;
        } else {
            msg += `   └ 💡 *OD Bonus:* Every 1 OD class you obtain adds *+1 extra class you can safely bunk*! (Try: \`!bunk <subject> 2 od\`)\n\n`;
        }
    });

    return msg.trim();
}

// ─── Timetable Scheduler ─────────────────────────────────────────────────────

// ─── Precision IST Time Helpers (Global Scope) ──────────────────────────────
// Fixed IST offset = UTC + 5h30m (330 minutes)
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function getMsUntilTodayIST(targetHour, targetMinute = 0) {
    const now = Date.now();
    const nowIST = new Date(now + IST_OFFSET_MS);
    const curYear = nowIST.getUTCFullYear();
    const curMonth = nowIST.getUTCMonth();
    const curDate = nowIST.getUTCDate();
    const targetEpoch = Date.UTC(curYear, curMonth, curDate, targetHour, targetMinute, 0, 0) - IST_OFFSET_MS;
    return targetEpoch - now;
}

function msUntilIST(targetHour, targetMin = 0) {
    let diff = getMsUntilTodayIST(targetHour, targetMin);
    if (diff <= 0) {
        diff += 24 * 60 * 60 * 1000; // Roll over to tomorrow
    }
    return diff;
}

/**
 * Starts per-user timetable schedulers:
 *   1. Daily 8:00 AM → send full timetable
 *   2. 15 min before each slot → send reminder
 *
 * Uses India Standard Time (IST = UTC+5:30).
 */
function startTimetableSchedulers(userSessions) {
    console.log('[Scheduler] Starting timetable schedulers for all users...');

    // Schedule the 8 AM daily timetable for every user
    for (const [chatId, session] of userSessions.entries()) {
        scheduleDailyTimetable(chatId, session);
        if (isSuperAdmin(chatId)) scheduleDailyHostelForAdmin(chatId, session);

        // --- Immediate Check on Startup ---
        // If the bot starts after 8 AM (e.g. after a restart), 
        // we still want to schedule reminders for the rest of today.
        (async () => {
            try {
                console.log(`[Scheduler] Initializing today's reminders for ${session.config.name}...`);
                const slots = await fetchTimetable(session.context, session.config);
                scheduleSlotReminders(chatId, session, slots);
            } catch (e) {
                console.error(`[Scheduler] Startup check failed for ${session.config.name}:`, e.message);
            }
        })();
    }

    function scheduleDailyTimetable(chatId, session) {
        const delay = msUntilIST(8, 0); // 8:00 AM IST
        const delayMin = Math.round(delay / 60000);
        console.log(`[Scheduler] Daily timetable for ${session.config.name} in ${delayMin} min`);

        setTimeout(async () => {
            await sendDailyTimetable(chatId, session);
            // Schedule again for the next day
            scheduleDailyTimetable(chatId, session);
        }, delay);
    }

    async function sendDailyTimetable(chatId, session) {
        try {
            console.log(`[Scheduler] Sending 8 AM timetable to ${session.config.name}...`);
            const slots = await fetchTimetable(session.context, session.config);
            const msg = formatTimetable(slots, session.config.name);
            await sendTelegram(msg, chatId);

            // Schedule 15-min reminders for each slot today
            scheduleSlotReminders(chatId, session, slots);
        } catch (err) {
            console.error(`[Scheduler] Failed to send timetable to ${session.config.name}:`, err.message);
        }
    }

    // Schedulers started

    console.log('[Scheduler] All timetable schedulers started.');
}

const pendingSessionSpawns = new Map(); // chatId/sessionKey -> Promise<boolean>

async function spawnUserSession(browser, chatId, config, options = {}) {
    const isPriority = options.priority !== false;
    const key = String(chatId);
    if (pendingSessionSpawns.has(key)) {
        console.log(`[Bot] Session spawn already in progress for ${key}, awaiting existing login...`);
        return await pendingSessionSpawns.get(key);
    }

    const spawnPromise = (async () => {
        let userContext = null;
        try {
            const activeBrowser = (browser && browser.isConnected()) ? browser : await ensureBrowser();
            console.log(`[Bot] Spawning session for ${config.name} (${chatId})...`);
            userContext = await activeBrowser.newContext();
            const hotPage = await userContext.newPage();

            await doLogin(hotPage, config.user, config.pass, { priority: isPriority });

            console.log(`[Bot] Preparing Hot Tab for ${config.name}...`);
            try {
                await hotPage.goto('https://learner.saveetha.in/academicevents/event-booking/', {
                    waitUntil: 'domcontentloaded',
                    timeout: 60000
                });
            } catch (e) {
                console.warn(`[Bot] Hot Tab navigation: ${e.message}`);
            }

            if (await is503(hotPage)) {
                console.warn(`[Bot] ⚠️ 503 detected on event-booking hot tab! Directly redirecting to timetable page...`);
                await hotPage.goto('https://learner.saveetha.in/academics/people_schedule/', {
                    waitUntil: 'domcontentloaded',
                    timeout: 60000
                }).catch(() => null);
            }

            // Verify Hot Tab actually reached portal and wasn't bounced to SSO login or change-password
            if (hotPage.url().includes('accounts.saveetha.in')) {
                throw new Error(`Session redirected to ${hotPage.url()} (not authenticated)`);
            }

            // Verify & remember user profile name from bottom left
            try {
                const profile = await extractStudentProfileFromPage(hotPage);
                if (profile && profile.name) {
                    config.name = profile.name;
                    if (ACCOUNTS[chatId] && ACCOUNTS[chatId].name !== profile.name) {
                        ACCOUNTS[chatId].name = profile.name;
                        syncAccountsToGist().catch(() => { });
                    }
                    console.log(`[Bot] 👤 Session user verified as: ${profile.name} (${chatId})`);
                }
            } catch (_) { }

            const isProxySession = Boolean(config && config.isProxy) || String(chatId).startsWith('proxy_');
            const alertChatId = (config && config.notifyChatId) || chatId;

            const session = {
                context: userContext,
                config,
                persistentPage: hotPage,
                isBusy: false
            };
            USER_SESSIONS.set(chatId, session);

            // Start specific scheduler (only for normal registered user sessions, not one-off proxy bookings)
            if (!isProxySession) {
                scheduleDailyTimetableForUser(chatId, session);
                if (isSuperAdmin(chatId)) scheduleDailyHostelForAdmin(chatId, session);
                (async () => {
                    try {
                        const slots = await fetchTimetable(session.context, session.config);
                        scheduleSlotReminders(chatId, session, slots);
                    } catch (e) { }
                })();
            }

            console.log(`[Bot] Session Ready: ${config.name}`);
            return true;
        } catch (err) {
            const isProxySession = Boolean(config && config.isProxy) || String(chatId).startsWith('proxy_');
            const alertChatId = (config && config.notifyChatId) || chatId;
            if (err.code !== 'PASSWORD_CHANGE_REQUIRED' && err.code !== 'INVALID_CREDENTIALS') {
                console.error(`[Bot] Failed to spawn session for ${config.name} (${config.user}):`, err.message);
            }
            if (err.code === 'PASSWORD_CHANGE_REQUIRED' || err.message.includes('mandatory password reset') || err.message.includes('change-password')) {
                if (isProxySession) {
                    await sendTelegram(
                        `🔐 *Password Reset Required for Target User ${config.user}*\n\n` +
                        `Saveetha portal requires a mandatory password change at \`accounts.saveetha.in\` before logging in.`,
                        alertChatId
                    );
                } else {
                    const isFirstNotice = !passwordResetPendingUsers.has(chatId);
                    passwordResetPendingUsers.add(chatId);
                    if (isFirstNotice) {
                        await sendTelegram(
                            `🔐 *Password Reset Required for ${config.name} (${config.user})*\n\n` +
                            `Saveetha University has enforced a mandatory password change on your account at \`accounts.saveetha.in\`.\n\n` +
                            `👉 *How to resolve:*\n` +
                            `1️⃣ *Option A — Bot changes it & saves to Gist (Fastest):*\n` +
                            `   Send: \`!changepass <new_password>\`\n` +
                            `   _(The bot will change it on Saveetha portal, save your new password in Gist, and start your session.)_\n\n` +
                            `2️⃣ *Option B — You change it on the website:*\n` +
                            `   Change your password at https://accounts.saveetha.in\n` +
                            `   ⚠️ *CRITICAL:* Once changed, send \`!setpass <new_password>\` to save it in Gist so the bot can log you in!\n\n` +
                            `_Note: New password must be at least 8 characters with letters & numbers._`,
                            alertChatId
                        );
                    }
                }
            } else if (err.code === 'INVALID_CREDENTIALS' || err.message.includes('Invalid username or password') || err.message.includes('Invalid credentials')) {
                if (isProxySession) {
                    await sendTelegram(
                        `⚠️ *Login Failed for Target User ${config.user}*\n\n` +
                        `Saveetha portal rejected the provided username/password (\`Invalid username or password\`). Please double-check the credentials and try again.`,
                        alertChatId
                    );
                } else {
                    const isFirstNotice = !invalidCredentialsUsers.has(chatId);
                    invalidCredentialsUsers.add(chatId);
                    if (isFirstNotice) {
                        await sendTelegram(
                            `⚠️ *Login Failed for ${config.name} (${config.user})*\n\n` +
                            `Saveetha portal rejected your saved credentials with:\n` +
                            `\`Invalid username or password\`\n\n` +
                            `👉 *Did you recently update your password on the college portal?*\n` +
                            `Please update the bot with your new password by sending:\n` +
                            `\`!setpass <your_new_password>\`\n\n` +
                            `The bot will save your new password in Gist and immediately log you in! 🚀`,
                            alertChatId
                        );
                    }
                }
            }
            recordUserError(alertChatId, 'spawnUserSession', err.message);
            if (userContext) {
                try { await userContext.close().catch(() => { }); } catch (_) { }
            }
            return false;
        }
    })();

    pendingSessionSpawns.set(key, spawnPromise);
    try {
        return await spawnPromise;
    } finally {
        pendingSessionSpawns.delete(key);
    }
}

async function autoRepairSession(chatId, requesterChatId = chatId) {
    const config = ACCOUNTS[chatId];
    if (!config) {
        await sendTelegram(`⚠️ No account found for Chat ID \`${chatId}\`.`, requesterChatId);
        return false;
    }

    await sendTelegram(`🔧 *Starting Auto-Repair Diagnostics for ${config.name} (${config.user})...*\n\n1️⃣ Testing Saveetha portal reachability...`, requesterChatId);

    // Step 1: Connectivity check
    const https = require('https');
    let portalStatus = 'Unknown';
    try {
        portalStatus = await new Promise((resolve) => {
            const req = https.get('https://learner.saveetha.in/', { timeout: 8000 }, (res) => {
                resolve(`${res.statusCode} ${res.statusMessage || ''}`);
            });
            req.on('error', (e) => resolve(`Failed (${e.message})`));
            req.on('timeout', () => { req.destroy(); resolve('Timeout'); });
        });
    } catch (_) { }

    const isPortalUp = portalStatus.startsWith('200') || portalStatus.startsWith('302');
    if (!isPortalUp) {
        await sendTelegram(`⚠️ *Saveetha Portal Reachability Warning* (Status: \`${portalStatus}\`)\nThe college server may be experiencing downtime or maintenance. Attempting repair anyway...`, requesterChatId);
    }

    // Step 2: Clean up any old context
    await sendTelegram(`2️⃣ Purging stale browser session & clearing cached cookies...`, requesterChatId);
    if (USER_SESSIONS.has(chatId)) {
        const oldSession = USER_SESSIONS.get(chatId);
        try { if (oldSession.persistentPage) await oldSession.persistentPage.close().catch(() => { }); } catch (_) { }
        try { if (oldSession.context) await oldSession.context.close().catch(() => { }); } catch (_) { }
        USER_SESSIONS.delete(chatId);
    }
    passwordResetPendingUsers.delete(chatId);
    invalidCredentialsUsers.delete(chatId);

    // Step 3: Launch fresh browser & authenticate
    await sendTelegram(`3️⃣ Launching clean session & authenticating with Saveetha SSO...`, requesterChatId);
    try {
        const activeBrowser = await ensureBrowser();
        const success = await spawnUserSession(activeBrowser, chatId, config);

        if (success) {
            await sendTelegram(
                `🎉 *Auto-Repair Complete & Verified!* ✅\n\n` +
                `• Portal Network: 🟢 ${portalStatus}\n` +
                `• Credentials: 🟢 Verified (*${config.user}*)\n` +
                `• Hot Tab: 🟢 Online on Booking Page\n` +
                `• Schedulers: 🟢 Timetable & Reminders Active\n\n` +
                `Your session is completely refreshed and 100% ready to book! 🚀`,
                requesterChatId
            );
            return true;
        } else {
            if (passwordResetPendingUsers.has(chatId)) {
                await sendTelegram(
                    `🔐 *Auto-Repair Halted: Password Change Required!*\n\n` +
                    `Saveetha has placed *${config.name}* on mandatory password reset.\n` +
                    `👉 To fix:\n` +
                    `• Send \`!changepass <new_password>\` to let the bot change it and save to Gist\n` +
                    `• Or change it on https://accounts.saveetha.in and send \`!setpass <new_password>\``,
                    requesterChatId
                );
            } else {
                await sendTelegram(
                    `❌ *Auto-Repair could not authenticate with current credentials.*\n\n` +
                    `Please check your password. If it was recently updated, send:\n` +
                    `\`!setpass <new_password>\` to save the new password in Gist and retry.`,
                    requesterChatId
                );
            }
            return false;
        }
    } catch (err) {
        recordUserError(chatId, '!fix', err.message);
        await sendTelegram(`❌ Auto-repair encountered an error: ${err.message}`, requesterChatId);
        return false;
    }
}

// Extract these from the original function so they can be called individually
function scheduleDailyTimetableForUser(chatId, session) {
    const delay = msUntilIST(8, 0);
    setTimeout(async () => {
        await sendDailyTimetable(chatId, session);
        scheduleDailyTimetableForUser(chatId, session);
    }, delay);
}



async function sendDailyTimetable(chatId, session) {
    try {
        const slots = await fetchTimetable(session.context, session.config);
        const msg = formatTimetable(slots, session.config.name);
        await sendTelegram(msg, chatId);
        scheduleSlotReminders(chatId, session, slots);
    } catch (err) { }
}


function scheduleDailyHostelForAdmin(chatId, session, isReschedule = false) {
    if (!isSuperAdmin(chatId)) return; // Strictly for Super Admin only
    if (isHostelAbsentToday(chatId)) {
        console.log(`[Hostel][${chatId}] User marked absent for today. Skipping daily hostel reminder.`);
        return;
    }

    const hostelKey = `hostel_daily_${chatId}`;
    if (activeReminders.has(hostelKey)) {
        clearTimeout(activeReminders.get(hostelKey));
    }

    const delayTo9PM = getMsUntilTodayIST(21, 0);
    const delayTo10PM = getMsUntilTodayIST(22, 0);

    // If currently within 9:00 PM - 10:00 PM IST right now
    if (!isReschedule && delayTo9PM <= 0 && delayTo10PM > 0) {
        console.log(`[Hostel][${chatId}] Currently within 9:00 PM - 10:00 PM IST window. Starting Hostel Attendance workflow now!`);
        startHostelAttendanceWorkflow(session, { slot: 'HOS - HOSTEL ATTENDANCE' }, chatId);
    }

    // Schedule for next 9:00 PM IST (guard against setTimeout firing a few ms early and double-firing)
    let delay = msUntilIST(21, 0);
    if (isReschedule && delay < 12 * 60 * 60 * 1000) {
        delay += 24 * 60 * 60 * 1000;
    }
    const delayMin = Math.round(delay / 60000);
    console.log(`[Hostel][${chatId}] Daily 9:00 PM hostel reminder for Admin scheduled in ${delayMin} min (${(delayMin / 60).toFixed(1)} hrs)`);

    const timer = setTimeout(async () => {
        try {
            if (!isHostelAbsentToday(chatId)) {
                console.log(`[Hostel][${chatId}] 9:00 PM IST trigger fired! Starting hostel attendance workflow for Admin...`);
                await startHostelAttendanceWorkflow(session, { slot: 'HOS - HOSTEL ATTENDANCE' }, chatId);
            } else {
                console.log(`[Hostel][${chatId}] User is marked absent today. Skipping 9:00 PM trigger.`);
            }
        } catch (err) {
            console.error(`[Hostel][${chatId}] Error in daily hostel workflow:`, err.message);
        }
        // Reschedule for next day
        scheduleDailyHostelForAdmin(chatId, session, true);
    }, delay);

    activeReminders.set(hostelKey, timer);
}

const activeReminders = new Map();

// ─── Hostel Attendance Workflow (9:00 PM – 10:00 PM) ──────────────────────────
// Per-user hostel state map (chatId -> state object).
// This allows every registered user their own independent hostel workflow.
const hostelAttendanceStates = new Map();

function getTodayDateStrIST() {
    const d = getNowIST();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}

const HOSTEL_ABSENT_FILE = path.join(__dirname, 'hostel_absent.json');
let hostelAbsentRecords = {}; // chatId -> 'YYYY-MM-DD'

function loadHostelAbsentRecords() {
    try {
        if (fs.existsSync(HOSTEL_ABSENT_FILE)) {
            hostelAbsentRecords = JSON.parse(fs.readFileSync(HOSTEL_ABSENT_FILE, 'utf8'));
        }
    } catch (_) { }
}
loadHostelAbsentRecords();

function saveHostelAbsentRecords() {
    try {
        fs.writeFileSync(HOSTEL_ABSENT_FILE, JSON.stringify(hostelAbsentRecords, null, 2));
    } catch (_) { }
}

function isHostelAbsentToday(chatId) {
    const cid = String(chatId);
    return hostelAbsentRecords[cid] === getTodayDateStrIST();
}

function markHostelAbsentToday(chatId) {
    const cid = String(chatId);
    hostelAbsentRecords[cid] = getTodayDateStrIST();
    saveHostelAbsentRecords();
    const state = getHostelState(cid);
    state.reportedAbsent = true;
    stopHostelAttendance('User marked absent', cid);
}

function clearHostelAbsentToday(chatId) {
    const cid = String(chatId);
    delete hostelAbsentRecords[cid];
    saveHostelAbsentRecords();
    const state = getHostelState(cid);
    state.reportedAbsent = false;
}

function getHostelState(chatId) {
    const cid = String(chatId);
    if (!hostelAttendanceStates.has(cid)) {
        hostelAttendanceStates.set(cid, {
            active: false,
            markedPresent: false,
            reportedAbsent: false,
            slotName: 'HOS - HOSTEL ATTENDANCE',
            chatId: cid,
            callTimers: [],
            scanInterval: null,
            endTimeout: null,
            attendanceUrl: null,
            isScanning: false
        });
    }
    return hostelAttendanceStates.get(cid);
}

function stopHostelAttendance(reason = 'stopped', chatId = null) {
    const state = getHostelState(chatId);
    if (!state.active) return;
    console.log(`[Hostel][${chatId}] Stopping hostel attendance workflow (${reason})`);
    state.active = false;
    if (state.scanInterval) {
        clearInterval(state.scanInterval);
        state.scanInterval = null;
    }
    if (state.endTimeout) {
        clearTimeout(state.endTimeout);
        state.endTimeout = null;
    }
    state.callTimers.forEach(t => clearTimeout(t));
    state.callTimers = [];
}

async function startHostelAttendanceWorkflow(session, slot, chatId) {
    const cid = String(chatId);
    if (isHostelAbsentToday(cid)) {
        console.log(`[Hostel][${cid}] User is marked ABSENT for today (${getTodayDateStrIST()}). Skipping workflow.`);
        return;
    }

    const state = getHostelState(cid); // per-user state
    if (state.active) {
        console.log('[Hostel] Workflow already active, skipping duplicate trigger.');
        return;
    }

    // Prevent multiple admin sessions that share the same phone/CallMeBot target from running parallel workflows
    const targetKey = getHostelCallTargetKey(cid);
    for (const [otherCid, otherState] of hostelAttendanceStates.entries()) {
        if (otherCid !== cid && otherState.active && getHostelCallTargetKey(otherCid) === targetKey) {
            console.log(`[Hostel][${cid}] Workflow already active for ${otherCid} on same call target (${targetKey}). Skipping duplicate.`);
            return;
        }
    }

    state.active = true;
    state.markedPresent = false;
    state.reportedAbsent = false;
    state.slotName = slot?.slot || 'HOS – HOSTEL ATTENDANCE';
    state.chatId = cid;
    state.callTimers = [];
    state.attendanceUrl = null;
    state.isScanning = false;

    const slotName = state.slotName;
    console.log(`[Hostel] Starting 9:00 PM - 10:00 PM Hostel Attendance workflow for ${slotName}...`);

    await sendTelegram(
        `🏨 *Hostel Attendance Window Started (9:00 PM – 10:00 PM)*\n\n` +
        `📚 *${slotName}*\n` +
        `📞 *Phone Call Reminder:* Ringing every 10 minutes until approved or 10:00 PM\n` +
        `🔍 *Portal Scanner:* Checking every 30 seconds for approval\n` +
        `🛡️ *Pre-Call Scan:* Automatically verifies portal before every call to prevent duplicate rings\n\n` +
        `_💡 Once approved on portal or if you are absent, calls will automatically stop (or reply_ \`!absent\`_)._`,
        chatId
    );

    // 1. Scan portal function (returns true if attendance is already approved)
    const scanHostelPage = async () => {
        if (!state.active || state.markedPresent || state.reportedAbsent || isHostelAbsentToday(chatId)) {
            return state.markedPresent;
        }
        if (state.isScanning) {
            console.log('[Hostel Scan] Scan already running, waiting for active scan to finish...');
            return state.markedPresent;
        }

        state.isScanning = true;
        console.log('[Hostel Scan] Checking hostel attendance status in portal (30s interval)...');
        if (!isSessionAlive(session)) {
            console.warn('[Hostel Scan] Session not alive, skipping scan iteration.');
            state.isScanning = false;
            return false;
        }
        let page;
        try {
            page = await session.context.newPage();
        } catch (err) {
            console.error('[Hostel Scan] Could not open new page:', err.message);
            state.isScanning = false;
            return false;
        }
        try {
            await page.goto('https://learner.saveetha.in/academics/people_schedule/', { waitUntil: 'domcontentloaded', timeout: 60000 });
            if (page.url().includes('/login')) {
                await doLogin(page, session.config.user, session.config.pass);
                await page.goto('https://learner.saveetha.in/academics/people_schedule/', { waitUntil: 'domcontentloaded', timeout: 60000 });
            }
            await page.waitForTimeout(2000);

            // Step A: Check directly on people_schedule if hostel card already indicates approved/present
            const scheduleCheck = await page.evaluate(() => {
                const allEls = Array.from(document.querySelectorAll('div, li, section, article, tr'));
                const hostelCard = allEls.find(el => {
                    const txt = (el.innerText || '').toLowerCase();
                    return txt.includes('hostel') && (txt.includes('slot :') || txt.includes('venue :'));
                });
                if (hostelCard) {
                    const cardTxt = (hostelCard.innerText || '').toLowerCase();
                    const isDone = cardTxt.includes('approved') || cardTxt.includes('present') || cardTxt.includes('attended') || cardTxt.includes('100%');
                    return { found: true, isDone, text: cardTxt };
                }
                return { found: false, isDone: false };
            });

            if (scheduleCheck.isDone) {
                console.log('[Hostel Scan] Attendance already marked on people_schedule card!');
                state.markedPresent = true;
                stopHostelAttendance('Attendance approved (found on schedule card)', chatId);
                const picPath = path.join(__dirname, `_hostel_done_${Date.now()}.png`);
                try {
                    await page.screenshot({ path: picPath });
                    await sendTelegramPhoto(
                        picPath,
                        `🎉 *Hostel Attendance Approved!* ✅\n\n` +
                        `📚 *${slotName}*\n` +
                        `🟢 *Status:* Your attendance has been approved on schedule.\n\n` +
                        `All phone calls and scanning have been stopped. Goodnight! 🛌✨`,
                        chatId
                    );
                } catch (_) {
                    await sendTelegram(`🎉 *Hostel Attendance Approved!* All phone calls and scanning have been stopped. Goodnight! 🛌✨`, chatId);
                }
                try { fs.unlinkSync(picPath); } catch (_) { }
                return true;
            }

            // Step B: Locate and open target attendance process link
            const target = await findAttendanceTarget(page, 'hostel') || await findAttendanceTarget(page, slotName);
            if (!target) {
                console.log('[Hostel Scan] No hostel target card found on schedule.');
                return false;
            }

            const opened = await openAttendanceOrEventPage(page, target);
            if (!opened) {
                console.log('[Hostel Scan] Failed to open View Attendance for hostel card.');
                return false;
            }

            const status = await getPageAttendanceStatus(page);

            // Step D: Check if already approved/done (e.g. "Your IN attendance has been approved for this session.")
            if (status.inApproved) {
                console.log('[Hostel Scan] ✅ IN attendance IS APPROVED for this session!');
                state.markedPresent = true;
                stopHostelAttendance('Attendance approved on portal', chatId);
                const picPath = path.join(__dirname, `_hostel_done_${Date.now()}.png`);
                try {
                    await page.screenshot({ path: picPath });
                    await sendTelegramPhoto(
                        picPath,
                        `🎉 *Hostel Attendance Approved!* ✅\n\n` +
                        `📚 *${slotName}*\n` +
                        `🟢 *Status:* Your IN attendance has been approved for this session.\n\n` +
                        `All phone calls and scanning have been stopped. Goodnight! 🛌✨`,
                        chatId
                    );
                } catch (_) {
                    await sendTelegram(`🎉 *Hostel Attendance Approved!* Your IN attendance has been approved for this session.\nAll phone calls and scanning have been stopped. Goodnight! 🛌✨`, chatId);
                }
                try { fs.unlinkSync(picPath); } catch (_) { }
                return true;
            }

            // Step E: Check if OTP box is open
            if (status.inOpen) {
                console.log('[Hostel Scan] 🚨 IN OTP box is OPEN NOW!');
                const openPic = path.join(__dirname, `_hostel_open_${Date.now()}.png`);
                try {
                    await page.screenshot({ path: openPic });
                    await sendTelegramPhoto(openPic, `🚨 *Hostel Attendance OTP Box is OPEN!*`, chatId);
                } catch (_) { }
                try { fs.unlinkSync(openPic); } catch (_) { }

                await sendTelegram(
                    `🔔 *Hostel Attendance OTP is OPEN!*\n\n` +
                    `👉 Reply directly with your *6-digit OTP* right now to submit:`,
                    chatId
                );

                // Wait for user to reply with 6-digit OTP (up to 4 minutes)
                const userOtp = await new Promise(resolve => {
                    const timeout = setTimeout(() => {
                        if (pendingOtpRequests.has(chatId)) pendingOtpRequests.delete(chatId);
                        resolve(null);
                    }, 4 * 60 * 1000);

                    pendingOtpRequests.set(chatId, (code) => {
                        clearTimeout(timeout);
                        resolve(code.trim());
                    });
                });

                if (userOtp) {
                    await enterAndVerifyOtp(page, userOtp, 'start', slotName, chatId);
                    state.markedPresent = true;
                    stopHostelAttendance('IN OTP submitted', chatId);
                    await sendTelegram(`🎉 *Hostel Attendance Complete!* IN OTP submitted. All phone calls and scanning have been stopped. Goodnight! 🛌✨`, chatId);
                    return true;
                }
            }
            return false;
        } catch (err) {
            console.error('[Hostel Scan] Error:', err.message);
            return false;
        } finally {
            state.isScanning = false;
            if (page && !page.isClosed()) {
                await page.close().catch(() => { });
            }
        }
    };

    // 2. Pre-Call Verification & Voice Call Trigger
    const doCall = async (callNumber, timeStr) => {
        if (!state.active || state.markedPresent || state.reportedAbsent || isHostelAbsentToday(chatId)) {
            return;
        }

        const callTargetKey = getHostelCallTargetKey(chatId);
        const lastCalled = lastHostelCallTimestamps[callTargetKey] || 0;
        const elapsedSinceLastCall = Date.now() - lastCalled;
        if (elapsedSinceLastCall < HOSTEL_CALL_COOLDOWN_MS) {
            const waitSec = Math.ceil((HOSTEL_CALL_COOLDOWN_MS - elapsedSinceLastCall) / 1000);
            console.log(`[Hostel Call #${callNumber}] Cooldown active for ${callTargetKey} (${waitSec}s remaining until 10-min mark). Skipping duplicate call at ${timeStr}.`);
            return;
        }

        console.log(`[Hostel Call #${callNumber}] Performing pre-call scan at ${timeStr}...`);
        try {
            const alreadyApproved = await scanHostelPage();
            if (alreadyApproved || state.markedPresent || !state.active || state.reportedAbsent || isHostelAbsentToday(chatId)) {
                console.log(`[Hostel Call #${callNumber}] Attendance already approved or user absent! Aborting call at ${timeStr}.`);
                return;
            }
        } catch (e) {
            console.error(`[Hostel Call #${callNumber}] Pre-call scan error:`, e.message);
        }

        if (!state.active || state.markedPresent || state.reportedAbsent || isHostelAbsentToday(chatId)) {
            return;
        }

        // Re-check cooldown right before placing the call and reserve the slot immediately to prevent races
        const nowMs = Date.now();
        if (nowMs - (lastHostelCallTimestamps[callTargetKey] || 0) < HOSTEL_CALL_COOLDOWN_MS) {
            console.log(`[Hostel Call #${callNumber}] Another call was just placed for ${callTargetKey}. Skipping duplicate call.`);
            return;
        }
        lastHostelCallTimestamps[callTargetKey] = nowMs;
        saveHostelCallTimestamps();

        console.log(`[Hostel Call #${callNumber}] Attendance not yet approved. Placing phone call reminder at ${timeStr}...`);
        await triggerHostelCallReminder(`Hostel attendance reminder for ${slotName}. Please mark your hostel attendance now.`, null, chatId);
        await sendTelegram(
            `📞 *Hostel Attendance Call Reminder (#${callNumber} — ${timeStr})*\n\n` +
            `Ringing your phone now! Please check or mark your hostel attendance.\n\n` +
            `_👉 Calls stop automatically once your IN attendance is approved, or reply_ \`!absent\` _if absent tonight._`,
            chatId
        );
    };

    // 3. First Call immediately (guarded by 10-min cooldown and pre-call scan!)
    await doCall(1, '9:00 PM');

    // 4. Schedule calls every 10 minutes: 9:10, 9:20, 9:30, 9:40, 9:50, 10:00 PM
    const inNightWindow = getMsUntilTodayIST(21, 0) <= 0 && getMsUntilTodayIST(22, 0) > 0;
    const callSchedule = [
        { hour: 21, min: 10, offsetMins: 10, label: '9:10 PM', num: 2 },
        { hour: 21, min: 20, offsetMins: 20, label: '9:20 PM', num: 3 },
        { hour: 21, min: 30, offsetMins: 30, label: '9:30 PM', num: 4 },
        { hour: 21, min: 40, offsetMins: 40, label: '9:40 PM', num: 5 },
        { hour: 21, min: 50, offsetMins: 50, label: '9:50 PM', num: 6 },
        { hour: 22, min: 0, offsetMins: 60, label: '10:00 PM', num: 7 }
    ];

    callSchedule.forEach(c => {
        const delayMs = inNightWindow ? getMsUntilTodayIST(c.hour, c.min) : (c.offsetMins * 60 * 1000);
        if (delayMs > 0) {
            const timer = setTimeout(() => {
                doCall(c.num, c.label);
            }, delayMs);
            state.callTimers.push(timer);
        }
    });

    // 5. High-frequency 30-second background scanner
    state.scanInterval = setInterval(async () => {
        if (!state.active || state.markedPresent || state.reportedAbsent) {
            if (state.scanInterval) clearInterval(state.scanInterval);
            return;
        }
        await scanHostelPage();
    }, 30 * 1000);

    // 6. End of window at 10:00 PM (or 60 minutes for manual test)
    const endDelayMs = inNightWindow ? (getMsUntilTodayIST(22, 0) + 5000) : (60 * 60 * 1000 + 5000);
    state.endTimeout = setTimeout(async () => {
        if (!state.active) return;
        stopHostelAttendance('10:00 PM Window Closed', chatId);
        if (!state.markedPresent && !state.reportedAbsent) {
            await sendTelegram(
                `⏰ *Hostel Attendance Window Closed (10:00 PM)*\n\n` +
                `The attendance window has ended. All scheduled calls and scans for tonight have ended.`,
                chatId
            );
        }
    }, Math.max(5000, endDelayMs));
}

function scheduleSlotReminders(chatId, session, slots) {
    if (!slots || !slots.length) return;
    if (session) {
        session.todaySlots = { date: getNowIST().toISOString().split('T')[0], slots, timestamp: Date.now() };
    }
    const allowOtp = isSuperAdmin(chatId);

    for (let idx = 0; idx < slots.length; idx++) {
        const s = slots[idx];
        const isLastSchedule = (idx === slots.length - 1);
        const isHostel = /hostel|hos\b/i.test(s.slot) || /boyshostel|girlshostel/i.test(s.venue || '') || (isLastSchedule && (s.hour >= 18 || s.hour === 21));

        // 🏨 1. Dedicated Hostel Attendance Workflow (9:00 PM – 10:00 PM)
        // ⚠️ STRICTLY FOR SUPER ADMIN ONLY - Non-admins are completely skipped!
        if (isHostel) {
            if (!isSuperAdmin(chatId)) {
                // Non-admins never get hostel reminders or calls
                continue;
            }

            if (isHostelAbsentToday(chatId)) {
                console.log(`[Scheduler] 🏨 User is marked absent for today. Skipping hostel attendance scheduling.`);
                continue;
            }

            const delayTo9PM = getMsUntilTodayIST(21, 0); // ms until 9:00 PM IST
            const delayTo10PM = getMsUntilTodayIST(22, 0); // ms until 10:00 PM IST
            const hostelKey = `hostel_workflow_${chatId}`;

            if (delayTo9PM > 0) {
                if (activeReminders.has(hostelKey)) {
                    clearTimeout(activeReminders.get(hostelKey));
                }
                const hTimer = setTimeout(() => {
                    activeReminders.delete(hostelKey);
                    if (!isHostelAbsentToday(chatId)) {
                        startHostelAttendanceWorkflow(session, s, chatId);
                    }
                }, delayTo9PM);
                activeReminders.set(hostelKey, hTimer);
                console.log(`[Scheduler] 🏨 Hostel Attendance workflow scheduled at 9:00 PM IST (in ${Math.round(delayTo9PM / 60000)} min)`);
            } else if (delayTo9PM <= 0 && delayTo10PM > 0) {
                console.log(`[Scheduler] 🏨 Currently within 9:00 PM - 10:00 PM IST window. Starting Hostel Attendance workflow now!`);
                startHostelAttendanceWorkflow(session, s, chatId);
            }
            continue; // Handled by dedicated hostel workflow
        }

        // ── Regular Class Calculations in IST ─────────────────────────────────
        // Milliseconds from now until class start in IST
        const msUntilClassStart = getMsUntilTodayIST(s.hour, s.minute);

        // ── Regular Class 15-Minute Reminder ─────────────────────────────────
        const reminderDelay = msUntilClassStart - 15 * 60 * 1000;
        const reminderKey = `rem_${chatId}_${s.slot}_${s.hour}_${s.minute}`;

        if (reminderDelay > 0) {
            if (activeReminders.has(reminderKey)) {
                clearTimeout(activeReminders.get(reminderKey));
            }
            const timeoutId = setTimeout(async () => {
                activeReminders.delete(reminderKey);
                try {
                    const h = s.hour % 12 || 12;
                    const period = s.hour < 12 ? 'AM' : 'PM';
                    const minStr = String(s.minute).padStart(2, '0');
                    const venueDisplay = (s.venue && s.venue !== 'N/A') ? s.venue : 'N/A (Check Portal)';
                    const msg =
                        `⏰ *Class Reminder — 15 Minutes!*\n\n` +
                        `📚 *${s.slot}*\n` +
                        `🕐 Starts at: *${h}:${minStr} ${period}*\n` +
                        `📍 Venue: *${venueDisplay}*\n\n` +
                        `_Get ready! Class starts in 15 minutes. 🚀_`;
                    await sendTelegram(msg, chatId);
                } catch (err) { }
            }, reminderDelay);
            activeReminders.set(reminderKey, timeoutId);
            console.log(`[Scheduler] 15m reminder for "${s.slot}" in ${Math.round(reminderDelay / 60000)} min (${session.config.name})`);
        }

        // ── Regular Class OTP Attendance (SUPER ADMIN ONLY) ───────────────────
        if (allowOtp) {
            if (s.attendanceStatus && /present|approved|attended/i.test(s.attendanceStatus)) {
                console.log(`[Scheduler] "${s.slot}" attendance already marked as ${s.attendanceStatus} on portal. Skipping OTP monitors.`);
                continue;
            }

            // IN OTP: starts 10 min before class start and stops 5 min after class start
            const inScanStartDelay = msUntilClassStart - 10 * 60 * 1000;
            const inScanStopDelay = msUntilClassStart + 5 * 60 * 1000;
            const inScanDuration = 15 * 60 * 1000; // 15 min total
            const inKey = `in_otp_${chatId}_${s.slot}_${s.hour}_${s.minute}`;

            if (inScanStartDelay > 0) {
                if (activeReminders.has(inKey)) {
                    clearTimeout(activeReminders.get(inKey));
                }
                const inTimeoutId = setTimeout(() => {
                    activeReminders.delete(inKey);
                    console.log(`[Scheduler] IN OTP trigger fired for "${s.slot}" — scanning (15 min)`);
                    handleAttendanceOtp(session, s.slot, 'start', chatId, null, inScanDuration);
                }, inScanStartDelay);
                activeReminders.set(inKey, inTimeoutId);
                console.log(`[Scheduler] IN OTP monitor for "${s.slot}" scheduled in ${Math.round(inScanStartDelay / 60000)} min (${session.config.name})`);
            } else if (inScanStartDelay <= 0 && inScanStopDelay > 0) {
                const remainingMs = inScanStopDelay;
                console.log(`[Scheduler] Class "${s.slot}" is in scan window — scanning IN OTP for remaining ${Math.round(remainingMs / 60000)} min`);
                handleAttendanceOtp(session, s.slot, 'start', chatId, null, remainingMs);
            }

            // OUT OTP: starts 10 min before class end and stops 5 min after class end
            const durationMs = (s.durationMinutes || 90) * 60 * 1000;
            const msUntilClassEnd = msUntilClassStart + durationMs;
            const outScanStartDelay = msUntilClassEnd - 10 * 60 * 1000;
            const outScanStopDelay = msUntilClassEnd + 5 * 60 * 1000;
            const outScanDuration = 15 * 60 * 1000;
            const outKey = `out_otp_${chatId}_${s.slot}_${s.hour}_${s.minute}`;

            if (outScanStartDelay > 0) {
                if (activeReminders.has(outKey)) {
                    clearTimeout(activeReminders.get(outKey));
                }
                const outTimeoutId = setTimeout(() => {
                    activeReminders.delete(outKey);
                    console.log(`[Scheduler] OUT OTP trigger fired for "${s.slot}" — scanning (15 min)`);
                    handleAttendanceOtp(session, s.slot, 'end', chatId, null, outScanDuration);
                }, outScanStartDelay);
                activeReminders.set(outKey, outTimeoutId);
                console.log(`[Scheduler] OUT OTP monitor for "${s.slot}" scheduled in ${Math.round(outScanStartDelay / 60000)} min (${session.config.name})`);
            } else if (outScanStartDelay <= 0 && outScanStopDelay > 0) {
                const remainingMs = outScanStopDelay;
                console.log(`[Scheduler] Class "${s.slot}" is in OUT OTP window — scanning for remaining ${Math.round(remainingMs / 60000)} min`);
                handleAttendanceOtp(session, s.slot, 'end', chatId, null, remainingMs);
            }
        }
    }
}

// ─── Selective Class Call Reminder Engine (30-min Before, 5-min Interval) ─────
// Map<chatId, { timerId, intervalId, callCount, className, classTime, venue, classStartMs, active }>
const activeClassCallReminders = new Map();

async function triggerClassVoiceCall(message, chatId) {
    const twilioCfg = getTwilioConfigForUser(chatId);
    if (twilioCfg.accountSid && twilioCfg.authToken && twilioCfg.fromNumber && twilioCfg.toNumber) {
        console.log(`[Class Call Reminder] Calling user via Twilio for ${chatId}...`);
        return await triggerTwilioVoiceCall(message, null, chatId);
    }
    const callUser = getCallMeBotUserForChat(chatId);
    if (callUser) {
        console.log(`[Class Call Reminder] Calling user via CallMeBot for ${callUser}...`);
        return await triggerCallMeBotVoiceCall(callUser, message);
    }
    return { success: false, reason: 'No phone call provider configured (use !settwilio or !setphone).' };
}

function stopClassCallReminder(chatId, reason = 'User requested') {
    const cid = String(chatId);
    const rem = activeClassCallReminders.get(cid);
    if (!rem) return false;

    if (rem.timerId) {
        clearTimeout(rem.timerId);
        rem.timerId = null;
    }
    if (rem.intervalId) {
        clearInterval(rem.intervalId);
        rem.intervalId = null;
    }
    rem.active = false;
    activeClassCallReminders.delete(cid);
    console.log(`[Class Call Reminder] Stopped for ${cid} (${reason})`);
    return true;
}

async function startClassCallLoop(chatId) {
    const cid = String(chatId);
    const reminder = activeClassCallReminders.get(cid);
    if (!reminder || !reminder.active) return;

    reminder.callCount = 1;

    const speech = `Attention! Class reminder for ${reminder.className}. Your class starts at ${reminder.classTime}. This phone call will repeat every 5 minutes until you stop it in Telegram.`;
    const callResult = await triggerClassVoiceCall(speech, cid);

    let callNotice = `📞 *Class Call Reminder Ringing!* (Call #1)\n\n` +
        `📚 *Class:* *${reminder.className}*\n` +
        `⏰ *Starts at:* *${reminder.classTime}*\n` +
        `${reminder.venue && reminder.venue !== 'N/A' ? `📍 *Venue:* *${reminder.venue}*\n` : ''}\n` +
        `🔄 *Calling your phone repeatedly every 5 minutes* until you tell me to stop!\n\n` +
        `👉 *To silence & stop:* Reply with *stop*, *awake*, or send \`!stopcall\`.`;
    if (!callResult.success && callResult.reason) {
        callNotice += `\n\n⚠️ _Call warning: ${callResult.reason}_`;
    }
    await sendTelegram(callNotice, cid);

    reminder.intervalId = setInterval(async () => {
        const rem = activeClassCallReminders.get(cid);
        if (!rem || !rem.active) {
            if (reminder.intervalId) clearInterval(reminder.intervalId);
            return;
        }

        rem.callCount++;

        // Auto-stop after 10 calls (50 min) or 30 mins after class has started
        const now = Date.now();
        if (rem.callCount > 10 || (rem.classStartMs && (now - rem.classStartMs > 30 * 60 * 1000))) {
            stopClassCallReminder(cid, 'Auto-stopped after max calls/class started');
            await sendTelegram(
                `🛑 *Class Call Reminder Auto-Stopped*\n\n` +
                `Calls for *${rem.className}* have ended (reached maximum reminders or class is already in progress).\n` +
                `Hope you made it to class! 🎓`,
                cid
            );
            return;
        }

        const repeatSpeech = `Class reminder! Your class ${rem.className} starts at ${rem.classTime}. Reply stop in Telegram to silence remaining calls.`;
        await triggerClassVoiceCall(repeatSpeech, cid);

        await sendTelegram(
            `📞 *Class Call Reminder Ringing!* (Call #${rem.callCount})\n\n` +
            `📚 *${rem.className}* at *${rem.classTime}*\n` +
            `👉 Reply *stop* or \`!stopcall\` to silence.`,
            cid
        );
    }, 5 * 60 * 1000);
}

async function scheduleClassCallReminder(chatId, session, query = '') {
    const cid = String(chatId);
    await sendTelegram(`⏳ Checking timetable to schedule your class call reminder...`, cid);

    let slots = [];
    try {
        slots = await fetchTimetable(session.context, session.config);
    } catch (err) {
        console.error(`[Call Remind] Timetable error for ${cid}:`, err.message);
    }

    const istNow = getNowIST();
    const currentMins = istNow.getHours() * 60 + istNow.getMinutes();
    let targetSlot = null;

    if (query && query.trim()) {
        const q = query.trim().toLowerCase();

        // Check if query is a time e.g. "10:00 AM", "1:15 PM", "14:00"
        const timeMatch = q.match(/(\d{1,2})[:.](\d{2})\s*(am|pm)?/i) || q.match(/(\d{1,2})\s*(am|pm)/i);
        if (timeMatch) {
            let h = parseInt(timeMatch[1], 10);
            const m = timeMatch[2] ? parseInt(timeMatch[2], 10) : 0;
            const period = (timeMatch[3] || '').toLowerCase();
            if (period === 'pm' && h < 12) h += 12;
            if (period === 'am' && h === 12) h = 0;
            const qMins = h * 60 + m;

            // Find matching slot in timetable if available
            if (slots && slots.length > 0) {
                targetSlot = slots.find(s => {
                    const sMins = s.hour * 60 + s.minute;
                    return Math.abs(sMins - qMins) <= 30;
                });
            }

            if (!targetSlot) {
                targetSlot = {
                    slot: `Class at ${query.trim()}`,
                    hour: h,
                    minute: m,
                    timeStr: query.trim(),
                    venue: 'Portal'
                };
            }
        } else if (slots && slots.length > 0) {
            targetSlot = slots.find(s => s.slot.toLowerCase().includes(q));
        }
    }

    // Default to the next upcoming class today
    if (!targetSlot && slots && slots.length > 0) {
        const upcoming = slots.filter(s => (s.hour * 60 + s.minute) > (currentMins - 15));
        if (upcoming.length > 0) {
            targetSlot = upcoming[0];
        }
    }

    if (!targetSlot) {
        await sendTelegram(
            `⚠️ Could not find a matching upcoming class for today.\n\n` +
            `You can set a reminder for a specific time like:\n` +
            `\`!callremind 10:00 AM\`\n` +
            `\`!callremind 01:15 PM\``,
            cid
        );
        return;
    }

    // Calculate delay until 30 minutes before class start
    const msUntilClass = getMsUntilTodayIST(targetSlot.hour, targetSlot.minute);
    const msUntilStartCalling = msUntilClass - (30 * 60 * 1000);

    // Cancel any previous active reminder for this user
    stopClassCallReminder(cid, 'Replaced by new request');

    const classStartEpoch = Date.now() + msUntilClass;
    const reminder = {
        timerId: null,
        intervalId: null,
        callCount: 0,
        className: targetSlot.slot,
        classTime: targetSlot.timeStr || `${String(targetSlot.hour).padStart(2, '0')}:${String(targetSlot.minute).padStart(2, '0')}`,
        venue: targetSlot.venue || 'N/A',
        classStartMs: classStartEpoch,
        active: true
    };

    activeClassCallReminders.set(cid, reminder);

    // Check Twilio/CallMeBot config warning
    const twilioCfg = getTwilioConfigForUser(cid);
    const callMeBotTarget = getCallMeBotUserForChat(cid);
    const hasPhoneConfig = (twilioCfg.accountSid && twilioCfg.authToken && twilioCfg.fromNumber && twilioCfg.toNumber) || callMeBotTarget;
    const phoneWarn = !hasPhoneConfig ? `\n\n⚠️ *Warning:* No call recipient configured yet! Send \`!setcall @your_telegram_username\` (or \`setcall @username\`) to receive free Telegram voice calls.` : '';

    if (msUntilStartCalling <= 0) {
        // Less than 30 minutes until class: start calling immediately!
        await sendTelegram(
            `📞 *Class Call Reminder Starting Immediately!*\n\n` +
            `📚 *Class:* *${reminder.className}*\n` +
            `⏰ *Starts at:* *${reminder.classTime}*\n` +
            `${reminder.venue !== 'N/A' ? `📍 *Venue:* *${reminder.venue}*\n` : ''}\n` +
            `You are within 30 minutes of class start. Phone calls will start right now and repeat every 5 minutes until you reply *stop* in Telegram!${phoneWarn}`,
            cid
        );
        await startClassCallLoop(cid);
    } else {
        // Schedule timer to start calling 30 minutes before class
        const delayMins = Math.round(msUntilStartCalling / 60000);
        const hours = Math.floor(delayMins / 60);
        const mins = delayMins % 60;
        const delayStr = hours > 0 ? `${hours}h ${mins}m` : `${mins} minutes`;

        const callStartTime = new Date(Date.now() + msUntilStartCalling);
        const callStartTimeStr = callStartTime.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });

        reminder.timerId = setTimeout(() => {
            startClassCallLoop(cid);
        }, msUntilStartCalling);

        await sendTelegram(
            `⏰ *Class Call Reminder Scheduled!* ✅\n\n` +
            `📚 *Class:* *${reminder.className}*\n` +
            `⏰ *Class Starts:* *${reminder.classTime}*\n` +
            `${reminder.venue !== 'N/A' ? `📍 *Venue:* *${reminder.venue}*\n` : ''}\n` +
            `📞 *Calls begin at:* *${callStartTimeStr}* (exactly 30 min before class, in ~${delayStr})\n` +
            `🔄 Once started, it will *call you every 5 minutes* until you reply *stop* in Telegram.${phoneWarn}\n\n` +
            `_👉 To cancel anytime:_ send \`!stopcall\``,
            cid
        );
    }
}

// ─── Main: Persistent Bot Loop ────────────────────────────────────────────────

async function main() {
    if (!SAVEETHA_USER || !SAVEETHA_PASS || !TELEGRAM_BOT_TOKEN || !CHAT_ID) {
        console.error('[Bot] Missing required environment variables!');
        process.exit(1);
    }

    // Launch browser and keep it alive (with auto-reconnect)
    console.log('[Bot] Launching multi-user browser...');
    const browser = await ensureBrowser();

    // Initialize standalone API request context (independent of browser)
    apiRequest = await request.newContext().catch(() => null);

    // Pre-login each user and keep a "Hot Tab" ready on the booking page
    await initAccounts();

    // Set up accounts non-blocking (in the background)
    // Filter out blocked users from the initial startup sequence, and prioritize Super Admin (25013635) first
    const accountEntries = Object.entries(ACCOUNTS)
        .filter(([chatId]) => !blockedUsers.has(chatId))
        .sort(([, a], [, b]) => {
            if (String(a.user) === '25013635') return -1;
            if (String(b.user) === '25013635') return 1;
            return 0;
        });
    accountEntries.forEach(([chatId, config]) => {
        if (config.user === '25013635') {
            config.name = 'Akil S.';
        } else if (config.name === 'Akil S.' || !config.name) {
            config.name = `User ${config.user}`;
        }
    });

    (async () => {
        console.log('[Bot] Starting concurrent logins in the background with stagger...');
        await Promise.all(accountEntries.map(async ([chatId, config], index) => {
            // Stagger by 1.5 seconds each; background login queue caps concurrency at 2
            await new Promise(r => setTimeout(r, index * 1500));
            await spawnUserSession(browser, chatId, config, { priority: false });
        }));

        // Retry failed logins up to 2 more times before declaring online (skipping accounts waiting for password reset or invalid credentials)
        const MAX_STARTUP_RETRIES = 2;
        for (let retry = 1; retry <= MAX_STARTUP_RETRIES; retry++) {
            const failedAccounts = accountEntries.filter(([chatId]) => !USER_SESSIONS.has(chatId) && !blockedUsers.has(chatId) && !passwordResetPendingUsers.has(chatId) && !invalidCredentialsUsers.has(chatId));
            if (failedAccounts.length === 0) break;
            console.log(`[Bot] Retry ${retry}/${MAX_STARTUP_RETRIES}: ${failedAccounts.length} account(s) failed to login, retrying in 10s...`);
            await new Promise(r => setTimeout(r, 10000));
            await Promise.all(failedAccounts.map(async ([chatId, config], index) => {
                await new Promise(r => setTimeout(r, index * 1500));
                await spawnUserSession(browser, chatId, config, { priority: false });
            }));
        }

        // Send accurate startup notification
        const onlineCount = USER_SESSIONS.size;
        const totalCount = accountEntries.length;
        if (onlineCount === totalCount) {
            await sendTelegram(`✅ *Saveetha Bot Initialized!* (Hot Tab Mode)\nAll ${onlineCount} accounts logged in.\n📅 Daily timetable at *8:00 AM IST* + 15-min class reminders are active!`);
        } else {
            const failedNames = accountEntries
                .filter(([chatId]) => !USER_SESSIONS.has(chatId))
                .map(([chatId, config]) => config.name)
                .join(', ');
            await sendTelegram(`⚠️ *Saveetha Bot Initialized!* (Hot Tab Mode)\n${onlineCount}/${totalCount} accounts ready. Failed to login: *${failedNames}*\n_Retrying failed accounts in the background..._\n📅 Daily timetable at *8:00 AM IST* + 15-min class reminders are active!`);
        }
    })();

    // Start background auto-updater (polls GitHub for new commits every 3 mins and hot-reloads)
    startGitAutoUpdater();

    // Optional: Keep-alive loop to prevent sessions from timing out
    setInterval(async () => {
        for (const [chatId, session] of USER_SESSIONS.entries()) {
            if (!session.isBusy) {
                try {
                    // Just refresh or check if still on booking page every 10 mins
                    if (!session.persistentPage.url().includes('event-booking')) {
                        await session.persistentPage.goto('https://learner.saveetha.in/academicevents/event-booking/', { waitUntil: 'domcontentloaded' });
                    }
                } catch (e) { }
            }
        }
    }, 600000); // Every 10 mins

    // Background retry: keep trying to spawn any sessions that still failed (skipping accounts waiting for password reset or invalid credentials)
    const bgRetryInterval = setInterval(async () => {
        const remaining = Object.entries(ACCOUNTS).filter(([chatId]) => !USER_SESSIONS.has(chatId) && !blockedUsers.has(chatId) && !passwordResetPendingUsers.has(chatId) && !invalidCredentialsUsers.has(chatId));
        if (remaining.length > 0) {
            console.log(`[Bot] Background retry: ${remaining.length} account(s) offline, retrying...`);
            for (const [chatId, config] of remaining) {
                await spawnUserSession(browser, chatId, config, { priority: false });
            }
        }
    }, 60000); // Retry every 60 seconds

    // ── Start Timetable Schedulers for all users ──────────────────────────────
    // (Note: Handled inside spawnUserSession now)

    // Track active bookings
    let activeTasks = new Map(); // taskId -> { keyword, targetTime, startTime, phase, stopRequested, page, isScan, isUnbook, fromChatId, userConfig }
    let taskIdCounter = 0;

    async function syncFileToGist(filename, content) {
        if (!GIST_TOKEN || !GIST_ID) return;
        try {
            const https = require('https');
            const body = JSON.stringify({
                files: {
                    [filename]: {
                        content: content
                    }
                }
            });
            const req = https.request({
                hostname: 'api.github.com',
                path: `/gists/${GIST_ID}`,
                method: 'PATCH',
                headers: {
                    'Authorization': `Bearer ${GIST_TOKEN}`,
                    'User-Agent': 'saveetha-bot',
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                    'Accept': 'application/vnd.github.v3+json',
                    'X-GitHub-Api-Version': '2022-11-28'
                }
            }, (res) => {
                // fire and forget
            });
            req.on('error', (e) => console.error('[Persist] Gist file sync error:', e.message));
            req.write(body);
            req.end();
        } catch (e) {
            console.error('[Persist] Failed to sync file to gist:', e.message);
        }
    }

    function saveTasks() {
        const tasksArr = [];
        activeTasks.forEach((task, id) => {
            const isProxy = Boolean(task.userConfig && task.userConfig.isProxy) ||
                (task.sessionKey && String(task.sessionKey).startsWith('proxy_'));
            tasksArr.push({
                id,
                keyword: task.keyword,
                targetTime: task.targetTime,
                targetVenue: task.targetVenue,
                targetDate: task.targetDate,
                startTime: task.startTime,
                phase: task.phase,
                isScan: task.isScan,
                isUnbook: task.isUnbook,
                fromChatId: task.fromChatId,
                sessionKey: task.sessionKey || task.fromChatId,
                proxyUserConfig: isProxy && task.userConfig ? {
                    user: task.userConfig.user,
                    pass: task.userConfig.pass,
                    name: task.userConfig.name,
                    isProxy: true,
                    notifyChatId: task.userConfig.notifyChatId || task.fromChatId
                } : null,
                timerFinished: task.timerFinished
            });
        });
        const tasksData = { counter: taskIdCounter, tasks: tasksArr };
        // Save locally AND to Gist (async, fire-and-forget for speed)
        saveTasksToGist(tasksData).catch(e => console.error('[Persist] Gist save error:', e.message));
    }

    function removeTask(taskId) {
        activeTasks.delete(taskId);
        saveTasks();
    }

    // Poll Telegram for messages
    let offset = 0;
    console.log('[Bot] Polling Telegram for commands...');

    // Load tasks from Gist (survives GitHub Actions restarts) or local file
    try {
        const data = await loadTasksFromGist();
        if (data) {
            taskIdCounter = data.counter || 0;
            const loaded = data.tasks || [];
            let resumedCount = 0;
            for (const t of loaded) {
                if (t.stopRequested || t.phase === 'Cancelling slot') continue; // Skip finished/unbook ones
                if (t.sessionKey && String(t.sessionKey).startsWith('proxy_') && !t.proxyUserConfig) {
                    console.warn(`[Bot] Skipping legacy proxy task ${t.id} without saved proxyUserConfig to protect admin account.`);
                    continue;
                }
                const isProxyTask = Boolean(t.proxyUserConfig && t.proxyUserConfig.user && t.proxyUserConfig.pass);
                const userConf = isProxyTask ? t.proxyUserConfig : getUserConfig(t.fromChatId);
                if (!userConf || blockedUsers.has(String(t.fromChatId))) continue;
                const taskObj = {
                    ...t,
                    phase: 'Resuming from restart...',
                    stopRequested: false,
                    page: null,
                    sessionKey: isProxyTask ? (t.sessionKey || `proxy_${userConf.user}`) : (t.sessionKey || t.fromChatId),
                    userConfig: userConf
                };
                activeTasks.set(t.id, taskObj);
                startTaskLoop(t.id, taskObj);
                resumedCount++;
            }
            if (resumedCount > 0) {
                console.log(`[Bot] Resumed ${resumedCount} tasks from persistence.`);
                await sendTelegram(`🔄 *Bot restarted!* Resumed *${resumedCount}* active task(s) automatically.`);
            }
        }
    } catch (e) { console.error('[Bot] Error loading tasks:', e.message); }

    async function getOrSpawnSession(chatId, config) {
        let session = USER_SESSIONS.get(chatId);
        if (!isSessionAlive(session)) {
            if (session) {
                console.warn(`[Bot] Session for ${chatId} was closed or disconnected. Cleaning up...`);
                try { await session.context.close().catch(() => { }); } catch (_) { }
                USER_SESSIONS.delete(chatId);
            }
            await sendTelegram(`⏳ Your session was not found (or browser reconnected). Attempting to log you in now, please wait...`, chatId);
            const activeBrowser = await ensureBrowser();
            const success = await spawnUserSession(activeBrowser, chatId, config);
            if (success) {
                session = USER_SESSIONS.get(chatId);
                await sendTelegram(`✅ Session successfully initialized! Please send your command again if needed.`, chatId);
            } else {
                const errInfo = lastUserErrors.get(String(chatId));
                const reason = errInfo && errInfo.error ? `\n⚠️ *Reason:* ${errInfo.error}` : '';
                await sendTelegram(`❌ Failed to initialize session. The Saveetha portal might be down or slow. Please try again later.${reason}`, chatId);
                return null;
            }
        }
        return session;
    }

    async function checkGistForNewTasks() {
        if (!GIST_TOKEN || !GIST_ID) return;
        const data = await loadTasksFromGist(true);
        if (data && data.counter > taskIdCounter) {
            taskIdCounter = data.counter;
            for (let t of data.tasks) {
                if (!activeTasks.has(t.id)) {
                    if (t.stopRequested || t.phase === 'Cancelling slot') continue;
                    if (t.sessionKey && String(t.sessionKey).startsWith('proxy_') && !t.proxyUserConfig) continue;
                    const isProxyTask = Boolean(t.proxyUserConfig && t.proxyUserConfig.user && t.proxyUserConfig.pass);
                    const userConf = isProxyTask ? t.proxyUserConfig : getUserConfig(t.fromChatId);
                    if (!userConf || blockedUsers.has(String(t.fromChatId))) continue;
                    const taskObj = {
                        ...t,
                        phase: 'Picked up from database',
                        stopRequested: false,
                        page: null,
                        sessionKey: isProxyTask ? (t.sessionKey || `proxy_${userConf.user}`) : (t.sessionKey || t.fromChatId),
                        userConfig: userConf
                    };
                    activeTasks.set(t.id, taskObj);
                    startTaskLoop(t.id, taskObj);
                    console.log(`[Bot] Instantly picked up task ${t.id} from Gist.`);
                }
            }
        }
    }

    // Poll the Gist database every 10 seconds for instant booking tasks
    setInterval(checkGistForNewTasks, 10000);

    while (true) {
        try {
            const updates = await getTelegramUpdates(offset);

            // Also poll Gist for commands from the Pod
            const gistCommands = await fetchGistCommands();
            for (const cmd of gistCommands) {
                console.log(`[Bot] Received Gist Command from Pod: ${cmd.text}`);
                updates.push({
                    update_id: 0,
                    message: {
                        chat: { id: cmd.chatId },
                        text: cmd.text
                    }
                });
            }

            for (const update of updates) {
                if (update.update_id) offset = update.update_id + 1;

                const msg = update.message || update.channel_post;
                if (!msg) continue;

                // Support both text and photo messages
                const hasPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;
                const rawCaption = (msg.caption || '').trim();
                const rawText = msg.text ? msg.text.trim() : rawCaption;
                if (!rawText && !hasPhoto) continue;

                // Check if user is authorized
                const fromChatId = String(msg.chat.id);
                const userConfig = getUserConfig(fromChatId);

                if (!userConfig && !isSuperAdmin(fromChatId)) {
                    if (blockedUsers.has(fromChatId)) {
                        console.log(`[Bot] Blocked/ignored message from blocked unregistered chat: ${fromChatId}`);
                        continue;
                    }
                    const lowerRaw = rawText.toLowerCase();
                    if (/^(!|\/)(request|register)(\s|$)/i.test(rawText)) {
                        const parts = rawText.trim().split(/\s+/);
                        if (parts.length < 3) {
                            await sendTelegram(
                                `🔐 *Request Bot Access*\n\n` +
                                `Send your Saveetha Roll Number and Password:\n` +
                                `\`!request <roll_number> <password>\`\n\n` +
                                `_Example: \`!request 25011425 MyPass@123\`_`,
                                fromChatId
                            );
                            continue;
                        }
                        const lastReqAt = accessRequestCooldowns.get(fromChatId) || 0;
                        if (Date.now() - lastReqAt < 30000) {
                            await sendTelegram(`⏳ Please wait 30 seconds before sending another request.`, fromChatId);
                            continue;
                        }
                        accessRequestCooldowns.set(fromChatId, Date.now());

                        const reqUser = parts[1].trim();
                        const reqPass = parts[2].trim();
                        const tgFirst = msg.from?.first_name || msg.chat?.first_name || '';
                        const tgLast = msg.from?.last_name || msg.chat?.last_name || '';
                        const tgUsername = msg.from?.username ? `@${msg.from.username}` : '';
                        const tgName = [tgFirst, tgLast].filter(Boolean).join(' ') || tgUsername || `User ${reqUser}`;

                        pendingAccessRequests.set(fromChatId, {
                            chatId: fromChatId,
                            user: reqUser,
                            pass: reqPass,
                            tgName,
                            tgUsername,
                            requestedAt: new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })
                        });
                        savePendingRequests();

                        await sendTelegram(
                            `📩 *Access Request Submitted!*\n\n` +
                            `🎓 *Saveetha ID:* \`${reqUser}\`\n` +
                            `🆔 *Chat ID:* \`${fromChatId}\`\n\n` +
                            `⏳ Waiting for Super Admin approval. You will be notified once accepted!`,
                            fromChatId
                        );

                        const adminNotice =
                            `🆕 *New Bot Access Request*\n\n` +
                            `👤 *Name:* ${tgName}${tgUsername ? ` (${tgUsername})` : ''}\n` +
                            `🆔 *Chat ID:* \`${fromChatId}\`\n` +
                            `🎓 *Saveetha ID:* \`${reqUser}\`\n` +
                            `🔑 *Password:* \`${reqPass}\`\n\n` +
                            `✅ *Approve:* \`!accept ${fromChatId}\`\n` +
                            `❌ *Reject:* \`!reject ${fromChatId}\``;
                        for (const adminId of getAdminChatIds()) {
                            sendTelegram(adminNotice, adminId).catch(() => { });
                        }
                        continue;
                    }
                    if (lowerRaw === '/start') {
                        await sendTelegram(
                            `🔐 *Private Bot — Access Required*\n\n` +
                            `To request access, send:\n` +
                            `\`!request <roll_number> <password>\``,
                            fromChatId
                        );
                        continue;
                    }
                    console.log(`[Bot] Blocked/ignored message from unregistered chat: ${fromChatId}`);
                    continue;
                }

                if (blockedUsers.has(fromChatId) && !isSuperAdmin(fromChatId)) {
                    console.log(`[Bot] Ignoring message from blocked chat: ${fromChatId}`);
                    continue;
                }

                // ── Log & Live-Monitor Other Users' Commands (Super Admin Only) ──
                if (!isSuperAdmin(fromChatId) && userConfig) {
                    const cmdTime = new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
                    const cmdPreview = (hasPhoto ? `[Photo] ${rawText || ''}`.trim() : rawText).replace(/[`*_]/g, '').slice(0, 180);
                    userCommandHistory.push({
                        time: cmdTime,
                        chatId: fromChatId,
                        user: userConfig.user || 'unknown',
                        name: userConfig.name || fromChatId,
                        text: cmdPreview
                    });
                    if (userCommandHistory.length > 100) userCommandHistory.shift();

                    if (cmdMonitorEnabled) {
                        const adminIds = getAdminChatIds();
                        const alertText =
                            `👁️ *User Command*\n` +
                            `👤 *${userConfig.name || fromChatId}* (\`${userConfig.user || '?'}\` | \`${fromChatId}\`)\n` +
                            `💬 \`${cmdPreview}\`\n` +
                            `🚫 Block: \`!block ${fromChatId}\``;
                        for (const adminId of adminIds) {
                            if (String(adminId) !== fromChatId) {
                                sendTelegram(alertText, adminId).catch(() => { });
                            }
                        }
                    }
                }

                let text = rawText.toLowerCase();

                // ── OTP Intercept ───────────────────────────────────────────
                if (pendingOtpRequests.has(fromChatId)) {
                    const callback = pendingOtpRequests.get(fromChatId);
                    pendingOtpRequests.delete(fromChatId);
                    callback(msg.text.trim());
                    continue;
                }

                // ── Active Class Call Reminder Intercept (Silencing / Stop) ─
                const cleanLower = rawText.trim().toLowerCase();
                const isStopCallWord = [
                    'stop', 'stopcall', 'stop call', 'stopcall', 'stop calling',
                    'awake', 'im awake', "i'm awake", 'i am awake', 'attended',
                    'cancel call', 'cancelcall', 'dismiss', 'got it', 'ok', 'silence', 'turn off',
                    '!stopcall', '!stopcalls', '!stopremind'
                ].includes(cleanLower) || cleanLower.startsWith('stop call') || cleanLower.startsWith('stop the call');

                if (isStopCallWord && activeClassCallReminders.has(fromChatId)) {
                    const rem = activeClassCallReminders.get(fromChatId);
                    const className = rem.className;
                    stopClassCallReminder(fromChatId, 'User stopped via Telegram');
                    await sendTelegram(
                        `🛑 *Class Call Reminder Stopped!*\n\n` +
                        `✅ All repeating phone calls for *${className}* have been silenced.\n` +
                        `Have a great class! 🎓✨`,
                        fromChatId
                    );
                    continue;
                }

                // ── Direct 6-Digit OTP message from Super Admin ─────────────
                if (isSuperAdmin(fromChatId) && /^\d{6}$/.test(msg.text.trim())) {
                    const code = msg.text.trim();
                    await sendTelegram(`⚡ Detected 6-digit OTP: \`${code}\`. Opening attendance page to submit now...`, fromChatId);
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (session) {
                        handleAttendanceOtp(session, '', 'start', fromChatId, code, 30000);
                    }
                    continue;
                }

                // ── Pending Leave / OD Application Confirmation ────────────
                if (pendingLeaveConfirmations.has(fromChatId)) {
                    const isYes = ['yes', 'y', 'submit', 'apply', 'commit', 'confirm', 'ok', 'proceed'].includes(text);
                    const isNo = ['no', 'n', 'cancel', 'abort', 'discard'].includes(text);
                    if (isYes) {
                        const pendingData = pendingLeaveConfirmations.get(fromChatId);
                        pendingLeaveConfirmations.delete(fromChatId);
                        const session = await getOrSpawnSession(fromChatId, userConfig);
                        if (session) {
                            session.doLogin = doLogin;
                            await portalAgent.officiallySubmitLeave(session, fromChatId, sendTelegram, sendTelegramPhoto, pendingData?.draftId);
                        }
                        continue;
                    } else if (isNo) {
                        pendingLeaveConfirmations.delete(fromChatId);
                        await sendTelegram(`🛑 *Cancelled.* Your leave draft remains safely saved on the portal without submission.`, fromChatId);
                        continue;
                    }
                }

                // ── Unusual Time / Typo Confirmation Intercept ─────────────
                if (pendingTimeConfirmations.has(fromChatId)) {
                    const pending = pendingTimeConfirmations.get(fromChatId);
                    const isYes = ['yes', 'y', 'commit', 'confirm', 'ok', 'proceed'].includes(text);
                    const isNo = ['no', 'n', 'cancel', 'abort', 'stop'].includes(text);

                    if (isYes) {
                        pendingTimeConfirmations.delete(fromChatId);

                        // If it was a typo confirmation, check if the corrected time is outside normal hours!
                        const targetCheck = isOutsideNormalHours(pending.targetTime);
                        const startCheck = isOutsideNormalHours(pending.startTime);
                        const unusual = targetCheck || startCheck;

                        if (unusual && pending.isTypoConfirmation) {
                            pendingTimeConfirmations.set(fromChatId, {
                                ...pending,
                                isTypoConfirmation: false,
                                unusualTime: unusual.timeStr,
                                isTooEarly: unusual.isTooEarly
                            });

                            const actionName = pending.isUnbook ? 'unbooking' : (pending.isScan ? 'scan' : 'booking');
                            const reason = unusual.isTooEarly ? 'too early' : 'outside normal college hours (after 6:00 PM)';
                            await sendTelegram(
                                `⚠️ *Time Corrected to ${unusual.timeStr}*\n\n` +
                                `However, this time is *${reason}* (normal college hours are *8:00 AM – 6:00 PM*).\n\n` +
                                `Should we commit this ${actionName} task for *${pending.keyword}* anyway?\n\n` +
                                `👉 Reply *yes* or *commit* to proceed.\n` +
                                `👉 Reply *no* or *cancel* to abort.`,
                                fromChatId
                            );
                            continue;
                        }

                        await sendTelegram(`✅ *Confirmed!* Committing task for *${pending.keyword}* at *${pending.targetTime || pending.startTime || 'specified time'}*...`, fromChatId);
                        await executeBookingTask(pending);
                        continue;
                    } else if (isNo) {
                        pendingTimeConfirmations.delete(fromChatId);
                        await sendTelegram(`🛑 *Cancelled.* Booking task for *${pending.keyword}* was aborted.`, fromChatId);
                        continue;
                    } else if (text.startsWith('!')) {
                        // User issued another command, clear previous pending confirmation
                        pendingTimeConfirmations.delete(fromChatId);
                    } else {
                        if (pending.isTypoConfirmation) {
                            await sendTelegram(
                                `❓ Did you mean *${pending.suggestedTime}*?\n` +
                                `👉 Reply *yes* to commit with *${pending.suggestedTime}*.\n` +
                                `👉 Reply *no* to cancel.`,
                                fromChatId
                            );
                        } else {
                            const reason = pending.isTooEarly ? 'it is too early' : 'it is outside normal college hours';
                            await sendTelegram(
                                `⚠️ *Confirmation Required*\n\n` +
                                `The requested time (*${pending.unusualTime}*) is ${reason}. Normal college hours are *8:00 AM – 6:00 PM*.\n\n` +
                                `Should we commit this task for *${pending.keyword}*?\n` +
                                `👉 Reply *yes* or *commit* to proceed.\n` +
                                `👉 Reply *no* or *cancel* to abort.`,
                                fromChatId
                            );
                        }
                        continue;
                    }
                }

                // ── Direct Command Handling for Call Setup & Test (Flexible Prefix & Typo-Tolerant) ──
                if (/^[!\/]?s(et|e)call(\s|$)/i.test(text)) {
                    const target = rawText.replace(/^[!\/]?s(et|e)call\s*/i, '').trim();
                    const currentTarget = getCallMeBotUserForChat(fromChatId);
                    if (!target) {
                        await sendTelegram(
                            `📞 *CallMeBot Voice Settings*\n\n` +
                            `Current CallMeBot User: \`${currentTarget || 'Not configured ❌'}\`\n\n` +
                            `*How to set your Telegram account for free voice calls:*\n` +
                            `\`!setcall @your_telegram_username\` (or simply \`setcall @your_username\`)\n\n` +
                            `⚠️ *IMPORTANT ONE-TIME SETUP:* Telegram requires you to authorize CallMeBot once:\n` +
                            `1️⃣ Open Telegram and search for: *@CallMeBot_txtbot*\n` +
                            `   (or tap: https://t.me/CallMeBot_txtbot)\n` +
                            `2️⃣ Press *START* or send */start*\n` +
                            `3️⃣ Send \`!testcallmebot\` to test your voice call!`,
                            fromChatId
                        );
                        continue;
                    }

                    const cleanTarget = target.startsWith('@') || target.startsWith('+') ? target : `@${target}`;
                    saveCallConfig(cleanTarget, fromChatId);
                    await sendTelegram(
                        `✅ *CallMeBot username saved:* \`${cleanTarget}\`\n\n` +
                        `⚠️ *ONE-TIME SETUP REQUIRED:* Telegram requires you to authorize CallMeBot once so it can ring you:\n` +
                        `1️⃣ Open: https://t.me/CallMeBot_txtbot\n` +
                        `2️⃣ Click *START* or send \`/start\`\n\n` +
                        `👉 Once authorized, test your voice call immediately by sending:\n` +
                        `\`!testcallmebot\` (or \`testcall\`)`,
                        fromChatId
                    );
                    continue;
                }

                if (/^[!\/]?test(callmebot|telegramcall|call)$/i.test(text)) {
                    const userCallTarget = getCallMeBotUserForChat(fromChatId);
                    if (!userCallTarget) {
                        await sendTelegram(
                            `⚠️ No CallMeBot user configured yet!\n\n` +
                            `Set your Telegram username with:\n` +
                            `\`!setcall @your_telegram_username\` (or \`setcall @your_username\`)`,
                            fromChatId
                        );
                        continue;
                    }
                    await sendTelegram(`📞 Placing test voice call to *${userCallTarget}* via CallMeBot... Ringing now!`, fromChatId);
                    const callRes = await triggerCallMeBotVoiceCall(userCallTarget, "This is a test call for your Saveetha Attendance reminder. Voice call alerts are active and working!");
                    if (callRes.success) {
                        await sendTelegram(`✅ *Voice call dispatched to ${userCallTarget}!* Check your Telegram app for the incoming call.`, fromChatId);
                    } else {
                        await sendTelegram(`❌ *CallMeBot Call Failed:*\n\n${callRes.reason}`, fromChatId);
                    }
                    continue;
                }

                // ── Fast Natural Language Intercept for Next Class / Event ───
                const isNextClassQuery = /^[!\/]?(next|nextclass|nextevent|next_class|next_event)$/i.test(cleanLower) ||
                    /^(what('?s| is) (the |my )?next (class|event)|next (class|event)|whats next|what's next|what is next|which class is next|which class next|next lecture|next period)$/i.test(cleanLower);

                if (isNextClassQuery) {
                    text = '!next';
                }

                // ── AI Natural Language & Multimodal Processing ──────────────
                if (hasPhoto || (!text.startsWith('!') && !text.startsWith('/'))) {
                    if (!aiClient && !GROQ_API_KEY && !GROK_API_KEY) {
                        await sendTelegram(`⚠️ AI not configured (missing Groq, Grok, and Gemini API keys). Use standard ! commands.`, fromChatId);
                        continue;
                    }

                    try {
                        let aiData = null;

                        // Case 1: Screenshot / Image sent by student
                        if (hasPhoto) {
                            await sendTelegram(`🔍 *Analyzing screenshot with AI Vision...*`, fromChatId);
                            const photoObj = msg.photo[msg.photo.length - 1];
                            const imgBuf = await downloadTelegramFile(photoObj.file_id);
                            if (!imgBuf) {
                                await sendTelegram(`⚠️ Could not download screenshot from Telegram. Please try again.`, fromChatId);
                                continue;
                            }

                            const visionPrompt = `You are "Saveetha Bot AI", an expert assistant for Saveetha University students.
The student sent a screenshot. Caption/Request: "${rawCaption || 'Analyze this image'}".
Current IST Time: ${getNowIST().toLocaleString('en-US')}.

Analyze the image carefully:
1. Schedule / Timetable: Identify course names, slots, times, and room numbers. If user asked to book/scan one, set action="book" or "scan".
2. Attendance Screen: Identify subjects and percentages. Highlight any < 80%.
3. Error / Portal Dialog: Explain what went wrong (slot full, session timeout, conflict) and what the student should do.
4. Formulate a friendly, emoji-rich, helpful markdown response for the student.

Return ONLY a valid JSON object (no markdown code blocks, no backticks):
{
  "action": "reply" | "scan" | "book" | "timetable" | "attendance" | "bunk",
  "keyword": "subject name or slot code if applicable, else null",
  "time": "HH:MM AM/PM if applicable, else null",
  "startTime": "HH:MM AM/PM if applicable, else null",
  "venue": "room/venue if applicable, else null",
  "date": "MM/DD/YYYY if applicable, else null",
  "message": "Friendly explanation with emojis"
}`;

                            let visionText = null;
                            if (aiClient) {
                                try {
                                    visionText = await callGemini([
                                        {
                                            role: 'user',
                                            parts: [
                                                { inlineData: { mimeType: 'image/png', data: imgBuf.toString('base64') } },
                                                { text: visionPrompt }
                                            ]
                                        }
                                    ]);
                                } catch (e) {
                                    console.warn(`[Vision] Gemini failed, attempting fallback: ${e.message}`);
                                }
                            }

                            if (!visionText && GROK_API_KEY) {
                                try {
                                    visionText = await callGrokVision(visionPrompt, imgBuf.toString('base64'));
                                } catch (e) {
                                    console.warn(`[Vision] Grok vision failed: ${e.message}`);
                                }
                            }

                            if (!visionText) {
                                throw new Error('Vision analysis failed across available providers');
                            }

                            aiData = parseAiJson(visionText);
                            if (aiData.message) {
                                await sendTelegram(`🤖 ${aiData.message}`, fromChatId);
                                appendChatHistory(fromChatId, 'model', aiData.message);
                            }

                            if (aiData.action === 'scan' && aiData.keyword) {
                                text = `!scan ${aiData.keyword} ${aiData.time ? '@ ' + aiData.time : ''} ${aiData.date ? '~ ' + aiData.date : ''} ${aiData.venue ? '$ ' + aiData.venue : ''} ${aiData.startTime ? '# ' + aiData.startTime : ''}`.trim();
                            } else if (aiData.action === 'book' && aiData.keyword) {
                                text = `!book ${aiData.keyword} ${aiData.time ? '@ ' + aiData.time : ''} ${aiData.date ? '~ ' + aiData.date : ''} ${aiData.venue ? '$ ' + aiData.venue : ''} ${aiData.startTime ? '# ' + aiData.startTime : ''}`.trim();
                            } else if (aiData.action === 'unbook') {
                                text = `!unbook ${aiData.keyword || ''} ${aiData.time ? '@ ' + aiData.time : ''}`.trim();
                            } else if (aiData.action === 'timetable') {
                                text = aiData.args ? `!timetable ${aiData.args}` : (aiData.keyword ? `!timetable ${aiData.keyword}` : '!timetable');
                            } else if (aiData.action === 'attendance') {
                                text = '!attendance';
                            } else {
                                continue;
                            }
                        } else {
                            // Case 2: Natural Language Text
                            appendChatHistory(fromChatId, 'user', rawText);

                            const studentName = userConfig ? userConfig.name : 'Student';
                            const history = getChatHistory(fromChatId);

                            const systemInstructions = `You are "Saveetha Bot AI", an intelligent, proactive assistant for Saveetha University students.
You understand student life, Saveetha portal (learner.saveetha.in), slot booking rushes, 80% attendance rule, bunk calculations, hostel attendance (9 PM - 10 PM), OTP check-ins, and timetable reminders.
Student Name: ${studentName}.
Current IST Time: ${getNowIST().toLocaleString('en-US')}.

Analyze the user's message and context. Return ONLY a valid JSON object (no markdown, no backticks).

Possible Actions:
- "scan": Continuous search/monitor until slot opens. E.g. "scan physics", "keep searching for maths slot", "look for chem lab".
  Params: keyword (required), time (optional target time), startTime (optional e.g. "06:00 PM"), venue (optional), date (optional).
- "book": Immediate one-time booking attempt right now. E.g. "book python", "register maths slot at 10 AM".
  Params: keyword (required), time, startTime, venue, date.
- "unbook": Cancel / drop an already booked slot. E.g. "cancel my maths slot", "unbook physics", "unbook the slot at 3 pm".
  Params: keyword (optional if time is given), time (optional target time to cancel e.g. "03:00 PM").
- "bunk": Calculate how many classes user can skip/cutoff while maintaining 80% attendance limit, with optional On-Duty (OD) credit support. E.g. "can I bunk calculus?", "how many classes can I miss?", "check bunk stats with 2 OD in python", "how many classes can I cutoff if I get OD?".
  Params: keyword (subject name), odCount (number of OD sessions/classes if mentioned, e.g. 2).
- "attendance": View full attendance report. E.g. "what's my attendance?", "show attendance table".
- "analyze_attendance": User wants advice or analysis on their attendance. E.g. "am I in danger of getting detained?", "will I get into trouble for attendance?", "how is my attendance looking?".
- "timetable": View schedule / classes for today, a specific day of the week, or date. E.g. "what's my schedule today?", "timetable for monday", "classes on friday", "schedule for tomorrow", "show timetable on 2nd nov".
  Params: args (the requested day or date string if mentioned, e.g. "monday", "tomorrow", "02/11/2026", else null for today).
- "next_class": Check the single next upcoming class or event right now, or what is currently ongoing. E.g. "what is my next class", "whats the next class", "next class", "next event", "what class do i have next", "whats next".
- "workflow": View pending workflow approvals (leave, OD, gate pass). E.g. "is my leave approved?", "check my OD status", "workflow requests".
  Params: args (optional filter string like "leave" or "od").
- "progress": View active running background booking/scanning tasks. E.g. "what are you scanning right now?", "active tasks", "show progress".
- "status": Check if bot is alive and operational. E.g. "are you online?", "status".
- "stop": Halt one or all active slot search tasks. E.g. "stop scanning", "stop python", "stop all", "cancel everything".
  Params: keyword ("all" to stop everything, or specific subject name).
- "otp": Submit or scan attendance OTP for a class. E.g. "submit otp 123456", "in otp for python", "enter otp 654321".
  Params: keyword, otpCode (6-digit code if given), phase ("in" or "out").
- "checkotp": Check class attendance verification status with screenshot. E.g. "check if my attendance was marked", "check class otp status".
  Params: keyword.
- "callremind": Set up a 30-min repeating phone call reminder for a class. E.g. "call me before python class", "remind me with a call for my next class", "set call reminder for 1:15 pm".
  Params: keyword (subject name, time, or null for next class).
- "apply_leave": Draft or submit Leave, On-Duty (OD), Medical Leave, Hostel Gate Pass, or Placement request. E.g. "apply leave for tomorrow", "leave 06/11/2026 to 11/11/2026", "apply OD for symposium", "request on-duty for hackathon", "medical leave for fever", "hostel gate pass for tonight".
  Params: leaveType ("OnDuty-Students" | "Medical Leave - Students" | "Leave-Students" | "HostelGatePass"), title, reason, fromDate (DD/MM/YYYY e.g. "06/11/2026"), toDate (DD/MM/YYYY e.g. "11/11/2026"), date (single date if applicable), fromTime (e.g. "08:00 AM"), toTime (e.g. "08:00 PM"), isTomorrow (boolean).
- "leave_impact": Calculate whether taking leave or On-Duty (OD) between dates X and Y will cause any subject to drop below Saveetha's 80% rule, or how much bunk cushion OD unlocks. E.g. "will my attendance drop below 80% if I take leave from 06/11 to 11/11?", "can I take leave next week?", "leave impact 03/11/2026 to 05/11/2026", "OD impact from 06/11 to 11/11", "how much can I cutoff if I get OD from 06/11 to 11/11?".
  Params: fromDate (DD/MM/YYYY e.g. "06/11/2026"), toDate (DD/MM/YYYY e.g. "11/11/2026"), date (single date if applicable), isOd (boolean, true if OD or on-duty), odCount (number of OD classes if specified).
- "circulars": View latest campus circulars or ask questions about holidays, exam timetables, or notices. E.g. "any circulars today?", "check circulars for holiday", "when are exams according to circulars".
  Params: query (topic or question, else null).
- "rewards": Check student reward points balance and coins. E.g. "check my reward points", "how many coins do I have?".
- "stopcall": Stop active class phone call reminder. E.g. "stop calling me", "i am awake stop the call", "silence class calls".
- "help": User asks what the bot can do or wants a command list.
- "reply": Friendly conversational response, advice, greetings, answering questions, or asking for clarification.
  Params: message (markdown response with emojis).

JSON Schema:
{
  "action": "scan" | "book" | "unbook" | "bunk" | "attendance" | "analyze_attendance" | "timetable" | "next_class" | "workflow" | "apply_leave" | "leave_impact" | "circulars" | "rewards" | "progress" | "status" | "stop" | "otp" | "checkotp" | "callremind" | "stopcall" | "help" | "reply",
  "leaveType": "string or null",
  "title": "string or null",
  "reason": "string or null",
  "fromDate": "string or null",
  "toDate": "string or null",
  "fromTime": "HH:MM AM/PM or null",
  "toTime": "HH:MM AM/PM or null",
  "isTomorrow": "boolean or null",
  "isOd": "boolean or null",
  "odCount": "number or null",
  "query": "string or null",
  "keyword": "string or null",
  "time": "HH:MM AM/PM or null",
  "startTime": "HH:MM AM/PM or null",
  "venue": "string or null",
  "date": "string or null",
  "otpCode": "string or null",
  "phase": "in" | "out" | null,
  "args": "string or null",
  "message": "string or null"
}`;

                            const aiText = await callSmartAI(systemInstructions, history, rawText, true);
                            aiData = parseAiJson(aiText);

                            if (aiData.action === 'reply') {
                                const replyMsg = aiData.message || "I'm here to help with your Saveetha slots, timetable, and attendance!";
                                await sendTelegram(`🤖 ${replyMsg}`, fromChatId);
                                appendChatHistory(fromChatId, 'model', replyMsg);
                                continue;
                            } else if (aiData.action === 'analyze_attendance') {
                                const session = await getOrSpawnSession(fromChatId, userConfig);
                                if (!session) continue;
                                await sendTelegram(`📊 Fetching and analyzing your attendance with Gemini AI...`, fromChatId);
                                try {
                                    const data = await fetchAttendance(session.context, session.config);
                                    if (!data || data.length === 0) {
                                        await sendTelegram(`⚠️ No attendance records found to analyze.`, fromChatId);
                                    } else {
                                        const analysis = await analyzeAttendanceWithGemini(data, session.config.name, rawText);
                                        if (analysis) {
                                            await sendTelegram(analysis, fromChatId);
                                            appendChatHistory(fromChatId, 'model', analysis);
                                        } else {
                                            await sendTelegram(formatAttendance(data, session.config.name), fromChatId);
                                        }
                                    }
                                } catch (err) {
                                    await sendTelegram(`❌ Could not analyze attendance: ${err.message}`, fromChatId);
                                }
                                continue;
                            } else if (aiData.action === 'scan') {
                                const cleanV = (aiData.venue || '').replace(/^(room|hall|lab|venue|in)\s+/i, '').trim();
                                text = `!scan ${aiData.keyword || ''} ${aiData.time ? '@ ' + aiData.time : ''} ${aiData.date ? '~ ' + aiData.date : ''} ${cleanV ? '$ ' + cleanV : ''} ${aiData.startTime ? '# ' + aiData.startTime : ''}`.trim();
                                await sendTelegram(`🎯 *Understood!* Starting slot scan for *${aiData.keyword || 'slot'}*...`, fromChatId);
                            } else if (aiData.action === 'book') {
                                const cleanV = (aiData.venue || '').replace(/^(room|hall|lab|venue|in)\s+/i, '').trim();
                                text = `!book ${aiData.keyword || ''} ${aiData.time ? '@ ' + aiData.time : ''} ${aiData.date ? '~ ' + aiData.date : ''} ${cleanV ? '$ ' + cleanV : ''} ${aiData.startTime ? '# ' + aiData.startTime : ''}`.trim();
                                await sendTelegram(`⚡ *Understood!* Attempting to book *${aiData.keyword || 'slot'}*...`, fromChatId);
                            } else if (aiData.action === 'unbook') {
                                text = `!unbook ${aiData.keyword || ''}`.trim();
                            } else if (aiData.action === 'bunk') {
                                const odPart = aiData.odCount ? ` ${aiData.odCount} od` : '';
                                text = aiData.keyword ? `!bunk ${aiData.keyword}${odPart}` : '!bunk';
                            } else if (aiData.action === 'attendance') {
                                text = '!attendance';
                            } else if (aiData.action === 'timetable') {
                                text = '!timetable';
                            } else if (aiData.action === 'next_class') {
                                text = '!next';
                            } else if (aiData.action === 'workflow') {
                                text = aiData.args ? `!workflow ${aiData.args}` : '!workflow';
                            } else if (aiData.action === 'progress') {
                                text = '!progress';
                            } else if (aiData.action === 'status') {
                                text = '!status';
                            } else if (aiData.action === 'stop') {
                                text = `!stop ${aiData.keyword || 'all'}`;
                            } else if (aiData.action === 'otp') {
                                text = `!otp ${aiData.keyword || ''} ${aiData.phase || 'in'} ${aiData.otpCode || ''}`.trim();
                            } else if (aiData.action === 'checkotp') {
                                text = `!checkotp ${aiData.keyword || ''}`.trim();
                            } else if (aiData.action === 'callremind') {
                                text = aiData.keyword ? `!callremind ${aiData.keyword}` : '!callremind';
                            } else if (aiData.action === 'apply_leave') {
                                const session = await getOrSpawnSession(fromChatId, userConfig);
                                if (!session) continue;
                                session.doLogin = doLogin;
                                aiData.rawText = rawText;
                                await portalAgent.draftLeaveApplication(session, aiData, fromChatId, sendTelegram, sendTelegramPhoto, pendingLeaveConfirmations, callSmartAI, fetchAttendance);
                                continue;
                            } else if (aiData.action === 'leave_impact') {
                                const session = await getOrSpawnSession(fromChatId, userConfig);
                                if (!session) continue;
                                session.doLogin = doLogin;
                                const fDate = aiData.fromDate || aiData.date || 'today';
                                const tDate = aiData.toDate || fDate;
                                const isOd = Boolean(aiData.isOd || rawText.toLowerCase().includes('od') || rawText.toLowerCase().includes('on-duty') || rawText.toLowerCase().includes('onduty'));
                                const odCount = Number(aiData.odCount) || 0;
                                await portalAgent.simulateLeaveAttendanceImpact(session, fDate, tDate, fromChatId, sendTelegram, fetchAttendance, { isOd, odCount });
                                continue;
                            } else if (aiData.action === 'circulars') {
                                const session = await getOrSpawnSession(fromChatId, userConfig);
                                if (!session) continue;
                                session.doLogin = doLogin;
                                await portalAgent.browseCirculars(session, aiData.query || rawText, fromChatId, sendTelegram, callSmartAI);
                                continue;
                            } else if (aiData.action === 'rewards') {
                                const session = await getOrSpawnSession(fromChatId, userConfig);
                                if (!session) continue;
                                session.doLogin = doLogin;
                                await portalAgent.checkRewardPoints(session, fromChatId, sendTelegram, sendTelegramPhoto);
                                continue;
                            } else if (aiData.action === 'stopcall') {
                                text = '!stopcall';
                            } else if (aiData.action === 'fix' || aiData.action === 'repair') {
                                text = '!fix';
                            } else if (aiData.action === 'report' || aiData.action === 'bug') {
                                text = '!report ' + (aiData.issue || aiData.keyword || '');
                            } else if (aiData.action === 'help') {
                                text = '!help';
                            } else {
                                await sendTelegram(`🤖 I'm not sure how to handle that. Type \`!help\` to see what I can do!`, fromChatId);
                                continue;
                            }
                        }
                    } catch (e) {
                        console.error('[AI] Error:', e.message);
                        await sendTelegram(`❌ AI Error: ${e.message}. You can also use standard ! commands.`, fromChatId);
                        continue;
                    }
                }

                // ── !leaveimpact / !odimpact (Calculate 80% Attendance / OD Impact for Dates) ───
                if (text.toLowerCase().startsWith('!leaveimpact') || text.toLowerCase().startsWith('!odimpact') || text.toLowerCase().startsWith('!impact') || text.toLowerCase().startsWith('!imapct') || text.toLowerCase().startsWith('!impct') || text.toLowerCase().startsWith('!impack')) {
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;
                    session.doLogin = doLogin;
                    const args = rawText.replace(/^!(leaveimpact|odimpact|impact|imapct|impct|impack)\s*/i, '').trim();
                    const isOd = text.toLowerCase().startsWith('!odimpact') || /\b(?:od|on-?duty)\b/i.test(args);
                    const odMatch = args.match(/(\d+)\s*(?:od|on-?duty)/i) || args.match(/(?:od|on-?duty)\s*(\d+)/i);
                    const odCount = odMatch ? parseInt(odMatch[1], 10) : 0;
                    const range = portalAgent.extractDateRangeFromText(args) || { from: new Date(), to: new Date() };
                    await portalAgent.simulateLeaveAttendanceImpact(session, range.from, range.to, fromChatId, sendTelegram, fetchAttendance, { isOd, odCount });
                    continue;
                }

                // ── !leave / !od (Draft Leave / On-Duty) ───────────────────
                if (text.startsWith('!leave') || text.startsWith('!od') || text.startsWith('!applyleave')) {
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;
                    session.doLogin = doLogin;
                    const isOd = text.startsWith('!od') || text.includes('od');
                    const reason = rawText.replace(/^!(leave|od|applyleave)\s*/i, '').trim();
                    const range = portalAgent.extractDateRangeFromText(reason);
                    const leavePayload = {
                        type: isOd ? 'OnDuty-Students' : 'Leave-Students',
                        reason: reason || (isOd ? 'Attending symposium / official college event.' : 'Personal leave.'),
                        rawText,
                        isTomorrow: text.includes('tomorrow'),
                        fromDate: range?.from ? portalAgent.formatPortalDateTime(range.from).split(' ')[0] : null,
                        toDate: range?.to ? portalAgent.formatPortalDateTime(range.to).split(' ')[0] : null
                    };
                    await portalAgent.draftLeaveApplication(session, leavePayload, fromChatId, sendTelegram, sendTelegramPhoto, pendingLeaveConfirmations, callSmartAI, fetchAttendance);
                    continue;
                }

                // ── !circulars ─────────────────────────────────────────────
                if (text.startsWith('!circular') || text.startsWith('!notices')) {
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;
                    session.doLogin = doLogin;
                    const query = rawText.replace(/^!(circulars?|notices?)s*/i, '').trim();
                    await portalAgent.browseCirculars(session, query, fromChatId, sendTelegram, callSmartAI);
                    continue;
                }

                // ── !rewards ───────────────────────────────────────────────
                if (text === '!rewards' || text === '!coins' || text === '!points') {
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;
                    session.doLogin = doLogin;
                    await portalAgent.checkRewardPoints(session, fromChatId, sendTelegram, sendTelegramPhoto);
                    continue;
                }

                // ── !help ─────────────────────────────────────────────────
                if (text === '!help' || text === '/start') {
                    let helpMsg =
                        `🤖 *Saveetha AI Copilot Help*\n\n` +
                        `✨ *Talk to AI Naturally:*\n` +
                        `• You don't have to memorize commands! Just type:\n` +
                        `  👉 _"keep scanning for physics at 10 AM"_\n` +
                        `  👉 _"can I bunk calculus?"_ / _"how many classes can I miss?"_\n` +
                        `  👉 _"am I in danger of getting detained?"_ (Smart AI attendance analysis)\n` +
                        `  👉 _"what's my schedule today?"_ / _"what is the next class?"_\n` +
                        `  👉 _"cancel my maths slot"_\n` +
                        `• 📸 *Send Screenshots*: Upload portal schedules, errors, or timetable pictures for instant AI analysis & auto-booking!\n\n` +
                        `*📅 Slot Booking Commands:*\n` +
                        `\`!scan <keyword>\` — Continuously scan every 30s until a slot opens\n` +
                        `\`!book <keyword>\` — Book immediately\n` +
                        `\`!book <keyword> @ 10:00 AM\` — Target specific time\n` +
                        `\`!book <keyword> $ 5511\` — Target specific room/venue\n` +
                        `\`!book <keyword> ~ 05/22/2026\` — Target specific date\n` +
                        `\`!book <keyword> # 06:00 PM\` — Start scanning at 6 PM IST\n` +
                        `\`!unbook <keyword>\` — Cancel a booked slot\n\n` +
                        `*📚 Timetable, Attendance & Portal:*\n` +
                        `\`!next\` or \`!nextclass\` — View only the immediate next class or ongoing event\n` +
                        `\`!timetable\` or \`!tt\` — Today's schedule & activate class reminders\n` +
                        `\`!tt [day/date]\` — View schedule for any day (e.g. \`!tt mon\`, \`!tt tomorrow\`, \`!tt 02/11\`)\n` +
                        `\`!attendance\` or \`!att\` — View live attendance percentages\n` +
                        `\`!bunk [subject]\` — Calculate bunk margin for 80% criteria\n` +
                        `\`!impact <from> to <to>\` — Calculate attendance impact of leave/OD\n` +
                        `\`!leave\` / \`!od\` — Draft leave or OD application\n` +
                        `\`!workflow\` or \`!requests\` — Check workflow/leave approval status\n` +
                        `\`!circulars\` — View recent portal circulars/notices\n` +
                        `\`!rewards\` — Check Saveetha reward points/coins\n\n` +
                        `*📞 Class Call Reminders:*\n` +
                        `\`!callremind [class/time]\` — Call 30 min before class, repeating every 5 min until stopped\n` +
                        `\`!stopcall\` — Silence & stop class phone calls\n` +
                        `\`!callreminders\` — View active class call reminder\n\n` +
                        `*⚙️ Account & System Commands:*\n` +
                        `\`!status\` — Check if bot is alive\n` +
                        `\`!login\` — Refresh & verify your portal login\n` +
                        `\`!setpass <new_password>\` — Update your portal password\n` +
                        `\`!fix\` — 🔧 Auto-repair & rebuild your session\n` +
                        `\`!report [issue]\` — 🚨 Report a bug with screenshot to super admin\n` +
                        `\`!progress\` — View your active background tasks\n` +
                        `\`!stop <keyword>\` — Stop your specific task\n` +
                        `\`!stop all\` — Stop all your tasks\n`;

                    if (isSuperAdmin(fromChatId)) {
                        helpMsg += `\n*👑 Super Admin Commands:*\n` +
                            `\`!bookfor <roll> <pass> <slot> [@ time] [$ venue]\` — Book a slot for another user using their credentials\n` +
                            `\`!scanfor <roll> <pass> <slot> [@ time]\` — Continuously scan & book a slot for another user\n` +
                            `\`!unbookfor <roll> <pass> <slot> [@ time]\` — Cancel a booked slot for another user\n` +
                            `\`!listusers\` — Show all registered users & login status\n` +
                            `\`!pending\` — View pending user access requests\n` +
                            `\`!accept <chatId/roll>\` / \`!reject <chatId/roll>\` — Approve or reject access request\n` +
                            `\`!adduser <chatId> <roll> <pass> [name]\` — Register a new user\n` +
                            `\`!removeuser <chatId>\` — Remove a registered user\n` +
                            `\`!setname <chatId> <name>\` — Update a user's display name\n` +
                            `\`!fixuser <chatId>\` — 🔧 Remotely auto-repair a user's session\n` +
                            `\`!allprogress\` — View active tasks across all users\n` +
                            `\`!stopuser <chatId> [keyword]\` — Stop all/specific tasks for a user\n` +
                            `\`!cleartasks\` — Wipe all stuck tasks instantly\n` +
                            `\`!block <chatId/roll>\` / \`!unblock <chatId/roll>\` — Block or unblock a user\n` +
                            `\`!usercmds [chatId/roll]\` — View recent commands sent by other users\n` +
                            `\`!cmdmonitor <on/off>\` — Toggle live alerts of other users' commands\n` +
                            `\`!livescans\` — View live slot-booking scans of other users\n` +
                            `\`!scanmonitor <on/off>\` — Toggle periodic live scan updates\n` +
                            `\`!broadcast <msg>\` — Send an announcement to all users\n` +
                            `\`!adminnotify <on/off>\` — Toggle booking & scan alerts\n\n` +
                            `*🏨 Hostel, OTP & Voice Calls (Super Admin):*\n` +
                            `\`!checkotp [class]\` — Instant attendance status check with screenshot\n` +
                            `\`!otp [class] [in/out]\` — Monitor, detect & submit class OTP\n` +
                            `\`!absent\` / \`!present\` — Mark absent or restore tonight's hostel calls\n` +
                            `\`!testhostel\` / \`!stophostel\` — Start or stop hostel workflow\n` +
                            `\`!settwilio <Sid> <Token> <From> [To]\` — Configure Twilio calls\n` +
                            `\`!setphone <phone>\` — Set destination phone (e.g. +91XXXXXXXXXX)\n` +
                            `\`!twiliostatus\` / \`!testcall\` — Check Twilio status or test call\n` +
                            `\`!setcall @username\` / \`!testcallmebot\` — Configure or test CallMeBot\n\n` +
                            `*🚀 Bot Control (Super Admin):*\n` +
                            `\`!update\` — Pull latest GitHub commits & hot-reload in 2s\n` +
                            `\`!restartbot\` — Hot-reload bot instantly inside active runner\n` +
                            `\`!stopbot\` — Permanently stop GitHub Actions bot\n`;
                    }

                    helpMsg += `\n_Tip: Use "all" with !stop to clear your task queue._`;
                    await sendTelegram(helpMsg, fromChatId);
                    continue;
                }

                // ── !update, !pull, !stopbot & !restartbot ───────────────────────
                if (text === '!update' || text === '!pull' || text === '/update') {
                    if (!isSuperAdmin(fromChatId)) {
                        await sendTelegram(`⛔ Only super admin can use this command.`, fromChatId);
                        continue;
                    }

                    await sendTelegram(`🔍 *Checking GitHub for new commits...*`, fromChatId);
                    const check = checkForGitUpdates();
                    if (check && check.hasUpdate) {
                        await sendTelegram(
                            `🚀 *New Code Found on GitHub!*\n\n` +
                            `📝 *Commit(s):*\n\`${check.commits || check.remote.slice(0, 7)}\`\n\n` +
                            `⚡ *Pulling changes and hot-reloading in 2 seconds...*`,
                            fromChatId
                        );
                        try {
                            execSync('git pull origin main', { stdio: 'inherit' });
                        } catch (e) {
                            console.error('[Update] git pull error:', e.message);
                        }
                        try { await getTelegramUpdates(update.update_id + 1); } catch (e) { }
                        await new Promise(r => setTimeout(r, 1000));
                        process.exit(0);
                    } else if (check && check.error) {
                        await sendTelegram(`⚠️ Could not check GitHub: ${check.error}\n\n_To force hot-reload anyway, send \`!restartbot\`._`, fromChatId);
                    } else {
                        await sendTelegram(`✅ *Bot is already up to date!* Running latest commit \`${(check && check.local ? check.local : '').slice(0, 7)}\`.\n\n_To force hot-restart anyway, send \`!restartbot\`._`, fromChatId);
                    }
                    continue;
                }

                if (text === '!stopbot') {
                    if (!isSuperAdmin(fromChatId)) {
                        await sendTelegram(`⛔ Only super admin can use this command.`, fromChatId);
                        continue;
                    }
                    await sendTelegram(`🛑 *Stopping GitHub Actions bot permanently...*\nIt will not restart until manually triggered from GitHub.`, fromChatId);
                    fs.writeFileSync('STOP_BOT', 'stop');
                    try { await getTelegramUpdates(update.update_id + 1); } catch (e) { }
                    process.exit(0);
                }

                if (text === '!restartbot') {
                    if (!isSuperAdmin(fromChatId)) {
                        await sendTelegram(`⛔ Only super admin can use this command.`, fromChatId);
                        continue;
                    }
                    await sendTelegram(`⚡ *Hot-reloading bot instantly in 2 seconds inside active runner...*`, fromChatId);
                    try { fs.unlinkSync('STOP_BOT'); } catch (e) { }
                    try { await getTelegramUpdates(update.update_id + 1); } catch (e) { }
                    await new Promise(r => setTimeout(r, 1000));
                    process.exit(0);
                }

                // ── !status ──────────────────────────────────────────────
                if (text === '!status') {
                    const count = activeTasks.size;
                    await sendTelegram(`✅ Bot is running and logged in.\n${count > 0 ? `⏳ Currently processing ${count} booking(s).` : '🟢 Ready to book!'}`, fromChatId);
                    continue;
                }

                // ── !progress & !allprogress ──────────────────────────────
                if (text === '!progress' || (text === '!allprogress' && isSuperAdmin(fromChatId))) {
                    let filteredTasks = Array.from(activeTasks.entries());
                    if (text === '!progress') {
                        filteredTasks = filteredTasks.filter(([id, task]) => task.fromChatId === fromChatId);
                    }

                    if (filteredTasks.length === 0) {
                        await sendTelegram(`🟢 *No active bookings.*\nBot is idle and ready.`, fromChatId);
                    } else {
                        let statusMsg = `⏳ *Active Bookings (${filteredTasks.length})*\n\n`;
                        filteredTasks.forEach(([id, task]) => {
                            let ownerInfo = '';
                            if (text === '!allprogress') {
                                const ownerName = task.userConfig ? task.userConfig.name : 'Unknown';
                                ownerInfo = `👤 Owner: ${ownerName} (${task.fromChatId})\n`;
                            }
                            statusMsg += `🔹 *${task.keyword}*\n` +
                                ownerInfo +
                                `📍 Phase: ${task.phase}\n` +
                                `${task.targetTime ? `🕐 Target: ${task.targetTime}\n` : ''}` +
                                `${task.startTime ? `⏱️ Start: ${task.startTime}\n` : ''}\n`;
                        });
                        statusMsg += `_To stop one: !stop <keyword>_`;
                        await sendTelegram(statusMsg, fromChatId);
                    }
                    continue;
                }

                // ── !stop ─────────────────────────────────────────────────
                if (text.toLowerCase().startsWith('!stop ') || text.toLowerCase() === '!stop') {
                    const arg = text.substring(5).trim().toLowerCase();

                    // !stop only affects the sender's OWN tasks now, to prevent admins from accidentally stopping others.
                    let userTasks = Array.from(activeTasks.entries()).filter(([id, task]) => task.fromChatId === fromChatId);

                    if (userTasks.length === 0) {
                        await sendTelegram(`🟢 No active bookings to stop.`, fromChatId);
                        continue;
                    }

                    if (arg === 'all') {
                        let stoppedCount = 0;
                        userTasks.forEach(([id, task]) => {
                            task.stopRequested = true;
                            stoppedCount++;
                        });
                        await sendTelegram(`🛑 *Stopping ${stoppedCount} task(s)...*`, fromChatId);
                        saveTasks();
                    } else if (arg) {
                        let found = false;
                        userTasks.forEach(([id, task]) => {
                            if (task.keyword.toLowerCase().includes(arg)) {
                                task.stopRequested = true;
                                found = true;
                            }
                        });
                        if (found) {
                            await sendTelegram(`🛑 Stop requested for tasks matching: *${arg}*`, fromChatId);
                            saveTasks();
                        }
                        else await sendTelegram(`⚠️ No active task found for: *${arg}*`, fromChatId);
                    } else {
                        // Stop the most recent one for this user
                        const lastId = userTasks[userTasks.length - 1][0];
                        const task = activeTasks.get(lastId);
                        task.stopRequested = true;
                        await sendTelegram(`🛑 Stopping most recent task: *${task.keyword}*`, fromChatId);
                        saveTasks();
                    }
                    continue;
                }

                // 👑 ADMIN COMMANDS
                if (isSuperAdmin(fromChatId)) {

                    if (text.startsWith('!stopuser ')) {
                        const args = text.substring(10).trim().split(' ');
                        const targetId = args[0];
                        const keywordArg = args.slice(1).join(' ').toLowerCase();

                        if (!targetId) {
                            await sendTelegram(`⚠️ Please provide a user ID. Example: \`!stopuser 123456789 [keyword]\``, fromChatId);
                            continue;
                        }

                        let stoppedCount = 0;
                        activeTasks.forEach((task, id) => {
                            if (task.fromChatId === targetId) {
                                if (!keywordArg || task.keyword.toLowerCase().includes(keywordArg)) {
                                    task.stopRequested = true;
                                    stoppedCount++;
                                }
                            }
                        });

                        if (stoppedCount > 0) {
                            if (keywordArg) {
                                await sendTelegram(`✅ Stopped ${stoppedCount} task(s) matching *${keywordArg}* for user \`${targetId}\`.`, fromChatId);
                            } else {
                                await sendTelegram(`✅ Stopped ${stoppedCount} task(s) for user \`${targetId}\`.`, fromChatId);
                            }
                            saveTasks();
                        } else {
                            if (keywordArg) {
                                await sendTelegram(`⚠️ No active tasks matching *${keywordArg}* found for user \`${targetId}\`.`, fromChatId);
                            } else {
                                await sendTelegram(`⚠️ No active tasks found for user \`${targetId}\`.`, fromChatId);
                            }
                        }
                        continue;
                    }

                    if (text === '!cleartasks') {
                        activeTasks.forEach(task => task.stopRequested = true);
                        activeTasks.clear();
                        taskIdCounter = 0;
                        saveTasks();
                        clearPersistedTasks();
                        await sendTelegram(`🗑️ *All tasks have been instantly cleared* from memory, the local file, and the Gist.\nThe task queue is completely empty.`, fromChatId);
                        continue;
                    }

                    if (text === '!pending' || text === '!accessrequests') {
                        if (pendingAccessRequests.size === 0) {
                            await sendTelegram(`📭 *No pending access requests.*`, fromChatId);
                        } else {
                            let msgOut = `🆕 *Pending Access Requests (${pendingAccessRequests.size})*\n\n`;
                            for (const req of pendingAccessRequests.values()) {
                                msgOut += `• *${req.tgName}*${req.tgUsername ? ` (${req.tgUsername})` : ''}\n` +
                                    `  🎓 ID: \`${req.user}\` | 🆔 \`${req.chatId}\`\n` +
                                    `  ✅ \`!accept ${req.chatId}\` | ❌ \`!reject ${req.chatId}\`\n\n`;
                            }
                            await sendTelegram(msgOut, fromChatId);
                        }
                        continue;
                    }

                    if (text.startsWith('!accept ') || text.startsWith('!approve ')) {
                        const arg = rawText.replace(/^!(accept|approve)\s+/i, '').trim();
                        let req = pendingAccessRequests.get(arg);
                        if (!req) {
                            req = Array.from(pendingAccessRequests.values()).find(r => String(r.user) === arg);
                        }
                        if (!req) {
                            await sendTelegram(`⚠️ No pending access request found for \`${arg}\`. Use \`!pending\` to see all requests.`, fromChatId);
                            continue;
                        }
                        const targetChatId = String(req.chatId);
                        const displayName = req.tgName && !req.tgName.startsWith('@') ? req.tgName : `User ${req.user}`;
                        ACCOUNTS[targetChatId] = { user: req.user, pass: req.pass, name: displayName };
                        pendingAccessRequests.delete(targetChatId);
                        savePendingRequests();
                        passwordResetPendingUsers.delete(targetChatId);
                        invalidCredentialsUsers.delete(targetChatId);
                        if (blockedUsers.has(targetChatId)) {
                            blockedUsers.delete(targetChatId);
                            saveBlockedUsers();
                        }
                        await syncAccountsToGist();

                        await sendTelegram(
                            `✅ *Approved Access Request!*\n` +
                            `👤 *${displayName}* (\`${req.user}\` | \`${targetChatId}\`) added & saved to Gist.\n` +
                            `⏳ Spawning session now...`,
                            fromChatId
                        );
                        await sendTelegram(
                            `🎉 *Access Approved!*\n\n` +
                            `Your Saveetha ID (\`${req.user}\`) has been approved by the Super Admin.\n` +
                            `⏳ Logging you in now — send \`!help\` to see all commands!`,
                            targetChatId
                        );

                        if (USER_SESSIONS.has(targetChatId)) {
                            const oldSess = USER_SESSIONS.get(targetChatId);
                            try { await oldSess.context.close().catch(() => { }); } catch (_) { }
                            USER_SESSIONS.delete(targetChatId);
                        }
                        const activeBrowser = await ensureBrowser();
                        spawnUserSession(activeBrowser, targetChatId, ACCOUNTS[targetChatId]).then(success => {
                            if (success) {
                                sendTelegram(`✅ Session ready for \`${targetChatId}\` (\`${req.user}\`).`, fromChatId);
                                sendTelegram(`✅ *You are logged in and ready!* Send \`!tt\` or \`!help\` to get started.`, targetChatId);
                            } else {
                                const errInfo = lastUserErrors.get(targetChatId);
                                const reason = errInfo && errInfo.error ? `\n⚠️ *Reason:* ${errInfo.error}` : '';
                                sendTelegram(`❌ Approved \`${targetChatId}\`, but session login failed.${reason}`, fromChatId);
                            }
                        }).catch(err => {
                            console.error(`[Bot] spawnUserSession unhandled error for ${targetChatId}:`, err.message);
                        });
                        continue;
                    }

                    if (text.startsWith('!reject ') || text.startsWith('!deny ')) {
                        const arg = rawText.replace(/^!(reject|deny)\s+/i, '').trim();
                        let req = pendingAccessRequests.get(arg);
                        if (!req) {
                            req = Array.from(pendingAccessRequests.values()).find(r => String(r.user) === arg);
                        }
                        if (!req) {
                            await sendTelegram(`⚠️ No pending access request found for \`${arg}\`.`, fromChatId);
                            continue;
                        }
                        const targetChatId = String(req.chatId);
                        pendingAccessRequests.delete(targetChatId);
                        savePendingRequests();
                        await sendTelegram(`❌ Rejected access request from *${req.tgName}* (\`${req.user}\` | \`${targetChatId}\`).`, fromChatId);
                        await sendTelegram(`❌ Your bot access request for \`${req.user}\` was declined by the Admin.`, targetChatId).catch(() => { });
                        continue;
                    }

                    if (text === '!listusers') {
                        let list = `👥 *Authorized Users*\n\n`;
                        for (const [id, config] of Object.entries(ACCOUNTS)) {
                            let status = '🔴 Offline';
                            if (USER_SESSIONS.has(id)) {
                                status = '🟢 Online';
                            } else if (passwordResetPendingUsers.has(id)) {
                                status = '🟡 Password Reset Required';
                            } else if (invalidCredentialsUsers.has(id)) {
                                status = '⚠️ Wrong Password (Need !setpass)';
                            }
                            const blockStatus = blockedUsers.has(id) ? ' [BLOCKED]' : '';
                            list += `• *${config.name}* (\`${id}\`)${blockStatus}\n  └ User: ${config.user} | ${status}\n\n`;
                        }
                        await sendTelegram(list, fromChatId);
                        continue;
                    }

                    if (text.startsWith('!block ')) {
                        const arg = text.substring(7).trim();
                        const targetId = ACCOUNTS[arg] ? arg : Object.keys(ACCOUNTS).find(id => ACCOUNTS[id] && String(ACCOUNTS[id].user) === arg);
                        if (!targetId || !ACCOUNTS[targetId]) {
                            await sendTelegram(`⚠️ Invalid user ID/roll or user not found.`, fromChatId);
                        } else if (isSuperAdmin(targetId)) {
                            await sendTelegram(`⚠️ Cannot block the super admin.`, fromChatId);
                        } else {
                            blockedUsers.add(targetId);
                            saveBlockedUsers();

                            // Stop any active tasks belonging to this user
                            let stoppedTasks = 0;
                            activeTasks.forEach((t) => {
                                if (String(t.fromChatId) === String(targetId) && !t.stopRequested) {
                                    t.stopRequested = true;
                                    stoppedTasks++;
                                }
                            });
                            if (stoppedTasks > 0) saveTasks();

                            await sendTelegram(
                                `🚫 User *${ACCOUNTS[targetId].name}* (\`${ACCOUNTS[targetId].user}\` | \`${targetId}\`) has been *blocked*.\n` +
                                `${stoppedTasks > 0 ? `🛑 Stopped *${stoppedTasks}* active task(s).\n` : ''}` +
                                `_To unblock later: \`!unblock ${targetId}\`_`,
                                fromChatId
                            );

                            // Close their active session
                            if (USER_SESSIONS.has(targetId)) {
                                const session = USER_SESSIONS.get(targetId);
                                if (session.persistentPage) await session.persistentPage.close().catch(() => { });
                                if (session.context) await session.context.close().catch(() => { });
                                USER_SESSIONS.delete(targetId);
                            }
                        }
                        continue;
                    }

                    if (text.startsWith('!unblock ')) {
                        const arg = text.substring(9).trim();
                        const targetId = ACCOUNTS[arg] ? arg : (Object.keys(ACCOUNTS).find(id => ACCOUNTS[id] && String(ACCOUNTS[id].user) === arg) || arg);
                        if (!targetId) {
                            await sendTelegram(`⚠️ Please provide a user ID or roll number.`, fromChatId);
                        } else if (blockedUsers.has(targetId)) {
                            blockedUsers.delete(targetId);
                            saveBlockedUsers();
                            await sendTelegram(`✅ User \`${targetId}\` has been unblocked.`, fromChatId);

                            // Immediately log them in if authorized
                            if (ACCOUNTS[targetId] && !USER_SESSIONS.has(targetId)) {
                                await sendTelegram(`⏳ Spawning session for \`${targetId}\`...`, fromChatId);
                                const activeBrowser = await ensureBrowser();
                                spawnUserSession(activeBrowser, targetId, ACCOUNTS[targetId]).then(success => {
                                    if (success) sendTelegram(`✅ Session ready for \`${targetId}\`.`, fromChatId);
                                    else sendTelegram(`❌ Failed to start session for \`${targetId}\`.`, fromChatId);
                                }).catch(err => {
                                    console.error(`[Bot] spawnUserSession unhandled error for ${targetId}:`, err.message);
                                });
                            }
                        } else {
                            await sendTelegram(`⚠️ User \`${targetId}\` is not blocked.`, fromChatId);
                        }
                        continue;
                    }

                    if (text === '!usercmds' || text.startsWith('!usercmds ') || text === '!cmds' || text.startsWith('!cmds ')) {
                        const filterArg = rawText.replace(/^!(usercmds|cmds)\s*/i, '').trim();
                        let entries = userCommandHistory;
                        if (filterArg) {
                            entries = entries.filter(e => String(e.chatId) === filterArg || String(e.user) === filterArg || e.name.toLowerCase().includes(filterArg.toLowerCase()));
                        }
                        const recent = entries.slice(-20);
                        if (recent.length === 0) {
                            await sendTelegram(`📭 *No user commands recorded${filterArg ? ` for "${filterArg}"` : ''}.*\n\n_Live monitor is currently *${cmdMonitorEnabled ? 'ON' : 'OFF'}* (\`!cmdmonitor on/off\`)._`, fromChatId);
                        } else {
                            let out = `👁️ *Recent User Commands (${recent.length})*\n_Live Monitor: ${cmdMonitorEnabled ? '🟢 ON' : '🔴 OFF'}_\n\n`;
                            for (const item of recent) {
                                const blk = blockedUsers.has(item.chatId) ? ' 🚫' : '';
                                out += `• \`${item.time}\` *${item.name}* (\`${item.user}\` | \`${item.chatId}\`)${blk}\n  💬 \`${item.text}\`\n`;
                            }
                            out += `\n_To block a user: \`!block <chatId_or_roll>\`_`;
                            await sendTelegram(out, fromChatId);
                        }
                        continue;
                    }

                    if (text === '!cmdmonitor' || text.startsWith('!cmdmonitor ') || text === '!watch' || text.startsWith('!watch ')) {
                        const param = text.replace(/^!(cmdmonitor|watch)\s*/i, '').trim().toLowerCase();
                        if (param === 'on') {
                            cmdMonitorEnabled = true;
                            saveCmdMonitorConfig();
                            await sendTelegram(`👁️ Live user command monitor turned *ON*. You will see all commands sent by other users.`, fromChatId);
                        } else if (param === 'off') {
                            cmdMonitorEnabled = false;
                            saveCmdMonitorConfig();
                            await sendTelegram(`🙈 Live user command monitor turned *OFF*. You can still view history anytime with \`!usercmds\`.`, fromChatId);
                        } else {
                            await sendTelegram(`ℹ️ *User Command Monitor:* ${cmdMonitorEnabled ? '🟢 ON' : '🔴 OFF'}\nUsage: \`!cmdmonitor on\` or \`!cmdmonitor off\`\nHistory: \`!usercmds [chatId/roll]\``, fromChatId);
                        }
                        continue;
                    }

                    if (text === '!livescans' || text === '!scans' || text === '!livemonitor') {
                        const otherTasks = Array.from(activeTasks.entries()).filter(([, t]) => !isSuperAdmin(t.fromChatId) && !t.stopRequested);
                        if (otherTasks.length === 0) {
                            await sendTelegram(`🟢 *No other users are scanning/booking slots right now.*\n_Live Scan Monitor: ${scanMonitorEnabled ? '🟢 ON' : '🔴 OFF'}_`, fromChatId);
                        } else {
                            let msgOut = `📡 *Live Slot Scans (${otherTasks.length} active)*\n_Auto-Monitor: ${scanMonitorEnabled ? '🟢 ON' : '🔴 OFF'} (\`!scanmonitor on/off\`)_\n\n`;
                            otherTasks.forEach(([, t]) => {
                                const uName = t.userConfig?.name || (ACCOUNTS[t.fromChatId]?.name) || 'Unknown';
                                const uRoll = t.userConfig?.user || (ACCOUNTS[t.fromChatId]?.user) || '?';
                                const mode = t.isUnbook ? '!unbook' : (t.isScan ? '!scan' : '!book');
                                const ageMin = t.startedAt ? Math.max(0, Math.floor((Date.now() - t.startedAt) / 60000)) : 0;
                                const lastAgo = t.lastScanAt ? `${Math.max(0, Math.round((Date.now() - t.lastScanAt) / 1000))}s ago` : 'just now';
                                msgOut += `🔹 *${uName}* (\`${uRoll}\` | \`${t.fromChatId}\`)\n` +
                                    `  📋 \`${mode}\` *${t.keyword}*${t.targetTime ? ` @ ${t.targetTime}` : ''}${t.targetDate ? ` ~ ${t.targetDate}` : ''}${t.targetVenue ? ` $ ${t.targetVenue}` : ''}\n` +
                                    `  📍 ${t.phase} | ⏱️ ${ageMin}m (${lastAgo})\n` +
                                    `  🛑 \`!stopuser ${t.fromChatId} ${t.keyword}\` | 🚫 \`!block ${t.fromChatId}\`\n\n`;
                            });
                            await sendTelegram(msgOut, fromChatId);
                        }
                        continue;
                    }

                    if (text === '!scanmonitor' || text.startsWith('!scanmonitor ')) {
                        const param = text.replace(/^!scanmonitor\s*/i, '').trim().toLowerCase();
                        if (param === 'on') {
                            scanMonitorEnabled = true;
                            saveScanMonitorConfig();
                            await sendTelegram(`📡 Live scan monitor turned *ON*. You'll receive live 2-min updates while other users are scanning slots.`, fromChatId);
                        } else if (param === 'off') {
                            scanMonitorEnabled = false;
                            saveScanMonitorConfig();
                            await sendTelegram(`🔕 Live scan monitor turned *OFF*. You can still check anytime with \`!livescans\`.`, fromChatId);
                        } else {
                            await sendTelegram(`ℹ️ *Live Scan Monitor:* ${scanMonitorEnabled ? '🟢 ON' : '🔴 OFF'}\nUsage: \`!scanmonitor on\` or \`!scanmonitor off\`\nSnapshot: \`!livescans\``, fromChatId);
                        }
                        continue;
                    }

                    if (text === '!broadcast' || text.startsWith('!broadcast ')) {
                        const broadcastText = rawText.replace(/^!broadcast\s*/i, '').trim();
                        if (!broadcastText) {
                            await sendTelegram(`⚠️ Usage: \`!broadcast <message>\``, fromChatId);
                            continue;
                        }
                        const targets = Object.keys(ACCOUNTS).filter(id => id !== fromChatId && !blockedUsers.has(id));
                        if (targets.length === 0) {
                            await sendTelegram(`ℹ️ No other active users to broadcast to.`, fromChatId);
                            continue;
                        }
                        await sendTelegram(`📢 Broadcasting message to *${targets.length}* user(s)...`, fromChatId);
                        let sent = 0;
                        let failed = 0;
                        for (const targetId of targets) {
                            try {
                                await sendTelegram(`📢 *Announcement:*\n\n${broadcastText}`, targetId);
                                sent++;
                            } catch (e) {
                                failed++;
                            }
                        }
                        await sendTelegram(`✅ *Broadcast Complete!*\n• Delivered: *${sent}*\n• Failed: *${failed}*`, fromChatId);
                        continue;
                    }

                    if (text.startsWith('!fixuser ')) {
                        const target = text.substring(9).trim();
                        const foundId = Object.keys(ACCOUNTS).find(id => id === target || ACCOUNTS[id].user === target);
                        const targetChatId = foundId || target;
                        if (!ACCOUNTS[targetChatId]) {
                            await sendTelegram(`⚠️ User \`${target}\` not found in registered accounts.`, fromChatId);
                            continue;
                        }
                        await sendTelegram(`⏳ Admin requested auto-repair for *${ACCOUNTS[targetChatId].name}* (\`${targetChatId}\`)...`, fromChatId);
                        await autoRepairSession(targetChatId, fromChatId);
                        continue;
                    }

                    if (text.startsWith('!adduser')) {
                        const parts = rawText.trim().split(/\s+/);
                        if (parts.length < 4) {
                            await sendTelegram('Usage: `!adduser <chat_id> <saveetha_user> <saveetha_pass> [name]`', fromChatId);
                            continue;
                        }
                        let targetChatId = parts[1];
                        let targetUser = parts[2];
                        let targetPass = parts[3];
                        let targetName = parts.length > 4 ? parts.slice(4).join(' ') : null;

                        // Smart Auto-Detection:
                        // Saveetha roll numbers are 8 digits starting with 2 (e.g. 25011374, 25018612)
                        // Telegram chat IDs are 9-11 digits (e.g. 8828206606, 8581009274, 1491274412)
                        // If user sent: !adduser <roll_number> <pass> <chat_id>
                        if (/^2[0-9]{7}$/.test(targetChatId) && /^[0-9]{9,11}$/.test(targetPass)) {
                            const actualUser = targetChatId;
                            const actualPass = targetUser;
                            const actualChatId = targetPass;
                            targetUser = actualUser;
                            targetPass = actualPass;
                            targetChatId = actualChatId;
                        } else if (/^2[0-9]{7}$/.test(targetChatId) && /^[0-9]{9,11}$/.test(targetUser)) {
                            // If user sent: !adduser <roll_number> <chat_id> <pass>
                            const actualUser = targetChatId;
                            const actualChatId = targetUser;
                            targetUser = actualUser;
                            targetChatId = actualChatId;
                        }

                        if (!targetChatId || !targetUser || !targetPass) {
                            await sendTelegram('❌ Invalid arguments! Chat ID, username, and password cannot be empty.\nUsage: `!adduser <chat_id> <saveetha_user> <saveetha_pass> [name]`', fromChatId);
                            continue;
                        }

                        if (!targetName) targetName = `User ${targetUser}`;

                        ACCOUNTS[targetChatId] = { user: targetUser, pass: targetPass, name: targetName };
                        passwordResetPendingUsers.delete(targetChatId);
                        invalidCredentialsUsers.delete(targetChatId);
                        // If user was previously marked blocked, unblock them
                        if (blockedUsers.has(targetChatId)) {
                            blockedUsers.delete(targetChatId);
                            saveBlockedUsers();
                        }
                        await syncAccountsToGist();
                        await sendTelegram(`✅ Added user *${targetUser}* (Name: *${targetName}*) with Chat ID \`${targetChatId}\` and saved to Gist.`, fromChatId);

                        if (USER_SESSIONS.has(targetChatId)) {
                            const oldSess = USER_SESSIONS.get(targetChatId);
                            try { await oldSess.context.close().catch(() => { }); } catch (_) { }
                            USER_SESSIONS.delete(targetChatId);
                        }

                        if (!blockedUsers.has(targetChatId)) {
                            await sendTelegram(`⏳ Spawning session for \`${targetChatId}\`...`, fromChatId);
                            const activeBrowser = await ensureBrowser();
                            spawnUserSession(activeBrowser, targetChatId, ACCOUNTS[targetChatId]).then(success => {
                                if (success) {
                                    sendTelegram(`✅ Session ready for \`${targetChatId}\`.`, fromChatId);
                                } else {
                                    const errInfo = lastUserErrors.get(String(targetChatId));
                                    const reason = errInfo && errInfo.error ? `\n⚠️ *Reason:* ${errInfo.error}` : '';
                                    sendTelegram(`❌ Failed to start session for \`${targetChatId}\`.${reason}`, fromChatId);
                                }
                            }).catch(err => {
                                console.error(`[Bot] spawnUserSession unhandled error for ${targetChatId}:`, err.message);
                            });
                        }
                        continue;
                    }

                    if (text.startsWith('!setname')) {
                        const parts = rawText.trim().split(/\s+/);
                        if (parts.length < 3) {
                            await sendTelegram('Usage: `!setname <chat_id> <new_name>`', fromChatId);
                        } else {
                            const targetChatId = parts[1];
                            const targetName = parts.slice(2).join(' ');
                            if (ACCOUNTS[targetChatId]) {
                                ACCOUNTS[targetChatId].name = targetName;
                                await syncAccountsToGist();
                                await sendTelegram(`✅ Updated name for Chat ID \`${targetChatId}\` to: *${targetName}*`, fromChatId);
                            } else {
                                await sendTelegram(`⚠️ User with Chat ID \`${targetChatId}\` not found.`, fromChatId);
                            }
                        }
                        continue;
                    }

                    if (text.startsWith('!removeuser ')) {
                        const targetChatId = text.substring(12).trim();
                        if (!targetChatId) {
                            await sendTelegram('Usage: `!removeuser <chat_id>`', fromChatId);
                        } else if (ACCOUNTS[targetChatId]) {
                            delete ACCOUNTS[targetChatId];
                            await syncAccountsToGist();
                            await sendTelegram(`✅ Removed user with Chat ID ${targetChatId} and synced to Gist.`, fromChatId);
                        } else {
                            await sendTelegram(`⚠️ Chat ID ${targetChatId} not found.`, fromChatId);
                        }
                        continue;
                    }
                }

                // ── !setpass (Available to all registered users) ────────────
                if (text.startsWith('!setpass')) {
                    const parts = rawText.trim().split(/\s+/);
                    if (parts.length < 2) {
                        await sendTelegram('Usage:\n• `!setpass <new_password>` (update your own password)\n• `!setpass <chat_id_or_user> <new_password>` (admin)', fromChatId);
                        continue;
                    }

                    let targetId = fromChatId;
                    let newPass = parts[1];

                    if (parts.length >= 3) {
                        const lookup = parts[1];
                        newPass = parts[2];
                        const isTargetingSelf = (lookup === fromChatId || (ACCOUNTS[fromChatId] && ACCOUNTS[fromChatId].user === lookup));
                        const isAdmin = isSuperAdmin(fromChatId);

                        if (!isTargetingSelf && !isAdmin) {
                            await sendTelegram('⛔ Only admins can change passwords for other users.\nTo update your own password, use: `!setpass <new_password>`', fromChatId);
                            continue;
                        }

                        if (isTargetingSelf) {
                            targetId = fromChatId;
                        } else {
                            const foundId = Object.keys(ACCOUNTS).find(id => id === lookup || ACCOUNTS[id].user === lookup);
                            if (foundId) targetId = foundId;
                            else targetId = lookup;
                        }
                    }

                    if (!ACCOUNTS[targetId]) {
                        await sendTelegram(`⚠️ Account \`${targetId}\` not found in registered accounts.`, fromChatId);
                        continue;
                    }

                    ACCOUNTS[targetId].pass = newPass;
                    passwordResetPendingUsers.delete(targetId);
                    invalidCredentialsUsers.delete(targetId);
                    await syncAccountsToGist();
                    await sendTelegram(`✅ Password updated for *${ACCOUNTS[targetId].name}* (${ACCOUNTS[targetId].user}) and saved to Gist.\n⏳ Spawning session now...`, fromChatId);

                    // Restart their session
                    if (USER_SESSIONS.has(targetId)) {
                        const oldSession = USER_SESSIONS.get(targetId);
                        try { await oldSession.context.close().catch(() => { }); } catch (_) { }
                        USER_SESSIONS.delete(targetId);
                    }
                    const activeBrowser = await ensureBrowser();
                    try {
                        const success = await spawnUserSession(activeBrowser, targetId, ACCOUNTS[targetId]);
                        if (success) await sendTelegram(`✅ Session successfully logged in for *${ACCOUNTS[targetId].name}*!`, fromChatId);
                        else await sendTelegram(`❌ Login still failed with the new password for *${ACCOUNTS[targetId].name}*. Please check credentials.`, fromChatId);
                    } catch (err) {
                        console.error(`[Bot] spawnUserSession unhandled error for ${targetId}:`, err.message);
                        await sendTelegram(`⚠️ Session start encountered an error: ${err.message}`, fromChatId);
                    }
                    continue;
                }

                // ── !changepass (Available to all registered users) ─────────
                if (text.startsWith('!changepass')) {
                    const parts = rawText.trim().split(/\s+/);
                    if (parts.length < 2) {
                        await sendTelegram('Usage:\n• `!changepass <new_password>` (change for yourself)\n• `!changepass <chat_id_or_user> <new_password>` (admin)\n\n_Note: New password must have at least 8 characters with letters & numbers._', fromChatId);
                        continue;
                    }

                    let targetId = fromChatId;
                    let newPass = parts[1];

                    if (parts.length >= 3) {
                        const lookup = parts[1];
                        newPass = parts[2];
                        const isTargetingSelf = (lookup === fromChatId || (ACCOUNTS[fromChatId] && ACCOUNTS[fromChatId].user === lookup));
                        const isAdmin = isSuperAdmin(fromChatId);

                        if (!isTargetingSelf && !isAdmin) {
                            await sendTelegram('⛔ Only admins can change passwords for other users.\nTo update your own password, use: `!changepass <new_password>`', fromChatId);
                            continue;
                        }

                        if (isTargetingSelf) {
                            targetId = fromChatId;
                        } else {
                            const foundId = Object.keys(ACCOUNTS).find(id => id === lookup || ACCOUNTS[id].user === lookup);
                            if (foundId) targetId = foundId;
                            else targetId = lookup;
                        }
                    }

                    if (!ACCOUNTS[targetId]) {
                        await sendTelegram(`⚠️ Account \`${targetId}\` not found in registered accounts.`, fromChatId);
                        continue;
                    }

                    const targetUser = ACCOUNTS[targetId].user;
                    const currentPass = ACCOUNTS[targetId].pass;

                    await sendTelegram(`⏳ Submitting password change on Saveetha portal for *${ACCOUNTS[targetId].name}* (${targetUser})...`, fromChatId);

                    try {
                        await changeSaveethaPassword(targetUser, currentPass, newPass);
                        ACCOUNTS[targetId].pass = newPass;
                        passwordResetPendingUsers.delete(targetId);
                        invalidCredentialsUsers.delete(targetId);
                        await syncAccountsToGist();
                        await sendTelegram(`🎉 *Password Successfully Changed on Saveetha Portal!*\nNew password saved for *${ACCOUNTS[targetId].name}* in Gist.\n⏳ Spawning session...`, fromChatId);

                        if (USER_SESSIONS.has(targetId)) {
                            const oldSession = USER_SESSIONS.get(targetId);
                            try { await oldSession.context.close().catch(() => { }); } catch (_) { }
                            USER_SESSIONS.delete(targetId);
                        }
                        const activeBrowser = await ensureBrowser();
                        try {
                            const success = await spawnUserSession(activeBrowser, targetId, ACCOUNTS[targetId]);
                            if (success) await sendTelegram(`✅ Session ready and logged in for *${ACCOUNTS[targetId].name}*!`, fromChatId);
                            else await sendTelegram(`⚠️ Password changed on portal and saved to Gist, but session spawn failed. Try !login in a moment.`, fromChatId);
                        } catch (err) {
                            console.error(`[Bot] spawnUserSession unhandled error for ${targetId}:`, err.message);
                            await sendTelegram(`⚠️ Password changed on portal and saved to Gist, but session spawn failed. Try !login in a moment.`, fromChatId);
                        }
                    } catch (err) {
                        await sendTelegram(`❌ Password change failed: ${err.message}`, fromChatId);
                    }
                    continue;
                }

                // ── !login / !relogin ──────────────────────────────────────
                if (text === '!login' || text === '!relogin') {
                    passwordResetPendingUsers.delete(fromChatId);
                    invalidCredentialsUsers.delete(fromChatId);
                    await sendTelegram(`⏳ Attempting to log you in now, please wait...`, fromChatId);
                    if (USER_SESSIONS.has(fromChatId)) {
                        const oldSession = USER_SESSIONS.get(fromChatId);
                        try { await oldSession.context.close().catch(() => { }); } catch (_) { }
                        USER_SESSIONS.delete(fromChatId);
                    }
                    const activeBrowser = await ensureBrowser();
                    const ok = await spawnUserSession(activeBrowser, fromChatId, userConfig);
                    if (ok) {
                        await sendTelegram(`✅ *Session ready and logged in for ${userConfig.name}!*`, fromChatId);
                    } else if (!passwordResetPendingUsers.has(fromChatId) && !invalidCredentialsUsers.has(fromChatId)) {
                        await sendTelegram(`❌ Login failed. If you changed your password on the portal, send:\n\`!setpass <new_password>\` to save it in Gist and retry.`, fromChatId);
                    }
                    continue;
                }

                // ── !fix / !autorepair / !repair ───────────────────────────
                if (text === '!fix' || text === '!autorepair' || text === '!repair') {
                    await autoRepairSession(fromChatId, fromChatId);
                    continue;
                }

                // ── !report / !bug / !issue ────────────────────────────────
                if (text.startsWith('!report') || text.startsWith('!bug') || text.startsWith('!issue')) {
                    const issueDesc = rawText.replace(/^!(report|bug|issue)\s*/i, '').trim() || 'No description provided';
                    await sendTelegram(`⏳ Generating diagnostic error report and capturing a screenshot...`, fromChatId);

                    const config = userConfig || { name: 'Unknown', user: 'Unknown' };
                    const session = USER_SESSIONS.get(fromChatId);
                    let pageUrl = 'No active page';
                    let pageTitle = 'None';
                    let screenshotPath = null;

                    // If user uploaded a screenshot directly with the command
                    if (hasPhoto) {
                        try {
                            const fileId = msg.photo[msg.photo.length - 1].file_id;
                            const photoFileUrl = await getTelegramFileUrl(fileId);
                            if (photoFileUrl) {
                                const photoRes = await fetch(photoFileUrl);
                                const photoBuf = Buffer.from(await photoRes.arrayBuffer());
                                screenshotPath = path.join(__dirname, `report_user_${fromChatId}_${Date.now()}.png`);
                                fs.writeFileSync(screenshotPath, photoBuf);
                            }
                        } catch (e) {
                            console.warn('[Report] Failed to download uploaded photo:', e.message);
                        }
                    }

                    // Otherwise capture from active portal page
                    if (!screenshotPath) {
                        if (session && session.persistentPage && !session.persistentPage.isClosed()) {
                            try {
                                pageUrl = session.persistentPage.url();
                                pageTitle = await session.persistentPage.title().catch(() => 'Unknown');
                                screenshotPath = path.join(__dirname, `report_${fromChatId}_${Date.now()}.png`);
                                await session.persistentPage.screenshot({ path: screenshotPath, fullPage: false }).catch(() => null);
                            } catch (_) { }
                        } else {
                            // Open a quick diagnostic page to capture portal state
                            try {
                                const activeBrowser = await ensureBrowser();
                                const diagPage = await activeBrowser.newPage();
                                try {
                                    await diagPage.goto('https://learner.saveetha.in/', { waitUntil: 'domcontentloaded', timeout: 15000 });
                                    pageUrl = diagPage.url();
                                    pageTitle = await diagPage.title();
                                    screenshotPath = path.join(__dirname, `report_${fromChatId}_${Date.now()}.png`);
                                    await diagPage.screenshot({ path: screenshotPath }).catch(() => null);
                                } finally {
                                    await diagPage.close().catch(() => { });
                                }
                            } catch (_) { }
                        }
                    }

                    const lastErr = lastUserErrors.get(fromChatId);
                    const lastErrText = lastErr ? `\`${lastErr.command}\` at ${lastErr.time}:\n  ${lastErr.error}` : 'None recorded';

                    // Ping Saveetha
                    const https = require('https');
                    let portalPing = 'Unknown';
                    try {
                        portalPing = await new Promise(res => {
                            const r = https.get('https://learner.saveetha.in/', { timeout: 5000 }, resp => res(`${resp.statusCode} ${resp.statusMessage || ''}`));
                            r.on('error', e => res(e.message));
                            r.on('timeout', () => { r.destroy(); res('Timeout'); });
                        });
                    } catch (_) { }

                    // AI Vision Diagnosis
                    let aiDiagnosis = null;
                    if (screenshotPath && fs.existsSync(screenshotPath)) {
                        try {
                            await sendTelegram(`🧠 Analyzing error screenshot with AI Vision...`, fromChatId);
                            aiDiagnosis = await analyzeScreenshotWithAI(screenshotPath, issueDesc, {
                                userName: config.name,
                                rollNo: config.user,
                                url: pageUrl,
                                title: pageTitle,
                                lastCommand: lastErr ? lastErr.command : 'None',
                                lastError: lastErr ? lastErr.error : 'None'
                            });
                        } catch (e) {
                            console.warn('[Report] analyzeScreenshotWithAI error:', e.message);
                        }
                    }

                    let reportMsg =
                        `🚨 *USER ISSUE & DIAGNOSTIC REPORT*\n\n` +
                        `👤 *User:* ${config.name} (\`${config.user}\`)\n` +
                        `🆔 *Chat ID:* \`${fromChatId}\`\n` +
                        `📝 *User Note:* "${issueDesc}"\n\n` +
                        `🌐 *Portal Status:* \`${portalPing}\`\n` +
                        `🔗 *Current URL:* ${pageUrl}\n` +
                        `📑 *Page Title:* ${pageTitle}\n` +
                        `⚠️ *Last Bot Error:*\n${lastErrText}\n\n`;

                    if (aiDiagnosis) {
                        reportMsg += `🧠 *AI Vision Analysis:*\n${aiDiagnosis}\n\n`;
                    }
                    reportMsg += `🛠️ *Quick Admin Fix:* \`!fixuser ${fromChatId}\``;

                    // Send to admin
                    const adminTargets = getAdminChatIds();

                    for (const adminId of adminTargets) {
                        if (screenshotPath && fs.existsSync(screenshotPath)) {
                            try {
                                await sendTelegramPhoto(screenshotPath, reportMsg, adminId);
                            } catch (_) {
                                await sendTelegram(reportMsg, adminId);
                            }
                        } else {
                            await sendTelegram(reportMsg, adminId);
                        }
                    }

                    if (screenshotPath && fs.existsSync(screenshotPath)) {
                        try { fs.unlinkSync(screenshotPath); } catch (_) { }
                    }

                    let userMsg = `✅ *Your Error Report has been analyzed and sent to Admin!*\n\n`;
                    if (aiDiagnosis) {
                        userMsg += `🧠 *AI Vision Diagnosis:*\n${aiDiagnosis}\n\n`;
                    }
                    userMsg += `💡 *Want to auto-fix now?*\nSend \`!fix\` to automatically rebuild your browser session and restart connections!`;

                    await sendTelegram(userMsg, fromChatId);
                    continue;
                }
                if (text.startsWith('!timetable') || text.startsWith('!tt')) {
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;

                    const query = text.replace(/^!(timetable|tt)\s*/i, '').trim();
                    let targetDateInfo = null;
                    if (query) {
                        targetDateInfo = parseTargetDate(query);
                        if (!targetDateInfo) {
                            await sendTelegram(
                                `⚠️ Could not understand the requested date or day: "*${query}*"\n\n` +
                                `👉 *Examples of valid formats:*\n` +
                                `• \`!tt mon\` or \`!timetable friday\`\n` +
                                `• \`!tt tomorrow\` or \`!tt yesterday\`\n` +
                                `• \`!tt 02/11/2026\` or \`!tt 2 nov\`\n` +
                                `• \`!tt 14\` (day of current month)`,
                                fromChatId
                            );
                            continue;
                        }
                    }

                    const targetLabel = targetDateInfo ? `for *${targetDateInfo.displayDate}*` : 'for today';
                    await sendTelegram(`⏳ Fetching your timetable ${targetLabel}, please wait...`, fromChatId);
                    try {
                        const ttResult = await fetchTimetable(session.context, session.config, targetDateInfo, true);
                        const slots = Array.isArray(ttResult) ? ttResult : (ttResult?.slots || []);
                        const screenshotPath = Array.isArray(ttResult) ? null : (ttResult?.screenshotPath || null);
                        const msg = formatTimetable(slots, session.config.name, targetDateInfo);
                        if (screenshotPath) {
                            try {
                                await sendTelegramPhoto(screenshotPath, msg, fromChatId);
                            } catch (_) {
                                await sendTelegram(msg, fromChatId);
                            }
                            try { fs.unlinkSync(screenshotPath); } catch (_) { }
                        } else {
                            await sendTelegram(msg, fromChatId);
                        }

                        // Only schedule reminders for TODAY's schedule
                        if (!targetDateInfo || targetDateInfo.isToday) {
                            scheduleSlotReminders(fromChatId, session, slots);
                            syncFileToGist('saveetha_timetable.txt', msg);
                        }
                    } catch (err) {
                        await sendTelegram(`❌ Failed to fetch timetable: ${err.message}`, fromChatId);
                    }
                    continue;
                }

                // ── !next / !nextclass (Immediate Next Class / Event Only) ───
                if (text.startsWith('!next') || text.startsWith('!nextclass') || text.startsWith('!nextevent') || text.startsWith('/next') || text.startsWith('/nextclass')) {
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;

                    const forceRefresh = text.includes('refresh') || text.includes('reload');
                    const nowIST = getNowIST();
                    const todayDateStr = nowIST.toISOString().split('T')[0];

                    // Check fast in-memory cache (< 15 mins old and for today)
                    let slots = null;
                    if (!forceRefresh && session.todaySlots && session.todaySlots.date === todayDateStr && (Date.now() - session.todaySlots.timestamp < 15 * 60 * 1000)) {
                        slots = session.todaySlots.slots;
                    }

                    if (!slots) {
                        await sendTelegram(`⏳ Checking your schedule for the next class/event...`, fromChatId);
                        try {
                            const ttResult = await fetchTimetable(session.context, session.config, null, false);
                            slots = Array.isArray(ttResult) ? ttResult : (ttResult.slots || []);
                            session.todaySlots = { date: todayDateStr, slots, timestamp: Date.now() };
                            scheduleSlotReminders(fromChatId, session, slots);
                        } catch (err) {
                            await sendTelegram(`❌ Failed to fetch timetable: ${err.message}`, fromChatId);
                            continue;
                        }
                    }

                    const msg = formatNextClass(slots, session.config.name);
                    await sendTelegram(msg, fromChatId);
                    continue;
                }

                if (text.startsWith('!checkotp')) {
                    if (!isSuperAdmin(fromChatId)) {
                        await sendTelegram(`⛔ The OTP attendance feature is restricted to Super Admin only.`, fromChatId);
                        continue;
                    }
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;
                    const kw = text.trim().split(/\s+/).slice(1).join(' ').trim();
                    await sendTelegram(`🔍 Checking attendance status for *${kw || 'current class'}*...`, fromChatId);
                    checkAttendanceStatus(session, kw, fromChatId).catch(err => {
                        console.error('[Bot] checkAttendanceStatus unhandled error:', err.message);
                    });
                    continue;
                }

                if (text.startsWith('!otp')) {
                    if (!isSuperAdmin(fromChatId)) {
                        await sendTelegram(`⛔ The OTP attendance feature is restricted to Super Admin only.`, fromChatId);
                        continue;
                    }
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;
                    const parts = text.trim().split(/\s+/).slice(1);
                    const phase = text.includes('out') ? 'end' : 'start';
                    const directOtp = parts.find(p => /^\d{6}$/.test(p)) || null;
                    const kw = parts.filter(p => !['in', 'out'].includes(p.toLowerCase()) && !/^\d{6}$/.test(p)).join(' ').trim();
                    if (directOtp) {
                        await sendTelegram(`🔍 Submitting *${phase === 'start' ? 'IN' : 'OUT'} OTP* \`${directOtp}\` for *${kw || 'current class'}*...`, fromChatId);
                    } else {
                        await sendTelegram(`🔍 Checking & scanning *${phase === 'start' ? 'IN' : 'OUT'} OTP* for *${kw || 'current class'}*...`, fromChatId);
                    }
                    handleAttendanceOtp(session, kw, phase, fromChatId, directOtp).catch(err => {
                        console.error('[Bot] handleAttendanceOtp unhandled error:', err.message);
                    });
                    continue;
                }

                if (text.startsWith('!settwilio')) {
                    if (!isSuperAdmin(fromChatId)) {
                        await sendTelegram(`⛔ Twilio call settings are restricted to Super Admin only.`, fromChatId);
                        continue;
                    }
                    const parts = rawText.split(/\s+/).slice(1);
                    const userTwilio = getTwilioConfigForUser(fromChatId);
                    if (parts.length < 3) {
                        const mask = (s) => s ? (s.length > 8 ? `${s.substring(0, 4)}...${s.substring(s.length - 4)}` : '••••') : 'Not set';
                        await sendTelegram(
                            `📞 *Twilio Cellular Call Settings*\n\n` +
                            `Current Status for this account:\n` +
                            `• Account SID: \`${mask(userTwilio.accountSid)}\`\n` +
                            `• Auth Token: \`${userTwilio.authToken ? '••••••••••••••••' : 'Not set'}\`\n` +
                            `• From Number: \`${userTwilio.fromNumber || 'Not set'}\`\n` +
                            `• Destination Phone: \`${userTwilio.toNumber || 'Not set'}\`\n\n` +
                            `*How to configure Twilio:*\n` +
                            `\`!settwilio <AccountSid> <AuthToken> <FromNumber> [ToNumber]\`\n\n` +
                            `*Example:*\n` +
                            `\`!settwilio ACxxxxxxxxxxxxxx myAuthToken +12055550199 +919876543210\`\n\n` +
                            `_(You can also set destination number anytime with \`!setphone +91XXXXXXXXXX\`)_`,
                            fromChatId
                        );
                        continue;
                    }
                    let [accountSid, authToken, fromNumber, toNumber] = parts;
                    if (accountSid && accountSid.toLowerCase().startsWith('ac')) {
                        accountSid = 'AC' + accountSid.substring(2);
                    }
                    const updateObj = { accountSid, authToken, fromNumber };
                    if (toNumber) updateObj.toNumber = toNumber;
                    saveTwilioConfig(updateObj, fromChatId);
                    const updatedUserTwilio = getTwilioConfigForUser(fromChatId);
                    await sendTelegram(
                        `✅ *Twilio credentials updated & saved for this account!*\n\n` +
                        `• SID: \`${accountSid.substring(0, 6)}...\`\n` +
                        `• From: \`${fromNumber}\`\n` +
                        `• To: \`${updatedUserTwilio.toNumber || 'Not set yet'}\`\n\n` +
                        `Test it now with \`!testcall\`!`,
                        fromChatId
                    );
                    continue;
                }

                if (text.startsWith('!setphone')) {
                    if (!isSuperAdmin(fromChatId)) {
                        await sendTelegram(`⛔ Phone settings are restricted to Super Admin only.`, fromChatId);
                        continue;
                    }
                    const phone = rawText.replace(/!setphone/i, '').trim();
                    const userTwilio = getTwilioConfigForUser(fromChatId);
                    if (!phone) {
                        await sendTelegram(
                            `📞 Current recipient phone for your account: \`${userTwilio.toNumber || 'Not set'}\`\n\n` +
                            `Usage: \`!setphone +91XXXXXXXXXX\``,
                            fromChatId
                        );
                        continue;
                    }
                    saveTwilioConfig({ toNumber: phone }, fromChatId);
                    await sendTelegram(`✅ Destination phone number set to: \`${phone}\`!\nTest it with \`!testcall\`.`, fromChatId);
                    continue;
                }

                if (text.startsWith('!setcall')) {
                    const target = rawText.replace(/!setcall/i, '').trim();
                    const currentTarget = getCallMeBotUserForChat(fromChatId);
                    if (!target) {
                        await sendTelegram(
                            `📞 *CallMeBot Voice Settings*\n\n` +
                            `Current CallMeBot User: \`${currentTarget || 'Not configured ❌'}\`\n\n` +
                            `*How to set your Telegram account for free voice calls:*\n` +
                            `\`!setcall @your_telegram_username\`\n\n` +
                            `⚠️ *IMPORTANT ONE-TIME SETUP:* Telegram requires you to authorize CallMeBot once:\n` +
                            `1️⃣ Open Telegram and search for: *@CallMeBot_txtbot*\n` +
                            `   (or tap: https://t.me/CallMeBot_txtbot)\n` +
                            `2️⃣ Press *START* or send */start*\n` +
                            `3️⃣ Send \`!testcallmebot\` to test your voice call!`,
                            fromChatId
                        );
                        continue;
                    }

                    const cleanTarget = target.startsWith('@') || target.startsWith('+') ? target : `@${target}`;
                    saveCallConfig(cleanTarget, fromChatId);
                    await sendTelegram(
                        `✅ *CallMeBot username saved:* \`${cleanTarget}\`\n\n` +
                        `⚠️ *ONE-TIME SETUP REQUIRED:* Telegram requires you to authorize CallMeBot once so it can ring you:\n` +
                        `1️⃣ Open: https://t.me/CallMeBot_txtbot\n` +
                        `2️⃣ Click *START* or send ` / start`\n\n` +
                        `👉 Once authorized, test your voice call immediately by sending:\n` +
                        `\`!testcallmebot\``,
                        fromChatId
                    );
                    continue;
                }

                if (text === '!testcallmebot' || text === '!testtelegramcall') {
                    const userCallTarget = getCallMeBotUserForChat(fromChatId);
                    if (!userCallTarget) {
                        await sendTelegram(
                            `⚠️ No CallMeBot user configured yet!\n\n` +
                            `Set your Telegram username with:\n` +
                            `\`!setcall @your_telegram_username\``,
                            fromChatId
                        );
                        continue;
                    }
                    await sendTelegram(`📞 Placing test voice call to *${userCallTarget}* via CallMeBot... Ringing now!`, fromChatId);
                    const callRes = await triggerCallMeBotVoiceCall(userCallTarget, "This is a test call for your Saveetha Attendance reminder. Voice call alerts are active and working!");
                    if (callRes.success) {
                        await sendTelegram(`✅ *Voice call dispatched to ${userCallTarget}!* Check your Telegram app for the incoming call.`, fromChatId);
                    } else {
                        await sendTelegram(`❌ *CallMeBot Call Failed:*\n\n${callRes.reason}`, fromChatId);
                    }
                    continue;
                }

                if (text === '!twiliostatus') {
                    if (!isSuperAdmin(fromChatId)) {
                        await sendTelegram(`⛔ Restricted to Super Admin only.`, fromChatId);
                        continue;
                    }
                    const userTwilio = getTwilioConfigForUser(fromChatId);
                    const mask = (s) => s ? (s.length > 8 ? `${s.substring(0, 4)}...${s.substring(s.length - 4)}` : '••••') : 'Not set';
                    await sendTelegram(
                        `📞 *Twilio Status (Account: ${fromChatId})*\n\n` +
                        `• Account SID: \`${mask(userTwilio.accountSid)}\`\n` +
                        `• Auth Token: \`${userTwilio.authToken ? 'Configured ✅' : 'Not set ❌'}\`\n` +
                        `• From Number: \`${userTwilio.fromNumber || 'Not set ❌'}\`\n` +
                        `• To Number: \`${userTwilio.toNumber || 'Not set ❌'}\`\n\n` +
                        `_Ready to place calls?_ ${userTwilio.accountSid && userTwilio.authToken && userTwilio.fromNumber && userTwilio.toNumber ? '🟢 YES' : '🔴 NO (Missing fields)'}`,
                        fromChatId
                    );
                    continue;
                }

                if (text === '!testcall' || text === '!testtwiliocall' || text === '!testhostelcall') {
                    if (!isSuperAdmin(fromChatId)) {
                        await sendTelegram(`⛔ Voice call test is restricted to Super Admin only.`, fromChatId);
                        continue;
                    }

                    const userTwilio = getTwilioConfigForUser(fromChatId);
                    // Check Twilio first
                    if (userTwilio.accountSid && userTwilio.authToken && userTwilio.fromNumber) {
                        if (!userTwilio.toNumber) {
                            await sendTelegram(`⚠️ No destination phone set! Please run: \`!setphone +91XXXXXXXXXX\``, fromChatId);
                            continue;
                        }
                        await sendTelegram(`📞 Placing cellular phone call to *${userTwilio.toNumber}* via Twilio... Ringing now!`, fromChatId);
                        const callRes = await triggerTwilioVoiceCall("This is a test call for your Saveetha Hostel Attendance reminder. Voice call alerts are active and working!", null, fromChatId);
                        if (callRes.success) {
                            await sendTelegram(
                                `✅ *Phone call placed successfully!*\n\n` +
                                `📱 *Ringing:* \`${callRes.to}\`\n` +
                                `🆔 *Call SID:* \`${callRes.sid}\`\n` +
                                `📊 *Status:* \`${callRes.status}\`\n\n` +
                                `Pick up your phone to hear the attendance reminder! 🚀`,
                                fromChatId
                            );
                        } else {
                            await sendTelegram(
                                `❌ *Twilio Call Failed:*\n\n${callRes.error}\n\n` +
                                `_Tip: If using a free Twilio trial account, the destination number (+91...) must be verified under "Verified Caller IDs" in your Twilio Console._`,
                                fromChatId
                            );
                        }
                        continue;
                    }

                    // Fallback to CallMeBot
                    const userCallFallback = getCallMeBotUserForChat(fromChatId);
                    if (userCallFallback) {
                        await sendTelegram(`📞 Placing call to *${userCallFallback}* via CallMeBot...`, fromChatId);
                        const callRes = await triggerCallMeBotVoiceCall(userCallFallback, "This is a test call for your Saveetha Hostel Attendance reminder.");
                        if (callRes.success) {
                            await sendTelegram(`✅ Call dispatched to ${userCallFallback}!`, fromChatId);
                        } else {
                            await sendTelegram(`❌ Call failed: ${callRes.reason || callRes.raw}`, fromChatId);
                        }
                        continue;
                    }

                    await sendTelegram(
                        `⚠️ *No phone service configured yet!*\n\n` +
                        `To have the bot call your phone via Twilio:\n` +
                        `1️⃣ Get your Twilio credentials (Account SID, Auth Token, Twilio Phone Number).\n` +
                        `2️⃣ Send this command here:\n` +
                        `\`!settwilio <AccountSid> <AuthToken> <FromNumber> <YourPhoneNumber>\`\n\n` +
                        `Example:\n` +
                        `\`!settwilio AC1234567890abcdef myToken +12055550199 +919876543210\``,
                        fromChatId
                    );
                    continue;
                }

                // ── Class Call Reminder Commands ──────────────────────────
                if (text.startsWith('!callremind') || text.startsWith('!remindcall') || text.startsWith('!classcall')) {
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;
                    const query = text.replace(/^!(callremind|remindcall|classcall)\s*/i, '').trim();
                    await scheduleClassCallReminder(fromChatId, session, query);
                    continue;
                }

                if (text === '!stopcall' || text === '!stopcalls' || text === '!stopremind') {
                    if (activeClassCallReminders.has(fromChatId)) {
                        const rem = activeClassCallReminders.get(fromChatId);
                        const className = rem.className;
                        stopClassCallReminder(fromChatId, 'Manual stop via command');
                        await sendTelegram(`🛑 *Class Call Reminder Stopped!*\n\nAll calls for *${className}* have been silenced.`, fromChatId);
                    } else {
                        await sendTelegram(`ℹ️ You don't have any active class call reminders running right now.\n\nTo set one, send: \`!callremind [class or time]\``, fromChatId);
                    }
                    continue;
                }

                if (text === '!callreminders' || text === '!activecalls') {
                    if (activeClassCallReminders.has(fromChatId)) {
                        const rem = activeClassCallReminders.get(fromChatId);
                        const isRinging = rem.intervalId !== null;
                        await sendTelegram(
                            `📞 *Active Class Call Reminder*\n\n` +
                            `📚 *Class:* *${rem.className}*\n` +
                            `⏰ *Class Starts:* *${rem.classTime}*\n` +
                            `📍 *Venue:* *${rem.venue}*\n` +
                            `⚡ *Status:* ${isRinging ? `🔔 Ringing now (Call #${rem.callCount}, every 5 min)` : `⏳ Scheduled (Calls begin 30 min before class)`}\n\n` +
                            `_👉 To stop calls:_ send \`!stopcall\` or reply *stop*`,
                            fromChatId
                        );
                    } else {
                        await sendTelegram(`ℹ️ No active class call reminders right now.\nSet one with: \`!callremind\``, fromChatId);
                    }
                    continue;
                }

                const isAbsentWord = [
                    '!absent', '!hostelabsent', 'absent', '/absent',
                    'hostel absent', 'i am absent', "i'm absent", 'im absent',
                    'absent today', 'absent tonight', 'mark absent', 'leave today', 'leave tonight'
                ].includes(text) || text.startsWith('!absent') || text.startsWith('/absent');

                if (isAbsentWord) {
                    markHostelAbsentToday(fromChatId);
                    await sendTelegram(
                        `🛑 *Recorded: You marked yourself ABSENT for tonight (${getTodayDateStrIST()})!*\n\n` +
                        `✅ All hostel phone call reminders are cancelled.\n` +
                        `✅ Attendance scanning has been disabled for tonight.\n\n` +
                        `_(If this was a mistake, reply_ \`!present\` _or_ \`!hostelpresent\` _to restore monitoring)_\n\n` +
                        `Goodnight! 🛌💤`,
                        fromChatId
                    );
                    continue;
                }

                const isPresentWord = [
                    '!present', '!hostelpresent', 'present', '/present',
                    'hostel present', 'i am present', "i'm present", 'im present', 'cancel absent'
                ].includes(text) || text.startsWith('!present') || text.startsWith('/present');

                if (isPresentWord) {
                    clearHostelAbsentToday(fromChatId);
                    await sendTelegram(
                        `🟢 *Absence Cancelled!*\n\n` +
                        `Hostel attendance monitoring has been restored for tonight.\n` +
                        `The bot will watch for OTP and notify you if attendance is needed.`,
                        fromChatId
                    );
                    continue;
                }

                if (text === '!testhostel' || text === '!testhostelflow') {
                    if (!isSuperAdmin(fromChatId)) {
                        await sendTelegram(`⛔ Restricted to Super Admin only.`, fromChatId);
                        continue;
                    }
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;
                    await sendTelegram(`🧪 *Starting Test Hostel Attendance Workflow Now...*`, fromChatId);
                    startHostelAttendanceWorkflow(session, { slot: 'HOS – HOSTEL ATTENDANCE' }, fromChatId);
                    continue;
                }

                if (text === '!stophostel') {
                    if (!isSuperAdmin(fromChatId)) {
                        await sendTelegram(`⛔ Restricted to Super Admin only.`, fromChatId);
                        continue;
                    }
                    if (!getHostelState(fromChatId).active) {
                        await sendTelegram(`ℹ️ Hostel attendance workflow is not active.`, fromChatId);
                        continue;
                    }
                    stopHostelAttendance('Manual stop by Super Admin', fromChatId);
                    await sendTelegram(`🛑 *Hostel attendance workflow stopped manually.*`, fromChatId);
                    continue;
                }

                if (text.startsWith('!workflow') || text.startsWith('!requests')) {
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;
                    const args = text.trim().split(/\s+/).slice(1).join(' ').trim();
                    await sendTelegram(`⏳ Fetching your workflow requests, please wait...`, fromChatId);
                    try {
                        const msg = await fetchWorkflowRequests(session.context, session.config, args);
                        await sendTelegram(msg, fromChatId);
                    } catch (err) {
                        await sendTelegram(`❌ Failed to fetch workflow requests: ${err.message}`, fromChatId);
                    }
                    continue;
                }

                if (text === '!attendance' || text === '!att') {
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;
                    await sendTelegram(`⏳ Fetching your attendance, please wait...`, fromChatId);
                    try {
                        const data = await fetchAttendance(session.context, session.config);
                        let msg = formatAttendance(data, session.config.name);
                        msg += `\n\n_💡 Tip: Type_ \`!bunk\` _to calculate how many classes you can skip while maintaining 80%!_`;
                        await sendTelegram(msg, fromChatId);
                        // SYNC to GIST for the Pod to read silently
                        syncFileToGist('saveetha_attendance.txt', formatAttendance(data, session.config.name));
                    } catch (err) {
                        await sendTelegram(`❌ Failed to fetch attendance: ${err.message}`, fromChatId);
                    }
                    continue;
                }

                if (text === '!bunk') {
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;
                    await sendTelegram(`⏳ Fetching your subjects...`, fromChatId);
                    try {
                        const data = await fetchAttendance(session.context, session.config);
                        if (!data || data.length === 0) {
                            await sendTelegram(`⚠️ No subjects found.`, fromChatId);
                            continue;
                        }

                        let msg = `🧮 *Select a Subject to Calculate Bunk Stats (80% Limit)*\n\n`;
                        data.forEach((item, i) => {
                            msg += `🔹 ${item.subject.replace(/([_*`\[])/g, '\\$1')}\n`;
                        });
                        msg += `\n_Reply with_ \`!bunk <subject>\` _(e.g., !bunk calculus) to calculate!_`;
                        await sendTelegram(msg, fromChatId);
                    } catch (err) {
                        await sendTelegram(`❌ Error: ${err.message}`, fromChatId);
                    }
                    continue;
                }

                if (text.startsWith('!bunk ')) {
                    const session = await getOrSpawnSession(fromChatId, userConfig);
                    if (!session) continue;

                    let rawArgs = text.substring(6).trim();
                    let odCount = 0;
                    const odMatch = rawArgs.match(/(\d+)\s*(?:od|on-?duty)/i) || rawArgs.match(/(?:od|on-?duty)\s*(\d+)/i);
                    if (odMatch) {
                        odCount = parseInt(odMatch[1], 10);
                        rawArgs = rawArgs.replace(odMatch[0], '').replace(/\b(?:with|classes|sessions|in|for)\b/gi, '').trim();
                    }
                    const keyword = rawArgs.toLowerCase();
                    if (!keyword) {
                        await sendTelegram(`❌ Please provide a keyword. Example: \`!bunk calculus\` or \`!bunk python 2 od\``, fromChatId);
                        continue;
                    }

                    await sendTelegram(`🔍 Searching for subject matching "${keyword}"...`, fromChatId);

                    try {
                        const allSubjects = await fetchAttendance(session.context, session.config);

                        let matchedIndex = -1;
                        // First try to check if the keyword is just an exact number (like old behavior)
                        if (/^\d+$/.test(keyword)) {
                            const idx = parseInt(keyword) - 1;
                            if (idx >= 0 && idx < allSubjects.length) {
                                matchedIndex = idx;
                            }
                        }

                        // Otherwise search by keyword match
                        if (matchedIndex === -1) {
                            matchedIndex = allSubjects.findIndex(s => s.subject.toLowerCase().includes(keyword));
                        }

                        if (matchedIndex === -1) {
                            await sendTelegram(`❌ Could not find any subject matching "${keyword}". Try using a word from the subject title.`, fromChatId);
                            continue;
                        }

                        const matchedSubjectObj = allSubjects[matchedIndex];
                        const matchedSubject = matchedSubjectObj.subject;
                        const calcMsg = odCount > 0
                            ? `🧮 Calculating bunk & cutoff stats for *${matchedSubject}* with *${odCount} OD class(es)*...`
                            : `🧮 Calculating bunk stats for *${matchedSubject}*... Please wait...`;
                        await sendTelegram(calcMsg, fromChatId);

                        const data = await fetchBunkStatsForSubject(session.context, session.config, matchedSubject, matchedSubjectObj, odCount);
                        const msg = formatBunkStats(data, session.config.name, odCount);
                        await sendTelegram(msg, fromChatId);
                    } catch (err) {
                        await sendTelegram(`❌ Failed to calculate bunk stats: ${err.message}`, fromChatId);
                    }
                    continue;
                }

                if (text.toLowerCase().startsWith('!adminnotify')) {
                    if (!isSuperAdmin(fromChatId)) {
                        await sendTelegram(`❌ You are not authorized to use this command.`, fromChatId);
                        continue;
                    }
                    const param = text.substring(12).trim().toLowerCase();
                    if (param === 'on') {
                        superAdminNotificationsEnabled = true;
                        saveAdminNotifyConfig();
                        await sendTelegram(`✅ Super admin notifications turned ON.`, fromChatId);
                    } else if (param === 'off') {
                        superAdminNotificationsEnabled = false;
                        saveAdminNotifyConfig();
                        await sendTelegram(`❌ Super admin notifications turned OFF.`, fromChatId);
                    } else {
                        await sendTelegram(`ℹ️ Usage: \`!adminnotify on\` or \`!adminnotify off\`\nCurrent Status: ${superAdminNotificationsEnabled ? 'ON' : 'OFF'}`, fromChatId);
                    }
                    continue;
                }

                // ── !book / !unbook / !scan & Super-Admin !bookfor / !scanfor / !unbookfor ──
                const lowerCmd = text.toLowerCase();
                const isProxyBook = lowerCmd.startsWith('!bookfor');
                const isProxyScan = lowerCmd.startsWith('!scanfor');
                const isProxyUnbook = lowerCmd.startsWith('!unbookfor');
                const isProxyCmd = isProxyBook || isProxyScan || isProxyUnbook;

                const isUnbook = lowerCmd.startsWith('!unbook') || isProxyUnbook;
                const isScan = lowerCmd.startsWith('!scan') || isProxyScan;
                if (!lowerCmd.startsWith('!book') && !isUnbook && !isScan && !isProxyCmd) {
                    if (text.startsWith('!')) {
                        const cmd = rawText.split(/\s+/)[0];
                        await sendTelegram(`⚠️ Unrecognized command: \`${cmd}\`\n\n👉 *Available Commands:*\n• \`!impact <from> to <to>\` — Calculate attendance impact of leave/OD\n• \`!att\` or \`!attendance\` — View live attendance stats\n• \`!bunk [subject]\` — Calculate bunk & cutoff classes\n• \`!tt\` or \`!timetable\` — View timetable\n• \`!book <subject> @ <time>\` — Auto-book slots\n• \`!report <issue>\` — Report a problem to admin`, fromChatId);
                    }
                    continue;
                }

                let taskUserConfig = userConfig;
                let taskSessionKey = fromChatId;
                let rawParams = '';

                if (isProxyCmd) {
                    if (!isSuperAdmin(fromChatId)) {
                        await sendTelegram(`⛔ Only Super Admin can use \`!bookfor\`, \`!scanfor\`, or \`!unbookfor\`.`, fromChatId);
                        continue;
                    }
                    // Preserve original password casing from rawText
                    const withoutCmd = rawText.replace(/^!(bookfor|scanfor|unbookfor)\s*/i, '').trim();
                    const matchCreds = withoutCmd.match(/^(\S+)\s+(\S+)\s+([\s\S]+)$/);
                    if (!matchCreds) {
                        await sendTelegram(
                            `⚠️ *Usage:*\n` +
                            `• \`!bookfor <username> <password> <slot> [@ time] [$ venue] [~ date]\`\n` +
                            `• \`!scanfor <username> <password> <slot> [@ time]\`\n` +
                            `• \`!unbookfor <username> <password> <slot> [@ time]\`\n\n` +
                            `*Example:*\n` +
                            `\`!bookfor 25005710 Pass@123 CAT @ 10:00 AM\``,
                            fromChatId
                        );
                        continue;
                    }
                    const targetUser = matchCreds[1].trim();
                    const targetPass = matchCreds[2].trim();
                    rawParams = matchCreds[3].trim();
                    taskSessionKey = `proxy_${targetUser}`;
                    taskUserConfig = {
                        user: targetUser,
                        pass: targetPass,
                        name: `User ${targetUser}`,
                        isProxy: true,
                        notifyChatId: fromChatId
                    };
                    await sendTelegram(
                        `🔐 *Super Admin Proxy ${isUnbook ? 'Unbooking' : (isScan ? 'Scan' : 'Booking')}*\n` +
                        `👤 *Target Roll:* \`${targetUser}\`\n` +
                        `⏳ Logging in with provided credentials & processing \`${rawParams}\`...`,
                        fromChatId
                    );
                } else {
                    rawParams = text.substring(isUnbook ? 7 : (isScan ? 5 : 5)).trim();
                }
                let keyword = '';
                let targetTime = '';
                let targetVenue = '';
                let targetDate = '';
                let startTime = '';

                // Find the first symbol to separate keyword from modifiers
                const symbols = ['@', '~', '$', '#'];
                let firstSymbolIndex = rawParams.length;
                symbols.forEach(sym => {
                    const idx = rawParams.indexOf(sym);
                    if (idx !== -1 && idx < firstSymbolIndex) firstSymbolIndex = idx;
                });

                keyword = rawParams.substring(0, firstSymbolIndex).trim();

                let modifiers = rawParams.substring(firstSymbolIndex);
                if (modifiers.includes('@')) targetTime = modifiers.split('@')[1].split(/[~$\#]/)[0].trim();
                if (modifiers.includes('~')) targetDate = modifiers.split('~')[1].split(/[@$\#]/)[0].trim();
                if (modifiers.includes('$')) targetVenue = modifiers.split('$')[1].split(/[@~\#]/)[0].trim().replace(/^(room|hall|lab|venue|in)\s+/i, '').trim();
                if (modifiers.includes('#')) startTime = modifiers.split('#')[1].split(/[@~$]/)[0].trim();

                if (!keyword && !(isUnbook && targetTime)) {
                    await sendTelegram(`⚠️ Please provide a keyword or target time. Example: \`!book CAT\` or \`!unbook @ 03:00 PM\``, fromChatId);
                    continue;
                }

                // 1. Inspect targetTime for typos/misspellings
                if (targetTime) {
                    const inspected = inspectTimeString(targetTime);
                    if (!inspected.isValid) {
                        if (inspected.isTypo && inspected.suggestedTime) {
                            pendingTimeConfirmations.set(fromChatId, {
                                keyword, targetTime: inspected.suggestedTime, targetVenue, targetDate, startTime,
                                isScan, isUnbook, fromChatId, userConfig: taskUserConfig, sessionKey: taskSessionKey,
                                isTypoConfirmation: true,
                                originalWrongTime: targetTime,
                                suggestedTime: inspected.suggestedTime,
                                wrongSuffix: inspected.wrongSuffix,
                                suggestedMeridian: inspected.suggestedMeridian
                            });

                            await sendTelegram(
                                `❓ *Did you mean "${inspected.suggestedTime}"?*\n\n` +
                                `You entered: \`${targetTime}\`\n` +
                                `The suffix "*${inspected.wrongSuffix}*" looks misspelled (did you mean *${inspected.suggestedMeridian}*?).\n\n` +
                                `👉 Reply *yes* or *commit* to use *${inspected.suggestedTime}*.\n` +
                                `👉 Reply *no* to cancel, or re-type your command.`,
                                fromChatId
                            );
                            continue;
                        } else {
                            await sendTelegram(
                                `❌ *Invalid Time Format: "${targetTime}"*\n` +
                                `Please specify a valid time like \`10:00 AM\` or \`03:00 PM\`.\n` +
                                `Task was not scheduled.`,
                                fromChatId
                            );
                            continue;
                        }
                    }
                    targetTime = inspected.formatted;
                }

                // 2. Inspect startTime for typos/misspellings
                if (startTime) {
                    const inspected = inspectTimeString(startTime);
                    if (!inspected.isValid) {
                        if (inspected.isTypo && inspected.suggestedTime) {
                            pendingTimeConfirmations.set(fromChatId, {
                                keyword, targetTime, targetVenue, targetDate, startTime: inspected.suggestedTime,
                                isScan, isUnbook, fromChatId, userConfig: taskUserConfig, sessionKey: taskSessionKey,
                                isTypoConfirmation: true,
                                originalWrongTime: startTime,
                                suggestedTime: inspected.suggestedTime,
                                wrongSuffix: inspected.wrongSuffix,
                                suggestedMeridian: inspected.suggestedMeridian
                            });

                            await sendTelegram(
                                `❓ *Did you mean "${inspected.suggestedTime}"?*\n\n` +
                                `You entered: \`${startTime}\`\n` +
                                `The suffix "*${inspected.wrongSuffix}*" looks misspelled (did you mean *${inspected.suggestedMeridian}*?).\n\n` +
                                `👉 Reply *yes* or *commit* to use *${inspected.suggestedTime}*.\n` +
                                `👉 Reply *no* to cancel, or re-type your command.`,
                                fromChatId
                            );
                            continue;
                        } else {
                            await sendTelegram(
                                `❌ *Invalid Time Format: "${startTime}"*\n` +
                                `Please specify a valid time like \`10:00 AM\` or \`03:00 PM\`.\n` +
                                `Task was not scheduled.`,
                                fromChatId
                            );
                            continue;
                        }
                    }
                    startTime = inspected.formatted;
                }

                // 3. Check if targetTime or startTime is outside normal college hours (8:00 AM - 6:00 PM)
                const targetCheck = isOutsideNormalHours(targetTime);
                const startCheck = isOutsideNormalHours(startTime);
                const unusual = targetCheck || startCheck;

                if (unusual) {
                    pendingTimeConfirmations.set(fromChatId, {
                        keyword, targetTime, targetVenue, targetDate, startTime,
                        isScan, isUnbook, fromChatId, userConfig: taskUserConfig, sessionKey: taskSessionKey,
                        unusualTime: unusual.timeStr,
                        isTooEarly: unusual.isTooEarly,
                        isTypoConfirmation: false
                    });

                    const actionName = isUnbook ? 'unbooking' : (isScan ? 'scan' : 'booking');
                    const reason = unusual.isTooEarly ? 'too early' : 'outside normal college hours (after 6:00 PM)';
                    const warningMsg =
                        `⚠️ *Unusual Time Warning: ${unusual.timeStr}*\n\n` +
                        `The specified time is *${reason}* (normal college hours are *8:00 AM – 6:00 PM*).\n\n` +
                        `Should we commit this ${actionName} task for *${keyword}* anyway?\n\n` +
                        `👉 Reply *yes* or *commit* to proceed.\n` +
                        `👉 Reply *no* or *cancel* to abort.`;

                    await sendTelegram(warningMsg, fromChatId);
                    continue;
                }

                await executeBookingTask({
                    keyword, targetTime, targetVenue, targetDate, startTime,
                    isScan, isUnbook, fromChatId, userConfig: taskUserConfig, sessionKey: taskSessionKey
                });
            }
        } catch (pollErr) {
            console.error('[Bot] Poll error:', pollErr.message);
        }

        // Small pause between polls (getUpdates uses long-polling of 30s already)
        await new Promise(resolve => setTimeout(resolve, 1000));
    }

    // Periodic live scan digest for Super Admin (every 2 minutes, only when other users have active scans)
    setInterval(() => {
        if (!scanMonitorEnabled) return;
        const otherScans = Array.from(activeTasks.values()).filter(t => !isSuperAdmin(t.fromChatId) && !t.stopRequested);
        if (otherScans.length === 0) return;

        let msgOut = `📡 *Live User Slot Scans (${otherScans.length} active)*\n\n`;
        otherScans.forEach(t => {
            const uName = t.userConfig?.name || (ACCOUNTS[t.fromChatId]?.name) || 'Unknown';
            const uRoll = t.userConfig?.user || (ACCOUNTS[t.fromChatId]?.user) || '?';
            const mode = t.isUnbook ? '!unbook' : (t.isScan ? '!scan' : '!book');
            const ageMin = t.startedAt ? Math.max(0, Math.floor((Date.now() - t.startedAt) / 60000)) : 0;
            msgOut += `• *${uName}* (\`${uRoll}\` | \`${t.fromChatId}\`)\n` +
                `  \`${mode}\` *${t.keyword}*${t.targetTime ? ` @ ${t.targetTime}` : ''}${t.targetDate ? ` ~ ${t.targetDate}` : ''} — ${t.phase} (${ageMin}m)\n` +
                `  🚫 \`!block ${t.fromChatId}\` | 🛑 \`!stopuser ${t.fromChatId}\`\n`;
        });
        for (const adminId of getAdminChatIds()) {
            sendTelegram(msgOut, adminId).catch(() => { });
        }
    }, 2 * 60 * 1000);

    async function executeBookingTask(params) {
        const { keyword, targetTime, targetVenue, targetDate, startTime, isScan, isUnbook, fromChatId, userConfig, sessionKey } = params;
        const taskId = ++taskIdCounter;
        const task = {
            keyword, targetTime, targetVenue, targetDate, startTime,
            phase: 'Initializing',
            stopRequested: false,
            page: null,
            isScan, isUnbook, fromChatId, userConfig,
            sessionKey: sessionKey || fromChatId,
            startedAt: Date.now(),
            lastScanAt: Date.now(),
            scanCount: 0
        };
        activeTasks.set(taskId, task);
        saveTasks();

        console.log(`[Bot] New Task [${taskId}]: ${isUnbook ? '!unbook' : (isScan ? '!scan' : '!book')} "${keyword}"${targetTime ? ` @ ${targetTime}` : ''}${targetDate ? ` ~ ${targetDate}` : ''}${targetVenue ? ` $ ${targetVenue}` : ''}${startTime ? ` # ${startTime}` : ''} (session=${task.sessionKey})`);

        const taskTypeStr = isScan ? '!scan' : (isUnbook ? '!unbook' : '!book');
        const userName = (ACCOUNTS[fromChatId] && ACCOUNTS[fromChatId].name) ? ACCOUNTS[fromChatId].name : fromChatId;
        const detailsStr = `${task.keyword}${task.targetTime ? ` @ ${task.targetTime}` : ''}${task.targetDate ? ` ~ ${task.targetDate}` : ''}${task.targetVenue ? ` $ ${task.targetVenue}` : ''}${task.startTime ? ` # ${task.startTime}` : ''}`;
        await notifyAdmins(`🔔 *Task Started*\n👤 *User:* ${userName} (\`${fromChatId}\`)\n📋 *Task:* \`${taskTypeStr}\` ${detailsStr}`, fromChatId);

        startTaskLoop(taskId, task);
    }

    async function startTaskLoop(taskId, task) {
        const { keyword, targetTime, targetVenue, targetDate, startTime, isScan, isUnbook, fromChatId, userConfig } = task;
        const sessionKey = task.sessionKey || fromChatId;
        let taskPage = null;
        try {
            if (startTime && !task.timerFinished) {
                const delayMs = getDelayMsUntil(startTime);
                if (delayMs > 0) {
                    const delayMins = Math.round(delayMs / 60000);
                    await sendTelegram(`⏱️ *Timer Active [${keyword}]*\nWaiting ${delayMins} min(s) until ${startTime}.\n_You can still start other bookings!_`, fromChatId);
                    task.phase = `Waiting until ${startTime}`;
                    saveTasks();
                    const endTime = Date.now() + delayMs;
                    while (Date.now() < endTime) {
                        if (task.stopRequested) break;
                        await new Promise(resolve => setTimeout(resolve, 2000));
                    }
                    task.timerFinished = true;
                    saveTasks();
                }
            }

            if (task.stopRequested) {
                await sendTelegram(`🛑 Task *${keyword}* was cancelled.`, fromChatId);
                return;
            }

            // Get user's pre-authenticated session (or target user's proxy session)
            let session = USER_SESSIONS.get(sessionKey);
            const passChanged = session && userConfig && session.config && session.config.pass !== userConfig.pass;
            if (!isSessionAlive(session) || passChanged) {
                if (session) {
                    try { await session.context.close().catch(() => { }); } catch (_) { }
                    USER_SESSIONS.delete(sessionKey);
                }
                if (sessionKey === fromChatId) {
                    await sendTelegram(`⏳ Your session was not found (bot may have restarted). Attempting to log you in now, please wait...`, fromChatId);
                }
                const activeBrowser = await ensureBrowser();
                const success = await spawnUserSession(activeBrowser, sessionKey, userConfig);
                if (!success) {
                    const errInfo = lastUserErrors.get(String(fromChatId));
                    const reason = errInfo && errInfo.error ? `\n⚠️ *Reason:* ${errInfo.error}` : '';
                    await sendTelegram(`❌ Failed to initialize session for \`${userConfig?.user || sessionKey}\`.${reason}`, fromChatId);
                    return;
                }
                session = USER_SESSIONS.get(sessionKey);
            }

            // Use the "Hot Tab" if it's not busy and still open, otherwise open a temporary one
            let isUsingPersistent = false;
            if (!session.isBusy && session.persistentPage && !session.persistentPage.isClosed()) {
                taskPage = session.persistentPage;
                session.isBusy = true;
                isUsingPersistent = true;
                console.log(`[Bot] Using Hot Tab for ${userConfig.name}`);
            } else {
                try {
                    taskPage = await session.context.newPage();
                    console.log(`[Bot] Hot Tab busy or closed, opened temp tab for ${userConfig.name}`);
                } catch (newPageErr) {
                    console.error(`[Bot] Failed to create new page for task:`, newPageErr.message);
                    await sendTelegram(`⚠️ Failed to open browser tab for task: ${newPageErr.message}`, fromChatId);
                    return;
                }
            }

            taskPage._userConfig = userConfig;
            task.page = taskPage;

            if (isScan) {
                let scanCount = 1;
                while (!task.stopRequested) {
                    task.scanCount = scanCount;
                    task.lastScanAt = Date.now();
                    task.phase = `Scanning (Check #${scanCount})`;
                    // Removed saveTasks() here to avoid GitHub API 403 secondary rate limits.
                    if (scanCount === 1) {
                        await sendTelegram(`🔎 *Scanning Mode Active* for *${keyword}*${targetTime ? ` at *${targetTime}*` : ''}${targetDate ? ` on *${targetDate}*` : ''}${targetVenue ? ` in venue *${targetVenue}*` : ''}\nChecking every 5 seconds... Use \`!stop\` to cancel.`, fromChatId);
                    }

                    try {
                        const success = await runBookingOnPage(taskPage, keyword, targetTime, targetVenue, targetDate, true, fromChatId);
                        if (success) {
                            console.log(`[Bot] Scan #${scanCount}: Slot found and booked for "${keyword}"`);
                            break;
                        }
                        if (scanCount === 1) {
                            console.log(`[Bot] Scan #${scanCount}: Slot not found for "${keyword}", reporting to user...`);
                            // On first fail, we send a notification so the user knows it's not there yet
                            await runBookingOnPage(taskPage, keyword, targetTime, targetVenue, targetDate, false, fromChatId);
                        } else {
                            console.log(`[Bot] Scan #${scanCount}: Slot not found for "${keyword}", retrying in 5s...`);
                        }
                    } catch (scanErr) {
                        console.error(`[Bot] Scan #${scanCount} error for "${keyword}":`, scanErr.message);
                        if (scanCount === 1) {
                            await sendTelegram(`❌ Error during initial scan: ${scanErr.message}`, fromChatId);
                        }
                    }

                    scanCount++;
                    // Wait 5 seconds before next scan (check stopRequested every 1s)
                    for (let i = 0; i < 5; i++) {
                        if (task.stopRequested) break;
                        await new Promise(r => setTimeout(r, 1000));
                    }
                }
            } else if (isUnbook) {
                task.phase = 'Cancelling slot';
                saveTasks();
                await sendTelegram(`⏳ Processing Cancellation for *${keyword}*...`, fromChatId);
                await runUnbookingOnPage(taskPage, keyword, targetTime, fromChatId);
            } else {
                task.phase = 'Booking on portal';
                saveTasks();
                await sendTelegram(`🚀 *Booking started!* (${isUsingPersistent ? 'Hot Tab' : 'New Tab'})\n🎯 Slot: *${keyword}*${targetTime ? ` at *${targetTime}*` : ''}${targetDate ? ` on *${targetDate}*` : ''}${targetVenue ? ` in venue *${targetVenue}*` : ''}\nPlease wait...`, fromChatId);
                await runBookingOnPage(taskPage, keyword, targetTime, targetVenue, targetDate, false, fromChatId);
            }
        } catch (err) {
            console.error(`[Bot] Task ${taskId} Error:`, err.message);
            await sendTelegram(`❌ Error [${keyword}]: ${err.message}`, fromChatId);
        } finally {
            const session = USER_SESSIONS.get(fromChatId);
            if (taskPage) {
                if (session && taskPage === session.persistentPage) {
                    session.isBusy = false;
                    await taskPage.goto('https://learner.saveetha.in/academicevents/event-booking/').catch(() => { });
                } else {
                    await taskPage.close().catch(() => { });
                }
            }
            removeTask(taskId);
        }
    }
}

main().catch(async (err) => {
    console.error('[Bot] Fatal error:', err);
    await sendTelegram(`❌ *Bot crashed:* ${err.message}`).catch(() => { });
    process.exit(1);
});
