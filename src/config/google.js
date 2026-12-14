import path from 'node:path';
import fs from 'fs-extra';
import http from 'node:http';
import readline from 'node:readline';
import { google } from 'googleapis';
import { getGoogleCredentials } from './auth.js';
import { logger } from '../utils/logger.js';

const OAUTH_CLIENT_PATH = path.resolve(process.cwd(), 'oauth_client.json');
const OAUTH_TOKEN_PATH = path.resolve(process.cwd(), 'src/auth/oauth_token.json');
const DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive'];
const REDIRECT_PORT = Number(process.env.OAUTH_PORT) || 3000;
const REDIRECT_URI = process.env.OAUTH_REDIRECT_URI || 'http://localhost:3000';

let cachedDriveClient = null;
let cachedSheetsClient = null;

// ── OAuth2 untuk Drive ──────────────────────────────────────────────────────

function createOAuthClient() {
  const raw = fs.readFileSync(OAUTH_CLIENT_PATH, 'utf8');
  const keys = JSON.parse(raw);
  const key = keys.installed || keys.web;
  return new google.auth.OAuth2(key.client_id, key.client_secret, REDIRECT_URI);
}

async function loadSavedToken(oAuth2Client) {
  try {
    const content = await fs.readFile(OAUTH_TOKEN_PATH, 'utf8');
    const token = JSON.parse(content);
    oAuth2Client.setCredentials({
      access_token: token.access_token,
      refresh_token: token.refresh_token,
      expiry_date: token.expiry_date,
      token_type: token.token_type,
      scope: token.scope
    });
    return true;
  } catch {
    return false;
  }
}

async function saveToken(oAuth2Client) {
  const creds = oAuth2Client.credentials;
  let existing = {};
  try {
    existing = JSON.parse(await fs.readFile(OAUTH_TOKEN_PATH, 'utf8'));
  } catch {}

  const toSave = {
    access_token: creds.access_token || existing.access_token,
    refresh_token: creds.refresh_token || existing.refresh_token,
    scope: creds.scope || existing.scope,
    token_type: creds.token_type || existing.token_type,
    expiry_date: creds.expiry_date || existing.expiry_date
  };

  await fs.ensureDir(path.dirname(OAUTH_TOKEN_PATH));
  await fs.writeFile(OAUTH_TOKEN_PATH, JSON.stringify(toSave, null, 2));
}

async function runOAuthFlow(oAuth2Client) {
  return new Promise((resolve, reject) => {
    const authUrl = oAuth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: DRIVE_SCOPES,
      prompt: 'consent'
    });

    console.log('\n========================================');
    console.log('Buka URL berikut di browser untuk otorisasi Google Drive:');
    console.log('\n' + authUrl + '\n');
    console.log('Jika dijalankan di server (Pterodactyl): setelah klik Izinkan, browser akan');
    console.log('menampilkan "localhost menolak terhubung". Itu normal. Salin URL lengkap dari');
    console.log('address bar (http://localhost:3000/?code=...) lalu tempel ke kolom');
    console.log('"Type a command" di console ini dan tekan Enter.');
    console.log('(Di PC lokal, callback otomatis ditangkap di ' + REDIRECT_URI + ')');
    console.log('========================================\n');

    let done = false;
    let server = null;
    let rl = null;

    const cleanup = () => {
      try { server?.close(); } catch {}
      try { rl?.close(); } catch {}
    };

    const finish = async (code) => {
      if (done) return;
      done = true;
      try {
        const { tokens } = await oAuth2Client.getToken(code);
        oAuth2Client.setCredentials(tokens);
        await saveToken(oAuth2Client);
        logger.info('OAuth token berhasil disimpan — tidak perlu login lagi');
        cleanup();
        resolve();
      } catch (err) {
        cleanup();
        reject(err);
      }
    };

    // Ambil code dari URL lengkap, query string, atau code mentah
    const extractCode = (input) => {
      const text = input.trim();
      if (!text) return null;
      try {
        const code = new URL(text).searchParams.get('code');
        if (code) return code;
      } catch {}
      const match = text.match(/[?&]code=([^&\s]+)/);
      if (match) return decodeURIComponent(match[1]);
      if (/^4\/[\w-]+/.test(text)) return text;
      return null;
    };

    // Mode server: tempel URL/code lewat stdin (console Pterodactyl)
    rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const code = extractCode(line);
      if (code) finish(code);
      else if (line.trim()) console.log('Tidak ada "code=" di input tadi. Tempel URL lengkap dari address bar.');
    });

    // Mode lokal: tangkap callback HTTP otomatis
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, REDIRECT_URI);
      const code = url.searchParams.get('code');
      if (!code) {
        res.end('Tidak ada code. Coba lagi.');
        return;
      }
      res.end('<h2>Otorisasi berhasil! Tutup tab ini dan kembali ke terminal.</h2>');
      finish(code);
    });

    server.listen(REDIRECT_PORT, () => {
      logger.info(`OAuth server listening on port ${REDIRECT_PORT}`);
    });

    // Port bentrok tidak fatal: mode tempel via console tetap jalan
    server.on('error', (err) => {
      logger.warn({ err: err.message }, 'OAuth callback server gagal start, pakai mode tempel URL via console');
    });
  });
}

async function getOAuthDriveClient() {
  if (cachedDriveClient) return cachedDriveClient;

  const oAuth2Client = createOAuthClient();
  const hasToken = await loadSavedToken(oAuth2Client);

  if (!hasToken) {
    // Hanya terjadi sekali — pertama kali setup
    await runOAuthFlow(oAuth2Client);
  }

  // Auto-refresh token otomatis saat expired, tidak perlu interaksi user
  oAuth2Client.on('tokens', async (tokens) => {
    const updated = { ...oAuth2Client.credentials, ...tokens };
    oAuth2Client.setCredentials(updated);
    await saveToken(oAuth2Client);
    logger.info('OAuth token di-refresh otomatis');
  });

  cachedDriveClient = google.drive({ version: 'v3', auth: oAuth2Client });
  return cachedDriveClient;
}

// ── Service Account untuk Sheets ───────────────────────────────────────────

function getSheetsClient() {
  if (cachedSheetsClient) return cachedSheetsClient;

  const credentials = getGoogleCredentials();
  if (!credentials) throw new Error('Google credentials are not configured.');

  const auth = new google.auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: ['https://www.googleapis.com/auth/spreadsheets']
  });

  cachedSheetsClient = google.sheets({ version: 'v4', auth });
  return cachedSheetsClient;
}

// ── Export ──────────────────────────────────────────────────────────────────

export async function getGoogleClients() {
  const drive = await getOAuthDriveClient();
  const sheets = getSheetsClient();
  return { drive, sheets };
}

export async function createSpreadsheet(sheets, title) {
  const response = await sheets.spreadsheets.create({
    requestBody: { properties: { title } },
    fields: 'spreadsheetId'
  });
  return response.data;
}
