const { app, BrowserWindow, ipcMain, desktopCapturer, session, safeStorage } = require('electron');
const fs = require('fs').promises;
const path = require('path');

const EMAIL_VERIFICATION_PROTOCOL = 'soundlo';
let mainWindow = null;
let rendererReady = false;
let pendingVerificationTicket = null;
const hasSingleInstanceLock = app.requestSingleInstanceLock();

function getAuthSessionPath() {
  return path.join(app.getPath('userData'), 'auth-session.dat');
}

ipcMain.handle('auth:load-session', async () => {
  let encryptedSession;
  try {
    encryptedSession = await fs.readFile(getAuthSessionPath());
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }

  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure session storage is unavailable');
  }

  const savedSession = JSON.parse(safeStorage.decryptString(encryptedSession));
  if (
    !savedSession ||
    typeof savedSession.token !== 'string' ||
    typeof savedSession.username !== 'string'
  ) {
    throw new Error('Saved session is invalid');
  }
  return savedSession;
});

ipcMain.handle('auth:save-session', async (_event, savedSession) => {
  if (
    !savedSession ||
    typeof savedSession.token !== 'string' ||
    typeof savedSession.username !== 'string'
  ) {
    throw new Error('Cannot save an invalid session');
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure session storage is unavailable');
  }

  await fs.mkdir(app.getPath('userData'), { recursive: true });
  const encryptedSession = safeStorage.encryptString(JSON.stringify(savedSession));
  await fs.writeFile(getAuthSessionPath(), encryptedSession);
});

ipcMain.handle('auth:clear-session', async () => {
  try {
    await fs.unlink(getAuthSessionPath());
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
});

function sendPendingVerificationTicket() {
  if (!pendingVerificationTicket || !rendererReady || !mainWindow || mainWindow.isDestroyed()) return;
  const ticket = pendingVerificationTicket;
  pendingVerificationTicket = null;
  mainWindow.webContents.send('auth:verification-ticket', ticket);
}

function handleVerificationDeepLink(link) {
  if (typeof link !== 'string') return;

  let parsed;
  try {
    parsed = new URL(link);
  } catch {
    return;
  }
  if (parsed.protocol !== `${EMAIL_VERIFICATION_PROTOCOL}:` || parsed.hostname !== 'auth') return;

  const ticket = parsed.searchParams.get('ticket');
  if (!ticket || !/^[a-f0-9]{64}$/i.test(ticket)) return;
  pendingVerificationTicket = ticket;

  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    sendPendingVerificationTicket();
  } else if (app.isReady()) {
    createWindow();
  }
}

ipcMain.on('auth:renderer-ready', event => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  rendererReady = true;
  sendPendingVerificationTicket();
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1100,
    height: 750,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: false,
      nodeIntegration: true
    }
  });
  mainWindow = win;
  rendererReady = false;
  win.webContents.on('did-start-loading', () => {
    rendererReady = false;
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    rendererReady = false;
  });

  win.loadFile('index.html');

  // Allow screen share: handle the display media request
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    desktopCapturer.getSources({ types: ['screen', 'window'] }).then((sources) => {
      // For simplicity, grab the first screen. You can build a picker UI using
      // the full `sources` list (each has id, name, thumbnail) if you want the
      // user to choose which screen/window to share.
      callback({ video: sources[0], audio: 'loopback' });
    });
  }, { useSystemPicker: true });
}

if (hasSingleInstanceLock) {
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(
      EMAIL_VERIFICATION_PROTOCOL,
      process.execPath,
      [path.resolve(process.argv[1])]
    );
  } else {
    app.setAsDefaultProtocolClient(EMAIL_VERIFICATION_PROTOCOL);
  }

  app.on('open-url', (event, link) => {
    event.preventDefault();
    handleVerificationDeepLink(link);
  });

  app.on('second-instance', (_event, commandLine) => {
    const link = commandLine.find(argument =>
      argument.toLowerCase().startsWith(`${EMAIL_VERIFICATION_PROTOCOL}://`)
    );
    if (link) handleVerificationDeepLink(link);
    else if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    createWindow();
    const initialLink = process.argv.find(argument =>
      argument.toLowerCase().startsWith(`${EMAIL_VERIFICATION_PROTOCOL}://`)
    );
    if (initialLink) handleVerificationDeepLink(initialLink);
  });
} else {
  app.quit();
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
