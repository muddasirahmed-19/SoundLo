const { app, BrowserWindow, ipcMain, desktopCapturer, session, safeStorage } = require('electron');
const fs = require('fs').promises;
const path = require('path');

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

function createWindow() {
  const win = new BrowserWindow({
    width: 1100,
    height: 750,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: false,
      nodeIntegration: true
    }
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

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
