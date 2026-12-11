/**
 * Accounts in the browser: the Sign in / Create account dialog, the navbar's
 * guest vs. member controls, and switching the Life List between tiers.
 *
 *   startup      GET /api/auth/me decides guest or member (the session is an
 *                HttpOnly cookie, so page scripts cannot read it themselves)
 *   sign in /    POST /api/auth/login or /register, then this browser's guest
 *   register     Life List is merged into the account and a toast says how
 *                many species were added
 *   sign out     POST /api/auth/logout; the guest list starts empty again
 *
 * Other open tabs of the app are told about sign-in/out (BroadcastChannel)
 * and refresh their own state.
 */

import { getSession, registerAccount, signIn, signOut } from './api.js';
import * as lifeList from './lifelist.js';
import { showToast, formatNumber } from './ui.js';

// Same rules as the server (routes/auth.js).
const USERNAME_PATTERN = /^[A-Za-z0-9_]+$/;
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_BYTES = 72;

const MODES = {
  signin: {
    title: 'Sign in',
    submit: 'Sign in',
    busy: 'Signing in…',
    passwordAutocomplete: 'current-password',
    switchText: 'New here?',
    switchLink: 'Create an account',
  },
  register: {
    title: 'Create account',
    submit: 'Create account',
    busy: 'Creating account…',
    passwordAutocomplete: 'new-password',
    switchText: 'Already have an account?',
    switchLink: 'Sign in',
  },
};

const state = {
  username: null, // signed-in username, or null for guests
  mode: 'signin',
  submitting: false,
  attempted: false, // after the first submit, fields are re-validated as the user types
};

const channel = 'BroadcastChannel' in window ? new BroadcastChannel('wildlife-field-guide-auth') : null;
let els = {};
let modal = null;

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/** Wire up the navbar and dialog, then find out whether the user is signed in. */
export async function initAuth() {
  els = {
    signInBtn: document.getElementById('signInBtn'),
    memberMenu: document.getElementById('memberMenu'),
    navUsername: document.getElementById('navUsername'),
    navUsernameFull: document.getElementById('navUsernameFull'),
    signOutBtn: document.getElementById('signOutBtn'),
    modal: document.getElementById('authModal'),
    title: document.getElementById('authModalTitle'),
    modeButtons: document.querySelectorAll('[data-auth-mode]'),
    alert: document.getElementById('authAlert'),
    form: document.getElementById('authForm'),
    username: document.getElementById('authUsername'),
    password: document.getElementById('authPassword'),
    confirm: document.getElementById('authConfirm'),
    showPassword: document.getElementById('authShowPassword'),
    submit: document.getElementById('authSubmit'),
    switchText: document.getElementById('authSwitchText'),
    switchLink: document.getElementById('authSwitchLink'),
  };
  modal = window.bootstrap.Modal.getOrCreateInstance(els.modal);

  els.signInBtn.addEventListener('click', () => openAuthDialog('signin'));
  els.signOutBtn.addEventListener('click', onSignOut);
  els.modeButtons.forEach((btn) => btn.addEventListener('click', () => setMode(btn.dataset.authMode)));
  els.switchLink.addEventListener('click', () => setMode(state.mode === 'signin' ? 'register' : 'signin'));
  els.form.addEventListener('submit', onSubmit);
  els.form.addEventListener('input', onInput);
  els.showPassword.addEventListener('change', () => {
    const type = els.showPassword.checked ? 'text' : 'password';
    els.password.type = type;
    els.confirm.type = type;
  });
  els.modal.addEventListener('shown.bs.modal', () => els.username.focus());
  els.modal.addEventListener('hidden.bs.modal', resetForm);

  window.addEventListener(lifeList.SESSION_EXPIRED_EVENT, () => {
    if (state.username) enterGuest();
  });
  // Show the member limit the server reports wherever the page mentions it.
  lifeList.onChange(({ memberLimit }) => {
    document.querySelectorAll('[data-member-limit]').forEach((el) => {
      el.textContent = formatNumber(memberLimit);
    });
  });
  if (channel) channel.addEventListener('message', () => refreshSession());

  await refreshSession();
}

