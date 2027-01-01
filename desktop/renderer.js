const SERVER_ORIGIN = window.location.protocol === 'file:'
  ? 'https://soundlo.online'
  : window.location.origin;
const API_BASE = `${SERVER_ORIGIN}/api`;
let socketIo = null;
let ipcRenderer = null;
let nodeFs = null;
let nodePath = null;
let pathToFileURL = null;
let GtcrnWorkletNode = null;
let NoiseGateWorkletNode = null;

if (typeof require === 'function') {
  socketIo = require('socket.io-client').io;
  ipcRenderer = require('electron').ipcRenderer;
  nodeFs = require('fs');
  nodePath = require('path');
  pathToFileURL = require('url').pathToFileURL;
  const noiseSuppressor = require('@sapphi-red/web-noise-suppressor');
  GtcrnWorkletNode = noiseSuppressor.GtcrnWorkletNode;
  NoiseGateWorkletNode = noiseSuppressor.NoiseGateWorkletNode;
}

const AUTH_SESSION_KEY = 'soundlo-auth-session';

async function saveAuthSession(savedSession) {
  if (ipcRenderer) {
    return ipcRenderer.invoke('auth:save-session', savedSession);
  }
  localStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(savedSession));
}

async function loadAuthSession() {
  if (ipcRenderer) return ipcRenderer.invoke('auth:load-session');
  const savedSession = localStorage.getItem(AUTH_SESSION_KEY);
  return savedSession ? JSON.parse(savedSession) : null;
}

async function clearAuthSession() {
  if (ipcRenderer) return ipcRenderer.invoke('auth:clear-session');
  localStorage.removeItem(AUTH_SESSION_KEY);
}

async function loadSocketClient() {
  if (socketIo) return socketIo;
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `${SERVER_ORIGIN}/socket.io/socket.io.js`;
    script.onload = resolve;
    script.onerror = () => reject(new Error('Could not load the real-time connection client'));
    document.head.appendChild(script);
  });
  if (typeof window.io !== 'function') {
    throw new Error('The real-time connection client did not initialize');
  }
  socketIo = window.io;
  return socketIo;
}

let token = null;
let myUsername = null;
let pendingLoginChallengeId = null;
let authFlowGeneration = 0;
let verificationTicketInProgress = null;
let verificationResendInProgress = false;
let socket = null;
let localStream = null;
let microphoneInputStream = null;
let microphoneProcessingContext = null;
let microphoneProcessingSource = null;
let microphoneImpulseSuppressor = null;
let microphoneNoiseReducer = null;
let microphoneNoiseGate = null;
let microphoneSpeechGain = null;
let microphoneVadNode = null;
let microphoneVadSink = null;
let microphoneVadUpdateTimer = null;
let microphoneVadSpeakingFrames = 0;
let microphoneVadQuietFrames = 0;
let microphoneVadUnavailable = false;
let microphoneClickSuppressionUnavailable = false;
let localIsSpeaking = false;
let localHostMuted = false;
let screenStream = null;
let profile = null;
let activeChatFriend = null;
let viewingFriendId = null;
let viewingFriend = null;
let chatMessages = [];
let roomChatMessages = [];
let chatHasMore = false;
let activeRoomState = null;
let roomDurationTimer = null;
let inviteButtonRoomId = null;
let latestFriends = [];
let friendsRefreshGeneration = 0;
const friendMessageActivity = new Map();
const acceptedFriendIds = new Set();
const friendRequestStatuses = new Map();
const friendProfileCache = new Map();
const friendProfileRequests = new Map();
const friendAvatarRevisions = new Map();
const roomInviteButtons = new Map();
const roomInviteSent = new Map();
const peers = {};
const remoteStreams = {};
const remoteAudioElements = {};
const participantRows = new Map();
const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024;
const MAX_ROOM_CHAT_MESSAGES = 100;
const MAX_ROOM_CHAT_MESSAGE_LENGTH = 1000;
const EMOJI_CHOICES = ['😀', '😂', '😊', '😍', '🥳', '😎', '🤔', '😭', '😅', '❤️', '👍', '👎', '🙏', '🎉', '🔥', '✨', '🙌', '👀'];

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' }
  // Add a TURN server here if needed, e.g.:
  // { urls: 'turn:your-turn-server:3478', username: 'user', credential: 'pass' }
];

// ---------- Screen switching ----------
function showScreen(id) {
  document.getElementById('startupScreen').classList.add('hidden');
  document.getElementById('loginUnverifiedPrompt').classList.add('hidden');
  const showThemeEffect = ['loginScreen', 'registerScreen', 'forgotScreen', 'resetScreen'].includes(id);
  ['loginScreen', 'loginVerifyScreen', 'registerScreen', 'forgotScreen', 'resetScreen'].forEach(s => {
    const screen = document.getElementById(s);
    screen.classList.toggle('hidden', s !== id);
    screen.classList.toggle('with-theme-effect', s === id && showThemeEffect);
  });
  document.querySelectorAll('.auth-screen .inline-feedback').forEach(el => {
    setInlineFeedback(el.id, '');
  });
}

function toggleSidebarTab(tab) {
  const isRoomTab = tab === 'room';
  document.getElementById('roomPanel').classList.toggle('hidden', !isRoomTab);
  document.getElementById('friendsPanel').classList.toggle('hidden', isRoomTab);
  document.getElementById('roomTab').classList.toggle('is-active', isRoomTab);
  document.getElementById('friendsTab').classList.toggle('is-active', !isRoomTab);
  document.getElementById('roomTab').setAttribute('aria-selected', String(isRoomTab));
  document.getElementById('friendsTab').setAttribute('aria-selected', String(!isRoomTab));
}

function togglePasswordVisibility(inputId, button) {
  const input = document.getElementById(inputId);
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  button.classList.toggle('is-visible', show);
  button.setAttribute('aria-label', `${show ? 'Hide' : 'Show'} password`);
  button.title = `${show ? 'Hide' : 'Show'} password`;
}

function clearPasswordField(input) {
  input.value = '';
  input.type = 'password';
  const button = input.parentElement.querySelector('.password-visibility');
  if (!button) return;
  button.classList.remove('is-visible');
  button.setAttribute('aria-label', 'Show password');
  button.title = 'Show password';
}

function normalizeTheme(theme) {
  return theme === 'light'
    ? 'office-light'
    : theme === 'dark'
      ? 'office-dark'
      : theme;
}

function setTheme(theme) {
  const normalizedTheme = normalizeTheme(theme);
  document.documentElement.dataset.theme = normalizedTheme;
  saveLocalTheme(normalizedTheme);
}

const THEME_STORAGE_KEY = 'soundlo-theme';

function saveLocalTheme(theme) {
  localStorage.setItem(THEME_STORAGE_KEY, normalizeTheme(theme));
}

function loadLocalTheme() {
  return normalizeTheme(localStorage.getItem(THEME_STORAGE_KEY));
}

function setInlineFeedback(elementId, message, type = 'error') {
  const element = document.getElementById(elementId);
  element.textContent = message || '';
  element.classList.remove('hint', 'feedback-error', 'feedback-success', 'feedback-info');
  element.classList.add('inline-feedback');
  if (message) element.classList.add(`feedback-${type}`);
  element.setAttribute('role', type === 'error' ? 'alert' : 'status');
}

function setProfileStatus(message, isError = false, elementId = 'profileStatus') {
  setInlineFeedback(elementId, message, isError ? 'error' : 'success');
}

function setAvatar(image, imageId, fallbackId) {
  const imageEl = document.getElementById(imageId);
  const fallback = document.getElementById(fallbackId);
  if (image) {
    imageEl.src = image;
    imageEl.classList.remove('hidden');
    fallback.classList.add('hidden');
  } else {
    imageEl.removeAttribute('src');
    imageEl.classList.add('hidden');
    fallback.classList.remove('hidden');
  }
}

function getInitials(name, fallback = 'SL') {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return fallback;
  return words.length > 1
    ? `${words[0][0]}${words[1][0]}`.toUpperCase()
    : words[0].slice(0, 2).toUpperCase();
}

function applyProfile(data) {
  profile = data;
  const supportedThemes = ['office-light', 'office-dark', 'gamer-light', 'gamer-dark'];
  const localTheme = loadLocalTheme();
  if (supportedThemes.includes(profile.theme)) {
    profile.theme = profile.theme;
  } else if (supportedThemes.includes(localTheme)) {
    profile.theme = localTheme;
  } else {
    profile.theme = 'office-light';
  }
  const displayName = data.displayName || data.username;
  const initials = getInitials(displayName);
  document.getElementById('profileDisplayName').textContent = displayName;
  document.getElementById('profileUsername').textContent = '@' + data.username;
  document.getElementById('profileEmail').textContent = data.email;
  document.getElementById('profileEmailCurrent').textContent = data.email;
  document.getElementById('profileDisplayNameInput').value = displayName;
  document.getElementById('profileAvatarFallback').textContent = initials;
  document.getElementById('profileDetailAvatarFallback').textContent = initials;
  document.getElementById('topbarAvatarFallback').textContent = initials;
  document.getElementById('profileTheme').value = profile.theme;
  setAvatar(data.avatar, 'profileAvatar', 'profileAvatarFallback');
  setAvatar(data.avatar, 'profileDetailAvatar', 'profileDetailAvatarFallback');
  setAvatar(data.avatar, 'topbarAvatar', 'topbarAvatarFallback');
  setTheme(data.theme);
  if (participants.self) {
    upsertParticipant('self', {
      username: data.username,
      displayName,
      avatar: data.avatar
    });
  }
}

async function loadProfile() {
  try {
    const res = await fetch(API_BASE + '/profile', {
      headers: { Authorization: 'Bearer ' + token }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not load profile');
    applyProfile(data);
  } catch (error) {
    console.error('Could not load profile:', error);
    if (!document.getElementById('profileOverlay').classList.contains('hidden')) {
      setProfileStatus('Could not load profile settings. Please try again.', true);
    }
  }
}

async function openProfile() {
  showProfileHome();
  document.getElementById('profileOverlay').classList.remove('hidden');
  setProfileStatus('');
  await loadProfile();
}

function openProfilePage(page) {
  const titles = {
    details: ['Profile details', 'Update your name and picture.'],
    email: ['Email address', 'Your email is private and only visible to you.'],
    password: ['Change password', 'Choose a strong password for your account.'],
    appearance: ['Appearance', 'Choose how SoundLo looks on this device.'],
    blocked: ['Blocked users', 'Manage accounts you have blocked.'],
    account: ['Account', 'Manage account access and deletion.']
  };
  if (!titles[page]) return;
  clearProfilePasswords();
  document.querySelectorAll('#profileOverlay .inline-feedback').forEach(el => {
    setInlineFeedback(el.id, '');
  });
  document.getElementById('profileHome').classList.add('hidden');
  document.querySelectorAll('[data-profile-view]').forEach(view => {
    view.classList.toggle('hidden', view.dataset.profileView !== page);
  });
  document.getElementById('profileTitle').textContent = titles[page][0];
  document.getElementById('profileSubtitle').textContent = titles[page][1];
  setProfileStatus('');
  if (page === 'blocked') {
    refreshBlockedUsers().catch(error => setProfileStatus(error.message, true, 'profileBlockedStatus'));
  }
}

function clearProfilePasswords() {
  document.querySelectorAll('#profileOverlay .password-field input').forEach(clearPasswordField);
}

function showProfileHome() {
  clearProfilePasswords();
  document.querySelectorAll('#profileOverlay .inline-feedback').forEach(el => {
    setInlineFeedback(el.id, '');
  });
  document.getElementById('profileHome').classList.remove('hidden');
  document.querySelectorAll('[data-profile-view]').forEach(view => view.classList.add('hidden'));
  document.getElementById('profileTitle').textContent = 'Profile settings';
  document.getElementById('profileSubtitle').textContent = 'Manage your account and preferences.';
  setProfileStatus('');
}

function closeProfile() {
  document.getElementById('profileOverlay').classList.add('hidden');
  showProfileHome();
  document.getElementById('profileImageInput').value = '';
}

function closeProfileFromOverlay(event) {
  if (event.target === event.currentTarget) closeProfile();
}

async function saveDisplayName() {
  const input = document.getElementById('profileDisplayNameInput');
  const displayName = input.value.trim();
  setProfileStatus('', false, 'profileDisplayNameStatus');
  if (!displayName || Array.from(displayName).length > 40) {
    setProfileStatus('Name must be between 1 and 40 characters.', true, 'profileDisplayNameStatus');
    return;
  }
  try {
    const res = await fetch(API_BASE + '/profile/display-name', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ displayName })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not update name');
    profile.displayName = data.displayName;
    input.value = data.displayName;
    document.getElementById('profileDisplayName').textContent = data.displayName;
    const initials = getInitials(data.displayName);
    document.getElementById('profileAvatarFallback').textContent = initials;
    document.getElementById('profileDetailAvatarFallback').textContent = initials;
    document.getElementById('topbarAvatarFallback').textContent = initials;
    setProfileStatus('Name updated.', false, 'profileDisplayNameStatus');
  } catch (error) {
    setProfileStatus(error.message, true, 'profileDisplayNameStatus');
  }
}

async function getFriendPublicProfile(friendId, refresh = false) {
  const cached = friendProfileCache.get(friendId);
  if (!refresh && cached && Date.now() - cached.cachedAt < 60000) return cached.data;
  if (friendProfileRequests.has(friendId)) return friendProfileRequests.get(friendId);
  const requestToken = token;
  const request = (async () => {
    const res = await fetch(`${API_BASE}/friends/${encodeURIComponent(friendId)}/profile`, {
      headers: { Authorization: 'Bearer ' + requestToken },
      cache: 'no-store'
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not load friend profile');
    if (token !== requestToken) return null;
    friendProfileCache.set(friendId, { data, cachedAt: Date.now() });
    return data;
  })();
  friendProfileRequests.set(friendId, request);
  try {
    return await request;
  } finally {
    if (friendProfileRequests.get(friendId) === request) {
      friendProfileRequests.delete(friendId);
    }
  }
}

function setFriendAvatar(profileData, image, fallback) {
  const name = profileData.displayName || profileData.username;
  fallback.textContent = getInitials(name);
  if (profileData.avatar) {
    image.onerror = () => {
      image.removeAttribute('src');
      image.classList.add('hidden');
      fallback.classList.remove('hidden');
    };
    image.src = profileData.avatar;
    image.classList.remove('hidden');
    fallback.classList.add('hidden');
  } else {
    image.onerror = null;
    image.removeAttribute('src');
    image.classList.add('hidden');
    fallback.classList.remove('hidden');
  }
}

function friendAvatarMatchesVersion(profileData, friend) {
  return profileData &&
    String(profileData.avatarUpdatedAt || '') === String(friend.avatarUpdatedAt || '');
}

async function openFriendProfile(friend) {
  if (!friend || !friend.id) return;
  viewingFriend = friend;
  viewingFriendId = friend.id;
  const overlay = document.getElementById('friendProfileOverlay');
  const fallback = document.getElementById('friendProfileAvatarFallback');
  const image = document.getElementById('friendProfileAvatar');
  const name = friend.displayName || friend.username;
  setInlineFeedback('friendProfileStatus', '');
  document.getElementById('friendProfileName').textContent = name;
  document.getElementById('friendProfileUsername').textContent = '@' + friend.username;
  document.getElementById('friendProfileUnfriend').disabled = false;
  document.getElementById('friendProfileBlock').disabled = false;
  setFriendAvatar({ displayName: name, username: friend.username, avatar: null }, image, fallback);
  overlay.classList.remove('hidden');
  try {
    const data = await getFriendPublicProfile(friend.id, true);
    if (!data || overlay.classList.contains('hidden')) return;
    document.getElementById('friendProfileName').textContent = data.displayName;
    document.getElementById('friendProfileUsername').textContent = '@' + data.username;
    setFriendAvatar(data, image, fallback);
  } catch (error) {
    document.getElementById('friendProfileUsername').textContent =
      '@' + friend.username + ' · ' + error.message;
  }
}

function closeFriendProfile(event) {
  if (event && event.target !== event.currentTarget) return;
  viewingFriendId = null;
  viewingFriend = null;
  document.getElementById('friendProfileOverlay').classList.add('hidden');
}

async function saveThemePreference(theme) {
  const previousTheme = profile ? profile.theme : 'office-light';
  setProfileStatus('', false, 'profileThemeStatus');
  setTheme(theme);
  if (profile) profile.theme = normalizeTheme(theme);
  try {
    const res = await fetch(API_BASE + '/profile/theme', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ theme })
    });
    const data = await res.json();
    if (!res.ok) {
      const error = new Error(data.error || 'Could not save theme');
      error.status = res.status;
      throw error;
    }
    if (profile) profile.theme = normalizeTheme(data.theme);
    setTheme(profile.theme);
    setProfileStatus('Theme saved.', false, 'profileThemeStatus');
  } catch (error) {
    if (error.status === 400) {
      setProfileStatus('Theme applied on this device.', false, 'profileThemeStatus');
      return;
    }
    document.getElementById('profileTheme').value = previousTheme;
    setProfileStatus(error.message, true, 'profileThemeStatus');
  }
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function uploadProfilePicture() {
  const input = document.getElementById('profileImageInput');
  const file = input.files[0];
  if (!file) return;
  setProfileStatus('', false, 'profileAvatarStatus');
  if (file.size > 5 * 1024 * 1024) {
    setProfileStatus('Profile pictures must be 5 MB or smaller.', true, 'profileAvatarStatus');
    input.value = '';
    return;
  }

  try {
    const imageData = await readFileAsDataUrl(file);
    const res = await fetch(API_BASE + '/profile/avatar', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ imageData })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not upload picture');
    profile.avatar = data.avatar;
    setAvatar(data.avatar, 'profileAvatar', 'profileAvatarFallback');
    setAvatar(data.avatar, 'profileDetailAvatar', 'profileDetailAvatarFallback');
    setAvatar(data.avatar, 'topbarAvatar', 'topbarAvatarFallback');
    setProfileStatus('Profile picture updated.', false, 'profileAvatarStatus');
  } catch (error) {
    setProfileStatus(error.message || 'Could not upload picture.', true, 'profileAvatarStatus');
  } finally {
    input.value = '';
  }
}

async function removeProfilePicture() {
  setProfileStatus('', false, 'profileAvatarStatus');
  try {
    const res = await fetch(API_BASE + '/profile/avatar', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + token }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not remove picture');
    profile.avatar = null;
    setAvatar(null, 'profileAvatar', 'profileAvatarFallback');
    setAvatar(null, 'profileDetailAvatar', 'profileDetailAvatarFallback');
    setAvatar(null, 'topbarAvatar', 'topbarAvatarFallback');
    setProfileStatus('Profile picture removed.', false, 'profileAvatarStatus');
  } catch (error) {
    setProfileStatus(error.message, true, 'profileAvatarStatus');
  }
}

async function requestEmailChange() {
  const email = document.getElementById('newProfileEmail').value.trim();
  const currentPassword = document.getElementById('emailChangePassword').value;
  setProfileStatus('', false, 'profileEmailStatus');
  try {
    const res = await fetch(API_BASE + '/profile/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ email, currentPassword })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not update email');
    clearPasswordField(document.getElementById('emailChangePassword'));
    setProfileStatus(data.message || 'Check your new email to verify the change.', false, 'profileEmailStatus');
  } catch (error) {
    setProfileStatus(error.message, true, 'profileEmailStatus');
  }
}

function isStrongPassword(password) {
  return Array.from(password).length >= 8 &&
    /[A-Za-z]/.test(password) &&
    /\d/.test(password) &&
    /[^A-Za-z0-9\s]/.test(password);
}

async function changeProfilePassword() {
  const currentPassword = document.getElementById('currentProfilePassword').value;
  const newPassword = document.getElementById('newProfilePassword').value;
  const confirmPassword = document.getElementById('confirmProfilePassword').value;
  setProfileStatus('', false, 'profileNewPasswordStatus');
  setProfileStatus('', false, 'profileConfirmPasswordStatus');
  setProfileStatus('', false, 'profilePasswordStatus');
  if (!isStrongPassword(newPassword)) {
    setProfileStatus('Use at least 8 characters, including a letter, a number, and a symbol.', true, 'profileNewPasswordStatus');
    return;
  }
  if (newPassword !== confirmPassword) {
    setProfileStatus('Passwords do not match.', true, 'profileConfirmPasswordStatus');
    return;
  }

  try {
    const res = await fetch(API_BASE + '/profile/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ currentPassword, newPassword })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not change password');
    try {
      await saveAuthSession({ token: data.token, username: myUsername });
      token = data.token;
    } catch (error) {
      console.error('Could not update the saved session after password change:', error);
      await logout();
      setInlineFeedback('loginError', 'Password changed, but your saved session could not be updated. Please sign in again.', 'error');
      return;
    }
    if (socket) {
      socket.auth = { token };
      socket.connect();
    }
    clearPasswordField(document.getElementById('currentProfilePassword'));
    clearPasswordField(document.getElementById('newProfilePassword'));
    clearPasswordField(document.getElementById('confirmProfilePassword'));
    setProfileStatus('Password updated.', false, 'profilePasswordStatus');
  } catch (error) {
    setProfileStatus(error.message, true, 'profilePasswordStatus');
  }
}

async function deactivateAccount() {
  const currentPassword = document.getElementById('accountActionPassword').value;
  if (!confirm('Deactivate your account? You can reactivate it by signing in again.')) return;
  try {
    const res = await fetch(API_BASE + '/profile/deactivate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ currentPassword })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not deactivate account');
    closeProfile();
    await logout();
  } catch (error) {
    setProfileStatus(error.message, true, 'profileAccountStatus');
  }
}

async function deleteAccount() {
  const currentPassword = document.getElementById('accountActionPassword').value;
  if (!confirm('Permanently delete your account, friendships, messages, and uploaded files? This cannot be undone.')) return;
  try {
    const res = await fetch(API_BASE + '/profile/account', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ currentPassword })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not delete account');
    closeProfile();
    await logout();
  } catch (error) {
    setProfileStatus(error.message, true, 'profileAccountStatus');
  }
}

// ---------- Login ----------
async function login() {
  const username = document.getElementById('loginUsername').value.trim();
  const password = document.getElementById('loginPassword').value;
  const button = document.getElementById('loginButton');
  const unverifiedPrompt = document.getElementById('loginUnverifiedPrompt');
  unverifiedPrompt.classList.add('hidden');
  button.disabled = true;
  setInlineFeedback('loginError', '');

  try {
    const res = await fetch(API_BASE + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const data = await res.json();
    if (!res.ok) {
      if (data.needsVerification === true) {
        unverifiedPrompt.classList.remove('hidden');
      }
      setInlineFeedback('loginError', data.error || 'Error logging in', 'error');
      return;
    }
    if (typeof data.challengeId !== 'string' || !data.challengeId) {
      setInlineFeedback('loginError', 'Could not start email verification. Please try again.', 'error');
      return;
    }
    pendingLoginChallengeId = data.challengeId;
    clearPasswordField(document.getElementById('loginPassword'));
    document.getElementById('loginVerificationCode').value = '';
    showScreen('loginVerifyScreen');
    document.getElementById('loginVerificationCode').focus();
  } catch (e) {
    setInlineFeedback('loginError', 'Could not reach server. Is the backend running?', 'error');
  } finally {
    button.disabled = false;
  }
}

async function resendVerification() {
  const identifier = document.getElementById('loginUsername').value.trim();
  if (!identifier) {
    setInlineFeedback('loginError', 'Enter your email or username above first.', 'error');
    document.getElementById('loginUsername').focus();
    return;
  }
  if (verificationResendInProgress) return;

  verificationResendInProgress = true;
  setInlineFeedback('loginError', '');
  try {
    const res = await fetch(API_BASE + '/resend-verification', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier })
    });
    const data = await res.json();
    if (!res.ok) {
      setInlineFeedback('loginError', data.error || 'Could not request a verification link.', 'error');
      return;
    }
    setInlineFeedback(
      'loginError',
      data.message || 'If this account needs verification, check its email for a new link.',
      'info'
    );
  } catch (error) {
    setInlineFeedback('loginError', 'Could not reach the server. Please try again.', 'error');
  } finally {
    verificationResendInProgress = false;
  }
}

async function verifyLoginCode() {
  if (!pendingLoginChallengeId) {
    showScreen('loginScreen');
    setInlineFeedback('loginError', 'Sign in again to request a verification code.', 'error');
    return;
  }

  const code = document.getElementById('loginVerificationCode').value.trim();
  if (!/^\d{6}$/.test(code)) {
    setInlineFeedback('loginVerificationStatus', 'Enter the six-digit code from your email.', 'error');
    return;
  }

  const button = document.getElementById('verifyLoginButton');
  button.disabled = true;
  try {
    const res = await fetch(API_BASE + '/login/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: pendingLoginChallengeId, code })
    });
    const data = await res.json();
    if (!res.ok) {
      if (res.status === 410 || res.status === 429) {
        pendingLoginChallengeId = null;
        document.getElementById('loginVerificationCode').value = '';
        showScreen('loginScreen');
        setInlineFeedback('loginError', data.error || 'Sign in again to request a new code.', 'error');
      } else {
        setInlineFeedback('loginVerificationStatus', data.error || 'Incorrect code. Please try again.', 'error');
      }
      return;
    }

    if (!data.token || !data.user || !data.user.username) {
      throw new Error('The server returned an incomplete login response.');
    }
    try {
      await saveAuthSession({ token: data.token, username: data.user.username });
    } catch (error) {
      console.error('Could not save the authenticated session:', error);
      pendingLoginChallengeId = null;
      document.getElementById('loginVerificationCode').value = '';
      showScreen('loginScreen');
      setInlineFeedback('loginError', 'Could not securely save your login. Please sign in again.', 'error');
      return;
    }

    token = data.token;
    myUsername = data.user.username;
    pendingLoginChallengeId = null;
    document.getElementById('loginVerificationCode').value = '';
    await enterApp();
    if (data.notificationSent === false) {
      setProfileStatus('Signed in, but the sign-in notification email could not be sent.', true);
    }
  } catch (error) {
    console.error('Could not verify login code:', error);
    setInlineFeedback('loginVerificationStatus', 'Could not reach the server. Please try again.', 'error');
  } finally {
    button.disabled = false;
  }
}

function cancelLoginVerification() {
  pendingLoginChallengeId = null;
  document.getElementById('loginVerificationCode').value = '';
  showScreen('loginScreen');
}

async function restoreSession() {
  const generation = authFlowGeneration;
  try {
    const savedSession = await loadAuthSession();
    if (generation !== authFlowGeneration) return;
    if (!savedSession) {
      showScreen('loginScreen');
      return;
    }
    const res = await fetch(API_BASE + '/profile', {
      headers: { Authorization: 'Bearer ' + savedSession.token }
    });
    const data = await res.json();
    if (generation !== authFlowGeneration) return;
    if (res.status === 401) {
      await clearAuthSession();
      if (generation !== authFlowGeneration) return;
      showScreen('loginScreen');
      setInlineFeedback('loginError', 'Your saved login is no longer valid. Please sign in again.', 'error');
      return;
    }
    if (!res.ok) throw new Error(data.error || 'Could not validate saved login');
    token = savedSession.token;
    myUsername = savedSession.username;
    await enterApp(data);
  } catch (error) {
    if (generation !== authFlowGeneration) return;
    console.error('Could not restore the authenticated session:', error);
    showScreen('loginScreen');
    setInlineFeedback('loginError', 'Could not restore your saved login. Please log in again.', 'error');
  }
}

async function handleEmailVerificationTicket(ticket) {
  if (typeof ticket !== 'string' || !/^[a-f0-9]{64}$/i.test(ticket) ||
      verificationTicketInProgress === ticket) return;
  verificationTicketInProgress = ticket;
  const generation = ++authFlowGeneration;

  try {
    const res = await fetch(API_BASE + '/verify-email/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket })
    });
    const data = await res.json();
    if (generation !== authFlowGeneration) return;
    if (!res.ok) throw new Error(data.error || 'Could not finish email verification.');
    if (!data.token || !data.user || !data.user.username) {
      throw new Error('The server returned an incomplete sign-in response.');
    }

    if (token || socket) {
      const loggedOut = await logout();
      if (!loggedOut) throw new Error('Could not switch to the verified account. Please try again.');
    }
    if (generation !== authFlowGeneration) return;

    await saveAuthSession({ token: data.token, username: data.user.username });
    token = data.token;
    myUsername = data.user.username;
    await enterApp();
    if (data.notificationSent === false) {
      setProfileStatus('Signed in, but the sign-in notification email could not be sent.', true);
    }
  } catch (error) {
    if (generation !== authFlowGeneration) return;
    console.error('Could not complete email-link sign-in:', error);
    if (!token) {
      showScreen('loginScreen');
      setInlineFeedback('loginError', error.message || 'Could not finish sign-in. Please log in manually.', 'error');
    }
  } finally {
    if (verificationTicketInProgress === ticket) verificationTicketInProgress = null;
  }
}

async function logout() {
  try {
    await clearAuthSession();
  } catch (error) {
    console.error('Could not clear the authenticated session:', error);
    setProfileStatus('Could not clear the saved login. Please try again.', true);
    return false;
  }

  if (socket) {
    leaveRoom();
    socket.disconnect();
    socket = null;
  }
  closeProfile();
  closeFriendProfile();
  closeChat();
  closeRoomInviteDialog();
  friendProfileCache.clear();
  friendProfileRequests.clear();
  friendAvatarRevisions.clear();
  friendRequestStatuses.clear();
  acceptedFriendIds.clear();
  latestFriends = [];
  friendMessageActivity.clear();
  roomInviteSent.clear();
  roomInviteButtons.clear();
  if (roomDurationTimer) {
    window.clearInterval(roomDurationTimer);
    roomDurationTimer = null;
  }
  activeRoomState = null;
  token = null;
  myUsername = null;
  profile = null;
  document.getElementById('main').classList.add('hidden');
  document.getElementById('loginUsername').value = '';
  clearPasswordField(document.getElementById('loginPassword'));
  document.getElementById('profileDisplayName').textContent = '';
  document.getElementById('profileUsername').textContent = '';
  document.getElementById('profileEmail').textContent = '';
  document.getElementById('profileEmailCurrent').textContent = '';
  document.getElementById('profileDisplayNameInput').value = '';
  document.getElementById('newProfileEmail').value = '';
  document.getElementById('profileTheme').value = 'office-light';
  document.getElementById('profileStatus').textContent = '';
  document.getElementById('friendProfileName').textContent = '';
  document.getElementById('friendProfileUsername').textContent = '';
  document.getElementById('friendsList').innerHTML = '';
  document.getElementById('incomingList').innerHTML = '';
  document.getElementById('incomingBadge').classList.add('hidden');
  document.getElementById('requestsToggle').setAttribute('aria-expanded', 'false');
  document.getElementById('incomingDropdown').classList.add('hidden');
  document.getElementById('friendMsg').textContent = '';
  setAvatar(null, 'profileAvatar', 'profileAvatarFallback');
  setAvatar(null, 'profileDetailAvatar', 'profileDetailAvatarFallback');
  setAvatar(null, 'topbarAvatar', 'topbarAvatarFallback');
  setAvatar(null, 'friendProfileAvatar', 'friendProfileAvatarFallback');
  document.getElementById('profileAvatarFallback').textContent = 'SL';
  document.getElementById('profileDetailAvatarFallback').textContent = 'SL';
  document.getElementById('topbarAvatarFallback').textContent = 'SL';
  setTheme('office-light');
  showScreen('loginScreen');
  return true;
}

async function confirmLogout() {
  if (!confirm('Are you sure you want to log out of SoundLo on this device?')) return false;
  return logout();
}

// ---------- Register ----------
async function register() {
  const username = document.getElementById('regUsername').value;
  const email = document.getElementById('regEmail').value.trim();
  const password = document.getElementById('regPassword').value;
  const confirmPassword = document.getElementById('regConfirmPassword').value;
  setInlineFeedback('registerUsernameError', '');
  setInlineFeedback('registerPasswordError', '');
  setInlineFeedback('registerConfirmError', '');
  setInlineFeedback('registerStatus', '');

  if (!/^[a-z0-9._]+$/.test(username)) {
    setInlineFeedback(
      'registerUsernameError',
      'Use lowercase letters, numbers, periods, and underscores only.',
      'error'
    );
    return;
  }

  if (
    Array.from(password).length < 8 ||
    !/[A-Za-z]/.test(password) ||
    !/\d/.test(password) ||
    !/[^A-Za-z0-9\s]/.test(password)
  ) {
    setInlineFeedback('registerPasswordError', 'Use at least 8 characters, including a letter, a number, and a symbol.', 'error');
    return;
  }

  if (password !== confirmPassword) {
    setInlineFeedback('registerConfirmError', 'Passwords do not match.', 'error');
    return;
  }

  try {
    const res = await fetch(API_BASE + '/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, email, password })
    });
    const data = await res.json();
    if (!res.ok) {
      setInlineFeedback('registerStatus', data.error || 'Error registering', 'error');
      return;
    }
    if (data.verificationEmailSent === false) {
      clearPasswordField(document.getElementById('regPassword'));
      clearPasswordField(document.getElementById('regConfirmPassword'));
      setInlineFeedback(
        'registerStatus',
        'Account created, but the verification email could not be sent. Check the backend email configuration.',
        'error'
      );
      return;
    }
    setInlineFeedback(
      'registerStatus',
      'Account created! Confirm the email link and security check; SoundLo will open and sign you in.',
      'success'
    );
    clearPasswordField(document.getElementById('regPassword'));
    clearPasswordField(document.getElementById('regConfirmPassword'));
  } catch (e) {
    setInlineFeedback('registerStatus', 'Could not reach server. Is the backend running?', 'error');
  }
}