/** The signed-in username (as typed at registration), or null for guests. */
export function currentUsername() {
  return state.username;
}

/** Open the dialog in 'signin' or 'register' mode. */
export function openAuthDialog(mode = 'signin') {
  if (state.username) return; // already signed in
  setMode(mode);
  modal.show();
}

/* ------------------------------------------------------------------ */
/* Session state                                                       */
/* ------------------------------------------------------------------ */

/** Ask the server who is signed in and switch the UI and Life List to match. */
async function refreshSession() {
  let session;
  try {
    session = await getSession();
  } catch {
    session = { signedIn: false }; // server unreachable: behave as a guest
  }
  lifeList.setMemberLimit(session.lifeListLimit);
  if (session.signedIn) {
    if (state.username !== session.username) await enterMember(session.username);
  } else if (state.username !== null || lifeList.getTier() !== 'guest' || lifeList.isLoading()) {
    enterGuest(); // also ends the Life List's initial "not known yet" state
  }
}

/** Member UI + the account's Life List (optionally merging this browser's guest list first). */
async function enterMember(username, { mergeGuest = false } = {}) {
  state.username = username;
  renderNavbar();
  try {
    return await lifeList.useMemberList({ mergeGuest });
  } catch (err) {
    showToast(err.message, { variant: 'danger' });
    return { added: 0, skipped: 0, mergeFailed: false };
  }
}

function enterGuest() {
  state.username = null;
  renderNavbar();
  lifeList.useGuestList();
}

function renderNavbar() {
  const signedIn = Boolean(state.username);
  els.signInBtn.classList.toggle('d-none', signedIn);
  els.memberMenu.classList.toggle('d-none', !signedIn);
  els.navUsername.textContent = state.username || '';
  els.navUsernameFull.textContent = state.username || '';
}

/** Tell the app's other open tabs to re-check the session. */
function broadcastChange() {
  if (channel) channel.postMessage('session-changed');
}

/* ------------------------------------------------------------------ */
/* Sign in / register / sign out                                       */
/* ------------------------------------------------------------------ */

async function onSubmit(event) {
  event.preventDefault();
  if (state.submitting) return;
  state.attempted = true;
  hideAlert();

  const values = readForm();
  const errors = validate(values, state.mode);
  showFieldErrors(errors);
  if (Object.keys(errors).length > 0) {
    focusFirstInvalid();
    return;
  }

  setSubmitting(true);
  let username;
  try {
    const response = state.mode === 'register' ? await registerAccount(values) : await signIn(values);
    username = response.username;
  } catch (err) {
    setSubmitting(false);
    if (err.body && err.body.fields) {
      showFieldErrors(err.body.fields);
      focusFirstInvalid();
    } else {
      showAlert(err.message); // e.g. "Incorrect username or password"
      if (err.status === 401) els.password.select();
    }
    return;
  }

  const registered = state.mode === 'register';
  setSubmitting(false);
  modal.hide();

  const { added, skipped, mergeFailed } = await enterMember(username, { mergeGuest: true });
  broadcastChange();

  const welcome = registered ? `Welcome, ${username}! Your account is ready.` : `Welcome back, ${username}!`;
  const merged = added > 0
    ? ` ${added} species from this browser ${added === 1 ? 'was' : 'were'} added to your Life List.`
    : '';
  const full = skipped > 0
    ? ` ${skipped} did not fit: your Life List holds up to ${formatNumber(lifeList.memberLimit())} species.`
    : '';
  showToast(welcome + merged + full, { delay: 6000 });
  if (mergeFailed) {
    showToast('The species saved in this browser could not be added to your account yet. They are still saved here; sign in again later to retry.', {
      variant: 'danger',
      delay: 8000,
    });
  }
}