// ---------- Forgot / reset password ----------
async function requestReset() {
  const emailInput = document.getElementById('forgotEmail');
  const email = emailInput.value.trim();
  setInlineFeedback('forgotEmailError', '');
  setInlineFeedback('forgotStatus', '');

  if (!email || !emailInput.validity.valid) {
    setInlineFeedback('forgotEmailError', 'Enter a valid email address.', 'error');
    return;
  }

  try {
    const res = await fetch(API_BASE + '/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    });
    if (!res.ok) {
      const data = await res.json();
      setInlineFeedback('forgotEmailError', data.error || 'Error sending code', 'error');
      return;
    }
    document.getElementById('resetEmailHint').textContent =
      `Enter the 6-digit code sent to ${email}, then choose a new password.`;
    document.getElementById('resetCode').value = '';
    document.getElementById('newPassword').value = '';
    document.getElementById('confirmNewPassword').value = '';
    showScreen('resetScreen');
  } catch (e) {
    setInlineFeedback('forgotStatus', 'Could not reach server. Is the backend running?', 'error');
  }
}

async function confirmReset() {
  const email = document.getElementById('forgotEmail').value.trim();
  const code = document.getElementById('resetCode').value.trim();
  const newPassword = document.getElementById('newPassword').value;
  const confirmPassword = document.getElementById('confirmNewPassword').value;
  setInlineFeedback('resetCodeError', '');
  setInlineFeedback('resetPasswordError', '');
  setInlineFeedback('resetConfirmError', '');
  setInlineFeedback('resetStatus', '');

  if (!/^\d{6}$/.test(code)) {
    setInlineFeedback('resetCodeError', 'Enter the 6-digit code from your email.', 'error');
    return;
  }
  if (!isStrongPassword(newPassword)) {
    setInlineFeedback('resetPasswordError', 'Use at least 8 characters, including a letter, a number, and a symbol.', 'error');
    return;
  }
  if (newPassword !== confirmPassword) {
    setInlineFeedback('resetConfirmError', 'Passwords do not match.', 'error');
    return;
  }

  try {
    const res = await fetch(API_BASE + '/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, code, newPassword })
    });
    const data = await res.json();
    if (!res.ok) {
      setInlineFeedback('resetCodeError', data.error || 'Error resetting password', 'error');
      return;
    }
    if (data.notificationSent === false) {
      setInlineFeedback('resetStatus', 'Password updated, but we could not send the confirmation email.', 'info');
    } else {
      setInlineFeedback('resetStatus', 'Password updated! A confirmation email was sent.', 'success');
    }
    clearPasswordField(document.getElementById('newPassword'));
    clearPasswordField(document.getElementById('confirmNewPassword'));
    document.getElementById('resetCode').value = '';
    setTimeout(() => showScreen('loginScreen'), 1500);
  } catch (e) {
    setInlineFeedback('resetStatus', 'Could not reach server. Is the backend running?', 'error');
  }
}

// ---------- Enter main app ----------
async function enterApp(restoredProfile = null) {
  const io = await loadSocketClient();
  toggleSidebarTab('room');
  document.getElementById('startupScreen').classList.add('hidden');
  ['loginScreen', 'loginVerifyScreen', 'registerScreen', 'forgotScreen', 'resetScreen'].forEach(s =>
    document.getElementById(s).classList.add('hidden')
  );
  document.getElementById('main').classList.remove('hidden');

  socket = io(SERVER_ORIGIN, { auth: { token } });
  setupSocketHandlers();
  refreshFriends();
  loadOwnedRoom();
  if (restoredProfile) applyProfile(restoredProfile);
  else loadProfile();
}

// ---------- Friends ----------
function toggleRequestsDropdown() {
  const button = document.getElementById('requestsToggle');
  const dropdown = document.getElementById('incomingDropdown');
  const open = dropdown.classList.contains('hidden');
  dropdown.classList.toggle('hidden', !open);
  button.setAttribute('aria-expanded', String(open));
  if (open) closeAddFriendDropdown();
}

function toggleAddFriendDropdown() {
  const button = document.getElementById('addFriendToggle');
  const dropdown = document.getElementById('addFriendDropdown');
  const open = dropdown.classList.contains('hidden');
  dropdown.classList.toggle('hidden', !open);
  button.setAttribute('aria-expanded', String(open));
  if (open) {
    document.getElementById('incomingDropdown').classList.add('hidden');
    document.getElementById('requestsToggle').setAttribute('aria-expanded', 'false');
    document.getElementById('addFriendUsername').focus();
  }
}

function closeAddFriendDropdown() {
  document.getElementById('addFriendDropdown').classList.add('hidden');
  document.getElementById('addFriendToggle').setAttribute('aria-expanded', 'false');
}

document.addEventListener('click', event => {
  const requestMenu = document.querySelector('.requests-menu');
  const friendMenu = document.querySelector('.friend-add-menu');
  if (!requestMenu.contains(event.target)) {
    document.getElementById('incomingDropdown').classList.add('hidden');
    document.getElementById('requestsToggle').setAttribute('aria-expanded', 'false');
  }
  if (!friendMenu.contains(event.target)) closeAddFriendDropdown();
});

async function sendFriendRequest() {
  const username = document.getElementById('addFriendUsername').value.trim();
  setInlineFeedback('addFriendStatus', '');
  if (!username) {
    setInlineFeedback('addFriendStatus', 'Enter a username.', 'error');
    return;
  }
  try {
    const res = await fetch(API_BASE + '/friends/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ username })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not send request');
    document.getElementById('addFriendUsername').value = '';
    setInlineFeedback('addFriendStatus', 'Friend request sent.', 'success');
  } catch (error) {
    setInlineFeedback('addFriendStatus', error.message || 'Could not send friend request.', 'error');
  }
}

async function acceptFriend(requesterUsername) {
  setInlineFeedback('incomingStatus', '');
  try {
    const res = await fetch(API_BASE + '/friends/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ requesterUsername })
    });
    const data = await res.json();
    if (!res.ok) {
      setInlineFeedback('incomingStatus', data.error || 'Could not accept request', 'error');
      return;
    }
    setInlineFeedback('incomingStatus', 'Friend request accepted.', 'success');
    refreshFriends();
  } catch (error) {
    setInlineFeedback('incomingStatus', error.message || 'Could not accept request.', 'error');
  }
}

function compareFriendActivity(first, second) {
  const firstTime = Date.parse(first.lastMessageAt || '') || 0;
  const secondTime = Date.parse(second.lastMessageAt || '') || 0;
  if (firstTime !== secondTime) return secondTime - firstTime;
  return (Number(second.lastMessageId) || 0) - (Number(first.lastMessageId) || 0);
}

function recordFriendMessageActivity(friendId, message) {
  if (!message || !message.createdAt) return;
  const friendKey = String(friendId);
  const activity = {
    lastMessageAt: message.createdAt,
    lastMessageId: message.id
  };
  const friend = latestFriends.find(candidate => String(candidate.id) === friendKey);
  if (!friend || compareFriendActivity(activity, friend) >= 0) return;
  const previousActivity = friendMessageActivity.get(friendKey);
  if (previousActivity && compareFriendActivity(previousActivity, activity) <= 0) return;
  friendMessageActivity.set(friendKey, activity);

  Object.assign(friend, activity);
  latestFriends.sort(compareFriendActivity);

  const friendRow = Array.from(document.querySelectorAll('#friendsList .friend-row'))
    .find(row => row.dataset.friendId === friendKey);
  if (friendRow) document.getElementById('friendsList').prepend(friendRow);
}

async function refreshFriends() {
  const generation = ++friendsRefreshGeneration;
  const res = await fetch(API_BASE + '/friends', {
    headers: { Authorization: 'Bearer ' + token },
    cache: 'no-store'
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not load friends');
  if (generation !== friendsRefreshGeneration) return;

  const currentFriendIds = new Set(data.friends.map(friend => String(friend.id)));
  latestFriends = data.friends.map(friend => {
    const localActivity = friendMessageActivity.get(String(friend.id));
    return localActivity && compareFriendActivity(localActivity, friend) < 0
      ? { ...friend, ...localActivity }
      : friend;
  }).sort(compareFriendActivity);
  acceptedFriendIds.clear();
  currentFriendIds.forEach(friendId => {
    acceptedFriendIds.add(friendId);
    friendRequestStatuses.delete(friendId);
  });
  for (const friendId of friendProfileCache.keys()) {
    if (!currentFriendIds.has(String(friendId))) {
      friendProfileCache.delete(friendId);
      friendAvatarRevisions.delete(String(friendId));
    }
  }
  const activeInviteRoomId = mySocketId && activeRoomState && !activeRoomState.isClosed &&
    socket && socket.connected
    ? String(activeRoomState.roomId)
    : '';
  if (inviteButtonRoomId !== activeInviteRoomId) {
    inviteButtonRoomId = activeInviteRoomId;
    roomInviteSent.clear();
  }
  roomInviteButtons.clear();
  if (activeChatFriend && !currentFriendIds.has(String(activeChatFriend.id))) {
    closeChat();
    setInlineFeedback('friendMsg', 'Chat closed because you are no longer friends.', 'info');
  }
  if (viewingFriendId && !currentFriendIds.has(String(viewingFriendId))) {
    closeFriendProfile();
  }

  const incomingEl = document.getElementById('incomingList');
  incomingEl.innerHTML = '';
  const badge = document.getElementById('incomingBadge');
  badge.textContent = data.incoming.length > 99 ? '99+' : String(data.incoming.length);
  badge.classList.toggle('hidden', data.incoming.length === 0);
  if (!data.incoming.length) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = 'No pending requests';
    incomingEl.appendChild(empty);
  }
  data.incoming.forEach(u => {
    const row = document.createElement('div');
    row.className = 'request-row';
    const avatar = document.createElement('span');
    avatar.className = 'avatar-wrap request-avatar';
    const fallback = document.createElement('span');
    fallback.className = 'avatar-fallback';
    fallback.textContent = getInitials(u.displayName || u.username);
    const image = document.createElement('img');
    image.className = 'avatar-image hidden';
    image.alt = '';
    avatar.append(fallback, image);
    setFriendAvatar({
      displayName: u.displayName || u.username,
      username: u.username,
      avatar: u.avatar || null
    }, image, fallback);
    row.appendChild(avatar);
    const name = document.createElement('div');
    name.className = 'request-row-name';
    const displayName = document.createElement('strong');
    displayName.textContent = u.displayName || u.username;
    const username = document.createElement('span');
    username.textContent = '@' + u.username;
    name.append(displayName, username);
    row.appendChild(name);
    const btn = document.createElement('button');
    btn.className = 'btn-small';
    btn.textContent = 'Accept';
    btn.onclick = () => acceptFriend(u.username);
    row.appendChild(btn);
    incomingEl.appendChild(row);
  });

  const friendsEl = document.getElementById('friendsList');
  friendsEl.innerHTML = '';
  if (!latestFriends.length) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = 'No friends yet';
    friendsEl.appendChild(empty);
  }
  latestFriends.forEach(f => {
    const row = document.createElement('article');
    row.className = 'friend-row';
    row.dataset.friendId = String(f.id);
    row.setAttribute('aria-label', `Friend: ${f.displayName || f.username}, @${f.username}`);
    row.onclick = () => openChat(f);

    const avatarButton = document.createElement('button');
    avatarButton.className = 'friend-avatar-button';
    avatarButton.type = 'button';
    avatarButton.dataset.friendId = String(f.id);
    avatarButton.setAttribute('aria-label', `View ${f.displayName || f.username}'s profile`);
    avatarButton.onclick = event => {
      event.stopPropagation();
      openFriendProfile(f);
    };
    const avatar = document.createElement('span');
    avatar.className = 'avatar-wrap';
    const fallback = document.createElement('span');
    fallback.className = 'avatar-fallback';
    fallback.textContent = getInitials(f.displayName || f.username);
    const image = document.createElement('img');
    image.className = 'avatar-image hidden';
    image.alt = '';
    avatar.append(fallback, image);
    avatarButton.appendChild(avatar);
    row.appendChild(avatarButton);

    const details = document.createElement('button');
    details.className = 'friend-details';
    details.type = 'button';
    const displayName = document.createElement('strong');
    displayName.className = 'friend-display-name';
    displayName.textContent = f.displayName || f.username;
    const username = document.createElement('span');
    username.className = 'friend-username';
    username.textContent = '@' + f.username;
    details.append(displayName, username);
    const unreadCount = Number(f.unreadCount) || 0;
    if (unreadCount > 0) {
      const unreadBadge = document.createElement('span');
      unreadBadge.className = 'friend-unread-badge';
      unreadBadge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
      unreadBadge.setAttribute('aria-label', `${unreadCount} unread message${unreadCount === 1 ? '' : 's'}`);
      details.appendChild(unreadBadge);
    }
    const activeRoomId = String(activeRoomState && activeRoomState.roomId || '').trim().toLowerCase();
    const friendRoomId = String(f.activeRoom && f.activeRoom.id || '').trim().toLowerCase();
    const alreadyInThisRoom = Boolean(activeRoomId && friendRoomId && activeRoomId === friendRoomId);
    if (f.activeRoom) {
      const status = document.createElement('span');
      status.className = 'friend-username';
      const dot = document.createElement('span');
      dot.className = 'status-dot is-online';
      status.appendChild(dot);
      status.appendChild(document.createTextNode(
        `In a room${f.activeRoom.hasPassword ? ' (locked)' : ''}`
      ));
      details.appendChild(status);
    }
    row.appendChild(details);

    if (f.online) {
      const onlineIndicator = document.createElement('span');
      onlineIndicator.className = 'friend-online-indicator is-online';
      onlineIndicator.setAttribute('role', 'img');
      onlineIndicator.setAttribute('aria-label', 'Online');
      onlineIndicator.title = 'Online';
      avatarButton.appendChild(onlineIndicator);
    }

    const actions = document.createElement('div');
    actions.className = 'friend-row-actions';
    if (f.activeRoom && !alreadyInThisRoom) {
      const btn = document.createElement('button');
      btn.className = 'friend-join';
      btn.type = 'button';
      btn.title = 'Join room';
      btn.setAttribute('aria-label', `Join ${f.username}'s room`);
      btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="8" r="3"/><path d="M2.5 19v-1a5.5 5.5 0 0 1 11 0v1h-11Z"/><path d="M19 7v6m-3-3h6"/></svg>';
      btn.onclick = event => {
        event.stopPropagation();
        joinFriendRoom(f, f.activeRoom.hasPassword);
      };
      actions.appendChild(btn);
    }
    row.appendChild(actions);
    friendsEl.appendChild(row);
    let previousProfile = friendProfileCache.get(f.id);
    const friendIdKey = String(f.id);
    if (previousProfile && !friendAvatarMatchesVersion(previousProfile.data, f)) {
      friendProfileCache.delete(f.id);
      previousProfile = null;
    }
    const friendProfile = previousProfile ? {
      ...previousProfile.data,
      displayName: f.displayName || f.username
    } : {
      username: f.username,
      displayName: f.displayName || f.username,
      avatarUpdatedAt: f.avatarUpdatedAt,
      avatar: null
    };
    setFriendAvatar(friendProfile, image, fallback);
    if (!previousProfile) {
      const avatarRevision = (friendAvatarRevisions.get(friendIdKey) || 0) + 1;
      friendAvatarRevisions.set(friendIdKey, avatarRevision);
      const requestToken = token;
      getFriendPublicProfile(f.id).then(profileData => {
        if (!profileData || token !== requestToken ||
            friendAvatarRevisions.get(friendIdKey) !== avatarRevision) return;
        const currentAvatarButton = Array.from(
          friendsEl.querySelectorAll('.friend-avatar-button')
        ).find(button => button.dataset.friendId === String(f.id));
        if (!currentAvatarButton) return;
        const currentImage = currentAvatarButton.querySelector('.avatar-image');
        const currentFallback = currentAvatarButton.querySelector('.avatar-fallback');
        setFriendAvatar(profileData, currentImage, currentFallback);
        Object.values(participants).forEach(person => {
          if (String(person.userId) === String(f.id)) person.avatar = profileData && profileData.avatar;
        });
        if (mySocketId) renderParticipants();
      }).catch(error => console.warn('Could not refresh friend avatar:', error.message));
    }
  });
  if (mySocketId) renderParticipants();
  if (!document.getElementById('roomInviteOverlay').classList.contains('hidden')) {
    renderRoomInviteFriends();
  }
  await refreshBlockedUsers();
}

async function refreshBlockedUsers() {
  const res = await fetch(API_BASE + '/blocks', { headers: { Authorization: 'Bearer ' + token } });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not load blocked users');
  const list = document.getElementById('blockedList');
  list.innerHTML = '';
  const blocked = data.blocked || [];
  document.getElementById('blockedBadge').textContent = blocked.length > 99 ? '99+' : String(blocked.length);
  if (!blocked.length) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = 'No blocked users';
    list.appendChild(empty);
    return;
  }
  blocked.forEach(user => {
    const row = document.createElement('div');
    row.className = 'blocked-user-row';
    const avatar = document.createElement('span');
    avatar.className = 'avatar-wrap';
    const fallback = document.createElement('span');
    fallback.className = 'avatar-fallback';
    fallback.textContent = getInitials(user.displayName || user.username);
    const image = document.createElement('img');
    image.className = 'avatar-image hidden';
    image.alt = '';
    avatar.append(fallback, image);
    if (user.avatar) {
      image.src = user.avatar;
      image.classList.remove('hidden');
      fallback.classList.add('hidden');
    }
    const identity = document.createElement('div');
    identity.className = 'blocked-user-identity';
    const name = document.createElement('strong');
    name.textContent = user.displayName || user.username;
    const username = document.createElement('span');
    username.textContent = '@' + user.username;
    identity.append(name, username);
    const unblock = document.createElement('button');
    unblock.type = 'button';
    unblock.title = 'Unblock';
    unblock.setAttribute('aria-label', `Unblock ${user.displayName || user.username}`);
    unblock.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M3 20c.5-3.2 2.5-5 6-5 1.7 0 3 .4 4 1.2M15 11h6m-3-3v6"/></svg>';
    unblock.onclick = () => unblockUser(user);
    row.append(avatar, identity, unblock);
    list.appendChild(row);
  });
}

async function blockUser(friend) {
  const name = friend.displayName || friend.username;
  if (!confirm(`Block ${name}? This removes the friendship, hides each other's profiles from friend lists, and prevents them from rejoining your rooms or contacting you. You can unblock them later. Chat history and files will be retained but hidden.`)) return;
  setInlineFeedback('friendProfileStatus', '');
  try {
    const res = await fetch(`${API_BASE}/blocks/${encodeURIComponent(friend.id)}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not block user');
    friendProfileCache.delete(friend.id);
    if (activeChatFriend && String(activeChatFriend.id) === String(friend.id)) closeChat();
    await refreshFriends();
    closeFriendProfile();
    setInlineFeedback('friendMsg', 'User blocked. Chat history and files are retained but hidden.', 'success');
  } catch (error) {
    setInlineFeedback('friendProfileStatus', error.message, 'error');
  }
}

async function unblockUser(user) {
  try {
    const res = await fetch(`${API_BASE}/blocks/${encodeURIComponent(user.id)}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + token }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not unblock user');
    await refreshFriends();
    setProfileStatus(data.restoredFriendship
      ? `${user.displayName || user.username} is back in your friends list.`
      : 'User unblocked.', false, 'profileBlockedStatus');
  } catch (error) {
    setProfileStatus(error.message, true, 'profileBlockedStatus');
  }
}

function blockViewingFriend() {
  if (viewingFriend) blockUser(viewingFriend);
}

function unfriendViewingFriend() {
  if (viewingFriend) unfriendFriend(viewingFriend);
}