async function onSignOut() {
  try {
    await signOut();
  } catch (err) {
    showToast(err.message, { variant: 'danger' });
    return;
  }
  enterGuest();
  broadcastChange();
  showToast('You are signed out.', { variant: 'secondary' });
}

/* ------------------------------------------------------------------ */
/* Dialog                                                              */
/* ------------------------------------------------------------------ */

function setMode(mode) {
  state.mode = MODES[mode] ? mode : 'signin';
  const m = MODES[state.mode];
  const register = state.mode === 'register';

  els.title.textContent = m.title;
  els.submit.textContent = m.submit;
  els.switchText.textContent = m.switchText;
  els.switchLink.textContent = m.switchLink;
  els.password.autocomplete = m.passwordAutocomplete;
  els.modeButtons.forEach((btn) => {
    const active = btn.dataset.authMode === state.mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  els.form.parentElement.querySelectorAll('.register-only').forEach((el) => el.classList.toggle('d-none', !register));
  els.confirm.required = register;

  state.attempted = false;
  hideAlert();
  showFieldErrors({});
  if (els.modal.classList.contains('show')) els.username.focus();
}

function readForm() {
  return {
    username: els.username.value.trim(),
    password: els.password.value,
    confirm: els.confirm.value,
  };
}

/** Client-side check with the same rules as the server; returns { field: message }. */
function validate({ username, password, confirm }, mode) {
  const errors = {};
  if (mode === 'signin') {
    if (!username) errors.username = 'Please enter your username.';
    if (!password) errors.password = 'Please enter your password.';
    return errors;
  }

  if (!username) errors.username = 'Please choose a username.';
  else if (username.length < 3 || username.length > 20) errors.username = 'Username must be 3–20 characters.';
  else if (!USERNAME_PATTERN.test(username)) errors.username = 'Use only letters, digits, and underscores.';

  if (!password) errors.password = 'Please choose a password.';
  else if (password.length < PASSWORD_MIN_LENGTH) errors.password = `Password must be at least ${PASSWORD_MIN_LENGTH} characters.`;
  else if (new TextEncoder().encode(password).length > PASSWORD_MAX_BYTES) errors.password = 'Password is too long (72 bytes at most).';

  if (!errors.password && confirm !== password) errors.confirm = 'Passwords do not match.';
  return errors;
}

/** Re-validate as the user types, but only after the first submit (no errors while typing the first time). */
function onInput() {
  if (!state.attempted) return;
  showFieldErrors(validate(readForm(), state.mode));
}

/** Mark fields invalid with their messages (Bootstrap's .is-invalid + .invalid-feedback). */
function showFieldErrors(errors) {
  for (const field of ['username', 'password', 'confirm']) {
    const input = els[field];
    const feedback = document.getElementById(`auth${field[0].toUpperCase()}${field.slice(1)}Error`);
    const message = errors[field] || '';
    input.classList.toggle('is-invalid', Boolean(message));
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    feedback.textContent = message;
  }
}

function focusFirstInvalid() {
  const first = els.form.querySelector('.is-invalid');
  if (first) first.focus();
}

function showAlert(message) {
  els.alert.textContent = message;
  els.alert.classList.remove('d-none');
}

function hideAlert() {
  els.alert.textContent = '';
  els.alert.classList.add('d-none');
}

function setSubmitting(submitting) {
  state.submitting = submitting;
  els.submit.disabled = submitting;
  els.submit.setAttribute('aria-busy', String(submitting));
  els.submit.innerHTML = submitting
    ? `<span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>${MODES[state.mode].busy}`
    : MODES[state.mode].submit;
  els.modeButtons.forEach((btn) => { btn.disabled = submitting; });
}

/** Clear the dialog when it closes (passwords never linger in the page). */
function resetForm() {
  els.form.reset();
  els.password.type = 'password';
  els.confirm.type = 'password';
  state.attempted = false;
  hideAlert();
  showFieldErrors({});
}