async function unfriendFriend(friend, event) {
  if (event) event.stopPropagation();
  const name = friend.displayName || friend.username;
  if (!confirm(`Unfriend ${name}? Chat history and files will be kept, but neither of you can access them unless you become friends again.`)) {
    return;
  }
  setInlineFeedback('friendProfileStatus', '');
  try {
    const res = await fetch(`${API_BASE}/friends/${encodeURIComponent(friend.id)}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + token }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not unfriend user');
    friendProfileCache.delete(friend.id);
    if (activeChatFriend && activeChatFriend.id === friend.id) closeChat();
    await refreshFriends();
    closeFriendProfile();
    setInlineFeedback('friendMsg', 'Friend removed. Chat history and files are retained.', 'success');
  } catch (error) {
    setInlineFeedback('friendProfileStatus', error.message, 'error');
  }
}

function openChat(friend) {
  activeChatFriend = friend;
  chatMessages = [];
  chatHasMore = false;
  document.getElementById('main').classList.add('is-chat-open');
  document.getElementById('roomDashboard').classList.add('hidden');
  document.getElementById('roomEmptyState').classList.add('hidden');
  if (!document.getElementById('callUI').classList.contains('hidden')) {
    document.getElementById('callUI').classList.add('is-collapsed');
  }
  document.getElementById('chatPanel').classList.remove('hidden');
  document.getElementById('chatFriendName').textContent = friend.displayName || friend.username;
  document.getElementById('chatFriendUsername').textContent = '@' + friend.username;
  document.getElementById('chatFriendAvatarFallback').textContent = getInitials(friend.displayName || friend.username);
  const image = document.getElementById('chatFriendAvatar');
  const fallback = document.getElementById('chatFriendAvatarFallback');
  let cachedProfile = friendProfileCache.get(friend.id);
  if (cachedProfile && !friendAvatarMatchesVersion(cachedProfile.data, friend)) {
    friendProfileCache.delete(friend.id);
    cachedProfile = null;
  }
  if (cachedProfile && Date.now() - cachedProfile.cachedAt < 60000) {
    setFriendAvatar(cachedProfile.data, image, fallback);
  } else {
    image.removeAttribute('src');
    image.classList.add('hidden');
    fallback.classList.remove('hidden');
    getFriendPublicProfile(friend.id).then(data => {
      if (data && activeChatFriend && activeChatFriend.id === friend.id) {
        setFriendAvatar(data, image, fallback);
        document.getElementById('chatFriendName').textContent = data.displayName;
      }
    }).catch(error => console.warn('Could not load chat profile:', error.message));
  }
  document.getElementById('chatInput').value = '';
  document.getElementById('chatFileInput').value = '';
  document.getElementById('selectedFileName').textContent = '';
  setChatStatus('');
  loadChatMessages();
}

function closeChat() {
  activeChatFriend = null;
  chatMessages = [];
  chatHasMore = false;
  document.getElementById('main').classList.remove('is-chat-open');
  document.getElementById('callUI').classList.remove('is-collapsed');
  document.getElementById('chatPanel').classList.add('hidden');
  document.getElementById('roomDashboard').classList.toggle('hidden', !activeRoomState);
  document.getElementById('roomEmptyState').classList.toggle('hidden', Boolean(activeRoomState));
  document.getElementById('chatMessages').innerHTML = '';
  document.getElementById('chatFriendName').textContent = '';
  document.getElementById('chatFriendUsername').textContent = '';
  document.getElementById('chatInput').value = '';
  document.getElementById('chatFileInput').value = '';
  document.getElementById('selectedFileName').textContent = '';
  document.getElementById('chatFriendAvatar').removeAttribute('src');
  document.getElementById('chatFriendAvatar').classList.add('hidden');
  document.getElementById('chatFriendAvatarFallback').textContent = 'SL';
  document.getElementById('chatFriendAvatarFallback').classList.remove('hidden');
  setChatStatus('');
  document.getElementById('emojiPicker').classList.add('hidden');
  document.querySelector('.emoji-menu > button').setAttribute('aria-expanded', 'false');
}

async function loadChatMessages(beforeId) {
  if (!activeChatFriend) return;
  const requestedFriendId = activeChatFriend.id;
  const before = beforeId ? `?before=${encodeURIComponent(beforeId)}` : '';
  try {
    const res = await fetch(
      `${API_BASE}/messages/${encodeURIComponent(requestedFriendId)}${before}`,
      { headers: { Authorization: 'Bearer ' + token } }
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not load messages');
    if (!activeChatFriend || activeChatFriend.id !== requestedFriendId) return;
    chatHasMore = data.hasMore;
    chatMessages = beforeId
      ? [...data.messages, ...chatMessages]
      : data.messages;
    renderChatMessages(Boolean(beforeId));
    setChatStatus('');
    if (!beforeId) {
      try {
        await markConversationRead(requestedFriendId);
      } catch (error) {
        setChatStatus(error.message || 'Could not update unread messages.', true);
      }
    }
  } catch (error) {
    setChatStatus(error.message, true);
  }
}

async function markConversationRead(friendId) {
  const res = await fetch(`${API_BASE}/messages/${encodeURIComponent(friendId)}/read`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token }
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not mark messages as read');
  await refreshFriends();
}

function renderChatMessages(preservePosition = false) {
  const container = document.getElementById('chatMessages');
  const oldHeight = container.scrollHeight;
  const oldTop = container.scrollTop;
  container.innerHTML = '';
  if (chatHasMore) {
    const earlier = document.createElement('button');
    earlier.className = 'btn-small btn-secondary';
    earlier.textContent = 'Load earlier messages';
    earlier.onclick = () => {
      if (chatMessages.length) loadChatMessages(chatMessages[0].id);
    };
    container.appendChild(earlier);
  }
  if (!chatMessages.length) {
    const empty = document.createElement('div');
    empty.className = 'chat-empty';
    empty.textContent = 'No messages yet. Say hello!';
    container.appendChild(empty);
  }
  chatMessages.forEach(message => {
    const bubble = document.createElement('article');
    bubble.className = `chat-message${message.isMine ? ' is-own' : ''}`;
    if (message.text) {
      const text = document.createElement('p');
      text.className = 'chat-message-text';
      text.textContent = message.text;
      bubble.appendChild(text);
    }
    if (message.roomInvite) {
      const inviteButton = document.createElement('button');
      inviteButton.className = 'chat-room-invite-button';
      inviteButton.type = 'button';
      const expired = new Date(message.roomInvite.expiresAt).getTime() <= Date.now();
      const alreadyInRoom = Boolean(
        mySocketId && activeRoomState &&
        String(activeRoomState.roomId) === String(message.roomInvite.roomId)
      );
      if (message.isMine) {
        inviteButton.textContent = 'Invite sent';
        inviteButton.disabled = true;
      } else if (alreadyInRoom) {
        inviteButton.textContent = 'In room';
        inviteButton.disabled = true;
      } else if (expired) {
        inviteButton.textContent = 'Invite expired';
        inviteButton.disabled = true;
      } else {
        inviteButton.textContent = 'Join room';
        inviteButton.onclick = () => joinRoomFromDirectMessage(message, inviteButton);
      }
      bubble.appendChild(inviteButton);
    }
    if (message.fileName) {
      const download = document.createElement('button');
      download.className = 'chat-attachment btn-small btn-secondary';
      download.type = 'button';
      const size = message.fileSize ? ` (${formatFileSize(message.fileSize)})` : '';
      download.textContent = `Download ${message.fileName}${size}`;
      download.onclick = () => downloadChatFile(message);
      bubble.appendChild(download);
    }
    const timestamp = document.createElement('time');
    timestamp.className = 'chat-message-meta';
    timestamp.dateTime = message.createdAt;
    timestamp.title = new Date(message.createdAt).toLocaleString();
    timestamp.textContent = new Date(message.createdAt).toLocaleTimeString([], {
      hour: 'numeric',
      minute: '2-digit'
    });
    bubble.appendChild(timestamp);
    container.appendChild(bubble);
  });
  container.scrollTop = preservePosition
    ? oldTop + container.scrollHeight - oldHeight
    : container.scrollHeight;
}

function setChatStatus(message, isError = false) {
  setInlineFeedback('chatMessageStatus', message, isError ? 'error' : 'info');
}

function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function updateSelectedFile() {
  const file = document.getElementById('chatFileInput').files[0];
  document.getElementById('selectedFileName').textContent = file
    ? `${file.name} (${formatFileSize(file.size)})`
    : '';
}

function toggleEmojiPicker() {
  const picker = document.getElementById('emojiPicker');
  const button = document.querySelector('.emoji-menu > button');
  const open = picker.classList.contains('hidden');
  picker.classList.toggle('hidden', !open);
  button.setAttribute('aria-expanded', String(open));
}

function insertEmoji(emoji) {
  const input = document.getElementById('chatInput');
  const start = input.selectionStart;
  const end = input.selectionEnd;
  input.value = input.value.slice(0, start) + emoji + input.value.slice(end);
  input.focus();
  input.setSelectionRange(start + emoji.length, start + emoji.length);
  document.getElementById('emojiPicker').classList.add('hidden');
  document.querySelector('.emoji-menu > button').setAttribute('aria-expanded', 'false');
}

function handleChatKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    sendChatMessage();
  }
}

function initializeEmojiPicker() {
  const picker = document.getElementById('emojiPicker');
  EMOJI_CHOICES.forEach(emoji => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = emoji;
    button.setAttribute('aria-label', emoji);
    button.onclick = () => insertEmoji(emoji);
    picker.appendChild(button);
  });
}

async function sendChatMessage() {
  if (!activeChatFriend) return;
  const friendId = activeChatFriend.id;
  const input = document.getElementById('chatInput');
  const fileInput = document.getElementById('chatFileInput');
  const text = input.value.trim();
  const file = fileInput.files[0];
  if (!text && !file) return;
  if (file && file.size > MAX_ATTACHMENT_SIZE) {
    setChatStatus('Attachments must be 10 MB or smaller.', true);
    return;
  }

  try {
    let attachment;
    if (file) {
      const dataUrl = await readFileAsDataUrl(file);
      attachment = {
        name: file.name,
        type: file.type,
        data: String(dataUrl).split(',')[1]
      };
    }
    const res = await fetch(API_BASE + '/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ friendId, text, file: attachment })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not send message');
    recordFriendMessageActivity(friendId, data.message);
    chatMessages.push(data.message);
    input.value = '';
    fileInput.value = '';
    document.getElementById('selectedFileName').textContent = '';
    renderChatMessages();
    setChatStatus('');
    refreshFriends().catch(error => console.error('Could not update friend order after sending a message:', error));
  } catch (error) {
    setChatStatus(error.message || 'Could not send message.', true);
  }
}

async function downloadChatFile(message) {
  try {
    const res = await fetch(`${API_BASE}/messages/${encodeURIComponent(message.id)}/file`, {
      headers: { Authorization: 'Bearer ' + token }
    });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Could not download attachment');
    }
    const url = URL.createObjectURL(await res.blob());
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = message.fileName;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (error) {
    setChatStatus(error.message || 'Could not download attachment.', true);
  }
}

setInterval(() => { if (token) refreshFriends(); }, 5000);
initializeEmojiPicker();
if (ipcRenderer) {
  ipcRenderer.on('auth:verification-ticket', (_event, ticket) => {
    handleEmailVerificationTicket(ticket);
  });
}

setTheme(loadLocalTheme() || 'office-light');

restoreSession().finally(() => {
  if (ipcRenderer) ipcRenderer.send('auth:renderer-ready');
});

// ---------- Rooms ----------
async function createRoom() {
  setInlineFeedback('roomCreateStatus', '');
  try {
    const password = document.getElementById('roomPassword').value;
    const isPublic = document.getElementById('roomVisibility').value === 'public';
    const res = await fetch(API_BASE + '/rooms/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ password: password || null, isPublic })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not create room');
    if (activeChatFriend) closeChat();
    if (!document.getElementById('callUI').classList.contains('hidden')) leaveRoom(true);
    document.getElementById('roomPassword').value = '';
    showRoomDashboard({
      roomId: data.roomId,
      hasPassword: data.hasPassword,
      isPublic: data.isPublic,
      startedAt: data.startedAt,
      ownerName: profile ? (profile.displayName || profile.username) : (myUsername || 'You'),
      isOwner: true
    });
    setInlineFeedback('roomCreateStatus', 'Room created and ready to join.', 'success');
    await joinRoomSocket(data.roomId);
  } catch (error) {
    setInlineFeedback('roomCreateStatus', error.message || 'Could not create room.', 'error');
  }
}

async function closeRoom() {
  try {
    const res = await fetch(API_BASE + '/rooms/close', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not close room');
    leaveRoom(true);
    setRoomClosed('Room ended. The room code is no longer active.', data.summary);
    setInlineFeedback('roomCreateStatus', 'Room ended. Create another room when you are ready.', 'success');
  } catch (error) {
    setInlineFeedback('roomCreateStatus', error.message || 'Could not close room.', 'error');
  }
}

async function handleRoomButton() {
  const button = document.getElementById('createRoomButton');
  if (button.disabled) return;
  button.disabled = true;
  try {
    if (activeRoomState && activeRoomState.isOwner && !activeRoomState.isClosed) {
      await closeRoom();
    } else {
      await createRoom();
    }
  } finally {
    button.disabled = false;
    syncRoomButton();
  }
}

async function joinFriendRoom(friend, hasPassword) {
  if (activeRoomState && activeRoomState.isOwner && !activeRoomState.isClosed) {
    setInlineFeedback('friendMsg', 'End your room before joining another room.', 'error');
    return;
  }
  const ownerUsername = friend.username;
  let password = null;
  if (hasPassword) {
    password = prompt(`Room owned by ${ownerUsername} is password protected. Enter password:`);
    if (password === null) return;
  }
  try {
    const res = await fetch(API_BASE + '/rooms/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ ownerUsername, password })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not join room');
    await joinRoomSocket(data.roomId, {
      hasPassword,
      isPublic: Boolean(friend.activeRoom.isPublic),
      startedAt: data.startedAt || friend.activeRoom.startedAt,
      ownerName: friend.displayName || ownerUsername,
      isOwner: false
    });
  } catch (error) {
    setInlineFeedback('friendMsg', error.message || 'Could not join room.', 'error');
  }
}

async function joinRoomByCode() {
  const roomCodeInput = document.getElementById('joinRoomCode');
  const roomCode = roomCodeInput.value.trim();
  setInlineFeedback('joinRoomStatus', '');
  if (activeRoomState && activeRoomState.isOwner && !activeRoomState.isClosed) {
    setInlineFeedback('joinRoomStatus', 'End your room before joining another room.', 'error');
    return;
  }
  if (!roomCode) {
    setInlineFeedback('joinRoomStatus', 'Enter a room code.', 'error');
    return;
  }
  try {
    const res = await fetch(API_BASE + '/rooms/join-by-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({
        roomCode,
        password: document.getElementById('joinRoomPassword').value || null
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not join room');
    if (activeChatFriend) closeChat();
    if (!document.getElementById('callUI').classList.contains('hidden')) leaveRoom(true);
    roomCodeInput.value = '';
    document.getElementById('joinRoomPassword').value = '';
    showRoomDashboard({
      roomId: data.roomId,
      hasPassword: data.hasPassword,
      isPublic: data.isPublic,
      startedAt: data.startedAt,
      ownerName: data.ownerName,
      isOwner: false
    });
    await joinRoomSocket(data.roomId, {
      hasPassword: data.hasPassword,
      isPublic: data.isPublic,
      startedAt: data.startedAt,
      ownerName: data.ownerName,
      isOwner: false
    });
  } catch (error) {
    setInlineFeedback('joinRoomStatus', error.message || 'Could not join room.', 'error');
  }
}

function showRoomDashboard(roomState) {
  if (!activeRoomState || activeRoomState.roomId !== roomState.roomId) {
    clearRoomChat('Join voice to send room messages.');
  }
  activeRoomState = roomState;
  document.getElementById('roomSummary').classList.add('hidden');
  document.getElementById('roomSummaryDetails').innerHTML = '';
  setRoomActiveTimer(roomState.startedAt);
  setRoomJoinedControls(false);
  if (roomState.isOwner) {
    document.getElementById('roomVisibility').value = roomState.isPublic ? 'public' : 'private';
  }
  document.getElementById('roomEmptyState').classList.add('hidden');
  document.getElementById('roomDashboard').classList.remove('hidden');
  document.getElementById('roomDashboardTitle').textContent = roomState.isOwner ? 'Your room is ready' : 'You joined a room';
  document.getElementById('roomDashboardId').textContent = roomState.roomId;
  document.getElementById('roomAccessStatus').textContent = roomState.hasPassword
    ? `${roomState.isPublic ? 'Public · room code' : 'Private · friends & invites'} · password protected`
    : roomState.isPublic ? 'Public · room code' : 'Private · friends & invites';
  document.getElementById('roomOwnerName').textContent = roomState.ownerName;
  document.getElementById('roomStateBadge').textContent = 'LIVE';
  document.getElementById('roomStateBadge').classList.remove('is-closed');
  document.getElementById('roomStatus').textContent = 'Connecting to voice...';
  document.getElementById('rejoinRoomButton').classList.add('hidden');
  document.getElementById('leaveRoomButton').classList.toggle('hidden', roomState.isOwner);
  syncRoomButton();
}

async function loadOwnedRoom() {
  try {
    const res = await fetch(API_BASE + '/rooms/mine', {
      headers: { Authorization: 'Bearer ' + token }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not restore room');
    if (!data.room) return;
    showRoomDashboard({ ...data.room, isOwner: true });
    document.getElementById('roomStatus').textContent = 'Your room is active. Rejoin voice or end the room.';
    document.getElementById('rejoinRoomButton').classList.remove('hidden');
    if (activeChatFriend) {
      document.getElementById('roomDashboard').classList.add('hidden');
      document.getElementById('roomEmptyState').classList.add('hidden');
    }
  } catch (error) {
    console.error('Could not restore active room:', error);
  }
}

function formatRoomDuration(durationMs) {
  const totalSeconds = Math.max(0, Math.floor(Number(durationMs) / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days) return `${days}d ${hours}h ${minutes}m`;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function renderRoomSummary(summary) {
  const container = document.getElementById('roomSummaryDetails');
  const entries = [
    ['Active time', formatRoomDuration(summary.durationMs)],
    ['Room code', summary.roomId],
    ['Peak participants', String(summary.peakParticipants)],
    ['Hosted by', summary.ownerName],
    ['Type', summary.roomType]
  ];
  container.innerHTML = '';
  entries.forEach(([label, value]) => {
    const item = document.createElement('div');
    item.className = 'room-summary-item';
    const title = document.createElement('span');
    title.textContent = label;
    const content = document.createElement('strong');
    content.textContent = value;
    item.append(title, content);
    container.appendChild(item);
  });
  document.getElementById('roomSummary').classList.remove('hidden');
}

function updateRoomActiveDuration() {
  const startedValue = activeRoomState && activeRoomState.startedAt;
  if (!startedValue) return;
  const startedAt = new Date(startedValue).getTime();
  if (!Number.isFinite(startedAt)) return;
  document.getElementById('roomActiveDuration').textContent =
    formatRoomDuration(Date.now() - startedAt);
}

function setRoomActiveTimer(startedAt) {
  if (roomDurationTimer) {
    window.clearInterval(roomDurationTimer);
    roomDurationTimer = null;
  }
  if (activeRoomState && startedAt) activeRoomState.startedAt = startedAt;
  document.getElementById('roomActiveDuration').textContent = '0s';
  updateRoomActiveDuration();
  if (activeRoomState && !activeRoomState.isClosed && activeRoomState.startedAt) {
    roomDurationTimer = window.setInterval(updateRoomActiveDuration, 1000);
  }
}

function setRoomJoinedControls(isJoined) {
  const canUseRoom = Boolean(
    isJoined && activeRoomState && !activeRoomState.isClosed
  );
  document.getElementById('roomChatSection').classList.toggle('hidden', !canUseRoom);
  document.getElementById('roomDashboard').classList.toggle('has-room-chat', canUseRoom);
  document.getElementById('roomInviteOpenButton').classList.toggle('hidden', !canUseRoom);
  if (!canUseRoom) closeRoomInviteDialog();
}

function setRoomClosed(message, summary = null) {
  if (activeRoomState) activeRoomState.isClosed = true;
  if (roomDurationTimer) {
    window.clearInterval(roomDurationTimer);
    roomDurationTimer = null;
  }
  setRoomJoinedControls(false);
  document.getElementById('roomStatus').textContent = message;
  document.getElementById('roomChatStatus').textContent = 'This room is closed.';
  document.getElementById('roomStateBadge').textContent = 'CLOSED';
  document.getElementById('roomStateBadge').classList.add('is-closed');
  document.getElementById('rejoinRoomButton').classList.add('hidden');
  document.getElementById('leaveRoomButton').classList.add('hidden');
  if (summary && activeRoomState && String(summary.roomId) === String(activeRoomState.roomId)) {
    activeRoomState.roomSummary = summary;
    document.getElementById('roomActiveDuration').textContent =
      formatRoomDuration(summary.durationMs);
    renderRoomSummary(summary);
  }
  syncRoomButton();
}

function syncRoomButton() {
  const button = document.getElementById('createRoomButton');
  const canEndRoom = Boolean(activeRoomState && activeRoomState.isOwner && !activeRoomState.isClosed);
  document.querySelector('#roomPanelTitle span:last-child').textContent = canEndRoom ? 'Your room is live' : 'Create a room';
  document.getElementById('roomVisibility').disabled = canEndRoom;
  document.getElementById('roomPassword').disabled = canEndRoom;
  button.classList.toggle('btn-primary', !canEndRoom);
  button.classList.toggle('btn-danger', canEndRoom);
  button.innerHTML = canEndRoom
    ? '<svg class="room-create-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>End room'
    : '<svg class="room-create-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>Create room';
  button.title = canEndRoom ? 'End room' : 'Create room';
}

function clearRoomChat(statusMessage = '') {
  roomChatMessages = [];
  const list = document.getElementById('roomChatMessages');
  if (list) {
    list.innerHTML = '';
    const emptyState = document.createElement('p');
    emptyState.className = 'room-chat-empty';
    emptyState.textContent = 'No messages yet. Send a note to everyone in the room.';
    list.appendChild(emptyState);
  }
  const input = document.getElementById('roomChatInput');
  if (input) input.value = '';
  const status = document.getElementById('roomChatStatus');
  if (status) status.textContent = statusMessage;
}

function sendRoomInvite(friend, button) {
  if (!activeRoomState || !socket || !socket.connected || !mySocketId) {
    setInlineFeedback('roomInviteStatus', 'Join a room before inviting friends.', 'error');
    return;
  }
  button.disabled = true;
  button.textContent = 'Sending...';
  socket.emit('room-invite-send', { friendId: friend.id });
}

function renderRoomInviteFriends() {
  const list = document.getElementById('roomInviteFriendList');
  if (!list) return;
  roomInviteButtons.clear();
  list.innerHTML = '';
  if (!latestFriends.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = 'Add friends before inviting them to a room.';
    list.appendChild(empty);
    return;
  }

  latestFriends.forEach(friend => {
    const row = document.createElement('div');
    row.className = 'room-invite-friend-row';
    row.dataset.friendId = String(friend.id);
    const avatar = document.createElement('span');
    avatar.className = 'avatar-wrap';
    const fallback = document.createElement('span');
    fallback.className = 'avatar-fallback';
    fallback.textContent = getInitials(friend.displayName || friend.username);
    const image = document.createElement('img');
    image.className = 'avatar-image hidden';
    image.alt = '';
    avatar.append(fallback, image);
    let cachedProfile = friendProfileCache.get(friend.id);
    if (cachedProfile && !friendAvatarMatchesVersion(cachedProfile.data, friend)) {
      friendProfileCache.delete(friend.id);
      cachedProfile = null;
    }
    if (cachedProfile) {
      setFriendAvatar(cachedProfile.data, image, fallback);
    } else {
      setFriendAvatar(friend, image, fallback);
      getFriendPublicProfile(friend.id).then(profileData => {
        if (!profileData ||
            document.getElementById('roomInviteOverlay').classList.contains('hidden')) return;
        const currentRow = Array.from(list.querySelectorAll('.room-invite-friend-row'))
          .find(candidate => candidate.dataset.friendId === String(friend.id));
        if (!currentRow) return;
        setFriendAvatar(
          profileData,
          currentRow.querySelector('.avatar-image'),
          currentRow.querySelector('.avatar-fallback')
        );
      }).catch(error => console.warn('Could not load invitee avatar:', error.message));
    }
    row.appendChild(avatar);

    const identity = document.createElement('div');
    identity.className = 'room-invite-friend-identity';
    const displayName = document.createElement('strong');
    displayName.textContent = friend.displayName || friend.username;
    const username = document.createElement('span');
    username.textContent = '@' + friend.username;
    identity.append(displayName, username);
    row.appendChild(identity);

    const button = document.createElement('button');
    button.className = 'btn-small btn-secondary';
    button.type = 'button';
    const invitedUntil = roomInviteSent.get(String(friend.id));
    const alreadyInRoom = Object.values(participants).some(person =>
      String(person.userId) === String(friend.id)
    );
    if (invitedUntil && invitedUntil <= Date.now()) roomInviteSent.delete(String(friend.id));
    button.textContent = alreadyInRoom
      ? 'In room'
      : invitedUntil && invitedUntil > Date.now() ? 'Invited' : 'Invite';
    button.disabled = alreadyInRoom || Boolean(invitedUntil && invitedUntil > Date.now());
    button.onclick = () => sendRoomInvite(friend, button);
    roomInviteButtons.set(String(friend.id), button);
    row.appendChild(button);
    list.appendChild(row);
  });
}

function openRoomInviteDialog() {
  if (!activeRoomState || activeRoomState.isClosed || !mySocketId || !socket || !socket.connected) {
    setInlineFeedback('roomStatus', 'Join the room before inviting friends.', 'error');
    return;
  }
  setInlineFeedback('roomInviteStatus', '');
  renderRoomInviteFriends();
  document.getElementById('roomInviteOverlay').classList.remove('hidden');
}

function closeRoomInviteDialog(event) {
  if (event && event.target !== event.currentTarget) return;
  document.getElementById('roomInviteOverlay').classList.add('hidden');
}

function markRoomInviteAccepted(userId) {
  const friendId = String(userId);
  roomInviteSent.delete(friendId);
  const button = roomInviteButtons.get(friendId);
  if (button && button.isConnected) {
    button.textContent = 'In room';
    button.disabled = true;
  } else if (!document.getElementById('roomInviteOverlay').classList.contains('hidden')) {
    renderRoomInviteFriends();
  }
}

async function requestRoomParticipantFriend(person, button) {
  const friendId = String(person.userId);
  button.disabled = true;
  button.textContent = 'Sending...';
  try {
    const res = await fetch(API_BASE + '/friends/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ username: person.username })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not send friend request');
    if (data.accepted) {
      friendRequestStatuses.delete(friendId);
      setInlineFeedback('roomStatus', `You are now friends with ${person.displayName || person.username}.`, 'success');
      await refreshFriends();
      return;
    }
    friendRequestStatuses.set(friendId, 'Request sent');
    button.textContent = 'Request sent';
    button.disabled = true;
  } catch (error) {
    button.textContent = 'Add friend';
    button.disabled = false;
    setInlineFeedback('roomStatus', error.message || 'Could not send friend request.', 'error');
  }
}

async function joinRoomFromDirectMessage(message, button) {
  const invitation = message && message.roomInvite;
  if (!invitation || new Date(invitation.expiresAt).getTime() <= Date.now()) {
    button.textContent = 'Invite expired';
    button.disabled = true;
    return;
  }
  if (activeRoomState && activeRoomState.isOwner && !activeRoomState.isClosed) {
    setChatStatus('End your room before joining another room.', true);
    return;
  }
  button.disabled = true;
  button.textContent = 'Joining...';
  if (!document.getElementById('callUI').classList.contains('hidden')) leaveRoom(true);
  if (activeChatFriend) closeChat();
  showRoomDashboard({
    roomId: invitation.roomId,
    hasPassword: false,
    isPublic: false,
    ownerName: invitation.ownerName,
    inviteToken: invitation.token,
    isOwner: false
  });
  const joined = await joinRoomSocket(invitation.roomId, {
    ownerName: invitation.ownerName,
    isOwner: false,
    inviteToken: invitation.token
  });
  if (joined) {
    invitation.usedAt = new Date().toISOString();
    button.textContent = 'Joined';
  } else {
    button.disabled = false;
    button.textContent = 'Join room';
  }
}

function addRoomChatMessage(message) {
  if (!message || !activeRoomState || message.roomId !== activeRoomState.roomId ||
      typeof message.text !== 'string') return;
  roomChatMessages.push(message);
  if (roomChatMessages.length > MAX_ROOM_CHAT_MESSAGES) roomChatMessages.shift();

  const list = document.getElementById('roomChatMessages');
  if (!list) return;
  const wasAtBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
  const emptyState = list.querySelector('.room-chat-empty');
  if (emptyState) emptyState.remove();

  const item = document.createElement('article');
  item.className = 'room-chat-message';
  const name = document.createElement('strong');
  name.textContent = String(message.displayName || message.username || 'Participant');
  if (message.socketId === mySocketId) name.textContent += ' (You)';
  const time = document.createElement('time');
  const sentAt = Number.isFinite(message.sentAt) ? message.sentAt : Date.now();
  time.dateTime = new Date(sentAt).toISOString();
  time.textContent = new Date(sentAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const text = document.createElement('p');
  text.textContent = message.text;
  item.append(name, time, text);
  list.appendChild(item);
  while (list.querySelectorAll('.room-chat-message').length > MAX_ROOM_CHAT_MESSAGES) {
    list.querySelector('.room-chat-message').remove();
  }
  if (wasAtBottom) list.scrollTop = list.scrollHeight;
}

function sendRoomChatMessage() {
  const input = document.getElementById('roomChatInput');
  const status = document.getElementById('roomChatStatus');
  const text = input.value.trim();
  if (!text) return;
  if (text.length > MAX_ROOM_CHAT_MESSAGE_LENGTH) {
    status.textContent = 'Room messages must be 1,000 characters or fewer.';
    return;
  }
  if (!activeRoomState || !socket || !socket.connected || !mySocketId) {
    status.textContent = 'Join voice before sending room messages.';
    return;
  }
  socket.emit('room-chat-send', { text });
  input.value = '';
  status.textContent = '';
}

function handleRoomChatKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendRoomChatMessage();
  }
}

function expandRoomView() {
  if (activeChatFriend) closeChat();
  document.getElementById('callUI').classList.remove('is-collapsed');
  if (activeRoomState) {
    document.getElementById('roomDashboard').classList.remove('hidden');
    document.getElementById('roomEmptyState').classList.add('hidden');
    document.getElementById('roomDashboard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

async function rejoinCurrentRoom() {
  if (!activeRoomState) return;
  await joinRoomSocket(activeRoomState.roomId, activeRoomState);
}

async function copyRoomCode() {
  if (!activeRoomState) return;
  setInlineFeedback('roomCodeStatus', '');
  try {
    await navigator.clipboard.writeText(activeRoomState.roomId);
    setInlineFeedback('roomCodeStatus', 'Room code copied.', 'success');
  } catch (error) {
    setInlineFeedback('roomCodeStatus', 'Could not copy. Select and copy the code manually.', 'error');
  }
}

function resolveNoiseReducerAsset(packagePath) {
  const resolvedPath = require.resolve(packagePath);
  const unpackedPath = resolvedPath.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  return nodeFs.existsSync(unpackedPath) ? unpackedPath : resolvedPath;
}

async function createNoiseSuppressedStream(inputStream) {
  if (!nodeFs || !nodePath || !pathToFileURL || !GtcrnWorkletNode) {
    throw new Error('The local speech noise reducer is unavailable.');
  }
  const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextConstructor) throw new Error('AudioWorklet is unavailable.');

  const context = new AudioContextConstructor({ sampleRate: 48000, latencyHint: 'interactive' });
  microphoneVadUnavailable = false;
  microphoneClickSuppressionUnavailable = false;
  let source = null;
  let impulseSuppressor = null;
  let noiseReducer = null;
  let noiseGate = null;
  let speechGain = null;
  let vadNode = null;
  let vadSink = null;
  let destination = null;
  try {
    const workletPath = resolveNoiseReducerAsset(
      '@sapphi-red/web-noise-suppressor/gtcrnWorklet.js'
    );
    const noiseGateWorkletPath = resolveNoiseReducerAsset(
      '@sapphi-red/web-noise-suppressor/noiseGateWorklet.js'
    );
    const wasmPath = resolveNoiseReducerAsset('@sapphi-red/web-noise-suppressor/gtcrn.wasm');
    const wasmFile = nodeFs.readFileSync(wasmPath);
    const wasmBinary = wasmFile.buffer.slice(
      wasmFile.byteOffset,
      wasmFile.byteOffset + wasmFile.byteLength
    );
    await WebAssembly.compile(wasmBinary);
    await Promise.all([
      context.audioWorklet.addModule(pathToFileURL(workletPath).href),
      context.audioWorklet.addModule(pathToFileURL(noiseGateWorkletPath).href)
    ]);

    source = context.createMediaStreamSource(inputStream);
    source.channelCount = 1;
    source.channelCountMode = 'explicit';
    noiseReducer = new GtcrnWorkletNode(context, { wasmBinary, maxChannels: 1 });
    try {
      const rnnoiseWasmPath = resolveNoiseReducerAsset('simple-rnnoise-wasm/rnnoise.wasm');
      const appRoot = nodePath.resolve(
        nodePath.dirname(rnnoiseWasmPath),
        '..',
        '..',
        '..'
      );
      const impulseWorkletPath = nodePath.join(appRoot, 'impulseNoiseWorklet.js');
      if (!nodeFs.existsSync(impulseWorkletPath)) {
        throw new Error('The impulse noise worklet asset is missing.');
      }
      await context.audioWorklet.addModule(pathToFileURL(impulseWorkletPath).href);
      impulseSuppressor = new AudioWorkletNode(
        context,
        'soundlo-impulse-noise-suppressor',
        {
          channelCount: 1,
          channelCountMode: 'explicit',
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1]
        }
      );
      source.connect(impulseSuppressor);
      impulseSuppressor.connect(noiseReducer);
      microphoneImpulseSuppressor = impulseSuppressor;
    } catch (error) {
      microphoneClickSuppressionUnavailable = true;
      console.warn('Impulse noise suppression could not start:', error);
      if (impulseSuppressor) impulseSuppressor.disconnect();
      source.connect(noiseReducer);
    }
    speechGain = context.createGain();
    speechGain.gain.value = 0.25;
    noiseGate = new NoiseGateWorkletNode(context, {
      openThreshold: -56,
      closeThreshold: -64,
      holdMs: 260,
      maxChannels: 1
    });
    destination = context.createMediaStreamDestination();
    noiseReducer.connect(speechGain);
    speechGain.connect(noiseGate);
    noiseGate.connect(destination);

    try {
      const rnnoiseWasmPath = resolveNoiseReducerAsset('simple-rnnoise-wasm/rnnoise.wasm');
      const rnnoiseWorkletPath = resolveNoiseReducerAsset('simple-rnnoise-wasm/rnnoise.worklet.js');
      const rnnoiseModulePath = nodePath.join(nodePath.dirname(rnnoiseWasmPath), 'rnnoise.mjs');
      const rnnoiseWasmFile = nodeFs.readFileSync(rnnoiseWasmPath);
      const rnnoiseWasmBinary = rnnoiseWasmFile.buffer.slice(
        rnnoiseWasmFile.byteOffset,
        rnnoiseWasmFile.byteOffset + rnnoiseWasmFile.byteLength
      );
      const rnnoiseApi = await import(pathToFileURL(rnnoiseModulePath).href);
      const rnnoiseAssets = [
        pathToFileURL(rnnoiseWorkletPath).href,
        WebAssembly.compile(rnnoiseWasmBinary)
      ];
      await rnnoiseApi.RNNoiseNode.register(context, rnnoiseAssets);
      vadNode = new rnnoiseApi.RNNoiseNode(context);
      vadSink = context.createGain();
      vadSink.gain.value = 0;
      vadNode.onstatus = event => {
        if (microphoneVadNode !== vadNode) return;
        handleMicrophoneVad(Number(event.vadProb));
      };
      noiseReducer.connect(vadNode);
      vadNode.connect(vadSink);
      vadSink.connect(context.destination);
      microphoneVadNode = vadNode;
      microphoneSpeechGain = speechGain;
      microphoneVadSink = vadSink;
      microphoneVadSpeakingFrames = 0;
      microphoneVadQuietFrames = 0;
      microphoneVadUpdateTimer = window.setInterval(() => {
        if (microphoneVadNode === vadNode && context.state === 'running') vadNode.update();
      }, 20);
    } catch (error) {
      console.error('RNNoise voice activity detection could not start:', error);
      microphoneVadUnavailable = true;
      if (vadNode) {
        vadNode.update(false);
        vadNode.disconnect();
        vadNode = null;
      }
      if (vadSink) {
        vadSink.disconnect();
        vadSink = null;
      }
      speechGain.gain.value = 1;
      const status = document.getElementById('roomStatus');
      if (status) {
        status.textContent =
          'Voice activity detection is unavailable; microphone noise reduction is still active.';
      }
    }

    const stopVad = error => {
      microphoneVadUnavailable = true;
      if (microphoneVadUpdateTimer) window.clearInterval(microphoneVadUpdateTimer);
      microphoneVadUpdateTimer = null;
      microphoneVadNode = null;
      microphoneVadSpeakingFrames = 0;
      microphoneVadQuietFrames = 0;
      if (vadNode) {
        vadNode.update(false);
        vadNode.disconnect();
      }
      if (vadSink) vadSink.disconnect();
      microphoneSpeechGain = null;
      microphoneVadSink = null;
      updateLocalSpeaking(false);
      if (error) {
        console.error('RNNoise voice activity detection stopped:', error);
        speechGain.gain.setTargetAtTime(1, context.currentTime, 0.02);
        const status = document.getElementById('roomStatus');
        if (status) {
          status.textContent =
            'Voice activity detection stopped; microphone noise reduction is still active.';
        }
      }
    };

    let impulseSuppressorBypassed = false;
    const bypassImpulseSuppressor = error => {
      if (impulseSuppressorBypassed || context.state === 'closed') return;
      impulseSuppressorBypassed = true;
      microphoneClickSuppressionUnavailable = true;
      console.error('Impulse noise suppression stopped:', error);
      try {
        source.disconnect();
        if (impulseSuppressor) impulseSuppressor.disconnect();
        source.connect(noiseReducer);
        const status = document.getElementById('roomStatus');
        if (status) {
          status.textContent =
            'Impulse noise suppression stopped; speech noise reduction remains active.';
        }
      } catch (bypassError) {
        console.error('Could not bypass impulse noise suppression:', bypassError);
      }
    };

    const bypassNoiseReduction = () => {
      if (context.state === 'closed') return;
      console.error('Speech noise reduction failed while processing microphone audio.');
      try {
        stopVad();
        source.disconnect();
        if (impulseSuppressor) impulseSuppressor.disconnect();
        noiseReducer.disconnect();
        speechGain.disconnect();
        noiseGate.disconnect();
        source.connect(destination);
        const status = document.getElementById('roomStatus');
        if (status) {
          status.textContent =
            'Speech noise reduction stopped; microphone is using built-in filtering.';
        }
      } catch (error) {
        console.error('Could not restore the microphone audio after noise reduction failed:', error);
      }
    };
    noiseReducer.addEventListener('processorerror', bypassNoiseReduction);
    noiseGate.addEventListener('processorerror', bypassNoiseReduction);
    if (impulseSuppressor) {
      impulseSuppressor.addEventListener('processorerror', bypassImpulseSuppressor);
    }
    if (vadNode) vadNode.addEventListener('processorerror', () => stopVad(new Error('AudioWorklet processor error')));
    await context.resume();
    if (context.state !== 'running') throw new Error('The speech noise reducer did not start.');

    microphoneProcessingContext = context;
    microphoneProcessingSource = source;
    microphoneNoiseReducer = noiseReducer;
    microphoneNoiseGate = noiseGate;
    microphoneSpeechGain = speechGain;
    return destination.stream;
  } catch (error) {
    if (source) source.disconnect();
    if (impulseSuppressor) impulseSuppressor.disconnect();
    if (noiseReducer) {
      noiseReducer.destroy();
      noiseReducer.disconnect();
    }
    if (vadNode) {
      vadNode.update(false);
      vadNode.disconnect();
    }
    if (vadSink) vadSink.disconnect();
    if (speechGain) speechGain.disconnect();
    if (noiseGate) noiseGate.disconnect();
    if (destination) destination.stream.getTracks().forEach(track => track.stop());
    if (microphoneVadNode === vadNode) {
      if (microphoneVadUpdateTimer) window.clearInterval(microphoneVadUpdateTimer);
      microphoneVadUpdateTimer = null;
      microphoneVadNode = null;
      microphoneSpeechGain = null;
      microphoneVadSink = null;
    }
    if (microphoneImpulseSuppressor === impulseSuppressor) {
      microphoneImpulseSuppressor = null;
    }
    if (context.state !== 'closed') {
      await context.close().catch(closeError =>
        console.warn('Could not close the failed speech noise reducer:', closeError.message)
      );
    }
    throw error;
  }
}

function closeMicrophoneNoiseReducer() {
  if (microphoneVadUpdateTimer) window.clearInterval(microphoneVadUpdateTimer);
  microphoneVadUpdateTimer = null;
  if (microphoneVadNode) {
    microphoneVadNode.update(false);
    microphoneVadNode.disconnect();
  }
  if (microphoneVadSink) microphoneVadSink.disconnect();
  if (microphoneProcessingSource) microphoneProcessingSource.disconnect();
  if (microphoneImpulseSuppressor) microphoneImpulseSuppressor.disconnect();
  if (microphoneNoiseReducer) {
    microphoneNoiseReducer.destroy();
    microphoneNoiseReducer.disconnect();
  }
  if (microphoneSpeechGain) microphoneSpeechGain.disconnect();
  if (microphoneNoiseGate) microphoneNoiseGate.disconnect();
  if (microphoneProcessingContext && microphoneProcessingContext.state !== 'closed') {
    microphoneProcessingContext.close().catch(error =>
      console.warn('Could not close the speech noise reducer:', error.message)
    );
  }
  microphoneProcessingContext = null;
  microphoneProcessingSource = null;
  microphoneImpulseSuppressor = null;
  microphoneNoiseReducer = null;
  microphoneNoiseGate = null;
  microphoneSpeechGain = null;
  microphoneVadNode = null;
  microphoneVadSink = null;
}

async function joinRoomSocket(roomId, roomOptions = {}) {
  let enhancedNoiseSuppression = false;
  microphoneVadUnavailable = false;
  microphoneClickSuppressionUnavailable = false;
  if (!activeRoomState || activeRoomState.roomId !== roomId) {
    showRoomDashboard({
      roomId,
      hasPassword: Boolean(roomOptions.hasPassword),
      isPublic: Boolean(roomOptions.isPublic),
      startedAt: roomOptions.startedAt,
      ownerName: roomOptions.ownerName || 'Friend',
      isOwner: Boolean(roomOptions.isOwner)
    });
  }
  if (activeChatFriend) closeChat();
  try {
    const audioConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
      channelCount: { ideal: 1 }
    };
    const standardAudioOptions = {
      audio: {
        ...audioConstraints,
        echoCancellation: true
      },
      video: false
    };
    const supportsVoiceIsolation = navigator.mediaDevices.getSupportedConstraints().voiceIsolation;
    try {
      microphoneInputStream = await navigator.mediaDevices.getUserMedia({
        audio: supportsVoiceIsolation
          ? { ...audioConstraints, voiceIsolation: true }
          : audioConstraints,
        video: false
      });
    } catch (error) {
      console.warn('Enhanced audio constraints could not be applied; retrying with standard echo cancellation:', error.message);
      microphoneInputStream = await navigator.mediaDevices.getUserMedia(standardAudioOptions);
    }
    localStream = microphoneInputStream;
    try {
      localStream = await createNoiseSuppressedStream(microphoneInputStream);
      enhancedNoiseSuppression = true;
    } catch (error) {
      console.error('Local speech noise reduction could not be started:', error);
      microphoneVadUnavailable = true;
      microphoneClickSuppressionUnavailable = true;
    }
    resetParticipants();
    updateMuteUi(true);
    updateShareUi(false);
    document.getElementById('callUI').classList.remove('hidden');
    document.getElementById('callUI').classList.remove('is-collapsed');
    document.getElementById('rejoinRoomButton').classList.add('hidden');
    document.getElementById('leaveRoomButton').classList.add('hidden');
    document.getElementById('roomStatus').textContent = 'Microphone ready. Connecting to voice...';
    const joinResult = await new Promise(resolve => {
      let completed = false;
      const finish = result => {
        if (completed) return;
        completed = true;
        window.clearTimeout(timeout);
        resolve(result || { ok: false, error: 'The room did not confirm the join.' });
      };
      const timeout = window.setTimeout(() => {
        finish({ ok: false, error: 'The room did not respond. Please try again.' });
      }, 15000);
      socket.emit('join-room', roomId, roomOptions.inviteToken || null, finish);
    });
    if (!joinResult.ok) {
      leaveRoom(true);
      document.getElementById('roomStatus').textContent =
        joinResult.error || 'Could not join the room.';
      document.getElementById('rejoinRoomButton').classList.remove('hidden');
      return false;
    }
    document.getElementById('roomStatus').textContent = enhancedNoiseSuppression
      ? microphoneVadUnavailable
        ? 'Connected with background noise reduction; voice activity detection is unavailable.'
        : 'Connected to voice with speech-focused background noise reduction.'
      : 'Connected with built-in microphone filtering; speech noise reduction and voice activity detection could not start.';
    if (microphoneClickSuppressionUnavailable) {
      document.getElementById('roomStatus').textContent +=
        ' Impulse-click suppression is unavailable.';
    }
    if (activeRoomState) {
      activeRoomState.startedAt = joinResult.startedAt || activeRoomState.startedAt;
      activeRoomState.ownerName = joinResult.ownerName || activeRoomState.ownerName;
      activeRoomState.isPublic = joinResult.isPublic;
      activeRoomState.hasPassword = joinResult.hasPassword;
      document.getElementById('roomOwnerName').textContent = activeRoomState.ownerName;
      document.getElementById('roomAccessStatus').textContent = activeRoomState.hasPassword
        ? `${activeRoomState.isPublic ? 'Public · room code' : 'Private · friends & invites'} · password protected`
        : activeRoomState.isPublic ? 'Public · room code' : 'Private · friends & invites';
      setRoomActiveTimer(activeRoomState.startedAt);
    }
    return true;
  } catch (error) {
    console.error('Could not access the microphone for this room:', error);
    document.getElementById('rejoinRoomButton').classList.remove('hidden');
    document.getElementById('roomStatus').textContent = 'Room is ready, but microphone access is unavailable. Check your microphone permissions and try again.';
    return false;
  }
}

function leaveRoom(preserveRoom = false) {
  updateLocalSpeaking(false);
  if (socket) socket.emit('leave-room');
  setRoomJoinedControls(false);
  Object.keys(peers).forEach(closePeer);
  if (localStream) localStream.getTracks().forEach(t => t.stop());
  if (microphoneInputStream) microphoneInputStream.getTracks().forEach(t => t.stop());
  closeMicrophoneNoiseReducer();
  if (screenStream) screenStream.getTracks().forEach(t => t.stop());
  localStream = null;
  microphoneInputStream = null;
  localHostMuted = false;
  screenStream = null;
  exitFullscreenView();
  resetParticipants();
  clearRoomChat();
  roomInviteSent.clear();
  roomInviteButtons.clear();
  inviteButtonRoomId = null;
  document.getElementById('videos').innerHTML = '';
  document.getElementById('callUI').classList.add('hidden');
  updateMuteUi(true);
  updateShareUi(false);
  if (activeRoomState && !preserveRoom) {
    document.getElementById('roomChatStatus').textContent =
      activeRoomState.isOwner ? 'Rejoin voice to use room chat.' : 'You left the room.';
  }
  if (activeRoomState && document.getElementById('roomStateBadge').textContent !== 'CLOSED' && !preserveRoom) {
    if (!activeRoomState.isOwner) {
      if (roomDurationTimer) {
        window.clearInterval(roomDurationTimer);
        roomDurationTimer = null;
      }
      activeRoomState = null;
      document.getElementById('roomDashboard').classList.add('hidden');
      document.getElementById('roomEmptyState').classList.toggle('hidden', Boolean(activeChatFriend));
      document.getElementById('leaveRoomButton').classList.add('hidden');
      syncRoomButton();
      return;
    }
    document.getElementById('roomStatus').textContent = activeRoomState.isOwner
      ? 'You left voice. The room stays open until you end it.'
      : 'You left the room.';
    if (activeRoomState.isOwner) document.getElementById('rejoinRoomButton').classList.remove('hidden');
  }
}

// ---------- Participants ----------
// Keyed by socketId. The local user is stored under the key 'self'.
const participants = {};
let mySocketId = null;

function resetParticipants() {
  Object.keys(participants).forEach(key => delete participants[key]);
  mySocketId = null;
  renderParticipants();
}

function upsertParticipant(socketId, patch) {
  participants[socketId] = { ...(participants[socketId] || {}), socketId, ...patch };
  renderParticipants();
}

function removeParticipant(socketId) {
  delete participants[socketId];
  renderParticipants();
}

function handleMicrophoneVad(probability) {
  if (!Number.isFinite(probability)) return;
  if (probability >= 0.65) {
    microphoneVadSpeakingFrames += 1;
    microphoneVadQuietFrames = 0;
    if (microphoneVadSpeakingFrames >= 2) updateLocalSpeaking(true);
  } else if (probability <= 0.3) {
    microphoneVadQuietFrames += 1;
    microphoneVadSpeakingFrames = 0;
    if (microphoneVadQuietFrames >= 8) updateLocalSpeaking(false);
  } else {
    microphoneVadSpeakingFrames = 0;
    microphoneVadQuietFrames = 0;
  }
}

function updateLocalSpeaking(isSpeaking) {
  const outputTrack = localStream && localStream.getAudioTracks()[0];
  const inputTrack = microphoneInputStream && microphoneInputStream.getAudioTracks()[0];
  const micEnabled = Boolean(
    outputTrack && outputTrack.enabled && (!inputTrack || inputTrack.enabled) && !localHostMuted
  );
  const nextIsSpeaking = Boolean(isSpeaking && micEnabled);
  if (nextIsSpeaking === localIsSpeaking) return;
  localIsSpeaking = nextIsSpeaking;

  if (microphoneSpeechGain && microphoneProcessingContext &&
      microphoneProcessingContext.state === 'running') {
    microphoneSpeechGain.gain.setTargetAtTime(
      localIsSpeaking ? 1 : 0.25,
      microphoneProcessingContext.currentTime,
      localIsSpeaking ? 0.015 : 0.08
    );
  }
  setParticipantSpeaking('self', localIsSpeaking);
  reportLocalState();
}

function setParticipantSpeaking(participantId, isSpeaking) {
  const person = participants[participantId];
  if (!person) return;
  person.isSpeaking = Boolean(isSpeaking && person.micOn !== false);
  const row = participantRows.get(participantId);
  if (!row) return;
  row.classList.toggle('is-speaking', person.isSpeaking);
  const visibleName = person.displayName || person.username || 'Participant';
  row.querySelector('.participant-avatar').title = person.isSpeaking
    ? `${visibleName} is speaking`
    : visibleName;
}

function renderParticipants() {
  const list = document.getElementById('participantsList');
  if (!list) return;
  list.innerHTML = '';
  participantRows.clear();
  const iAmOwner = Boolean(activeRoomState && activeRoomState.isOwner);
  const entries = Object.values(participants).sort((a, b) => {
    if (a.socketId === 'self') return -1;
    if (b.socketId === 'self') return 1;
    return (a.username || '').localeCompare(b.username || '');
  });
  document.getElementById('roomParticipantsHeading').textContent =
    `People in room · ${entries.length} ${entries.length === 1 ? 'participant' : 'participants'}`;

  entries.forEach(person => {
    const username = String(person.username || '').trim();
    const displayName = String(person.displayName || '').trim();
    const visibleName = displayName || username || 'Participant';
    const row = document.createElement('div');
    row.className = 'participant-row';
    row.setAttribute('role', 'listitem');
    row.classList.toggle('is-speaking', Boolean(person.isSpeaking && person.micOn !== false));

    const avatar = document.createElement('span');
    avatar.className = 'participant-avatar avatar-wrap';
    avatar.title = person.isSpeaking ? `${visibleName} is speaking` : visibleName;
    const fallback = document.createElement('span');
    fallback.className = 'avatar-fallback';
    fallback.textContent = getInitials(visibleName);
    avatar.appendChild(fallback);
    if (person.avatar) {
      const image = document.createElement('img');
      image.className = 'avatar-image';
      image.alt = '';
      image.onerror = () => {
        image.remove();
        fallback.classList.remove('hidden');
      };
      image.src = person.avatar;
      fallback.classList.add('hidden');
      avatar.appendChild(image);
    }
    row.appendChild(avatar);

    const name = document.createElement('div');
    name.className = 'participant-name';
    const nameLine = document.createElement('strong');
    nameLine.textContent = person.socketId === 'self'
      ? `${visibleName} (You)`
      : visibleName;
    name.append(nameLine);
    if (username && displayName && username !== displayName) {
      const subLine = document.createElement('span');
      subLine.textContent = `@${username}`;
      name.append(subLine);
    }
    row.appendChild(name);

    if (person.isOwner) {
      const badge = document.createElement('span');
      badge.className = 'participant-badge';
      badge.textContent = 'Host';
      row.appendChild(badge);
    }

    const icons = document.createElement('div');
    icons.className = 'participant-icons';
    const micIcon = document.createElement('span');
    micIcon.className = person.micOn ? '' : 'is-muted';
    micIcon.title = person.micOn ? 'Mic on' : 'Mic muted';
    micIcon.innerHTML = person.micOn
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8"/><path d="m4 4 16 16"/></svg>';
    icons.appendChild(micIcon);
    if (person.sharingScreen) {
      const shareIcon = document.createElement('span');
      shareIcon.className = 'is-sharing';
      shareIcon.title = 'Sharing screen';
      shareIcon.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/></svg>';
      icons.appendChild(shareIcon);
    }
    row.appendChild(icons);
    const personId = String(person.userId === undefined ? '' : person.userId);
    if (person.socketId !== 'self' && personId && person.username &&
        !acceptedFriendIds.has(personId)) {
      const requestButton = document.createElement('button');
      requestButton.type = 'button';
      requestButton.className = 'participant-add-friend';
      const requestStatus = friendRequestStatuses.get(personId);
      requestButton.textContent = requestStatus || 'Add friend';
      requestButton.disabled = Boolean(requestStatus);
      requestButton.setAttribute('aria-label', `${requestStatus || 'Add'} ${visibleName} as a friend`);
      requestButton.onclick = event => {
        event.stopPropagation();
        requestRoomParticipantFriend(person, requestButton);
      };
      row.appendChild(requestButton);
    }
    participantRows.set(person.socketId, row);

    if (iAmOwner && person.socketId !== 'self') {
      const menuButton = document.createElement('button');
      menuButton.type = 'button';
      menuButton.className = 'participant-menu-trigger';
      menuButton.title = `Manage ${visibleName}`;
      menuButton.setAttribute('aria-label', `Manage ${visibleName}`);
      menuButton.setAttribute('aria-haspopup', 'menu');
      menuButton.setAttribute('aria-expanded', 'false');
      menuButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg>';
      menuButton.onclick = event => {
        event.stopPropagation();
        toggleParticipantMenu(row);
      };
      row.appendChild(menuButton);

      const menu = document.createElement('div');
      menu.className = 'participant-menu hidden';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-label', `Manage ${visibleName}`);
      const addMenuAction = (label, action, { disabled = false, danger = false } = {}) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute('role', 'menuitem');
        button.textContent = label;
        button.disabled = disabled;
        button.classList.toggle('is-danger', danger);
        button.onclick = event => {
          event.stopPropagation();
          closeParticipantMenus();
          action();
        };
        menu.appendChild(button);
      };

      if (person.hostMuted) {
        addMenuAction('Allow microphone', () => {
          socket.emit('owner-unmute-peer', { socketId: person.socketId });
        });
      } else if (person.micOn) {
        addMenuAction('Mute microphone', () => {
          socket.emit('owner-mute-peer', { socketId: person.socketId });
        });
      } else {
        addMenuAction('Muted by participant', () => {}, { disabled: true });
      }
      if (person.sharingScreen) {
        addMenuAction('Stop screen sharing', () => {
          socket.emit('owner-close-stream', { socketId: person.socketId });
        });
      }
      addMenuAction('Remove from room (can rejoin)', () => {
        if (!confirm(`Remove ${visibleName} from this room? They can join again.`)) return;
        socket.emit('owner-kick-peer', { socketId: person.socketId });
      }, { danger: true });
      addMenuAction('Block user (prevent rejoining)', () => {
        blockUser({ id: person.userId, username, displayName });
      }, { danger: true });
      row.appendChild(menu);
      row.tabIndex = 0;
      row.setAttribute('aria-haspopup', 'menu');
      row.setAttribute('aria-expanded', 'false');
      row.onclick = event => {
        if (!event.target.closest('button')) toggleParticipantMenu(row);
      };
      row.onkeydown = event => {
        if (event.key === 'Escape') {
          closeParticipantMenus();
          row.focus();
        } else if (event.target === row && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          toggleParticipantMenu(row);
        }
      };
    }

    list.appendChild(row);
  });
}

function closeParticipantMenus() {
  document.querySelectorAll('.participant-menu').forEach(menu => menu.classList.add('hidden'));
  document.querySelectorAll('.participant-menu-trigger').forEach(button => button.setAttribute('aria-expanded', 'false'));
  document.querySelectorAll('.participant-row[aria-haspopup="menu"]').forEach(row => row.setAttribute('aria-expanded', 'false'));
}

function toggleParticipantMenu(row) {
  const menu = row.querySelector('.participant-menu');
  if (!menu) return;
  const open = menu.classList.contains('hidden');
  closeParticipantMenus();
  if (open) {
    menu.classList.remove('hidden');
    row.setAttribute('aria-expanded', 'true');
    row.querySelector('.participant-menu-trigger').setAttribute('aria-expanded', 'true');
  }
}

document.addEventListener('click', event => {
  if (!event.target.closest('.participant-row')) closeParticipantMenus();
});

// ---------- WebRTC mesh signaling ----------
function setupSocketHandlers() {
  socket.on('friend-blocked', ({ userId }) => {
    if (activeChatFriend && String(activeChatFriend.id) === String(userId)) {
      closeChat();
      setInlineFeedback('friendMsg', 'Chat closed because this user is blocked.', 'info');
    }
    if (viewingFriendId && String(viewingFriendId) === String(userId)) closeFriendProfile();
    refreshFriends().catch(error => console.error('Could not refresh friends after block:', error));
  });

  socket.on('friend-relationship-updated', () => {
    refreshFriends().catch(error => console.error('Could not refresh friends after relationship update:', error));
  });

  socket.on('disconnect', () => {
    mySocketId = null;
    setRoomJoinedControls(false);
    if (activeRoomState && !activeRoomState.isClosed) {
      document.getElementById('roomStatus').textContent =
        'Room connection lost. Reconnect before using room chat or invites.';
      document.getElementById('rejoinRoomButton').classList.remove('hidden');
    }
  });

  socket.on('room-invite-sent', payload => {
    if (!payload || payload.friendId === undefined) return;
    const friendId = String(payload.friendId);
    const expiresAt = Number(payload.expiresAt);
    roomInviteSent.set(friendId, expiresAt);
    const button = roomInviteButtons.get(friendId);
    if (button) {
      button.textContent = 'Invited';
      button.disabled = true;
    }
    if (payload.message && activeChatFriend &&
        String(activeChatFriend.id) === friendId &&
        !chatMessages.some(existing => String(existing.id) === String(payload.message.id))) {
      chatMessages.push(payload.message);
      renderChatMessages();
    }
    const friendName = payload.friendName || 'Friend';
    setInlineFeedback('roomInviteStatus', payload.offline
      ? `Room invite sent to ${friendName}. They will see it in this chat when they return.`
      : `Room invite sent to ${friendName}.`, 'success');
    window.setTimeout(() => {
      if (roomInviteSent.get(friendId) !== expiresAt) return;
      roomInviteSent.delete(friendId);
      if (!document.getElementById('roomInviteOverlay').classList.contains('hidden')) {
        renderRoomInviteFriends();
      }
    }, Math.max(0, expiresAt - Date.now()));
  });

  socket.on('room-invite-error', payload => {
    const friendId = payload && payload.friendId;
    const button = friendId === undefined ? null : roomInviteButtons.get(String(friendId));
    if (button) {
      button.textContent = 'Invite';
      button.disabled = false;
    }
    setInlineFeedback('roomInviteStatus', payload && payload.error || 'Could not send room invite.', 'error');
  });

  socket.on('room-invite-accepted', payload => {
    if (payload && payload.userId !== undefined) markRoomInviteAccepted(payload.userId);
  });

  socket.on('direct-message', message => {
    if (message.senderId !== undefined) {
      recordFriendMessageActivity(message.senderId, message);
    }
    if (activeChatFriend && String(message.senderId) === String(activeChatFriend.id)) {
      if (chatMessages.some(existing => String(existing.id) === String(message.id))) return;
      chatMessages.push({ ...message, isMine: false });
      renderChatMessages();
      markConversationRead(activeChatFriend.id).catch(error => {
        setChatStatus(error.message || 'Could not update unread messages.', true);
      });
      return;
    }
    refreshFriends().catch(error => console.error('Could not refresh unread messages:', error));
  });

  socket.on('room-closed', ({ roomId, reason, summary } = {}) => {
    if (!activeRoomState || (roomId && roomId !== activeRoomState.roomId)) return;
    leaveRoom(true);
    setRoomClosed(reason === 'empty-timeout'
      ? 'The room ended after being empty for 10 minutes.'
      : 'The room host ended this room.', summary);
  });

  socket.on('blocked-room', () => {
    leaveRoom(true);
    setRoomClosed('You were removed from this room because the block settings changed.');
  });

  socket.on('room-error', ({ error }) => {
    leaveRoom(true);
    document.getElementById('roomStatus').textContent = error || 'Could not join this room.';
    document.getElementById('rejoinRoomButton').classList.add('hidden');
  });

  socket.on('existing-peers', (peerList) => {
    mySocketId = socket.id;
    document.getElementById('roomChatStatus').textContent = '';
    upsertParticipant('self', {
      username: myUsername,
      displayName: profile ? (profile.displayName || profile.username) : myUsername,
      avatar: profile && profile.avatar,
      isOwner: Boolean(activeRoomState && activeRoomState.isOwner),
      micOn: true,
      hostMuted: localHostMuted,
      sharingScreen: false,
      isSpeaking: localIsSpeaking
    });
    peerList.forEach(peer => {
      upsertParticipant(peer.socketId, peer);
      createPeer(peer.socketId, true);
    });
  });

  socket.on('room-role', ({ roomId, isOwner }) => {
    if (!activeRoomState || activeRoomState.roomId !== roomId) return;
    activeRoomState.isOwner = Boolean(isOwner);
    setRoomJoinedControls(true);
    document.getElementById('leaveRoomButton').classList.toggle(
      'hidden',
      activeRoomState.isOwner || Boolean(localStream)
    );
    upsertParticipant('self', { isOwner: activeRoomState.isOwner });
    syncRoomButton();
    reportLocalState();
    refreshFriends().catch(error => console.error('Could not refresh friends after joining a room:', error));
  });

  socket.on('peer-joined', (peer) => {
    upsertParticipant(peer.socketId, peer);
    markRoomInviteAccepted(peer.userId);
    createPeer(peer.socketId, false);
  });

  socket.on('room-chat-message', addRoomChatMessage);
  socket.on('room-chat-error', payload => {
    document.getElementById('roomChatStatus').textContent =
      payload && payload.error || 'Could not send room message.';
  });

  socket.on('peer-state', ({ socketId, micOn, sharingScreen, hostMuted, isSpeaking }) => {
    const participantId = socketId === socket.id ? 'self' : socketId;
    if (!participants[participantId]) return;
    const state = { micOn, sharingScreen };
    if (typeof hostMuted === 'boolean') state.hostMuted = hostMuted;
    if (typeof isSpeaking === 'boolean') state.isSpeaking = isSpeaking;
    if (micOn === false || hostMuted === true) state.isSpeaking = false;
    if (participantId === 'self' && typeof hostMuted === 'boolean') {
      localHostMuted = hostMuted;
      updateMuteUi(micOn);
    }
    upsertParticipant(participantId, state);
    if (participantId === 'self' && state.isSpeaking === false) updateLocalSpeaking(false);
    if (participantId !== 'self') {
      if (sharingScreen === false) removeRemoteShareVideo(socketId);
      else if (sharingScreen === true) renderRemoteVideo(socketId);
    }
  });

  socket.on('force-mute', () => {
    localHostMuted = true;
    setLocalMicrophoneEnabled(false);
    updateLocalSpeaking(false);
    updateMuteUi(false);
    reportLocalState();
    document.getElementById('roomStatus').textContent = 'The host muted your microphone.';
  });

  socket.on('force-unmute', () => {
    localHostMuted = false;
    setLocalMicrophoneEnabled(true);
    updateMuteUi(true);
    reportLocalState();
    document.getElementById('roomStatus').textContent = 'The host allowed your microphone to be unmuted.';
  });

  socket.on('force-stop-share', () => {
    stopScreenShare();
    document.getElementById('roomStatus').textContent = 'The host closed your shared screen.';
  });

  socket.on('kicked', () => {
    leaveRoom(true);
    setRoomClosed('The host removed you from this room.');
  });

  socket.on('signal', async ({ from, data }) => {
    const pc = peers[from] || createPeer(from, false);
    if (data.type === 'offer') {
      await pc.setRemoteDescription(data);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      socket.emit('signal', { to: from, data: pc.localDescription });
    } else if (data.type === 'answer') {
      await pc.setRemoteDescription(data);
    } else if (data.candidate) {
      try { await pc.addIceCandidate(data); } catch (e) { console.warn(e); }
    }
  });

  socket.on('peer-left', ({ socketId }) => closePeer(socketId));
}

function reportLocalState() {
  if (!socket) return;
  const outputTrack = localStream && localStream.getAudioTracks()[0];
  const inputTrack = microphoneInputStream && microphoneInputStream.getAudioTracks()[0];
  const micOn = Boolean(outputTrack && outputTrack.enabled && (!inputTrack || inputTrack.enabled));
  const sharingScreen = Boolean(screenStream);
  if (!micOn && localIsSpeaking) {
    localIsSpeaking = false;
    setParticipantSpeaking('self', false);
  }
  const isSpeaking = Boolean(localIsSpeaking && micOn);
  socket.emit('state-update', { micOn, sharingScreen, isSpeaking });
  if (participants.self) {
    upsertParticipant('self', { micOn, sharingScreen, hostMuted: localHostMuted, isSpeaking });
  }
}

function createPeer(socketId, isInitiator) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  peers[socketId] = pc;

  if (localStream) {
    localStream.getTracks().forEach(track => {
      const sender = pc.addTrack(track, localStream);
      if (track.kind === 'audio') {
        const parameters = sender.getParameters();
        if (parameters.encodings && parameters.encodings.length) {
          parameters.encodings[0].maxBitrate = 64000;
          sender.setParameters(parameters).catch(error =>
            console.warn('Could not increase outgoing voice quality:', error.message)
          );
        }
      }
    });
  }
  pc.screenVideoSender = pc.addTransceiver('video', { direction: 'sendrecv' }).sender;
  pc.screenAudioSender = pc.addTransceiver('audio', { direction: 'sendrecv' }).sender;
  if (screenStream) {
    pc.screenVideoSender.replaceTrack(screenStream.getVideoTracks()[0] || null)
      .catch(error => reportScreenShareError('Could not send your shared screen to a new participant.', error));
    pc.screenAudioSender.replaceTrack(screenStream.getAudioTracks()[0] || null)
      .catch(error => reportScreenShareError('Could not send shared audio to a new participant.', error));
  }

  pc.onicecandidate = (e) => {
    if (e.candidate) socket.emit('signal', { to: socketId, data: e.candidate });
  };

  pc.ontrack = (e) => {
    addRemoteMedia(socketId, e.track);
  };

  if (isInitiator) {
    pc.onnegotiationneeded = async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        socket.emit('signal', { to: socketId, data: pc.localDescription });
      } catch (error) {
        console.error('Could not establish the peer connection:', error);
      }
    };
  }

  return pc;
}

function closePeer(socketId) {
  const peer = participants[socketId];
  if (peer && peer.userId !== undefined) {
    const friendId = String(peer.userId);
    roomInviteSent.delete(friendId);
    const inviteButton = roomInviteButtons.get(friendId);
    if (inviteButton && inviteButton.isConnected) {
      inviteButton.textContent = 'Invite';
      inviteButton.disabled = false;
      inviteButton.title = 'Invite this friend to the room';
    }
  }
  if (peers[socketId]) {
    peers[socketId].close();
    delete peers[socketId];
  }
  removeVideoTile(socketId);
  if (remoteAudioElements[socketId]) {
    remoteAudioElements[socketId].srcObject = null;
    remoteAudioElements[socketId].remove();
    delete remoteAudioElements[socketId];
  }
  delete remoteStreams[socketId];
  removeParticipant(socketId);
  if (fullscreenTarget === socketId) exitFullscreenView();
}

function removeVideoTile(socketId) {
  const tile = document.getElementById('tile-' + socketId);
  if (tile) tile.remove();
}

function getOrCreateVideoTile(socketId, label) {
  let tile = document.getElementById('tile-' + socketId);
  if (!tile) {
    tile = document.createElement('div');
    tile.id = 'tile-' + socketId;
    tile.className = 'video-tile';

    const video = document.createElement('video');
    video.id = 'media-' + socketId;
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true;
    tile.appendChild(video);

    const labelEl = document.createElement('span');
    labelEl.className = 'video-tile-label';
    tile.appendChild(labelEl);

    const maximizeButton = document.createElement('button');
    maximizeButton.type = 'button';
    maximizeButton.className = 'video-maximize-button';
    maximizeButton.title = 'Maximize';
    maximizeButton.setAttribute('aria-label', 'Maximize this view');
    maximizeButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3M8 21H5a2 2 0 0 1-2-2v-3m18 0v3a2 2 0 0 1-2 2h-3"/></svg>';
    maximizeButton.onclick = () => enterFullscreenView(socketId);
    tile.appendChild(maximizeButton);

    if (socketId !== 'self') {
      const volume = document.createElement('input');
      volume.type = 'range';
      volume.className = 'video-volume';
      volume.min = '0';
      volume.max = '1';
      volume.step = '0.05';
      volume.value = String(remoteAudioElements[socketId] ? remoteAudioElements[socketId].volume : 1);
      volume.setAttribute('aria-label', `Volume for ${label}`);
      volume.title = 'Adjust participant audio volume';
      volume.oninput = () => setParticipantVolume(socketId, Number(volume.value));
      tile.appendChild(volume);
    }

    document.getElementById('videos').appendChild(tile);
  }
  tile.querySelector('.video-tile-label').textContent = label;
  return tile;
}

function addRemoteMedia(socketId, track) {
  const incomingTracks = [track];
  if (!remoteStreams[socketId]) remoteStreams[socketId] = new MediaStream();
  const remoteStream = remoteStreams[socketId];
  incomingTracks.forEach(track => {
    if (!remoteStream.getTracks().some(existing => existing.id === track.id)) {
      remoteStream.addTrack(track);
    }
  });

  if (!remoteAudioElements[socketId]) {
    const audio = document.createElement('audio');
    audio.autoplay = true;
    audio.dataset.peerId = socketId;
    document.body.appendChild(audio);
    remoteAudioElements[socketId] = audio;
  }
  const audio = remoteAudioElements[socketId];
  audio.srcObject = remoteStream;
  audio.play().catch(error => console.warn('Could not play participant audio:', error.message));
  incomingTracks.forEach(track => {
    if (track.kind === 'video') {
      track.onunmute = () => {
        if (!remoteStream.getTracks().some(existing => existing.id === track.id)) {
          remoteStream.addTrack(track);
        }
        renderRemoteVideo(socketId);
      };
      track.onmute = () => {
        if (!remoteStream.getVideoTracks().some(video => video.readyState === 'live' && !video.muted)) {
          removeVideoTile(socketId);
          if (fullscreenTarget === socketId) exitFullscreenView();
        }
      };
      track.onended = () => removeRemoteShareVideo(socketId);
    }
  });
  renderRemoteVideo(socketId);
}

function renderRemoteVideo(socketId) {
  const remoteStream = remoteStreams[socketId];
  const person = participants[socketId];
  const videoTrack = remoteStream && remoteStream.getVideoTracks()
    .find(track => track.readyState === 'live' && !track.muted);
  if (!videoTrack) return;
  const tile = getOrCreateVideoTile(
    socketId,
    person ? person.displayName || person.username || 'Participant' : 'Participant'
  );
  const video = tile.querySelector('video');
  const screenVideoStream = new MediaStream([videoTrack]);
  video.muted = true;
  video.srcObject = screenVideoStream;
  video.play().catch(error => reportScreenShareError('Could not play the shared screen.', error));
  if (fullscreenTarget === socketId) {
    document.getElementById('fullscreenVideo').srcObject = screenVideoStream;
  }
}

function removeRemoteShareVideo(socketId) {
  const stream = remoteStreams[socketId];
  if (stream) {
    stream.getVideoTracks().forEach(track => stream.removeTrack(track));
  }
  removeVideoTile(socketId);
  if (fullscreenTarget === socketId) exitFullscreenView();
}

// ---------- Mute / Screen share ----------
function updateMuteUi(micOn) {
  [document.getElementById('muteBtn'), document.getElementById('fullscreenMuteBtn')].forEach(button => {
    if (!button) return;
    button.querySelector('span').textContent = micOn ? 'Mute' : 'Unmute';
    button.setAttribute('aria-label', micOn ? 'Mute' : 'Unmute');
    button.title = micOn ? 'Mute' : 'Unmute';
    button.classList.toggle('is-active', !micOn);
    button.disabled = localHostMuted;
  });
}

function setLocalMicrophoneEnabled(enabled) {
  [localStream, microphoneInputStream].forEach(stream => {
    if (stream) stream.getAudioTracks().forEach(track => {
      track.enabled = enabled;
    });
  });
  if (!enabled) updateLocalSpeaking(false);
}

function toggleMute() {
  if (!localStream || localHostMuted) return;
  const track = localStream.getAudioTracks()[0];
  if (!track) return;
  setLocalMicrophoneEnabled(!track.enabled);
  updateMuteUi(!track.enabled);
  reportLocalState();
}

function updateShareUi(sharing) {
  const button = document.getElementById('shareBtn');
  if (!button) return;
  button.classList.toggle('btn-secondary', sharing);
  button.classList.toggle('btn-info', !sharing);
  button.querySelector('span').textContent = sharing ? 'Stop share' : 'Share';
  button.setAttribute('aria-label', sharing ? 'Stop screen sharing' : 'Share screen');
  button.title = sharing ? 'Stop screen sharing' : 'Share screen';
  document.getElementById('fullscreenStopShareButton').classList.toggle('hidden', !sharing || fullscreenTarget !== 'self');
}

function reportScreenShareError(message, error) {
  console.error(message, error);
  const status = document.getElementById('roomStatus');
  if (status) status.textContent = message;
}

// A single toggle button (mirroring the mute button) turns screen sharing on and off.
async function toggleScreenShare() {
  if (screenStream) {
    stopScreenShare();
    return;
  }
  try {
    screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  } catch (error) {
    console.warn('Could not start screen sharing:', error.message);
    document.getElementById('roomStatus').textContent = error.name === 'NotAllowedError'
      ? 'Screen sharing was cancelled or permission was denied.'
      : `Could not start screen sharing: ${error.message || 'Check screen-capture permissions and try again.'}`;
    return;
  }
  const screenTrack = screenStream.getVideoTracks()[0];
  if (!screenTrack) {
    screenStream.getTracks().forEach(track => track.stop());
    screenStream = null;
    document.getElementById('roomStatus').textContent = 'Screen sharing did not provide a video track.';
    return;
  }

  Object.values(peers).forEach(pc => {
    pc.screenVideoSender.replaceTrack(screenTrack)
      .catch(error => reportScreenShareError('Screen sharing started, but the video could not be sent to a participant.', error));
    pc.screenAudioSender.replaceTrack(screenStream.getAudioTracks()[0] || null)
      .catch(error => reportScreenShareError('Screen video is active, but its audio could not be sent.', error));
  });

  const tile = getOrCreateVideoTile('self', `${myUsername} (your screen)`);
  tile.querySelector('video').srcObject = screenStream;
  if (fullscreenTarget === 'self') document.getElementById('fullscreenVideo').srcObject = screenStream;

  screenTrack.onended = () => stopScreenShare();
  updateShareUi(true);
  reportLocalState();
}

function stopScreenShare() {
  if (!screenStream) return;
  screenStream.getTracks().forEach(t => t.stop());
  Object.values(peers).forEach(pc => {
    pc.screenVideoSender.replaceTrack(null)
      .catch(error => console.warn('Could not stop sending screen video:', error.message));
    pc.screenAudioSender.replaceTrack(null)
      .catch(error => console.warn('Could not stop sending screen audio:', error.message));
  });
  screenStream = null;
  removeVideoTile('self');
  if (fullscreenTarget === 'self') exitFullscreenView();
  updateShareUi(false);
  reportLocalState();
}

// ---------- Maximize / fullscreen view ----------
let fullscreenTarget = null;

function enterFullscreenView(socketId) {
  const tile = document.getElementById('tile-' + socketId);
  if (!tile) return;
  fullscreenTarget = socketId;
  const sourceVideo = tile.querySelector('video');
  const fsVideo = document.getElementById('fullscreenVideo');
  fsVideo.srcObject = sourceVideo.srcObject;
  fsVideo.muted = true;
  document.getElementById('fullscreenLabel').textContent = tile.querySelector('.video-tile-label').textContent;
  document.getElementById('fullscreenStopShareButton').classList.toggle('hidden', !(socketId === 'self' && screenStream));
  const volumeControl = document.getElementById('fullscreenVolumeControl');
  const remoteAudio = remoteAudioElements[socketId];
  volumeControl.classList.toggle('hidden', !remoteAudio);
  if (remoteAudio) document.getElementById('fullscreenVolume').value = String(remoteAudio.volume);
  document.getElementById('fullscreenViewer').classList.remove('hidden');
}

function exitFullscreenView() {
  fullscreenTarget = null;
  document.getElementById('fullscreenViewer').classList.add('hidden');
  document.getElementById('fullscreenVideo').srcObject = null;
}

function setParticipantVolume(socketId, volume) {
  const audio = remoteAudioElements[socketId];
  const clampedVolume = Math.max(0, Math.min(1, volume));
  if (audio) audio.volume = clampedVolume;
  const tile = document.getElementById('tile-' + socketId);
  const tileVolume = tile && tile.querySelector('.video-volume');
  if (tileVolume) tileVolume.value = String(clampedVolume);
  if (fullscreenTarget === socketId) {
    document.getElementById('fullscreenVolume').value = String(clampedVolume);
  }
}

function adjustFullscreenVolume(volume) {
  if (fullscreenTarget !== null) {
    setParticipantVolume(fullscreenTarget, Number(volume));
  }
}